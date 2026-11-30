import { describe, expect, it } from 'vitest'
import { buildObscuraServeArgs, discoverObscuraBinary, launchObscuraServe, OBSCURA_BLOCKED_ARGS, stopLocalBrowser } from '../src/cdp/launcher.ts'

/**
 * obscura discovery + argv assembly.
 *
 * Two of these assertions are load-bearing for the whole channel:
 *  - `--workers 1` is the singleton contract (more workers = more independent
 *    browser contexts, all invisible to a reconnect);
 *  - `--allow-private-network` is the only reason loopback pages are reachable
 *    at all (obscura blocks them by default — findings R7).
 */
describe('obscura binary discovery', () => {
  const existsFor = (present: readonly string[]) => (p: string) => present.includes(p)

  it('prefers an explicit servePath', () => {
    expect(discoverObscuraBinary('D:/tools/obscura.exe', 'win32', existsFor(['D:/tools/obscura.exe']))).toBe('D:/tools/obscura.exe')
  })

  it('walks the documented install roots in order', () => {
    const bundled = 'C:/Program Files/opt/obscura-x86_64-windows-stealth/obscura.exe'
    expect(discoverObscuraBinary('', 'win32', existsFor([bundled]))).toBe(bundled)
  })

  it('falls back to the bare PATH name when nothing exists (the readiness gate decides)', () => {
    expect(discoverObscuraBinary('', 'win32', existsFor([]))).toBe('obscura')
    expect(discoverObscuraBinary('', 'linux', existsFor([]))).toBe('obscura')
  })
})

describe('obscura serve argv', () => {
  it('always carries the managed flags', () => {
    const args = buildObscuraServeArgs({ port: 9335, storageDir: 'C:/profiles/obscura' })
    expect(args.slice(0, 2)).toEqual(['serve', '--host'])
    expect(args).toContain('--port')
    expect(args[args.indexOf('--port') + 1]).toBe('9335')
    expect(args[args.indexOf('--workers') + 1]).toBe('1')
    expect(args).toContain('--allow-private-network')
    expect(args[args.indexOf('--storage-dir') + 1]).toBe('C:/profiles/obscura')
    expect(args).toContain('--stealth')
  })

  it('drops --stealth only when the row explicitly opts out', () => {
    expect(buildObscuraServeArgs({ port: 1, storageDir: 'C:/p', stealth: false })).not.toContain('--stealth')
  })

  it('cannot be made to override the managed flags (bare flag swallows its value)', () => {
    const args = buildObscuraServeArgs({
      port: 9335,
      storageDir: 'C:/p',
      extra: '--proxy=http://127.0.0.1:7890 --port 9222 --workers 4 --ready-file D:/x.json --host 0.0.0.0 --user-agent ua',
    })
    // One --port / one --workers, both the managed values.
    expect(args.filter((a) => a === '--port')).toHaveLength(1)
    expect(args[args.indexOf('--port') + 1]).toBe('9335')
    expect(args.filter((a) => a === '--workers')).toHaveLength(1)
    expect(args[args.indexOf('--workers') + 1]).toBe('1')
    expect(args).not.toContain('0.0.0.0')
    expect(args).not.toContain('9222')
    expect(args).not.toContain('D:/x.json')
    // User args that are NOT managed survive, in order.
    expect(args).toContain('--proxy=http://127.0.0.1:7890')
    expect(args[args.indexOf('--user-agent') + 1]).toBe('ua')
  })

  it('passes a ready file through verbatim (native path, never /tmp)', () => {
    // /tmp/... is not a Windows path: the serve's ready-file write fails there
    // with os error 3, and the readiness poll would then wait for a file that
    // can never appear.
    const native = 'C:\\Users\\u\\AppData\\Local\\Temp\\dsh-obscura-ready.json'
    const args = buildObscuraServeArgs({ port: 1, storageDir: 'C:/p', readyFile: native })
    expect(args[args.indexOf('--ready-file') + 1]).toBe(native)
  })

  it('keeps the blocked list honest (the flags it promises to own)', () => {
    expect([...OBSCURA_BLOCKED_ARGS].sort()).toEqual(['--address', '--host', '--port', '--ready-file', '--workers'])
  })
})
describe('obscura serve singleton & stop', () => {
  function ioWith(record: Record<string, unknown> | null, alive: { value: boolean }, events: string[]) {
    return {
      exists: () => record !== null,
      readFile: () => JSON.stringify(record ?? {}),
      writeFile: () => { events.push('write') },
      removeFile: () => { events.push('remove') },
      isAlive: () => alive.value,
      killTree: () => { events.push('kill'); alive.value = false },
      spawn: () => { events.push('spawn'); return { pid: 4242 } },
      fetchVersion: async () => ({ ok: true }),
      now: () => 1,
      sleep: async () => {},
      makePort: async () => 9336,
    }
  }

  it('takes the singleton slot away from a live chrome instance', async () => {
    const alive = { value: true }
    const events: string[] = []
    const io = ioWith({ pid: 111, port: 9222, endpoint: 'http://127.0.0.1:9222', engine: 'chrome' }, alive, events)
    const out = await launchObscuraServe({ servePath: 'C:/obscura.exe', timeoutMs: 1000 }, io)
    expect(out.ok).toBe(true)
    expect(events[0]).toBe('kill')
    expect(events).toContain('spawn')
  })

  it('stops the recorded serve and leaves no pid behind', async () => {
    const alive = { value: true }
    const events: string[] = []
    const io = ioWith({ pid: 777, port: 9335, endpoint: 'http://127.0.0.1:9335', engine: 'obscura' }, alive, events)
    const out = await stopLocalBrowser({ graceMs: 50 }, io)
    expect(out.ok).toBe(true)
    expect(alive.value).toBe(false)
    expect(events).toContain('remove')
  })
})
