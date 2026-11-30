/**
 * 回源体检：给一个原帖 URL，打印判定结果、回源状态、正文/评论样本。
 *
 * 用来单独验证「某个站点的回源通道还活着」——比如 NodeLoc 把 .json 关掉那次，
 * 就是这个脚本第一时间看出来是 HTML 通道能救、JSON 已经 404。
 *
 *   node scripts/probe-backfill.mjs https://www.nodeloc.com/t/120039
 *   node scripts/probe-backfill.mjs              # 从当天 queue 里抽样一条
 */
import fs from 'node:fs';
import path from 'node:path';
import { backfillItems, originOf } from '../src/backfill.mjs';
import { fetchDiscourseTopicHtml, parseDiscourseTopicHtml } from '../src/sources/discourse.mjs';
import { requestText } from '../src/lib/http.mjs';

const arg = process.argv[2];

function sampleFromQueue() {
  const dir = path.join(process.cwd(), 'data');
  if (!fs.existsSync(dir)) return undefined;
  const files = fs.readdirSync(dir).filter((f) => /^queue-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)).sort().reverse();
  for (const f of files) {
    const lines = fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean);
    for (const line of lines.reverse()) {
      try {
        const row = JSON.parse(line);
        if (row?.url && /nodeseek|nodeloc|linux\.do/.test(row.url)) return row;
      } catch { /* 坏行跳过 */ }
    }
  }
  return undefined;
}

const seed = arg ? { url: arg, title: '(手动)', summary: '' } : sampleFromQueue();
if (!seed?.url) {
  console.log('没有可探测的 URL：CLI 传一个，或先跑一次 collect 生成 queue');
  process.exit(1);
}

console.log(`[URL] ${seed.url}`);
console.log(`[判定] ${JSON.stringify(originOf(seed.url))}`);
console.log(`[标题] ${seed.title}`);

// 先单独测一次"能不能把这个页面取下来"，把失败原因和 WAF 误判分开看清楚
let firstHtml = '';
try {
  firstHtml = await requestText(seed.url, { timeout: 25000, retries: 0 });
  console.log(`[直连] OK ${firstHtml.length} 字节`);
} catch (err) {
  console.log(`[直连] 失败：${err.message.slice(0, 200)}`);
}

// Discourse 站点的解析细节：到底是没抓到、还是抓到了但选择器不对
if (firstHtml && /nodeloc|discourse/i.test(seed.url)) {
  const marks = [...firstHtml.matchAll(/<(?:article|div)\b[^>]*\bid="post_(\d+)"[^>]*>/gi)];
  const cooked = (firstHtml.match(/class="[^"]*\bcooked\b[^"]*"/gi) ?? []).length;
  console.log(`[诊断] post 标记 ${marks.length} 个 / cooked 出现 ${cooked} 次 / 命中404页=${/主题不存在/.test(firstHtml.slice(0, 4000))}`);
  if (marks[0]) console.log('[诊断] 首个 post 开标签: ' + marks[0][0].replace(/\s+/g, ' ').slice(0, 160));
  const cookedAt = firstHtml.indexOf('cooked');
  if (cookedAt >= 0) console.log('[诊断] cooked 附近: ' + firstHtml.slice(Math.max(0, cookedAt - 80), cookedAt + 160).replace(/\s+/g, ' '));
  const parsed = parseDiscourseTopicHtml(firstHtml);
  console.log(`[诊断] 解析 text=${parsed.text.length} 字 / replies=${parsed.replies.length} / title=${parsed.title}`);

  // 匿名 HTML 是 JS 壳时，换爬虫 UA 看服务端渲染的 crawler 布局能不能拿到
  try {
    const botHtml = await requestText(seed.url, {
      timeout: 25000,
      retries: 0,
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' },
    });
    const botMarks = [...botHtml.matchAll(/<(?:article|div)\b[^>]*\bid="post_(\d+)"[^>]*>/gi)];
    const botParsed = parseDiscourseTopicHtml(botHtml);
    console.log(`[诊断] 爬虫UA ${botHtml.length} 字节 / post 标记 ${botMarks.length} / 解析 text=${botParsed.text.length} 字 / replies=${botParsed.replies.length}`);
  } catch (err) {
    console.log(`[诊断] 爬虫UA 失败：${err.message.slice(0, 140)}`);
  }

  try {
    await fetchDiscourseTopicHtml(seed.url);
    console.log('[诊断] fetchDiscourseTopicHtml OK');
  } catch (err) {
    console.log(`[诊断] fetchDiscourseTopicHtml 失败：${err.message.slice(0, 160)}`);
  }
}

const started = Date.now();
const [item] = await backfillItems([{ ...seed, links: [] }], { log: (m) => console.log(m) });
console.log(`[耗时] ${Date.now() - started}ms`);
console.log(`[状态] origin=${item.origin} backfill=${item.backfill}`);
console.log(`[正文] ${String(item.text ?? '').length} 字`);
if (item.text) console.log('----- 正文样本 -----\n' + String(item.text).slice(0, 600));
console.log(`[评论] ${(item.replies ?? []).length} 条`);
for (const r of (item.replies ?? []).slice(0, 5)) console.log(`  - ${r.author}(${r.likes}赞)：${r.text}`);
console.log(`[数据] ${item.stats ?? '(无)'}`);
if (item.backfill !== 'ok') process.exitCode = 1;