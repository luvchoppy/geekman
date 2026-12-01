/**
 * 阶段一：采集 + 初筛 + 回源（v2，TG 频道方案）。
 *
 * 流水线（对应 docs/plan-v2.md 第四节）：
 *   t.me/s/{channel} 轮询
 *        ↓ 解析 channel / msgId / title / url / publishedAt
 *   按 channel:msgId 去重（另外按目标 URL 去重，同一条羊毛会被多个频道转发）
 *        ↓ 写 data/tg-raw-{date}.jsonl（频道原文，审计用）
 *   【第一段】AI 标题初筛（无正文，成本极低）
 *        ↓ keep
 *   【第二段】按域名回源补正文：NodeSeek → curl_cffi，NodeLoc → Discourse JSON，LinuxDo → 只留标题
 *        ↓ 写 data/queue-{date}.jsonl
 *   终审由独立的 forum-review workflow 负责（prompts/review.md + MIN_SCORE）
 *
 * 和 v1 的区别：不再有常驻循环、不再有反向代理、不再有每轮 900 次详情请求。
 * 单次运行只做一轮，靠 GitHub 原生 cron 每 10 分钟拉起；漏跑几小时也能靠
 * t.me 的历史消息（?before= 回溯）补回来，数据不会因为调度失败而永久丢失。
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getAdapter } from './sources/index.mjs';
import { screenItems } from './screen.mjs';
import { backfillItems } from './backfill.mjs';
import { loadState, postKey, pruneState, saveState } from './state.mjs';
import { sleep } from './lib/http.mjs';

const root = process.cwd();
const config = JSON.parse(fs.readFileSync(path.join(root, 'config/sources.json'), 'utf8'));
const dataDir = path.join(root, 'data');
fs.mkdirSync(dataDir, { recursive: true });

const cfg = {
  screenMode: process.env.SCREEN_MODE ?? 'ai',          // ai | off
  screenMinScore: Number(process.env.SCREEN_MIN_SCORE ?? 0),
  maxQueuePerRun: Number(process.env.MAX_QUEUE_PER_RUN ?? 60),
  fallbackMax: Number(process.env.SCREEN_FALLBACK_MAX ?? 40),
  // 这两个是"手动覆盖"，平时为 undefined，让每个频道用自己 config 里的值
  // （baipiaotg 要翻 10 页，wzxylh 要 72 小时窗口，不能被一个全局默认值抹平）
  maxPagesOverride: envNumber('TG_MAX_PAGES'),
  lookbackHoursOverride: envNumber('TG_LOOKBACK_HOURS'),
};

function envNumber(name) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

const log = (...a) => console.log(...a);
// 北京时间切天，和排行榜保持一致
const dayKey = (d = new Date()) => new Date(d.getTime() + 8 * 3600_000).toISOString().slice(0, 10);
const date = dayKey();
const now = Date.now();

const rawFile = path.join(dataDir, `tg-raw-${date}.jsonl`);
const queueFile = path.join(dataDir, `queue-${date}.jsonl`);

const appendJsonl = (file, rows) => {
  if (!rows.length) return;
  fs.appendFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
};

/** 同一条羊毛会被多个频道转发，按目标 URL 也去一次重 */
function urlKeyOf(url) {
  try {
    const u = new URL(url);
    const norm = `${u.hostname.toLowerCase().replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}`;
    return createHash('sha1').update(`url:${norm}`).digest('hex').slice(0, 16);
  } catch {
    return undefined;
  }
}

const state = pruneState(loadState(), now);
const active = config.sources.filter((s) => s.enabled);
if (!active.length) {
  log('config/sources.json 里 enabled 全是 false，没有可抓的来源');
  process.exit(0);
}

const tgSources = active.filter((s) => s.adapter === 'tg');
const directSources = active.filter((s) => s.adapter !== 'tg');

const errors = [];
const tgCandidates = [];
const directCandidates = [];
const stats = [];

const inRound = (key, urlKey) =>
  tgCandidates.concat(directCandidates).some((c) => c._key === key || (urlKey && c._urlKey === urlKey));

/** 直抓适配器的窗口：按 source.windowHours（默认 24h）算，不看频道配置 */
function windowFor(source) {
  const hours = Number(source.windowHours ?? 24);
  const cutoff = now - hours * 3600_000;
  return (iso) => {
    const t = Date.parse(iso ?? '');
    return Number.isNaN(t) || t >= cutoff;
  };
}

// ---------- 抓频道（TG）----------
for (const source of tgSources) {
  const t0 = Date.now();
  try {
    const res = await getAdapter(source.adapter)(source, {
      maxPages: cfg.maxPagesOverride,
      lookbackHours: cfg.lookbackHoursOverride,
    });
    // 频道标题可能配置里写错，以页面上的为准
    source.name = res.title || source.name;

    let fresh = 0;
    for (const item of res.items) {
      const key = postKey(item);
      const urlKey = urlKeyOf(item.url);
      if (state.seen[key]) continue;
      if (urlKey && state.seen[urlKey]) continue;
      // 同一轮内多个频道发同一条也要挡住
      if (inRound(key, urlKey)) continue;
      tgCandidates.push({ ...item, _key: key, _urlKey: urlKey });
      fresh += 1;
    }
    stats.push({ channel: source.id, name: source.name, total: res.items.length, fresh, pages: res.stats?.pages, kind: 'tg' });
    log(`  ${source.id}: 抓到 ${res.items.length} 条（回溯 ${res.stats?.pages} 页），新增 ${fresh} 条  ${Date.now() - t0}ms`);
  } catch (err) {
    log(`  ${source.id}: 失败 - ${err.message.slice(0, 160)}`);
    errors.push({ source: source.id, error: err.message.slice(0, 160) });
  }
  if (tgSources.indexOf(source) < tgSources.length - 1) await sleep(1500);
}

// ---------- 抓论坛（直抓适配器：V2EX / 1A2X 等）----------
// 这类源列表里就带正文，不需要初筛也不需要回源，直接进队列交给终审。
for (const source of directSources) {
  const t0 = Date.now();
  try {
    const items = await getAdapter(source.adapter)(source, { withinWindow: windowFor(source), needDetail: false });
    let fresh = 0;
    for (const item of items) {
      const key = postKey(item);
      const urlKey = urlKeyOf(item.url);
      if (state.seen[key]) continue;
      if (urlKey && state.seen[urlKey]) continue;
      if (inRound(key, urlKey)) continue;
      directCandidates.push({
        ...item,
        _key: key,
        _urlKey: urlKey,
        _prefetched: true,
        // 直抓源自己就有正文，origin 就是论坛本身
        origin: source.name,
        originKind: source.adapter,
        backfill: 'adapter',
        backfillVia: 'adapter',
      });
      fresh += 1;
    }
    stats.push({ channel: source.id, name: source.name, total: items.length, fresh, pages: 0, kind: 'direct' });
    log(`  ${source.id}: 抓到 ${items.length} 条（窗口内），新增 ${fresh} 条  ${Date.now() - t0}ms`);
  } catch (err) {
    log(`  ${source.id}: 失败 - ${err.message.slice(0, 160)}`);
    errors.push({ source: source.id, error: err.message.slice(0, 160) });
  }
  await sleep(800);
}

log(`本轮新消息 ${tgCandidates.length + directCandidates.length} 条（频道 ${tgCandidates.length} / 论坛直抓 ${directCandidates.length}）`);

// ---------- 原文落盘（只对频道消息：论坛直抓没有"频道原文"这一层） ----------
appendJsonl(rawFile, tgCandidates.map((c) => ({
  key: c._key,
  channel: c.sourceId,
  channelName: c.sourceName,
  msgId: c.id,
  title: c.title,
  url: c.url,
  permalink: c.permalink,
  createdAt: c.createdAt,
  summary: c.summary,
  at: now,
})));

// ---------- 第一段：AI 标题初筛（只对频道消息，论坛直抓已有正文） ----------
let kept = [];
if (tgCandidates.length) {
  if (cfg.screenMode === 'off') {
    kept = tgCandidates.slice(0, cfg.maxQueuePerRun);
    log(`初筛已关闭（SCREEN_MODE=off），直接回源 ${kept.length} 条`);
  } else {
    const template = fs.readFileSync(path.join(root, 'prompts/screen.md'), 'utf8');
    const verdicts = await screenItems(tgCandidates, { template, log });
    const fallback = [];
    tgCandidates.forEach((c, i) => {
      const v = verdicts.get(i) ?? { keep: true, score: 0, why: '无初筛结论', error: true };
      c.screen = v;
      if (!v.keep) return;
      if (cfg.screenMinScore > 0 && (v.score ?? 0) < cfg.screenMinScore) return;
      (v.error ? fallback : kept).push(c);
    });
    // 初筛不可用时不能把消息静默丢掉（state 会记住它们），宁可多回源让终审去筛
    if (fallback.length) {
      const take = fallback.slice(0, cfg.fallbackMax);
      log(`初筛不可用 ${fallback.length} 条，回源兜底取前 ${take.length} 条`);
      kept = kept.concat(take);
    }
    log(`初筛通过 ${kept.length}/${tgCandidates.length} 条`);
  }
}

// ---------- 第二段：回源（只有频道消息需要） ----------
const queued = [];
if (kept.length) {
  const capped = kept.slice(0, cfg.maxQueuePerRun);
  if (capped.length < kept.length) log(`超过单轮上限 ${cfg.maxQueuePerRun}，本轮只回源前 ${capped.length} 条`);
  await backfillItems(capped, { log });
  queued.push(...capped);
}
// 论坛直抓的条目正文已就绪，直接排队
queued.push(...directCandidates);

if (queued.length) {
  appendJsonl(queueFile, queued.map((c) => ({
    key: c._key,
    sourceId: c.sourceId,
    sourceName: c.sourceName,
    channel: c.channel,
    id: c.id,
    title: c.title,
    url: c.url,
    permalink: c.permalink,
    origin: c.origin,
    originKind: c.originKind,
    createdAt: c.createdAt,
    stats: c.stats,
    screen: c.screen ? { score: c.screen.score, why: c.screen.why } : undefined,
    backfill: c.backfill ?? 'skipped',
    ...(c.backfillVia ? { backfillVia: c.backfillVia } : {}),
    // 正文放宽到 1500：提示词要靠正文判断信息量，切太短会误杀长文帖
    text: (c.text ?? '').slice(0, 1500),
    ...(Array.isArray(c.images) && c.images.length ? { images: c.images.slice(0, 2) } : {}),
    ...(Array.isArray(c.replies) && c.replies.length ? { replies: c.replies.slice(0, 5) } : {}),
    at: now,
  })));

  const byKind = new Map();
  for (const c of queued) byKind.set(c.originKind ?? 'other', (byKind.get(c.originKind ?? 'other') ?? 0) + 1);
  log(`入队 ${queued.length} 条（${[...byKind].map(([k, v]) => `${k}:${v}`).join(' / ')}）`);
}

// ---------- 记住已处理，避免下一轮重复初筛 ----------
// 注意：写队列成功之后才落状态。中途崩溃只会导致下一轮重复处理（reviewer 的 Map 天然去重），
// 反过来先落状态再写队列，崩溃就会永久丢掉这批消息。
for (const c of tgCandidates.concat(directCandidates)) {
  state.seen[c._key] = now;
  if (c._urlKey) state.seen[c._urlKey] = now;
}
saveState(state);

const queueTotal = fs.existsSync(queueFile)
  ? fs.readFileSync(queueFile, 'utf8').split('\n').filter(Boolean).length
  : 0;
log(`当天队列累计 ${queueTotal} 条`);

fs.writeFileSync(path.join(dataDir, 'last-errors.json'), JSON.stringify({ at: now, errors, stats }));

const summary = process.env.GITHUB_STEP_SUMMARY;
if (summary) {
  try {
    fs.appendFileSync(summary, [
      '## 采集', '',
      `- 新消息：${tgCandidates.length + directCandidates.length}（频道 ${tgCandidates.length} / 论坛直抓 ${directCandidates.length}）`,
      `- 初筛通过：${kept.length}，入队：${queued.length}，当天队列累计：${queueTotal}`,
      ...stats.map((s) => `- ${s.channel}：${s.total} 条 / 新增 ${s.fresh}${s.kind === 'tg' ? ` / ${s.pages} 页` : '（直抓）'}`),
      ...errors.map((e) => `- ⚠️ ${e.source}：${e.error}`),
    ].join('\n') + '\n');
  } catch { /* 本地无 */ }
}

if (errors.length === active.length) process.exitCode = 1;