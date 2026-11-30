const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * WAF 挑战页 / NodeSeek 的 IPv6 拒绝页，命中即视为抓取失败而不是数据。
 * 只在 200 响应上判断，所以这里列的都是"200 但其实是拦截页"的特征。
 * 注意 Discourse 的 <noscript> 里也有 "Enable JavaScript" 之类的话，
 * 别把这种正常页面误判成挑战页（NodeLoc 就踩过这个坑）。
 */
const CHALLENGE = /just a moment|cf-browser-verification|cf_chl_|Attention Required|Verifying you are human|ipv6\s*已关闭|closed IPv6/i;

/** 真实浏览器会带的指纹头，缺了容易被 WAF 打成机器人 */
const BROWSER_HEADERS = {
  'upgrade-insecure-requests': '1',
  'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24", "Google Chrome";v="131"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"Windows"',
  'sec-fetch-dest': 'document',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-site': 'none',
  'sec-fetch-user': '?1',
};

/**
 * 带重试与超时的文本请求。失败抛出最后一个错误，调用方决定降级策略。
 * v2 不再有反代与 Jina 兜底：TG 频道把反爬问题转移给了频道主，
 * 唯一还需要 curl_cffi 的 NodeSeek 正文走 scripts/fetch-nodeseek.py。
 */
export async function requestText(url, opts = {}) {
  const { headers = {}, timeout = 20000, retries = 3, json = false } = opts;

  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    if (attempt > 0) await sleep(700 * 2 ** (attempt - 1) + Math.random() * 500);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeout);
    try {
      const res = await fetch(url, {
        signal: ac.signal,
        redirect: 'follow',
        headers: {
          'user-agent': DEFAULT_UA,
          accept: json
            ? 'application/json,text/plain,*/*'
            : 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'cache-control': 'max-age=0',
          ...(json ? {} : BROWSER_HEADERS),
          ...headers,
        },
      });
      const body = await res.text();
      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status} ${url} :: ${body.slice(0, 160).replace(/\s+/g, ' ')}`);
        continue;
      }
      const hit = body.slice(0, 4000).match(CHALLENGE);
      if (hit) {
        // 把命中的关键词一起报出来：是挑战页还是误判，一眼能看出来
        lastErr = new Error(`WAF challenge ${url} (命中 "${hit[0]}")`);
        continue;
      }
      return body;
    } catch (err) {
      lastErr = new Error(`${url} :: ${err.name === 'AbortError' ? 'timeout' : err.message}`);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr ?? new Error('request failed');
}

export async function requestJson(url, opts = {}) {
  const body = await requestText(url, { ...opts, json: true });
  try {
    return JSON.parse(body);
  } catch {
    // 少数站点会在 JSON 前后包一层 HTML 或注释，取最外层括号再试一次
    const start = body.search(/[[{]/);
    const end = Math.max(body.lastIndexOf('}'), body.lastIndexOf(']'));
    if (start >= 0 && end > start) return JSON.parse(body.slice(start, end + 1));
    throw new Error(`non-JSON response from ${url}: ${body.slice(0, 120)}`);
  }
}