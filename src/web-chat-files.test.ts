import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import type { Member } from "pi-studio/src/browser/restricted.ts";
import { ChatCore } from "pi-studio/src/core/chat-core.ts";
import { runWithOrigin } from "pi-studio/src/core/origin-context.ts";
import { registerPlatform } from "pi-studio/src/core/platform.ts";
import {
  createSharedHostPolicy,
  SHARED_HOST_CONFIG,
  SHARED_UPLOADS_HEADING,
  sharedClosedDirectories,
  sharedUploadsParagraph,
  type SharedHostPolicy,
} from "pi-studio/src/core/shared-host-policy.ts";
import { ACCESS_RULES_VERSION, compileAccessRoot } from "pi-studio/src/extensions/access-rules.ts";
import { createWorkspaceSandboxExtension } from "pi-studio/src/extensions/workspace-sandbox.ts";
import type { AuditEntry } from "./audit.ts";
import { AUDIT_REFUSAL_TEXT, DOWNLOAD_NOT_SHOWN_TEXT, UPLOAD_FAILED_TEXT } from "./member-audit.ts";
import { resolvePiStudioRoot } from "./pi-studio-root.ts";
import { SHARED_WORKSPACE_ONLY_KEYS } from "./shared-host.ts";
import { WebChat, type WebFaceChannel } from "./web-chat.ts";
import { WebConfig } from "./web-config.ts";
import { createWebPlatform } from "./web-platform.ts";

// The scan can be held at its start (`gate.hold`), to send a prompt while it runs.
const gate = vi.hoisted(() => ({ hold: undefined as Promise<void> | undefined }));
vi.mock("pi-studio/src/core/browser-access-files.ts", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("pi-studio/src/core/browser-access-files.ts")>();
  return {
    ...actual,
    scanBrowserAccessFiles: async (...args: Parameters<typeof actual.scanBrowserAccessFiles>) => {
      if (gate.hold) await gate.hold;
      return actual.scanBrowserAccessFiles(...args);
    },
  };
});

const root = resolvePiStudioRoot(createRequire(import.meta.url).resolve);
const FILES_TYPE = "browser-access-files";

type FakeChannel = WebFaceChannel & { sent: unknown[]; deliver(msg: unknown): void };

function fakeChannel(): FakeChannel {
  const onMessage: ((text: string) => void)[] = [];
  const ch: FakeChannel = {
    sent: [],
    send: (text) => ch.sent.push(JSON.parse(text)),
    close: () => {},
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

const member = (user: string): Member => ({
  user,
  workspaces: "*",
  origin: "https://members.example",
});
const alice = member("alice");
const bob = member("bob");
const carol = member("carol");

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

interface FakeEntry {
  readonly type: string;
  readonly id: string;
  readonly timestamp: string;
  readonly customType?: string;
  readonly data?: unknown;
  readonly message?: { role: string; content: string };
}

/** A session file in memory, with what the host reads and writes of it. */
function fakeManager(cwd: string, entries: FakeEntry[] = []) {
  let seq = entries.length;
  const append = (entry: Omit<FakeEntry, "id" | "timestamp">): string => {
    const id = `e${++seq}`;
    entries.push({ ...entry, id, timestamp: new Date().toISOString() });
    return id;
  };
  return {
    entries,
    getEntries: () => [...entries],
    getCwd: () => cwd,
    getHeader: () => ({ type: "session", timestamp: new Date(Date.now() - 60_000).toISOString() }),
    getEntry: (id: string) => entries.find((e) => e.id === id),
    getLeafId: () => entries.at(-1)?.id ?? null,
    appendCustomEntry: (customType: string, data: unknown) =>
      append({ type: "custom", customType, data }),
    appendUser: (content: string) =>
      append({ type: "message", message: { role: "user", content } }),
  };
}

type FakeManager = ReturnType<typeof fakeManager>;

interface FakeSession {
  sessionId: string;
  isStreaming: boolean;
  messages: unknown[];
  sessionManager: FakeManager;
  prompt: ReturnType<typeof vi.fn>;
}

let fixture: string;
let ws: string;
let agentDir: string;
let outside: string;
let policy: SharedHostPolicy;
let savedAgentDir: string | undefined;
/** The sandboxes a test started, stopped after it so no read policy outlives its fixture. */
const sandboxStops: (() => Promise<unknown>)[] = [];

/** An hour old: older than any run of a test, so no scan lists it as written. */
function age(file: string): void {
  const then = new Date(Date.now() - 3_600_000);
  fs.utimesSync(file, then, then);
}

beforeEach(() => {
  fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "web-chat-files-")));
  ws = path.join(fixture, "workspace");
  agentDir = path.join(fixture, "agent");
  outside = path.join(fixture, "outside");
  for (const dir of [
    path.join(ws, ".pi"),
    path.join(ws, "out"),
    path.join(ws, "secret"),
    path.join(agentDir, "sessions"),
    outside,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(ws, "notes.txt"), "notes");
  fs.writeFileSync(path.join(ws, ".pi", "mcp.json"), "{}");
  fs.writeFileSync(path.join(outside, "far.txt"), "far");
  age(path.join(ws, "notes.txt"));
  age(path.join(ws, ".pi", "mcp.json"));
  // The read policy's builder reads pi's agent directory from the environment.
  savedAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const shared = path.join(agentDir, "pi-studio-web", "shared");
  policy = createSharedHostPolicy(shared, {
    workspaceFolders: [ws],
    writablePaths: ["out"],
    closedDirectories: sharedClosedDirectories({
      agentDir,
      caddyDir: path.join(fixture, "caddy"),
      sharedDataDir: shared,
      sessionDirs: [path.join(agentDir, "sessions")],
    }),
  });
});

afterEach(async () => {
  for (const stop of sandboxStops.splice(0)) await stop();
  gate.hold = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (savedAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = savedAgentDir;
  fs.rmSync(fixture, { recursive: true, force: true });
});

/** Start the shared Workspace Sandbox for `sessionId`, which publishes its read policy. */
async function startSandbox(sessionId: string, manager: FakeManager, rules: unknown[] = []) {
  const on = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
  createWorkspaceSandboxExtension({ sharedHost: policy, accessRules: () => rules as never })({
    on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) =>
      on.set(event, handler),
  } as never);
  const ctx = {
    cwd: ws,
    hasUI: false,
    sessionManager: { getSessionId: () => sessionId, getEntries: () => manager.getEntries() },
  };
  await on.get("session_start")!({}, ctx);
  sandboxStops.push(() => on.get("session_shutdown")!({}, ctx));
}

function filesChat() {
  const audit = fakeAudit();
  const config = new WebConfig({
    packageJsonPath: path.join(root, "package.json"),
    userSettingsPath: undefined,
    cwd: ws,
    fixed: SHARED_HOST_CONFIG,
    ownerSettingsOnly: { workspaceOnly: SHARED_WORKSPACE_ONLY_KEYS },
  });
  const storage = path.join(fixture, "global-storage");
  const webPlatform = createWebPlatform({
    config,
    cwd: ws,
    extensionPath: root,
    globalStoragePath: storage,
  });
  registerPlatform(webPlatform);
  const chat = new WebChat({
    extensionPath: root,
    globalStoragePath: storage,
    graceMs: 60_000,
    config,
    sharedHost: policy,
    browserHost: "restricted",
    adminNotice: () => {},
    audit,
    agentDir,
  });
  webPlatform.bindFaces(chat.faces());
  const sessions = new Map<string, { session: FakeSession; promptsInFlight?: number }>();
  const registry = (chat as any).sessionTabRegistry;
  vi.spyOn(registry, "sessionRegistry", "get").mockReturnValue(sessions);
  vi.spyOn(registry, "tabs", "get").mockImplementation(() =>
    [...sessions.keys()].map((sessionId) => ({ tabId: `tab-${sessionId}`, sessionId })),
  );
  const sessionOf = (sessionId: string, entries: FakeEntry[] = []): FakeSession => {
    let held = sessions.get(sessionId)?.session;
    if (!held) {
      held = {
        sessionId,
        isStreaming: false,
        messages: [],
        sessionManager: fakeManager(ws, entries),
        prompt: vi.fn(),
      };
      sessions.set(sessionId, { session: held });
    }
    return held;
  };
  vi.spyOn(chat as any, "memberSessionFor").mockImplementation(async (tabId: unknown) => {
    sessionOf(tabId as string);
    return tabId;
  });
  const attach = async (who: Member, sessionId: string) => {
    const ch = fakeChannel();
    const id = chat.attachFace(ch, sessionId, who) as string;
    await settle();
    ch.deliver({ kind: "write_claim" });
    await settle();
    return { ch, id };
  };
  // The listener a session's events reach, without ChatCore's own bookkeeping of them.
  vi.spyOn(ChatCore.prototype as any, "createSessionSubscriber").mockReturnValue(() => {});
  const subscriber = (session: FakeSession) =>
    (chat as any).createSessionSubscriber({ sessionId: session.sessionId, session }) as (
      event: unknown,
    ) => void;
  /** Wait for the scan after the session's last run (and the scans before it). */
  const scanned = async (session: FakeSession) => {
    await (chat as any).filesScans.get(session)?.scanning;
  };
  return { chat, audit, sessions, sessionOf, attach, subscriber, scanned };
}

const b64 = (bytes: Uint8Array | string) => Buffer.from(bytes).toString("base64");
const sha256 = (bytes: Uint8Array | string) =>
  crypto.createHash("sha256").update(Buffer.from(bytes)).digest("hex");
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2, 255]);
const XLSX = Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 9, 8, 7, 0, 0, 200]);

function attachments() {
  return [
    {
      id: "i1",
      type: "image",
      fileName: "shot.png",
      mimeType: "image/png",
      size: PNG.length,
      content: b64(PNG),
    },
    {
      id: "d1",
      type: "document",
      fileName: "売上.xlsx",
      mimeType: "application/vnd.ms-excel",
      size: XLSX.length,
      content: b64(XLSX),
      extractedText: "a,b",
    },
    {
      id: "z1",
      type: "document",
      fileName: "tool.bin",
      mimeType: "application/octet-stream",
      size: 3,
      content: b64("abc"),
      storeOnly: true,
    },
  ];
}

const uploadsDir = (sessionId: string) => path.join(policy.scratchDir(sessionId), "uploads");

describe("Restricted access: the files a member uploads", () => {
  it("saves each file as it was sent in the session's scratch uploads/, writes an upload line for each with its path, size and SHA-256, and gives the paragraph to add", async () => {
    const f = filesChat();
    const a = await f.attach(alice, "s1");
    const session = f.sessionOf("s1");
    f.audit.lines.length = 0;
    const received = await (f.chat as any).receiveAttachments(session, attachments(), a.id);
    const dir = uploadsDir("s1");
    const saved = [
      { path: path.join(dir, "shot.png"), bytes: PNG },
      { path: path.join(dir, "売上.xlsx"), bytes: XLSX },
      { path: path.join(dir, "tool.bin"), bytes: Buffer.from("abc") },
    ];
    for (const file of saved) expect(fs.readFileSync(file.path)).toEqual(Buffer.from(file.bytes));
    expect(received).toEqual({
      ok: true,
      append: sharedUploadsParagraph(saved.map((s) => ({ path: s.path, size: s.bytes.length }))),
    });
    expect(received.append.startsWith(SHARED_UPLOADS_HEADING)).toBe(true);
    const connection = (f.chat as any).memberFaces.get(a.id).connectionId;
    expect(f.audit.lines).toEqual(
      saved.map((s) => ({
        connection,
        user: "alice",
        origin: "https://members.example",
        session: "s1",
        op: "upload",
        detail: { path: s.path, size: s.bytes.length, sha256: sha256(s.bytes) },
      })),
    );
  });

  it("refuses a send whose file cannot be saved after its send line: the failed upload line follows it, and no file of the send is left", async () => {
    const f = filesChat();
    const a = await f.attach(alice, "s1");
    const session = f.sessionOf("s1");
    // ChatCore's submit_rich asks the hook once every check passed; here it asks at once.
    vi.spyOn(ChatCore.prototype as any, "handleCommand").mockImplementation(async function (
      this: any,
      cmd: any,
    ) {
      const received = await this.receiveAttachments(session, cmd.action.attachments, cmd.origin);
      if (!received.ok) {
        this.postEvent(
          { to: "surface", surfaceId: cmd.origin },
          { kind: "composer_rejected", requestId: cmd.context.requestId, reason: received.reason },
        );
      }
    });
    // The second file's name is taken by a directory link that leaves the scratch directory.
    fs.mkdirSync(uploadsDir("s1"), { recursive: true });
    fs.symlinkSync(outside, path.join(uploadsDir("s1"), "tool.bin"), "junction");
    f.audit.lines.length = 0;
    a.ch.deliver({
      kind: "composer_dispatch",
      context: { requestId: "r1", sessionId: "s1", bindingRevision: 1 },
      action: { kind: "submit_rich", text: "see the files", attachments: attachments() },
    });
    await settle(50);
    expect(f.audit.lines.map((l) => [l.op, l.result ?? "ok", l.reason ?? null])).toEqual([
      ["send", "ok", null],
      ["upload", "failed", "outside_scratch"],
    ]);
    expect(f.audit.lines[1]).toMatchObject({
      user: "alice",
      session: "s1",
      detail: { path: null, size: 3, sha256: sha256("abc") },
    });
    expect(fs.readdirSync(uploadsDir("s1"))).toEqual(["tool.bin"]);
    expect(fs.readdirSync(outside)).toEqual(["far.txt"]);
    expect(kinds(a.ch, "composer_rejected")).toEqual([
      expect.objectContaining({ requestId: "r1", reason: UPLOAD_FAILED_TEXT }),
    ]);
  });

  it("does not write through a hard link left in the scratch uploads/", async () => {
    const f = filesChat();
    const a = await f.attach(alice, "s1");
    fs.mkdirSync(uploadsDir("s1"), { recursive: true });
    fs.linkSync(path.join(ws, "notes.txt"), path.join(uploadsDir("s1"), "tool.bin"));
    f.audit.lines.length = 0;
    const received = await (f.chat as any).receiveAttachments(
      f.sessionOf("s1"),
      attachments().slice(2),
      a.id,
    );
    expect(received).toEqual({ ok: false, reason: UPLOAD_FAILED_TEXT });
    expect(fs.readFileSync(path.join(ws, "notes.txt"), "utf8")).toBe("notes");
    expect(f.audit.lines.map((l) => [l.op, l.result, l.reason])).toEqual([
      ["upload", "failed", "outside_scratch"],
    ]);
  });

  it("removes what it saved and refuses the send when an upload line cannot be written", async () => {
    const f = filesChat();
    const a = await f.attach(alice, "s1");
    f.audit.failing = true;
    const received = await (f.chat as any).receiveAttachments(
      f.sessionOf("s1"),
      attachments(),
      a.id,
    );
    expect(received).toEqual({ ok: false, reason: AUDIT_REFUSAL_TEXT });
    expect(fs.readdirSync(uploadsDir("s1"))).toEqual([]);
  });
});

describe("Restricted access: the record of the files a run made", () => {
  it("at agent_settled, writes the record of the scratch, the writable places and the workspace, its audit line, and shows the card to the faces of the session", async () => {
    const f = filesChat();
    const a = await f.attach(alice, "s1");
    const b = await f.attach(bob, "s1");
    const session = f.sessionOf("s1");
    await startSandbox("s1", session.sessionManager);
    const listen = f.subscriber(session);
    const connection = (f.chat as any).memberFaces.get(a.id).connectionId;
    const origin = {
      surfaceId: a.id as never,
      sessionId: "s1",
      member: { user: "alice", connectionId: connection },
    };
    runWithOrigin(origin, () => listen({ type: "agent_start" }));
    const scratch = policy.scratchDir("s1");
    fs.writeFileSync(path.join(scratch, "report.xlsx"), "made");
    fs.writeFileSync(path.join(ws, "out", "run.csv"), "w");
    fs.writeFileSync(path.join(ws, "rel.txt"), "rel");
    f.audit.lines.length = 0;
    runWithOrigin(origin, () => listen({ type: "agent_settled", aborted: false }));
    await f.scanned(session);
    const records = session.sessionManager.entries.filter((e) => e.customType === FILES_TYPE);
    expect(records).toHaveLength(1);
    const rows = (records[0]!.data as { rows: { path: string; place: string; change: string }[] })
      .rows;
    // The first scan of this load has no snapshot to compare with: a new file is "written".
    expect(rows.map((r) => [r.place, r.change, path.basename(r.path)])).toEqual([
      ["scratch", "written", "report.xlsx"],
      ["writable", "written", "run.csv"],
      ["workspace", "written", "rel.txt"],
    ]);
    expect(f.audit.lines).toEqual([
      {
        connection,
        user: "alice",
        session: "s1",
        op: "system_write",
        detail: {
          what: "browser_access_files",
          entry: records[0]!.id,
          scratch: 1,
          descendant: 0,
          writable: 1,
          workspace: 1,
        },
      },
    ]);
    for (const face of [a, b]) {
      const cards = kinds(face.ch, "files_card");
      expect(cards).toHaveLength(1);
      expect((cards[0]!.item as { rows: unknown[] }).rows).toHaveLength(3);
    }
  });

  it("writes nothing for a run that changed nothing, and lists a file again only when it changes", async () => {
    const f = filesChat();
    const a = await f.attach(alice, "s1");
    const session = f.sessionOf("s1");
    await startSandbox("s1", session.sessionManager);
    const listen = f.subscriber(session);
    const scratch = policy.scratchDir("s1");
    fs.writeFileSync(path.join(scratch, "a.txt"), "1");
    listen({ type: "agent_start" });
    listen({ type: "agent_settled", aborted: false });
    await f.scanned(session);
    const before = session.sessionManager.entries.length;
    const lines = f.audit.lines.length;
    listen({ type: "agent_start" });
    listen({ type: "agent_settled", aborted: false });
    await f.scanned(session);
    expect(session.sessionManager.entries.length).toBe(before);
    expect(f.audit.lines.length).toBe(lines);
    expect(kinds(a.ch, "files_card")).toHaveLength(1);
    fs.writeFileSync(path.join(scratch, "a.txt"), "12");
    listen({ type: "agent_start" });
    listen({ type: "agent_settled", aborted: false });
    await f.scanned(session);
    const last = session.sessionManager.entries.at(-1)!;
    expect((last.data as { rows: { change: string }[] }).rows.map((r) => r.change)).toEqual([
      "modified",
    ]);
  });

  it("writes a record that only says where the scan stopped, and scans after an aborted run as after any other", async () => {
    const f = filesChat();
    const session = f.sessionOf("s1");
    await startSandbox("s1", session.sessionManager);
    const listen = f.subscriber(session);
    // Deeper than the scan goes, with no file: the workspace place is cut, and there is no row.
    fs.mkdirSync(path.join(ws, ...Array.from({ length: 14 }, (_, i) => `d${i}`)), {
      recursive: true,
    });
    listen({ type: "agent_start" });
    listen({ type: "agent_settled", aborted: true });
    await f.scanned(session);
    const record = session.sessionManager.entries.at(-1)!;
    expect(record.customType).toBe(FILES_TYPE);
    expect(record.data).toMatchObject({
      rows: [],
      cuts: [{ place: "workspace", omittedRows: 0, stopped: "depth" }],
    });
    expect(f.audit.lines.at(-1)).toMatchObject({
      op: "system_write",
      detail: { what: "browser_access_files", entry: record.id, workspace: 0 },
    });
  });

  it("on the first scan of a loaded session, lists the scratch files newer than the session's last record", async () => {
    const f = filesChat();
    const scratch = policy.scratchDir("s1");
    const old = path.join(scratch, "old.txt");
    fs.writeFileSync(old, "old");
    // Older than the last record, newer than the session's creation (the header, a minute ago).
    const lastScan = Date.now() - 30_000;
    fs.utimesSync(old, new Date(lastScan - 15_000), new Date(lastScan - 15_000));
    fs.writeFileSync(path.join(scratch, "made-while-away.txt"), "new");
    const session = f.sessionOf("s1", [
      {
        type: "custom",
        id: "e1",
        customType: FILES_TYPE,
        timestamp: new Date(lastScan).toISOString(),
        data: { version: 1, scannedAt: lastScan, rows: [], cuts: [] },
      },
    ]);
    await startSandbox("s1", session.sessionManager);
    const listen = f.subscriber(session);
    // The host did not see the run begin: the shared places are not scanned.
    fs.writeFileSync(path.join(ws, "rel.txt"), "rel");
    listen({ type: "agent_settled", aborted: false });
    await f.scanned(session);
    const record = session.sessionManager.entries.at(-1)!;
    expect(
      (record.data as { rows: { path: string; change: string }[] }).rows.map((r) => [
        path.basename(r.path),
        r.change,
      ]),
    ).toEqual([["made-while-away.txt", "written"]]);
    expect(record.data).not.toHaveProperty("runStartedAt");
  });

  it("shows a file uploaded for the run as uploaded, and leaves out what the session cannot read", async () => {
    const f = filesChat();
    const a = await f.attach(alice, "s1");
    const session = f.sessionOf("s1");
    const compiled = compileAccessRoot(ws, {
      version: ACCESS_RULES_VERSION,
      rules: [{ path: "secret", access: "none" }],
    });
    if (!compiled.ok) throw new Error(compiled.reason);
    await startSandbox("s1", session.sessionManager, [compiled.root]);
    const listen = f.subscriber(session);
    await (f.chat as any).receiveAttachments(session, attachments().slice(2), a.id);
    listen({ type: "agent_start" });
    fs.writeFileSync(path.join(ws, "secret", "s.txt"), "secret");
    fs.writeFileSync(path.join(ws, "seen.txt"), "seen");
    listen({ type: "agent_settled", aborted: false });
    await f.scanned(session);
    const record = session.sessionManager.entries.at(-1)!;
    expect(
      (record.data as { rows: { path: string; change: string }[] }).rows.map((r) => [
        path.basename(r.path),
        r.change,
      ]),
    ).toEqual([
      ["tool.bin", "uploaded"],
      ["seen.txt", "written"],
    ]);
  });
});

describe("Restricted access: a prompt waits for the scan after the last run", () => {
  it("starts a prompt sent while the scan runs after the scan, with the record before the new message; a second send is refused meanwhile", async () => {
    const f = filesChat();
    await f.attach(alice, "s1");
    const session = f.sessionOf("s1");
    await startSandbox("s1", session.sessionManager);
    session.prompt.mockImplementation(async (text: string) => {
      session.sessionManager.appendUser(text);
    });
    const listen = f.subscriber(session);
    let release!: () => void;
    gate.hold = new Promise<void>((resolve) => (release = resolve));
    listen({ type: "agent_start" });
    fs.writeFileSync(path.join(policy.scratchDir("s1"), "a.txt"), "a");
    listen({ type: "agent_settled", aborted: false });
    const prompted = (f.chat as any).promptTracked(session, "next message");
    await settle(30);
    expect(session.prompt).not.toHaveBeenCalled();
    expect((f.chat as any).refusePromptInFlight(session)).toBe(true);
    release();
    await prompted;
    expect(session.prompt).toHaveBeenCalledTimes(1);
    expect(session.sessionManager.entries.map((e) => e.customType ?? e.message?.role)).toEqual([
      FILES_TYPE,
      "user",
    ]);
  });

  it("starts a prompt at once when no scan runs, and waits for a scan at most its time limit", async () => {
    const f = filesChat();
    const session = f.sessionOf("s1");
    await startSandbox("s1", session.sessionManager);
    expect((f.chat as any).beforePrompt(session)).toBeUndefined();
    const listen = f.subscriber(session);
    gate.hold = new Promise<void>(() => {});
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    listen({ type: "agent_start" });
    listen({ type: "agent_settled", aborted: false });
    let waited = false;
    const waiting = (f.chat as any).beforePrompt(session).then(() => (waited = true));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(waited).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await waiting;
    expect(waited).toBe(true);
  });
});

describe("Restricted access: a member's download", () => {
  async function downloads() {
    const f = filesChat();
    const a = await f.attach(alice, "s1");
    const b = await f.attach(bob, "s1");
    await f.attach(carol, "s2");
    const session = f.sessionOf("s1");
    await startSandbox("s1", session.sessionManager);
    const scratch = policy.scratchDir("s1");
    fs.writeFileSync(path.join(scratch, "a.txt"), "scratch file");
    fs.writeFileSync(path.join(policy.scratchDir("other"), "x.txt"), "other");
    fs.writeFileSync(path.join(ws, "hard-source.txt"), "hard");
    fs.linkSync(path.join(ws, "hard-source.txt"), path.join(ws, "hard.txt"));
    f.audit.lines.length = 0;
    const get = (who: Member, requested: string, sessionId = "s1") =>
      f.chat.memberDownload(who, sessionId, requested);
    return { f, a, b, scratch, get };
  }

  it("gives a file of the session to the members whose connection shows it, a viewer too, and writes its line with what the server opened", async () => {
    const { f, scratch, get } = await downloads();
    const file = path.join(scratch, "a.txt");
    const answer = await get(alice, file);
    const stat = fs.statSync(file);
    expect(answer).toMatchObject({ ok: true, path: file, dev: stat.dev, ino: stat.ino });
    if (!answer.ok) throw new Error("refused");
    expect(f.audit.lines).toEqual([]);
    expect(await answer.record({ result: "ok", size: 12 })).toBeUndefined();
    const viewer = await get(bob, "notes.txt");
    expect(viewer).toMatchObject({ ok: true, path: path.join(ws, "notes.txt") });
    if (!viewer.ok) throw new Error("refused");
    expect(await viewer.record({ result: "ok", size: 5 })).toBeUndefined();
    expect(f.audit.lines).toEqual([
      {
        user: "alice",
        origin: "https://members.example",
        session: "s1",
        op: "download",
        detail: { path: file, size: 12 },
      },
      {
        user: "bob",
        origin: "https://members.example",
        session: "s1",
        op: "download",
        detail: { path: path.join(ws, "notes.txt"), size: 5 },
      },
    ]);
  });

  it("refuses, with its line written first, what no connection of that member shows, a view of the VS Code history, and paths the session may not give", async () => {
    const { f, scratch, get } = await downloads();
    (f.chat as any).historyViews.set("v1", { original: "x", snapshot: "y" });
    f.sessionOf("v1");
    await f.attach(alice, "v1");
    f.audit.lines.length = 0;
    const cases: [Member, string, string, number, string, string | null][] = [
      [carol, "s1", path.join(scratch, "a.txt"), 403, "not_shown", null],
      [member("dave"), "s1", path.join(scratch, "a.txt"), 403, "not_shown", null],
      [alice, "v1", path.join(ws, "notes.txt"), 403, "history_view", null],
      [alice, "s1", path.join(outside, "far.txt"), 403, "outside_read_roots", "far"],
      [alice, "s1", path.join(ws, ".pi", "mcp.json"), 403, "closed", "mcp"],
      [
        alice,
        "s1",
        path.join(policy.scratchDir("other"), "x.txt"),
        403,
        "outside_read_roots",
        "other",
      ],
      [alice, "s1", path.join(ws, "hard.txt"), 403, "hard_link", "hard"],
      [alice, "s1", path.join(scratch, "missing.txt"), 404, "not_found", "missing"],
      [alice, "s1", path.join(ws, "out"), 404, "not_a_file", "out"],
    ];
    for (const [who, sessionId, requested, status, reason, judged] of cases) {
      const before = f.audit.lines.length;
      const answer = await get(who, requested, sessionId);
      expect(answer, reason).toEqual({
        ok: false,
        status,
        ...(reason === "not_shown" ? { message: DOWNLOAD_NOT_SHOWN_TEXT } : {}),
      });
      expect(f.audit.lines.slice(before), reason).toEqual([
        {
          user: who.user,
          origin: "https://members.example",
          session: sessionId,
          op: "download",
          result: "refused",
          reason,
          detail: { path: judged === null ? null : requested, size: null },
        },
      ]);
    }
  });

  it("refuses a session whose read policy is not published, and what the server found replaced or could not open", async () => {
    const { f, scratch, get } = await downloads();
    await f.attach(alice, "s3");
    f.sessionOf("s3");
    f.audit.lines.length = 0;
    expect(await get(alice, "a.txt", "s3")).toEqual({ ok: false, status: 403 });
    const answer = await get(alice, path.join(scratch, "a.txt"));
    if (!answer.ok) throw new Error("refused");
    expect(await answer.record({ result: "replaced" })).toBeUndefined();
    expect(await answer.record({ result: "unopened" })).toBeUndefined();
    expect(f.audit.lines.map((l) => [l.op, l.result, l.reason])).toEqual([
      ["download", "refused", "no_read_policy"],
      ["download", "refused", "replaced"],
      ["download", "failed", "unopened"],
    ]);
  });

  it("refuses a file when its line cannot be written", async () => {
    const { f, scratch, get } = await downloads();
    const answer = await get(alice, path.join(scratch, "a.txt"));
    if (!answer.ok) throw new Error("refused");
    f.audit.failing = true;
    expect(await answer.record({ result: "ok", size: 12 })).toEqual({
      ok: false,
      status: 403,
      message: AUDIT_REFUSAL_TEXT,
    });
  });
});
