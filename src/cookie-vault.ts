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
