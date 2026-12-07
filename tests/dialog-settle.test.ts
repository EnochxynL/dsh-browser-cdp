/**
 * Harness-level contract for issue #28 (bcdp dialogs in the triggering call).
 *
 * No real browser: a fake `globalThis.ego` bridge answers the CDP commands the
 * vendored harness sends and injects `Page.javascriptDialogOpening` for the
 * input dispatch that opens a dialog. The dispatch then times out exactly like
 * it does in a real wedged-for-a-moment page, which is the state the fix has to
 * turn into a settled dialog.
 *
 * Revert guard: restoring `dispatchError = error` in click()/press() must make
 * the two dialog cases fail (they would throw the dispatch timeout again).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

type SentCdp = {
  id: number;
  method: string;
  params: Record<string, unknown>;
  sessionId?: string;
};

type FakeOptions = {
  /** Which input dispatch opens the dialog. */
  opensOn?: "mousePressed" | "keyDown";
  /** false = the page never shows a dialog (plain timeout path). */
  dialog?: boolean;
  dialogParams?: Record<string, unknown>;
};

const TABS = [{ targetId: "T1", url: "https://example.test/", title: "t", active: true }];

function installFakeEgo(options: FakeOptions = {}) {
  const opensOn = options.opensOn ?? "mousePressed";
  const withDialog = options.dialog !== false;
  const dialogParams = options.dialogParams ?? {
    type: "confirm",
    message: "确认？",
    defaultPrompt: "",
  };
  const sent: SentCdp[] = [];
  const handled: Record<string, unknown>[] = [];
  const ego: Record<string, unknown> = {};

  const deliver = (payload: unknown) => {
    (ego.onCDPMessage as ((raw: string) => void) | undefined)?.(JSON.stringify(payload));
  };
  const respond = (id: number, result: unknown) => deliver({ id, result });

  ego.listTabs = async () => ({ tabs: TABS });

  ego.sendCDPMessage = (raw: string) => {
    const msg = JSON.parse(raw) as SentCdp;
    sent.push(msg);
    switch (msg.method) {
      case "Target.attachToTarget":
        respond(msg.id, { sessionId: "S1" });
        return;
      case "Page.enable":
      case "Network.enable":
        respond(msg.id, {});
        return;
      case "Page.handleJavaScriptDialog":
        handled.push(msg.params);
        respond(msg.id, {});
        return;
      case "Runtime.evaluate": {
        const expression = String(msg.params.expression ?? "");
        // page.info() reads the DOM; the input probes read their own marker.
        const value = expression.includes("document.documentElement")
          ? JSON.stringify({
              url: "https://example.test/",
              title: "t",
              w: 800,
              h: 600,
              sx: 0,
              sy: 0,
              pw: 800,
              ph: 600,
            })
          : true;
        respond(msg.id, { result: { type: "object", value } });
        return;
      }
      case "Input.dispatchMouseEvent":
      case "Input.dispatchKeyEvent": {
        if (!withDialog) return; // never answer: reproduces the bare timeout
        const opens =
          opensOn === "mousePressed" ? msg.params.type === "mousePressed" : msg.params.type === "keyDown";
        if (!opens) {
          respond(msg.id, {});
          return;
        }
        // The dialog opens inside the dispatch: the command never answers, and
        // the event arrives on the session that enabled Page.
        deliver({
          method: "Page.javascriptDialogOpening",
          sessionId: msg.sessionId ?? "S1",
          params: dialogParams,
        });
        return;
      }
      default:
        respond(msg.id, {});
    }
  };

  (globalThis as { ego?: unknown }).ego = ego;
  return { ego, sent, handled };
}

// The vendored harness replaces `globalThis.fetch` with its own bridge helper as
// a module side effect, so importing it a SECOND time in one process dies on
// `globalThis.fetch?.bind`. Each test re-imports the harness to pin a different
// BCDP_DIALOG_POLICY, so the native fetch is restored before every load.
const nativeFetch = globalThis.fetch;

async function loadHarness() {
  (globalThis as { fetch?: unknown }).fetch = nativeFetch;
  vi.resetModules();
  return (await import("../runtime/ego-browser/dist/out/index.js")) as {
    click: (target: [number, number], options?: Record<string, unknown>) => Promise<void>;
    press: (combo: string) => Promise<void>;
    pageInfo: () => Promise<Record<string, unknown>>;
  };
}

const originalPolicy = process.env.BCDP_DIALOG_POLICY;
const originalText = process.env.BCDP_DIALOG_TEXT;

beforeEach(() => {
  delete process.env.BCDP_DIALOG_POLICY;
  delete process.env.BCDP_DIALOG_TEXT;
});

afterEach(() => {
  if (originalPolicy === undefined) delete process.env.BCDP_DIALOG_POLICY;
  else process.env.BCDP_DIALOG_POLICY = originalPolicy;
  if (originalText === undefined) delete process.env.BCDP_DIALOG_TEXT;
  else process.env.BCDP_DIALOG_TEXT = originalText;
  delete (globalThis as { ego?: unknown }).ego;
});

describe("click() settles the dialog it triggers", () => {
  it("does not throw, dismisses by default, and reports page.lastDialog", async () => {
    const fake = installFakeEgo();
    const harness = await loadHarness();

    await expect(harness.click([10, 10])).resolves.toBeUndefined();

    expect(fake.handled).toHaveLength(1);
    expect(fake.handled[0]).toEqual({ accept: false });

    const info = await harness.pageInfo();
    expect(info.lastDialog).toEqual({
      type: "confirm",
      message: "确认？",
      accept: false,
      handled: true,
    });
    // Reported once: a second page.info() in the same process must not repeat it.
    const again = await harness.pageInfo();
    expect(again.lastDialog).toBe(undefined);
    expect(again.url).toBe("https://example.test/");
  });

  it("accepts instead when BCDP_DIALOG_POLICY=accept (prompt text included)", async () => {
    process.env.BCDP_DIALOG_POLICY = "accept";
    process.env.BCDP_DIALOG_TEXT = "ok";
    const fake = installFakeEgo({
      dialogParams: { type: "prompt", message: "name?", defaultPrompt: "" },
    });
    const harness = await loadHarness();

    await expect(harness.click([10, 10])).resolves.toBeUndefined();

    expect(fake.handled[0]).toEqual({ accept: true, promptText: "ok" });
    const info = await harness.pageInfo();
    expect(info.lastDialog).toEqual({
      type: "prompt",
      message: "name?",
      accept: true,
      handled: true,
      promptText: "ok",
    });
  });

  it("still throws the dispatch timeout when no dialog opened (revert guard)", async () => {
    installFakeEgo({ dialog: false });
    const harness = await loadHarness();

    await expect(harness.click([10, 10])).rejects.toThrow(
      "CDP request timed out: Input.dispatchMouseEvent",
    );
  });
});

describe("press() settles the dialog it triggers", () => {
  it("Enter submitting a page that calls confirm() does not throw", async () => {
    const fake = installFakeEgo({ opensOn: "keyDown" });
    const harness = await loadHarness();

    await expect(harness.press("Enter")).resolves.toBeUndefined();
    expect(fake.handled).toHaveLength(1);
    expect(fake.handled[0]).toEqual({ accept: false });

    const info = await harness.pageInfo();
    expect(info.lastDialog).toMatchObject({ type: "confirm", handled: true, accept: false });
  });
});
