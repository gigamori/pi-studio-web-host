import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { registerPlatform } from "pi-studio/src/core/platform.ts";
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

const SECRETS_NONE = { version: 1, rules: [{ path: "secrets", access: "none" }] };
const DOCS_NONE = { version: 1, rules: [{ path: "docs", access: "none" }] };

let dir: string;
let cwd: string;

function fakeChannel() {
  const sent: unknown[] = [];
  const channel: WebFaceChannel = {
    send: (text) => sent.push(JSON.parse(text)),
    close: () => {},
    onMessage: () => {},
    onClose: () => {},
  };
  const notices = () =>
    sent
      .filter(
        (m): m is { kind: "notice"; text: string } => (m as { kind?: string }).kind === "notice",
      )
      .map((m) => m.text);
  return { channel, notices };
}

function writeRules(content: unknown): void {
  fs.mkdirSync(path.join(cwd, ".pi"), { recursive: true });
  fs.writeFileSync(path.join(cwd, ".pi", "access-rules.yaml"), JSON.stringify(content));
}

interface Chat {
  refreshAccessRules(): Promise<void>;
  rebuildSessionServices(): Promise<void>;
  maybeWarnAccessRulesGaps(): void;
  accessRules: { effectiveRoots(): ReadonlyArray<{ file: unknown }> };
}

function attachedChat() {
  const chat = new WebChat({ extensionPath: root, globalStoragePath: storage });
  const face = fakeChannel();
  chat.attachFace(face.channel);
  return { chat: chat as unknown as Chat, face };
}

beforeAll(() => {
  dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "web-access-rules-")));
  cwd = path.join(dir, "ws");
  fs.mkdirSync(cwd, { recursive: true });
  const config = new WebConfig({
    packageJsonPath: path.join(root, "package.json"),
    userSettingsPath: undefined,
    cwd,
  });
  registerPlatform(
    createWebPlatform({ config, cwd, extensionPath: root, globalStoragePath: storage }),
  );
});

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(path.join(cwd, ".pi"), { recursive: true, force: true });
  fs.rmSync(path.join(cwd, ".vscode"), { recursive: true, force: true });
  vi.restoreAllMocks();
});

let mtimeBump = 0;

function writeWorkspaceSettings(values: Record<string, unknown>): void {
  const file = path.join(cwd, ".vscode", "settings.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(values));
  mtimeBump += 5_000;
  const later = new Date(Date.now() + mtimeBump);
  fs.utimesSync(file, later, later);
}

describe("the access rules in the web host", () => {
  it("applies the rules file it reads first, and tells the page once", async () => {
    writeRules(SECRETS_NONE);
    const { chat, face } = attachedChat();

    await chat.refreshAccessRules();
    await chat.refreshAccessRules();

    expect(face.notices()).toHaveLength(1);
    expect(face.notices()[0]).toContain(`The access rules of ${cwd} apply`);
    expect(chat.accessRules.effectiveRoots()[0]!.file).toEqual(SECRETS_NONE);
  });

  it("keeps the rules it read before when the file changes, says so once, and offers no approval", async () => {
    writeRules(SECRETS_NONE);
    const { chat, face } = attachedChat();
    await chat.refreshAccessRules();
    writeRules(DOCS_NONE);

    await chat.refreshAccessRules();
    await chat.refreshAccessRules();

    expect(face.notices()).toHaveLength(2);
    expect(face.notices()[1]).toContain("changed after the web host read it");
    expect(face.notices()[1]).toContain("until it restarts");
    expect(face.notices()[1]).toContain("cannot approve");
    expect(chat.accessRules.effectiveRoots()[0]!.file).toEqual(SECRETS_NONE);
  });

  it("starts over with no approval kept from an earlier process", async () => {
    writeRules(SECRETS_NONE);
    await attachedChat().chat.refreshAccessRules();
    writeRules(DOCS_NONE);
    const { chat, face } = attachedChat();

    await chat.refreshAccessRules();

    expect(face.notices()).toHaveLength(1);
    expect(face.notices()[0]).toContain("apply");
    expect(chat.accessRules.effectiveRoots()[0]!.file).toEqual(DOCS_NONE);
  });

  it("is reached from the services rebuild, which the first page's init and /reload both run", async () => {
    writeRules(SECRETS_NONE);
    const { chat, face } = attachedChat();
    vi.spyOn(chat as any, "refreshServicesConfig").mockResolvedValue({});
    vi.spyOn(chat as any, "maybeWarnUntrustedProject").mockImplementation(() => {});
    vi.spyOn(chat as any, "maybeWarnWeakenedToggles").mockImplementation(() => {});
    vi.spyOn(chat as any, "maybeWarnAccessRulesGaps").mockImplementation(() => {});

    await chat.rebuildSessionServices();

    expect(face.notices()).toHaveLength(1);
    expect(face.notices()[0]).toContain("apply");
  });
});

const SANDBOX_OFF = "pi.workspaceSandbox.enabled is off";
const SHELL_REVIEW_OFF = "pi.workspaceSandbox.shellReview is off";

function rebuildingChat() {
  const attached = attachedChat();
  vi.spyOn(attached.chat as any, "refreshServicesConfig").mockResolvedValue({});
  vi.spyOn(attached.chat as any, "maybeWarnUntrustedProject").mockImplementation(() => {});
  vi.spyOn(attached.chat as any, "maybeWarnWeakenedToggles").mockImplementation(() => {});
  return attached;
}

describe("the warnings about access rules that cannot take effect, in the web host", () => {
  it("tells the page once, after the access rules check of the services rebuild, that the rules are not enforced while the Sandbox is off", async () => {
    writeRules(SECRETS_NONE);
    const { chat, face } = rebuildingChat();

    await chat.rebuildSessionServices();
    await chat.rebuildSessionServices();

    expect(face.notices()).toHaveLength(2);
    expect(face.notices()[0]).toContain("apply");
    expect(face.notices()[1]).toContain(SANDBOX_OFF);
    expect(face.notices()[1]).toContain(cwd);
  });

  it("tells the page once that the shell is not checked while Shell Review is off, and nothing with both on", async () => {
    writeRules(SECRETS_NONE);
    writeWorkspaceSettings({ "pi.workspaceSandbox.enabled": true });
    const { chat, face } = rebuildingChat();
    await chat.refreshAccessRules();

    chat.maybeWarnAccessRulesGaps();
    chat.maybeWarnAccessRulesGaps();
    writeWorkspaceSettings({
      "pi.workspaceSandbox.enabled": true,
      "pi.workspaceSandbox.shellReview": true,
    });
    chat.maybeWarnAccessRulesGaps();

    const warned = face.notices().filter((n) => n.includes(SHELL_REVIEW_OFF));
    expect(warned).toHaveLength(1);
    expect(face.notices().filter((n) => n.includes(SANDBOX_OFF))).toEqual([]);
  });

  it("tells the page once about a read-only folder with no scratch directory", async () => {
    writeRules({ version: 1, rules: [{ path: ".", access: "read" }] });
    writeWorkspaceSettings({
      "pi.workspaceSandbox.enabled": true,
      "pi.workspaceSandbox.shellReview": true,
    });
    const { chat, face } = rebuildingChat();

    await chat.rebuildSessionServices();
    await chat.rebuildSessionServices();

    const warned = face.notices().filter((n) => n.includes("name no scratch directory"));
    expect(warned).toHaveLength(1);
    expect(warned[0]).toContain(path.join(cwd, ".pi", "access-rules.yaml"));
  });

  it("says nothing when the folder has no rules file", async () => {
    const { chat, face } = rebuildingChat();

    await chat.rebuildSessionServices();

    expect(face.notices()).toEqual([]);
  });

  it("forgets a warning that no longer holds, and tells the page again when it comes back", async () => {
    writeRules(SECRETS_NONE);
    const { chat, face } = rebuildingChat();
    await chat.refreshAccessRules();

    chat.maybeWarnAccessRulesGaps();
    writeWorkspaceSettings({
      "pi.workspaceSandbox.enabled": true,
      "pi.workspaceSandbox.shellReview": true,
    });
    chat.maybeWarnAccessRulesGaps();
    writeWorkspaceSettings({});
    chat.maybeWarnAccessRulesGaps();

    expect(face.notices().filter((n) => n.includes(SANDBOX_OFF))).toHaveLength(2);
  });

  it("holds the warning until the operation that raised it ends and the page has run its init", async () => {
    writeRules(SECRETS_NONE);
    const chat = new WebChat({ extensionPath: root, globalStoragePath: storage });
    const face = fakeChannel();
    const id = chat.attachFace(face.channel);
    const raw = chat as any;
    vi.spyOn(raw, "refreshServicesConfig").mockResolvedValue({});
    vi.spyOn(raw, "maybeWarnUntrustedProject").mockImplementation(() => {});
    vi.spyOn(raw, "maybeWarnWeakenedToggles").mockImplementation(() => {});
    let duringOperation: string[] = [];

    await raw.holdWarnings(async () => {
      await raw.rebuildSessionServices();
      duringOperation = face.notices();
    });
    const beforeInit = face.notices();
    raw.initSettledFaces.add(id);
    raw.flushHeldWarnings();

    expect(duringOperation).toEqual([]);
    expect(beforeInit).toEqual([]);
    expect(face.notices().filter((n) => n.includes(SANDBOX_OFF))).toHaveLength(1);
  });
});
