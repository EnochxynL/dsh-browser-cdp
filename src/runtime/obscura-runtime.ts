/**
 * src/runtime/obscura-runtime.ts — the managed obscura serve.
 *
 * Unlike Lightpanda (injectsEndpoint: true), this channel owns its own execution
 * protocol. obscura scopes browser state PER WEBSOCKET (findings §2.1, measured):
 * the ego-runtime path spawns a fresh process — and therefore a fresh connection —
 * for every tool call, which would hand every call a BLANK browser (no page, no
 * cookie, and every previously reported targetId answering 'Target not found').
 * So readiness is a managed serve that answers /json/version, and the tools ride
 * ONE long-lived executor connection (obscura/session.ts), registered below by
 * the host half.
 */
import type { AttachState } from '../cdp-targets.ts'
import { probeEndpoint } from '../cdp-targets.ts'
import { launchObscuraServe } from '../cdp/launcher.ts'
import type { BackendRuntime, ExecRequest, ProbeContext } from './backend-runtime.ts'

type ObscuraExecutor = (req: ExecRequest) => Promise<unknown | null>
let executor: ObscuraExecutor | null = null

/** Register (or clear, with null) the host's obscura tool dispatcher. */
export function setObscuraExecutor(fn: ObscuraExecutor | null): void {
  executor = fn
}

async function probe({ input, cache, suggested, link, now }: ProbeContext): Promise<AttachState> {
  if (link.kind !== 'obscura') {
    return cache.patch({ ...suggested, status: 'unreachable', code: 'runtime-kind-mismatch', message: 'obscura runtime received a non-obscura link', resolvedAt: now() })
  }
  const base: AttachState = {
    ...suggested,
    linkId: link.id,
    endpoint: '',
    wsUrl: '',
    linkKind: 'obscura',
    ownsBrowser: true,
  }
  const launch = await launchObscuraServe({
    servePath: link.servePath,
    storageDir: link.storageDir,
    stealth: link.stealth !== false,
    extraArgs: input.obscuraArgs,
    fontDir: input.obscuraFontDir,
    timeoutMs: input.timeoutMs,
  }, input.launcherIo as never)
  if (!launch.ok) {
    return cache.patch({ ...base, status: 'unreachable', code: launch.code, message: launch.message, resolvedAt: now() })
  }
  const probeResult = await probeEndpoint(launch.endpoint, { timeoutMs: input.timeoutMs, now })
  return cache.patch({
    ...base,
    status: probeResult.ok && probeResult.wsUrl ? 'ready' : 'unreachable',
    endpoint: launch.endpoint,
    wsUrl: probeResult.wsUrl ?? '',
    engine: 'obscura',
    code: probeResult.ok ? '' : probeResult.code,
    message: probeResult.ok
      ? (launch.reused ? 'obscura serve reused' : 'obscura serve launched')
      : ('obscura serve is up but its endpoint did not answer: ' + probeResult.message),
    latencyMs: probeResult.latencyMs,
    resolvedAt: now(),
    endpointSource: launch.reused ? 'local' : 'local-launch',
  })
}

export const obscuraRuntime: BackendRuntime = {
  kind: 'obscura',
  probe,
  exec: (req) => (executor === null ? Promise.resolve(null) : executor(req)),
  localOnly: true,
  // Headless: it never touches the user's daily browser.
  ownsUserBrowser: false,
  // Frames come from the CDP screencast worker (the probed wsUrl is a real CDP endpoint).
  usesCdpWorker: true,
  // CRITICAL — findings §2.1: injecting this wsUrl would spawn a fresh
  // connection per tool call, i.e. a fresh blank browser.
  injectsEndpoint: false,
  // Measured 2026-11-30: Storage.getCookies / setCookies answer on the same
  // connection, so the bridge works without relying on the injected wsUrl.
  supportsCookieBridge: true,
  channel: { frames: 'cdp-worker', tabbitInventory: false, egoRuntime: false, panelActions: false },
}
