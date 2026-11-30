import { afterAll, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { existsSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { buildObscuraServeArgs, discoverObscuraBinary, launchObscuraServe, stopLocalBrowser } from '../src/cdp/launcher.ts'
import { probeEndpoint } from '../src/cdp-targets.ts'
import { ObscuraSession } from '../src/obscura/session.ts'
import { disposeObscuraSession, executeObscuraTool, obscuraSessionFor } from '../src/obscura/tools.ts'

/**
 * REAL-MACHINE verification for the obscura channel.
 *
 * Skipped when no obscura binary is installed: the plugin only ever PROBES a
 * user-installed binary (it is not bundled and never downloaded — findings §1/
 * R10), so a machine without one has nothing to verify.
 *
 * The page set is served from a loopback HTTP server on purpose: the channel
 * must be verifiable with no outbound network, and `--allow-private-network`
 * is what makes loopback reachable at all (findings R7).
 */
const WIN_BINARY = 'C:/Program Files/opt/obscura-x86_64-windows-stealth/obscura.exe'
const BINARY = process.platform === 'win32' ? WIN_BINARY : ''
const HAS_BINARY = BINARY !== '' && existsSync(BINARY)

const PAGE_1 = `<!doctype html><html><head><title>fixture one</title></head><body>
<h1 id="head">fixture</h1>
<p class="quote">alpha</p><p class="quote">beta</p>
<form><input id="field" value=""><select id="pick"><option value="a">A</option><option value="b">B</option></select><input id="flag" type="checkbox"><button id="go" type="button" onclick="document.title='clicked'">go</button></form>
<a id="next" href="/page/2">Next</a>
</body></html>`
const PAGE_2 = `<!doctype html><html><head><title>fixture two</title></head><body><p class="quote">gamma</p></body></html>`

let server: Server | null = null
let baseUrl = ''

async function startFixture(): Promise<void> {
  if (server !== null) return
  server = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end((req.url ?? '').startsWith('/page/2') ? PAGE_2 : PAGE_1)
  })
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  baseUrl = `http://127.0.0.1:${port}`
}

afterAll(async () => {
  await disposeObscuraSession()
  if (HAS_BINARY) await stopLocalBrowser()
  if (server !== null) await new Promise<void>((resolve) => server!.close(() => resolve()))
})

describe.skipIf(!HAS_BINARY)('obscura live', () => {
  it('launches the managed serve and answers /json/version', async () => {
    await startFixture()
    const launch = await launchObscuraServe({ servePath: BINARY, timeoutMs: 30000 })
    expect(launch.ok).toBe(true)
    if (!launch.ok) return
    expect(launch.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    const probe = await probeEndpoint(launch.endpoint, { timeoutMs: 5000 })
    expect(probe.ok).toBe(true)
    expect(probe.wsUrl ?? '').toContain('/devtools/browser')
  }, 120000)

  it('drives a page end-to-end on ONE connection', async () => {
    await startFixture()
    const launch = await launchObscuraServe({ servePath: BINARY, timeoutMs: 30000 })
    if (!launch.ok) throw new Error(launch.message)
    const probe = await probeEndpoint(launch.endpoint, { timeoutMs: 5000 })
    const session = new ObscuraSession({ endpoint: launch.endpoint, wsUrl: probe.wsUrl ?? '' })
    const version = await session.version()
    expect(version.product).toMatch(/Chrome\//)
    const target = await session.ensureTarget()
    expect(target.targetId).not.toBe('')

    const live = obscuraSessionFor(launch.endpoint, probe.wsUrl ?? '')
    const navigated = await executeObscuraTool(live, 'bcdp_navigate', { url: `${baseUrl}/page/1` })
    expect(navigated.ok).toBe(true)
    expect(String(navigated.url)).toContain('/page/1')

    const js = await executeObscuraTool(live, 'bcdp_js', { expression: "document.querySelectorAll('.quote').length" })
    expect(js.ok).toBe(true)
    expect(js.result).toBe(2)

    const read = await executeObscuraTool(live, 'bcdp_read_element', { selector: '#head', what: 'text' })
    expect(read).toMatchObject({ ok: true, value: 'fixture' })

    const snapshot = await executeObscuraTool(live, 'bcdp_snapshot', { maxChars: 2000 })
    expect(snapshot.ok).toBe(true)
    expect(String(snapshot.text)).toContain('fixture')

    const fill = await executeObscuraTool(live, 'bcdp_fill', { selector: '#field', text: 'hello' })
    expect(fill.ok).toBe(true)
    const value = await executeObscuraTool(live, 'bcdp_read_element', { selector: '#field', what: 'value' })
    expect(value).toMatchObject({ ok: true, value: 'hello' })

    const click = await executeObscuraTool(live, 'bcdp_click', { selector: '#next' })
    expect(click, JSON.stringify(click)).toMatchObject({ ok: true })
    await executeObscuraTool(live, 'bcdp_wait', { op: 'url', pattern: '/page/2', timeoutMs: 10000 })
    const afterClick = await executeObscuraTool(live, 'bcdp_page_info', {})
    expect(String((afterClick.page as { url?: string }).url)).toContain('/page/2')

    const shot = await executeObscuraTool(live, 'bcdp_screenshot', {})
    expect(shot.ok).toBe(true)
    const decoded = Buffer.from(String(shot.base64), 'base64')
    expect([...decoded.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47])

    // Back to page 1 (the click above navigated away): these assertions are
    // about the SAME connection driving a NEW navigation, not about page 2.
    const back = await executeObscuraTool(live, 'bcdp_navigate', { url: `${baseUrl}/page/1` })
    expect(back.ok).toBe(true)

    // read_element's four non-count modes
    const html = await executeObscuraTool(live, 'bcdp_read_element', { selector: '#next', what: 'html' })
    expect(String(html.value)).toContain('Next')
    const attr = await executeObscuraTool(live, 'bcdp_read_element', { selector: '#next', what: 'attribute', attribute: 'href' })
    expect(attr.value).toBe('/page/2')
    const visible = await executeObscuraTool(live, 'bcdp_read_element', { selector: '#next', what: 'visible' })
    expect(visible).toBeDefined()
    const count = await executeObscuraTool(live, 'bcdp_read_element', { selector: '.quote', what: 'count' })
    expect(count.count).toBe(2)

    // check / select / hover / scroll on the SAME page (context survives)
    const checked = await executeObscuraTool(live, 'bcdp_check', { selector: '#flag', checked: true })
    expect(checked.ok).toBe(true)
    expect(checked.checked).toBe(true)
    const selected = await executeObscuraTool(live, 'bcdp_select', { selector: '#pick', value: 'b' })
    expect(selected.ok).toBe(true)
    expect(String(selected.chosen)).toBe('b')
    const hovered = await executeObscuraTool(live, 'bcdp_hover', { selector: '#head' })
    expect(hovered.ok).toBe(true)
    const scrolled = await executeObscuraTool(live, 'bcdp_scroll', { deltaY: 200 })
    expect(scrolled.ok).toBe(true)

    // wait: selector + function
    expect((await executeObscuraTool(live, 'bcdp_wait', { op: 'selector', selector: '#head', timeoutMs: 3000 })).ok).toBe(true)
    expect((await executeObscuraTool(live, 'bcdp_wait', { op: 'function', expression: "document.readyState === 'complete'", timeoutMs: 3000 })).ok).toBe(true)

    // script: host-side shim with page/console
    const scripted = await executeObscuraTool(live, 'bcdp_script', { script: "console.log('hi'); const n = await page.evaluate(() => document.querySelectorAll('.quote').length); console.log('n=' + n); return n;" })
    expect(scripted.ok, JSON.stringify(scripted)).toBe(true)
    expect(String(scripted.stdout)).toContain('hi')
    expect(String(scripted.stdout)).toContain('n=')

    // doctor: obscura identity line
    const doctor = await executeObscuraTool(live, 'bcdp_doctor', {})
    expect(doctor.ok).toBe(true)
    expect(String(doctor.text)).toContain('backend: obscura')
    expect(String(doctor.text)).toContain('product:')

    // tab: a second page really opens, and closing it removes it from the list
    const opened = await executeObscuraTool(live, 'bcdp_tab', { op: 'new' })
    expect(opened.ok).toBe(true)
    const afterOpen = await executeObscuraTool(live, 'bcdp_tab', { op: 'list' })
    expect((afterOpen.tabs as unknown[]).length).toBe(2)
    const closed = await executeObscuraTool(live, 'bcdp_tab', { op: 'close', target: String((opened.tab as { targetId?: string }).targetId) })
    expect(closed.ok).toBe(true)
    expect(closed.remaining).toBe(1)

    const tabs = await executeObscuraTool(live, 'bcdp_tab', { op: 'list' })
    expect(tabs.ok).toBe(true)
    expect(Array.isArray(tabs.tabs)).toBe(true)

    const status = await executeObscuraTool(live, 'bcdp_status', {})
    expect(status).toMatchObject({ ok: true, backend: 'obscura', available: true })

    await session.dispose()
  }, 180000)
  it('reuses the recorded serve instead of spawning a second one (singleton)', async () => {
    await startFixture()
    const first = await launchObscuraServe({ servePath: BINARY, timeoutMs: 30000 })
    if (!first.ok) throw new Error(first.message)
    const second = await launchObscuraServe({ servePath: BINARY, timeoutMs: 30000 })
    if (!second.ok) throw new Error(second.message)
    expect(second.reused).toBe(true)
    expect(second.pid).toBe(first.pid)
    expect(second.port).toBe(first.port)
  }, 120000)
})