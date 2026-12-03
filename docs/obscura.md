# obscura 后端（受管无头 CDP，可选通道）

> 第五类连接通道。与 CDP 端点 / 本机 ego CLI / Tabbit CLI / Lightpanda 并列，
> 在设置面板里是一条**本机单例**连接行。

## 它是什么

[obscura](https://github.com/) 是一个原生跨平台的无头 CDP 服务器（本机实测 0.2.7，
`Browser: Chrome/145.0.0.0`）。与 Lightpanda 的根本差别是**它真的跑 JS**：
`Runtime.evaluate`、`Input.*`、`DOM.*`、`Page.captureScreenshot` 全部可用，
所以 `bcdp_*` 在它上面的可用度等同于 Chrome——除了没有窗口。

- **二进制只探测、不打包、不下载**：obscura 的二进制内含 GPL 片段，随插件分发有
  许可风险。插件按顺序探测：显式 `servePath` → `C:/Program Files/opt/obscura-x86_64-windows-stealth/obscura.exe`
  → `%LOCALAPPDATA%/obscura/obscura.exe` → `~/.dsh/cache/dsh-browser-cdp/bin/obscura.exe` → PATH 上的 `obscura`。
- **托管生命周期**：插件拉起 `obscura serve`、复用同一个实例、停用时 kill-tree。
  与受管 Chrome / Lightpanda **互斥**（同一台机器只有一个受管实例槽位）。
- **单例**：一台机器一条 obscura 连接行；第二次添加会被拒绝。

## 为什么它不能走「注入端点」那条路（关键设计）

**obscura 的浏览器状态是 per-websocket 的**（本机实测）：

| 实验 | 结果 |
|---|---|
| 连接 A 建页、导航、写 cookie | A 里 `document.cookie` 有值 |
| A 断开，B 新建并导航同域 | B 里 `document.cookie` 为空 |
| B 用 A 的 targetId attach | `Target not found` |
| B 列 target | `{"targetInfos":[]}`，编号从 `page-1` 重新开始 |
| 同一条连接内建两个 target | `page-1` / `page-2` 并存，互不干扰 |

所以插件**不能**用 `injectsEndpoint: true`（那条路每次工具调用都新起一个进程、
新开一条 ws，等于每次都换一个白板浏览器）。obscura 通道实现的是 `exec`：宿主侧
常驻**一条** ws，页面与 cookie 在这条连接内保持一致（`src/obscura/session.ts`）。

## 能力与限制（诚实说明）

| 项 | 状态 |
|---|---|
| 渲染 JS / 求值 / 截图 / 输入 / DOM | ✅ 可用（`bcdp_navigate` / `js` / `screenshot` / `click` / `fill` / `key` / `hover` / `select` / `check` / `scroll` / `snapshot` / `read_element` / `tab` / `wait` / `script` / `http` / `page_info`） |
| 验证码 | ❌ **无窗口，人无法介入**。检测到就报错，请切到有头通道（CDP / ego CLI） |
| 上传 / 下载 / 原生对话框 | ❌ 需要浏览器 UI 或宿主文件通道 |
| `bcdp_drag` | ❌ 无真视口，拖拽落点无法验证 |
| `bcdp_cdp`（原始帧透传） | ❌ 会绕过本通道的单连接语义 |
| cookie | ⚠️ **只在 serve 进程重启后**从 `--storage-dir` 恢复；同一进程内换连接不共享 |
| 观察窗画面 | ⚠️ screencast 是 **activity-driven**：页面静止时几乎不出帧（实测静止 2.5s 一帧），不是卡死 |
| `file://` 导航 | ❌ 默认关闭（引擎侧 `--allow-file-access` 未开） |
| 回环 / 私网地址 | ✅ 插件**始终**传 `--allow-private-network`（引擎默认阻断，不传则本地页面全不可达） |

不支持的工具在激活 obscura 时会**从工具表里封印**（`src/toolKinds.ts`），
调用会拿到一条明确错误，**不会回退到 ego 路径**去驱动你自己的浏览器。

## 配置

| 字段 | 说明 |
|---|---|
| `servePath` | 留空 = 自动探测（见上）。写入设置面板的行内输入框。 |
| `storageDir` | cookie 落盘目录。留空 = `~/.dsh/cache/dsh-browser-cdp/obscura-profile`。 |
| `stealth` | 默认开：一致化指纹 + TLS impersonation + tracker 拦截。关掉会显著提高国内引擎风控命中率。 |
| `obscuraArgs` | 顶层配置，追加到 `obscura serve` argv。**托管 flag 不可覆盖**：`--host` / `--port` / `--address` / `--workers` / `--ready-file` 会被连同取值一起剔除。 |
| `obscuraFontDir` | 1.24.0 起：`--font-dir` 的来源。`auto`（默认）= 按平台探测存在的系统字体目录，全量传入（Windows `C:/Windows/Fonts`；macOS 系统/本地/用户三处；Linux 系统/local/XDG/\~/.fonts）；`off` 或清空 = 不传（即 1.23.x 行为，截图中文为豆腐）；绝对路径 = 原样传入。`obscuraArgs` 里自带 `--font-dir` 时**用户赢**，插件不重复注入。 |

托管侧固定：`--workers 1`（单例语义）、`--allow-private-network`、`--storage-dir`、`--ready-file <系统临时目录的原生路径>`，
以及 1.24.0 起的 `--font-dir <每个系统字体目录>`（`obscuraFontDir` 可关/可覆盖）。

> 字体这一档是 **render 层**开关：根命令 `obscura --help` 不列 `--font-dir`，`obscura serve --help` 才列
> ——早前"CLI 没有任何字体开关"的结论就是只看了根命令（findings A2）。只认 TTF/TTC/OTF/OTC（woff2 无效），
> 且只有 render-enabled 构建生效；macOS/Linux 未装 CJK 字体包时注入后仍为豆腐。

## 与 union-search 的联动

`browser-fetch` 可以跑在 obscura 上（它就是一条普通 CDP 接续）。百度 SERP 实测
3 次里 2 次成功、1 次落到 `bioc-static.cdn.bcebos.com/pages/ds_svcp.html`
（标题「百度安全验证」）。`detectDomesticBotWall` 现在对**落点域名**和**<title>**
两路都判，命中即报 bot-wall 并把实际落点 URL 带进错误文案。

## 排查

- `bcdp_doctor`：obscura 身份行（`product` / `pid` / 端点 / `servePath` / `storageDir`），
  可与 lightpanda / ego-LITE / ego app 区分开。
- `bcdp_status`：`backend: 'obscura'`，`raw` 里带 target 清单，`fonts` 字段是解析后的字体目录（与 `bcdp_doctor` 同一条 `obscura fonts:` 行）。
- **截图中文是豆腐？** 先看 `bcdp_doctor` / `bcdp_status` 的 `obscura fonts:` 行：
  `(auto)` 后面应列出实际字体目录；`off` / `unresolved` / `(from obscuraArgs)`
  分别表示关掉了、平台没找到字体目录、用户自己在 `obscuraArgs` 里钉了 `--font-dir`。
  改完配置必须**冷启**（detach/重连触发新 serve），volatile 字段不热生效。
  一条命令自证：`node scripts/cjk-font-acceptance.mjs`（无字体/带字体两臂对照，
  断言 PNG ≥ 25 KB；本机基线 11,017 B → 34,384 B）。
- 起不来：先手动跑一次 `obscura serve --help`，确认二进制在此机器上能执行；
  再看 `bcdp_doctor` 报的 `servePath` 是不是你要的那个。
