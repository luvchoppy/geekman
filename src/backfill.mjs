import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fetchDiscourseTopic, fetchDiscourseTopicHtml } from './sources/discourse.mjs';
import { requestText, sleep } from './lib/http.mjs';

/**
 * 回源：频道消息只有标题，正文和评论要回原帖补。
 *
 * 三种来源站的现实情况（2026-11-30 实测，别重复调研）：
 *   NodeSeek  ✅ 正文 + 评论 —— 需要 TLS 指纹，走 scripts/fetch-nodeseek.py（curl_cffi）
 *   NodeLoc   ⚠️ 正文 —— 站点把 /t/{id}.json 关成了 404，匿名 HTML 又是 Ember 的 JS 壳
 *              （98KB 里一条帖子都没有，换成 Googlebot UA 也一样），
 *              所以最后一步只能借渲染服务把 DOM 跑出来，见 fetchViaJina()
 *   LinuxDo   ❌ 403 挑战 + 429 限流，四种办法全试过，只能优雅降级成"只有标题"
 *
 * 回源量从 v1 的 900 次/天降到 20-30 次/天：只有初筛 keep 的才回源。
 */

const JINA_BASE = 'https://r.jina.ai/';
/** 渲染兜底默认开着，但每天最多用这么多次——它是外部服务，别把限额烧完 */
const JINA_ENABLED = process.env.ENABLE_JINA_BACKFILL !== '0';
const JINA_MAX = Number(process.env.JINA_MAX_PER_RUN ?? 8);

const ORIGINS = [
  { kind: 'nodeseek', name: 'NodeSeek', hosts: ['nodeseek.com'], id: (u) => u.pathname.match(/\/post-(\d+)/)?.[1] },
  { kind: 'nodeloc', name: 'NodeLoc', hosts: ['nodeloc.com'], id: (u) => u.pathname.match(/\/t\/(?:[^/]+\/)?(\d+)/)?.[1] },
  { kind: 'linuxdo', name: 'LinuxDo', hosts: ['linux.do'], id: (u) => u.pathname.match(/\/t\/(?:[^/]+\/)?(\d+)/)?.[1] },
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

/**
 * 渲染兜底：NodeLoc 的页面必须跑 JS 才有正文，r.jina.ai 是无头浏览器 + 阅读器，
 * 用 x-target-selector 只取帖子流，避开站点的导航和侧栏噪音。
 */
async function fetchViaJina(pageUrl) {
  const body = await requestText(JINA_BASE + pageUrl, {
    timeout: 45000,
    retries: 1,
    headers: {
      'x-respond-with': 'markdown',
      'x-target-selector': '.post-stream',
    },
  });
  const text = markdownToText(body);
  if (text.length < 20) throw new Error('渲染结果为空');
  return text.slice(0, 1500);
}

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

  for (const item of items) {
    const target = pickTarget(item);
    const o = originOf(target);
    item.origin = o.name;
    item.originKind = o.kind;
    if (target && target !== item.url && /^https?:/i.test(target)) item.url = target;

    if (o.kind === 'nodeseek') nodeseek.push(item);
    else if (o.kind === 'nodeloc') nodeloc.push(item);
    else if (o.kind === 'linuxdo') {
      item.backfill = 'skipped';
      item.text = item.summary ?? '';
      log(`  · LinuxDo 无法回源，只用标题：${item.title.slice(0, 40)}`);
    } else {
      item.backfill = 'skipped';
      item.text = item.summary ?? '';
    }
  }

  // ---- NodeLoc：HTML → JSON → 渲染兜底，串行 + 间隔，别把小站打疼 ----
  let jinaUsed = 0;
  for (const item of nodeloc) {
    const o = originOf(item.url);
    let detail = null;
    let err = null;

    try {
      detail = await fetchDiscourseTopicHtml(item.url);
    } catch (e1) {
      err = e1;
      // 少数站点（Discourse 默认配置）HTML 里没正文但 JSON 开放，留一条退路
      if (o.topicId) {
        try {
          const origin = new URL(item.url).origin;
          detail = await fetchDiscourseTopic(origin, o.topicId);
        } catch (e2) {
          err = e2;
        }
      }
    }

    // NodeLoc 这类"HTML 是 JS 壳、JSON 又关掉"的站点，只能借渲染服务
    if ((!detail || !detail.text) && JINA_ENABLED && jinaUsed < JINA_MAX) {
      jinaUsed += 1;
      try {
        const text = await fetchViaJina(item.url);
        detail = { text, replies: [], views: 0, opLikes: 0 };
        log(`  · NodeLoc #${o.topicId ?? '?'} 走渲染兜底成功（${text.length} 字）`);
      } catch (e3) {
        err = e3;
      }
    }

    if (detail && detail.text) {
      item.text = detail.text;
      item.replies = detail.replies ?? [];
      if (detail.views || detail.opLikes) item.stats = `${detail.views} 浏览 / ${detail.opLikes} 赞`;
      item.backfill = 'ok';
      log(`  · NodeLoc #${o.topicId ?? '?'} 回源成功（正文 ${item.text.length} 字 / 评论 ${item.replies.length} 条）`);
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