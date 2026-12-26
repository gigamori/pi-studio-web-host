import { describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Member } from "pi-studio/src/browser/restricted.ts";
import { registerPlatform } from "pi-studio/src/core/platform.ts";
import { resolvePiStudioRoot } from "./pi-studio-root.ts";
import { WebChat, type MemberHistoryEvent, type WebFaceChannel } from "./web-chat.ts";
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
};

function fakeChannel(): FakeChannel {
  const onMessage: ((text: string) => void)[] = [];
  const ch: FakeChannel = {
    sent: [],
    closed: undefined,
    send: (text) => ch.sent.push(JSON.parse(text)),
    close: (code, reason) => {
      ch.closed = { code, reason };
    },
    onMessage: (l) => {
      onMessage.push(l);
    },
    onClose: () => {},
    deliver: (msg) => onMessage.forEach((l) => l(JSON.stringify(msg))),
  };
  return ch;
}

const settle = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

function kinds(ch: FakeChannel, kind: string): Record<string, unknown>[] {
  return ch.sent.filter((m) => (m as { kind?: string }).kind === kind) as Record<string, unknown>[];
}

function notices(ch: FakeChannel): string[] {
  return kinds(ch, "notice").map((m) => m.text as string);
}

const alice: Member = { user: "alice", workspaces: "*", origin: "https://members.example" };
const bob: Member = { user: "bob", workspaces: "*", origin: "https://members.example" };

interface FakeSession {
  sessionId: string;
  isStreaming: boolean;
  messages: unknown[];
  sessionFile?: string;
  getUserMessagesForForking(): { entryId: string; text: string }[];
}

function historyChat() {
  const admin: string[] = [];
  const events: MemberHistoryEvent[] = [];
  let shared = true;
  const config = new WebConfig({
    packageJsonPath: path.join(root, "package.json"),
    userSettingsPath: undefined,
    cwd: root,
  });
  const webPlatform = createWebPlatform({
    config,
    cwd: root,
    extensionPath: root,
    globalStoragePath: storage,
  });
  registerPlatform(webPlatform);
  const chat = new WebChat({
    extensionPath: root,
    globalStoragePath: storage,
    graceMs: 40,
    browserHost: "restricted",
    adminNotice: (message) => admin.push(message),
    vscodeHistory: {
      dirs: [path.join(storage, "vscode")],
      shared: () => shared,
      snapshotsDir: path.join(storage, "snapshots"),
      forkSnapshotsDir: path.join(storage, "fork-snapshots"),
    },
    memberEvents: (event) => events.push(event),
  });
  webPlatform.bindFaces(chat.faces());
  const sessions = new Map<string, { session: FakeSession }>();
  const registry = (chat as any).sessionTabRegistry;
  vi.spyOn(registry, "sessionRegistry", "get").mockReturnValue(sessions);
  vi.spyOn(registry, "tabs", "get").mockImplementation(() =>
    [...sessions.keys()].map((sessionId) => ({ tabId: `tab-${sessionId}`, sessionId })),
  );
  const closeTab = vi.fn(async (sessionId: string) => {
    sessions.delete(sessionId);
    return { closed: true };
  });
  vi.spyOn(registry, "closeTabAndWait").mockImplementation(closeTab as any);
  (chat as any).servicesConfig = {};
  (chat as any).sharedHost = { sessionsDir: path.join(storage, "sessions") };
  const views: Map<string, { original: string; snapshot: string }> = (chat as any).historyViews;
  const addSession = (sessionId: string, options: Partial<FakeSession> = {}) => {
    sessions.set(sessionId, {
      session: {
        sessionId,
        isStreaming: false,
        messages: [],
        getUserMessagesForForking: () => [
          { entryId: "u1", text: "first" },
          { entryId: "u2", text: "second" },
        ],
        ...options,
      },
    });
  };
  vi.spyOn(chat as any, "memberSessionFor").mockImplementation(async (tabId: unknown) => {
    const sessionId = tabId as string;
    if (!sessions.has(sessionId)) addSession(sessionId);
    return sessionId;
  });
  const attach = async (member: Member, sessionId: string) => {
    const ch = fakeChannel();
    const id = chat.attachFace(ch, sessionId, member);
    await settle();
    ch.deliver({ kind: "write_claim" });
    await settle();
    return { ch, id };
  };
  const view = (sessionId: string) => {
    addSession(sessionId);
    views.set(sessionId, {
      original: `/vscode/${sessionId}.jsonl`,
      snapshot: `/copy/${sessionId}`,
    });
  };
  return {
    chat,
    admin,
    events,
    sessions,
    closeTab,
    views,
    attach,
    view,
    addSession,
    setShared: (value: boolean) => {
      shared = value;
    },
  };
}

function lastLock(ch: FakeChannel): Record<string, unknown> | undefined {
  return kinds(ch, "write_lock").at(-1);
}

describe("Restricted access: a view of the VS Code history", () => {
  it("has no writer: every face is a viewer that cannot retry, and may fork", async () => {
    const f = historyChat();
    f.view("v1");
    const a = await f.attach(alice, "v1");
    a.ch.deliver({ kind: "write_retry" });
    await settle();
    expect(lastLock(a.ch)).toMatchObject({
      role: "viewer",
      canRetry: false,
      canFork: true,
      state: "history",
    });
    expect(lastLock(a.ch)?.writer).toBeUndefined();
    expect(kinds(a.ch, "write_lock").every((m) => m.role === "viewer")).toBe(true);
  });

  it("refuses sending, answering and changing the model", async () => {
    const f = historyChat();
    f.view("v1");
    const a = await f.attach(alice, "v1");
    for (const msg of [
      { kind: "submit", text: "hello" },
      { kind: "apply_model", provider: "p", modelId: "m" },
      { kind: "set_thinking", level: "high" },
      { kind: "ask_user_result", dialogId: "d", result: {} },
      { kind: "confirm_result", confirmId: "c", choice: "ok" },
    ]) {
      a.ch.deliver(msg);
    }
    await settle();
    expect(kinds(a.ch, "write_refused").map((m) => m.what)).toEqual([
      "submit",
      "apply_model",
      "set_thinking",
      "ask_user_result",
      "confirm_result",
    ]);
  });

  it("tells the audit hook when a member starts and ends viewing", async () => {
    const f = historyChat();
    f.view("v1");
    const a = await f.attach(alice, "v1");
    (f.chat as any).moveBrowserSurface(a.id, "s-other");
    expect(f.events.map((e) => [e.kind, e.user, e.sessionId])).toEqual([
      ["history_view_start", "alice", "v1"],
      ["history_view_end", "alice", "v1"],
    ]);
    expect(f.events[0]!.connectionId).toBe(f.events[1]!.connectionId);
  });

  it("ends every view when the settings stop sharing, and tells the administrator when they start", async () => {
    const f = historyChat();
    f.chat.vscodeHistorySharingChanged();
    expect(f.admin.some((m) => m.includes("shareVsCodeHistory"))).toBe(true);
    f.view("v1");
    f.addSession("s-forked");
    const a = await f.attach(alice, "v1");
    const b = await f.attach(bob, "v1");
    const c = await f.attach(bob, "s-forked");
    f.setShared(false);
    f.chat.vscodeHistorySharingChanged();
    await settle();
    for (const ch of [a.ch, b.ch]) {
      expect(ch.closed?.code).toBe(4003);
      expect(notices(ch)).toContain("The VS Code history is no longer shared.");
    }
    expect(c.ch.closed).toBeUndefined();
    expect(f.closeTab).toHaveBeenCalledWith("v1");
    expect(f.sessions.has("s-forked")).toBe(true);
    expect(f.events.filter((e) => e.kind === "history_view_end").map((e) => e.reason)).toEqual([
      "unshared",
      "unshared",
    ]);
  });

  it("lists no VS Code history when it is not shared", async () => {
    const f = historyChat();
    vi.spyOn(f.chat as any, "listHostSessions").mockResolvedValue([]);
    f.setShared(false);
    expect((await f.chat.memberSessionList()).vscode).toBeUndefined();
  });

  it("lets the session registry load only the copies being viewed", () => {
    const f = historyChat();
    f.view("v1");
    expect((f.chat as any).viewOnlySessionFile("/copy/v1")).toBe(true);
    expect((f.chat as any).viewOnlySessionFile("/vscode/v1.jsonl")).toBe(false);
    expect((f.chat as any).viewOnlySessionFile("/copy/v2")).toBe(false);
  });
});

describe("Restricted access: fork", () => {
  it("refuses the writer of a running session", async () => {
    const f = historyChat();
    f.addSession("s1", { isStreaming: true, sessionFile: undefined });
    vi.spyOn(f.chat as any, "isSessionBusy").mockReturnValue(true);
    const a = await f.attach(alice, "s1");
    expect(lastLock(a.ch)?.role).toBe("writer");
    a.ch.deliver({ kind: "fork_from", entryId: "u2" });
    await settle();
    expect(notices(a.ch)).toContain("Cannot fork while streaming is in progress.");
  });

  it("lets a viewer of a running session fork what is saved", async () => {
    const f = historyChat();
    f.addSession("s1", { isStreaming: true, sessionFile: undefined });
    vi.spyOn(f.chat as any, "isSessionBusy").mockReturnValue(true);
    await f.attach(alice, "s1");
    const b = await f.attach(bob, "s1");
    expect(lastLock(b.ch)?.role).toBe("viewer");
    b.ch.deliver({ kind: "fork", latest: true });
    await settle();
    expect(notices(b.ch)).not.toContain("Cannot fork while streaming is in progress.");
    expect(notices(b.ch)).toContain("Cannot fork a session that has no saved message.");
    expect(kinds(b.ch, "write_refused")).toEqual([]);
  });

  it("offers the fork list to the face that asked alone, and takes its answer from a viewer", async () => {
    const f = historyChat();
    f.addSession("s1");
    const a = await f.attach(alice, "s1");
    const b = await f.attach(bob, "s1");
    b.ch.deliver({ kind: "fork" });
    await settle();
    const list = kinds(b.ch, "item_list").at(-1);
    expect(list).toMatchObject({ pickerId: "fork", sessionId: "s1" });
    expect((list!.items as { id: string }[]).map((i) => i.id)).toEqual(["u2", "u1"]);
    expect(kinds(a.ch, "item_list")).toEqual([]);
    const fork = vi.spyOn(f.chat as any, "forkForFace").mockResolvedValue(undefined);
    b.ch.deliver({ kind: "pick_item", pickerId: "fork", itemId: "not-offered" });
    await settle();
    expect(fork).not.toHaveBeenCalled();
    b.ch.deliver({ kind: "fork" });
    await settle();
    b.ch.deliver({ kind: "pick_item", pickerId: "fork", itemId: "u1" });
    await settle();
    expect(fork).toHaveBeenCalledWith(b.id, "u1");
    expect(kinds(b.ch, "write_refused")).toEqual([]);
  });

  it.each(["the input box", "the menu"])(
    "offers the fork list for a typed /fork to the viewer that typed it alone, from %s",
    async (from) => {
      const f = historyChat();
      f.addSession("s1");
      const a = await f.attach(alice, "s1");
      const b = await f.attach(bob, "s1");
      const binding = (f.chat as any).composerBindings.get(b.id) as { revision: number };
      b.ch.deliver(
        from === "the input box"
          ? {
              kind: "composer_dispatch",
              context: {
                requestId: "r1",
                sessionId: "s1",
                bindingRevision: binding.revision,
              },
              action: { kind: "submit", text: "/fork" },
            }
          : { kind: "exec_command", label: "/fork" },
      );
      await settle();
      const list = kinds(b.ch, "item_list").at(-1);
      expect(list).toMatchObject({ pickerId: "fork", sessionId: "s1" });
      expect((list!.items as { id: string }[]).map((i) => i.id)).toEqual(["u2", "u1"]);
      expect(kinds(a.ch, "item_list")).toEqual([]);
      expect(kinds(b.ch, "write_refused")).toEqual([]);
      expect(notices(b.ch).filter((text) => text.includes("/fork"))).toEqual([]);
      expect(kinds(b.ch, "composer_rejected")).toEqual([]);
    },
  );

  it("answers a /resume row by session id, not by file path", () => {
    const f = historyChat();
    const info = { id: "s1", path: "/shared/sessions/x_s1.jsonl" };
    expect((f.chat as any).resumeItemId(info)).toBe("s1");
  });
});
