/**
 * TG 频道解析体检：打印每个频道抓到的条数、时间跨度、第一条完整样本。
 *
 * 用途和 v1 的 probe-site 一样：频道预览页的 DOM 结构一旦变化，
 * 这里能第一时间看出来是"0 条"（解析失效）还是"真没新帖"。
 *
 *   node scripts/probe-tg.mjs              # 跑 config 里所有启用的频道
 *   node scripts/probe-tg.mjs baipiaotg    # 只跑一个
 */
import fs from 'node:fs';
import path from 'node:path';
import { fetchTg } from '../src/sources/tg.mjs';

const arg = process.argv[2];
const config = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'config/sources.json'), 'utf8'));

const targets = config.sources.filter((s) => s.adapter === 'tg' && (arg ? s.id === arg : s.enabled));
if (!targets.length) {
  console.log(arg ? `config 里没有频道 ${arg}` : 'config 里没有启用的频道');
  process.exit(1);
}

for (const source of targets) {
  console.log(`\n===== ${source.id} (${source.name}) =====`);
  const t0 = Date.now();
  try {
    const res = await fetchTg(source, { maxPages: 2, lookbackHours: 72 });
    const times = res.items.map((i) => i.createdAt).filter(Boolean).sort();
    console.log(`[结果] ${res.items.length} 条 / 回溯 ${res.stats.pages} 页 / ${Date.now() - t0}ms`);
    console.log(`[频道标题] ${res.title}`);
    if (times.length) console.log(`[时间跨度] ${times[0]} → ${times[times.length - 1]}`);
    if (res.items[0]) console.log('[最早样本]\n' + JSON.stringify(res.items[0], null, 1).slice(0, 900));
    if (res.items.length) console.log('[最新标题] ' + res.items[res.items.length - 1].title);
  } catch (err) {
    console.log('[失败] ' + err.message);
    process.exitCode = 1;
  }
}