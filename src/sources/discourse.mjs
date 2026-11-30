import { requestJson, requestText } from '../lib/http.mjs';
import { excerpt, pick, stripHtml, toISO, tagList } from '../lib/parse.mjs';

/**
 * Discourse 站点适配器（NodeLoc / LinuxDo 都是这套程序）。
 * 列表：GET {base}/latest.json -> topic_list.topics[]
 * 详情：GET {base}/t/{id}.json  -> post_stream.posts[]（第 1 条是楼主，其余是回复，带 like_count）
 *
 * v2 里列表模式基本不再用（列表由 TG 频道提供），但详情模式是 NodeLoc 的回源通道，
 * 所以这个文件保留，并且多了一条 HTML 回退：
 * **NodeLoc 已经把 /t/{id}.json 关掉了**（2026-11-30 实测：HTML 200 / JSON 404「这个主题不存在」），
 * 所以回源优先走 HTML 解析，JSON 只当备用。
 */

const MAX_REPLIES = 5;

/** 从一段 HTML 里截出第一个 class 含 cooked 的 div 的内容（要按 div 深度配对，正文里常有嵌套 div） */
function extractCooked(html) {
  const open = html.match(/<div[^>]*class="[^"]*\bcooked\b[^"]*"[^>]*>/i);
  if (!open) return '';
  const start = open.index + open[0].length;
  const re = /<div\b[^>]*>|<\/div>/gi;
  re.lastIndex = start;
  let depth = 1;
  let m;
  while ((m = re.exec(html))) {
    if (m[0].startsWith('</')) {
      depth -= 1;
      if (depth === 0) return html.slice(start, m.index);
    } else {
      depth += 1;
    }
  }
  return html.slice(start);
}

/**
 * 解析 Discourse 的帖子 HTML（服务端渲染版）。
 * 楼主是 <div id="post_1">，回复是 <article id="post_N">，都带 data-username。
 */
export function parseDiscourseTopicHtml(html) {
  const titleRaw = html.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? '';
  const title = stripHtml(titleRaw).replace(/\s*-\s*[^-]+$/, '').trim();

  const marks = [...html.matchAll(/<(?:article|div)\b[^>]*\bid="post_(\d+)"[^>]*>/gi)];
  const posts = marks.map((m, i) => {
    const start = m.index + m[0].length;
    const end = i + 1 < marks.length ? marks[i + 1].index : html.length;
    const chunk = html.slice(start, end);
    const author = m[0].match(/data-username="([^"]+)"/i)?.[1];
    const likeText = chunk.match(/like-count[^>]*>([\s\S]{0,160}?)<\/(?:a|button)>/i)?.[1] ?? '';
    const likes = Number((stripHtml(likeText).match(/\d+/) ?? ['0'])[0]);
    return { author, text: stripHtml(extractCooked(chunk)), likes };
  }).filter((p) => p.text);

  const views = Number(html.match(/content="UserPageVisits:(\d+)"/i)?.[1] ?? 0);

  return {
    title,
    text: excerpt(posts[0]?.text ?? '', 1500),
    replies: posts
      .slice(1)
      .map((p) => ({ author: p.author ?? '?', text: excerpt(p.text, 220), likes: p.likes }))
      .sort((a, b) => b.likes - a.likes)
      .slice(0, MAX_REPLIES),
    opLikes: posts[0]?.likes ?? 0,
    views,
  };
}

/**
 * NodeLoc 的匿名 HTML 是 Ember 的 JS 壳（98KB 但没有一条帖子），
 * 但 Discourse 给搜索引擎爬虫会输出服务端渲染的 crawler 布局。
 * 所以正常 UA 解析不出来时，换爬虫 UA 再试一次——这是拿公开页面正文的标准做法。
 */
const CRAWLER_UA = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';

/** 直接抓帖子 HTML 页并解析（NodeLoc 现在只能这么拿正文） */
export async function fetchDiscourseTopicHtml(pageUrl) {
  let lastErr;
  for (const headers of [{}, { 'user-agent': CRAWLER_UA }]) {
    try {
      const html = await requestText(pageUrl, { timeout: 25000, retries: 0, headers });
      if (/主题不存在/.test(html.slice(0, 4000))) throw new Error('主题不存在（404 页）');
      const parsed = parseDiscourseTopicHtml(html);
      if (!parsed.text) throw new Error('HTML 里没解析出正文（可能是 JS 壳页面）');
      return parsed;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

/**
 * 按 topic id 取一个帖子的正文 + 高赞回复（JSON 接口）。
 * 失败抛错，调用方负责降级。
 */
export async function fetchDiscourseTopic(baseUrl, topicId) {
  const base = String(baseUrl).replace(/\/$/, '');
  const data = await requestJson(`${base}/t/${topicId}.json`, { timeout: 20000, retries: 1 });
  const posts = data?.post_stream?.posts ?? [];
  if (!posts.length) return { text: '', replies: [], opLikes: 0, views: 0 };

  const replies = posts
    .slice(1)
    .filter((p) => p.cooked && String(p.cooked).trim())
    .map((p) => ({
      author: p.username ?? p.name ?? '?',
      text: excerpt(p.cooked, 220),
      likes: Number(p.like_count ?? p.reaction_users_count ?? 0),
    }))
    .sort((a, b) => b.likes - a.likes)
    .slice(0, MAX_REPLIES);

  return {
    text: excerpt(posts[0]?.cooked ?? '', 1500),
    replies,
    opLikes: Number(posts[0]?.like_count ?? 0),
    views: Number(data?.views ?? 0),
    title: data?.title,
  };
}

export async function fetchDiscourse(source, ctx) {
  const pages = source.pages ?? 1;
  const detailLimit = source.detailLimit ?? 30;
  let detailUsed = 0;
  const out = [];
  for (let page = 0; page < pages; page += 1) {
    const data = await requestJson(`${source.baseUrl}/latest.json?page=${page}`, { timeout: 25000 });
    const topics = data?.topic_list?.topics ?? [];
    if (!topics.length) break;

    for (const t of topics) {
      if (t.pinned || t.closed) continue;
      const created = toISO(t.created_at);
      if (!ctx.withinWindow(created)) continue;

      const body = t.excerpt ?? '';
      let replies = [];
      let opLikes = Number(t.like_count ?? 0);

      if (source.fetchDetail && detailUsed < detailLimit) {
        detailUsed += 1;
        try {
          const detail = await fetchDiscourseTopic(source.baseUrl, t.id);
          if (detail.replies.length) replies = detail.replies;
          if (detail.opLikes) opLikes = detail.opLikes;
        } catch {
          /* 详情失败就退回列表摘要，不丢帖 */
        }
      }

      const slugPart = t.slug && t.slug !== 'topic' ? `${t.slug}/` : '';
      out.push({
        sourceId: source.id,
        sourceName: source.name,
        id: String(t.id),
        title: pick(t, ['title', 'fancy_title']) ?? '(无标题)',
        url: `${source.baseUrl}/t/${slugPart}${t.id}`,
        author: t.last_poster_username,
        createdAt: created,
        category: tagList(t.tags),
        stats: `${t.views ?? 0} 浏览 / ${opLikes} 赞 / ${t.posts_count ?? 0} 回复`,
        text: excerpt(body),
        replies,
      });
    }
    if (topics.length < 25) break;
  }
  return out;
}