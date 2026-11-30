import { describe, expect, it } from 'vitest'
import type { CdpClient } from '../src/worker/cdp-client.ts'
import { ObscuraSession, isStaleTargetError, type ObscuraConnection } from '../src/obscura/session.ts'

/**
 * The session's whole reason to exist is the RECONNECT RULE: obscura scopes
 * browser state per websocket, so a dropped socket invalidates every target id
 * it ever handed out (findings §2.1: `Target not found`, `targetInfos: []`, page
 * numbering restarting at page-1). Keeping a stale handle in the map would turn
 * that into a confusing tool error much later, in a different call.
 */
interface FakeSocket {
  listeners: Map<string, Array<() => void>>
  addEventListener(type: string, fn: () => void): void
  close(): void
  fire(type: string): void
}

function fakeSocket(): FakeSocket {
  const listeners = new Map<string, Array<() => void>>()
  return {
    listeners,
    addEventListener(type, fn) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
    },
    close() { this.fire('close') },
    fire(type) {
      for (const fn of listeners.get(type) ?? []) fn()
      listeners.set(type, [])
    },
  }
}

interface Script {
  calls: Array<{ method: string; params: Record<string, unknown>; sessionId?: string }>
  createCount: number
  failAttachOnce?: boolean
}

function fakeClient(script: Script): CdpClient {
  const client = {
    ws: { close() { /* noop */ } },
    call: async (method: string, params: Record<string, unknown> = {}, sessionId?: string) => {
      script.calls.push({ method, params, sessionId })
      if (method === 'Target.createTarget') {
        script.createCount += 1
        return { targetId: `page-${script.createCount}` }
      }
      if (method === 'Target.attachToTarget') {
        if (script.failAttachOnce === true) { script.failAttachOnce = false; throw new Error('Target not found') }
        return { sessionId: `sess-${String(params.targetId)}` }
      }
      if (method === 'Target.getTargets') {
        return { targetInfos: [{ targetId: 'page-1', url: 'about:blank', title: '', type: 'page' }, { targetId: 'other', url: '', title: '', type: 'service_worker' }] }
      }
      if (method === 'Browser.getVersion') return { product: 'Chrome/145.0.0.0', userAgent: 'ua' }
      return {}
    },
  }
  return client as unknown as CdpClient
}

function makeSession(options: { delaySlept?: number[] } = {}) {
  const script: Script = { calls: [], createCount: 0 }
  const sockets: FakeSocket[] = []
  const slept: number[] = options.delaySlept ?? []
  const dial = async (): Promise<ObscuraConnection> => {
    const socket = fakeSocket()
    sockets.push(socket)
    return { client: fakeClient(script), socket }
  }
  const session = new ObscuraSession({
    endpoint: 'http://127.0.0.1:9335',
    wsUrl: 'ws://127.0.0.1:9335/devtools/browser',
    dial,
    reconnectDelayMs: 2000,
    now: () => 0,
    sleep: async (ms) => { slept.push(ms) },
  })
  return { session, script, sockets, slept }
}

describe('ObscuraSession', () => {
  it('creates a page with about:blank and enables the three domains once', async () => {
    const { session, script } = makeSession()
    const first = await session.ensureTarget()
    expect(first).toEqual({ targetId: 'page-1', sessionId: 'sess-page-1' })
    expect(script.calls.find((c) => c.method === 'Target.createTarget')?.params).toEqual({ url: 'about:blank' })
    for (const method of ['Page.enable', 'Runtime.enable', 'DOM.enable']) {
      expect(script.calls.some((c) => c.method === method && c.sessionId === 'sess-page-1')).toBe(true)
    }
    // Second call reuses the page: no second createTarget, no second dial.
    await session.ensureTarget()
    expect(script.createCount).toBe(1)
  })

  it('keeps ONE socket across calls (a new ws would be a new browser)', async () => {
    const { session, sockets } = makeSession()
    await session.ensure()
    await session.ensure()
    await session.ensureTarget()
    await session.listTargets()
    expect(sockets).toHaveLength(1)
  })

  it('clears every target handle when the socket drops, and re-dials only after the delay', async () => {
    const { session, sockets, slept } = makeSession()
    const target = await session.ensureTarget()
    expect(session.targets.size).toBe(1)
    sockets[0]!.fire('close')
    // The map is empty immediately: those ids can never attach again.
    expect(session.targets.size).toBe(0)
    expect(session.current).toBeNull()
    expect(session.connected).toBe(false)
    expect(slept).toEqual([])
    // Re-dial on demand, and pay the reconnect delay first.
    const client = await session.ensure()
    expect(typeof client.call).toBe('function')
    expect(slept).toEqual([2000])
    expect(sockets).toHaveLength(2)
    // A fresh page after the drop gets a NEW id (the old one is a ghost).
    const next = await session.ensureTarget()
    expect(next.targetId).not.toBe(target.targetId)
  })

  it('drops a stale target handle on `Target not found` and reports it as stale', async () => {
    const { session, script } = makeSession()
    await session.ensure()
    script.failAttachOnce = true
    await expect(session.use('page-9')).rejects.toThrow(/Target not found/)
    expect(session.targets.has('page-9')).toBe(false)
    expect(isStaleTargetError(new Error('Target not found'))).toBe(true)
    expect(isStaleTargetError(new Error('CDP timed out'))).toBe(false)
  })

  it('lists only page targets and closes the socket on dispose', async () => {
    const { session, sockets } = makeSession()
    const targets = await session.listTargets()
    expect(targets).toHaveLength(1)
    expect(targets[0]).toMatchObject({ targetId: 'page-1', url: 'about:blank' })
    await session.dispose()
    expect(session.connected).toBe(false)
    expect(session.targets.size).toBe(0)
    // A disposed session must never silently re-dial: it belongs to a mount
    // that is gone, and a fresh connection there would be a leak.
    await expect(session.ensure()).rejects.toThrow(/disposed/)
  })
})
