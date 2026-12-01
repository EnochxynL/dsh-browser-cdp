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
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        finish({ code: 0, ms: Date.now() - started, error: `CONNECT tunnel failed, response ${res.statusCode}` })
        socket.destroy()
        return
      }
      const tls = tlsConnect({ socket, servername: targetUrl.hostname })
      tls.setTimeout(timeoutMs, () => {
        tls.destroy()
        finish({ code: 0, ms: Date.now() - started, error: 'Operation timed out' })
      })
      tls.on('secureConnect', () => {
        tls.write(`GET ${targetUrl.pathname || '/'} HTTP/1.1\r\nHost: ${targetUrl.host}\r\nUser-Agent: dsh-browser-cdp proxy probe\r\nAccept: */*\r\nConnection: close\r\n\r\n`)
      })
      tls.on('data', (chunk) => {
        const matched = /^HTTP\/1\.[01] (\d{3})/.exec(chunk.toString('latin1'))
        if (matched) finish({ code: Number(matched[1]), ms: Date.now() - started })
      })
      tls.on('error', (error) => finish({ code: 0, ms: Date.now() - started, error: error.message }))
    })
    req.on('timeout', () => {
      req.destroy()
      finish({ code: 0, ms: Date.now() - started, error: 'Operation timed out' })
    })
    req.on('error', (error) => finish({ code: 0, ms: Date.now() - started, error: error.message }))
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
