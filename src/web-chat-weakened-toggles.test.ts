import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePiStudioRoot } from "./pi-studio-root.ts";
import { WebChat, type WebFaceChannel } from "./web-chat.ts";
import { WebConfig } from "./web-config.ts";

const root = resolvePiStudioRoot(createRequire(import.meta.url).resolve);
const storage = path.join(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
  "tmp",
  "never-written",
);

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

describe("WebChat.maybeWarnWeakenedToggles", () => {
  let dir: string;
  let userSettingsPath: string;
  let workspaceSettingsPath: string;
  let config: WebConfig;
  let mtimeBump = 0;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "web-weakened-toggles-"));
    userSettingsPath = path.join(dir, "user-settings.json");
    const cwd = path.join(dir, "ws");
    workspaceSettingsPath = path.join(cwd, ".vscode", "settings.json");
    fs.mkdirSync(path.join(cwd, ".vscode"), { recursive: true });
    config = new WebConfig({
      packageJsonPath: path.join(root, "package.json"),
      userSettingsPath,
      cwd,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function write(file: string, values: Record<string, unknown>): void {
    fs.writeFileSync(file, JSON.stringify(values));
    mtimeBump += 5_000;
    const later = new Date(Date.now() + mtimeBump);
    fs.utimesSync(file, later, later);
  }

  function attachedChat(withConfig = true) {
    const chat = new WebChat({
      extensionPath: root,
      globalStoragePath: storage,
      ...(withConfig ? { config } : {}),
    });
    const face = fakeChannel();
    chat.attachFace(face.channel);
    return { chat, warn: () => (chat as any).maybeWarnWeakenedToggles() as void, face };
  }

  it("tells the page once about the settings the workspace sets against the user's, and not again for the same set", () => {
    write(userSettingsPath, { "pi.permissionGate.enabled": true });
    write(workspaceSettingsPath, { "pi.permissionGate.enabled": false, "pi.mcp.enabled": true });
    const { warn, face } = attachedChat();

    warn();
    warn();

    const texts = face.notices();
    expect(texts).toHaveLength(1);
    expect(texts[0]).toContain("pi.permissionGate.enabled is off here (your setting: on)");
    expect(texts[0]).toContain("pi.mcp.enabled is on here (your setting: off)");
  });

  it("sends nothing when no workspace value works against the user's", () => {
    const { warn, face } = attachedChat();
    warn();
    expect(face.notices()).toEqual([]);
  });

  it("sends nothing when the workspace only switches a guard on or leaves a capability off", () => {
    write(userSettingsPath, { "pi.mcp.enabled": false });
    write(workspaceSettingsPath, { "pi.permissionGate.enabled": true, "pi.mcp.enabled": false });
    const { warn, face } = attachedChat();
    warn();
    expect(face.notices()).toEqual([]);
  });

  it("tells the page again when the set of settings changes", () => {
    write(userSettingsPath, { "pi.permissionGate.enabled": true });
    write(workspaceSettingsPath, { "pi.permissionGate.enabled": false });
    const { warn, face } = attachedChat();
    warn();
    write(workspaceSettingsPath, {
      "pi.permissionGate.enabled": false,
      "pi.codemode.enabled": true,
    });
    warn();

    const texts = face.notices();
    expect(texts).toHaveLength(2);
    expect(texts[0]).not.toContain("pi.codemode.enabled");
    expect(texts[1]).toContain("pi.codemode.enabled is on here (your setting: off)");
  });

  it("goes to the console when no page is attached, without throwing", () => {
    write(workspaceSettingsPath, { "pi.mcp.enabled": true });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const chat = new WebChat({ extensionPath: root, globalStoragePath: storage, config });
    expect(() => (chat as any).maybeWarnWeakenedToggles()).not.toThrow();
    expect(log).toHaveBeenCalledTimes(1);
    expect(String(log.mock.calls[0]![0])).toContain("pi.mcp.enabled is on here");
  });

  it("does not throw when the settings cannot be read, and says so on the console", () => {
    vi.spyOn(config, "inspect").mockImplementation(() => {
      throw new Error("unreadable");
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { warn: check, face } = attachedChat();
    expect(check).not.toThrow();
    expect(face.notices()).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toContain("unreadable");
  });

  it("sends nothing and does not throw when the chat was built without a config", () => {
    const { warn, face } = attachedChat(false);
    expect(warn).not.toThrow();
    expect(face.notices()).toEqual([]);
  });

  it("is reached from the services rebuild, which the first page's init and /reload both run", async () => {
    write(workspaceSettingsPath, { "pi.mcp.enabled": true });
    const { chat, face } = attachedChat();
    vi.spyOn(chat as any, "refreshServicesConfig").mockResolvedValue({});
    vi.spyOn(chat as any, "maybeWarnUntrustedProject").mockImplementation(() => {});

    await (chat as any).rebuildSessionServices();

    expect(face.notices()).toHaveLength(1);
    expect(face.notices()[0]).toContain("pi.mcp.enabled is on here (your setting: off)");
  });
});
