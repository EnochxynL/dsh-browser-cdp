# Cookie 桥与代理组（1.21.0）

> 计划：`.agents/plans/browser-cookie-proxy`（F3 → F1 → F2）。本文只写「怎么用、怎么看、坏了怎么查」。

## 1. 两件事，别混在一起

| 层 | 管什么 | 谁读它 | 生效时机 |
|---|---|---|---|
| Cookie 库 | 登录态快照（按域存） | `bcdp_vault` / 面板 / 桥 | 立即（文件） |
| 代理组 | 浏览器进程的出口 | `resolveSlotProxy` → `--proxy-server` | **冷启动**（换代理必须重建槽） |

`browserProxy`（egress 层，1.20.0）仍是「**这个浏览器进程**用什么出口」的单值；代理组只是**在它为空时**
替他选一个。优先级：`硬闸` > `proxyMode:'direct'` > `proxyMode:'proxy'` > `proxyMode:'auto'` > 默认表。

## 2. Cookie 库

- 位置：`<resolveEgoStateDir()>/cookie-vault.json`（+ `.bak`）。原子写：tmp → bak → rename。
- 权限：POSIX 写后 `0600`；**Windows 无 chmod**，面板与 doctor 只承诺「本机明文」。
- 纪律：cookie **值**永不出现在日志、错误消息、工具输出或 doctor 报告里 —— 只有计数、域名、时间戳。
  这条由 `tests/cookie-vault-leak.test.ts`（静态零 console/logger + 动态金丝雀）守着。
- 用法：`bcdp_vault op=list|purge|remove` 管库；`op=capture|inject|bridge` 走桥。

## 3. Cookie 桥

```
captureCookiesToVault({ wsUrl, domains, label })   CDP Storage.getCookies → 按域过滤 → 入库
injectCookiesFromVault({ wsUrl, domains })         读库 → 按域过滤 → 滤过期 → 分批 Storage.setCookies
bridgeCookies(source, target)                      一步：source → 库 → target
```

**硬前提**：采集源必须 CDP 可达。`document.cookie` 只拿得到非 HttpOnly 的那一半，对 Google 这类站点等于没抓
（实测：2 条非 HttpOnly → `/sorry/`；4 条含 NID → 9 条结果）。所以 ego-cli 只有 CLI 通道时**必须显式报告能力受限**，
不能静默「成功」。`supportsCookieBridge` 的取值：cdp ✓ / ego-cli ✓（需 CDP）/ obscura ✓ / lightpanda ✗（未实测）/ tabbit ✗。

边界：按域围栏（只注入被请求的域）、过期跳过并计入 `skippedExpired`、分批（`COOKIE_BATCH` = 200）。

## 4. 代理组

```jsonc
{ "proxyGroup": ["127.0.0.1:30987", "http://127.0.0.1:7890"], "proxyMode": "auto", "proxyProbeTimeoutMs": 3000 }
```

- 只接受 `http://host:port`（裸 `host:port` 自动补全）；写 `https://` **明确报错** —— 这类代理是 HTTP CONNECT，
  `https://` 前缀只会得到一个看起来像「死代理」的 000。
- 探测双端点：`https://www.google.com/`（出海）+ `https://www.baidu.com/`（回国）。
  单端点无法判断好坏：只看 Google，国内直连必挂；只看百度，任何代理都能过。

| 形态 | http_code | 耗时 | errormsg | 判定 |
|---|---|---|---|---|
| 代理端口连不上 | 000 | < 10ms | Could not connect | `proxy-unreachable` |
| 代理活着但隧道被拒 | 000 | < 10ms | CONNECT tunnel failed, 500 | `proxy-tunnel-failed` |
| 代理活着但目标超时 | 000 | ≈ timeout | Operation timed out | `target-timeout` |
| 正常 | 2xx/3xx | 任意 | — | `ok` |

**「<1s 的 000」和「≈超时的 000」修法完全不同**，所以判定看耗时 + 错误文本，不看「000」这一个数字。

- 选择按用途：`selectProxyFor('overseas')` 只认海外可达，`('domestic')` 只认回国可达。探测结果缓存 30s。
- 三态：`auto` 选不到就**降级直连并给出原因**；`proxy` 选不到就失败（绝不静默降级）；`direct` 永不挂代理。
- 接槽：选出的地址写进同一个 `--proxy-server` 通道，槽复用仍靠 `record.proxy !== wantProxy` 杀旧建新。

## 5. 面板与 doctor

- 设置卡「Cookie 与代理」：可折叠抽屉（折叠态只进 localStorage 的 `bcdp.settings.fold.gProxy`）/ 模式下拉 / 代理组**逐条列表**（Enter 或「添加」入列，行尾 `×` 删除，最多 16 条，加入时归一化成 `http://host:port`）/ 探测超时，附明文存放警示与探测指引。
- `bcdp_proxy op=probe` 跑矩阵（会清缓存重探），`op=status` 只读缓存**不联网**。
- `bcdp_doctor` 两行：
  `cookie vault: N domain(s) / M cookie(s) at <path>`、`proxy group: … | mode=… | <缓存判定>` +
  `proxy active(overseas): <选中 | direct (no group) | direct (proxyMode=direct) | none usable>`。

## 6. 故障速查

| 症状 | 先看 | 多半是 |
|---|---|---|
| 外网引擎全挂、国内正常 | `bcdp_proxy op=probe` | 组里只有国内可达的代理（`domestic-only`） |
| 配了代理但像是直连 | doctor 的 `proxy active(overseas)` | `proxyMode=direct`，或组里没有可用项（降级了） |
| 改了代理没生效 | doctor 的 `proxy group` | `--proxy-server` 是进程级：要等槽重建（冷启动） |
| 桥完之后站点还是要验证码 | `supportsCookieBridge` / capture 的 `degraded` | 只拿到非 HttpOnly 的一半；cookie 也不保证过反爬 |
| 注入条数比库里少 | `skippedExpired` | 过期 cookie 被跳过（按设计） |
| 库读不出来 | `cookie vault: unreadable (...)` | 文件坏了：`readVault` 会回退 `.bak`，再坏就是空库 |
