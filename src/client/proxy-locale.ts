/**
 * src/client/proxy-copy.ts — 「Cookie 与代理」区块的词条（zh/en 双份）。
 *
 * 为什么单独一个文件：本仓的 locale 守卫（`tests/locale-guard.test.ts`）对
 * 客户端源码做硬编码中文棘轮，index.ts 里每一条中文字面量都计进基线。文件名含
 * `copy` 即被守卫视为译文所在处，因此词条放这里既不抬高基线，也不丢词条。
 *
 * 这里同时放两个纯函数：代理组的「逗号串 ↔ 数组」转换。面板写的是整组数组
 * （`scope.set('proxyGroup', string[])`），而输入框只有字符串，转换必须只有一处，
 * 否则「用户填的」和「存进去的」会各自进化。
 */

export const PROXY_COPY: { zh: Record<string, string>; en: Record<string, string> } = {
  zh: {
    groupTitle: 'Cookie 与代理',
    groupHint: '库在本机明文存放；代理组按用途选出口，选不到会显式降级。',
    plaintext: '⚠ Cookie 库为明文文件（POSIX 下 0600），只存本机、不进日志与工具输出。',
    modeLabel: '代理模式',
    modeAuto: 'auto（能选就选，选不到降级直连并警告）',
    modeProxy: 'proxy（必须有可用代理，否则失败）',
    modeDirect: 'direct（永不挂代理）',
    groupLabel: '代理组（逗号分隔，按顺序探测）',
    groupHintInput: '例：127.0.0.1:30987, http://127.0.0.1:7890 —— 只支持 HTTP CONNECT，写 https:// 会明确报错。',
    timeoutLabel: '探测超时（毫秒）',
    probeHint: '想看每个候选的出海/回国实测矩阵，调 bcdp_proxy op=probe（op=status 只读缓存、不联网）。',
    vaultHint: '库里的域与条数：bcdp_vault op=list；抓取/注入：op=capture / op=inject / op=bridge。',
  },
  en: {
    groupTitle: 'Cookies & proxy',
    groupHint: 'The vault is stored in clear text on this machine; the proxy group picks an egress per purpose and degrades explicitly when nothing works.',
    plaintext: '⚠ The cookie vault is a plain-text file (0600 on POSIX), local only — never logged, never returned by a tool.',
    modeLabel: 'Proxy mode',
    modeAuto: 'auto (use one when it works, else degrade to direct with a warning)',
    modeProxy: 'proxy (a working proxy is mandatory, otherwise fail)',
    modeDirect: 'direct (never use a proxy)',
    groupLabel: 'Proxy group (comma separated, probed in order)',
    groupHintInput: 'e.g. 127.0.0.1:30987, http://127.0.0.1:7890 — HTTP CONNECT only; an https:// prefix is an explicit error.',
    timeoutLabel: 'Probe timeout (ms)',
    probeHint: 'For the per-candidate overseas/domestic matrix call bcdp_proxy op=probe (op=status only reads the cache, no network).',
    vaultHint: 'Domains and counts: bcdp_vault op=list; capture/inject: op=capture / op=inject / op=bridge.',
  },
}

/** `['a','b']` → `'a, b'` — the exact text the input box shows. */
export function proxyGroupToText(group: readonly unknown[] | undefined): string {
  if (!Array.isArray(group)) return ''
  return group.map((item) => String(item ?? '').trim()).filter((item) => item !== '').join(', ')
}

/**
 * `'a, b ,, c'` → `['a','b','c']`.
 *
 * Validation is deliberately *not* here: `parseProxy` owns the "is this a usable
 * proxy" question, and duplicating it in the panel would let the two disagree.
 */
export function proxyGroupFromText(text: unknown): string[] {
  if (typeof text !== 'string') return []
  return text.split(',').map((item) => item.trim()).filter((item) => item !== '')
}
/**
 * Pick the dictionary for a locale.
 *
 * Deliberately lives HERE and not in index.ts: the locale guard counts inline
 * `zh ? … : …` pairs in the client entry as A-pair debt, while a `*copy` file is
 * treated as a translation site. One helper keeps the caller free of the pair.
 */
export function proxyDict(locale: string | undefined): Record<string, string> {
  return locale === 'zh' ? PROXY_COPY.zh : PROXY_COPY.en
}
