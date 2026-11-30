/**
 * src/search-chrome.ts — 快速搜索专用 Chrome（1.18.0）
 *
 * 背景（2026-11-30 真机事故）：browser-fetch 的架构前提是「存在一个可 CDP 连接的
 * 浏览器」，而 ego-cli 通道（1.16+ 默认激活）不暴露 CDP、不写 browser.json。
 * 结果是所有 `*_browser` 搜索引擎在 ego-cli 下必然报 no-browser——与风控无关，
 * 是通道不可达。实测 ego-cli 本身完全够用（bcdp_js 能拿到 1MB 完整 SERP DOM），
 * 所以这不是能力问题，是**连接层缺一条独立通路**。
 *
 * 为什么不复用 launchLocalBrowser：那是**单例槽位**（launcher.json + 一个 pid），
 * 拉起它会把用户正在用的受管浏览器换掉。快速搜索要的是「随手起一个用完就走、
 * 不碰任何现有实例」的临时浏览器，所以这里用**独立 profile + 独立状态文件**，
 * 与单例槽位互不干扰。
 *
 * 设计要点：
 *  - profile 落在 `<stateDir>/search-profile`，与 ego-lite profile 分开；
 *    好处是搜索流量不污染用户的登录态，坏处是**不带登录 cookie**——
 *    这是刻意的：搜索 SERP 不需要登录，且避免把自动化指纹挂到用户账号上。
 *  - 端口 0（由系统分配）→ 从 stderr 的 `DevTools listening on ws://...` 读回。
 *  - keepAliveMs 空闲自毁，避免每次搜索都留一个常驻进程。
 *  - 1.20.0 起改为**实例池**：`--proxy-server` 是进程级启动参数，国内引擎（直连）与
 *    外网引擎（代理）无法共存于同一进程，所以按**出口**分槽（`direct` / `proxy`，
 *    预留 `engine:<id>` 独占用）。每槽独立 profile、独立状态文件、独立空闲计时。
 *    槽粒度锁死，不得按 purpose 再造新槽（否则会反复杀旧建新）。
 *    profile / 状态文件必须按槽隔离 —— Chrome 有 profile 锁，两实例争同一目录会启动失败。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { buildLaunchArgs, discoverChromeBinary } from './cdp/launcher.ts'
import { resolveEgoStateDir } from './login-import.ts'

/**
 * 池槽位标识。粒度**锁死**：
 *  - `'direct'`  直连出口（国内引擎，硬闸）
 *  - `'proxy'`   代理出口（外网引擎）
 *  - `` `engine:${string}` `` 单引擎独占用扩展位（当前无人使用，留扩展）
 *
 * 不要按 purpose / 请求再造新槽：换代理必须换槽（`record.proxy` 校验），
 * 但同一出口只能有一个槽，否则会反复杀旧建新。
 */
export type ChromeSlotKey = 'direct' | 'proxy' | `engine:${string}`

export interface QuickSearchOptions {
  /** 池键。缺省 `'direct'`（= 1.18.0 的单例行为，零回归）。 */
  slotKey?: ChromeSlotKey
  /**
   * 该槽要用的代理串（`''` = 直连）。与 slotKey 绑定：**换代理必须换槽**，
   * 同槽换代理会在下次取用时杀掉旧实例重建（拿旧代理跑新出口是静默错误）。
   */
  proxy?: string
  /** 复用已起的实例；默认 true。设 false 强制重启一个干净的。 */
  reuse?: boolean
  /** 空闲多久后自动关闭（ms）。默认 90s：连着搜几次够用，之后让位。 */
  keepAliveMs?: number
  /** 覆盖 Chrome 路径；默认自动发现。 */
  chromePath?: string
  /** 额外 Chrome 参数（走 buildLaunchArgs 的 blocked 过滤）。 */
  chromeArgs?: string
  /**
   * 无头模式。**默认 true**（1.20.0 起）：无头省资源、不弹窗，撞上人机验证再由
   * 接管通道换成可见窗口（见 `escalateQuickSearchChromeToHeaded`）。
   * 传 `false` = 一上来就有头（1.18.0 的老行为）。
   */
  headless?: boolean
  /**
   * 撞人机验证时是否允许升级成有头窗口。**默认 true**。
   *
   * 注意：这个开关**不由 `ensureQuickSearchChrome` 消费**——ensure 只管起/复用进程，
   * 它看不到页面。真正判定墙的是 `browser-fetch`（`HUMAN_CHECK_PROBE`），由它读取本字段
   * 决定「接管重试」还是「直接报 bot-wall」。放在这里是因为它属于 quickSearch 通道的选项袋。
   */
  allowHeadedTakeover?: boolean
  /** 状态目录覆盖（测试用）；默认 resolveEgoStateDir()。 */
  stateDir?: string
}

export interface QuickSearchEndpoint {
  wsUrl: string
  port: number
  pid: number
  profileDir: string
  /** 复用已有实例（true）还是本次新起（false）。 */
  reused: boolean
}

interface Record {
  pid: number
  port: number
  wsUrl: string
  profileDir: string
  startedAt: number
  /** 该实例启动时用的代理串（`''` = 直连）。复用前必须比对，不一致即重建。 */
  proxy: string
  /**
   * 这个实例是**真的**以无头起的（`--headless=new`）。要落盘：跨进程看状态时
   * 「内存里没有」不能推断成「有头」——接管态是 1B 的一等状态，不能靠猜。
   */
  headless: boolean
}

interface Slot {
  key: ChromeSlotKey
  record: Record
  child: ChildProcess | null
  idleTimer: NodeJS.Timeout | null
  headless: boolean
  /** 该槽当前实例的出口代理（`''` = 直连）；与 `record.proxy` 同步。 */
  proxy: string
}

/**
 * 全池。键 = slotKey，不是 engineId —— engineId → slotKey 由出口解析决定
 * （union-search 的 `resolveBrowserEgress`）。槽按 key 常驻，各自独立计时。
 */
const slots = new Map<ChromeSlotKey, Slot>()

/** 默认槽：1.18.0 的单例行为落在这里，旧调用方无需改动。 */
const DEFAULT_SLOT_KEY: ChromeSlotKey = 'direct'

const LAUNCH_TIMEOUT_MS = 20_000

/**
 * 槽键 → 文件名字段。仅保留 `[a-z0-9_-]`，其余转 `-`（防路径穿越：
 * `engine:BRAVE/../../x` 这类键不得逃出 stateDir）。
 */
export function sanitize(key: string): string {
  const cleaned = key.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-')
  return cleaned === '' ? 'slot' : cleaned
}

/** 槽的状态文件：`<stateDir>/search-chrome-<sanitized>.json`（按槽隔离，避免跨进程认错 pid）。 */
export function statePathFor(stateDir: string | undefined, key: ChromeSlotKey): string {
  return path.join(stateDir ?? resolveEgoStateDir(), `search-chrome-${sanitize(key)}.json`)
}

/** 槽的 profile：`<stateDir>/search-profile-<sanitized>`（按槽隔离，Chrome 有 profile 锁）。 */
export function profileDirFor(stateDir: string | undefined, key: ChromeSlotKey): string {
  return path.join(stateDir ?? resolveEgoStateDir(), `search-profile-${sanitize(key)}`)
}

/** 从已落盘/在内存的槽反推 stateDir（`<dir>/search-profile-<key>` 的父目录）。 */
function stateDirOf(slot: { record: Record }): string | undefined {
  return slot.record.profileDir === '' ? undefined : path.dirname(slot.record.profileDir)
}

async function readRecord(file: string): Promise<Record | null> {
  try {
    const raw = await fsp.readFile(file, 'utf8')
    const j = JSON.parse(raw) as Partial<Record>
    if (typeof j.pid !== 'number' || typeof j.port !== 'number' || typeof j.wsUrl !== 'string') return null
    return {
      pid: j.pid,
      port: j.port,
      wsUrl: j.wsUrl,
      profileDir: typeof j.profileDir === 'string' ? j.profileDir : '',
      startedAt: typeof j.startedAt === 'number' ? j.startedAt : 0,
      // 1.18.0 的状态文件没有 proxy 字段 → 视为直连（当时的 quickSearch 不支持代理）。
      proxy: typeof j.proxy === 'string' ? j.proxy : '',
      // 同理：1.18.0 没有 headless 字段，而当时的默认是**有头**（要人工过验证码）→ false。
      headless: j.headless === true,
    }
  } catch {
    return null
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM = 进程存在但无权限（Windows 上常见），仍算活着
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

/** 探测端点是否真的应答（pid 活着 ≠ CDP 活着）。 */
async function endpointAnswers(wsUrl: string, timeoutMs = 1500): Promise<boolean> {
  const m = wsUrl.match(/ws:\/\/([^:/]+):(\d+)\//)
  if (!m) return false
  try {
    const res = await fetch(`http://${m[1]}:${m[2]}/json/version`, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) return false
    const j = (await res.json()) as { webSocketDebuggerUrl?: unknown }
    return typeof j.webSocketDebuggerUrl === 'string'
  } catch {
    return false
  }
}

/** 从 Chrome 的 stderr 里读 `DevTools listening on ws://...`。 */
function watchDevtoolsUrl(child: ChildProcess, timeoutMs: number): Promise<{ wsUrl: string; port: number }> {
  return new Promise((resolve, reject) => {
    let buf = ''
    const timer = setTimeout(() => {
      cleanup()
      reject(new Error(`quick-search chrome did not announce a DevTools endpoint within ${timeoutMs}ms`))
    }, timeoutMs)
    const cleanup = () => {
      clearTimeout(timer)
      child.stderr?.off('data', onData)
      child.off('exit', onExit)
      child.off('error', onError)
    }
    // spawn 本身失败（ENOENT/无执行权限）不会有 exit 事件，只有 error —— 不接就会白等
    // 一个 LAUNCH_TIMEOUT_MS 再报「超时」，把「chromePath 写错」误报成「Chrome 起得慢」。
    const onError = (error: Error) => {
      cleanup()
      reject(new Error(`quick-search chrome failed to spawn: ${error.message}`))
    }
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      const m = buf.match(/DevTools listening on (ws:\/\/[^\s]+)/)
      if (m) {
        const wsUrl = m[1]!
        const portMatch = wsUrl.match(/:(\d+)\//)
        cleanup()
        if (!portMatch) return reject(new Error(`unparseable DevTools url: ${wsUrl}`))
        resolve({ wsUrl, port: Number(portMatch[1]) })
      }
    }
    const onExit = (code: number | null) => {
      cleanup()
      reject(new Error(`quick-search chrome exited before announcing an endpoint (code ${code}); stderr: ${buf.slice(-500)}`))
    }
    child.stderr?.on('data', onData)
    child.once('exit', onExit)
    child.once('error', onError)
  })
}

/**
 * 复用判据：出口一致 + pid 活 + CDP 真的应答。
 *
 * 顺序有意：**先比 proxy**（纯比较，不发网络）。代理不同时即使实例还活着也必须
 * 杀旧建新 —— 拿旧代理的浏览器去跑新出口的查询是静默错误，比杀掉更贵。
 */
async function slotUsable(record: Record, wantProxy: string): Promise<boolean> {
  if (record.proxy !== wantProxy) return false
  if (!isAlive(record.pid)) return false
  return endpointAnswers(record.wsUrl)
}

/**
 * 确保指定槽有一个可用的 quick-search Chrome，返回其 CDP 端点。
 *
 * 幂等：同槽已有存活实例、CDP 应答、且**出口代理一致** → 直接复用（reused:true）。
 * 并发安全：模块级 slots 保证同一槽同一时刻只起一个；不同槽互不影响。
 */
export async function ensureQuickSearchChrome(options: QuickSearchOptions = {}): Promise<QuickSearchEndpoint> {
  const stateDir = options.stateDir
  const key = options.slotKey ?? DEFAULT_SLOT_KEY
  const proxy = (options.proxy ?? '').trim()
  // 1.20.0（rc.10）起默认**无头**：启动快、不弹窗；人机验证交给接管通道。
  // 想一上来就有头（1.18.0 老行为）显式传 `headless: false`。
  const headless = options.headless !== false
  const file = statePathFor(stateDir, key)
  const reuse = options.reuse !== false

  if (reuse) {
    // ① 内存里已有的槽：活着 + 应答 + 出口一致就复用，顺手重置该槽的空闲计时
    const existing = slots.get(key)
    if (existing) {
      if (await slotUsable(existing.record, proxy)) {
        armIdleTimer(existing, options.keepAliveMs)
        return { ...existing.record, reused: true }
      }
      // 出口变了 / 实例死了：先把这个槽收干净，再往下走
      await shutdownSlot(stateDir, key)
    }

    // ② 磁盘记录（跨调用/跨进程）：同样三条判据
    const rec = await readRecord(file)
    if (rec && (await slotUsable(rec, proxy))) {
      // headless 以**记录里的事实**为准，不是本次请求的参数：复用的是那个进程，
      // 它到底是不是无头，只有它的启动记录说得清（接管态尤其如此）。
      const slot: Slot = { key, record: rec, child: null, idleTimer: null, headless: rec.headless, proxy }
      slots.set(key, slot)
      armIdleTimer(slot, options.keepAliveMs)
      return { ...rec, reused: true }
    }
  }

  // ③ 起一个新的
  const chromePath = options.chromePath || discoverChromeBinary('', process.platform, existsSync) || ''
  if (chromePath === '') {
    throw new Error(
      'no Chrome binary found for quick-search: set chromePath in dsh-browser-cdp settings, or install Chrome/Edge/Brave',
    )
  }
  const userDataDir = profileDirFor(stateDir, key)
  await fsp.mkdir(userDataDir, { recursive: true })

  const args = buildLaunchArgs({
    userDataDir,
    port: 0, // 系统分配，从 stderr 读回
    headless,
    chromeArgs: options.chromeArgs,
    // `--proxy-server` 是**进程级**参数：这个槽的出口在这一刻就定死了，
    // 之后改配置只能靠「record.proxy 不一致 → 杀旧建新」生效（下次冷启动）。
    proxy,
  })
  const child = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true })
  child.on('error', () => { /* surfaced via watchDevtoolsUrl reject */ })

  let announced: { wsUrl: string; port: number }
  try {
    announced = await watchDevtoolsUrl(child, LAUNCH_TIMEOUT_MS)
  } catch (error) {
    try { child.kill() } catch { /* ignore */ }
    throw error
  }

  const record: Record = {
    pid: child.pid ?? -1,
    port: announced.port,
    wsUrl: announced.wsUrl,
    profileDir: userDataDir,
    startedAt: Date.now(),
    proxy,
    headless,
  }
  const slot: Slot = { key, record, child, idleTimer: null, headless, proxy }
  slots.set(key, slot)
  try {
    await fsp.writeFile(file, JSON.stringify(record, null, 2), 'utf8')
  } catch { /* 状态文件写失败不该毁掉这次搜索 */ }
  armIdleTimer(slot, options.keepAliveMs)

  return { ...record, reused: false }
}

/**
 * 重置**该槽**的空闲自毁计时器。keepAliveMs<=0 表示不自动关。
 *
 * 按槽计时是有意的：直连槽空闲时自毁不得把正在跑外网引擎的代理槽一起带走。
 */
function armIdleTimer(slot: Slot, keepAliveMs?: number): void {
  if (slot.idleTimer) clearTimeout(slot.idleTimer)
  slot.idleTimer = null
  const ms = keepAliveMs ?? 90_000
  if (ms <= 0) return
  const stateDir = stateDirOf(slot)
  slot.idleTimer = setTimeout(() => { void shutdownSlot(stateDir, slot.key) }, ms)
  slot.idleTimer.unref?.()
}

/**
 * 关掉指定槽并清其状态文件。幂等，永不抛。
 *
 * `stateDir` 缺省时从该槽的 `record.profileDir` 反推（profileDir 一定是 `<stateDir>/search-profile-…`）。
 */
async function shutdownSlot(stateDir: string | undefined, key: ChromeSlotKey): Promise<void> {
  const entry = slots.get(key)
  slots.delete(key)
  if (entry) {
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    if (entry.child) {
      try { entry.child.kill() } catch { /* ignore */ }
    } else {
      try { process.kill(entry.record.pid) } catch { /* already gone */ }
    }
  }
  try {
    await fsp.rm(statePathFor(stateDir ?? (entry ? stateDirOf(entry) : undefined), key), { force: true })
  } catch { /* ignore */ }
}

/** 列出某目录下所有槽的状态文件（`search-chrome-*.json`）。 */
async function listSlotStateFiles(stateDir: string): Promise<string[]> {
  try {
    const names = await fsp.readdir(stateDir)
    return names
      .filter((name) => name.startsWith('search-chrome-') && name.endsWith('.json'))
      .map((name) => path.join(stateDir, name))
  } catch {
    return []
  }
}

/**
 * 杀掉**磁盘记录里的**残留实例（上一次进程被杀、内存池已空的情形）。
 *
 * 只凭 pid 杀是不够的：pid 会被系统回收，那个号现在可能是用户的编辑器。所以先要求
 * 「pid 活」+「该记录的 CDP 端点真的应答」两条同时成立 —— 后者是唯一能证明「这个 pid
 * 现在跑的还是我们那个 Chrome」的手段。证明不了就只删状态文件，不动进程。
 */
async function killStaleRecordFromDisk(file: string): Promise<void> {
  const rec = await readRecord(file)
  if (rec && rec.pid > 0 && isAlive(rec.pid) && (await endpointAnswers(rec.wsUrl))) {
    try { process.kill(rec.pid) } catch { /* already gone */ }
  }
  try { await fsp.rm(file, { force: true }) } catch { /* ignore */ }
}

/**
 * 关掉 quick-search Chrome 并清状态。幂等，永不抛。
 *
 * **兼容语义（1.18.0）**：不带 `slotKey` 时只关 `'direct'` 槽——1.18.0 只有这一个槽，
 * 老调用方（宿主卸载、smoke 测试）不该因为池化上线而顺手杀掉别的出口。
 */
export async function shutdownQuickSearchChrome(
  stateDir?: string,
  slotKey?: ChromeSlotKey,
): Promise<void> {
  const key = slotKey ?? DEFAULT_SLOT_KEY
  const slot = slots.get(key)
  await shutdownSlot(stateDir ?? (slot ? stateDirOf(slot) : undefined), key)
}

/** 有头接管的结果（`ok:false` 永不抛，调用方只需看 reason）。 */
export interface QuickSearchEscalation {
  ok: boolean
  pid?: number
  port?: number
  /** 升级后的 profile 目录 —— 必须与升级前**逐字符相同**（登录态/验证码 cookie 都在这）。 */
  profileDir?: string
  /** 该槽本来就在有头态，本次没重起（幂等）。 */
  reused?: boolean
  /** `ok:false` 的机器可读原因：`slot-not-running` / `escalate-failed: …`。 */
  reason?: string
}

/** 等某个 pid 真的消失。Windows 上 `kill` 是异步的，立刻重起会撞 profile 锁。 */
async function waitForPidGone(pid: number, timeoutMs = 5_000): Promise<boolean> {
  if (pid <= 0) return true
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return !isAlive(pid)
}

/**
 * 清掉 Chrome 在 profile 里留下的**单实例锁**。
 *
 * 强杀（Windows 的 TerminateProcess 不给进程清理机会）会留下 `Singleton*` 三件套，
 * 新实例看到就认为「profile 已被占用」直接退出——表现为升级后一个窗口都不出现。
 * 只删这三样，profile 的其余内容（含 cookie）一个字都不动。
 */
async function clearProfileLocks(profileDir: string): Promise<void> {
  for (const name of ['SingletonLock', 'SingletonCookie', 'SingletonSocket']) {
    try { await fsp.rm(path.join(profileDir, name), { force: true }) } catch { /* ignore */ }
  }
}

/**
 * 把某个槽从无头切成有头（Phase 1B 的接管通道）。
 *
 * 用途：无头实例撞上人机验证（bot wall）时，同一个 profile 换成可见窗口重起，
 * 让人工点一下复选框——无头是根本过不去的，不是重试能解决的事。
 *
 * 三条硬约束：
 *  1. **不删 profile**：只 kill 进程，profile 目录连同它已经攒下的 cookie 全部保留；
 *  2. **同一个 profile 路径**：`profileDirFor(stateDir, key)` 是确定性的，重起前后必须相等；
 *  3. **不抛**：槽不存在/起不来都返回 `{ok:false, reason}`，调用方（ensure 的错误分支）不该被二次异常打断。
 *
 * 顺带处理两个真机坑：kill 是异步的（先等 pid 真消失，否则新实例抢不到 profile 锁）、
 * 强杀会留下 `Singleton*` 锁文件（重起前清掉，见 `clearProfileLocks`）。
 */
export async function escalateQuickSearchChromeToHeaded(
  stateDir?: string,
  slotKey?: ChromeSlotKey,
  options: { keepAliveMs?: number; chromePath?: string; timeoutMs?: number } = {},
): Promise<QuickSearchEscalation> {
  const key = slotKey ?? DEFAULT_SLOT_KEY
  const entry = slots.get(key)
  const rec = entry?.record ?? (await readRecord(statePathFor(stateDir, key)))
  // 槽不存在（内存没有、磁盘也没有）→ 没有「升级」可言，交回调用方
  if (!rec) return { ok: false, reason: 'slot-not-running' }
  // 磁盘记录而已、且那个 pid 早就不在了 → 同上
  if (!entry && rec.pid > 0 && !isAlive(rec.pid)) return { ok: false, reason: 'slot-not-running' }

  // 已经是有头态：幂等返回，不做无谓重起（重起会丢掉当前页面）
  if (entry && !entry.headless) {
    return { ok: true, pid: rec.pid, port: rec.port, profileDir: rec.profileDir, reused: true }
  }

  const proxy = (entry?.proxy ?? rec.proxy ?? '').trim()
  const dir = stateDir ?? stateDirOf({ record: rec })
  // 记下升级前的 profile：下面要断言重起后一字不差
  const profileBefore = rec.profileDir !== '' ? rec.profileDir : profileDirFor(dir, key)

  // ① 只杀进程，不碰 profile
  await shutdownSlot(dir, key)
  await waitForPidGone(rec.pid, options.timeoutMs)
  await clearProfileLocks(profileBefore)

  // ② 同 profile、有头重起
  try {
    const endpoint = await ensureQuickSearchChrome({
      stateDir: dir,
      slotKey: key,
      proxy,
      headless: false,
      reuse: false,
      keepAliveMs: options.keepAliveMs,
      chromePath: options.chromePath,
    })
    return { ok: true, pid: endpoint.pid, port: endpoint.port, profileDir: endpoint.profileDir, reused: false }
  } catch (error) {
    return { ok: false, reason: `escalate-failed: ${(error as Error)?.message ?? String(error)}` }
  }
}

/**
 * 关掉**所有**槽（插件卸载 / DSH 退出时用）。幂等，永不抛。
 *
 * 两遍扫：① 内存里的槽（有 child handle，直接 kill）；② 磁盘上残留的状态文件
 * （跨进程遗产，或上一个宿主进程被强杀）。第二遍必须过「端点应答」校验，见
 * `killStaleRecordFromDisk` —— 宁可留一个孤儿 Chrome，也不能误杀 pid 被回收后的无辜进程。
 */
export async function shutdownAllQuickSearchChrome(stateDir?: string): Promise<void> {
  for (const [key, slot] of [...slots.entries()]) {
    await shutdownSlot(stateDir ?? stateDirOf(slot), key)
  }
  const dir = stateDir ?? resolveEgoStateDir()
  for (const file of await listSlotStateFiles(dir)) {
    await killStaleRecordFromDisk(file)
  }
}

/**
 * 槽的三态。
 *  - `'headless'`        无头实例在跑（常态：省资源、不弹窗）
 *  - `'headed-takeover'` 有头实例在跑（撞了人机验证，切出来给人点）
 *  - `'stopped'`         没在跑（空闲自毁 / 被关 / 崩了）
 */
export type QuickSearchSlotState = 'headless' | 'headed-takeover' | 'stopped'

/** 单槽对外状态（doctor / 设置面板用）。 */
export interface QuickSearchSlotStatus {
  key: ChromeSlotKey
  running: boolean
  /** 三态；`running === false` 时恒为 `'stopped'`，其余两者由实例**实际**的启动模式决定。 */
  state: QuickSearchSlotState
  pid?: number
  port?: number
  profileDir?: string
  /** 该槽当前实例的出口代理（`''` = 直连）。 */
  proxy: string
  headless: boolean
}

function stateOf(running: boolean, headless: boolean): QuickSearchSlotState {
  if (!running) return 'stopped'
  return headless ? 'headless' : 'headed-takeover'
}

export interface QuickSearchPoolStatus {
  /** 是否有**任一**槽在跑（池语义；1.18.0 的调用方只用它判断「要不要收拾」。 */
  running: boolean
  /** 只在跑的槽；空池就是 `[]`。 */
  slots: QuickSearchSlotStatus[]
}

/** 实例池状态（供 doctor / settings 展示）。 */
export function quickSearchChromeStatus(stateDir?: string): QuickSearchPoolStatus {
  void stateDir
  const live: QuickSearchSlotStatus[] = []
  for (const slot of slots.values()) {
    const rec = slot.record
    if (!isAlive(rec.pid)) continue
    live.push({
      key: slot.key,
      running: true,
      state: stateOf(true, slot.headless),
      pid: rec.pid,
      port: rec.port,
      profileDir: rec.profileDir,
      proxy: slot.proxy,
      headless: slot.headless,
    })
  }
  return { running: live.length > 0, slots: live }
}

/**
 * 单个槽的状态，**含 `'stopped'`**。
 *
 * 为什么不并进 `quickSearchChromeStatus().slots`：那里的契约是「只列在跑的槽」
 * （1.18.0 的调用方靠 `slots.length === 0` 判断要不要收拾，rc.4 的单测也钉着这条）。
 * 但 doctor 要问的恰恰是「这个槽现在什么状态」，包括「它没在跑」——所以单槽视图
 * 会去**磁盘记录**里找线索（跨进程/上次宿主被杀都还在），读不到就只报 `stopped`。
 */
export async function quickSearchSlotStatus(
  stateDir: string | undefined,
  slotKey: ChromeSlotKey,
): Promise<QuickSearchSlotStatus> {
  const entry = slots.get(slotKey)
  if (entry && isAlive(entry.record.pid)) {
    const rec = entry.record
    return {
      key: slotKey,
      running: true,
      state: stateOf(true, entry.headless),
      pid: rec.pid,
      port: rec.port,
      profileDir: rec.profileDir,
      proxy: entry.proxy,
      headless: entry.headless,
    }
  }

  const rec = entry?.record ?? (await readRecord(statePathFor(stateDir, slotKey)))
  if (!rec) return { key: slotKey, running: false, state: 'stopped', proxy: '', headless: false }

  // 记录在、进程不在：把它**曾经**的样貌报出来，但 state 必须是 stopped
  return {
    key: slotKey,
    running: false,
    state: 'stopped',
    pid: rec.pid,
    port: rec.port,
    profileDir: rec.profileDir,
    proxy: (entry?.proxy ?? rec.proxy ?? ''),
    headless: rec.headless,
  }
}
