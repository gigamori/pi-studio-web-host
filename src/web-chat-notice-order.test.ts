import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createSessionExtUiCache } from "pi-studio/src/ui-routing.ts";
import { resolvePiStudioRoot } from "./pi-studio-root.ts";
import { WebChat, type WebFaceChannel } from "./web-chat.ts";
import { WebConfig } from "./web-config.ts";

// test-setup.ts clears PI_CODING_AGENT_DIR, so the real trust store would be read. The folder is
// untrusted and holds project resources, which makes the untrusted-folder warning fire.
vi.mock("pi-studio/src/project-trust.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("pi-studio/src/project-trust.ts")>()),
  getProjectTrust: () => false,
  hasGatedProjectResources: () => true,
}));

const root = resolvePiStudioRoot(createRequire(import.meta.url).resolve);
const storage = path.join(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  "tmp",
  "never-written",
);

const UNTRUSTED = "This folder is not trusted";
const WEAKENED = "pi.permissionGate.enabled is off here (your setting: on)";

type Sent = { kind: string; text?: string };

type FakeChannel = WebFaceChannel & {
  sent: Sent[];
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

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** The page's two rules for what it shows: `history` replaces the conversation, `notice` adds to it. */
function survivingNotices(sent: Sent[]): string[] {
  let shown: string[] = [];
  for (const m of sent) {
    if (m.kind === "history") shown = [];
    else if (m.kind === "notice") shown.push(m.text ?? "");
  }
  return shown;
}

function noticeIndexes(sent: Sent[], fragment: string): number[] {
  const found: number[] = [];
  sent.forEach((m, i) => {
    if (m.kind === "notice" && (m.text ?? "").includes(fragment)) found.push(i);
  });
  return found;
}

function historyIndexes(sent: Sent[]): number[] {
  const found: number[] = [];
  sent.forEach((m, i) => {
    if (m.kind === "history") found.push(i);
  });
  return found;
}

describe("WebChat warnings of the services build, against the page's history", () => {
  let dir: string;
  let cwd: string;
  let userSettingsPath: string;
  let workspaceSettingsPath: string;
  let config: WebConfig;
  let mtimeBump = 0;
  let chats: WebChat[];
  let log: ReturnType<typeof vi.spyOn>;
  let error: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "web-notice-order-"));
    userSettingsPath = path.join(dir, "user-settings.json");
    cwd = path.join(dir, "ws");
    workspaceSettingsPath = path.join(cwd, ".vscode", "settings.json");
    fs.mkdirSync(path.join(cwd, ".vscode"), { recursive: true });
    config = new WebConfig({
      packageJsonPath: path.join(root, "package.json"),
      userSettingsPath,
      cwd,
    });
    chats = [];
    log = vi.spyOn(console, "log").mockImplementation(() => {});
    error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    for (const c of chats) (c as any).cancelGrace();
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(file: string, values: Record<string, unknown>): void {
    fs.writeFileSync(file, JSON.stringify(values));
    mtimeBump += 5_000;
    const later = new Date(Date.now() + mtimeBump);
    fs.utimesSync(file, later, later);
  }

  /**
   * A chat whose first `ensureSession` builds as `_doEnsureSession` does: the two warning hooks,
   * then a `history` of its own. `handleInit` then sends the second `history`. `gate` holds that
   * first build until it is resolved.
   */
  function newChat(gate?: Promise<void>): WebChat {
    const c = new WebChat({ extensionPath: root, globalStoragePath: storage, config });
    const raw = c as any;
    raw.sessionCwd = cwd;
    raw.sessionTabRegistry._activeSessionId = "session-A";
    raw.sessionTabRegistry.sessionRegistry.set("session-A", {
      sessionId: "session-A",
      uiCache: createSessionExtUiCache(),
    });
    vi.spyOn(raw.sessionTabRegistry, "disposeAll").mockResolvedValue(undefined);
    vi.spyOn(raw.sessionTabRegistry, "pushTabs").mockImplementation(() => {});
    raw.projectSelector.loadProjectIndex = vi.fn().mockResolvedValue(undefined);
    raw.projectSelector.restoreProjectFromState = vi.fn();
    for (const m of ["pushState", "pushSystemPrompt", "pushCommandList", "pushUiConfig"]) {
      vi.spyOn(raw, m).mockImplementation(() => {});
    }
    vi.spyOn(raw, "pushMessages").mockImplementation((target: unknown) =>
      raw.postEvent(target, { kind: "history", data: [], entryIds: [] }),
    );
    let built = false;
    vi.spyOn(raw, "ensureSession").mockImplementation(async () => {
      if (built) return;
      built = true;
      if (gate) await gate;
      raw.maybeWarnUntrustedProject(cwd);
      raw.maybeWarnWeakenedToggles();
      raw.pushMessages({ to: "session", sessionId: "session-A" });
    });
    chats.push(c);
    return c;
  }

  it("U1: both warnings of the first init come after its last history and stay in the page", async () => {
    write(userSettingsPath, { "pi.permissionGate.enabled": true });
    write(workspaceSettingsPath, { "pi.permissionGate.enabled": false });
    const c = newChat();
    const ch = fakeChannel();
    c.attachFace(ch);

    ch.deliver({ kind: "init" });
    await settle();

    expect(noticeIndexes(ch.sent, UNTRUSTED)).toHaveLength(1);
    expect(noticeIndexes(ch.sent, WEAKENED)).toHaveLength(1);
    const histories = historyIndexes(ch.sent);
    expect(histories).toHaveLength(2);
    const lastHistory = histories[histories.length - 1]!;
    expect(noticeIndexes(ch.sent, UNTRUSTED)[0]).toBeGreaterThan(lastHistory);
    expect(noticeIndexes(ch.sent, WEAKENED)[0]).toBeGreaterThan(lastHistory);
    const shown = survivingNotices(ch.sent);
    expect(shown).toHaveLength(2);
    expect(shown[0]).toContain(UNTRUSTED);
    expect(shown[1]).toContain(WEAKENED);
  });

  it("U2: the warning of a /reload that picks up a new set of settings comes after the rebuilt history and stays", async () => {
    write(userSettingsPath, { "pi.permissionGate.enabled": true });
    const c = newChat();
    const raw = c as any;
    const ch = fakeChannel();
    c.attachFace(ch);
    ch.deliver({ kind: "init" });
    await settle();
    expect(noticeIndexes(ch.sent, WEAKENED)).toEqual([]);

    write(workspaceSettingsPath, { "pi.permissionGate.enabled": false });
    vi.spyOn(raw, "refreshServicesConfig").mockResolvedValue({});
    vi.spyOn(raw, "reloadSessionNow").mockImplementation(async (sessionId: unknown) => {
      await raw.rebuildSessionServices();
      raw.pushMessages({ to: "session", sessionId });
      raw.notifyFaces("info", "Session reloaded");
    });
    const mark = ch.sent.length;
    ch.deliver({ kind: "reload" });
    await settle();

    const afterReload = ch.sent.slice(mark);
    expect(noticeIndexes(afterReload, WEAKENED)).toHaveLength(1);
    expect(noticeIndexes(afterReload, "Session reloaded")).toHaveLength(1);
    const histories = historyIndexes(afterReload);
    expect(histories.length).toBeGreaterThanOrEqual(1);
    const lastHistory = histories[histories.length - 1]!;
    expect(noticeIndexes(afterReload, WEAKENED)[0]).toBeGreaterThan(lastHistory);
    const shown = survivingNotices(ch.sent);
    expect(shown.some((t) => t.includes(WEAKENED))).toBe(true);
    expect(shown).toContain("Session reloaded");
  });

  it("U3: when the page is replaced during the build, the warnings go to the new page once it has run init", async () => {
    write(userSettingsPath, { "pi.permissionGate.enabled": true });
    write(workspaceSettingsPath, { "pi.permissionGate.enabled": false });
    const build = deferred();
    const c = newChat(build.promise);
    const first = fakeChannel();
    c.attachFace(first);
    first.deliver({ kind: "init" });
    await settle();
    const second = fakeChannel();
    c.attachFace(second);
    expect(first.closed?.code).toBe(4001);

    build.resolve();
    await settle();

    expect(noticeIndexes(second.sent, UNTRUSTED)).toEqual([]);
    expect(noticeIndexes(second.sent, WEAKENED)).toEqual([]);
    second.deliver({ kind: "init" });
    await settle();

    const histories = historyIndexes(second.sent);
    expect(histories.length).toBeGreaterThanOrEqual(1);
    const lastHistory = histories[histories.length - 1]!;
    expect(noticeIndexes(second.sent, UNTRUSTED)).toHaveLength(1);
    expect(noticeIndexes(second.sent, WEAKENED)).toHaveLength(1);
    expect(noticeIndexes(second.sent, UNTRUSTED)[0]).toBeGreaterThan(lastHistory);
    expect(noticeIndexes(second.sent, WEAKENED)[0]).toBeGreaterThan(lastHistory);
    const shown = survivingNotices(second.sent);
    expect(shown).toHaveLength(2);
    expect(noticeIndexes(first.sent, UNTRUSTED)).toEqual([]);
    expect(noticeIndexes(first.sent, WEAKENED)).toEqual([]);
  });

  it("U4: when the build ends with no page attached, the warnings go to the console once each and nowhere else", async () => {
    write(userSettingsPath, { "pi.permissionGate.enabled": true });
    write(workspaceSettingsPath, { "pi.permissionGate.enabled": false });
    const build = deferred();
    const c = newChat(build.promise);
    const ch = fakeChannel();
    c.attachFace(ch);
    ch.deliver({ kind: "init" });
    await settle();
    ch.drop();

    build.resolve();
    await settle();

    const logged = log.mock.calls.map((call: unknown[]) => String(call[0]));
    expect(logged.filter((l: string) => l.includes(UNTRUSTED))).toHaveLength(1);
    expect(logged.filter((l: string) => l.includes(WEAKENED))).toHaveLength(1);
    expect(noticeIndexes(ch.sent, UNTRUSTED)).toEqual([]);
    expect(noticeIndexes(ch.sent, WEAKENED)).toEqual([]);
    expect(error).not.toHaveBeenCalled();
  });
});
