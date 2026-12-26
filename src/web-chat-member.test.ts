import { describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Member } from "pi-studio/src/browser/restricted.ts";
import {
  currentOrigin,
  runWithOrigin,
  type OriginContext,
} from "pi-studio/src/core/origin-context.ts";
import { platform, registerPlatform } from "pi-studio/src/core/platform.ts";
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
  const onMessage: ((text: string) => void)[] = [];
  const onClose: (() => void)[] = [];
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
    onClose: (l) => {
      onClose.push(l);
    },
    deliver: (msg) => onMessage.forEach((l) => l(JSON.stringify(msg))),
    drop: () => onClose.forEach((l) => l()),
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

interface Fixture {
  chat: WebChat;
  admin: string[];
  sessions: Map<string, { session: { sessionId: string; isStreaming: boolean; messages: [] } }>;
  closeTab: ReturnType<typeof vi.fn>;
  attach(member: Member, sessionId: string): Promise<{ ch: FakeChannel; id: string }>;
}

function memberChat(graceMs = 40): Fixture {
  const admin: string[] = [];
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
    graceMs,
    browserHost: "restricted",
    adminNotice: (message) => admin.push(message),
  });
  webPlatform.bindFaces(chat.faces());
  const sessions: Fixture["sessions"] = new Map();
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
  vi.spyOn(chat as any, "memberSessionFor").mockImplementation(async (tabId: unknown) => {
    const sessionId = tabId as string;
    if (!sessions.has(sessionId)) {
      sessions.set(sessionId, { session: { sessionId, isStreaming: false, messages: [] } });
    }
    return sessionId;
  });
  return {
    chat,
    admin,
    sessions,
    closeTab,
    attach: async (member, sessionId) => {
      const ch = fakeChannel();
      const id = chat.attachFace(ch, sessionId, member);
      await settle();
      return { ch, id };
    },
  };
}

function faceSession(chat: WebChat, id: string): string | undefined {
  return (chat as any).surfaces.get(id)?.sessionId;
}

describe("Restricted access: one face per connection", () => {
  it("keeps two connections open on the same session and on another one", async () => {
    const f = memberChat();
    const a = await f.attach(alice, "s1");
    const b = await f.attach(bob, "s1");
    const c = await f.attach(bob, "s2");
    expect(a.ch.closed).toBeUndefined();
    expect(b.ch.closed).toBeUndefined();
    expect(c.ch.closed).toBeUndefined();
    expect([a, b, c].map((x) => (f.chat as any).surfaces.get(x.id)?.kind)).toEqual([
      "browser",
      "browser",
      "browser",
    ]);
    expect([a, b, c].map((x) => faceSession(f.chat, x.id))).toEqual(["s1", "s1", "s2"]);
    expect(
      [a, b, c].some((x) => x.ch.closed?.code === CLOSE_REPLACED),
      "no connection is closed for another",
    ).toBe(false);
  });

  it("holds the frames a page sends before its session is open and runs them after", async () => {
    const f = memberChat();
    const ch = fakeChannel();
    let release: (value: string) => void = () => {};
    vi.spyOn(f.chat as any, "memberSessionFor").mockImplementation(
      () => new Promise<string>((resolve) => (release = resolve)),
    );
    f.sessions.set("s1", { session: { sessionId: "s1", isStreaming: false, messages: [] } });
    f.chat.attachFace(ch, "s1", alice);
    ch.deliver({ kind: "file_query", query: "x" });
    await settle();
    expect(kinds(ch, "file_results")).toEqual([]);
    release("s1");
    await settle();
    expect(kinds(ch, "file_results")).toHaveLength(1);
  });

  it("closes a connection that comes with no member", () => {
    const f = memberChat();
    const ch = fakeChannel();
    f.chat.attachFace(ch, "s1");
    expect(ch.closed?.code).toBe(1008);
  });

  it("records the member and the connection in the origin of each command", async () => {
    const f = memberChat();
    const a = await f.attach(alice, "s1");
    const b = await f.attach(alice, "s1");
    const seen: (OriginContext | undefined)[] = [];
    (f.chat as any).commandRoutes.stats = () => {
      seen.push(currentOrigin());
    };
    a.ch.deliver({ kind: "stats" });
    b.ch.deliver({ kind: "stats" });
    await settle();
    expect(seen.map((o) => o?.member?.user)).toEqual(["alice", "alice"]);
    expect(seen.map((o) => o?.surfaceId)).toEqual([a.id, b.id]);
    expect(seen.map((o) => o?.sessionId)).toEqual(["s1", "s1"]);
    const [first, second] = seen.map((o) => o?.member?.connectionId);
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).not.toBe(first);
  });

  it("runs nothing for an origin no live face has, and gives it no session", async () => {
    const f = memberChat();
    const a = await f.attach(alice, "s1");
    const route = vi.fn();
    (f.chat as any).commandRoutes.stats = route;
    a.ch.drop();
    await (f.chat as any).handleCommand({ kind: "stats", origin: a.id });
    expect(route).not.toHaveBeenCalled();
    expect((f.chat as any).routeAllowed("stats", a.id)).toBe(false);
    expect((f.chat as any).originEntry(a.id)).toBeUndefined();
    expect((f.chat as any).execCommandAllowed({ kind: "builtin", name: "/compact" }, a.id)).toBe(
      false,
    );
  });
});

describe("Restricted access: a grace period per session", () => {
  it("closes the session a closed connection showed after the grace period, and only that one", async () => {
    const f = memberChat();
    const a = await f.attach(alice, "s1");
    await f.attach(bob, "s2");
    a.ch.drop();
    await settle();
    expect(f.closeTab).not.toHaveBeenCalled();
    await settle(80);
    expect(f.closeTab.mock.calls.map((c) => c[0])).toEqual(["s1"]);
    expect(f.sessions.has("s2")).toBe(true);
  });

  it("keeps a session another connection still shows", async () => {
    const f = memberChat();
    const a = await f.attach(alice, "s1");
    await f.attach(bob, "s1");
    a.ch.drop();
    await settle(80);
    expect(f.closeTab).not.toHaveBeenCalled();
  });

  it("keeps the session when a connection opens it within the grace period", async () => {
    const f = memberChat();
    const a = await f.attach(alice, "s1");
    a.ch.drop();
    await settle();
    await f.attach(alice, "s1");
    await settle(80);
    expect(f.closeTab).not.toHaveBeenCalled();
  });

  it("keeps a running session after the grace period and closes it once it is idle", async () => {
    const f = memberChat();
    const a = await f.attach(alice, "s1");
    f.sessions.get("s1")!.session.isStreaming = true;
    a.ch.drop();
    await settle(80);
    expect(f.closeTab).not.toHaveBeenCalled();
    f.sessions.get("s1")!.session.isStreaming = false;
    await settle(80);
    expect(f.closeTab.mock.calls.map((c) => c[0])).toEqual(["s1"]);
  });

  it("keeps a session that waits for an answer", async () => {
    const f = memberChat();
    const a = await f.attach(alice, "s1");
    vi.spyOn(f.chat as any, "waitingKind").mockReturnValue("question");
    a.ch.drop();
    await settle(80);
    expect(f.closeTab).not.toHaveBeenCalled();
  });

  it("does not run the last-face teardown of the one-tab host", async () => {
    const f = memberChat();
    const drain = vi.spyOn(f.chat as any, "drainPendingDialogs");
    const a = await f.attach(alice, "s1");
    a.ch.drop();
    await settle();
    expect(drain).not.toHaveBeenCalled();
  });
});

describe("Restricted access: /new and /resume move one connection", () => {
  it("lets /new start while the session runs", async () => {
    const f = memberChat();
    const a = await f.attach(alice, "s1");
    expect(
      (f.chat as any).newSessionAllowed(
        { origin: a.id, followOrigin: true },
        {
          isStreaming: true,
        },
      ),
    ).toBe(true);
    expect(notices(a.ch)).toEqual([]);
  });

  it("moves only the connection that asked and starts the grace of the session it left", async () => {
    const f = memberChat();
    const a = await f.attach(alice, "s1");
    const b = await f.attach(bob, "s1");
    f.sessions.set("s3", { session: { sessionId: "s3", isStreaming: false, messages: [] } });
    expect((f.chat as any).moveBrowserSurface(a.id, "s3")).toBe(true);
    expect(faceSession(f.chat, a.id)).toBe("s3");
    expect(faceSession(f.chat, b.id)).toBe("s1");
    b.ch.drop();
    await settle(80);
    expect(f.closeTab.mock.calls.map((c) => c[0])).toEqual(["s1"]);
  });

  it("places a new session in a tab of its own instead of replacing the one shown", () => {
    const f = memberChat();
    const registry = (f.chat as any).sessionTabRegistry;
    const register = vi.spyOn(registry, "registerNewTab").mockImplementation(() => {});
    const replace = vi.spyOn(registry, "replaceTabSession").mockImplementation(() => {});
    (f.chat as any).placeNewSession({ sessionId: "s9" }, { sessionId: "s1" });
    expect(register).toHaveBeenCalledTimes(1);
    expect(replace).not.toHaveBeenCalled();
  });

  it("does not let /resume replace the session of the connection", async () => {
    const f = memberChat();
    const a = await f.attach(alice, "s1");
    expect((f.chat as any).resumeReplacesSession(a.id)).toBe(false);
  });
});

describe("Restricted access: where things go", () => {
  it("sends a copy and a link only to the connection whose operation made them", async () => {
    const f = memberChat();
    const a = await f.attach(alice, "s1");
    const b = await f.attach(bob, "s1");
    const origin: OriginContext = {
      surfaceId: a.id as any,
      sessionId: "s1",
      fromBrowser: true,
    };
    await runWithOrigin(origin, async () => {
      await platform().env.clipboardWrite("secret text");
      await platform().env.openExternal("https://example.com/private");
    });
    expect(kinds(a.ch, "info").map((m) => m.copyText)).toEqual(["secret text"]);
    expect(notices(a.ch)).toEqual(["Open this link in your browser: https://example.com/private"]);
    expect(JSON.stringify(b.ch.sent)).not.toContain("secret text");
    expect(JSON.stringify(b.ch.sent)).not.toContain("example.com/private");
  });

  it("drops a copy and a link no connection asked for", async () => {
    const f = memberChat();
    const a = await f.attach(alice, "s1");
    await platform().env.clipboardWrite("secret text");
    await platform().env.openExternal("https://example.com/private");
    expect(JSON.stringify(a.ch.sent)).not.toContain("secret text");
    expect(JSON.stringify(a.ch.sent)).not.toContain("example.com/private");
    expect(f.admin.join("\n")).not.toContain("secret text");
  });

  it("answers a question on the connection that asked only", async () => {
    const f = memberChat();
    const a = await f.attach(alice, "s1");
    const b = await f.attach(bob, "s2");
    const origin: OriginContext = { surfaceId: a.id as any, sessionId: "s1", fromBrowser: true };
    void runWithOrigin(origin, () =>
      platform().ui.ask("warning", "Go on?", { modal: true }, ["Yes"]),
    );
    await settle();
    expect(JSON.stringify(a.ch.sent)).toContain("Go on?");
    expect(JSON.stringify(b.ch.sent)).not.toContain("Go on?");
  });

  it("sends a notification of an operation to its connection, and the process's to the administrator", async () => {
    const f = memberChat();
    const a = await f.attach(alice, "s1");
    const b = await f.attach(bob, "s2");
    const origin: OriginContext = { surfaceId: a.id as any, sessionId: "s1", fromBrowser: true };
    runWithOrigin(origin, () => platform().ui.notify("info", "for alice"));
    platform().ui.notify("warning", "for the administrator");
    expect(notices(a.ch)).toEqual(["for alice"]);
    expect(notices(b.ch)).toEqual([]);
    expect(f.admin).toEqual(["for the administrator"]);
  });

  it("sends the warnings of the services build to the administrator, not to a connection", async () => {
    const f = memberChat();
    const a = await f.attach(alice, "s1");
    (f.chat as any).warnAfterRepaint("warning", "This folder is not trusted");
    expect(f.admin).toEqual(["This folder is not trusted"]);
    expect(notices(a.ch)).toEqual([]);
  });

  it("tells no member that a question of another session waits", async () => {
    const f = memberChat();
    const a = await f.attach(alice, "s1");
    const origin: OriginContext = { surfaceId: a.id as any, sessionId: "s1", fromBrowser: true };
    runWithOrigin(origin, () => (f.chat as any).notifyHeldQuestion("s2"));
    expect(notices(a.ch)).toEqual([]);
    expect(f.admin).toEqual([]);
  });

  it("sends each connection the tab of its own session, with no file path", async () => {
    const f = memberChat();
    const a = await f.attach(alice, "s1");
    const b = await f.attach(bob, "s2");
    a.ch.sent.length = 0;
    b.ch.sent.length = 0;
    (f.chat as any).postEvent(
      { to: "allSurfaces" },
      {
        kind: "tabs",
        tabs: [
          { tabId: "t1", sessionId: "s1", sessionPath: "/shared/sessions/one.jsonl", name: "one" },
          { tabId: "t2", sessionId: "s2", sessionPath: "/shared/sessions/two.jsonl", name: "two" },
        ],
        activeTabId: "t2",
        statuses: { s1: "busy", s2: "error" },
      },
    );
    expect(kinds(a.ch, "tabs")).toEqual([
      {
        kind: "tabs",
        tabs: [{ tabId: "t1", sessionId: "s1", sessionPath: "", name: "one" }],
        activeTabId: "t1",
        composerTransfers: [],
        statuses: { s1: "busy" },
      },
    ]);
    expect(JSON.stringify(b.ch.sent)).not.toContain("one.jsonl");
    expect(JSON.stringify(b.ch.sent)).not.toContain('"s1"');
  });

  it("gives a snapshot its own session's todolist progress", () => {
    const f = memberChat();
    expect((f.chat as any).todolistSessionOf("s7")).toBe("s7");
  });
});

const WRITER_ONLY_KINDS = [
  "submit",
  "submit_rich",
  "edit_and_resend",
  "steer",
  "follow_up",
  "cancel",
  "branch_switch",
  "compact",
  "rename",
  "set_thinking",
  "apply_model",
  "confirm_result",
  "input_result",
  "ask_user_result",
  "ext_overlay_key",
  "ext_overlay_paste",
  "ext_overlay_text",
  "ext_overlay_click",
  "ext_custom_dismiss",
];

const VIEWER_KINDS = [
  "stats",
  "copy_last",
  "copy_messages",
  "cmd_arg_complete",
  "run_cmd",
  "choose_model",
  "model_picker_closed",
  "surface_focus",
  "overlay_focus",
  "ext_viewport_width",
  "markdown_columns",
  "file_query",
  "compose_draft",
  "open_external",
  "resume",
  "new_session",
];

function lockOf(ch: FakeChannel): Record<string, unknown> | undefined {
  return kinds(ch, "write_lock").at(-1);
}

async function claimed(
  f: Fixture,
  member: Member,
  sessionId: string,
  token?: string,
): Promise<{ ch: FakeChannel; id: string }> {
  const face = await f.attach(member, sessionId);
  face.ch.deliver(token === undefined ? { kind: "write_claim" } : { kind: "write_claim", token });
  await settle();
  return face;
}

describe("Restricted access: the write lock of a session", () => {
  it("makes the first connection the writer and the next one a viewer that sees who writes", async () => {
    const f = memberChat();
    const a = await claimed(f, alice, "s1");
    const b = await claimed(f, bob, "s1");
    expect(lockOf(a.ch)).toMatchObject({ kind: "write_lock", sessionId: "s1", role: "writer" });
    expect(typeof lockOf(a.ch)?.token).toBe("string");
    expect(lockOf(b.ch)).toEqual({
      kind: "write_lock",
      sessionId: "s1",
      role: "viewer",
      writer: "alice",
      canRetry: false,
      canFork: true,
      state: "held",
    });
  });

  it("makes another tab of the same member a viewer too", async () => {
    const f = memberChat();
    await claimed(f, alice, "s1");
    const a2 = await claimed(f, alice, "s1");
    expect(lockOf(a2.ch)).toMatchObject({ role: "viewer", writer: "alice", canRetry: false });
  });

  it("claims the lock with a new token when the first frame is not a claim", async () => {
    const f = memberChat();
    const a = await f.attach(alice, "s1");
    a.ch.deliver({ kind: "stats" });
    await settle();
    expect(lockOf(a.ch)).toMatchObject({ role: "writer" });
    expect(lockOf(a.ch)?.token).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("replaces a token that does not look like one", async () => {
    const f = memberChat();
    const a = await claimed(f, alice, "s1", "x");
    expect(lockOf(a.ch)?.token).not.toBe("x");
  });

  it.each(WRITER_ONLY_KINDS)("refuses %s from a viewer and tells it who writes", async (kind) => {
    const f = memberChat();
    await claimed(f, alice, "s1");
    const b = await claimed(f, bob, "s1");
    const route = vi.fn();
    (f.chat as any).commandRoutes[kind] = route;
    b.ch.deliver({ kind });
    await settle();
    expect(route).not.toHaveBeenCalled();
    expect(kinds(b.ch, "write_refused")).toEqual([
      { kind: "write_refused", sessionId: "s1", what: kind, writer: "alice" },
    ]);
  });

  it.each(WRITER_ONLY_KINDS)("lets the writer send %s", async (kind) => {
    const f = memberChat();
    const a = await claimed(f, alice, "s1");
    await claimed(f, bob, "s1");
    const route = vi.fn();
    (f.chat as any).commandRoutes[kind] = route;
    a.ch.deliver({ kind });
    await settle();
    expect(kinds(a.ch, "write_refused")).toEqual([]);
    if (!["submit", "submit_rich", "steer", "follow_up"].includes(kind)) {
      expect(route).toHaveBeenCalledTimes(1);
    }
  });

  it.each(VIEWER_KINDS)("lets a viewer send %s", async (kind) => {
    const f = memberChat();
    await claimed(f, alice, "s1");
    const b = await claimed(f, bob, "s1");
    const route = vi.fn();
    (f.chat as any).commandRoutes[kind] = route;
    b.ch.deliver({ kind });
    await settle();
    expect(kinds(b.ch, "write_refused")).toEqual([]);
    expect(route).toHaveBeenCalledTimes(1);
  });

  it("lets a viewer run the commands that only show something or move its page, and no other", async () => {
    const f = memberChat();
    await claimed(f, alice, "s1");
    const b = await claimed(f, bob, "s1");
    const run = vi.spyOn(f.chat as any, "executeCommandByLabel").mockResolvedValue(undefined);
    for (const label of ["/new", "/resume", "/model", "/session", "/copy", "/help", "role-pick"]) {
      b.ch.deliver({ kind: "exec_command", label });
    }
    for (const label of [
      "/compact",
      "/name x",
      "/thinking high",
      "/model gpt",
      "/skill:x",
      "/foo",
    ]) {
      b.ch.deliver({ kind: "exec_command", label });
    }
    await settle();
    expect(run.mock.calls.map((c) => c[0])).toEqual([
      "/new",
      "/resume",
      "/model",
      "/session",
      "/copy",
      "/help",
      "role-pick",
    ]);
    expect(kinds(b.ch, "write_refused").map((m) => m.what)).toEqual([
      "/compact",
      "/name x",
      "/thinking high",
      "/model gpt",
      "/skill:x",
      "/foo",
    ]);
  });

  it("answers a viewer's message of the composer with composer_rejected", async () => {
    const f = memberChat();
    await claimed(f, alice, "s1");
    const b = await claimed(f, bob, "s1");
    b.ch.deliver({
      kind: "composer_dispatch",
      context: { requestId: "r1", sessionId: "s1", bindingRevision: 1 },
      action: { kind: "submit", text: "hello" },
    });
    await settle();
    expect(kinds(b.ch, "composer_rejected")).toEqual([
      expect.objectContaining({ requestId: "r1", sessionId: "s1" }),
    ]);
    expect(kinds(b.ch, "write_refused").map((m) => m.what)).toEqual(["submit"]);
  });

  it("lets a viewer pick from its own /resume list, and no other list", async () => {
    const f = memberChat();
    await claimed(f, alice, "s1");
    const b = await claimed(f, bob, "s1");
    const pick = vi.fn();
    (f.chat as any).commandRoutes.pick_item = pick;
    b.ch.deliver({ kind: "pick_item", pickerId: "resume", itemId: "x" });
    b.ch.deliver({ kind: "pick_item", pickerId: "select-1", itemId: "x" });
    await settle();
    expect(pick).toHaveBeenCalledTimes(1);
    expect(kinds(b.ch, "write_refused").map((m) => m.what)).toEqual(["pick_item"]);
  });

  it("gives the lock back to the same tab within the grace period, not to another one", async () => {
    const f = memberChat(60);
    const a = await claimed(f, alice, "s1");
    const token = lockOf(a.ch)?.token as string;
    await claimed(f, bob, "s1");
    a.ch.drop();
    await settle();
    const other = await claimed(f, alice, "s1");
    expect(lockOf(other.ch)).toMatchObject({ role: "viewer", writer: "alice", state: "grace" });
    const back = await claimed(f, alice, "s1", token);
    expect(lockOf(back.ch)).toMatchObject({ role: "writer", token });
  });

  it("frees the lock after the grace period, and a viewer's retry takes it", async () => {
    const f = memberChat(30);
    const a = await claimed(f, alice, "s1");
    const b = await claimed(f, bob, "s1");
    a.ch.drop();
    await settle(60);
    expect(lockOf(b.ch)).toMatchObject({ role: "viewer", canRetry: true, state: "free" });
    expect(lockOf(b.ch)?.writer).toBeUndefined();
    b.ch.deliver({ kind: "write_retry" });
    await settle();
    expect(lockOf(b.ch)).toMatchObject({ role: "writer" });
  });

  it("frees the lock when the writer moves to another session", async () => {
    const f = memberChat();
    const a = await claimed(f, alice, "s1");
    const b = await claimed(f, bob, "s1");
    f.sessions.set("s3", { session: { sessionId: "s3", isStreaming: false, messages: [] } });
    (f.chat as any).moveBrowserSurface(a.id, "s3");
    expect(lockOf(b.ch)).toMatchObject({ role: "viewer", canRetry: true });
    expect(lockOf(a.ch)).toMatchObject({ sessionId: "s3", role: "writer" });
  });

  it("keeps a run whose writer left for the member who started it", async () => {
    const f = memberChat();
    const a = await claimed(f, alice, "s1");
    const b = await claimed(f, bob, "s1");
    f.sessions.get("s1")!.session.isStreaming = true;
    f.sessions.set("s3", { session: { sessionId: "s3", isStreaming: false, messages: [] } });
    (f.chat as any).moveBrowserSurface(a.id, "s3");
    expect(lockOf(b.ch)).toMatchObject({
      role: "viewer",
      writer: "alice",
      canRetry: false,
      state: "running",
    });
    b.ch.deliver({ kind: "write_retry" });
    await settle();
    expect(lockOf(b.ch)).toMatchObject({ role: "viewer" });
    const a2 = await claimed(f, alice, "s1");
    expect(lockOf(a2.ch)).toMatchObject({ role: "writer" });
  });

  it("frees a run's lock when the run ends, without giving it to anyone", async () => {
    const f = memberChat();
    const a = await claimed(f, alice, "s1");
    const b = await claimed(f, bob, "s1");
    f.sessions.get("s1")!.session.isStreaming = true;
    f.sessions.set("s3", { session: { sessionId: "s3", isStreaming: false, messages: [] } });
    (f.chat as any).moveBrowserSurface(a.id, "s3");
    f.sessions.get("s1")!.session.isStreaming = false;
    (f.chat as any).onSessionStatusChanged("s1", undefined);
    expect(lockOf(b.ch)).toMatchObject({ role: "viewer", canRetry: true });
    expect(lockOf(b.ch)?.writer).toBeUndefined();
  });

  it("forgets every lock when the process stops", async () => {
    const f = memberChat();
    await claimed(f, alice, "s1");
    await f.chat.shutdown();
    expect((f.chat as any).writeLocks.state("s1")).toEqual({ kind: "free" });
  });
});

describe("Restricted access: the pending questions follow the writer", () => {
  function pendingAsk(f: Fixture, sessionId: string, dialogId: string) {
    (f.sessions.get(sessionId) as any).sessionId = sessionId;
    const resolve = vi.fn();
    (f.chat as any)
      .ownerDialogState(sessionId)
      .askUsers.set(dialogId, { resolve, event: { kind: "ask_user", dialogId, sessionId } });
    return resolve;
  }

  it("takes an answer from the writer only", async () => {
    const f = memberChat();
    const a = await claimed(f, alice, "s1");
    const b = await claimed(f, bob, "s1");
    const resolve = pendingAsk(f, "s1", "d1");
    expect((f.chat as any).takePendingResolver((s: any) => s.askUsers, "d1", b.id)).toBeUndefined();
    expect((f.chat as any).takePendingResolver((s: any) => s.askUsers, "d1", a.id)).toBe(resolve);
  });

  it("keeps the questions when a viewer reloads, and settles them when the writer does", async () => {
    const f = memberChat();
    const a = await claimed(f, alice, "s1");
    const b = await claimed(f, bob, "s1");
    const drain = vi.spyOn(f.chat as any, "drainPendingDialogsForOwner");
    vi.spyOn(f.chat as any, "ensureSession").mockResolvedValue(undefined);
    (f.chat as any).surfaces.get(b.id).initSeen = true;
    (f.chat as any).surfaces.get(a.id).initSeen = true;
    await (f.chat as any).handleInit(b.id).catch(() => {});
    expect(drain).not.toHaveBeenCalled();
    await (f.chat as any).handleInit(a.id).catch(() => {});
    expect(drain.mock.calls.map((c) => c[0])).toEqual(["s1"]);
  });

  it("keeps a question over the grace period's start and cancels it at its end", async () => {
    const f = memberChat(30);
    const a = await claimed(f, alice, "s1");
    const b = await claimed(f, bob, "s1");
    const resolve = pendingAsk(f, "s1", "d1");
    a.ch.drop();
    await settle();
    expect(resolve).not.toHaveBeenCalled();
    await settle(60);
    expect(resolve).toHaveBeenCalledWith(null);
    expect(kinds(b.ch, "dismiss_dialog")).toEqual([{ kind: "dismiss_dialog", dialogId: "d1" }]);
    expect((f.chat as any).takePendingResolver((s: any) => s.askUsers, "d1", b.id)).toBeUndefined();
  });

  it("cancels the questions when the writer leaves, so the next writer does not get them", async () => {
    const f = memberChat();
    const a = await claimed(f, alice, "s1");
    const b = await claimed(f, bob, "s1");
    const resolve = pendingAsk(f, "s1", "d1");
    f.sessions.set("s3", { session: { sessionId: "s3", isStreaming: false, messages: [] } });
    (f.chat as any).moveBrowserSurface(a.id, "s3");
    expect(resolve).toHaveBeenCalledWith(null);
    b.ch.deliver({ kind: "write_retry" });
    await settle();
    expect(lockOf(b.ch)).toMatchObject({ role: "writer" });
    expect((f.chat as any).takePendingResolver((s: any) => s.askUsers, "d1", b.id)).toBeUndefined();
  });

  it("refuses an answer that comes after the question was cancelled", async () => {
    const f = memberChat(30);
    const a = await claimed(f, alice, "s1");
    const resolve = pendingAsk(f, "s1", "d1");
    const token = lockOf(a.ch)?.token as string;
    a.ch.drop();
    await settle(60);
    resolve.mockClear();
    const back = await claimed(f, alice, "s1", token);
    back.ch.deliver({ kind: "ask_user_result", dialogId: "d1", answers: null });
    await settle();
    expect(resolve).not.toHaveBeenCalled();
  });

  it("sends the /resume list to the connection that asked only", async () => {
    const f = memberChat();
    const a = await claimed(f, alice, "s1");
    expect((f.chat as any).sessionListTarget("s1", a.id)).toEqual({
      to: "surface",
      surfaceId: a.id,
    });
  });

  it("acts on no session for a command with no face, and refuses a question with no session", async () => {
    const f = memberChat();
    await claimed(f, alice, "s1");
    expect((f.chat as any).resolveCommandSession(undefined)).toBeUndefined();
    expect((f.chat as any).ownerlessDialogsAllowed()).toBe(false);
  });
});

describe("Restricted access: the session list", () => {
  it("lists the shared history with the writer and the run, and no file path", async () => {
    const f = memberChat();
    await claimed(f, alice, "s1");
    f.sessions.get("s1")!.session.isStreaming = true;
    vi.spyOn(f.chat as any, "listHostSessions").mockResolvedValue([
      {
        id: "s1",
        path: "/shared/sessions/one.jsonl",
        name: undefined,
        firstMessage: "hello there",
        modified: new Date(5_000),
      },
      {
        id: "s2",
        path: "/shared/sessions/two.jsonl",
        name: "two",
        firstMessage: "",
        modified: new Date(1),
      },
    ]);
    const list = await f.chat.memberSessionList();
    expect(list).toEqual({
      shared: [
        { id: "s1", name: "hello there", modified: 5_000, running: true, writer: "alice" },
        { id: "s2", name: "two", modified: 1, running: false },
      ],
    });
    expect(JSON.stringify(list)).not.toContain(".jsonl");
  });
});

describe("Restricted access: all the faces of a session move", () => {
  it("moves the writer first, so it writes in the new session and the others view it", async () => {
    const f = memberChat();
    const b = await f.attach(bob, "s1");
    const a = await claimed(f, alice, "s1");
    b.ch.deliver({ kind: "write_claim" });
    await settle();
    expect(lockOf(b.ch)).toMatchObject({ role: "viewer" });
    f.sessions.set("s4", { session: { sessionId: "s4", isStreaming: false, messages: [] } });
    (f.chat as any).retargetBrowserSurfaces("s1", "s4");
    expect(faceSession(f.chat, a.id)).toBe("s4");
    expect(faceSession(f.chat, b.id)).toBe("s4");
    expect(lockOf(a.ch)).toMatchObject({ sessionId: "s4", role: "writer" });
    expect(lockOf(b.ch)).toMatchObject({ sessionId: "s4", role: "viewer", writer: "alice" });
  });
});

describe("Restricted access: what no page may send", () => {
  it("refuses it to a viewer with the route policy's reason, not as a viewer's", async () => {
    const f = memberChat();
    await claimed(f, alice, "s1");
    const b = await claimed(f, bob, "s1");
    b.ch.deliver({ kind: "tree_open" });
    b.ch.deliver({ kind: "reload" });
    await settle();
    expect(kinds(b.ch, "write_refused")).toEqual([]);
    expect(notices(b.ch)).toHaveLength(2);
  });
});
