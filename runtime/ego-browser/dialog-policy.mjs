/**
 * JS dialog policy for the browser harness — pure, side-effect free.
 *
 * WHY this file exists: a `Page.javascriptDialogOpening` event is only
 * delivered to the CDP session that enabled the Page domain BEFORE the dialog
 * opened. Every bcdp_* tool call is its own process, so a dialog left unhandled
 * both fails the call that triggered it and wedges the tab for every later call
 * (the renderer's JS stays paused, so even `Page.enable` from a fresh session
 * times out). The harness therefore settles the dialog INSIDE the triggering
 * call; this module owns the decision so it can be unit-tested without a
 * browser.
 *
 * Imported by `dist/out/index.js` through a relative path (same precedent as
 * screenshot-clip.mjs) and by `tests/dialog-policy.test.ts`. No imports, no
 * I/O, no globals: the harness bundle must stay able to import it from
 * "ego://services/node/resources/index.js".
 */

/** Accepted policy tokens. Anything else normalises to `dismiss`. */
export const DIALOG_POLICIES = Object.freeze(['accept', 'dismiss', 'ignore']);

/**
 * Normalise the raw policy handed to the harness (`BCDP_DIALOG_POLICY`).
 * Unknown/absent values are `dismiss`: an unhandled dialog is a wedged tab,
 * so "no decision" must never mean "leave it open".
 *
 * @param {unknown} raw
 * @returns {'accept' | 'dismiss' | 'ignore'}
 */
export function normalizePolicy(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return DIALOG_POLICIES.includes(value) ? value : 'dismiss';
}

/**
 * Turn a policy + prompt text + the opening dialog into `Page.handleJavaScriptDialog`
 * params.
 *
 * - `accept`: OK/confirm. `promptText` is passed only for a prompt dialog (and
 *   only when the caller supplied text) — CDP ignores it elsewhere.
 * - `dismiss`: Cancel/close. `promptText` is always undefined.
 * - `ignore`: never reported as accepted; callers must not handle it at all.
 *
 * @param {{ policy?: unknown, text?: unknown, dialog?: { type?: string } | null }} [input]
 * @returns {{ accept: boolean, promptText: string | undefined }}
 */
export function decideDialogAction(input = {}) {
  const policy = normalizePolicy(input.policy);
  const accept = policy === 'accept';
  const text = typeof input.text === 'string' ? input.text : '';
  const dialogType = input.dialog && typeof input.dialog === 'object' ? input.dialog.type : undefined;
  const isPrompt = dialogType === undefined || dialogType === 'prompt';
  const promptText = accept && isPrompt && text !== '' ? text : undefined;
  return { accept, promptText };
}

/**
 * Shape one dialog record for the tool result. `null` when no dialog was
 * observed, so callers can omit the field entirely instead of reporting an
 * empty object as if a dialog had been handled.
 *
 * @param {{ type?: unknown, message?: unknown } | null | undefined} dialog
 * @param {{ accept?: boolean, promptText?: string }} | null | undefined decision
 * @param {{ handled?: boolean }} [options]
 * @returns {{ type: string, message: string, accept: boolean, handled: boolean, promptText?: string } | null}
 */
export function shapeDialogResult(dialog, decision, options = {}) {
  if (!dialog || typeof dialog !== 'object') return null;
  const out = {
    type: typeof dialog.type === 'string' && dialog.type !== '' ? dialog.type : 'unknown',
    message: typeof dialog.message === 'string' ? dialog.message : '',
    accept: decision?.accept === true,
    handled: options.handled !== false,
  };
  if (decision?.promptText !== undefined) out.promptText = String(decision.promptText);
  return out;
}
