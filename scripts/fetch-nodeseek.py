"""NodeSeek 正文回源器（v2）。

v1 这个脚本负责「翻列表页 + 抓正文」，v2 的列表已经由 TG 频道提供，
所以这里只保留回源部分：读 stdin 的 URL 数组，逐个取正文 / 配图 / 评论，输出 JSON 数组。

为什么还得用 Python：NodeSeek 只在 TLS 指纹正确时才放行。
Node 的 fetch（undici）默认指纹一律 403 Just a moment，实测只有 curl_cffi 的
impersonate="chrome" 能拿到 .post-content；"chrome131" 反而被 403。

用法：
    echo '["https://www.nodeseek.com/post-1086071-1"]' | python3 scripts/fetch-nodeseek.py
输出：
    [{"id": "1086071", "url": "...", "text": "...", "images": [...], "replies": [...], "stats": "12 浏览"}]
"""
import json
import os
import random
import re
import sys
import time

from bs4 import BeautifulSoup
from curl_cffi import requests as creq

IMPERSONATE = os.environ.get("NODESEEK_IMPERSONATE", "chrome")
ALT_IMPERSONATE = os.environ.get("NODESEEK_IMPERSONATE_ALT", "safari")
MAX_REPLIES = int(os.environ.get("NODESEEK_MAX_REPLIES", "5"))
MAX_IMAGES = int(os.environ.get("NODESEEK_MAX_IMAGES", "2"))

BLOCK_HINT = re.compile(r"Just a moment|ipv6\s*已关闭|请稍候|Verifying you are human", re.I)
TITLE_RE = re.compile(r"<title>([^<]*)</title>", re.I)
POST_ID_RE = re.compile(r"/post-(\d+)")

_alt_session = None
_fail_reasons = {}
_last_reason = None


def is_blocked(html: str) -> bool:
    """只看 <title>，避免正文里出现"请稍候"之类的词被误判成拦截页。"""
    m = TITLE_RE.search(html[:4000])
    if m and BLOCK_HINT.search(m.group(1)):
        return True
    return bool(BLOCK_HINT.search(html[:600]))


def _note(reason: str):
    _fail_reasons[reason] = _fail_reasons.get(reason, 0) + 1


def _alt_session_get():
    """前两次用主指纹，之后换 safari 指纹再试——同一 IP 上两种指纹被拦的概率并不相关。"""
    global _alt_session
    if _alt_session is None:
        _alt_session = creq.Session(impersonate=ALT_IMPERSONATE)
    return _alt_session


def fetch_detail(session, url: str, retries: int = 4):
    """详情页带退避与指纹轮换重试。返回正常 HTML，被拦或失败返回 None。"""
    global _last_reason
    reason = "unknown"
    for attempt in range(retries + 1):
        sess = session if attempt < 2 else _alt_session_get()
        try:
            r = sess.get(url, timeout=50, allow_redirects=True)
            if r.status_code == 200 and not is_blocked(r.text):
                _last_reason = None
                return r.text
            reason = "HTTP %d" % r.status_code if r.status_code != 200 else "blocked"
        except Exception as e:  # noqa: BLE001 - 网络异常种类太多，统一记录类型名
            reason = type(e).__name__
        time.sleep(0.7 + 0.6 * attempt + random.uniform(0, 0.6))
    _note(reason)
    _last_reason = reason
    return None


def strip_tags(fragment: str) -> str:
    fragment = re.sub(r"<(script|style)[^>]*>.*?</\1>", " ", fragment, flags=re.S | re.I)
    text = re.sub(r"<[^>]+>", " ", fragment)
    text = (text.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<")
                .replace("&gt;", ">").replace("&quot;", '"').replace("&#39;", "'"))
    return re.sub(r"\s+", " ", text).strip()


def extract_body(html: str) -> str:
    """.post-content 优先，兜底 meta 描述；都拿不到返回空串（上层只用标题）。"""
    try:
        soup = BeautifulSoup(html, "lxml")
        el = soup.select_one(".post-content")
        if el:
            text = re.sub(r"\s+", " ", el.get_text(" ", strip=True)).strip()
            if len(text) > 20:
                return text
        for attr, value in (("property", "og:description"), ("name", "description")):
            meta = soup.find("meta", attrs={attr: value})
            if meta and meta.get("content"):
                text = re.sub(r"\s+", " ", meta["content"]).strip()
                if text:
                    return text
    except Exception:  # noqa: BLE001
        pass
    m = re.search(r'<meta[^>]+(?:property|name)="(?:og:description|description)"[^>]+content="([^"]+)"', html, re.I)
    return strip_tags(m.group(1)) if m else ""


def extract_images(html: str, limit: int = MAX_IMAGES) -> list:
    """正文配图：纯图帖的正文只有一句话，图片才是内容本身，交给多模态审核。"""
    out = []
    try:
        soup = BeautifulSoup(html, "lxml")
        for img in soup.select(".post-content img"):
            src = (img.get("src") or img.get("data-src") or "").strip()
            if not src.startswith("http"):
                continue
            if "/emoji/" in src or "smiley" in src:
                continue
            if src not in out:
                out.append(src)
            if len(out) >= limit:
                break
    except Exception:  # noqa: BLE001
        pass
    return out


def extract_comments(html: str, limit: int = MAX_REPLIES) -> list:
    """评论区结构：<div class="comment-container"> 内 <ul class="comments"> 的 <li class="content-item">。"""
    try:
        soup = BeautifulSoup(html, "lxml")
    except Exception:  # noqa: BLE001
        return []

    out = []
    for li in soup.select("ul.comments li.content-item"):
        name_el = li.select_one(".author-name")
        author = name_el.get_text(strip=True) if name_el else "?"
        body_el = li.select_one(".content-content") or li.select_one(".comment-content") or li
        text = re.sub(r"\s+", " ", body_el.get_text(" ", strip=True)).strip()
        if author and text.startswith(author):
            text = text[len(author):].strip()
        if len(text) < 4:
            continue
        out.append({"author": author, "text": text[:220], "likes": 0})
        if len(out) >= limit:
            break
    return out


def extract_stats(html: str) -> str:
    """浏览 / 点赞。结构不稳，取不到就返回空串，不编造。"""
    views = re.search(r'([\d,]+)\s*(?:次)?浏览', html)
    likes = re.search(r'href="#star[^"]*"[^>]*>\s*</use>\s*</svg>\s*<span[^>]*>([\d,]+)</span>', html)
    parts = []
    if views:
        parts.append("%s 浏览" % views.group(1))
    if likes:
        parts.append("%s 赞" % likes.group(1))
    return " / ".join(parts)


def read_urls() -> list:
    raw = sys.stdin.read().strip()
    if not raw:
        return []
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        print("  [py] stdin 不是 JSON，按行读取 URL", file=sys.stderr)
        data = [line.strip() for line in raw.splitlines() if line.strip()]
    if not isinstance(data, list):
        return []
    return [str(x).strip() for x in data if str(x).strip()]


def main() -> int:
    urls = read_urls()
    if not urls:
        print("  [py] 没有待回源的 URL", file=sys.stderr)
        print("[]")
        return 0

    session = creq.Session(impersonate=IMPERSONATE)
    results = []
    ok = 0

    for i, url in enumerate(urls):
        pid = POST_ID_RE.search(url)
        pid = pid.group(1) if pid else url
        keep_url = url if "/post-" in url else "https://www.nodeseek.com/post-%s-1" % pid
        html = fetch_detail(session, keep_url)
        row = {"id": pid, "url": url}
        if html:
            row["text"] = extract_body(html)[:1500]
            row["images"] = extract_images(html)
            row["replies"] = extract_comments(html)
            stats = extract_stats(html)
            if stats:
                row["stats"] = stats
            if row["text"] or row["replies"]:
                ok += 1
        else:
            row["error"] = _last_reason or "fetch_failed"
        results.append(row)
        time.sleep(0.35 + 0.15 * (i % 3))

    if _fail_reasons:
        detail = ", ".join("%s×%d" % (k, v) for k, v in sorted(_fail_reasons.items(), key=lambda kv: -kv[1]))
        print("  [py] 回源失败原因：%s" % detail, file=sys.stderr)
    print("  [py] 回源完成：%d/%d 条拿到正文或评论" % (ok, len(urls)), file=sys.stderr)

    # 被 Cloudflare 全站挡住时以非 0 退出，让上层明确记录"本轮回源整体失败"
    print(json.dumps(results, ensure_ascii=False))
    if ok == 0 and urls:
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())