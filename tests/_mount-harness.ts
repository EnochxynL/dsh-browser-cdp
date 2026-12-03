/** 最小宿主替身：现代宿主形态（有 tools.resolve + register(def,opts)）。 */
export const makeHarness = () => {
  const registered: string[] = [];
  const handles = new Map<string, any>();
  const whens = new Map<string, (c: any) => boolean>();
  const teardown: Array<() => void> = [];
  const warns: string[] = [];
  let registerCalls = 0;
  const ctx: any = {
    tools: {
      // step 时激活解析器存在 → hostSupportsWhen 判真（when 可用）。
      resolve: () => ({ dispose() {}, view: () => new Map() }),
      register: (tool: any, opts?: { when?: (c: any) => boolean }) => {
        registerCalls += 1;
        registered.push(tool.name);
        handles.set(tool.name, tool);
        if (typeof opts?.when === "function") whens.set(tool.name, opts.when);
        return () => {
          const i = registered.indexOf(tool.name);
          if (i >= 0) registered.splice(i, 1);
        };
      },
    },
    subprocess: {
      // 立即失败的 spawn：不起真进程、及时释放 withEgoLock（不写会让 execute 互相排队等死）。
      spawn: () => ({
        done: Promise.resolve({ exitCode: 1, signal: null }),
        collected: {
          stdout: { readFrom: () => ({ text: "", nextOffset: 0, lossy: false }) },
          stderr: { readFrom: () => ({ text: "", nextOffset: 0, lossy: false }) },
        },
      }),
    },
    on: () => () => {},
    effect: (fn: () => unknown) => {
      try {
        const d = fn();
        // cordis 语义：立刻执行 fn，disposer 留到卸载——不能当场调用。
        if (typeof d === "function") teardown.push(d as () => void);
      } catch {
        /* 替身不为难子模块的挂载失败 */
      }
    },
    logger: {
      info() {},
      warn: (m: string) => { warns.push(String(m)); },
      error() {},
    },
  };
  return {
    ctx,
    registered,
    handles,
    whens,
    warns,
    teardown,
    registerCalls: () => registerCalls,
    unmount: () => { for (const d of teardown.splice(0)) d(); },
  };
};

/** 一个 agent（depth=0 = 根会话；>0 = 子代理）。 */
export const agentOf = (sessionId: string, depth = 0) => ({
  id: `agent-${sessionId}`,
  session: { id: sessionId, header: { delegationDepth: depth } },
});

/** 按宿主的调用形态求值可见性：没有 when 的工具恒可见。 */
export const sees = (
  m: { registered: string[]; whens: Map<string, (c: any) => boolean> },
  agent: unknown,
): string[] => {
  const out: string[] = [];
  for (const name of m.registered) {
    const when = m.whens.get(name);
    if (!when) {
      out.push(name);
      continue;
    }
    if (when({ agent, modelSelection: { provider: "x", model: "y" }, signal: new AbortController().signal })) out.push(name);
  }
  return out;
};

export const sorted = (names: readonly string[]) => [...names].sort();
