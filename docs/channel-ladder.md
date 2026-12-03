# 通道阶梯（唯一真源）

> 本页回答两个问题：**这次该用哪条通道**、**什么时候才允许换下一条**。
> 代码里的同构副本是 `src/channel-ladder.ts`（doctor 的 `channel ladder:` 行由它生成），
> 两处口径必须一致；改阶梯先改本页，再同步代码与测试。

## 0. 适用前提（先读这一条）

**只有 `*_browser` 类引擎在阶梯里**（`google_browser` / `yandex_browser` / `brave_browser` …）。
它们才谈得上"档位"与 fallback。

**简单 client 引擎不在阶梯里**：`google` 走 API / 直接 HTTP（如 keyed 引擎的 CSE 通道），
没有浏览器档位、没有 fallback、也不会因为被拦而"降到有头"。
把 `google` 画进阶梯表是错的（2026-12-03 修订，findings G1）——它从来没进过档 2。

## 1. 五档

| 档 | 通道 | 何时用 | 实测依据 |
|---|---|---|---|
| 1 | **obscura** `--stealth`（+ cookie jar） | 只要文本：snapshot / `fetch --dump text\|markdown` / scrape | Google 带 cookie **2/2 过**、不带 cookie 1/1 被拦；取字与 Chrome 逐字一致 |
| 2 | **本机 Chrome/Edge `--headless=new`**（临时 profile，用完即毁） | 要像素、JS 重兼容、obscura DOM 可疑时 | 中文截图正常（用户 0 配置也能用）；Google 无头 **11/11 命中 `/sorry/`**，11–17s/次 |
| 3 | **本机有头 Chrome/Edge**（临时 profile） | 硬墙：Google/百度验证码族 | 有头 **6/6 过**；代价 19–72s + 抢焦点 |
| 4 | **ego**（用户真实浏览器 / profile） | 需要既有登录态、扩展、用户已开的页面 | 复用真实会话，零重复登录 |
| 5 | **tabbit** | 以上都不适用 | 最后兜底 |

## 2. 判定短路（按顺序命中即停）

1. **只要文本 → 1**。1 返回空 / 超时 / 关键选择器缺失 → **2**。
2. **要截图且含 CJK → 2**。obscura 即使注入了字体也不作截图首选：自研渲染栈与 Blink 有像素差
   （字体修复只解决"豆腐"，不解决"像素一致"）。
3. **命中 `/sorry/`、reCAPTCHA、Cloudflare 挑战 → 3**，并挂上 cookie jar。
4. **需要用户登录 / 已登录上下文 → 4**。
5. **只有 tabbit 可用 → 5**。

## 3. 引擎级跳过：`google_browser` 不进档 2

`google_browser` 的序列是 **obscura(--stealth + jar) → 本机有头 → ego → tabbit**，
**跳过档 2（本地无头）**。依据（7 轮 16 arm + 5 轮 22 arm，`.tmp-shots/google-cookie-findings.md`）：

| arm | 形态 | 结果 |
|---|---|---|
| H1/H2 | 本机有头 Chrome（新 profile） | results 6/6 |
| S 系 | 无头 + 复用**有头整份 profile** | 连换新词也过（但 35 min 后衰减） |
| C1/C2 | 无头 + 新 profile + CDP 注入有头 jar | **blocked /sorry/ 3/3**（cookie 确认已随请求发出） |
| X 系 | 无头 + UA 覆盖去掉 HeadlessChrome | blocked |
| D 系 | 无头裸跑 | **blocked 11/11** |
| E 系 | obscura `--stealth`（±jar） | **results** |

**反向红线：不要**把"有头 cookie 注入无头"当方案（3/3 被拦）。cookie 是必要项但不够；
能过的是 ①带进整份有头 profile 的无头（插件用临时 profile，做不到）②obscura --stealth ③有头。

不敏感引擎（bing / baidu / so360 / sogou / ddg 及其 `*_browser`）**照用档 2**：
无头在那里是正常路径，去掉只会无谓拉长耗时并抢焦点。

> 运行时默认值已正确（union-search `OFFSHORE_BROWSER_ENGINES` 含 `google_browser` ⇒ headed），
> 本页要锁的是**口径**，不是再改一遍默认值。

## 4. 为什么不做自动跨通道 fallback

两套后端的状态（storage-dir / cookie / profile）不通用，自动重试等于换一个白板浏览器重抓一遍，
只会放大反爬命中并让"到底哪条通道在跑"变得不可观测。**只给判定规则，选择由人或模型按规则做。**

## 5. 与字体修复的关系（1.24.0 起）

obscura 自带渲染栈、不带任何字体，渲染层的字体目录默认是**空**的：
同一页 DOM 文本逐字相同，但截图 **11,017 B 全是豆腐**；`--font-dir C:/Windows/Fonts` 后
**34,384 B 正常**，启动耗时 167 ms → 132/174 ms（无代价）。

- 插件自 1.24.0 起按平台探测系统字体目录并默认注入（`obscuraFontDir: 'auto'`），
  零配置即可截中文；`off` 可关，绝对路径可覆盖，`obscuraArgs` 里自带 `--font-dir` 时用户赢。
- 前置条件：macOS/Linux 未装 CJK 字体包时，注入后仍是豆腐；
  `--font-dir` 只被 **render-enabled 构建**认（官方 stealth 归档是）。
- 因此**取字走档 1、取像素优先档 2** 的顺序不变——字体修复不改变阶梯。

## 6. 代价备忘

- 档 3 会**抢焦点**并占用 19–72s，不适合无人值守的批量任务；跑之前先问"这页真的必须过墙吗"。
- 档 2 每次冷启动都有固定开销；需要连续取像素时复用同一实例，不要一次调用起一个浏览器。
