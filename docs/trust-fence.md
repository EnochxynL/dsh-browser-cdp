# 观察窗信任栅栏：从 cookie 判断式到宿主裁决

> 面向维护者与安全审查者。解释 `/api/bcdp/*` 的认证栅栏为什么长现在这样，
> 以及它与上游 `dsh-ego-browser` #115/#116 属于同一问题的不同解法。

## 一句话

**认证裁决权归宿主，不归插件。** 插件只问「这个请求能不能到达我的路由」，
不自己猜凭据长什么样。

## 三代方案对照

| 代际 | 做法 | 判断依据 | 验签 | 换凭据体系后 | 出处 |
|---|---|---|---|---|---|
| 无栅栏 | 精确路径路由先于宿主 `/api` 前缀信任栅栏匹配，handler 直接应答 | 无 | — | 裸奔 | 修复前 |
| ① cookie 判断式 | 插件自己要求请求带 `dsh-auth-<processKey>` cookie | cookie **存在** | **不验** | **永久 401** | `391d547` |
| ② 作用域修正 | guard 只包自己的路由注册，不改宿主全局 `register` | 同 ① | 同 ① | 同 ① | `a4a130c` |
| ③ 宿主裁决 | `ctx.get('connection').requestRejection({headers})` → `401 \| 403 \| undefined` | 宿主当前有效的认证体系 | **宿主验签** | 自动跟随 | `5b72ed3`（issue #21，1.15.5） |

> 注意：② 不是从 ① 到 ③ 的中间态，它只是修 guard 的作用范围，
> 判断依据仍是 cookie 嗅探。真正的代际跨越是 ③。

## 为什么 ① 不够：两个具体后果

1. **换了 BrowserAuth 就永久 401。** `@iasiv5/dsh-skip-browser-auth` 按设计不再签发
   `dsh-auth-*`，改用 Host/Origin/Sec-Fetch-Site 栅栏授权。① 的插件会把它的
   合法请求全部拦死。
2. **能伪造。** ① 只看 cookie 在不在、不验签——`curl` 加一个
   `dsh-auth-test=1` 就能通过。这是「凭据痕迹」层，不是认证。

## 现在的实现（③）

位置：`src/cast-server.ts` 的 trust fence 段。

```ts
const rejectionOf = (req) => {
  const trust = hostTrust()                      // 懒解析 ctx.get('connection')
  if (trust) {
    try { return trust.requestRejection({ headers: req.headers }) } catch { /* 落到兜底 */ }
  }
  return legacyTrusted(req) ? undefined : 401    // 老引擎兜底
}
```

要点：

- **懒解析，不在 init 快照**：`connection` 服务可能晚于本插件挂载，
  快照会把旧路径永久冻结。
- **403 / 401 分流**：与宿主 reject 语义一致（forbidden / unauthorized）。
- **作用域隔离**：只包装本插件自己的注册（shadow object），
  不 patch 宿主 `webServer` 单例，别的插件路由语义不变。
- **栅栏抛错不放行**：落到 cookie 兜底，cross-site 仍被拒。

## 与上游 #115 / PR #116 的关系

- 上游 `Fisfzy` / `omdsh-dev` 的 **#115**：DSH Desktop `0.2.3-alpha.2` 改用 Electron
  主进程专用凭据，不再用旧 Web Cookie；插件仍按旧 cookie 判断 → 合法 Desktop
  请求被判 401，侧栏空白。
- 上游 **PR #116**：给路由注册加 `auth: "required"`（宿主路由级认证）+ legacy 兜底。
- **本插件 issue #21（`5b72ed3`，1.15.5）**：同一目标，用 `requestRejection` 实现。
  两者都是「把裁决交给宿主」，只是调的宿主 API 不同。

## 已知残留风险（诚实记录）

`legacyTrusted` 的 cookie 嗅探仍作为**老引擎兜底**存在：
无 `connection` 服务（< 0.2.x）或栅栏抛错时才走到。

风险场景：将来宿主升到 0.2.3+ **且**移除 `requestRejection` **且**不再签发
`dsh-auth-*` cookie 时，兜底会成为唯一路径 → 重蹈 #115 的 401。

缓解方向（未实施）：给兜底加 `auth: "required"` 能力探测，或干脆移除 cookie
嗅探改为 fail-open 前先探测宿主能力。当前宿主 `0.2.2-rc.5` 仍含
`requestRejection`，走不到兜底。

## 验证

- `tests/cast-server-trust-fence.test.ts` 6 例：放行 / 401 伪造 cookie / 403 /
  旧引擎兜底 / 栅栏抛错兜底 / 服务后挂载仍能接上。
- farm 验证：在 `0.2.3-alpha.2` 宿主上确认侧栏不再 401、能出画面。
