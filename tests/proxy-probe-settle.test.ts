import net from 'node:net'
import { describe, expect, it } from 'vitest'
import { classifyAttempt, getThroughProxy } from '../src/proxy-group.ts'

/**
 * Probe settle guarantees (1.21.2 regression).
 *
 * Real failure 2026-12-01: baidu through 127.0.0.1:30987 answered CONNECT 200,
 * completed TLS, then closed WITHOUT a response byte. Nothing settled — no data,
 * no error, no socket timeout — so `probeProxyGroup` hung forever and slot
 * resolution never returned. A probe that can hang is worse than a probe that
 * says "none": the browser never even starts.
 *
 * These cases use local fake proxies, so they are deterministic and offline.
 */

function fakeProxy(behavior: 'silent-tunnel' | 'black-hole'): Promise<{ port: number; close: () => void }> {
  const server = net.createServer((sock) => {
    sock.on('error', () => { /* client resets are expected */ })
    sock.on('data', () => {
      if (behavior === 'silent-tunnel') {
        sock.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        setTimeout(() => { try { sock.destroy() } catch { /* ignore */ } }, 20)
      }
    })
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port
      resolve({ port, close: () => server.close() })
    })
  })
}

async function withWatchdog<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return await Promise.race([
    p,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error(label + ' did not settle within ' + ms + 'ms')), ms)),
  ])
}

describe('getThroughProxy always settles', () => {
  it('a tunnel that closes without a response settles instead of hanging', async () => {
    const proxy = await fakeProxy('silent-tunnel')
    try {
      const started = Date.now()
      const attempt = await withWatchdog(getThroughProxy('http://127.0.0.1:' + proxy.port, 'https://example.com/', 2000), 8000, 'silent-tunnel')
      expect(Date.now() - started).toBeLessThan(8000)
      expect(attempt.code).toBe(0)
      expect(classifyAttempt(attempt, 2000)).not.toBe('ok')
    } finally {
      proxy.close()
    }
  }, 20000)

  it('a black-hole proxy settles via the hard watchdog', async () => {
    const proxy = await fakeProxy('black-hole')
    try {
      const started = Date.now()
      const attempt = await withWatchdog(getThroughProxy('http://127.0.0.1:' + proxy.port, 'https://example.com/', 800), 8000, 'black-hole')
      const elapsed = Date.now() - started
      expect(elapsed).toBeGreaterThanOrEqual(700)
      expect(elapsed).toBeLessThan(4000)
      expect(attempt.code).toBe(0)
      expect(classifyAttempt(attempt, 800)).toBe('target-timeout')
    } finally {
      proxy.close()
    }
  }, 20000)
})
