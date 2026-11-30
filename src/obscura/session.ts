/**
 * src/obscura/session.ts — the ONE long-lived connection to a managed obscura serve.
 *
 * Why a dedicated session instead of the ego-runtime path: obscura scopes browser
 * state PER WEBSOCKET (findings §2.1, measured on this machine). Two connections
 * are two browsers — the second one sees `{"targetInfos":[]}`, cannot attach to
 * the first one's targetId (`Target not found`), and starts its page numbering
 * again at `page-1`. A cookie written by connection A is invisible to B.
 *
 * So this class keeps exactly ONE socket for the whole plugin lifetime, keeps the
 * target→session map that belongs to it, and drops that map the moment the socket
 * dies: those targetIds can never be re-attached, they name pages of a browser
 * context that no longer has a connection to the host.
 *
 * Reconnect discipline: the socket is re-dialled on DEMAND (next `ensure()`), and
 * only after `reconnectDelayMs` (2 s, matching the worker's `connectLoop`) has
 * passed since the drop — a dead serve must not turn every tool call into an
 * immediate redial storm.
 */
import { CdpClient } from '../worker/cdp-client.ts'

/** Minimal socket face this module needs (the real one is a `ws` WebSocket). */
export interface ObscuraSocketLike {
  addEventListener(type: string, listener: () => void, options?: unknown): void
  close(): void
}

/** A dialled connection: the CDP client plus the socket it rides. */
export interface ObscuraConnection {
  client: CdpClient
  socket: ObscuraSocketLike
}

export interface ObscuraTarget {
  targetId: string
  url: string
  title: string
}

export interface ObscuraSessionOptions {
  /** HTTP endpoint of the serve (`http://127.0.0.1:<port>`). */
  endpoint: string
  /** Browser-level ws URL; '' = derive `/devtools/browser` is NOT possible, so callers pass the probed one. */
  wsUrl?: string
  /** Injectable dial (tests script it; production uses `ws`). */
  dial?: (url: string) => Promise<ObscuraConnection>
  /** Delay before a dropped socket may be re-dialled (default 2000 ms). */
  reconnectDelayMs?: number
  /** Per-command ceiling. */
  timeoutMs?: number
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

/** `Target not found` and friends: the handle named a page of a DEAD connection. */
const STALE_TARGET = /target not found|no target with given id|session not found/i

export function isStaleTargetError(error: unknown): boolean {
  return STALE_TARGET.test(error instanceof Error ? error.message : String(error))
}

export class ObscuraSession {
  #options: Required<Pick<ObscuraSessionOptions, 'endpoint' | 'reconnectDelayMs' | 'timeoutMs'>> & ObscuraSessionOptions
  #client: CdpClient | null = null
  #connecting: Promise<CdpClient> | null = null
  /** targetId → sessionId for THIS socket. Cleared on every drop. */
  #targets = new Map<string, string>()
  #current: string | null = null
  /** When the socket dropped (ms). null = never dropped / already re-dialled. */
  #downAt: number | null = null
  #disposed = false

  constructor(options: ObscuraSessionOptions) {
    this.#options = {
      reconnectDelayMs: 2000,
      timeoutMs: 15000,
      ...options,
      endpoint: options.endpoint,
    }
  }

  get endpoint(): string {
    return this.#options.endpoint
  }

  /** The target this session is currently driving, or null. */
  get current(): string | null {
    return this.#current
  }

  /** Live target→session map (copy; never hand out the internal Map). */
  get targets(): Map<string, string> {
    return new Map(this.#targets)
  }

  /** True when a socket is dialled and not known to be dead. */
  get connected(): boolean {
    return this.#client !== null
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now()
  }

  async #sleep(ms: number): Promise<void> {
    if (this.#options.sleep) return this.#options.sleep(ms)
    await new Promise<void>((resolve) => setTimeout(resolve, ms))
  }

  /**
   * Dial (or reuse) the single socket. Idempotent under concurrency: every
   * caller awaiting the same dial shares one connection.
   */
  async ensure(): Promise<CdpClient> {
    if (this.#disposed) throw new Error('obscura session is disposed')
    if (this.#client !== null) return this.#client
    if (this.#connecting !== null) return this.#connecting
    // A dropped socket may only be re-dialled after the reconnect delay: an
    // unbounded redial would turn a dead serve into one ws handshake per call.
    if (this.#downAt !== null) {
      const wait = this.#options.reconnectDelayMs - (this.#now() - this.#downAt)
      if (wait > 0) await this.#sleep(wait)
    }
    this.#connecting = this.#dial().finally(() => { this.#connecting = null })
    return this.#connecting
  }

  async #dial(): Promise<CdpClient> {
    const url = this.#options.wsUrl !== undefined && this.#options.wsUrl !== ''
      ? this.#options.wsUrl
      : this.#options.endpoint.replace(/^http/i, 'ws') + '/devtools/browser'
    const connection = await (this.#options.dial ? this.#options.dial(url) : defaultDial(url))
    // A socket that dies takes every target handle with it. Clearing the map is
    // NOT an optimization: a stale targetId can never attach again (findings
    // §2.1), so keeping them would only produce `Target not found` later.
    const drop = (): void => {
      if (this.#client !== connection.client) return
      this.#client = null
      this.#targets.clear()
      this.#current = null
      this.#downAt = this.#now()
    }
    connection.socket.addEventListener('close', drop, { once: true })
    connection.socket.addEventListener('error', drop, { once: true })
    this.#client = connection.client
    this.#downAt = null
    return connection.client
  }

  /** One CDP command on this socket (optionally bound to a page session). */
  async call(method: string, params: unknown = {}, sessionId?: string, timeoutMs?: number): Promise<unknown> {
    const client = await this.ensure()
    return client.call(method, params, sessionId, timeoutMs ?? this.#options.timeoutMs)
  }

  /**
   * Attach to `targetId` and remember its session. A handle from a previous
   * socket fails with `Target not found`; the stale map entry is dropped so the
   * next `ensureTarget()` creates a fresh page instead of retrying a ghost.
   */
  async use(targetId: string): Promise<string> {
    try {
      const result = (await this.call('Target.attachToTarget', { targetId, flatten: true })) as { sessionId?: string }
      const sessionId = typeof result?.sessionId === 'string' ? result.sessionId : ''
      if (sessionId === '') throw new Error('Target.attachToTarget returned no sessionId')
      this.#targets.set(targetId, sessionId)
      this.#current = targetId
      return sessionId
    } catch (error) {
      if (isStaleTargetError(error)) this.#targets.delete(targetId)
      throw error
    }
  }

  /**
   * The page this channel drives. Creates one only when there is none.
   *
   * `Target.createTarget` is ALWAYS called with `about:blank`: passing a real URL
   * was observed to hang for 20 s on this build (findings R2), while navigation
   * through `Page.navigate` is reliable.
   */
  async ensureTarget(): Promise<{ targetId: string; sessionId: string }> {
    const current = this.#current
    if (current !== null) {
      const known = this.#targets.get(current)
      if (known !== undefined) return { targetId: current, sessionId: known }
    }
    const created = (await this.call('Target.createTarget', { url: 'about:blank' })) as { targetId?: string }
    const targetId = typeof created?.targetId === 'string' ? created.targetId : ''
    if (targetId === '') throw new Error('Target.createTarget returned no targetId')
    const sessionId = await this.use(targetId)
    await this.#enableDomains(sessionId)
    return { targetId, sessionId }
  }

  /** Enable the three domains every page tool path needs. */
  async #enableDomains(sessionId: string): Promise<void> {
    for (const domain of ['Page', 'Runtime', 'DOM']) {
      try { await this.call(`${domain}.enable`, {}, sessionId) } catch { /* a missing domain degrades that tool, not the page */ }
    }
  }

  /** Close one page. Closing the CURRENT page leaves the session without one. */
  async closeTarget(targetId: string): Promise<void> {
    try {
      await this.call('Target.closeTarget', { targetId })
    } finally {
      this.#targets.delete(targetId)
      if (this.#current === targetId) this.#current = null
    }
  }

  /** Pages visible to THIS socket (obscura never exposes another's). */
  async listTargets(): Promise<ObscuraTarget[]> {
    const result = (await this.call('Target.getTargets')) as { targetInfos?: Array<{ targetId?: unknown; url?: unknown; title?: unknown; type?: unknown }> }
    const infos = Array.isArray(result?.targetInfos) ? result.targetInfos : []
    const out: ObscuraTarget[] = []
    for (const info of infos) {
      if (typeof info?.targetId !== 'string') continue
      // `type` is absent on some builds; only a non-page type is disqualifying.
      if (typeof info.type === 'string' && info.type !== 'page') continue
      out.push({
        targetId: info.targetId,
        url: typeof info.url === 'string' ? info.url : '',
        title: typeof info.title === 'string' ? info.title : '',
      })
    }
    return out
  }

  /** Browser identity (`Browser.getVersion`). */
  async version(): Promise<{ product: string; userAgent: string }> {
    const result = (await this.call('Browser.getVersion')) as { product?: unknown; userAgent?: unknown }
    return {
      product: typeof result?.product === 'string' ? result.product : '',
      userAgent: typeof result?.userAgent === 'string' ? result.userAgent : '',
    }
  }

  /** Close the socket and forget every handle. Safe to call twice. */
  async dispose(): Promise<void> {
    this.#disposed = true
    const client = this.#client
    this.#client = null
    this.#targets.clear()
    this.#current = null
    if (client === null) return
    try { client.ws.close() } catch { /* already closed */ }
  }
}

/** Production dial: one `ws` client + `CdpClient` over it. */
async function defaultDial(url: string): Promise<ObscuraConnection> {
  const { WebSocket } = await import('ws')
  const socket = new WebSocket(url)
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true } as AddEventListenerOptions)
    socket.addEventListener('error', () => reject(new Error(`obscura ws dial failed: ${url}`)), { once: true } as AddEventListenerOptions)
  })
  return { client: new CdpClient(socket), socket: socket as unknown as ObscuraSocketLike }
}
