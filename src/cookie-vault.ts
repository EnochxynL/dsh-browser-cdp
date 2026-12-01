/**
 * Cookie vault — the plugin's own on-disk cookie library (plan:
 * browser-cookie-proxy, F3). This module is the persistence layer the cookie
 * bridge (F1) writes into and reads from.
 *
 * Two rules govern every export here and are enforced by tests:
 *   1. a cookie *value* never leaves this module through a log, an error or a
 *      returned summary — only counts, domains and timestamps do;
 *   2. a missing, empty or corrupt vault reads back as an empty vault, never a
 *      throw: a broken file must not brick the host.
 */

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { cookieMatchesDomains, resolveEgoStateDir } from './login-import.ts'

/** One captured cookie. Field names follow CDP `Network.Cookie` (findings §1.2). */
export interface VaultCookie {
  name: string
  /** Never logged, never echoed, never summarised. */
  value: string
  domain: string
  path: string
  /** epoch seconds; absent = session cookie */
  expires?: number
  httpOnly?: boolean
  secure?: boolean
  sameSite?: 'Strict' | 'Lax' | 'None'
  /** Where the snapshot came from, for diagnosis: 'ego-lite' | 'obscura' | 'imported'. */
  source?: string
  /** epoch seconds of the capture — drives the "snapshot age" column in the panel. */
  capturedAt: number
}

/** One domain bucket: the cookies stored for it and when the bucket last changed. */
export interface VaultDomain {
  domain: string
  cookies: VaultCookie[]
  updatedAt: number
}

/** The whole file. `version` is the schema version, not the plugin version. */
export interface CookieVault {
  version: 1
  domains: Record<string, VaultDomain>
}

/** The only schema version this build understands. */
export const VAULT_VERSION = 1 as const

/** Where the vault lives, plus the two scratch names an atomic write needs. */
export function vaultPaths(stateDir?: string): { file: string; tmp: string; bak: string } {
  const dir = stateDir && stateDir !== '' ? stateDir : resolveEgoStateDir()
  const file = join(dir, 'cookie-vault.json')
  return { file, tmp: `${file}.tmp`, bak: `${file}.bak` }
}

export function emptyVault(): CookieVault {
  return { version: VAULT_VERSION, domains: {} }
}

/**
 * Read the vault. Never throws: a missing, empty or corrupt main file falls back
 * to the `.bak` snapshot of the previous write, and only then to an empty vault.
 */
export async function readVault(stateDir?: string): Promise<CookieVault> {
  const { file, bak } = vaultPaths(stateDir)
  return parseVaultFile(file) ?? parseVaultFile(bak) ?? emptyVault()
}

/**
 * Replace the vault atomically: write `.tmp`, keep the previous file as `.bak`,
 * then rename — a crash mid-write leaves either the old file or the old backup,
 * never a half-written JSON.
 */
export async function writeVault(vault: CookieVault, stateDir?: string): Promise<void> {
  const { file, tmp, bak } = vaultPaths(stateDir)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(tmp, JSON.stringify({ version: VAULT_VERSION, domains: vault?.domains ?? {} }, null, 2), 'utf8')
  if (existsSync(file)) {
    try {
      copyFileSync(file, bak)
    } catch {
      // A stale backup beats losing the previous snapshot, but neither is worth
      // failing the write: the new file is about to replace it anyway.
    }
  }
  renameSync(tmp, file)
  applyFileMode(file)
}

/**
 * Merge cookies into the vault. Same `name + domain + path` replaces in place,
 * everything else appends; a cookie that fails validation is counted, not thrown.
 */
export async function upsertCookies(
  cookies: readonly VaultCookie[],
  stateDir?: string,
): Promise<{ added: number; replaced: number; skipped: number }> {
  const vault = await readVault(stateDir)
  const now = Math.floor(Date.now() / 1000)
  let added = 0
  let replaced = 0
  let skipped = 0

  for (const raw of cookies) {
    const cookie = normalizeCookie(raw)
    if (!cookie) {
      skipped += 1
      continue
    }
    const key = domainKey(cookie.domain)
    const bucket: VaultDomain = vault.domains[key] ?? { domain: cookie.domain, cookies: [], updatedAt: now }
    const at = bucket.cookies.findIndex(
      (held) => held.name === cookie.name && held.domain === cookie.domain && held.path === cookie.path,
    )
    if (at >= 0) {
      bucket.cookies[at] = cookie
      replaced += 1
    } else {
      bucket.cookies.push(cookie)
      added += 1
    }
    bucket.updatedAt = now
    vault.domains[key] = bucket
  }

  if (added + replaced > 0) await writeVault(vault, stateDir)
  return { added, replaced, skipped }
}

/** A session cookie (`expires` absent or 0) never expires; only a positive past epoch does. */
export function isExpired(cookie: VaultCookie, now: number = Math.floor(Date.now() / 1000)): boolean {
  return typeof cookie.expires === 'number' && cookie.expires > 0 && cookie.expires <= now
}

/**
 * Cookies stored for `domain`, expired ones filtered out. Domain matching is the
 * login-import rule: asking for `bilibili.com` also answers for `.bilibili.com`
 * and `www.bilibili.com` — and for nothing else.
 */
export async function getCookiesForDomain(
  domain: string,
  stateDir?: string,
  now: number = Math.floor(Date.now() / 1000),
): Promise<VaultCookie[]> {
  const wanted = String(domain || '').trim()
  if (wanted === '') return []
  const vault = await readVault(stateDir)
  const out: VaultCookie[] = []
  for (const bucket of Object.values(vault.domains)) {
    for (const cookie of bucket.cookies) {
      if (!cookieMatchesDomains(cookie.domain, [wanted])) continue
      if (isExpired(cookie, now)) continue
      out.push(cookie)
    }
  }
  return out
}

/** Drop every expired cookie; a bucket that empties disappears with them. */
export async function purgeExpired(
  stateDir?: string,
  now: number = Math.floor(Date.now() / 1000),
): Promise<{ removed: number }> {
  const vault = await readVault(stateDir)
  let removed = 0
  for (const [key, bucket] of Object.entries(vault.domains)) {
    const kept = bucket.cookies.filter((cookie) => !isExpired(cookie, now))
    removed += bucket.cookies.length - kept.length
    if (kept.length === 0) {
      delete vault.domains[key]
    } else if (kept.length !== bucket.cookies.length) {
      bucket.cookies = kept
      bucket.updatedAt = now
    }
  }
  if (removed > 0) await writeVault(vault, stateDir)
  return { removed }
}

/** Forget one domain bucket. Returns whether anything was there. */
export async function removeDomain(domain: string, stateDir?: string): Promise<boolean> {
  const vault = await readVault(stateDir)
  const key = domainKey(domain)
  if (!vault.domains[key]) return false
  delete vault.domains[key]
  await writeVault(vault, stateDir)
  return true
}

/**
 * One row per domain — counts and timestamps only, **never a value**: this is
 * what the panel and the tools render.
 */
export async function listDomains(stateDir?: string): Promise<Array<{
  domain: string
  count: number
  oldest: number
  newest: number
}>> {
  const vault = await readVault(stateDir)
  return Object.values(vault.domains)
    .map((bucket) => {
      const stamps = bucket.cookies.map((cookie) => cookie.capturedAt).filter((n) => Number.isFinite(n) && n > 0)
      return {
        domain: bucket.domain,
        count: bucket.cookies.length,
        oldest: stamps.length > 0 ? Math.min(...stamps) : 0,
        newest: stamps.length > 0 ? Math.max(...stamps) : 0,
      }
    })
    .sort((a, b) => a.domain.localeCompare(b.domain))
}

/**
 * Restrict the vault to its owner (0600). Windows has no chmod — there the file
 * inherits the profile directory's ACL and the panel says "stored in clear text"
 * instead of promising a mode (rc.21).
 */
export function applyFileMode(file: string, platform: NodeJS.Platform = process.platform): void {
  if (platform === 'win32') return
  try {
    chmodSync(file, 0o600)
  } catch {
    // Best effort: a read-only mount or a filesystem without POSIX modes must not
    // fail the write that just succeeded.
  }
}

// ── parsing / normalising (private) ─────────────────────────────────────────

/** Domain bucket key: no leading dot, lower case — `.A.com` and `a.com` share one bucket. */
function domainKey(domain: string): string {
  return String(domain || '').replace(/^\./, '').trim().toLowerCase()
}

function parseVaultFile(file: string): CookieVault | null {
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch {
    return null
  }
  if (text.trim() === '') return null
  try {
    return normalizeVault(JSON.parse(text))
  } catch {
    return null
  }
}

function normalizeVault(raw: unknown): CookieVault | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const box = raw as { domains?: unknown }
  const src = box.domains && typeof box.domains === 'object' && !Array.isArray(box.domains)
    ? box.domains as Record<string, unknown>
    : {}
  const domains: Record<string, VaultDomain> = {}
  for (const [key, value] of Object.entries(src)) {
    if (!value || typeof value !== 'object') continue
    const bucket = value as { domain?: unknown; cookies?: unknown; updatedAt?: unknown }
    const cookies: VaultCookie[] = []
    for (const entry of Array.isArray(bucket.cookies) ? bucket.cookies : []) {
      const cookie = normalizeCookie(entry)
      if (cookie) cookies.push(cookie)
    }
    if (cookies.length === 0) continue
    domains[key] = {
      domain: typeof bucket.domain === 'string' && bucket.domain !== '' ? bucket.domain : key,
      cookies,
      updatedAt: typeof bucket.updatedAt === 'number' ? bucket.updatedAt : 0,
    }
  }
  return { version: VAULT_VERSION, domains }
}

/** Validate one stored cookie. A cookie without name / domain / value is dropped, not repaired. */
function normalizeCookie(raw: unknown): VaultCookie | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const c = raw as Record<string, unknown>
  if (typeof c.name !== 'string' || c.name === '') return null
  if (typeof c.domain !== 'string' || c.domain === '') return null
  if (typeof c.value !== 'string') return null
  const out: VaultCookie = {
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: typeof c.path === 'string' && c.path !== '' ? c.path : '/',
    capturedAt: typeof c.capturedAt === 'number' ? c.capturedAt : 0,
  }
  if (typeof c.expires === 'number' && c.expires > 0) out.expires = c.expires
  if (c.httpOnly === true) out.httpOnly = true
  if (c.secure === true) out.secure = true
  if (c.sameSite === 'Strict' || c.sameSite === 'Lax' || c.sameSite === 'None') out.sameSite = c.sameSite
  if (typeof c.source === 'string' && c.source !== '') out.source = c.source
  return out
}
