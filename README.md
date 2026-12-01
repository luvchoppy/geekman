# forum-daily-digest (v2 · TG 频道方案)

从 Telegram 公开频道收集白嫖/优惠情报 → AI 初筛 → 回源补正文 → AI 终审 → 只把「今晚就能动手」的推送到的 Telegram。

**全部跑在 GitHub Actions 上**，没有 Cloudflare Worker，没有服务器，没有常驻进程。

---

## 为什么从「直抓论坛」换成「读频道」

v1 每天消耗 1570 分钟 Actions，其中 collect 占 1454 分钟（24 轮长驻、49 次运行全部被 cancel）；
LinuxDo 长期 0 产出（403 挑战 + 429 限流），反代 Worker 实测 0 调用。

v2 把抓取换成 `GET https://t.me/s/{channel}` 一个接口读多个频道的聚合结果：
**反爬问题转移给频道主**，我们只读一个不需要认证、不会 403 的静态页。

顺带得到两个结构性的好处：

- 成本从 1454 分钟/天降到 200-300 分钟/天，详情请求从 900 次/天降到 20-30 次/天。
- `t.me/s/` 给的是**历史消息**，还能用 `?before={msgId}` 继续往前翻。
  GitHub 原生 cron 投递率不稳（v1 实测 3.5%），但漏跑几小时不会永久丢数据，下一次运行自动补回来。

---

## 架构：两个 workflow，各干一件事

```
tg-collect（链式续跑，每轮约 15 分钟）            tg-review（每 15 分钟 + 采集结束后派发）
  t.me/s/{channel} 轮询（可 ?before= 回溯）        读 queue，只审"还没结论"的帖
  按 channel:msgId + 目标URL 去重                  终审：prompts/review.md，MIN_SCORE=8
        ↓ 写 tg-raw-{date}.jsonl                 达标（keep 且 score ≥ MIN_SCORE）
  【第一段】AI 标题初筛（无正文，高召回）           攒够 PUSH_THRESHOLD 条才推送
        ↓ keep                                        ↓
  【第二段】按域名回源补正文 + 热评                写 sent-{date}.jsonl
        ↓ 写 queue-{date}.jsonl
                                                    daily-ranking（每天 20:00 北京）
                                                     从当天已推送的里再挑 10 条「最值得薅」
```

**调度为什么要链式续跑**：GitHub 原生 cron 在这个仓库的投递率实测只有 1-3 次/天
（v1 的 `*/5` heartbeat 一天 2 次，v2 上线当天复查 3 小时 0 次）。所以真正驱动流水线的是
「每次跑完自己派下一轮」：`tg-collect` 结束时先派 `tg-review`，休眠 15 分钟再派下一轮 `tg-collect`。
整点 cron 只当链子断掉后的自愈入口。单次运行的 runner 时间由公开仓库的免费额度覆盖。

**为什么初筛和终审分两段**：频道消息只有标题。先花极低成本按标题判断「值不值得回源」，
把回源量压到 20-30 次/天，再在一个已经有正文和评论的池子里做严格终审。
初筛刻意放宽（拿不准就 keep），精度由终审负责——漏一条真羊毛的代价远大于多回源一条。

---

## 频道清单

| 频道 | 名称 | 订阅 | 日更 | 定位 | 默认 |
|---|---|---|---|---|---|
| `baipiaotg` | 白嫖推送 | 7.4K | ~169 | **主力**：ns / nodeloc / linux.do 羊毛帖 + 原帖链接 | ✅ |
| `wzxylh` | 网络技术文章分享 | 10.9K | ~1 | 精品低频：AI 额度、中转站 | ✅ |
| `zrj96` | zrj766的频道 | 17.9K | ~36 | 黑五优惠 + 开源工具 + VPS 测评 | ✅ |
| `nodeseekc` | NodeSeek官方频道 | 42.1K | ~3130 | 全站新帖标题流，直接送审会淹没信号（169 vs 3130） | ❌ |
| `geekshare` | 极客分享 | 65.9K | ~1 | 开源工具为主，信号太少 | ❌ |
| **V2EX 最热主题（`v2ex_hot`）** | 5.75K | ~13 | V2EX 热帖，替代直抓全量：只要热门 | ✅ |
| `1a2x`（直抓 RSS） | — | ~100/天 | Flarum `/rss.xml` 带摘要 + 板块，闲聊多，靠终审过滤 | ✅ |
| `v2ex`（直抓 API） | — | 44 条/次 | 全量新帖版，已被 `v2ex_hot` 取代，留作备用 | ❌ |

开关都在 `config/sources.json`，改 `enabled` 即可，不用改代码。
频道（`adapter: tg`）要走「初筛 → 回源」；论坛直抓源（`v2ex` / `rss`）列表里就带正文，
所以**跳初筛、跳回源**，直接进队列交给终审——想加别的论坛，照着这两条配置抄即可。
`v2ex_hot` 这类"只给标题的频道"会通过 `backfill.mjs` 的 V2EX 分支
（`/api/topics/show.json?id=`）把正文补回来。

---

## 回源能力（关键限制）

频道消息往往只有标题，正文和评论要回原帖补：

| 来源站 | 正文 | 评论 | 实现 |
|---|---|---|---|
| NodeSeek | ✅ | ✅ | `curl_cffi`（`scripts/fetch-nodeseek.py`）+ `.post-content` |
| NodeLoc | ✅ 摘要 | ❌ | 站点把 `/t/{id}.json` 关成 404、匿名 HTML 是 Ember 的 JS 壳（Googlebot UA 也一样），但 `/latest.rss` 是开的：一个请求拿到「标题 + 正文摘要」，拿不到再退 HTML/JSON |
| V2EX | ✅ | ❌ | 频道 `@v2ex_hot` 只给标题，正文走 `/api/topics/show.json?id={id}` |
| LinuxDo | ❌ | ❌ | 403 挑战 + 429 限流，四种办法（直连/RSS/jina/curl_cffi）全试过 |

LinuxDo 的补救：它出现在 `baipiaotg` 里说明频道主已人工筛过一轮，且羊毛帖标题通常写得直白，
纯标题可判八九成。代码里是**优雅降级**：只用标题，不报错、不重试、不拖慢其它源。

---

## 数据文件（jsonl，不上数据库）

全部只追加、互不覆盖，配合 `.gitattributes` 的 `merge=union`，两个 workflow 并行也不会 git 撞车：

| 文件 | 谁写 | 作用 |
|---|---|---|
| `data/tg-raw-{date}.jsonl` | collect | 频道原文（去重后），审计用 |
| `data/queue-{date}.jsonl` | collect | 初筛通过 + 已回源的待审帖 |
| `data/reviewed-{date}.jsonl` | review | 每条帖子的 AI 结论（keep / score / why） |
| `data/sent-{date}.jsonl` | review | 已推送的 key，防重复发 |
| `data/review-failures-{date}.jsonl` | review | 审核失败原因 + 尝试次数 |
| `data/ranking/{date}.md` | rank | 每日排行榜正文 |

v1 用 4 类 jsonl / 14.7 MB 撑了 8 天，证明 jsonl 完全够用。超过 `DATA_RETAIN_DAYS`（默认 7 天）的文件自动清理。

---

## 上线步骤

1. **建仓库**，把本目录内容推上去。
2. **建 Telegram Bot**：找 [@BotFather](https://t.me/BotFather) 发 `/newbot` 拿 token，
   给 bot 发条消息后打开 `https://api.telegram.org/bot<TOKEN>/getUpdates` 找 `chat.id`。
3. **存 Secret**：Settings → Secrets and variables → Actions → New repository secret
   - `TG_BOT_TOKEN`：Bot token
   - `LLM_API_KEY`：AI 初筛与终审的 API key
4. **配 Variables**（同页面的 Variables 标签，全都有默认值）
   - `TG_CHAT_ID`：你的 chat id
   - `REVIEW_BASE_URL` / `REVIEW_MODEL`：OpenAI 兼容的审核服务
5. **手动试跑**：Actions → `tg-collect` → Run workflow（`lookback_hours` 填 `48` 会一次补两天的量）。
6. 不用再部署任何 Worker。**全流程无 Cloudflare 依赖**。

本地跑（需要 Node 20+，回源还需要 Python + `pip install curl_cffi beautifulsoup4 lxml`）：

```bash
cp .env.example .env      # 填 REVIEW_BASE_URL / REVIEW_API_KEY
SCREEN_MODE=off node src/collect.mjs   # 不调 AI，全部回源入队，只看抓取是否正常
node scripts/probe-tg.mjs              # 频道解析体检
node src/probe.mjs                     # 各适配器体检
node src/reviewer.mjs                  # 终审（DRY_RUN=1 只打印不发）
```

---

## 参数（Settings → Variables）

| 变量 | 默认 | 作用 |
|---|---|---|
| `MIN_SCORE` | 8 | 终审多少分才达标 |
| `PUSH_THRESHOLD` | 5 | 攒够多少条达标帖才发一次 |
| `SCREEN_BATCH_SIZE` | 20 | 初筛每次送 AI 几条 |
| `SCREEN_CONCURRENCY` | 2 | 初筛并发批次 |
| `SCREEN_MIN_SCORE` | 0（关） | 初筛分数的硬门槛，0 表示只信模型的 keep |
| `SCREEN_FALLBACK_MAX` | 40 | 初筛整体不可用时，最多放行多少条给终审 |
| `TG_MAX_PAGES` | 4 | 每个频道最多回溯几页（一页 20 条） |
| `TG_LOOKBACK_HOURS` | 24 | 回溯窗口，补历史时调大 |
| `MAX_QUEUE_PER_RUN` | 60 | 单轮最多回源入队多少条 |
| `CHAIN_ENABLED` | 1 | 链式续跑开关，设 `0` 就退回"只靠 cron" |
| `CHAIN_SLEEP_SECONDS` | 900 | 续跑间隔（秒），决定流水线的实际节奏 |
| `MAX_PER_SOURCE` | 0（不限） | 单次推送里单个频道最多几条 |
| `MAX_REVIEW_ATTEMPTS` | 3 | 同一条终审最多重试几次 |
| `REVIEW_BATCH_SIZE` | 10 | 终审每次送 AI 几条 |
| `REVIEW_CONCURRENCY` | 3 | 终审并发批次 |
| `REVIEW_MAX_TOKENS` | 16000 | 单次回复 token 上限（带思维链的模型必须给足） |
| `DATA_RETAIN_DAYS` | 7 | 数据文件保留天数 |

---

## 目录

```
.github/workflows/digest.yml    tg-collect：抓频道 → 初筛 → 回源 → 入队（文件名沿用 v1）
.github/workflows/review.yml    tg-review：增量终审 + 达标推送 + 到点触发排行榜
.github/workflows/rank.yml      daily-ranking：每日排行榜
.github/workflows/probe-tg.yml  频道解析体检（手动）
.github/workflows/probe-site.yml 任意 URL 探测（手动）
src/sources/tg.mjs              t.me/s/{channel} 解析 + ?before= 回溯分页
src/screen.mjs                  第一段：标题初筛
src/backfill.mjs                第二段：按域名回源（NodeSeek / NodeLoc / LinuxDo 降级）
src/collect.mjs                 采集编排：去重 → 原文落盘 → 初筛 → 回源 → 入队
src/reviewer.mjs                第三段：增量终审 + 攒够阈值推送
src/review.mjs                  终审 AI 调用：批处理、并发、重试、脏 JSON 容错
src/rank.mjs                    每日排行榜
src/notify.mjs                  Telegram 分片发送与 429 退避
src/state.mjs                   已处理消息的指纹（jsonl，防重复入队）
src/lib/llm.mjs                 模型供应商客户端（初筛与终审共用）
src/lib/http.mjs                带重试/超时的 fetch
src/sources/discourse.mjs       NodeLoc 回源通道（+ 可选的 Discourse 列表适配器）
scripts/fetch-nodeseek.py       NodeSeek 正文回源（curl_cffi，读 stdin 的 URL 数组）
scripts/probe-tg.mjs            频道解析体检
scripts/probe-channels.mjs      频道体检/选源（订阅数、外链域名分布、条数）
scripts/probe-bot.mjs           Bot 体检（getMe / getWebhookInfo / getMyCommands，只读不抢更新）
scripts/probe-backfill.mjs      回源体检（给一个原帖 URL，看正文/评论拿不拿得到）
config/sources.json             频道开关、回溯页数、可选直抓源
prompts/screen.md               初筛提示词（高召回）
prompts/review.md               终审提示词（精度优先，广告/交易/水贴规则都在这里）
docs/plan-v2.md                 v2 设计文档
```

---

## 常见问题

**今天一条都没抓到**：先跑 `probe-tg`。打印 0 条 = 预览页 DOM 变了，改 `src/sources/tg.mjs` 的
`MESSAGE_SPLIT` 和几个选择器；打印有数据但没入队 = 初筛把它判成非羊毛（看 `data/tg-raw-{date}.jsonl`）。

**初筛/终审全失败**：`data/review-failures-{date}.jsonl` 里有每次失败的原因。
初筛不可用会走 `SCREEN_FALLBACK_MAX` 兜底，不会静默丢消息。

**推送太频繁 / 太少**：调 `MIN_SCORE`（默认 8）和 `PUSH_THRESHOLD`（默认 5）。

**NodeSeek 正文抓不到**：runner IP 被 Cloudflare 限流。回源失败不阻塞流程，
那批消息降级成「只有标题」进终审；下一次运行换 IP 就好了。

**NodeLoc 回源只有标题**：站点把 `/t/{id}.json` 关了、匿名 HTML 又是 JS 壳（2026-11-30 起）。
代码按 RSS 摘要 → HTML → JSON 三档试，第一档最省也最常成功；三档都失败就降级成只有标题，不阻塞流程。
排查用 `probe-tg` 的 `url` 输入跑一次回源体检。

**想加频道**：`config/sources.json` 里加一条 `{"id": "频道名", "adapter": "tg", "enabled": true}`，
`id` 就是 `t.me/s/` 后面的那串。先跑 `node scripts/probe-tg.mjs 频道名` 确认能解析。