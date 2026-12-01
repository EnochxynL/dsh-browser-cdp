# 浏览器代理与实例池

> 来源：`.agents/plans/browser-proxy-egress/`（Phase 0–6 全量落地的总结章）。
> 本文只讲**怎么用、怎么看、怎么修**；设计与取舍的证据链在计划的 `findings.md`。

## 1. 两层出口：HTTP 层与浏览器层

本栈里「走代理」有两件事，字段、生命周期、失败模式都不同，**故意不合并**：

| | HTTP 层 | 浏览器层 |
|---|---|---|
| 配置字段 | `httpsProxy` | `browserProxy` |
| 谁在用 | 本进程内的 fetch（ALPN 直连 / CONNECT 隧道） | Chrome 进程的 `--proxy-server` |
| 生效时机 | **改完立即生效**（每请求读配置） | **该槽浏览器冷启动时生效** |
| 挂在谁身上 | dsh-union-search 的引擎取值链 | dsh-browser-cdp 的 quickSearch 实例池 |
| 典型故障 | 代理没起 → 连接错误（立刻可见） | 改了不生效 → 搜出来还是老出口（看不见） |

把两者合成一个输入框是本计划从头防到脚的错：用户改完浏览器层，下一次搜索仍走老出口，
因为 `--proxy-server` 是**进程级参数**，只在该进程启动时读一次。面板因此把两层分成两个
输入框、两段说明。

## 2. 槽（slot）语义

浏览器层按**出口**分槽，粒度锁死三类：

- `direct` —— 直连
- `proxy` —— 走 `browserProxy`
- `engine:<id>` —— 预留：按引擎单起（下一计划的 purpose 选优只能在这些槽里选）

出口相同的引擎**复用同一个 Chrome**（同 profile、同 `--proxy-server`）；换出口就换槽，
旧槽闲置后被回收。槽是常驻的，各自独立计时，互不影响。

## 3. 冷启动生效（最常见的困惑）

改 `browserProxy` 之后：

1. 面板里保存 → 配置已落盘，但**正在跑的 Chrome 不会变**（`--proxy-server` 不可热改）；
2. 要么等该槽空闲回收后再搜一次（新进程读新值）；
3. 要么在面板「浏览器实例池」里用 **刷新** 看当前槽，或用 `bcdp_doctor` 核代理的
   **生效值与来源**（settings / 用户 env / 都没配），有覆盖时它会喊 OVERRIDES。

代理值只接受 `host:port` / `http://host:port` / `socks5://host:port` 等四种 scheme；
**含 `@` 的值会被拒绝并回落直连**——带认证的写法会让用户名密码明文出现在进程命令行里
（任何进程列表可见）。

## 4. 硬闸（hard gate）

两类引擎永远直连，即使配置里显式写了 `proxy`：

- HTTP 层：`baidu` / `so360` / `so360-baike` / `so360-image` / `so360-news`
- 浏览器层：`baidu_browser` / `so360_browser` / `sogou_browser`

原因是被实测证明的：国内引擎经代理会 `ECONNRESET`（或直接触发风控墙）。面板上这些行
**不给开关**，只显示「已硬闸直连」——「可切换但写入无效」比不画更坏，用户会以为是自己
点错了。

## 5. 档位决定有头/无头

- **外网浏览器档**（`brave_browser` / `ecosia_browser` / `mojeek_browser` / `yandex_browser`）
  恒 **有头**，且缺省走 `proxy` 槽。依据是真机复测：无头下 yandex 直接超时（人机验证
  探测根本跑不到，所以「撞墙再升级」这条链没有触发点），有头才 200。
- 其余（国内档、未知）**无头**。有头只在真的需要人眼看窗口时才开。

出口选择**不能**改变档位：`browserEgress: { yandex_browser: 'direct' }` 仍然有头。

## 6. 人工过验证码

1. 面板池里某槽是「无头」→ 点 **打开浏览器窗口**（= `escalate`，同 profile，杀无头起有头，
   **不删 profile**）；
2. 在弹出的窗口里人工过一次验证码/挑战；
3. 之后该槽连续成功 3 次（或闲置到期）自动回落到无头，profile 保留，cookie 继续可用。

手动通道（等同面板按钮，供终端/脚本用）：

```js
const svc = ctx.get('browser-quick-search')   // dsh-browser-cdp >= 1.20.0
svc.pool()                                     // { running, slots:[{key,pid,port,proxy,headless,state}] }
await svc.escalate('proxy')                    // 无头 → 有头
await svc.revert('proxy')                      // 有头 → 无头（幂等）
svc.revertAfterSuccesses                       // 回落阈值
```

## 7. 面板（dsh-union-search 设置页）

「代理与浏览器」区块（0.23.0）：

- 两个输入框：HTTP 层代理（热）/ 浏览器层代理（冷启动）；
- **两张 egress 表**：HTTP 层列出缺省走代理的 `ddg`/`ddg-lite` + 5 家硬闸；
  浏览器层列出外网四家（恒有头）+ 3 家硬闸；
- **浏览器实例池**：每槽 key / pid / 端口 / proxy / 状态（有头·无头·未运行）+「打开浏览器窗口」；
  服务拿不到时明确写「dsh-browser-cdp 未安装或版本过低」，**不画空池**；
- **探测**：一次同时打直连与代理，回四态 —— 都通 / 只直连通 / 只代理通 / 都不通，
  并把「探测本身失败」与「两边都不通」分开报。

桥接路由（都过 0.18.0 起的统一准入闸门）：

| 路由 | 作用 |
|---|---|
| `POST /api/dsh-union-search-settings/proxy-probe` | 直连+代理各打一组探针，回 `verdict.state` 四态 |
| `POST /api/dsh-union-search-settings/pool-status` | 池视图（`available:false` + reason 表示服务缺失） |
| `POST /api/dsh-union-search-settings/pool-headed` | `{slotKey}` → 升为有头（槽键白名单 `direct|proxy|engine:<id>`） |

## 8. `bcdp_doctor` 输出怎么读

- `proxy (browser layer): <值>（来源）` —— 给**生效值 + 来源**，不是配置项原文；
  用户 env 覆盖 settings 时会带 `OVERRIDES …` 与被覆盖值；
- `proxy: (none configured)` —— 同时指路「`--proxy-server` 塞 `chromeArgs` 会被过滤」，
  这是历史坑：`chromeArgs` 是白名单过滤的，写代理进去是静默无效；
- `quick-search slots:` —— `direct`/`proxy` **恒定报**（stopped 也报，否则「没起过」
  和「刚被回收」看起来一样）；`engine:<id>` 只在真起过后出现；有头态带
  `(headed; N/3 → auto-revert)`。

## 9. 故障速查

| 现象 | 先查 |
|---|---|
| 改了 `browserProxy` 没变化 | 正常：进程级参数，要等该槽冷启动（见 §3） |
| 面板池是空的 | 还没起过浏览器档搜索；「服务缺失」会另写一句，不会画成空池 |
| 面板说拿不到池 | 装 dsh-browser-cdp >= 1.20.0（`browser-quick-search` 服务自 1.20.0 提供） |
| 全站空壳（`empty-serp`） | 冷 profile 首次访问的静默壳：打开有头窗口人工搜一次（见 §6） |
| yandex 超时 | 无头；确认它是外网档（恒有头），别用 `browserEgress: direct` 推论档位 |
| 代理写了却直连 | 值含 `@`/`空格`/scheme 不在四种里，或端口越界 → 已回落并在 `note` 里说明 |
