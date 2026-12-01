/**
 * 频道体检 / 选源：一次给多个频道打分，用来决定"接不接这个频道"。
 *
 *   node scripts/probe-channels.mjs v2ex_hot,v2exc,baipiaotg
 *
 * 打印：订阅数、频道简介、72 小时内抓到多少条、外链域名分布、最新几条标题。
 * 域名分布是判断"这个频道到底在推哪些论坛"的依据——比如外链里 80% 是 v2ex.com，
 * 就说明它其实是 V2EX 的镜像频道，跟现有多频道聚合源重复。
 */
import { fetchTg } from '../src/sources/tg.mjs';

const arg = process.argv[2];
if (!arg) {
  console.log('用法: node scripts/probe-channels.mjs v2ex_hot,v2exc,baipiaotg');
  process.exit(1);
}

const channels = arg.split(',').map((s) => s.trim().replace(/^@/, '')).filter(Boolean);

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return 'invalid';
  }
}

for (const channel of channels) {
  console.log(`\n===== @${channel} =====`);
  const t0 = Date.now();
  try {
    const source = { id: channel, name: channel, adapter: 'tg', channel };
    const res = await fetchTg(source, { maxPages: 2, lookbackHours: 72 });
    const items = res.items;
    const times = items.map((i) => i.createdAt).filter(Boolean).sort();

    console.log(`[标题] ${res.title}`);
    console.log(`[订阅] ${res.stats.subscribers ?? '(未解析到)'}`);
    if (res.stats.about) console.log(`[简介] ${res.stats.about}`);
    console.log(`[条数] 72h 内 ${items.length} 条 / 回溯 ${res.stats.pages} 页 / ${Date.now() - t0}ms`);
    if (times.length) console.log(`[跨度] ${times[0]} → ${times[times.length - 1]}`);

    const hosts = new Map();
    for (const it of items) {
      const h = hostOf(it.url);
      hosts.set(h, (hosts.get(h) ?? 0) + 1);
    }
    const top = [...hosts].sort((a, b) => b[1] - a[1]).slice(0, 8);
    console.log(`[外链] ${top.map(([h, n]) => `${h}×${n}`).join('  ')}`);

    console.log('[最新 3 条]');
    for (const it of items.slice(-3)) {
      console.log(`  - ${String(it.title).slice(0, 60)} → ${hostOf(it.url)}`);
    }
  } catch (err) {
    console.log(`[失败] ${err.message.slice(0, 160)}`);
    process.exitCode = 1;
  }
}