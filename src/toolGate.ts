/**
 * src/toolGate.ts — 工具可见性门控的**纯判定**（零宿主依赖）。
 *
 * 背景：`bcdp_*` 工具体量最大（37 个），此前靠「活动 → 反注册」封印来省 schema
 * 成本。反注册有两个硬伤：
 *  ① 活动状态是**进程级布尔**，于是会话 A 的解锁必然漏给会话 B（lazy 实际是实例级）；
 *  ② 反注册会让 `ctx.tools.restrict()` / preset `toolFilter` 的静态名单失效。
 *
 * 现在把「谁此刻看得见哪个工具」收成这张规则表，注册面固定，可见性交给宿主的
 * `ToolRegistrationOptions.when`（false 时从**声明与派发**两者移除，逐 agent、
 * 逐 step 求值）。
 *
 * 判定顺序（唯一真值）：
 *   ① 无 agent（全局视图 / doctor / 装配期）   → true        fail-open
 *   ② depth > 0（子代理）                     → 白名单命中 ? true : false（含入口工具）
 *   ③ 入口工具 bcdp_help（根会话）            → true
 *   ④ injection === 'always'                  → true        历史行为，不分批
 *   ⑤ 非 core：分级开关 && kind 可翻译 && 评审已配置
 *   ⑥ 会话深度：batchRank(tool) < 本会话深度（非渐进制要求深度 > 0）
 *   ⑦ 任何异常                                → true        fail-open
 *
 * 子代理拿不到入口工具是**有意的**：入口是「把 37 个工具拖回上下文」的开关，
 * 子代理持开关等于 deny-by-default 形同虚设。
 *
 * 纯函数的意义：判定会跑在**每步每个可见工具**上，必须同步、无 IO、绝不抛错——
 * 抛错在宿主侧会被包成 `ToolActivationError` 并让整个 step 准备失败。
 */
import { BATCH_ORDER, batchOfTool, bareToolName, tierOfTool, type ToolInjection } from './toolTiers.ts'

/** 判定只需要 agent 的这两个字段（结构型：脱离 DI 框架也能 typecheck 与单测）。 */
export interface GateAgent {
  id?: string
  session?: {
    id?: string
    header?: { delegationDepth?: number }
  }
}

/** 一个会话的解锁记忆。 */
export interface GateSession {
  /** 已解锁的批次数（0–3）。 */
  depth: number
  /** 最后一次活动时间（ms），idle 回收按它逐会话清理。 */
  lastAt: number
}

/** 会话级解锁状态：sessionId → {depth,lastAt}。内存性是有意的（不落盘、不跨重启）。 */
export interface GateState {
  sessions: Map<string, GateSession>
}

/** 判定需要的配置级事实（每次求值重读 volatile 活引用）。 */
export interface GatePolicy {
  injection: ToolInjection
  /** 子代理白名单：工具名或面名（`browser`）。空数组 = 子代理零工具。 */
  subagentAllow: readonly string[]
  /** 该工具的分级开关是否打开（含 judge 的 key 判定由 judgeConfigured 负责）。 */
  tierOpen(tool: string): boolean
  /** 该通道能否翻译这个工具。 */
  kindSupports(tool: string): boolean
  /** 评审链是否已配置 Key。 */
  judgeConfigured: boolean
}

/** 常驻入口工具（根会话唯一无条件可见的一项）。 */
export const ALLOW_ENTRY = 'bcdp_help'

/** 面名：本插件只有一个面（浏览器）。子代理白名单里写它 = 全开。 */
export const BROWSER_SURFACE = 'browser'

export const createGateState = (): GateState => ({ sessions: new Map() })

/** agent 的会话 key：优先 session.id，其次 id；都缺 = 空串（全局槽，永不解锁）。 */
export const sessionKeyOf = (a?: GateAgent): string => {
  const sid = a?.session?.id
  if (typeof sid === 'string' && sid !== '') return sid
  const id = a?.id
  return typeof id === 'string' ? id : ''
}

/** 委派深度（子代理 > 0）。缺失/非法一律 0（按根会话处理，fail-open）。 */
export const depthOf = (a?: GateAgent): number => {
  const raw = a?.session?.header?.delegationDepth
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0
}

/**
 * 白名单命中：工具全名（`bcdp_click`）、裸名（`click`，前缀无关）或面名
 * （`browser`）任一命中即放行。undefined / 非字符串项被忽略，不抛错。
 */
export function allowListed(list: readonly string[] | undefined, tool: string): boolean {
  if (!Array.isArray(list) || list.length === 0) return false
  const bare = bareToolName(tool)
  for (const raw of list) {
    if (typeof raw !== 'string') continue
    const item = raw.trim()
    if (item === '') continue
    if (item === tool || item === BROWSER_SURFACE) return true
    if (bareToolName(item) === bare) return true
  }
  return false
}

/**
 * 唯一的可见性判定。异常一律 fail-open——判定绝不能让整步准备失败。
 */
export function gateAllows(
  agent: GateAgent | undefined,
  tool: string,
  state: GateState,
  p: GatePolicy,
): boolean {
  try {
    // ① 装配期 / 全局视图：不是会话，就不该被会话规则判死。
    if (agent == null) return true
    const child = depthOf(agent) > 0
    // ② 子代理：注入面白名单，默认空 = 零工具（入口也不给）。
    //    白名单放行的是**已开放的分级**，不是「无视开关的全量」——分级闸仍然
    //    叠在后面，否则子代理能拿到用户明明关掉的批。
    if (child && !allowListed(p.subagentAllow, tool)) return false
    // ③ 根会话的常驻入口。
    if (!child && bareToolName(tool) === bareToolName(ALLOW_ENTRY)) return true
    // ④ 分级闸（core 不参与开关/kind 收窄）。它先于 always/depth：
    //    开关与通道能力是硬锁，注入模式与解锁深度都不能绕过。
    const tier = tierOfTool(tool)
    if (tier !== 'core') {
      if (!p.tierOpen(tool)) return false
      if (!p.kindSupports(tool)) return false
      if (tier === 'judge' && !p.judgeConfigured) return false
    }
    // ⑤ 白名单放行的子代理：白名单即「完全解锁」，不看会话深度。
    if (child) return true
    // ⑥ always：历史行为，不分批、不看深度。
    if (p.injection === 'always') return true
    // ⑦ 会话深度闸：只读**本会话**，绝不跨会话取最大。
    const depth = state.sessions.get(sessionKeyOf(agent))?.depth ?? 0
    if (depth <= 0) return false
    if (tier === 'core') return true
    const rank = BATCH_ORDER.indexOf(batchOfTool(tool))
    if (rank >= 0) return rank < depth
    return true
  } catch {
    return true
  }
}

/**
 * 推进一个会话的解锁深度（幂等，封顶 BATCH_ORDER.length）。
 * **没有 sessionId 的调用不解锁**：否则全局/后台调用会把所有人一起解锁。
 * @returns 新的深度（0 = 未解锁）
 */
export function pulseSession(state: GateState, sessionId: string | undefined, now = Date.now()): number {
  if (typeof sessionId !== 'string' || sessionId === '') return 0
  const cur = state.sessions.get(sessionId)
  const depth = Math.min(BATCH_ORDER.length, (cur?.depth ?? 0) + 1)
  state.sessions.set(sessionId, { depth, lastAt: now })
  return depth
}

/**
 * 逐会话 idle 回收：删掉 lastAt 早于 now-ttlMs 的会话。
 * @returns 被清掉的会话 key（测试与 doctor 用）
 */
export function pruneSessions(state: GateState, ttlMs: number, now = Date.now()): string[] {
  const removed: string[] = []
  for (const [key, s] of state.sessions) {
    if (now - s.lastAt >= ttlMs) {
      state.sessions.delete(key)
      removed.push(key)
    }
  }
  return removed
}

/** 任一会话解锁过？（doctor / 面板用） */
export const anyUnlocked = (state: GateState): boolean => {
  for (const s of state.sessions.values()) if (s.depth > 0) return true
  return false
}

/** 某会话当前深度（0 = 未解锁）。 */
export const depthOfSession = (state: GateState, sessionId: string | undefined): number =>
  typeof sessionId === 'string' && sessionId !== '' ? (state.sessions.get(sessionId)?.depth ?? 0) : 0

/**
 * 宿主是否支持 `when`（ToolRegistrationOptions）。两种判据取并：
 *  - `tools.resolve` 存在（step 时激活解析器与 `when` 同批引入）；
 *  - `register` 声明了两个形参（`register(def, options)`；注意带默认值的参数
 *    不计入 `Function.length`，所以这只是辅助判据）。
 * 判不出 = false → 调用方退化到实例级并**明确 warn**，绝不静默。
 */
export function hostSupportsWhen(tools: unknown): boolean {
  const t = tools as { register?: (...a: never[]) => unknown; resolve?: unknown } | undefined
  if (t == null || typeof t.register !== 'function') return false
  if (typeof t.resolve === 'function') return true
  return t.register.length >= 2
}

/** doctor 用的一行摘要：`mode=when sessions=N depth=<sid8>=d ...`。 */
export function describeGate(state: GateState, mode: 'when' | 'legacy'): string {
  const rows = [...state.sessions.entries()]
    .filter(([, s]) => s.depth > 0)
    .sort((a, b) => b[1].lastAt - a[1].lastAt)
    .slice(0, 4)
    .map(([key, s]) => `${key.slice(0, 8)}=${s.depth}`)
  return `tool gate: mode=${mode} sessions=${state.sessions.size} depth=${rows.length > 0 ? rows.join(' ') : 'none'}`
}
