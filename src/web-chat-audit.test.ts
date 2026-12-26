import { describe, expect, it, vi } from "vitest";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { CLOSE_AUDIT_UNAVAILABLE } from "pi-studio/src/browser/close-codes.ts";
import type { Member } from "pi-studio/src/browser/restricted.ts";
import { ChatCore } from "pi-studio/src/core/chat-core.ts";
import { runWithOrigin } from "pi-studio/src/core/origin-context.ts";
import { registerPlatform } from "pi-studio/src/core/platform.ts";
import type { AuditEntry } from "./audit.ts";
import { AUDIT_REFUSAL_TEXT } from "./member-audit.ts";
import { resolvePiStudioRoot } from "./pi-studio-root.ts";
import { WebChat, type WebFaceChannel } from "./web-chat.ts";
import { WebConfig } from "./web-config.ts";
import { createWebPlatform } from "./web-platform.ts";

const root = resolvePiStudioRoot(createRequire(import.meta.url).resolve);
const storage = path.join(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  "tmp",
  "never-written",
);

const SECRET = "SECRET-TEXT";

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
      onClose.forEach((l) => l());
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

const alice: Member = { user: "alice", workspaces: "*", origin: "https://members.example" };
const bob: Member = { user: "bob", workspaces: "*", origin: "https://members.example" };

interface FakeAudit {
  failing: boolean;
  lines: AuditEntry[];
  record(entry: AuditEntry): boolean;
}

function fakeAudit(): FakeAudit {
  const audit: FakeAudit = {
    failing: false,
    lines: [],
    record(entry) {
      if (audit.failing) return false;
      audit.lines.push(entry);
      return true;
    },
  };
  return audit;
}

function auditedChat(graceMs = 40) {
  const audit = fakeAudit();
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
    adminNotice: () => {},
    audit,
  });
  webPlatform.bindFaces(chat.faces());
  const sessions = new Map<
    string,
    { session: { sessionId: string; isStreaming: boolean; messages: unknown[] } }
  >();
  const registry = (chat as any).sessionTabRegistry;
  vi.spyOn(registry, "sessionRegistry", "get").mockReturnValue(sessions);
  vi.spyOn(registry, "tabs", "get").mockImplementation(() =>
    [...sessions.keys()].map((sessionId) => ({ tabId: `tab-${sessionId}`, sessionId })),
  );
  vi.spyOn(registry, "closeTabAndWait").mockImplementation((async (sessionId: string) => {
    sessions.delete(sessionId);
    return { closed: true };
  }) as any);
  vi.spyOn(chat as any, "memberSessionFor").mockImplementation(async (tabId: unknown) => {
    const sessionId = tabId as string;
    if (!sessions.has(sessionId)) {
      sessions.set(sessionId, { session: { sessionId, isStreaming: false, messages: [] } });
    }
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
  return { chat, audit, sessions, attach };
}

function connectionOf(chat: WebChat, id: string): string {
  return (chat as any).memberFaces.get(id).connectionId as string;
}

describe("Restricted access: the audit of the members' operations", () => {
  it("writes each operation of two members on three connections with who, which connection and session", async () => {
    const f = auditedChat();
    const a1 = await f.attach(alice, "s1");
    const b1 = await f.attach(bob, "s1");
    const b2 = await f.attach(bob, "s2");
    for (const kind of ["cancel", "compact", "rename", "set_thinking", "apply_model"]) {
      (f.chat as any).commandRoutes[kind] = vi.fn();
    }
    vi.spyOn(f.chat as any, "executeCommandByLabel").mockResolvedValue(undefined);
    f.audit.lines.length = 0;
    a1.ch.deliver({ kind: "submit", text: `${SECRET} prompt` });
    a1.ch.deliver({ kind: "steer", text: `${SECRET} steer` });
    a1.ch.deliver({ kind: "follow_up", text: `${SECRET} follow` });
    a1.ch.deliver({ kind: "edit_and_resend", entryId: "e1a2b3c4", text: `${SECRET} edit` });
    a1.ch.deliver({ kind: "cancel" });
    a1.ch.deliver({ kind: "set_thinking", level: "high" });
    a1.ch.deliver({ kind: "apply_model", modelId: SECRET, provider: SECRET, requestId: "r" });
    a1.ch.deliver({ kind: "compact" });
    a1.ch.deliver({ kind: "exec_command", label: `/name ${SECRET} name` });
    b1.ch.deliver({ kind: "submit", text: `${SECRET} from a viewer` });
    b2.ch.deliver({ kind: "cancel" });
    await settle();
    const lines = f.audit.lines.filter((l) => l.op !== "lock");
    expect(lines.map((l) => [l.user, l.connection, l.session, l.op, l.result ?? "ok"])).toEqual([
      ["alice", connectionOf(f.chat, a1.id), "s1", "send", "ok"],
      ["alice", connectionOf(f.chat, a1.id), "s1", "send", "ok"],
      ["alice", connectionOf(f.chat, a1.id), "s1", "send", "ok"],
      ["alice", connectionOf(f.chat, a1.id), "s1", "send", "ok"],
      ["alice", connectionOf(f.chat, a1.id), "s1", "abort", "ok"],
      ["alice", connectionOf(f.chat, a1.id), "s1", "thinking", "ok"],
      ["alice", connectionOf(f.chat, a1.id), "s1", "model", "ok"],
      ["alice", connectionOf(f.chat, a1.id), "s1", "compact", "ok"],
      ["alice", connectionOf(f.chat, a1.id), "s1", "rename", "ok"],
      ["bob", connectionOf(f.chat, b1.id), "s1", "send", "refused"],
      ["bob", connectionOf(f.chat, b2.id), "s2", "abort", "ok"],
    ]);
    expect(lines.slice(0, 4).map((l) => l.detail)).toEqual([
      { mode: "prompt" },
      { mode: "steer" },
      { mode: "follow_up" },
      { mode: "edit", entry: "e1a2b3c4" },
    ]);
    expect(lines[5]?.detail).toEqual({ level: "high" });
    expect(lines[9]).toMatchObject({ reason: "viewer", origin: "https://members.example" });
    expect(new Set([a1.id, b1.id, b2.id].map((id) => connectionOf(f.chat, id))).size).toBe(3);
    expect(JSON.stringify(f.audit.lines), "no text a member wrote is in the audit").not.toContain(
      SECRET,
    );
  });

  it("writes the connections' start and end, the session each opens, and the lock's changes", async () => {
    const f = auditedChat(30);
    const a = await f.attach(alice, "s1");
    const b = await f.attach(bob, "s1");
    const aConn = connectionOf(f.chat, a.id);
    a.ch.drop();
    await settle(80);
    b.ch.drop();
    await settle();
    const ops = f.audit.lines.map((l) => [
      l.op,
      l.user ?? null,
      l.connection === aConn ? "a" : l.connection ? "b" : null,
      l.detail && "to" in l.detail ? `${l.detail.from}->${l.detail.to}` : (l.reason ?? null),
    ]);
    expect(ops).toEqual([
      ["connection_open", "alice", "a", null],
      ["session_create", "alice", "a", null],
      ["lock", "alice", "a", "free->held"],
      ["connection_open", "bob", "b", null],
      ["session_create", "bob", "b", null],
      ["lock", "alice", null, "held->grace"],
      ["connection_close", "alice", "a", "closed"],
      ["lock", null, null, "grace->free"],
      ["connection_close", "bob", "b", "closed"],
    ]);
    expect(f.audit.lines[1]?.detail).toHaveProperty("scratch");
  });

  it("refuses an operation it cannot record, and takes it again once it can, without writing the refused one later", async () => {
    const f = auditedChat();
    const a = await f.attach(alice, "s1");
    const cancel = vi.fn();
    (f.chat as any).commandRoutes.cancel = cancel;
    f.audit.failing = true;
    a.ch.deliver({ kind: "cancel" });
    a.ch.deliver({
      kind: "composer_dispatch",
      context: { requestId: "r1", sessionId: "s1", bindingRevision: 1 },
      action: { kind: "submit", text: `${SECRET}` },
    });
    await settle();
    expect(cancel).not.toHaveBeenCalled();
    expect(kinds(a.ch, "notice").map((m) => m.text)).toEqual([
      AUDIT_REFUSAL_TEXT,
      AUDIT_REFUSAL_TEXT,
    ]);
    expect(kinds(a.ch, "composer_rejected")).toEqual([
      expect.objectContaining({ requestId: "r1", reason: AUDIT_REFUSAL_TEXT }),
    ]);
    const before = f.audit.lines.length;
    f.audit.failing = false;
    a.ch.deliver({ kind: "cancel" });
    await settle();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(f.audit.lines.slice(before).map((l) => l.op)).toEqual(["abort"]);
  });

  it("takes no new connection while it cannot write, and takes one again once it can", async () => {
    const f = auditedChat();
    f.audit.failing = true;
    const refused = fakeChannel();
    f.chat.attachFace(refused, "s1", alice);
    await settle();
    expect(refused.closed?.code).toBe(CLOSE_AUDIT_UNAVAILABLE);
    expect((f.chat as any).memberFaces.size).toBe(0);
    f.audit.failing = false;
    const a = await f.attach(alice, "s1");
    expect(a.ch.closed).toBeUndefined();
    expect(f.audit.lines.map((l) => l.op).slice(0, 2)).toEqual([
      "connection_open",
      "session_create",
    ]);
  });

  it("does not refuse what only shows something on the page, and writes no line for it", async () => {
    const f = auditedChat();
    const a = await f.attach(alice, "s1");
    const stats = vi.fn();
    (f.chat as any).commandRoutes.stats = stats;
    f.audit.failing = true;
    a.ch.deliver({ kind: "stats" });
    await settle();
    expect(stats).toHaveBeenCalledTimes(1);
    expect(kinds(a.ch, "notice")).toEqual([]);
  });

  it("writes the writes no page sent, and refuses them when it cannot", async () => {
    const f = auditedChat();
    const a = await f.attach(alice, "s1");
    const member = { user: "alice", connectionId: connectionOf(f.chat, a.id) };
    const allowed = runWithOrigin({ surfaceId: a.id as never, sessionId: "s1", member }, () =>
      (f.chat as any).systemWriteAllowed("s1", "subagent_result"),
    );
    expect(allowed).toBe(true);
    expect(f.audit.lines.at(-1)).toMatchObject({
      op: "system_write",
      user: "alice",
      connection: member.connectionId,
      session: "s1",
      detail: { what: "subagent_result" },
    });
    f.audit.failing = true;
    expect((f.chat as any).systemWriteAllowed("s1", "subagent_result")).toBe(false);
  });

  it("writes the entry id of each message of the user's role a session saves", async () => {
    const f = auditedChat();
    vi.spyOn(ChatCore.prototype as any, "createSessionSubscriber").mockReturnValue(() => {});
    const entries = new Map<string, unknown>();
    let leaf = "";
    const entry = {
      sessionId: "s1",
      session: {
        sessionManager: { getLeafId: () => leaf, getEntry: (id: string) => entries.get(id) },
      },
    };
    const subscriber = (f.chat as any).createSessionSubscriber(entry) as (event: unknown) => void;
    subscriber({ type: "message_end", message: { role: "user", content: SECRET } });
    leaf = "u1";
    entries.set("u1", { type: "message", message: { role: "user", content: SECRET } });
    subscriber({ type: "message_end", message: { role: "assistant" } });
    await settle();
    expect(f.audit.lines).toEqual([
      { session: "s1", op: "message_saved", detail: { entry: "u1" } },
    ]);
  });

  it("writes the start and end of a view of the VS Code history and a fork with its source", async () => {
    const f = auditedChat();
    const a = await f.attach(alice, "s1");
    const connectionId = connectionOf(f.chat, a.id);
    f.audit.lines.length = 0;
    (f.chat as any).memberEvent({
      kind: "history_view_start",
      user: "alice",
      connectionId,
      sessionId: "v1",
    });
    (f.chat as any).memberEvent({
      kind: "history_view_end",
      user: "alice",
      connectionId,
      sessionId: "v1",
      reason: "unshared",
    });
    (f.chat as any).memberEvent({
      kind: "fork",
      user: "alice",
      connectionId,
      sessionId: "t1",
      sourceSessionId: "v1",
      sourceEntryId: "a1",
      sourceKind: "vscode",
    });
    expect(f.audit.lines.map((l) => [l.op, l.session, l.reason ?? null])).toEqual([
      ["history_view_start", "v1", null],
      ["history_view_end", "v1", "unshared"],
      ["session_fork", "t1", null],
    ]);
    expect(f.audit.lines[2]?.detail).toMatchObject({
      sourceSession: "v1",
      sourceEntry: "a1",
      sourceKind: "vscode",
    });
    expect(f.audit.lines.every((l) => l.origin === "https://members.example")).toBe(true);
  });
});
