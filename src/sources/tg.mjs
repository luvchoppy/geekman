import { requestText, sleep } from '../lib/http.mjs';
import { stripHtml, toISO } from '../lib/parse.mjs';

/**
 * Telegram 频道适配器（v2 唯一的列表来源）。
 *
 * 为什么用 t.me/s/{channel}：它是 Telegram 官方给公开展示用的静态预览页，
 * 不需要 token、不做反爬、一页给 20 条完整消息（正文 + 外链 + 时间）。
 * 反爬问题由频道主承担，我们只是读他的公开网页。
 *
 * 已知的历史消息回溯方式：?before={msgId} 返回更早的一页。
 * 这条很关键——GitHub 原生 cron 投递率不稳，漏跑几小时后靠它把缺的量补回来。
 */

const TG = 'https://t.me';

/**
 * 每条消息都装在一个 class 含 `tgme_widget_message` 的 div 里，但 class 与 data-post
 * 的先后顺序不固定，所以不能按 data-post 切块——那样会把下一条消息的开标签
 * （含它自己的 class，比如 service_message）算进上一条。
 * 这里按容器开标签切块，块内再读 data-post。
 * 注意 `\b`：`tgme_widget_message_wrap` / `_text` / `_bubble` 这些子元素的 class
 * 因为紧跟下划线而不会被匹配到。
 */
const MESSAGE_CONTAINER = /<div\b[^>]*class=["'][^"']*\btgme_widget_message\b[^"']*["'][^>]*>/gi;

/** 把整页切成若干条消息的 HTML 片段（不含前导的非消息内容） */
function splitMessages(html) {
  const starts = [];
  for (const m of String(html).matchAll(MESSAGE_CONTAINER)) {
    starts.push({ index: m.index, tag: m[0] });
  }
  return starts.map((s, i) => ({
    tag: s.tag,
    block: String(html).slice(s.index + s.tag.length, i + 1 < starts.length ? starts[i + 1].index : undefined),
  }));
}

const ENTITIES = {
  '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'",
};

/** 先解数字实体（频道里常见 &#33; 之类），再交给通用 stripHtml */
function cleanText(html = '') {
  const decoded = String(html)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeFromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeFromCodePoint(Number(d)))
    .replace(/&(nbsp|amp|lt|gt|quot|#39|apos);/g, (m) => ENTITIES[m] ?? m);
  return stripHtml(decoded);
}

function safeFromCodePoint(n) {
  try {
    return String.fromCodePoint(n);
  } catch {
    return '';
  }
}

function hrefOf(tagHtml) {
  return tagHtml.match(/\bhref="([^"]+)"/i)?.[1];
}

/** 站内跳转（回复、图片、话题标签）都不是我们要回源的目标 */
function isInternal(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 't.me' || host.endsWith('.telegram.org') || host === 'telegram.me' || host === 'telegra.ph';
  } catch {
    return true;
  }
}

/**
 * 解析 t.me/s/{channel} 的一页 HTML。
 * @returns {Array<{channel,id,title,text,url,permalink,links,createdAt,views}>} 按 msgId 升序
 */
export function parseChannel(html, channel) {
  const out = [];
  const seen = new Set();

  for (const { tag, block } of splitMessages(html)) {
    const post = tag.match(/data-post="([^"]+)"/i)?.[1];
    if (!post) continue;
    const slash = post.lastIndexOf('/');
    if (slash <= 0) continue;
    const chan = post.slice(0, slash);
    const msgId = post.slice(slash + 1);
    if (!/^\d+$/.test(msgId)) continue;
    if (channel && chan.toLowerCase() !== channel.toLowerCase()) continue;
    if (seen.has(msgId)) continue;

    // 服务消息（置顶提示、加入频道）没有可判断的内容
    if (/tgme_widget_message_service|service_message/.test(tag + block)) continue;

    const textHtml = block.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? '';
    const text = cleanText(textHtml);

    // 正文里的外链（频道主的「→ 原帖」通常就是普通 <a>）
    const links = [];
    for (const a of textHtml.matchAll(/<a\b[^>]*>/gi)) {
      const href = hrefOf(a[0]);
      if (href && /^https?:\/\//i.test(href) && !isInternal(href) && !links.includes(href)) links.push(href);
    }

    // 链接预览（频道直接转发一个链接时，目标地址只在 preview 上）
    const previewTag = block.match(/<a\b[^>]*class="[^"]*tgme_widget_message_link_preview[^"]*"[^>]*>/i);
    const previewHref = previewTag ? hrefOf(previewTag[0]) : undefined;
    const previewTitle = cleanText(
      block.match(/class="link_preview_title"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? '',
    );

    const permalink = `${TG}/${chan}/${msgId}`;
    const url = (previewHref && !isInternal(previewHref) ? previewHref : undefined) ?? links[0] ?? permalink;

    if (!text && !previewTitle && !links.length && !(previewHref && !isInternal(previewHref))) continue;

    const firstLine = text.split(/\n/).map((s) => s.trim()).find(Boolean) ?? '';
    const title = (firstLine || previewTitle || '(无标题)').slice(0, 200);

    seen.add(msgId);
    out.push({
      channel: chan,
      id: msgId,
      title,
      text: text.slice(0, 600),
      url,
      permalink,
      links,
      createdAt: toISO(block.match(/<time[^>]+datetime="([^"]+)"/i)?.[1]),
      views: block.match(/class="tgme_widget_message_views"[^>]*>([^<]*)</i)?.[1]?.trim(),
    });
  }

  return out.sort((a, b) => Number(a.id) - Number(b.id));
}

/**
 * 抓一个频道：从最新一页开始，必要时用 ?before= 往前翻，直到补满回溯窗口。
 *
 * @param {object} source   config/sources.json 里的条目（id 即频道名）
 * @param {object} ctx      { maxPages, lookbackHours }
 */
export async function fetchTg(source, ctx = {}) {
  const channel = source.channel ?? source.id;
  // 优先级：手动覆盖（workflow 输入）> 频道自己的配置 > 全局默认
  const maxPages = Number(ctx.maxPages ?? source.maxPages ?? process.env.TG_MAX_PAGES ?? 4);
  const lookbackHours = Number(ctx.lookbackHours ?? source.lookbackHours ?? process.env.TG_LOOKBACK_HOURS ?? 24);
  const cutoff = Date.now() - lookbackHours * 3600_000;

  const byId = new Map();
  let before = null;
  let pages = 0;
  let title = source.name ?? channel;
  let subscribers;
  let about = '';

  while (pages < maxPages) {
    const url = `${TG}/s/${channel}${before ? `?before=${before}` : ''}`;
    const html = await requestText(url, { timeout: 25000, retries: 2 });
    pages += 1;

    // 频道标题只有第一页有（<div class="tgme_channel_info_header_title">）
    if (pages === 1) {
      const t = cleanText(html.match(/class="tgme_channel_info_header_title"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? '');
      if (t) title = t;
      subscribers = html.match(/class="counter_value">([^<]+)<\/span>\s*<span class="counter_type">subscribers?/i)?.[1]?.trim();
      about = cleanText(html.match(/class="tgme_channel_info_description"[^>]*>([\s\S]*?)<\/div>/i)?.[1] ?? '').slice(0, 200);
    }

    const msgs = parseChannel(html, channel);
    if (!msgs.length) break;

    let added = 0;
    for (const msg of msgs) {
      if (byId.has(msg.id)) continue;
      byId.set(msg.id, msg);
      added += 1;
    }
    const oldest = msgs[0];
    const oldestTs = Date.parse(oldest.createdAt ?? '');
    console.log(
      `  [tg:${channel}] 第 ${pages} 页：解析 ${msgs.length} 条，新增 ${added} 条` +
      (oldest.createdAt ? `，最早 ${oldest.createdAt}` : ''),
    );

    // 已经翻到窗口之外，或这一页没有更早的消息，就停
    if (added === 0) break;
    if (!Number.isNaN(oldestTs) && oldestTs < cutoff) break;
    if (!oldest.id) break;
    before = oldest.id;
    if (pages < maxPages) await sleep(1200);
  }

  const all = [...byId.values()].sort((a, b) => Number(a.id) - Number(b.id));
  const fresh = all.filter((m) => {
    const ts = Date.parse(m.createdAt ?? '');
    return Number.isNaN(ts) || ts >= cutoff;
  });

  const prefix = source.titlePrefix ? new RegExp(`^${escapeRe(source.titlePrefix)}\\s*`, 'i') : null;
  const tidy = (t = '') => {
    let s = prefix ? t.replace(prefix, '') : t;
    // RSS 转发型频道常在标题尾巴挂 "Telegraph | source (author: xxx)"，进推送前清掉
    s = s.replace(/\s+Telegraph\s*\|\s*source\s*\([^)]*\)\s*$/i, '');
    // 频道消息里标题后面常直接跟原帖 URL（实测占 6 成），链接已经单独存在 url 字段里，
    // 标题里再留一份会让推送和排行榜出现半截网址（"…Google AI Plus https://www.nodeseek.co"）
    s = s.replace(/https?:\/\/\S+/gi, ' ');
    // 去完链接会剩下一截分隔符/箭头，一并清掉
    s = s.replace(/\s{2,}/g, ' ').replace(/[\s\-–—|·、,，:：→>]+$/g, '');
    return s.trim() || t;
  };

  return {
    title,
    items: fresh.map((m) => ({
      sourceId: source.id,
      sourceName: title,
      id: m.id,
      title: tidy(m.title),
      url: m.url,
      permalink: m.permalink,
      createdAt: m.createdAt,
      // TG 消息原文当"摘要"用：初筛只有它可看，回源之后才有真正文
      summary: m.text,
      text: m.text,
      stats: m.views ? `${m.views} 阅读` : undefined,
      channel,
    })),
    stats: { pages, total: all.length, subscribers, about },
  };
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');