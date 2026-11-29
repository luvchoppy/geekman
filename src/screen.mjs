import { chat, parseJsonLoose } from './lib/llm.mjs';

/**
 * 第一段：AI 标题初筛（无正文）。
 *
 * 目的只是「决定要不要花一次请求去回源」，不是最终判断。
 * 所以这里刻意放宽（拿不准就 keep），成本目标是高召回：
 * 169 条频道消息 → 15-40 条待回源，回源请求量从 v1 的 900 次/天降到 30 次/天左右。
 *
 * 返回 Map<indexInItems, {keep, score, why, error?}>。
 * error=true 表示这一批模型调用失败——调用方据此决定是"全放行"还是"全丢弃"。
 */

const BATCH_SIZE = Number(process.env.SCREEN_BATCH_SIZE ?? 20);
const CONCURRENCY = Math.max(1, Number(process.env.SCREEN_CONCURRENCY ?? 2));

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '未知';
  }
}

function renderPrompt(template, items) {
  const lines = items.map((it, i) => {
    const parts = [`[${i + 1}] 频道=${it.sourceName ?? it.sourceId} 标题=${it.title}`];
    const summary = String(it.summary ?? it.text ?? '').replace(/\s+/g, ' ').trim();
    if (summary && summary !== it.title) parts.push(`摘要=${summary.slice(0, 300)}`);
    parts.push(`链接=${hostOf(it.url)}`);
    return parts.join('\n');
  });
  return template.replace('{{COUNT}}', String(items.length)).replace('{{ITEMS}}', lines.join('\n\n'));
}

export function parseScreenResults(raw, expected) {
  const parsed = parseJsonLoose(raw);
  const arr = Array.isArray(parsed) ? parsed : parsed.results ?? parsed.items ?? parsed.data;
  if (!Array.isArray(arr)) throw new Error('model output missing results[]');

  const byIndex = new Map();
  arr.forEach((v, i) => {
    const idx = Number(v.i ?? v.index ?? v.id ?? i + 1) - 1;
    if (idx < 0 || idx >= expected || byIndex.has(idx)) return;
    const score = Math.max(0, Math.min(10, Number(v.score ?? (v.keep ? 6 : 0)) || 0));
    byIndex.set(idx, {
      keep: v.keep === undefined ? score >= 4 : Boolean(v.keep),
      score,
      why: String(v.why ?? v.reason ?? '').slice(0, 60),
    });
  });
  return byIndex;
}

/**
 * @returns {Promise<Map<number,{keep:boolean,score:number,why:string,error?:boolean}>>}
 */
export async function screenItems(items, { template, log = () => {} }) {
  const verdicts = new Map();
  if (!items.length) return verdicts;

  const batches = [];
  for (let offset = 0; offset < items.length; offset += BATCH_SIZE) {
    batches.push({ offset, batch: items.slice(offset, offset + BATCH_SIZE) });
  }
  log(`  初筛 ${items.length} 条，分 ${batches.length} 批（每批 ${BATCH_SIZE}）`);

  async function runOne({ offset, batch, depth = 0 }) {
    const prompt = renderPrompt(template, batch);
    let truncated = false;

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      try {
        const res = await chat([
          { role: 'system', content: '你是严格的社区内容初筛员。只输出 JSON，不要解释、前缀或 markdown 围栏。' },
          { role: 'user', content: prompt },
        ], { temperature: 0.1, model: process.env.SCREEN_MODEL || undefined });

        // 被 max_tokens 截断时重试同一批还是截断，拆半更有效
        if (res.finishReason === 'length' && batch.length > 1 && depth < 4) {
          truncated = true;
          break;
        }

        const map = parseScreenResults(res.content ?? '', batch.length);
        if (!map.size) throw new Error('no verdict parsed');
        map.forEach((v, i) => verdicts.set(offset + i, v));
        return;
      } catch (err) {
        log(`  ! 初筛批次 ${offset / BATCH_SIZE + 1} 第 ${attempt} 次失败: ${String(err.message).slice(0, 120)}`);
        if (attempt < 2) await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }

    if (truncated) {
      const mid = Math.ceil(batch.length / 2);
      log(`  ! 初筛批次被截断，拆成 ${mid}+${batch.length - mid} 重试`);
      await runOne({ offset, batch: batch.slice(0, mid), depth: depth + 1 });
      await runOne({ offset: offset + mid, batch: batch.slice(mid), depth: depth + 1 });
      return;
    }

    // 模型彻底不可用：全批标 error，交给调用方按"宁可多回源"处理
    for (let i = 0; i < batch.length; i += 1) {
      if (!verdicts.has(offset + i)) {
        verdicts.set(offset + i, { keep: true, score: 0, why: '初筛不可用，先回源', error: true });
      }
    }
  }

  let cursor = 0;
  async function worker() {
    while (cursor < batches.length) {
      const mine = batches[cursor];
      cursor += 1;
      await runOne(mine);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, batches.length) }, () => worker()));

  return verdicts;
}