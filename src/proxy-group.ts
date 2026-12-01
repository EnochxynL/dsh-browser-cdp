/**
 * Proxy group with dual-endpoint probing (plan browser-cookie-proxy, F2).
 *
 * Two endpoints, because one cannot answer the question: Google alone says "no
 * proxy can reach it" from inside China, Baidu alone says "every proxy works"
 * even when nothing can leave the country. A candidate is judged on both.
 *
 * The hard part is not the request, it is the verdict. Measured 2026-06-21:
 *
 *   dead port            → http_code 000, < 10 ms, "Could not connect to server"
 *   alive, CONNECT 500   → http_code 000, < 10 ms, "CONNECT tunnel failed, response 500"
 *   alive, target hangs  → http_code 000, ≈ timeoutMs, "Operation timed out"
 *   healthy              → 2xx/3xx
 *
 * "000" is therefore not one state: a refused port and a timing-out tunnel need
 * different fixes, so the elapsed time and the error text are both load-bearing.
 */
import { request as httpRequest } from 'node:http'
import { connect as tlsConnect } from 'node:tls'

/** The six states a probe can end in. */
export type ProbeVerdict =
  | 'ok'
  | 'overseas-only'
  | 'domestic-only'
  | 'proxy-unreachable'
  | 'proxy-tunnel-failed'
  | 'target-timeout'
  | 'none'

/** One endpoint's answer. `code` is the HTTP status, 0 when nothing came back. */
export interface ProbeAttempt {
  code: number
  ms: number
  error?: string
}

export interface ProxyCandidate {
  /** Exactly what the user typed (normalised to http://host:port). */
  raw: string
  /** The proxy port answered on TCP (false for proxy-unreachable). */
  reachable: boolean
  overseas: ProbeAttempt & { verdict: ProbeVerdict }
  domestic: ProbeAttempt & { verdict: ProbeVerdict }
  verdict: ProbeVerdict
  checkedAt: number
}

/** The two fixed endpoints. Overridable only for tests / offline hosts. */
export const OVERSEAS_ENDPOINT = 'https://www.google.com/'
export const DOMESTIC_ENDPOINT = 'https://www.baidu.com/'

const DEFAULT_TIMEOUT_MS = 3000
const REFUSED_MS = 1000

export interface ProbeDeps {
  /** Raw request through a proxy; defaults to a CONNECT + TLS handshake. */
  probe?: (proxy: string, target: string, timeoutMs: number) => Promise<ProbeAttempt>
  now?: () => number
  overseas?: string
  domestic?: string
}

/**
 * Accept `host:port` or `http://host:port`. Anything else is an explicit error:
 * the proxies people run here are HTTP CONNECT, and `https://` silently fails
 * with a bare 000 that looks exactly like a dead proxy.
 */
export function parseProxy(raw: string): { ok: true; proxy: string } | { ok: false; error: string } {
  const text = String(raw ?? '').trim()
  if (text === '') return { ok: false, error: 'empty proxy' }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `http://${text}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    return { ok: false, error: `not a proxy address: ${text}` }
  }
  if (url.protocol !== 'http:') {
    return { ok: false, error: `${url.protocol.replace(':', '')} is not supported — these proxies are HTTP CONNECT, use http://host:port` }
  }
  if (url.hostname === '' || url.port === '') return { ok: false, error: `proxy needs host and port: ${text}` }
  return { ok: true, proxy: `http://${url.hostname}:${url.port}` }
}

/** One CONNECT tunnel, then a minimal GET. Never throws; failures come back as `code: 0`. */
export async function getThroughProxy(proxy: string, target: string, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<ProbeAttempt> {
  const started = Date.now()
  const proxyUrl = new URL(proxy)
  const targetUrl = new URL(target)
  const authority = `${targetUrl.hostname}:${targetUrl.port || '443'}`
  return await new Promise<ProbeAttempt>((resolve) => {
    let settled = false
    const finish = (attempt: ProbeAttempt) => {
      if (settled) return
      settled = true
      resolve({ ...attempt, ms: attempt.ms > 0 ? attempt.ms : Date.now() - started })
    }
    const req = httpRequest({
      host: proxyUrl.hostname,
      port: Number(proxyUrl.port || '80'),
      method: 'CONNECT',
      path: authority,
      headers: { host: authority },
      timeout: timeoutMs,
    })
    // Hard watchdog. Every event this probe waits on can go silent: a tunnel can
    // answer 200 and then close without a single byte of response, which fires
    // neither `data` nor `error` nor a socket timeout. Real case 2026-12-01:
    // baidu through 127.0.0.1:30987 did exactly that — the promise never settled,
    // so `probeProxyGroup` hung and slot resolution never returned. A probe MUST
    // settle, so the watchdog destroys the tunnel and reports a timeout.
    // Held in an object so the closures below never re-narrow it to `null`.
    const tunnelRef: { current: { destroy: () => void } | null } = { current: null }
    const hardTimer = setTimeout(() => {
      try { tunnelRef.current?.destroy() } catch { /* ignore */ }
      finish({ code: 0, ms: Date.now() - started, error: 'Operation timed out' })
    }, timeoutMs + 250)
    const settle = (attempt: ProbeAttempt) => {
      clearTimeout(hardTimer)
      finish(attempt)
    }
    // NOTE: `req` emits 'close' the moment the tunnel is established and the socket
    // is handed over, so a close BEFORE 'connect' means "no tunnel", and a close
    // after it means nothing at all — the tunnel's own events take over from there.
    let connected = false
    req.on('connect', (res, socket) => {
      connected = true
      tunnelRef.current = socket
      if (res.statusCode !== 200) {
        settle({ code: 0, ms: Date.now() - started, error: `CONNECT tunnel failed, response ${res.statusCode}` })
        socket.destroy()
        return
      }
      const tls = tlsConnect({ socket, servername: targetUrl.hostname })
      tls.setTimeout(timeoutMs, () => {
        tls.destroy()
        settle({ code: 0, ms: Date.now() - started, error: 'Operation timed out' })
      })
      tls.on('secureConnect', () => {
        tls.write(`GET ${targetUrl.pathname || '/'} HTTP/1.1\r\nHost: ${targetUrl.host}\r\nUser-Agent: dsh-browser-cdp proxy probe\r\nAccept: */*\r\nConnection: close\r\n\r\n`)
      })
      tls.on('data', (chunk) => {
        const matched = /^HTTP\/1\.[01] (\d{3})/.exec(chunk.toString('latin1'))
        if (matched) settle({ code: Number(matched[1]), ms: Date.now() - started })
      })
      tls.on('error', (error) => settle({ code: 0, ms: Date.now() - started, error: error.message }))
      // A tunnel that ends without a parseable status line must still settle.
      tls.on('end', () => settle({ code: 0, ms: Date.now() - started, error: 'tunnel closed before a response' }))
      tls.on('close', () => settle({ code: 0, ms: Date.now() - started, error: 'tunnel closed before a response' }))
    })
    req.on('timeout', () => {
      req.destroy()
      finish({ code: 0, ms: Date.now() - started, error: 'Operation timed out' })
    })
    req.on('error', (error) => settle({ code: 0, ms: Date.now() - started, error: error.message }))
    req.on('close', () => { if (!connected) settle({ code: 0, ms: Date.now() - started, error: 'connection closed before CONNECT response' }) })
    req.end()
  })
}

/** HTTP status + elapsed time + error text → one verdict. The order matters. */
export function classifyAttempt(attempt: ProbeAttempt, timeoutMs = DEFAULT_TIMEOUT_MS): ProbeVerdict {
  if (attempt.code >= 200 && attempt.code < 400) return 'ok'
  const error = String(attempt.error || '')
  if (/CONNECT tunnel failed/i.test(error)) return 'proxy-tunnel-failed'
  if (attempt.code === 0) {
    if (/could not connect|ECONNREFUSED|ECONNRESET|connect failed|EHOSTUNREACH|ENOTFOUND/i.test(error)) return 'proxy-unreachable'
    if (/timed out|ETIMEDOUT|timeout/i.test(error) || attempt.ms >= timeoutMs * 0.8) return 'target-timeout'
    return 'none'
  }
  if (attempt.ms < REFUSED_MS && (attempt.code === 0 || attempt.code >= 500)) return 'proxy-unreachable'
  return 'none'
}

/** Both endpoints for one candidate. Never throws. */
export async function probeProxy(raw: string, opts: { timeoutMs?: number; deps?: ProbeDeps } = {}): Promise<ProxyCandidate> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const deps = opts.deps ?? {}
  const now = deps.now ?? Date.now
  const parsed = parseProxy(raw)
  if (!parsed.ok) {
    const failure: ProbeAttempt & { verdict: ProbeVerdict } = { code: 0, ms: 0, error: parsed.error, verdict: 'none' }
    return { raw: String(raw ?? ''), reachable: false, overseas: failure, domestic: failure, verdict: 'none', checkedAt: now() }
  }
  const probe = deps.probe ?? getThroughProxy
  const [overseasRaw, domesticRaw] = await Promise.all([
    probe(parsed.proxy, deps.overseas ?? OVERSEAS_ENDPOINT, timeoutMs),
    probe(parsed.proxy, deps.domestic ?? DOMESTIC_ENDPOINT, timeoutMs),
  ])
  const overseas = { ...overseasRaw, verdict: classifyAttempt(overseasRaw, timeoutMs) }
  const domestic = { ...domesticRaw, verdict: classifyAttempt(domesticRaw, timeoutMs) }
  return {
    raw: parsed.proxy,
    reachable: !(overseas.verdict === 'proxy-unreachable' && domestic.verdict === 'proxy-unreachable'),
    overseas,
    domestic,
    verdict: combine(overseas.verdict, domestic.verdict),
    checkedAt: now(),
  }
}

function combine(overseas: ProbeVerdict, domestic: ProbeVerdict): ProbeVerdict {
  if (overseas === 'ok' && domestic === 'ok') return 'ok'
  if (overseas === 'ok') return 'overseas-only'
  if (domestic === 'ok') return 'domestic-only'
  for (const verdict of ['proxy-unreachable', 'proxy-tunnel-failed', 'target-timeout'] as const) {
    if (overseas === verdict || domestic === verdict) return verdict
  }
  return 'none'
}

/** Probe every candidate, in group order. */
export async function probeProxyGroup(
  group: readonly string[],
  opts: { timeoutMs?: number; deps?: ProbeDeps } = {},
): Promise<ProxyCandidate[]> {
  return await Promise.all((group || []).map((raw) => probeProxy(raw, opts)))
}
/** One selection answer. `proxy: null` means "go direct". */
export interface ProxySelection {
  proxy: string | null
  candidate: ProxyCandidate | null
  degraded: boolean
  degradedReason: string
}

const DEFAULT_CACHE_MS = 30_000

/**
 * Probe results are cached per (group, timeout) for 30 s. Without it every tool
 * call would run four CONNECT tunnels against Google and Baidu, which is both
 * slow and a good way to get rate-limited while debugging.
 */
const probeCache = new Map<string, { at: number; candidates: ProxyCandidate[] }>()

/** Drop the cache — what the panel's manual "探测" button does before it re-probes. */
export function clearProxyProbeCache(): void {
  probeCache.clear()
}

function groupKey(group: readonly string[], timeoutMs: number): string {
  return `${timeoutMs}|${group.join(',')}`
}

async function cachedProbeGroup(
  group: readonly string[],
  timeoutMs: number,
  cacheMs: number,
  deps: ProbeDeps | undefined,
  nowMs: number,
): Promise<ProxyCandidate[]> {
  const key = groupKey(group, timeoutMs)
  const hit = probeCache.get(key)
  if (hit && nowMs - hit.at < cacheMs) return hit.candidates
  const candidates = await probeProxyGroup(group, { timeoutMs, deps })
  probeCache.set(key, { at: nowMs, candidates })
  return candidates
}

/**
 * Pick a proxy for one purpose. `overseas` needs a candidate that actually
 * reached Google; `domestic` needs one that reached Baidu.
 *
 * Selection is by capability, not "first that answers": a domestic-only proxy is
 * perfectly alive and completely useless for an offshore engine, so the plain
 * "first reachable" rule would hand back a proxy that fails on first use.
 */
export async function selectProxyFor(
  purpose: 'domestic' | 'overseas',
  group: readonly string[],
  opts: { timeoutMs?: number; cacheMs?: number; deps?: ProbeDeps; nowMs?: number } = {},
): Promise<ProxySelection> {
  const clean = (group || []).map((raw) => String(raw ?? '').trim()).filter((raw) => raw !== '')
  if (clean.length === 0) {
    return { proxy: null, candidate: null, degraded: false, degradedReason: 'proxy group is empty' }
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const nowMs = opts.nowMs ?? Date.now()
  const candidates = await cachedProbeGroup(clean, timeoutMs, opts.cacheMs ?? DEFAULT_CACHE_MS, opts.deps, nowMs)
  const usable = (candidate: ProxyCandidate) =>
    purpose === 'overseas' ? candidate.overseas.verdict === 'ok' : candidate.domestic.verdict === 'ok'
  const chosen = candidates.find(usable) ?? null
  if (chosen) return { proxy: chosen.raw, candidate: chosen, degraded: false, degradedReason: '' }
  return {
    proxy: null,
    candidate: null,
    degraded: true,
    degradedReason: `no proxy can reach the ${purpose} endpoint (${candidates.map((c) => `${c.raw}: ${c.verdict}`).join('; ')})`,
  }
}
/** The three fields F2 adds to the config, as the selection code wants them. */
export interface EgressProxyConfig {
  proxyMode?: 'auto' | 'proxy' | 'direct'
  proxyGroup?: readonly string[]
  proxyProbeTimeoutMs?: number
}

/** What the caller needs to decide: a proxy (or direct), and whether that was a compromise. */
export interface EgressProxyDecision {
  ok: boolean
  proxy: string | null
  degraded: boolean
  reason: string
  candidate: ProxyCandidate | null
}

/**
 * Apply `proxyMode` on top of `selectProxyFor`.
 *
 *   direct → never a proxy, no probe, never degraded (it is what was asked for)
 *   auto   → use one when it works; degrade to direct WITH a reason
 *   proxy  → a candidate is mandatory: `ok: false` when none works, never silent
 *
 * The hard gate (baidu/360 families) and the engine default table live upstream
 * in `browserEgress`; this function only decides within the group it is given.
 */
export async function selectEgressProxy(
  config: EgressProxyConfig,
  purpose: 'domestic' | 'overseas',
  opts: { timeoutMs?: number; cacheMs?: number; deps?: ProbeDeps; nowMs?: number } = {},
): Promise<EgressProxyDecision> {
  const mode = config?.proxyMode === 'proxy' || config?.proxyMode === 'direct' ? config.proxyMode : 'auto'
  if (mode === 'direct') {
    return { ok: true, proxy: null, degraded: false, reason: 'proxyMode=direct: never use a proxy', candidate: null }
  }
  const selection = await selectProxyFor(purpose, config?.proxyGroup ?? [], {
    ...opts,
    timeoutMs: opts.timeoutMs ?? config?.proxyProbeTimeoutMs ?? DEFAULT_TIMEOUT_MS,
  })
  if (selection.proxy !== null) {
    return { ok: true, proxy: selection.proxy, degraded: false, reason: '', candidate: selection.candidate }
  }
  if (mode === 'proxy') {
    return {
      ok: false,
      proxy: null,
      degraded: true,
      reason: `proxyMode=proxy but no usable proxy: ${selection.degradedReason}`,
      candidate: null,
    }
  }
  return {
    ok: true,
    proxy: null,
    degraded: selection.degraded,
    reason: selection.degraded ? `degraded to direct: ${selection.degradedReason}` : selection.degradedReason,
    candidate: null,
  }
}
/**
 * Read the cache WITHOUT probing. `op=status` must never fire a network request
 * (it is what the panel polls), so it asks here and reports "not probed yet"
 * instead of quietly turning into a probe.
 */
export function peekProxyProbeCache(group: readonly string[], timeoutMs = DEFAULT_TIMEOUT_MS): ProxyCandidate[] | null {
  const hit = probeCache.get(groupKey((group || []).map((raw) => String(raw ?? '').trim()).filter((raw) => raw !== ''), timeoutMs))
  return hit ? hit.candidates : null
}
