/**
 * `bcdp_proxy` — the tool face over the proxy group (plan browser-cookie-proxy
 * rc.19 / task_4.2).
 *
 * `probe` is the manual check the user asked for: clear the cache, run both
 * endpoints against every candidate, return the matrix. `status` must never
 * touch the network — it reports the cached matrix, or says it has none.
 */
import { clearProxyProbeCache, peekProxyProbeCache, probeProxyGroup, selectEgressProxy, type ProbeDeps } from './proxy-group.ts'

export type ProxyOp = 'probe' | 'status'

export const PROXY_OPS: readonly ProxyOp[] = ['probe', 'status']

export interface ProxyToolConfig {
  group: readonly string[]
  mode: 'auto' | 'proxy' | 'direct'
  timeoutMs: number
}

export interface ProxyToolDeps {
  /** Injectable probe (tests); defaults to real CONNECT tunnels. */
  probe?: ProbeDeps
}

/** One candidate, flattened for the model: verdict + both endpoint codes/timings. */
function row(candidate: { raw: string; verdict: string; reachable: boolean; checkedAt: number; overseas: { code: number; ms: number; verdict: string }; domestic: { code: number; ms: number; verdict: string } }) {
  return {
    proxy: candidate.raw,
    verdict: candidate.verdict,
    reachable: candidate.reachable,
    overseas: { ok: candidate.overseas.verdict === 'ok', code: candidate.overseas.code, ms: candidate.overseas.ms },
    domestic: { ok: candidate.domestic.verdict === 'ok', code: candidate.domestic.code, ms: candidate.domestic.ms },
    checkedAt: candidate.checkedAt,
  }
}

export async function runProxyOp(
  op: string,
  config: ProxyToolConfig,
  deps: ProxyToolDeps = {},
): Promise<Record<string, unknown>> {
  if (op === 'status') {
    const cached = peekProxyProbeCache(config.group, config.timeoutMs)
    return {
      ok: true,
      mode: config.mode,
      group: config.group,
      cached: cached !== null,
      candidates: cached === null ? [] : cached.map(row),
      ...(cached === null ? { note: 'not probed yet — run op=probe (status never touches the network)' } : {}),
    }
  }
  if (op !== 'probe') {
    return { ok: false, error: `unsupported op "${String(op)}" — use one of ${PROXY_OPS.join('|')}` }
  }
  if (config.group.length === 0) {
    return { ok: true, mode: config.mode, group: [], candidates: [], note: 'proxyGroup is empty — traffic goes direct' }
  }
  // A manual probe is a deliberate "check it again now": drop the cached verdicts.
  clearProxyProbeCache()
  const candidates = await probeProxyGroup(config.group, { timeoutMs: config.timeoutMs, ...(deps.probe ? { deps: deps.probe } : {}) })
  const overseas = await selectEgressProxy({ proxyMode: config.mode, proxyGroup: config.group, proxyProbeTimeoutMs: config.timeoutMs }, 'overseas', { ...(deps.probe ? { deps: deps.probe } : {}) })
  return {
    ok: true,
    mode: config.mode,
    group: config.group,
    candidates: candidates.map(row),
    active: overseas.proxy,
    degraded: overseas.degraded,
    reason: overseas.reason,
  }
}
