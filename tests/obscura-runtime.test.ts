import { describe, expect, it } from 'vitest'
import { allRuntimes, runtimeOf } from '../src/runtime/backend-runtime.ts'
import { obscuraRuntime, setObscuraExecutor } from '../src/runtime/obscura-runtime.ts'
import { createAttachCache, emptyAttachState } from '../src/cdp-targets.ts'

/**
 * These flags ARE the design (findings §2.1):
 *   - `injectsEndpoint: false` keeps the ego runtime away. Injecting a wsUrl
 *     means one fresh connection per tool call, and obscura scopes browser
 *     state PER WEBSOCKET — every call would get a blank browser.
 *   - `edgeRuntime: false` plus `exec` means the channel answers for itself and
 *     no call can fall through to the user's own browser.
 */
describe('obscura runtime capability flags', () => {
  it('is registered exactly once', () => {
    const kinds = allRuntimes().map((runtime) => runtime.kind)
    expect(kinds.filter((kind) => kind === 'obscura')).toHaveLength(1)
    expect(kinds).toHaveLength(5)
    expect(runtimeOf('obscura')).toBe(obscuraRuntime)
  })

  it('pins the flags that make the channel safe', () => {
    expect(obscuraRuntime).toMatchObject({
      kind: 'obscura',
      localOnly: true,
      ownsUserBrowser: false,
      usesCdpWorker: true,
      injectsEndpoint: false,
      channel: { frames: 'cdp-worker', tabbitInventory: false, egoRuntime: false, panelActions: false },
    })
    expect(typeof obscuraRuntime.exec).toBe('function')
  })
})

describe('obscura executor seam', () => {
  it('answers null until the host registers a dispatcher', async () => {
    setObscuraExecutor(null)
    const out = await obscuraRuntime.exec!({ tool: 'bcdp_status', args: {}, task: 't' })
    expect(out).toBeNull()
  })

  it('routes to the registered dispatcher and reports its payload verbatim', async () => {
    const seen: Array<{ tool: string; task: string }> = []
    setObscuraExecutor(async (req) => { seen.push({ tool: req.tool, task: req.task }); return { ok: true, backend: 'obscura' } })
    try {
      const out = await obscuraRuntime.exec!({ tool: 'bcdp_js', args: { expression: '1' }, task: 'space-1' })
      expect(out).toEqual({ ok: true, backend: 'obscura' })
      expect(seen).toEqual([{ tool: 'bcdp_js', task: 'space-1' }])
    } finally {
      setObscuraExecutor(null)
    }
  })
})

describe('obscura probe', () => {
  it('refuses a link of another kind instead of probing it', async () => {
    const cache = createAttachCache()
    const out = await obscuraRuntime.probe({
      input: { targets: [], activeTargetId: '', mode: 'auto', cache },
      cache,
      suggested: { ...emptyAttachState(), mode: 'auto', status: 'idle' },
      link: { id: 'lp', kind: 'lightpanda', label: 'lp', enabled: true, note: '', servePath: '' },
      now: () => 1,
    })
    expect(out).toMatchObject({ status: 'unreachable', code: 'runtime-kind-mismatch' })
  })

  it('publishes a structured failure when the serve cannot start (never silently ready)', async () => {
    const cache = createAttachCache()
    const out = await obscuraRuntime.probe({
      input: {
        targets: [], activeTargetId: '', mode: 'auto', cache,
        launcherIo: {
          exists: () => false,
          readFile: () => '',
          writeFile: () => {},
          removeFile: () => {},
          isAlive: () => false,
          killTree: () => {},
          spawn: () => { throw new Error('spawn refused') },
          fetchVersion: async () => ({ ok: false }),
          now: () => 1,
          sleep: async () => {},
          makePort: async () => 9335,
        },
      },
      cache,
      suggested: { ...emptyAttachState(), mode: 'auto', status: 'idle' },
      link: { id: 'os', kind: 'obscura', label: 'os', enabled: true, note: '', servePath: 'C:/missing/obscura.exe', storageDir: '', stealth: true },
      now: () => 1,
    })
    expect(out.status).toBe('unreachable')
    expect(out.code).toBe('spawn-failed')
    expect(out.linkKind).toBe('obscura')
  })
})
