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
 *  - 单飞：同一时刻只允许一个 quick-search Chrome，并发请求排队复用同一个。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { buildLaunchArgs, discoverChromeBinary } from './cdp/launcher.ts'
import { resolveEgoStateDir } from './login-import.ts'

export interface QuickSearchOptions {
  /** 复用已起的实例；默认 true。设 false 强制重启一个干净的。 */
  reuse?: boolean
  /** 空闲多久后自动关闭（ms）。默认 90s：连着搜几次够用，之后让位。 */
  keepAliveMs?: number
  /** 覆盖 Chrome 路径；默认自动发现。 */
  chromePath?: string
  /** 额外 Chrome 参数（走 buildLaunchArgs 的 blocked 过滤）。 */
  chromeArgs?: string
  /** 无头模式；默认 false——搜索要能人工过验证码，必须是可见窗口。 */
  headless?: boolean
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
}

let current: { record: Record; child: ChildProcess | null; idleTimer: NodeJS.Timeout | null } | null = null

const STATE_FILE = 'search-chrome.json'
const LAUNCH_TIMEOUT_MS = 20_000

function statePath(stateDir?: string): string {
  return path.join(stateDir ?? resolveEgoStateDir(), STATE_FILE)
}

function profileDir(stateDir?: string): string {
  return path.join(stateDir ?? resolveEgoStateDir(), 'search-profile')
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
  })
}

/**
 * 确保有一个可用的 quick-search Chrome，返回其 CDP 端点。
 *
 * 幂等：已有存活实例且应答 → 直接复用（reused:true）。
 * 并发安全：模块级 current 保证同一时刻只起一个。
 */
export async function ensureQuickSearchChrome(options: QuickSearchOptions = {}): Promise<QuickSearchEndpoint> {
  const stateDir = options.stateDir
  const file = statePath(stateDir)
  const reuse = options.reuse !== false

  // ① 内存里已有的：活着且应答就复用，顺手重置空闲计时
  if (reuse && current) {
    if (isAlive(current.record.pid) && (await endpointAnswers(current.record.wsUrl))) {
      armIdleTimer(options.keepAliveMs)
      return { ...current.record, reused: true }
    }
    await shutdownQuickSearchChrome(stateDir)
  }

  // ② 磁盘记录（跨调用/跨进程）：同样要求 pid 活 + CDP 应答
  if (reuse) {
    const rec = await readRecord(file)
    if (rec && isAlive(rec.pid) && (await endpointAnswers(rec.wsUrl))) {
      current = { record: rec, child: null, idleTimer: null }
      armIdleTimer(options.keepAliveMs)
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
  const userDataDir = profileDir(stateDir)
  await fsp.mkdir(userDataDir, { recursive: true })

  const args = buildLaunchArgs({
    userDataDir,
    port: 0, // 系统分配，从 stderr 读回
    headless: options.headless === true,
    chromeArgs: options.chromeArgs,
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
  }
  current = { record, child, idleTimer: null }
  try {
    await fsp.writeFile(file, JSON.stringify(record, null, 2), 'utf8')
  } catch { /* 状态文件写失败不该毁掉这次搜索 */ }
  armIdleTimer(options.keepAliveMs)

  return { ...record, reused: false }
}

/** 重置空闲自毁计时器。keepAliveMs<=0 表示不自动关。 */
function armIdleTimer(keepAliveMs?: number): void {
  if (!current) return
  if (current.idleTimer) clearTimeout(current.idleTimer)
  const ms = keepAliveMs ?? 90_000
  if (ms <= 0) {
    current.idleTimer = null
    return
  }
  current.idleTimer = setTimeout(() => { void shutdownQuickSearchChrome() }, ms)
  current.idleTimer.unref?.()
}

/** 关掉 quick-search Chrome 并清状态。幂等，永不抛。 */
export async function shutdownQuickSearchChrome(stateDir?: string): Promise<void> {
  const entry = current
  current = null
  if (entry) {
    if (entry.idleTimer) clearTimeout(entry.idleTimer)
    if (entry.child) {
      try { entry.child.kill() } catch { /* ignore */ }
    } else {
      try { process.kill(entry.record.pid) } catch { /* already gone */ }
    }
  }
  try {
    await fsp.rm(statePath(stateDir), { force: true })
  } catch { /* ignore */ }
}

/** 当前是否有 quick-search Chrome 在跑（供 doctor / settings 展示）。 */
export function quickSearchChromeStatus(stateDir?: string): { running: boolean; pid?: number; port?: number; profileDir?: string } {
  const rec = current?.record
  if (rec && isAlive(rec.pid)) {
    return { running: true, pid: rec.pid, port: rec.port, profileDir: rec.profileDir }
  }
  return { running: false }
}
