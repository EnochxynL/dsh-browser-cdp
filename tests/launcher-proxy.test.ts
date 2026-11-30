// 1.20.0-rc.5 — task_1.7：`buildLaunchArgs` 的受控 `proxy` 形参。
//
// 这里守两条边界，缺一条都会静默出事：
//  1. bypass 串必须与 `runtime/ego-linux/src/chrome.mjs` **逐字符一致**——两条通道挂同一份
//     代理时不可能有两套回环规则，所以直接把它从 chrome.mjs 里抠出来比对，而不是抄一份常量
//     各写各的（抄就会漂）。
//  2. `proxy` 形参**不是**解除 `BLOCKED_ARGS`：用户在 chromeArgs 里写的 `--proxy-server`
//     依旧要被过滤掉，否则宿主的安全边界就被一个实例池的口子绕开了。
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { buildLaunchArgs, PROXY_BYPASS_LIST } from '../src/cdp/launcher.ts'

const CHROME_MJS = fileURLToPath(new URL('../runtime/ego-linux/src/chrome.mjs', import.meta.url))

/** 从 chrome.mjs 源码里抠出 `--proxy-bypass-list=` 后面那串。 */
function bypassFromChromeMjs(): string {
  const src = readFileSync(CHROME_MJS, 'utf8')
  const match = src.match(/--proxy-bypass-list=([^"\n]+)/)
  if (match === null) throw new Error('chrome.mjs 里找不到 --proxy-bypass-list 的值')
  return match[1]!
}

const BASE = { userDataDir: 'C:/quicksearch-profile', port: 0, headless: true }

describe('buildLaunchArgs 的受控 proxy（task_1.7）', () => {
  it('bypass 串与 chrome.mjs:859 逐字符一致', () => {
    expect(PROXY_BYPASS_LIST).toBe(bypassFromChromeMjs())
  })

  it('proxy 注入 --proxy-server + bypass，且排在 --headless=new 之前', () => {
    const args = buildLaunchArgs({ ...BASE, proxy: 'http://127.0.0.1:7890' })

    expect(args).toContain('--proxy-server=http://127.0.0.1:7890')
    expect(args).toContain(`--proxy-bypass-list=${PROXY_BYPASS_LIST}`)

    const atProxy = args.indexOf('--proxy-server=http://127.0.0.1:7890')
    const atHeadless = args.indexOf('--headless=new')
    expect(atProxy).toBeGreaterThan(-1)
    expect(atHeadless).toBeGreaterThan(atProxy)
  })

  it('proxy 缺省 / 空串 / 纯空白 → 一个 proxy flag 都不加（直连）', () => {
    for (const proxy of [undefined, '', '   ']) {
      const args = buildLaunchArgs({ ...BASE, ...(proxy === undefined ? {} : { proxy }) })
      expect(args.filter((arg) => arg.startsWith('--proxy-'))).toEqual([])
    }
  })

  it('proxy 首尾空白被 trim（粘贴配置时的常见形态）', () => {
    const args = buildLaunchArgs({ ...BASE, proxy: '  http://127.0.0.1:7890  ' })
    expect(args).toContain('--proxy-server=http://127.0.0.1:7890')
  })

  it('用户在 chromeArgs 里塞的 --proxy-server 仍被过滤（BLOCKED_ARGS 没解除）', () => {
    const args = buildLaunchArgs({
      ...BASE,
      proxy: 'http://127.0.0.1:7890',
      chromeArgs: '--proxy-server=http://evil:1 --proxy-bypass-list=* --force-dark',
    })

    // 全 argv 里只允许受控注入的那一份
    expect(args.filter((arg) => arg.startsWith('--proxy-server'))).toEqual(['--proxy-server=http://127.0.0.1:7890'])
    expect(args.filter((arg) => arg.startsWith('--proxy-bypass-list'))).toEqual([`--proxy-bypass-list=${PROXY_BYPASS_LIST}`])
    // 用户其它参数照常保留
    expect(args).toContain('--force-dark')
  })

  it('不传 proxy 时，用户偷塞的 --proxy-server 同样被过滤（既有安全边界不变）', () => {
    const args = buildLaunchArgs({ ...BASE, chromeArgs: '--proxy-server=http://evil:1 --lang=zh' })
    expect(args.filter((arg) => arg.startsWith('--proxy-server'))).toEqual([])
    expect(args).toContain('--lang=zh')
  })
})
