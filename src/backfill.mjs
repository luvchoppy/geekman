import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fetchDiscourseTopic, fetchDiscourseTopicHtml } from './sources/discourse.mjs';
import { requestJson, requestText, sleep } from './lib/http.mjs';
import { excerpt } from './lib/parse.mjs';

/**
 * 回源：频道消息只有标题，正文和评论要回原帖补。
 *
 * 三种来源站的现实情况（2026-11-30 实测，别重复调研）：
 *   NodeSeek  ✅ 正文 + 评论 —— 需要 TLS 指纹，走 scripts/fetch-nodeseek.py（curl_cffi）
 *   NodeLoc   ⚠️ 正文摘要 —— 站点把 /t/{id}.json 关成了 404，匿名 HTML 又是 Ember 的 JS 壳
 *              （98KB 里一条帖子都没有，换 Googlebot UA 也一样）。
 *              但 /latest.rss 是开的，一个请求能拿到"标题 + 正文摘要"，
 *              拿不到时再试 HTML/JSON，最差降级成只有标题
 *   V2EX      ✅ 正文 —— 频道只给标题，正文走 /api/topics/show.json?id={id}
 *   LinuxDo   ❌ 403 挑战 + 429 限流，四种办法全试过，只能优雅降级成"只有标题"
 *
 * 回源量从 v1 的 900 次/天降到 20-30 次/天：只有初筛 keep 的才回源。
 */

const ORIGINS = [
  { kind: 'nodeseek', name: 'NodeSeek', hosts: ['nodeseek.com'], id: (u) => u.pathname.match(/\/post-(\d+)/)?.[1] },
  { kind: 'nodeloc', name: 'NodeLoc', hosts: ['nodeloc.com'], id: (u) => u.pathname.match(/\/t\/(?:[^/]+\/)?(\d+)/)?.[1] },
  { kind: 'linuxdo', name: 'LinuxDo', hosts: ['linux.do'], id: (u) => u.pathname.match(/\/t\/(?:[^/]+\/)?(\d+)/)?.[1] },
  { kind: 'v2ex', name: 'V2EX', hosts: ['v2ex.com'], id: (u) => u.pathname.match(/\/t\/(\d+)/)?.[1] },
];

/** 判定一个链接属于哪个来源站 */
export function originOf(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return { kind: 'unknown', name: '未知', host: '' };
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const hit = ORIGINS.find((o) => o.hosts.some((h) => host === h || host.endsWith(`.${h}`)));
  if (!hit) return { kind: 'other', name: host || '未知', host, topicId: undefined };
  return { kind: hit.kind, name: hit.name, host, topicId: hit.id(u) };
}

/** 一条消息里可能带多个外链（原帖 + aff + 短链），优先挑我们能回源的那个 */
function pickTarget(item) {
  const candidates = [item.url, ...(Array.isArray(item.links) ? item.links : [])].filter(Boolean);
  for (const url of candidates) {
    const o = originOf(url);
    if (o.kind === 'nodeseek' || o.kind === 'nodeloc' || o.kind === 'linuxdo') return url;
  }
  return item.url ?? candidates[0];
}

function pythonBin() {
  return process.env.PYTHON ?? 'python3';
}

/** markdown -> 纯文本：去掉图片、链接语法和标题井号，保留正文 */
function markdownToText(md) {
  return String(md)
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s*/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

const rssCache = new Map();

/**
 * 站点 RSS 里的「标题 + 正文摘要」，按 topic id 建索引。
 * NodeLoc 的 /latest.rss 是《开放》的，一次请求就能给最近几十条帖子的摘要，
 * 比逐帖渲染便宜得多；也是"HTML 是 JS 壳 + JSON 关闭"这种情况下唯一的第一方通道。
 */
async function rssIndex(origin) {
  if (rssCache.has(origin)) return rssCache.get(origin);
  const map = new Map();
  try {
    const xml = await requestText(`${origin}/latest.rss`, { timeout: 25000, retries: 1 });
    for (const m of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
      const block = m[1];
      const link = block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] ?? '';
      const id = link.match(/\/t\/(?:[^/]+\/)?(\d+)/)?.[1];
      if (!id) continue;
      const desc = block.match(/<description>([\s\S]*?)<\/description>/i)?.[1] ?? '';
      const title = block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? '';
      const text = markdownToText(
        stripCdata(desc)
          .replace(/<[^>]+>/g, ' ')
          .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"').replace(/&#3[49];/g, "'")
          .replace(/&amp;/g, '&'),
      );
      map.set(id, { title: markdownToText(stripCdata(title)), text });
    }
  } catch (err) {
    console.warn(`  ! NodeLoc RSS 取不到（${err.message.slice(0, 80)}），只能逐帖试 HTML`);
  }
  rssCache.set(origin, map);
  return map;
}

const stripCdata = (s = '') => String(s).replace(/^<!\[CDATA\[/, '').replace(/\]\]>$/, '').trim();

/** 跑 curl_cffi 回源脚本，一次子进程处理一批 URL */
function runNodeseekBackfill(urls, { log = () => {}, timeoutMs = 240000 } = {}) {
  const script = path.join(process.cwd(), 'scripts', 'fetch-nodeseek.py');
  if (!fs.existsSync(script)) return Promise.reject(new Error('scripts/fetch-nodeseek.py 不存在'));

  return new Promise((resolve, reject) => {
    const child = spawn(pythonBin(), [script], { stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`nodeseek 回源超时 ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      for (const line of err.split('\n')) {
        if (line.trim()) log(`    ${line.trim()}`);
      }
      if (code !== 0) {
        reject(new Error(`nodeseek 回源脚本退出码 ${code}`));
        return;
      }
      try {
        const arr = JSON.parse(out);
        resolve(Array.isArray(arr) ? arr : []);
      } catch {
        reject(new Error('nodeseek 回源脚本输出不是 JSON'));
      }
    });

    child.stdin.end(JSON.stringify(urls));
  });
}

/**
 * 对一批 keep 住的条目回源，直接改写 item 上的 text/replies/stats/origin。
 * 任何单条失败都不影响其它条，最差退化成"只有标题"。
 */
export async function backfillItems(items, { log = () => {} } = {}) {
  const nodeseek = [];
  const nodeloc = [];
  const v2ex = [];

  for (const item of items) {
    const target = pickTarget(item);
    const o = originOf(target);
    item.origin = o.name;
    item.originKind = o.kind;
    if (target && target !== item.url && /^https?:/i.test(target)) item.url = target;

    if (o.kind === 'nodeseek') nodeseek.push(item);
    else if (o.kind === 'nodeloc') nodeloc.push(item);
    else if (o.kind === 'v2ex') v2ex.push(item);
    else if (o.kind === 'linuxdo') {
      item.backfill = 'skipped';
      item.text = item.summary ?? '';
      log(`  · LinuxDo 无法回源，只用标题：${item.title.slice(0, 40)}`);
    } else {
      item.backfill = 'skipped';
      item.text = item.summary ?? '';
    }
  }

  // ---- V2EX：单帖接口直接给正文（频道 @v2ex_hot 只给标题，正文靠这一步） ----
  for (const item of v2ex) {
    const o = originOf(item.url);
    if (!o.topicId) {
      item.backfill = 'failed';
      item.text = item.summary ?? '';
      continue;
    }
    try {
      const data = await requestJson(`https://www.v2ex.com/api/topics/show.json?id=${o.topicId}`, {
        timeout: 20000,
        retries: 1,
      });
      const t = Array.isArray(data) ? data[0] : null;
      const text = excerpt(t?.content_rendered || t?.content || '', 1500);
      item.text = text || item.summary || '';
      item.replies = [];
      if (t?.replies) item.stats = `${t.replies} 回复`;
      item.backfill = text ? 'ok' : 'failed';
      item.backfillVia = 'v2ex-api';
      log(`  · V2EX #${o.topicId} ${text ? '回源成功' : '无正文'}（${item.text.length} 字）`);
    } catch (err) {
      item.backfill = 'failed';
      item.text = item.summary ?? '';
      log(`  · V2EX #${o.topicId} 回源失败：${err.message.slice(0, 100)}`);
    }
    await sleep(800);
  }

  // ---- NodeLoc：RSS 摘要 → HTML → JSON，串行 + 间隔，别把小站打疼 ----
  for (const item of nodeloc) {
    const o = originOf(item.url);
    const origin = new URL(item.url).origin;
    let detail = null;
    let err = null;
    let via = '';

    // 第一档：站点 RSS（一次请求覆盖最近几十条，最省）
    const rss = await rssIndex(origin);
    const hit = o.topicId ? rss.get(o.topicId) : undefined;
    if (hit && hit.text) {
      detail = { text: hit.text.slice(0, 1500), replies: [], views: 0, opLikes: 0 };
      via = 'rss';
    } else {
      try {
        detail = await fetchDiscourseTopicHtml(item.url);
        via = 'html';
      } catch (e1) {
        err = e1;
        if (o.topicId) {
          try {
            detail = await fetchDiscourseTopic(origin, o.topicId);
            via = 'json';
          } catch (e2) {
            err = e2;
          }
        }
      }
    }

    if (detail && detail.text) {
      item.text = detail.text;
      item.replies = detail.replies ?? [];
      if (detail.views || detail.opLikes) item.stats = `${detail.views} 浏览 / ${detail.opLikes} 赞`;
      item.backfill = 'ok';
      item.backfillVia = via;
      log(`  · NodeLoc #${o.topicId ?? '?'} ${via} 通道回源成功（正文 ${item.text.length} 字 / 评论 ${item.replies.length} 条）`);
    } else {
      item.backfill = 'failed';
      item.text = item.summary ?? '';
      log(`  · NodeLoc #${o.topicId ?? '?'} 回源失败：${String(err?.message ?? '无正文').slice(0, 100)}`);
    }
    await sleep(800);
  }

  // ---- NodeSeek：一次子进程批量抓，脚本内部自带退避与指纹轮换 ----
  if (nodeseek.length) {
    try {
      const rows = await runNodeseekBackfill(nodeseek.map((i) => i.url), { log });
      const byUrl = new Map(rows.map((r) => [String(r.url), r]));
      const byId = new Map(rows.map((r) => [String(r.id), r]));
      let ok = 0;
      for (const item of nodeseek) {
        const o = originOf(item.url);
        const row = byUrl.get(item.url) ?? byId.get(o.topicId);
        if (row && (row.text || row.replies?.length)) {
          item.text = row.text || item.summary || '';
          item.replies = Array.isArray(row.replies) ? row.replies : [];
          if (row.stats) item.stats = row.stats;
          if (Array.isArray(row.images) && row.images.length) item.images = row.images.slice(0, 2);
          item.backfill = 'ok';
          ok += 1;
        } else {
          item.text = item.summary ?? '';
          item.backfill = 'failed';
        }
      }
      log(`  · NodeSeek 回源 ${ok}/${nodeseek.length} 条成功`);
    } catch (err) {
      log(`  · NodeSeek 回源整体失败，本批降级为只有标题：${err.message.slice(0, 140)}`);
      for (const item of nodeseek) {
        item.text = item.summary ?? '';
        item.backfill = 'failed';
      }
    }
  }

  return items;
}