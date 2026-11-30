/**
 * src/quick-search-service.ts — quick-search 实例池的**宿主面**（1.20.0-rc.12 / task_1B.5）。
 *
 * 为什么需要这一层：`search-chrome.ts` 是**进程内**的实现细节——接管、回落、清单实例、
 * 按槽计时，全在模块里。但宿主侧有两类人要问它、还要动它：
 *
 *  - **doctor**：「现在有几个槽在跑？哪个是有头接管态？为什么还开着？」
 *  - **设置面板按钮**：「把这个槽切成有头窗口，我自己去过验证码」/「收摊，切回无头」。
 *
 * 这两类人都不能 `import` 实现细节（插件重装/内部重构就全炸），所以按 1.15.0 的既有做法
 * **提供一个跨插件服务**（`ctx.provide`），拿到的就是一个纯函数袋：方法是稳定的，
 * 返回结构是导出的类型，错误一律 `{ok:false, reason}` 不抛。
 *
 * 三态与语义保持与 `search-chrome.ts` 一致，不在这里做二次解释：
 *  - `pool()`  只列**在跑**的槽（1.18.0/rc.4 的契约，空池就是 `[]`）；
 *  - `slot()`  含 `'stopped'`（doctor 要的恰恰是「它没在跑」这个事实）；
 *  - `escalate()` / `revert()` 是同一件事的两个方向，profile 都**原样保留**。
 *
 * 服务名 `browser-quick-search`（不是 `browser-fetch`）：两者寿命与权限完全不同——
 * `browser-fetch` 是「借浏览器抓一页」，任何插件都能用；这个是「管我的临时 Chrome 进程池」，
 * 是宿主/面板的运维面。混在一起的后果是消费方顺手把用户的窗口杀了。
 */
import {
  DEFAULT_REVERT_AFTER_SUCCESSES,
  escalateQuickSearchChromeToHeaded,
  noteQuickSearchSuccess,
  quickSearchChromeStatus,
  quickSearchSlotStatus,
  revertQuickSearchChromeToHeadless,
  shutdownAllQuickSearchChrome,
  shutdownQuickSearchChrome,
  type ChromeSlotKey,
  type QuickSearchEscalation,
  type QuickSearchPoolStatus,
  type QuickSearchRevert,
  type QuickSearchSlotStatus,
} from './search-chrome.ts'

/** 跨插件服务名（`ctx.get(QUICK_SEARCH_SERVICE_NAME)`）。 */
export const QUICK_SEARCH_SERVICE_NAME = 'browser-quick-search'

/** 服务面版本：宿主/面板可以据此判断字段是否齐全（只增不改）。 */
export const QUICK_SEARCH_SERVICE_VERSION = 1

export interface QuickSearchServiceOptions {
  /** 状态目录覆盖（测试隔离用）；缺省 `resolveEgoStateDir()`——**每次调用时**解析，不在构造时固化。 */
  stateDir?: string
  /** 重起的空闲自毁窗口（ms）；缺省交给 `ensure` 的默认（90s）。 */
  keepAliveMs?: number
  /** Chrome 路径覆盖；缺省自动发现。 */
  chromePath?: string
  /** 等 pid 消失的上限（ms）；缺省 5s（Windows 上 kill 是异步的）。 */
  timeoutMs?: number
  /** 接管后连续成功几次回落到无头；缺省 `DEFAULT_REVERT_AFTER_SUCCESSES`（3）。 */
  revertAfter?: number
}

/**
 * 宿主面契约。**只增不改**：面板/doctor 会挨个调这些方法，删字段等于破坏方。
 *
 * 所有方法都幂等且永不抛：`escalate`/`revert`/`noteSuccess` 失败返回 `{ok:false, reason}`，
 * `shutdown*` 直接吞掉一切错误（卸载路径不该被二次异常打断）。
 */
export interface QuickSearchService {
  readonly name: typeof QUICK_SEARCH_SERVICE_NAME
  readonly version: typeof QUICK_SEARCH_SERVICE_VERSION
  /** 池视图：只列在跑的槽；`running` = 是否有任一槽在跑。 */
  pool(): QuickSearchPoolStatus
  /** 单槽视图，**含 `'stopped'`**；槽从没起过也返回 `{running:false, state:'stopped'}`。 */
  slot(slotKey?: ChromeSlotKey): Promise<QuickSearchSlotStatus>
  /** 无头 → 有头（同一 profile），供面板上的「我要自己过验证码」按钮。 */
  escalate(slotKey?: ChromeSlotKey): Promise<QuickSearchEscalation>
  /** 有头 → 无头（同一 profile），供面板上的「收摊」按钮；已无头则幂等。 */
  revert(slotKey?: ChromeSlotKey): Promise<QuickSearchRevert>
  /** 记一次成功（面板一般不用；doctor / 冒烟用例可以拿它模拟「N 次成功」）。 */
  noteSuccess(slotKey?: ChromeSlotKey): Promise<QuickSearchRevert>
  /** 关掉某槽（缺省 `'direct'`，与 1.18.0 兼容）。 */
  shutdown(slotKey?: ChromeSlotKey): Promise<void>
  /** 关掉所有槽 + 磁盘孤儿。 */
  shutdownAll(): Promise<void>
  /** 回落阈值（面板要显示「还差几次收摊」）。 */
  readonly revertAfterSuccesses: number
}

/**
 * 造一个服务实例。纯装配，不碰文件、不起进程——真正的动作发生在方法被调用时，
 * 这样 `apply()` 里 provide 一个是零成本的（DSH 里插件频繁挂载/卸载）。
 */
export function createQuickSearchService(options: QuickSearchServiceOptions = {}): QuickSearchService {
  const dir = options.stateDir
  const revertAfter = Math.max(1, Math.floor(options.revertAfter ?? DEFAULT_REVERT_AFTER_SUCCESSES))
  /** 只在真给了值时才带上可选字段（`exactOptionalPropertyTypes` 下传 `undefined` 不等价于缺省）。 */
  const restartOptions = (): { keepAliveMs?: number; chromePath?: string; timeoutMs?: number } => ({
    ...(options.keepAliveMs !== undefined ? { keepAliveMs: options.keepAliveMs } : {}),
    ...(options.chromePath !== undefined ? { chromePath: options.chromePath } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
  })

  return {
    name: QUICK_SEARCH_SERVICE_NAME,
    version: QUICK_SEARCH_SERVICE_VERSION,
    revertAfterSuccesses: revertAfter,
    pool: () => quickSearchChromeStatus(dir),
    slot: (slotKey) => quickSearchSlotStatus(dir, slotKey ?? 'direct'),
    escalate: (slotKey) => escalateQuickSearchChromeToHeaded(dir, slotKey ?? 'direct', restartOptions()),
    revert: (slotKey) => revertQuickSearchChromeToHeadless(dir, slotKey ?? 'direct', restartOptions()),
    noteSuccess: (slotKey) => noteQuickSearchSuccess(dir, slotKey ?? 'direct', { ...restartOptions(), revertAfter }),
    shutdown: (slotKey) => shutdownQuickSearchChrome(dir, slotKey ?? 'direct'),
    shutdownAll: () => shutdownAllQuickSearchChrome(dir),
  }
}
