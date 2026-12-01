/**
 * `bcdp_vault` — the tool face over the cookie vault (plan browser-cookie-proxy
 * rc.18 / task_4.1).
 *
 * One op switch, two rules:
 *   1. a cookie VALUE never appears in the answer — only counts, domains,
 *      timestamps and error text (the vault's own leak test guards the layer
 *      below; this guard is for the layer the model actually reads);
 *   2. an unsupported op answers with the list of valid ones instead of
 *      pretending to have done something.
 */
import { bridgeCookies, captureCookiesToVault, injectCookiesFromVault, type BridgeDeps, type BridgeEndpoint } from './cookie-bridge.ts'
import { listDomains, purgeExpired, removeDomain } from './cookie-vault.ts'
import { resolveEgoStateDir } from './login-import.ts'

export type VaultOp = 'list' | 'purge' | 'remove' | 'capture' | 'inject' | 'bridge'

export const VAULT_OPS: readonly VaultOp[] = ['list', 'purge', 'remove', 'capture', 'inject', 'bridge']

export interface VaultToolDeps {
  /** State dir override (tests); defaults to `resolveEgoStateDir()`. */
  stateDir?: string
  /** Injectable transport edges (tests); defaults to real CDP sockets. */
  bridge?: BridgeDeps
}

/** `"a.com, b.com"` and `["a.com","b.com"]` both mean the same two domains. */
function domainsOf(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map((item) => String(item ?? '').trim()).filter((item) => item !== '')
  if (typeof raw === 'string') return raw.split(',').map((item) => item.trim()).filter((item) => item !== '')
  return []
}

/** Build an endpoint from tool args, or explain what is missing. */
function endpointOf(args: Record<string, unknown>, prefix: 'source' | 'target'): { ok: true; value: BridgeEndpoint } | { ok: false; error: string } {
  const wsUrl = String(args[`${prefix}WsUrl`] ?? '').trim()
  if (wsUrl === '') return { ok: false, error: `${prefix}WsUrl is required for this op` }
  const endpoint: BridgeEndpoint = { wsUrl, domains: domainsOf(args.domains ?? args.domain) }
  const label = String(args.label ?? '').trim()
  if (label !== '') endpoint.label = label
  return { ok: true, value: endpoint }
}

export async function runVaultOp(
  op: string,
  args: Record<string, unknown> = {},
  deps: VaultToolDeps = {},
): Promise<Record<string, unknown>> {
  const stateDir = deps.stateDir ?? resolveEgoStateDir()
  const bridge = deps.bridge ?? {}
  switch (op) {
    case 'list': {
      const domains = await listDomains(stateDir)
      return { ok: true, domains, total: domains.reduce((sum, row) => sum + row.count, 0) }
    }
    case 'purge': {
      const purged = await purgeExpired(stateDir)
      return { ok: true, removed: purged.removed }
    }
    case 'remove': {
      const domain = String(args.domain ?? '').trim()
      if (domain === '') return { ok: false, error: 'remove needs domain' }
      const removed = await removeDomain(domain, stateDir)
      return { ok: true, domain, removed }
    }
    case 'capture': {
      const endpoint = endpointOf(args, 'source')
      if (!endpoint.ok) return { ok: false, error: endpoint.error }
      const captured = await captureCookiesToVault(endpoint.value, stateDir, bridge)
      return { ...captured }
    }
    case 'inject': {
      const endpoint = endpointOf(args, 'target')
      if (!endpoint.ok) return { ok: false, error: endpoint.error }
      const injected = await injectCookiesFromVault(endpoint.value, stateDir, bridge)
      return { ...injected }
    }
    case 'bridge': {
      const source = endpointOf(args, 'source')
      if (!source.ok) return { ok: false, error: source.error }
      const target = endpointOf(args, 'target')
      if (!target.ok) return { ok: false, error: target.error }
      const result = await bridgeCookies(source.value, target.value, stateDir, bridge)
      return { ...result }
    }
    default:
      return { ok: false, error: `unsupported op "${String(op)}" — use one of ${VAULT_OPS.join('|')}` }
  }
}
