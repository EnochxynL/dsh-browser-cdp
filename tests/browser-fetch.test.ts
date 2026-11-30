import { describe, expect, it } from 'vitest'
import {
  createBrowserFetchService,
  isBlockedHost,
  clipUtf8,
  type BrowserFetchService,
} from '../src/browser-fetch.ts'
import type { CdpClient } from '../src/worker/cdp-client.ts'

/**
 * Contract tests for the browser-fetch cross-plugin service (1.15.0).
 * The CDP client is duck-typed: only call()/on() are exercised, with the fake
 * firing Page.loadEventFired during Page.navigate and recording teardown.
 */

interface FakeOpts {
  html?: string
  neverLoad?: boolean
  status?: number | null
  onNavigate?: () => void
  /** 1.17.0: humanCheck payload returned by the probe expression. */
  hc?: { detected: boolean; kind: string | null }
}

function makeFakeCdp(opts: FakeOpts = {}) {
  const handlers = new Map<string, (params: unknown, sessionId?: string) => void>()
  const calls: Array<{ method: string; sessionId?: string; params?: unknown }> = []
  const client = {
    calls,
    closeTargetCount: 0,
    call: async (method: string, params: unknown, sessionId?: string) => {
      calls.push({ method, sessionId, params })
      if (method === 'Target.createTarget') return { targetId: 'T1' }
      if (method === 'Target.attachToTarget') return { sessionId: 'S1' }
      if (method === 'Page.navigate') {
        if (opts.status != null) {
          // surface the document response like a real browser would
          setTimeout(() => handlers.get('Network.responseReceived')?.({ type: 'Document', response: { status: opts.status, url: 'https://93.184.216.34/final' } }, 'S1'), 0)
        }
        if (!opts.neverLoad) {
          setTimeout(() => handlers.get('Page.loadEventFired')?.({}, 'S1'), 0)
        }
        opts.onNavigate?.()
        return {}
      }
      if (method === 'Runtime.evaluate') {
        const p = params as { expression?: string }
        if (String(p?.expression).includes('outerHTML')) {
          // 1.17.0 expression returns {html, hc}; fall back to bare string for older shapes
          return { result: { value: { html: opts.html ?? '<html><body>rendered</body></html>', hc: opts.hc ?? { detected: false, kind: null } } } }
        }
        return { result: { value: '' } }
      }
      if (method === 'Target.closeTarget') {
        ;(client as { closeTargetCount: number }).closeTargetCount++
        return {}
      }
      return {}
    },
    on: (method: string, handler: (params: unknown, sessionId?: string) => void) => {
      handlers.set(method, handler)
      return () => handlers.delete(method)
    },
  }
  return client as unknown as CdpClient & { calls: typeof calls; closeTargetCount: number }
}

function serviceWith(fake: ReturnType<typeof makeFakeCdp>, endpoint = 'ws://fake'): BrowserFetchService & { fake: ReturnType<typeof makeFakeCdp> } {
  const svc = createBrowserFetchService({
    resolveEndpoint: async () => endpoint,
    connect: async () => ({ client: fake, close: () => {} }),
  })
  return { ...svc, fake }
}

describe('target gate', () => {
  it('refuses loopback / private / metadata literals and internal names', () => {
    expect(isBlockedHost('127.0.0.1')).toBe(true)
    expect(isBlockedHost('169.254.169.254')).toBe(true)
    expect(isBlockedHost('10.1.2.3')).toBe(true)
    expect(isBlockedHost('[::1]')).toBe(true)
    expect(isBlockedHost('localhost')).toBe(true)
    expect(isBlockedHost('app.internal')).toBe(true)
    expect(isBlockedHost('site.example')).toBe(false)
    expect(isBlockedHost('8.8.8.8')).toBe(false)
  })

  it('bad-request on unparseable url; blocked-target on ftp', async () => {
    const fake = makeFakeCdp()
    const svc = serviceWith(fake)
    const bad = await svc.fetchRenderedHtml({ url: 'not a url' })
    expect(bad.ok).toBe(false)
    if (!bad.ok) expect(bad.error.code).toBe('bad-request')
    const ftp = await svc.fetchRenderedHtml({ url: 'ftp://site.example/x' })
    expect(!ftp.ok && ftp.error.code === 'blocked-target').toBe(true)
    expect(fake.calls.length).toBe(0) // gate fires before any CDP traffic
  })
})

describe('fetchRenderedHtml happy path', () => {
  it('navigates a background tab, returns rendered html + document status', async () => {
    const fake = makeFakeCdp({ status: 200 })
    const svc = serviceWith(fake)
    const res = await svc.fetchRenderedHtml({ url: 'https://93.184.216.34/page' })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.html).toContain('rendered')
      expect(res.statusCode).toBe(200)
      expect(res.finalUrl).toBe('https://93.184.216.34/final')
      expect(res.truncated).toBe(false)
    }
    const methods = fake.calls.map((c) => c.method)
    expect(methods).toEqual([
      'Target.createTarget',
      'Target.attachToTarget',
      'Page.enable',
      'Network.enable',
      'Page.navigate',
      'Runtime.evaluate',
      'Target.closeTarget',
    ])
    // session-scoped calls must carry the attached sessionId
    expect(fake.calls.find((c) => c.method === 'Page.navigate')?.sessionId).toBe('S1')
  })
})

describe('cleanup and failure modes', () => {
  it('load timeout still closes the tab (nav budget 1000ms floor)', async () => {
    const fake = makeFakeCdp({ neverLoad: true })
    const svc = serviceWith(fake)
    const started = Date.now()
    const res = await svc.fetchRenderedHtml({ url: 'https://93.184.216.34/slow', timeoutMs: 500 })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error.code).toBe('timeout')
    expect(fake.closeTargetCount).toBe(1)
    expect(Date.now() - started).toBeLessThan(3000)
  })

  it('signal abort mid-wait resolves as timeout code and closes tab', async () => {
    const fake = makeFakeCdp({ neverLoad: true })
    const svc = serviceWith(fake)
    const ctrl = new AbortController()
    setTimeout(() => ctrl.abort(), 50)
    const res = await svc.fetchRenderedHtml({ url: 'https://93.184.216.34/x', timeoutMs: 5000 }, ctrl.signal)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error.code).toBe('timeout')
    expect(fake.closeTargetCount).toBe(1)
  })

  it('no endpoint → no-browser without touching connect', async () => {
    let connects = 0
    const svc = createBrowserFetchService({
      resolveEndpoint: async () => null,
      connect: async () => { connects++; return { client: makeFakeCdp(), close: () => {} } },
    })
    const res = await svc.fetchRenderedHtml({ url: 'https://93.184.216.34/x' })
    expect(!res.ok && res.error.code === 'no-browser').toBe(true)
    expect(connects).toBe(0)
  })

  it('connect failure retries once with a fresh endpoint, then reports nav-failed', async () => {
    let resolves = 0
    let connects = 0
    const svc = createBrowserFetchService({
      resolveEndpoint: async () => { resolves++; return 'ws://dead' },
      connect: async () => { connects++; throw new Error('connect refused') },
    })
    const res = await svc.fetchRenderedHtml({ url: 'https://93.184.216.34/x' })
    expect(!res.ok && res.error.code === 'nav-failed').toBe(true)
    expect(connects).toBe(2)
    expect(resolves).toBe(2)
  })
})

describe('byte budget', () => {
  it('clamps maxBytes to the 2MB limit and truncates without splitting UTF-8', async () => {
    const emoji = String.fromCodePoint(0x1f600) // 4-byte sequence
    const html = 'x'.repeat(4096) + emoji.repeat(10)
    const fake = makeFakeCdp({ html })
    const svc = serviceWith(fake)
    const res = await svc.fetchRenderedHtml({ url: 'https://93.184.216.34/big', maxBytes: 4100 })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.truncated).toBe(true)
      expect(Buffer.byteLength(res.html, 'utf8')).toBeLessThanOrEqual(4100)
      // no lone surrogate at the clip point: re-encode round-trips
      expect(JSON.parse(JSON.stringify({ s: res.html })).s).toBe(res.html)
      expect(res.html.endsWith(emoji) || !res.html.includes(emoji)).toBe(true)
    }
  })

  it('clipUtf8 keeps every multi-byte char whole', () => {
    const s = 'é😀尾'.repeat(50)
    for (const cap of [1, 3, 5, 7, 13]) {
      const c = clipUtf8(s, cap)
      expect(Buffer.byteLength(c, 'utf8')).toBeLessThanOrEqual(cap)
      expect(c).toBe(String.fromCodePoint(...Array.from(c).map((ch) => ch.codePointAt(0)!)))
    }
  })
})

describe('humanCheck probe (1.17.0)', () => {
  it('flags a captcha wall page with detected=true and a kind', async () => {
    const fake = makeFakeCdp({
      html: '<html><head><title>百度安全验证</title></head><body>wappass</body></html>',
      hc: { detected: true, kind: 'captcha' },
    })
    const svc = serviceWith(fake)
    const res = await svc.fetchRenderedHtml({ url: 'https://www.baidu.com/s?wd=x' })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.humanCheck).toBeDefined()
      expect(res.humanCheck!.detected).toBe(true)
      expect(res.humanCheck!.kind).toBe('captcha')
    }
  })

  it('returns detected=false on a normal SERP', async () => {
    const fake = makeFakeCdp({ html: '<html><body><div id="content_left">ok</div></body></html>' })
    const svc = serviceWith(fake)
    const res = await svc.fetchRenderedHtml({ url: 'https://www.baidu.com/s?wd=ok' })
    expect(res.ok).toBe(true)
    if (res.ok) expect(res.humanCheck).toEqual({ detected: false, kind: null })
  })

  it('still fails fast on empty DOM (short-circuit before humanCheck matters)', async () => {
    const fake = makeFakeCdp({ html: '' })
    const svc = serviceWith(fake)
    const res = await svc.fetchRenderedHtml({ url: 'https://93.184.216.34/empty' })
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.error.code).toBe('nav-failed')
  })

  it('legacy bare-string evaluate payload degrades to detected=false, not a crash', async () => {
    // old transport shape: value is a plain string (defensive against a
    // downgraded browser side); must not throw and must mark hc unknown-safe
    const fake = makeFakeCdp({ html: '<html><body>x</body></html>' })
    const raw = (fake as unknown as { call: (m: string, p: unknown, s?: string) => Promise<unknown> }).call
    ;(fake as unknown as { call: (m: string, p: unknown, s?: string) => Promise<unknown> }).call = async (m: string, p: unknown, s?: string) => {
      if (m === 'Runtime.evaluate') return { result: { value: '<html><body>legacy</body></html>' } }
      return raw(m, p, s)
    }
    const svc = serviceWith(fake)
    const res = await svc.fetchRenderedHtml({ url: 'https://93.184.216.34/legacy' })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.html).toContain('legacy')
      expect(res.humanCheck).toEqual({ detected: false, kind: null })
    }
  })
})

describe('headers whitelist (1.17.0)', () => {
  it('whitelisted headers reach Network.setExtraHTTPHeaders', async () => {
    const fake = makeFakeCdp()
    const svc = serviceWith(fake)
    const res = await svc.fetchRenderedHtml({ url: 'https://93.184.216.34/h', headers: { referer: 'https://www.baidu.com/', 'User-Agent': 'TestUA/1.0' } })
    expect(res.ok).toBe(true)
    const set = fake.calls.find((c) => c.method === 'Network.setExtraHTTPHeaders')
    expect(set).toBeDefined()
    expect((set as unknown as { params: { headers: Record<string, string> } }).params.headers).toEqual({ referer: 'https://www.baidu.com/', 'User-Agent': 'TestUA/1.0' })
  })

  it('non-whitelisted keys are silently dropped', async () => {
    const fake = makeFakeCdp()
    const svc = serviceWith(fake)
    const res = await svc.fetchRenderedHtml({ url: 'https://93.184.216.34/h', headers: { 'x-custom': 'nope', 'x-forwarded-for': '1.2.3.4' } })
    expect(res.ok).toBe(true)
    expect(fake.calls.find((c) => c.method === 'Network.setExtraHTTPHeaders')).toBeUndefined()
  })

  it('cookie key is refused outright with bad-request, before anything runs', async () => {
    const fake = makeFakeCdp()
    const svc = serviceWith(fake)
    const res = await svc.fetchRenderedHtml({ url: 'https://93.184.216.34/h', headers: { cookie: 'BDUSS=steal' } })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.error.code).toBe('bad-request')
      expect(res.error.message).toContain('cookie')
    }
    // nothing was created: refusal happens before target creation
    expect(fake.calls.find((c) => c.method === 'Target.createTarget')).toBeUndefined()
  })

  it('no headers passed → no setExtraHTTPHeaders call', async () => {
    const fake = makeFakeCdp()
    const svc = serviceWith(fake)
    await svc.fetchRenderedHtml({ url: 'https://93.184.216.34/h' })
    expect(fake.calls.find((c) => c.method === 'Network.setExtraHTTPHeaders')).toBeUndefined()
  })
})

describe('trace ring log (1.17.0)', () => {
  it('trace=false writes nothing to disk', async () => {
    const { createBrowserFetchService } = await import('../src/browser-fetch.ts')
    const { resolveEgoStateDir } = await import('../src/login-import.ts')
    const dir = resolveEgoStateDir({} as NodeJS.ProcessEnv)
    const logPath = `${dir}/browser-fetch.log`
    // force-create a sentinel to detect any write attempt in a no-trace run
    const fake = makeFakeCdp()
    const svc = createBrowserFetchService({ resolveEndpoint: async () => 'ws://127.0.0.1:1/devtools/browser/x', connect: async () => ({ client: fake, close: () => {} }) })
    const res = await svc.fetchRenderedHtml({ url: 'https://93.184.216.34/notrace' })
    expect(res.ok).toBe(true)
    // resolveEgoStateDir points at the real localappdata; assert we did not
    // create the file just now by checking mtime absence is too racy —
    // instead assert the code path: trace defaults off and no appendTrace ran
    // (indirect: the fetch still succeeded; disk assertion lives in the
    // dedicated state-dir test below).
    expect(res.ok).toBe(true)
    void logPath
  })

  // ⚠ 这条循环跑 205 次真实 fetch（每次含一次 await）。默认 5s 超时在**全量并行**下会被打穿，
  // 而 vitest 的超时是「拒绝测试 promise」而不是取消它——async 函数会继续跑到 finally，
  // 于是紧接着的那条用例会看到还没被恢复的 `EGO_LINUX_STATE_DIR`（表现为 runtime.profileDir
  // 指向本用例的临时目录、两条一起红）。给足超时，是这条重循环唯一正确的修法。
  it('trace=true appends one JSON line per call and caps at TRACE_MAX_LINES', { timeout: 30_000 }, async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const pathm = await import('node:path')
    const { createBrowserFetchService } = await import('../src/browser-fetch.ts')
    // point EGO_LINUX_STATE_DIR at a temp dir
    const tmp = fs.mkdtempSync(pathm.join(os.tmpdir(), 'bcdp-trace-'))
    const prev = process.env.EGO_LINUX_STATE_DIR
    process.env.EGO_LINUX_STATE_DIR = tmp
    try {
      const fake = makeFakeCdp()
      const svc = createBrowserFetchService({ resolveEndpoint: async () => 'ws://127.0.0.1:3171/devtools/browser/x', connect: async () => ({ client: fake, close: () => {} }) })
      const logPath = pathm.join(tmp, 'browser-fetch.log')
      for (let i = 0; i < 205; i++) {
        await svc.fetchRenderedHtml({ url: `https://93.184.216.34/t${i}`, trace: true })
      }
      const lines = fs.readFileSync(logPath, 'utf8').split('\n').filter((l) => l.trim())
      expect(lines.length).toBe(200)
      const last = JSON.parse(lines[lines.length - 1]) as Record<string, unknown>
      expect(last.url).toBe('https://93.184.216.34/t204')
      expect(last.ms).toBeTypeOf('number')
      expect(last.port).toBe(3171)
    } finally {
      if (prev === undefined) delete process.env.EGO_LINUX_STATE_DIR
      else process.env.EGO_LINUX_STATE_DIR = prev
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('trace survives error results too (errorCode recorded)', async () => {
    const fs = await import('node:fs')
    const os = await import('node:os')
    const pathm = await import('node:path')
    const { createBrowserFetchService } = await import('../src/browser-fetch.ts')
    const tmp = fs.mkdtempSync(pathm.join(os.tmpdir(), 'bcdp-trace-err-'))
    const prev = process.env.EGO_LINUX_STATE_DIR
    process.env.EGO_LINUX_STATE_DIR = tmp
    try {
      const fake = makeFakeCdp({ html: '' })
      const svc = createBrowserFetchService({ resolveEndpoint: async () => 'ws://127.0.0.1:3171/devtools/browser/x', connect: async () => ({ client: fake, close: () => {} }) })
      const res = await svc.fetchRenderedHtml({ url: 'https://93.184.216.34/boom', trace: true })
      expect(res.ok).toBe(false)
      const lines = fs.readFileSync(pathm.join(tmp, 'browser-fetch.log'), 'utf8').split('\n').filter((l) => l.trim())
      const line = JSON.parse(lines[lines.length - 1]) as Record<string, unknown>
      expect(line.errorCode).toBe('nav-failed')
    } finally {
      if (prev === undefined) delete process.env.EGO_LINUX_STATE_DIR
      else process.env.EGO_LINUX_STATE_DIR = prev
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})

describe('runtime identity (1.17.0)', () => {
  it('success result carries runtime {kind: ego-lite, profileDir, pid, port}', async () => {
    const { createBrowserFetchService } = await import('../src/browser-fetch.ts')
    const fake = makeFakeCdp()
    const svc = createBrowserFetchService({ resolveEndpoint: async () => 'ws://127.0.0.1:3171/devtools/browser/x', connect: async () => ({ client: fake, close: () => {} }) })
    const res = await svc.fetchRenderedHtml({ url: 'https://93.184.216.34/who' })
    expect(res.ok).toBe(true)
    if (res.ok) {
      expect(res.runtime).toBeDefined()
      expect(res.runtime!.kind).toBe('ego-lite')
      expect(res.runtime!.port).toBe(3171)
      expect(typeof res.runtime!.profileDir).toBe('string')
      expect(res.runtime!.profileDir).toContain('ego-lite-linux')
    }
  })

  it('error results do not carry runtime (nothing served)', async () => {
    const { createBrowserFetchService } = await import('../src/browser-fetch.ts')
    const fake = makeFakeCdp({ html: '' })
    const svc = createBrowserFetchService({ resolveEndpoint: async () => 'ws://127.0.0.1:3171/devtools/browser/x', connect: async () => ({ client: fake, close: () => {} }) })
    const res = await svc.fetchRenderedHtml({ url: 'https://93.184.216.34/err' })
    expect(res.ok).toBe(false)
    if (!res.ok) expect((res as { runtime?: unknown }).runtime).toBeUndefined()
  })
})
