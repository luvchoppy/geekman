/**
 * AI 终审层：把一批帖子交给模型打分，输出 {keep, score, tags, why}。
 *
 * 与初筛（screen.mjs）共用 src/lib/llm.mjs 里的供应商客户端，
 * 但提示词、批大小、容错策略各自独立——初筛求召回，终审求精度。
 */
import { chat, parseJsonLoose } from './lib/llm.mjs';

const BATCH_SIZE = Number(process.env.REVIEW_BATCH_SIZE ?? 10);

export function parseVerdicts(raw, expected) {
  const parsed = parseJsonLoose(raw);
  const arr = Array.isArray(parsed) ? parsed : parsed.results ?? parsed.items ?? parsed.data;
  if (!Array.isArray(arr)) throw new Error('model output missing results[]');

  const byIndex = new Map();
  arr.forEach((v, i) => {
    const idx = Number(v.i ?? v.index ?? v.id ?? i + 1) - 1;
    if (idx < 0 || idx >= expected) return;
    const score = Math.max(0, Math.min(10, Number(v.score ?? (v.keep ? 6 : 0)) || 0));
    byIndex.set(idx, {
      keep: v.keep === undefined ? score >= 5 : Boolean(v.keep),
      score,
      tags: Array.isArray(v.tags) ? v.tags.slice(0, 4).map(String) : [],
      why: String(v.why ?? v.reason ?? '').slice(0, 120),
    });
  });
  return byIndex;
}

function renderPrompt(template, profile, items) {
  const lines = items.map((it, i) => {
    const parts = [`[${i + 1}] 来源=${it.sourceName} 标题=${it.title}`];
    const meta = [
      it.origin && it.origin !== it.sourceName && `原帖站=${it.origin}`,
      it.category && `板块=${it.category}`,
      it.stats && `数据=${it.stats}`,
    ].filter(Boolean).join(' ');
    if (meta) parts.push(meta);
    parts.push(`正文=${it.text || '(无正文)'}`);
    if (Array.isArray(it.replies) && it.replies.length) {
      parts.push('热门评论=\n' + it.replies
        .map((r) => `  - ${r.author}${r.likes ? `(${r.likes}赞)` : ''}：${r.text}`)
        .join('\n'));
    } else {
      parts.push('热门评论=(暂无)');
    }
    return parts.join('\n');
  });
  return template
    .replace('{{PROFILE}}', profile)
    .replace('{{COUNT}}', String(items.length))
    .replace('{{ITEMS}}', lines.join('\n\n'));
}

/**
 * @returns {Promise<Map<number,{keep:boolean,score:number,tags:string[],why:string,error?:string}>>}
 */
export async function reviewItems(items, { template, profile, log = () => {} }) {
  const verdicts = new Map();

  const batches = [];
  for (let offset = 0; offset < items.length; offset += BATCH_SIZE) {
    batches.push({ offset, batch: items.slice(offset, offset + BATCH_SIZE) });
  }

  // 批处理并发：串行时 216 条要跑 36 分钟，把整个流程都堵住了。
  const CONCURRENCY = Math.max(1, Number(process.env.REVIEW_CONCURRENCY ?? 3));
  // 审核没成功的条目默认丢弃：宁可少推，也不要把没经过筛选的帖子当成好帖发出去。
  const failMode = process.env.FALLBACK_ON_REVIEW_ERROR ?? 'drop';

  let cursor = 0;

  // 只有"正文很短 + 带图"的帖子才附图：那类帖子正文几乎没信息，图就是内容本身。
  // 长文帖的配图属于锦上添花，带上只会白烧 token（该模型思维链很长）。
  // 图床普遍有防盗链，让模型服务端自己去下载会 403（实测整批 400）。
  // 这里改成由 runner 先下载、转成 data URL 内联传过去，绕开对方的下载环节。
  async function toDataUrl(url) {
    try {
      const res = await fetch(url, {
        headers: {
          'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
          referer: new URL(url).origin + '/',
        },
        signal: AbortSignal.timeout(12000),
      });
      if (!res.ok) return null;
      const raw = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
      // 只收四种标准位图：webp/svg 之类上游会报 "not a valid image format"
      if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(raw)) return null;
      const buf = Buffer.from(await res.arrayBuffer());
      // 单张限 500KB：实测 2MB 会触发 "Multimodal file size is too large"
      if (!buf.length || buf.length > 500 * 1024) return null;
      return 'data:' + raw + ';base64,' + buf.toString('base64');
    } catch {
      return null;
    }
  }

  async function collectImages(batch, max = 3) {
    const urls = [];
    // 注意：这里凑满 max 必须 break，不能 return ——
    // 早先写成 return urls 会直接把原始 URL 数组抛出去，跳过下面的 base64 转换，
    // 于是"刚好 3 张图"的批次会把裸 URL 发给模型，上游自己去 GET 图床超时 → 整批 400。
    collect: for (const item of batch) {
      if (!Array.isArray(item.images) || !item.images.length) continue;
      if (String(item.text || '').length >= 300) continue;
      for (const u of item.images) {
        if (urls.length >= max) break collect;
        if (typeof u !== 'string' || !u.startsWith('http')) continue;
        // 矢量图接口不收，带上会让整批 400
        if (/\.svg(\?|$)/i.test(u)) continue;
        if (!urls.includes(u)) urls.push(u);
      }
    }
    const out = [];
    for (const u of urls) {
      const dataUrl = await toDataUrl(u);
      if (dataUrl) out.push(dataUrl);
    }
    return out;
  }

  async function runOne({ offset, batch, depth = 0 }) {
    const prompt = renderPrompt(template, profile, batch);
    let images = await collectImages(batch);
    if (images.length) log(`  · 批次 ${offset / BATCH_SIZE + 1} 附带 ${images.length} 张图`);
    let ok = false;
    let truncated = false;

    for (let attempt = 1; attempt <= 3 && !ok; attempt += 1) {
      try {
        const userContent = images.length
          ? [
              { type: 'text', text: prompt },
              ...images.map((u) => ({ type: 'image_url', image_url: { url: u } })),
            ]
          : prompt;
        const res = await chat([
          { role: 'system', content: '你是严格的社区内容审核与编辑。只输出 JSON，不要任何解释、前缀或 markdown 围栏。' },
          { role: 'user', content: userContent },
        ]);
        const raw = res.content ?? '';

        // finish_reason=length 表示 JSON 写到一半被 max_tokens 截断。
        // 这种情况重试同一批多半还是截断，直接拆半各跑一次更有效。
        if (res.finishReason === 'length' && batch.length > 1 && depth < 3) {
          truncated = true;
          break;
        }

        const map = parseVerdicts(raw, batch.length);
        map.forEach((v, i) => verdicts.set(offset + i, v));
        ok = map.size > 0;
        if (!ok) throw new Error('no verdict parsed');
      } catch (err) {
        log(`  ! 审核批次 ${offset / BATCH_SIZE + 1} 第 ${attempt} 次失败: ${err.message}`);
        // 图片相关的报错（图床挡了、格式不支持）不该拖垮整批：
        // 丢掉图用纯文本重来，宁可少看图也不能丢帖子。
        if (images.length && /image|multimodal|file size|deadline exceeded|Get \\"/i.test(err.message)) {
          log('    → 图片加载失败，本批降级为纯文本重试');
          images = [];
          attempt -= 1;
          continue;
        }
        if (attempt < 3) await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }

    if (truncated) {
      const mid = Math.ceil(batch.length / 2);
      log(`  ! 批次 ${offset / BATCH_SIZE + 1} 被 max_tokens 截断，拆成 ${mid}+${batch.length - mid} 重试`);
      await runOne({ offset, batch: batch.slice(0, mid), depth: depth + 1 });
      await runOne({ offset: offset + mid, batch: batch.slice(mid), depth: depth + 1 });
      return;
    }

    if (!ok) {
      for (let i = 0; i < batch.length; i += 1) {
        if (!verdicts.has(offset + i)) {
          verdicts.set(offset + i, {
            keep: failMode === 'push',
            score: failMode === 'push' ? Number(process.env.MIN_SCORE ?? 8) : 0,
            tags: [],
            why: failMode === 'push' ? 'AI 审核不可用，原样推送' : 'AI 审核不可用，已丢弃',
            error: 'review-failed',
          });
        }
      }
    }
  }

  async function worker() {
    while (cursor < batches.length) {
      const my = batches[cursor];
      cursor += 1;
      await runOne(my);
    }
  }

  const n = Math.min(CONCURRENCY, batches.length);
  await Promise.all(Array.from({ length: n }, () => worker()));
  return verdicts;
}