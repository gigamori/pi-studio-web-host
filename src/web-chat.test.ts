import { beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { classifyCommandLabel } from "pi-studio/src/core/command-policy.ts";
import { registerPlatform } from "pi-studio/src/core/platform.ts";
import { createSessionExtUiCache } from "pi-studio/src/ui-routing.ts";
import { resolvePiStudioRoot } from "./pi-studio-root.ts";
import { CLOSE_REPLACED, WebChat, type WebFaceChannel } from "./web-chat.ts";
import { WebConfig } from "./web-config.ts";
import { createWebPlatform } from "./web-platform.ts";

const root = resolvePiStudioRoot(createRequire(import.meta.url).resolve);
const storage = path.join(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  "tmp",
  "never-written",
);

type FakeChannel = WebFaceChannel & {
  sent: unknown[];
  closed: { code: number; reason: string } | undefined;
  deliver(msg: unknown): void;
  drop(): void;
};

function fakeChannel(): FakeChannel {
  let onMessage: (text: string) => void = () => {};
  const onClose: (() => void)[] = [];
  const ch: FakeChannel = {
    sent: [],
    closed: undefined,
    send: (text) => ch.sent.push(JSON.parse(text)),
    close: (code, reason) => {
      ch.closed = { code, reason };
    },
    onMessage: (l) => {
      onMessage = l;
    },
    onClose: (l) => {
      onClose.push(l);
    },
    deliver: (msg) => onMessage(JSON.stringify(msg)),
    drop: () => onClose.forEach((l) => l()),
  };
  return ch;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

function notices(ch: FakeChannel): string[] {
  return ch.sent
    .filter(
      (m): m is { kind: "notice"; text: string } => (m as { kind?: string }).kind === "notice",
    )
    .map((m) => m.text);
}

let chat: WebChat;

beforeAll(() => {
  const config = new WebConfig({
    packageJsonPath: path.join(root, "package.json"),
    userSettingsPath: undefined,
    cwd: root,
  });
  const platform = createWebPlatform({
    config,
    cwd: root,
    extensionPath: root,
    globalStoragePath: storage,
  });
  registerPlatform(platform);
  chat = new WebChat({
    extensionPath: root,
    globalStoragePath: storage,
  });
  platform.bindFaces(chat.faces());
});

describe("WebChat", () => {
  it("stamps every message with the face's own id, whatever origin the page wrote", () => {
    const msg = (chat as any).inboundMessage({ kind: "stats", origin: "someone-else" }, "web-face");
    expect(msg.origin).toBe("web-face");
    expect((chat as any).inboundMessage("not an object", "web-face")).toBeUndefined();
    expect((chat as any).inboundMessage({ kind: 3 }, "web-face")).toBeUndefined();
  });

  it.each([
    "tab_close",
    "tab_switch",
    "settings_open",
    "fork",
    "debug",
    "trust_workspace",
    "import_session",
    "checkpoint_create",
    "tree_open",
  ])("refuses the %s message", async (kind) => {
    const ch = fakeChannel();
    chat.attachFace(ch);
    ch.deliver({ kind, origin: "someone-else" });
    await settle();
    expect(notices(ch)).toContain(`Browser Access では未対応: ${kind}`);
  });

  it.each([
    "/bash ls",
    "/bash! git status",
    "/login anthropic",
    "/export C:/x",
    "/import /path/to/s.jsonl",
    "/hotkeys",
    "/checkpoint",
    "role-pick",
    "/debug",
    "/trust",
    "/fork",
    "/sessions",
    "/auth",
  ])("refuses the command label %j", async (label) => {
    const ch = fakeChannel();
    const id = chat.attachFace(ch);
    await (chat as any).executeCommandByLabel(label, id);
    expect(notices(ch)).toContain(`Browser Access では未対応: ${label}`);
  });

  it.each(["! ls", "!! ls", "/fork"])(
    "refuses the typed line %j and sends the page its state back",
    async (text) => {
      const ch = fakeChannel();
      const id = chat.attachFace(ch);
      const pushState = vi.spyOn(chat as any, "pushState").mockImplementation(() => {});
      await (chat as any).handleSubmit({ kind: "submit", text, origin: id });
      expect(notices(ch).some((n) => n.startsWith("Browser Access では未対応: "))).toBe(true);
      expect(pushState).toHaveBeenCalledWith({ to: "surface", surfaceId: id }, undefined);
      pushState.mockRestore();
    },
  );

  it.each(["/settings", "/tools", "/providers"])(
    "refuses the built-in-only label %j, which reaches the default branch",
    async (label) => {
      const ch = fakeChannel();
      const id = chat.attachFace(ch);
      await (chat as any).executeCommandByLabel(label, id);
      expect(notices(ch)).toContain(`Browser Access では未対応: ${label}`);
    },
  );

  it("refuses the user shell runner itself", async () => {
    const ch = fakeChannel();
    const id = chat.attachFace(ch);
    await (chat as any).runUserBash(id, "echo x", false);
    expect(notices(ch)).toContain("Browser Access では未対応: /bash");
  });

  it("refuses an answer to the tree picker and a resume answer the picker did not offer", async () => {
    const ch = fakeChannel();
    const id = chat.attachFace(ch);
    await (chat as any).handlePickerSelect("tree", "entry-1", id);
    await (chat as any).handlePickerSelect("resume", "C:/any/path.jsonl", id);
    expect(notices(ch)).toEqual(["Browser Access では未対応: tree", "Browser Access では未対応: resume"]);
  });

  it("answers the page's file query with no files", async () => {
    const ch = fakeChannel();
    chat.attachFace(ch);
    ch.deliver({ kind: "file_query", query: "src" });
    await settle();
    expect(ch.sent).toContainEqual({ kind: "file_results", files: [] });
    expect(notices(ch)).toEqual([]);
  });

  it("does not refuse a message it supports", async () => {
    const ch = fakeChannel();
    chat.attachFace(ch);
    ch.deliver({ kind: "surface_focus" });
    await settle();
    expect(notices(ch)).toEqual([]);
  });

  it("closes the previous face when another connection attaches", () => {
    const first = fakeChannel();
    chat.attachFace(first);
    const second = fakeChannel();
    chat.attachFace(second);
    expect(first.closed?.code).toBe(CLOSE_REPLACED);
    expect(second.closed).toBeUndefined();
  });

  it("runs the last-face teardown when the only face goes away", () => {
    const gone = vi.spyOn(chat as any, "onLastSurfaceGone");
    const ch = fakeChannel();
    chat.attachFace(ch);
    ch.drop();
    expect(gone).toHaveBeenCalledTimes(1);
    gone.mockRestore();
  });
});

describe("WebChat one-tab and reconnect policy", () => {
  function newChat(graceMs = 50): WebChat {
    return new WebChat({
      extensionPath: root,
      globalStoragePath: storage,
      graceMs,
    });
  }

  it("settles pending dialogs at once but keeps sessions for the grace period", async () => {
    const c = newChat();
    const drain = vi.spyOn(c as any, "drainPendingDialogs");
    const dispose = vi
      .spyOn((c as any).sessionTabRegistry, "disposeAll")
      .mockResolvedValue(undefined);
    const ch = fakeChannel();
    c.attachFace(ch);
    ch.drop();
    expect(drain).toHaveBeenCalledTimes(1);
    expect(dispose).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 120));
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("keeps sessions when the page comes back within the grace period", async () => {
    const c = newChat();
    const dispose = vi
      .spyOn((c as any).sessionTabRegistry, "disposeAll")
      .mockResolvedValue(undefined);
    const first = fakeChannel();
    c.attachFace(first);
    first.drop();
    c.attachFace(fakeChannel());
    await new Promise((r) => setTimeout(r, 120));
    expect(dispose).not.toHaveBeenCalled();
  });

  it("refuses the user's /new while the session is answering, and lets an extension's through", () => {
    const c = newChat();
    const ch = fakeChannel();
    const id = c.attachFace(ch);
    const busy = { isStreaming: true } as any;
    expect((c as any).newSessionAllowed({ origin: id, followOrigin: true }, busy)).toBe(false);
    expect(notices(ch)).toEqual([
      "Wait for the current response to finish before starting a new session.",
    ]);
    expect((c as any).newSessionAllowed({ from: busy }, busy)).toBe(true);
    expect((c as any).newSessionAllowed({ origin: id }, { isStreaming: false } as any)).toBe(true);
  });

  it("replaces the session in the tab and closes the old one once it is idle", async () => {
    const c = newChat();
    const registry = (c as any).sessionTabRegistry;
    const previous = { sessionId: "old", isStreaming: true } as any;
    const next = { sessionId: "new", sessionFile: "/path/to/new.jsonl" } as any;
    const entries = new Map([["old", { session: previous, uiCache: {} }]]);
    vi.spyOn(registry, "tabs", "get").mockReturnValue([{ sessionId: "old" }]);
    vi.spyOn(registry, "sessionRegistry", "get").mockReturnValue(entries);
    const activate = vi.spyOn(registry, "activateSession").mockImplementation(() => {});
    const replace = vi.spyOn(registry, "replaceTabSession").mockImplementation(() => {});
    const register = vi.spyOn(registry, "registerNewTab").mockImplementation(() => {});
    const retire = vi.spyOn(registry, "retireEntry").mockResolvedValue(undefined);
    vi.spyOn(registry, "pushTabs").mockImplementation(() => {});
    for (const m of [
      "clearExtensionUiState",
      "replayExtensionUiState",
      "pushState",
      "pushMessages",
      "pushSystemPrompt",
    ]) {
      vi.spyOn(c as any, m).mockImplementation(() => {});
    }
    (c as any).placeNewSession(next, previous);
    expect(activate).toHaveBeenCalledWith(next);
    expect(replace).toHaveBeenCalledWith("old");
    expect(register).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 400));
    expect(retire).not.toHaveBeenCalled();
    previous.isStreaming = false;
    await new Promise((r) => setTimeout(r, 400));
    expect(retire).toHaveBeenCalledWith("old", "/path/to/new.jsonl");
  });

  it("closes the replaced session with reason new before withSession, and never retires it", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "web-chat-with-session-"));
    const savedAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = path.join(dir, "agent");
    onTestFinished(() => {
      if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    const c = newChat();
    const registry = (c as any).sessionTabRegistry;
    const order: string[] = [];
    const previous = {
      sessionId: "old",
      sessionFile: "/path/to/old.jsonl",
      sessionManager: { getEntries: () => [] },
    } as any;
    const next = {
      sessionId: "new",
      sessionFile: "/path/to/new.jsonl",
      createReplacedSessionContext: () => ({ marker: "replaced-context" }),
    } as any;
    const entryOf = (session: any, tabId: string) => ({
      sessionId: session.sessionId,
      tabId,
      session,
      uiCache: createSessionExtUiCache(),
      unsubscribe: vi.fn(),
      uiContext: { dispose: vi.fn() },
      pendingToolCallIds: new Set<string>(),
      promptsInFlight: session === previous ? 1 : 0,
    });
    registry.sessionRegistry.set("old", entryOf(previous, "tab-old"));
    registry.openTabs.push({
      tabId: "tab-old",
      sessionId: "old",
      sessionPath: "",
      name: "Session 1",
    });
    registry._activeSessionId = "old";
    vi.spyOn(registry, "saveSettingsToCurrentTab").mockImplementation(() => {});
    vi.spyOn(registry, "activateSession").mockImplementation((session: any) => {
      registry.sessionRegistry.set(session.sessionId, entryOf(session, "tab-old"));
      registry._activeSessionId = session.sessionId;
    });
    vi.spyOn(registry, "replaceTabSession").mockImplementation(() => {
      const tab = registry.openTabs.find((t: any) => t.sessionId === "old");
      tab.sessionId = "new";
      tab.sessionPath = "";
    });
    vi.spyOn(registry, "pushTabs").mockImplementation(() => {});
    vi.spyOn(registry, "saveTabs").mockResolvedValue(undefined);
    const retire = vi.spyOn(registry, "retireEntry");
    const closeTab = vi.spyOn(registry, "closeReplacedTab");
    const closeEntry = vi.spyOn(registry, "closeReplacedEntry");
    for (const m of [
      "clearExtensionUiState",
      "replayExtensionUiState",
      "pushState",
      "pushMessages",
      "pushSystemPrompt",
      "syncSurfaceTitles",
    ]) {
      vi.spyOn(c as any, m).mockImplementation(() => {});
    }
    (c as any).servicesConfig = {};
    (c as any).sessionCwd = dir;
    const create = vi
      .spyOn(c as any, "createMainSessionQueued")
      .mockResolvedValue({ session: next });
    const close = vi.spyOn(c as any, "closeMainSession").mockImplementation(async () => {
      order.push("close started");
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push("close finished");
    });
    let atCallback: Record<string, unknown> = {};
    let received: any;

    const result = await (c as any).newSession({
      from: previous,
      withSession: async (ctx: any) => {
        order.push("withSession");
        received = ctx;
        atCallback = {
          callerInRegistry: registry.sessionRegistry.has("old"),
          tabs: registry.tabs.map((t: any) => t.sessionId),
          activeSessionId: registry.activeSessionId,
        };
      },
    });

    expect(create).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ cancelled: false });
    expect(order).toEqual(["close started", "close finished", "withSession"]);
    expect(close.mock.calls).toEqual([[previous, "new", "/path/to/new.jsonl"]]);
    expect(atCallback).toEqual({
      callerInRegistry: false,
      tabs: ["new"],
      activeSessionId: "new",
    });
    expect(received.marker).toBe("replaced-context");
    expect(closeTab).toHaveBeenCalledTimes(1);
    expect(closeEntry.mock.calls).toEqual([["old", "/path/to/new.jsonl"]]);
    await new Promise((r) => setTimeout(r, 400));
    expect(retire).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("opens the first session in a tab as usual", () => {
    const c = newChat();
    const registry = (c as any).sessionTabRegistry;
    const register = vi.spyOn(registry, "registerNewTab").mockImplementation(() => {});
    (c as any).placeNewSession({ sessionId: "first" }, undefined);
    expect(register).toHaveBeenCalledTimes(1);
  });

  it("refuses an extension's switchSession to another session file", async () => {
    const c = newChat();
    const base = vi.fn(async () => ({ cancelled: false }));
    const notify = vi.spyOn(c as any, "notifyFaces").mockImplementation(() => {});
    const actions = (c as any).commandContextOverrides(
      { session: { sessionFile: path.join(os.tmpdir(), "own.jsonl") } },
      { switchSession: base },
    );
    expect(await actions.switchSession(path.join(os.tmpdir(), "other.jsonl"))).toEqual({
      cancelled: true,
    });
    expect(base).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it("refuses switchSession when the session has no file", async () => {
    const c = newChat();
    const base = vi.fn(async () => ({ cancelled: false }));
    vi.spyOn(c as any, "notifyFaces").mockImplementation(() => {});
    const actions = (c as any).commandContextOverrides({ session: {} }, { switchSession: base });
    expect(await actions.switchSession(path.join(os.tmpdir(), "x.jsonl"))).toEqual({
      cancelled: true,
    });
    expect(await actions.switchSession("")).toEqual({ cancelled: true });
    expect(base).not.toHaveBeenCalled();
  });

  it("allows switchSession to the caller's own session file and passes it on", async () => {
    const c = newChat();
    const own = path.join(os.tmpdir(), "own.jsonl");
    const base = vi.fn(async () => ({ cancelled: false }));
    const notify = vi.spyOn(c as any, "notifyFaces").mockImplementation(() => {});
    const actions = (c as any).commandContextOverrides(
      { session: { sessionFile: own } },
      { switchSession: base },
    );
    const options = { withSession: async () => {} };
    expect(await actions.switchSession(own, options)).toEqual({ cancelled: false });
    expect(base).toHaveBeenCalledWith(own, options);
    expect(notify).not.toHaveBeenCalled();
  });

  it("matches the own file by resolved path", async () => {
    const c = newChat();
    const own = path.join(os.tmpdir(), "sub", "own.jsonl");
    const base = vi.fn(async () => ({ cancelled: false }));
    const actions = (c as any).commandContextOverrides(
      { session: { sessionFile: own } },
      { switchSession: base },
    );
    const dotted = path.join(os.tmpdir(), "sub", "..", "sub", "own.jsonl");
    expect(await actions.switchSession(dotted)).toEqual({ cancelled: false });
    expect(base).toHaveBeenCalledTimes(1);
  });

  it("lists only the built-ins it runs, and every extension, skill and prompt command", () => {
    const c = newChat();
    const entries = [
      { label: "/new", category: "built-in" },
      { label: "/settings", category: "built-in" },
      { label: "/fork", category: "built-in" },
      { label: "/thinking", category: "built-in" },
      { label: "/mcp", category: "built-in", isExtension: true },
      { label: "/skill:wiki-query", category: "skill" },
    ];
    expect((c as any).catalogFilter(entries).map((e: { label: string }) => e.label)).toEqual([
      "/new",
      "/thinking",
      "/mcp",
      "/skill:wiki-query",
    ]);
  });

  it("makes no checkpoints", () => {
    expect((newChat() as any).checkpointManager.isCheckpointEnabled()).toBe(false);
  });
});

describe("WebChat dialog that waits when the connection is replaced", () => {
  function newChat(): WebChat {
    const c = new WebChat({
      extensionPath: root,
      globalStoragePath: storage,
    });
    (c as any).sessionTabRegistry._activeSessionId = "session-A";
    (c as any).sessionTabRegistry.sessionRegistry.set("session-A", {
      sessionId: "session-A",
      uiCache: createSessionExtUiCache(),
    });
    vi.spyOn(c as any, "ensureSession").mockResolvedValue(undefined);
    (c as any).projectSelector.loadProjectIndex = vi.fn().mockResolvedValue(undefined);
    (c as any).projectSelector.restoreProjectFromState = vi.fn();
    for (const m of [
      "pushState",
      "pushMessages",
      "pushSystemPrompt",
      "pushCommandList",
      "pushUiConfig",
    ]) {
      vi.spyOn(c as any, m).mockImplementation(() => {});
    }
    vi.spyOn((c as any).sessionTabRegistry, "pushTabs").mockImplementation(() => {});
    return c;
  }

  const confirmsOf = (ch: FakeChannel) =>
    ch.sent.filter((m) => (m as { kind?: string }).kind === "confirm") as {
      kind: "confirm";
      confirmId: string;
    }[];

  it("is sent to the connection that replaced the one it was shown on, once that sends init", async () => {
    const c = newChat();
    const first = fakeChannel();
    c.attachFace(first);
    const answer = (c as any).confirmViaWebView("Proceed?", ["Yes", "No"]);
    const asked = confirmsOf(first)[0]!;
    const second = fakeChannel();
    c.attachFace(second);
    expect(first.closed?.code).toBe(CLOSE_REPLACED);
    expect(confirmsOf(second)).toEqual([]);

    second.deliver({ kind: "init" });
    await settle();

    expect(confirmsOf(second)).toEqual([asked]);
    second.deliver({ kind: "confirm_result", confirmId: asked.confirmId, choice: "Yes" });
    await expect(answer).resolves.toBe("Yes");
  });

  it("is settled as cancelled when the connection that replaced the first sends init a second time", async () => {
    const c = newChat();
    const first = fakeChannel();
    c.attachFace(first);
    const answer = (c as any).confirmViaWebView("Proceed?", ["Yes", "No"]);
    const second = fakeChannel();
    c.attachFace(second);
    second.deliver({ kind: "init" });
    await settle();
    expect(confirmsOf(second)).toHaveLength(1);

    second.deliver({ kind: "init" });
    await settle();

    await expect(answer).resolves.toBeNull();
    expect(confirmsOf(second)).toHaveLength(1);
  });

  it("is answered by the connection that replaced the first, and not by the first", async () => {
    const c = newChat();
    const first = fakeChannel();
    c.attachFace(first);
    const answer = (c as any).confirmViaWebView("Proceed?", ["Yes", "No"]);
    const asked = confirmsOf(first)[0]!;
    const second = fakeChannel();
    c.attachFace(second);
    first.deliver({ kind: "confirm_result", confirmId: asked.confirmId, choice: "Yes" });
    await settle();
    let settled = false;
    void answer.then(() => {
      settled = true;
    });
    await settle();
    expect(settled).toBe(false);

    second.deliver({ kind: "init" });
    await settle();
    second.deliver({ kind: "confirm_result", confirmId: asked.confirmId, choice: "No" });
    await settle();

    await expect(answer).resolves.toBe("No");
  });
});

describe("WebChat paths that must stay open", () => {
  function newChat(): WebChat {
    return new WebChat({
      extensionPath: root,
      globalStoragePath: storage,
    });
  }

  it("lets a resume answer through when it is a row the picker offered to that face's owner", () => {
    const c = newChat();
    const id = c.attachFace(fakeChannel());
    const owner = (c as any).originEntry(id)?.sessionId ?? "";
    (c as any)
      .ownerDialogState(owner)
      .pickerData.set("resume", new Map([["/path/to/a.jsonl", "/path/to/a.jsonl"]]));
    expect((c as any).pickerAllowed("resume", "/path/to/a.jsonl", id)).toBe(true);
    expect((c as any).pickerAllowed("resume", "/path/to/b.jsonl", id)).toBe(false);
    expect((c as any).pickerAllowed("thinking", "high", id)).toBe(true);
  });

  it("answers a modal ask with the chosen item, and anything else as refused", async () => {
    const c = newChat();
    const confirm = vi.spyOn(c as any, "confirmViaWebView");
    confirm.mockResolvedValueOnce("Allow");
    expect(await c.faces().ask("Dangerous command", ["Allow"])).toBe("Allow");
    expect(confirm).toHaveBeenLastCalledWith("Dangerous command", ["Allow", "Cancel"]);
    confirm.mockResolvedValueOnce("Cancel");
    expect(await c.faces().ask("Dangerous command", ["Allow"])).toBeUndefined();
    confirm.mockResolvedValueOnce(null);
    expect(await c.faces().ask("Dangerous command", ["Allow"])).toBeUndefined();
  });

  it("refuses a modal ask at once when no face is attached", async () => {
    expect(await newChat().faces().ask("Dangerous command", ["Allow"])).toBeUndefined();
  });
});

describe("WebChat serves what only the web host does", () => {
  function newChat(): WebChat {
    return new WebChat({
      extensionPath: root,
      globalStoragePath: storage,
    });
  }

  it.each(["reload", "open_external", "compose_draft"])("lets a page send %s", (kind) => {
    expect((newChat() as any).routeAllowed(kind)).toBe(true);
  });

  it("runs /reload by its label and as a typed line", () => {
    const c = newChat();
    const id = c.attachFace(fakeChannel());
    expect((c as any).execCommandAllowed(classifyCommandLabel("/reload"), id)).toBe(true);
    expect((c as any).submitAllowed("/reload", id)).toBe(true);
  });

  it("lists /reload in the menu among the built-ins it runs", () => {
    const entries = [
      { label: "/reload", category: "built-in" },
      { label: "/export", category: "built-in" },
    ];
    expect(
      (newChat() as any).catalogFilter(entries).map((e: { label: string }) => e.label),
    ).toEqual(["/reload"]);
  });

  it("takes the cancel of the resume picker without telling the page it is refused", async () => {
    const c = newChat();
    const ch = fakeChannel();
    const id = c.attachFace(ch);
    await (c as any).handlePickerSelect("resume", "__cancel__", id);
    expect(notices(ch)).toEqual([]);
  });
});
