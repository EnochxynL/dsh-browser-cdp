/**
 * Cookie bridge (plan browser-cookie-proxy, F1): move a logged-in session from
 * one CDP-reachable browser into another, through the vault.
 *
 * The hard premise, measured 2026-06-21 (spec §F1): the source must be reachable
 * over CDP. `document.cookie` only ever sees the non-HttpOnly half, which is why
 * an ego-cli-only capture has to report a degraded capability instead of
 * quietly "succeeding" with a session that will bounce off `/sorry/`.
 */
import { CdpClient } from './worker/cdp-client.ts'
import { COOKIE_BATCH, cookieMatchesDomains, toCookieParam, type CdpCookie } from './login-import.ts'
import { isExpired, readVault, upsertCookies, type VaultCookie } from './cookie-vault.ts'

/** One end of a bridge: a CDP websocket plus the domains it is allowed to carry. */
export interface BridgeEndpoint {
  /** CDP websocket URL (ego-LITE / obscura / any CDP endpoint). */
  wsUrl: string
  /** Only cookies matching these domains are carried; empty = everything (not recommended). */
  domains: readonly string[]
  /** Recorded on each captured cookie, for diagnosis ('obscura' | 'ego-lite' | ...). */
  label?: string
}

/** The slice of a CDP client the bridge needs — a fake satisfies it in tests. */
export interface BridgeClient {
  call(method: string, params?: Record<string, unknown>): Promise<unknown>
}

/** Injectable edges, so no test opens a socket or reads a real clock. */
export interface BridgeDeps {
  connect?: (wsUrl: string, timeoutMs: number) => Promise<{ client: BridgeClient; close: () => void }>
  now?: () => number
}

const CONNECT_TIMEOUT_MS = 10_000

interface WsLike {
  addEventListener(type: string, fn: (...args: unknown[]) => void, opts?: unknown): void
  close(): void
}

/** Open a CDP websocket and wrap it in the shared client. Mirrors login-import.ts, one socket. */
async function connectCdp(wsUrl: string, timeoutMs: number): Promise<{ client: BridgeClient; close: () => void }> {
  const WsImpl = (globalThis as { WebSocket?: new (url: string) => WsLike }).WebSocket
  if (!WsImpl) throw new Error('global WebSocket is unavailable (Node >= 22 required)')
  if (!/^wss?:\/\//.test(wsUrl)) throw new Error('bridge endpoint must be a ws:// or wss:// URL')
  const ws = new WsImpl(wsUrl)
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP websocket open timed out')), timeoutMs)
    ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP websocket connect failed')) }, { once: true })
  })
  return { client: new CdpClient(ws as never), close: () => { try { ws.close() } catch { /* ignore */ } } }
}

/** CDP cookie → vault cookie. `null` for an entry the vault would reject anyway. */
function toVaultCookie(raw: CdpCookie, label: string, capturedAt: number): VaultCookie | null {
  if (!raw || typeof raw.name !== 'string' || raw.name === '') return null
  if (typeof raw.value !== 'string' || typeof raw.domain !== 'string' || raw.domain === '') return null
  const cookie: VaultCookie = {
    name: raw.name,
    value: raw.value,
    domain: raw.domain,
    path: typeof raw.path === 'string' && raw.path !== '' ? raw.path : '/',
    capturedAt,
  }
  if (typeof raw.expires === 'number' && raw.expires > 0 && raw.session !== true) cookie.expires = raw.expires
  if (raw.httpOnly === true) cookie.httpOnly = true
  if (raw.secure === true) cookie.secure = true
  if (raw.sameSite === 'Strict' || raw.sameSite === 'Lax' || raw.sameSite === 'None') cookie.sameSite = raw.sameSite
  cookie.source = label
  return cookie
}

/**
 * Read the source browser's cookies over CDP and merge them into the vault.
 *
 * Never throws: a bad URL, a dead socket or a CDP error comes back as
 * `{ ok: false, error }`. `degraded` is set when the carried snapshot cannot be
 * complete — today that means "no CDP, document.cookie only", which the caller
 * must surface instead of pretending the session moved.
 */
export async function captureCookiesToVault(
  source: BridgeEndpoint,
  stateDir?: string,
  deps: BridgeDeps = {},
): Promise<{ ok: boolean; captured: number; domains: string[]; degraded?: boolean; error?: string }> {
  const wsUrl = String(source?.wsUrl || '').trim()
  if (wsUrl === '') return { ok: false, captured: 0, domains: [], degraded: false, error: 'missing CDP websocket URL' }

  const connect = deps.connect ?? connectCdp
  const now = deps.now ?? Date.now
  let session: { client: BridgeClient; close: () => void } | null = null
  try {
    session = await connect(wsUrl, CONNECT_TIMEOUT_MS)
    const answer = await session.client.call('Storage.getCookies') as { cookies?: CdpCookie[] } | undefined
    const all = Array.isArray(answer?.cookies) ? answer!.cookies : []
    const matched = all.filter((cookie) => cookieMatchesDomains(cookie.domain, source.domains || []))
    const capturedAt = Math.floor(now() / 1000)
    const label = source.label || 'imported'
    const cookies = matched
      .map((cookie) => toVaultCookie(cookie, label, capturedAt))
      .filter((cookie): cookie is VaultCookie => cookie !== null)
    const written = await upsertCookies(cookies, stateDir)
    const domains = [...new Set(cookies.map((cookie) => cookie.domain))].sort()
    return { ok: true, captured: written.added + written.replaced, domains }
  } catch (error) {
    return { ok: false, captured: 0, domains: [], degraded: false, error: (error as Error)?.message || 'capture failed' }
  } finally {
    try { session?.close() } catch { /* ignore */ }
  }
}
/**
 * Push the vault into the target browser.
 *
 * Two rules that are not negotiable (spec 约束): a cookie is only injected into a
 * domain it was captured from — asking for \`a.com\` must never hand \`b.com\`'s
 * session to the target — and an expired cookie is skipped, not revived
 * (\`skippedExpired\` is reported so the panel can say why the count is short).
 */
export async function injectCookiesFromVault(
  target: BridgeEndpoint,
  stateDir?: string,
  deps: BridgeDeps = {},
): Promise<{ ok: boolean; injected: number; skippedExpired: number; error?: string }> {
  const wsUrl = String(target?.wsUrl || '').trim()
  if (wsUrl === '') return { ok: false, injected: 0, skippedExpired: 0, error: 'missing CDP websocket URL' }

  const now = Math.floor((deps.now ?? Date.now)() / 1000)
  const vault = await readVault(stateDir)
  const params: Record<string, unknown>[] = []
  let skippedExpired = 0
  for (const bucket of Object.values(vault.domains)) {
    for (const cookie of bucket.cookies) {
      if (!cookieMatchesDomains(cookie.domain, target.domains || [])) continue
      if (isExpired(cookie, now)) {
        skippedExpired += 1
        continue
      }
      const param = toCookieParam(cookie as CdpCookie)
      if (param) params.push(param)
    }
  }
  if (params.length === 0) return { ok: true, injected: 0, skippedExpired }

  const connect = deps.connect ?? connectCdp
  let session: { client: BridgeClient; close: () => void } | null = null
  try {
    session = await connect(wsUrl, CONNECT_TIMEOUT_MS)
    for (let index = 0; index < params.length; index += COOKIE_BATCH) {
      await session.client.call('Storage.setCookies', { cookies: params.slice(index, index + COOKIE_BATCH) })
    }
    return { ok: true, injected: params.length, skippedExpired }
  } catch (error) {
    return { ok: false, injected: 0, skippedExpired, error: (error as Error)?.message || 'inject failed' }
  } finally {
    try { session?.close() } catch { /* ignore */ }
  }
}
/**
 * One step: source → vault → target.
 *
 * Kept as a separate export because the two halves are useful alone (capture
 * once, inject into several targets later) — this is only the convenience path,
 * and it reports the capture count even when the injection half fails.
 */
export async function bridgeCookies(
  source: BridgeEndpoint,
  target: BridgeEndpoint,
  stateDir?: string,
  deps: BridgeDeps = {},
): Promise<{ ok: boolean; captured: number; injected: number; skippedExpired: number; error?: string }> {
  const captured = await captureCookiesToVault(source, stateDir, deps)
  if (!captured.ok) return { ok: false, captured: 0, injected: 0, skippedExpired: 0, error: captured.error }
  const injected = await injectCookiesFromVault(target, stateDir, deps)
  if (!injected.ok) {
    return { ok: false, captured: captured.captured, injected: 0, skippedExpired: injected.skippedExpired, error: injected.error }
  }
  return { ok: true, captured: captured.captured, injected: injected.injected, skippedExpired: injected.skippedExpired }
}
