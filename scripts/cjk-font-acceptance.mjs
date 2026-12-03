#!/usr/bin/env node
/**
 * CJK font acceptance for the managed `obscura serve` (task_10 / R2).
 *
 * What it proves, in one command: the argv the plugin now builds (platform system
 * font dirs passed as repeatable `--font-dir`) renders CJK pixels instead of tofu.
 * It starts obscura itself, screenshots the SAME data: URL page twice — once without
 * any `--font-dir` (baseline tofu) and once with the dirs — and asserts on the PNG
 * byte size. Measured baseline on the dev machine: 11,017 B tofu vs 34,384 B correct
 * (findings A1); the default threshold is a conservative 25 KB.
 *
 * Usage:
 *   node scripts/cjk-font-acceptance.mjs                 # auto platform dirs, both arms
 *   node scripts/cjk-font-acceptance.mjs --no-fonts      # baseline arm only (expects tofu)
 *   node scripts/cjk-font-acceptance.mjs --font-dir D:/fonts --min-bytes 25000
 *   OBS_PATH=/path/to/obscura node scripts/cjk-font-acceptance.mjs
 *
 * Exit 0 = the fonts arm produced a PNG >= --min-bytes; 1 otherwise. The dirs are
 * resolved here (not imported from src/fonts.ts) on purpose: this is an out-of-band
 * acceptance tool that must run without a build step. tests/fonts.test.ts owns the
 * table; keep the two lists in sync if the platform matrix ever changes.
 */
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const value = (name, fallback) => {
  const i = argv.indexOf(name)
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : fallback
}
const fontDirArgs = []
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--font-dir' && argv[i + 1] !== undefined) fontDirArgs.push(argv[i + 1])
}
const minBytes = Number(value('--min-bytes', '25000'))
const outDir = value('--out', join(tmpdir(), 'dsh-cjk-acceptance'))
const onlyBaseline = flag('--no-fonts')

const PAGE = '<html><body style="font-family:system-ui,sans-serif;font-size:22px">'
  + '<h1>中文字体渲染测试</h1>'
  + '<p>简体：搜索引擎 百度 搜狗 360 谷歌</p>'
  + '<p>繁體：臺灣 香港 澳門</p>'
  + '<p>日本語：こんにちは 世界</p>'
  + '<p>한국어: 안녕하세요</p>'
  + '<p>Latin: Hello World 1234</p></body></html>'

function cleanDir(dir) {
  const slashed = dir.trim().replace(/\\/g, '/')
  return slashed.length > 1 ? slashed.replace(/\/+$/, '') : slashed
}

/** Mirror of src/fonts.ts#defaultFontDirs — existing dirs only. */
function platformFontDirs() {
  const home = cleanDir(process.env.HOME ?? process.env.USERPROFILE ?? '')
  const candidates = process.platform === 'win32'
    ? ['C:/Windows/Fonts']
    : process.platform === 'darwin'
      ? ['/System/Library/Fonts', '/Library/Fonts', ...(home === '' ? [] : [home + '/Library/Fonts'])]
      : ['/usr/share/fonts', '/usr/local/share/fonts', ...(home === '' ? [] : [home + '/.local/share/fonts', home + '/.fonts'])]
  return candidates.map(cleanDir).filter((dir) => existsSync(dir))
}

/** Mirror of src/cdp/launcher.ts#discoverObscuraBinary. */
function discoverBinary() {
  if ((process.env.OBS_PATH ?? '') !== '') return process.env.OBS_PATH
  const home = homedir()
  const candidates = process.platform === 'win32'
    ? [
        'C:/Program Files/opt/obscura-x86_64-windows-stealth/obscura.exe',
        join(process.env.LOCALAPPDATA ?? '', 'obscura', 'obscura.exe'),
        join(home, '.dsh', 'cache', 'dsh-browser-cdp', 'bin', 'obscura.exe'),
      ]
    : [
        '/usr/local/bin/obscura',
        '/usr/bin/obscura',
        join(home, '.local', 'bin', 'obscura'),
        join(home, '.dsh', 'cache', 'dsh-browser-cdp', 'bin', 'obscura'),
      ]
  return candidates.find((candidate) => candidate !== '' && existsSync(candidate)) ?? 'obscura'
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close(() => resolve(port))
    })
  })
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function rpc(wsUrl) {
  const ws = new WebSocket(wsUrl)
  let id = 0
  const pending = new Map()
  const ready = new Promise((resolve, reject) => {
    ws.addEventListener('open', () => resolve())
    ws.addEventListener('error', () => reject(new Error('websocket error')))
  })
  ws.addEventListener('message', (event) => {
    const msg = JSON.parse(event.data)
    const slot = pending.get(msg.id)
    if (!slot) return
    pending.delete(msg.id)
    if (msg.error) slot.reject(new Error(msg.error.message))
    else slot.resolve(msg.result)
  })
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    const requestId = ++id
    pending.set(requestId, { resolve, reject })
    const msg = { id: requestId, method, params }
    if (sessionId) msg.sessionId = sessionId
    ws.send(JSON.stringify(msg))
    setTimeout(() => {
      if (pending.delete(requestId)) reject(new Error('timeout ' + method))
    }, 30000)
  })
  return { send, ready, close: () => { try { ws.close() } catch { /* closed */ } } }
}

async function arm(binary, fontDirs, label) {
  const port = await freePort()
  const store = mkdtempSync(join(tmpdir(), 'dsh-cjk-store-'))
  const args = [
    'serve', '--host', '127.0.0.1', '--port', String(port),
    '--workers', '1', '--allow-private-network', '--stealth',
    '--storage-dir', store,
  ]
  for (const dir of fontDirs) args.push('--font-dir', dir)
  const startedAt = Date.now()
  const child = spawn(binary, args, { stdio: 'ignore', windowsHide: true })
  let up = false
  for (let i = 0; i < 200; i++) {
    try {
      const response = await fetch('http://127.0.0.1:' + port + '/json/version')
      if (response.ok) { up = true; break }
    } catch { /* not up yet */ }
    await sleep(100)
  }
  const result = { arm: label, fontDirs, up, readyMs: Date.now() - startedAt, bytes: 0, png: '' }
  if (!up) {
    try { child.kill() } catch { /* gone */ }
    rmSync(store, { recursive: true, force: true })
    return result
  }
  try {
    const version = await (await fetch('http://127.0.0.1:' + port + '/json/version')).json()
    const client = rpc(version.webSocketDebuggerUrl)
    await client.ready
    const targetId = (await client.send('Target.createTarget', { url: 'about:blank' })).targetId
    const { sessionId } = await client.send('Target.attachToTarget', { targetId, flatten: true })
    await client.send('Page.enable', {}, sessionId)
    await client.send('Page.navigate', {
      url: 'data:text/html;charset=utf-8,' + encodeURIComponent(PAGE),
    }, sessionId)
    await sleep(1500)
    const shot = await client.send('Page.captureScreenshot', { format: 'png' }, sessionId)
    const buffer = Buffer.from(shot.data, 'base64')
    mkdirSync(outDir, { recursive: true })
    const png = join(outDir, label + '.png')
    writeFileSync(png, buffer)
    result.bytes = statSync(png).size
    result.png = png
    client.close()
  } catch (error) {
    result.error = String(error.message ?? error)
  }
  try { child.kill() } catch { /* gone */ }
  if (process.platform === 'win32' && child.pid) {
    spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
  }
  await sleep(300)
  rmSync(store, { recursive: true, force: true })
  return result
}

const binary = discoverBinary()
const explicitDirs = fontDirArgs.length > 0 ? fontDirArgs.map(cleanDir) : null
const autoDirs = explicitDirs ?? platformFontDirs()
console.log('obscura:', binary)
console.log('platform font dirs:', autoDirs.length === 0 ? '(none found)' : autoDirs.join(', '))

const baseline = await arm(binary, [], 'no-font-dir')
console.log('arm no-font-dir :', JSON.stringify(baseline))
if (onlyBaseline) {
  // The baseline is EXPECTED to be tofu: a hard failure here would be a fonts-unavailable
  // machine, which this arm cannot distinguish from "the flag did nothing".
  process.exit(baseline.up && baseline.bytes > 0 ? 0 : 1)
}

const withFonts = await arm(binary, autoDirs, 'with-font-dir')
console.log('arm with-font-dir:', JSON.stringify(withFonts))

const ok = withFonts.up && withFonts.bytes >= minBytes
if (!ok) {
  console.error('FAIL: expected >= ' + minBytes + ' B with font dirs, got ' + withFonts.bytes + ' B')
  process.exit(1)
}
if (baseline.bytes > 0 && withFonts.bytes < baseline.bytes * 1.2) {
  console.warn('WARN: with-fonts is not clearly larger than the baseline — the chosen dirs may hold no CJK glyph, or this build ignores --font-dir (render-disabled build?)')
}
console.log('OK: ' + withFonts.bytes + ' B >= ' + minBytes + ' B (baseline ' + baseline.bytes + ' B)')
