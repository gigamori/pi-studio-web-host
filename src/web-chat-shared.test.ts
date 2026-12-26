import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { classifyCommandLabel } from "pi-studio/src/core/command-policy.ts";
import { registerPlatform } from "pi-studio/src/core/platform.ts";
import {
  createSharedHostPolicy,
  SHARED_HOST_CONFIG,
  type SharedHostPolicy,
} from "pi-studio/src/core/shared-host-policy.ts";
import type { CmdEntry } from "pi-studio/src/webview/protocol.ts";
import { resolvePiStudioRoot } from "./pi-studio-root.ts";
import { SHARED_WORKSPACE_ONLY_KEYS } from "./shared-host.ts";
import { WebChat, type WebFaceChannel } from "./web-chat.ts";
import { WebConfig } from "./web-config.ts";
import { createWebPlatform } from "./web-platform.ts";

const root = resolvePiStudioRoot(createRequire(import.meta.url).resolve);
const REFUSAL = "Browser Access では未対応: ";

type FakeChannel = WebFaceChannel & { sent: unknown[] };

function fakeChannel(): FakeChannel {
  const ch: FakeChannel = {
    sent: [],
    send: (text) => ch.sent.push(JSON.parse(text)),
    close: () => {},
    onMessage: () => {},
    onClose: () => {},
  };
  return ch;
}

function notices(ch: FakeChannel): string[] {
  return ch.sent
    .filter(
      (m): m is { kind: "notice"; text: string } => (m as { kind?: string }).kind === "notice",
    )
    .map((m) => m.text);
}

let tmp: string;
let policy: SharedHostPolicy;
let shared: WebChat;
let plain: WebChat;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "web-chat-shared-"));
  policy = createSharedHostPolicy(path.join(tmp, "shared"));
  const config = new WebConfig({
    packageJsonPath: path.join(root, "package.json"),
    userSettingsPath: undefined,
    cwd: root,
    fixed: SHARED_HOST_CONFIG,
    ownerSettingsOnly: { workspaceOnly: SHARED_WORKSPACE_ONLY_KEYS },
  });
  const storage = path.join(tmp, "global-storage");
  const platform = createWebPlatform({
    config,
    cwd: root,
    extensionPath: root,
    globalStoragePath: storage,
  });
  registerPlatform(platform);
  shared = new WebChat({
    extensionPath: root,
    globalStoragePath: storage,
    config,
    sharedHost: policy,
  });
  plain = new WebChat({ extensionPath: root, globalStoragePath: storage, config });
  platform.bindFaces(shared.faces());
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Stands for the SDK lookup of the session behind a face: these invocation names are extensions'. */
function withExtensions(chat: WebChat, names: readonly string[]): void {
  vi.spyOn(chat as any, "isExtensionCommand").mockImplementation((text: unknown) => {
    const line = String(text).replace(/^[ \t\u3000]+/, "");
    if (!line.startsWith("/")) return false;
    const end = line.indexOf(" ");
    return names.includes(end < 0 ? line.slice(1) : line.slice(1, end));
  });
}

describe("a shared WebChat", () => {
  it("hands the policy to ChatCore and not to a plain host", () => {
    expect((shared as any).sharedHost).toBe(policy);
    expect((plain as any).sharedHost).toBeUndefined();
  });

  describe("typed lines (submitAllowed)", () => {
    const refusedLines = [
      "/share",
      "/progress",
      "/progress 3",
      "/pj-rules",
      "/skill:progress",
      "/skill:pj-rules",
      "/kanban",
      "/Kanban",
      "  /progress",
      // The web host's own list: refused in both modes.
      "/fork",
      "/tree",
      "/export",
      "/import",
      "/trust",
      "/sessions",
      "/auth",
      "/login",
      "/logout",
      "/tools",
      "/providers",
      "/debug",
      "/checkpoint",
      "/settings",
      "/hotkeys",
      "! ls",
      "!! ls",
    ];
    const allowedLines = [
      "/new",
      "/resume",
      "/compact",
      "/session",
      "/name",
      "/name Work",
      "/reload",
      "/copy",
      "/help",
      "/model",
      "/models",
      "/thinking",
      "/skill:review",
      "hello there",
      "please do not run /progress",
    ];

    it.each(refusedLines)("refuses %j", (line) => {
      expect((shared as any).submitAllowed(line, "web-face")).toBe(false);
    });

    it.each(allowedLines)("allows %j", (line) => {
      expect((shared as any).submitAllowed(line, "web-face")).toBe(true);
    });

    it("refuses a line the SDK lookup says an extension registered, plain or with arguments", () => {
      const c = new WebChat({
        extensionPath: root,
        globalStoragePath: path.join(tmp, "g"),
        sharedHost: policy,
      });
      withExtensions(c, ["handoff", "dup:1"]);
      expect((c as any).submitAllowed("/handoff", "f")).toBe(false);
      expect((c as any).submitAllowed("/handoff now", "f")).toBe(false);
      expect((c as any).submitAllowed("/dup:1", "f")).toBe(false);
      expect((c as any).submitAllowed("/dup:2", "f")).toBe(true);
    });

    it("refuses an allowed built-in's name when an extension registered it too (a collision)", () => {
      const c = new WebChat({
        extensionPath: root,
        globalStoragePath: path.join(tmp, "g"),
        sharedHost: policy,
      });
      withExtensions(c, ["help", "session"]);
      expect((c as any).submitAllowed("/help", "f")).toBe(false);
      expect((c as any).submitAllowed("/session", "f")).toBe(false);
      expect((c as any).submitAllowed("/compact", "f")).toBe(true);
    });

    it("is the control: a plain host lets the shared names and an extension command through", () => {
      withExtensions(plain, ["handoff"]);
      expect((plain as any).submitAllowed("/progress", "f")).toBe(true);
      expect((plain as any).submitAllowed("/skill:pj-rules", "f")).toBe(true);
      expect((plain as any).submitAllowed("/kanban", "f")).toBe(true);
      expect((plain as any).submitAllowed("/handoff", "f")).toBe(true);
      // Its own list still applies.
      expect((plain as any).submitAllowed("/fork", "f")).toBe(false);
    });
  });

  describe("command labels (execCommandAllowed)", () => {
    const allowed = (chat: WebChat, label: string) =>
      (chat as any).execCommandAllowed(classifyCommandLabel(label), "web-face") as boolean;

    it.each([
      "/share",
      "/progress",
      "/pj-rules",
      "/skill:progress",
      "/skill:pj-rules",
      "/kanban",
      "/progress x",
      "/fork",
      "/settings",
      "/bash ls",
      "/checkpoint",
    ])("refuses the label %j", (label) => {
      expect(allowed(shared, label)).toBe(false);
    });

    it.each([
      "/new",
      "/compact",
      "/session",
      "/copy",
      "/resume",
      "/reload",
      "/help",
      "/model",
      "/model x",
      "/models",
      "/name",
      "/name X",
      "/thinking",
      "/thinking low",
      "/skill:review",
    ])("allows the label %j", (label) => {
      expect(allowed(shared, label)).toBe(true);
    });

    it("refuses the label of an extension command", () => {
      const c = new WebChat({
        extensionPath: root,
        globalStoragePath: path.join(tmp, "g"),
        sharedHost: policy,
      });
      withExtensions(c, ["handoff"]);
      expect(allowed(c, "/handoff")).toBe(false);
      expect(allowed(c, "/handoff now")).toBe(false);
    });

    it("is the control: a plain host runs the taskflow labels", () => {
      expect(allowed(plain, "/progress")).toBe(true);
      expect(allowed(plain, "/kanban")).toBe(true);
    });
  });

  describe("on every entry a page has", () => {
    it.each(["/progress", "/pj-rules", "/skill:progress", "/skill:pj-rules", "/kanban", "/share"])(
      "tells the page %s is refused when it is typed",
      async (line) => {
        const ch = fakeChannel();
        const id = shared.attachFace(ch);
        const pushState = vi.spyOn(shared as any, "pushState").mockImplementation(() => {});
        await (shared as any).handleSubmit({ kind: "submit", text: line, origin: id });
        expect(notices(ch)).toEqual([`${REFUSAL}${line}`]);
        pushState.mockRestore();
      },
    );

    it.each(["/progress", "/pj-rules", "/skill:progress", "/skill:pj-rules", "/kanban", "/share"])(
      "tells the page %s is refused when it is picked from the menu",
      async (label) => {
        const ch = fakeChannel();
        const id = shared.attachFace(ch);
        await (shared as any).executeCommandByLabel(label, id);
        expect(notices(ch)).toEqual([`${REFUSAL}${label}`]);
      },
    );

    it.each(["/progress", "/pj-rules x", "/skill:progress", "/skill:pj-rules", "/Kanban"])(
      "refuses %j at the last check before a host prompt, whatever path sent it",
      async (text) => {
        const session = { sessionId: "s" } as any;
        await expect((shared as any).promptTracked(session, text)).rejects.toThrow(
          "unavailable in shared mode",
        );
        await expect((shared as any).promptTracked(session, text, { images: [] })).rejects.toThrow(
          "unavailable in shared mode",
        );
      },
    );
  });

  describe("the command menu (catalogFilter)", () => {
    const entry = (label: string, extra: Partial<CmdEntry> = {}): CmdEntry => ({
      label,
      description: "",
      category: "prompt",
      ...extra,
    });
    const entries = [
      entry("/new", { category: "built-in" }),
      entry("/fork", { category: "built-in" }),
      entry("/share", { category: "built-in" }),
      entry("/handoff", { isExtension: true }),
      entry("/kanban", { isExtension: true }),
      entry("/progress", { category: "skill" }),
      entry("/skill:pj-rules", { category: "skill" }),
      entry("/skill:review", { category: "skill" }),
    ];

    it("lists no extension command and no refused name", () => {
      expect((shared as any).catalogFilter(entries).map((e: CmdEntry) => e.label)).toEqual([
        "/new",
        "/skill:review",
      ]);
    });

    it("is the control: a plain host lists the extension commands and the taskflow names", () => {
      const labels = (plain as any).catalogFilter(entries).map((e: CmdEntry) => e.label);
      expect(labels).toEqual(
        expect.arrayContaining(["/new", "/handoff", "/kanban", "/progress", "/skill:pj-rules"]),
      );
      expect(labels).not.toContain("/fork");
    });
  });

  it("reads the fixed values through its config, which the sandbox and the gates ask", () => {
    const config = (shared as any).webConfig as WebConfig;
    expect(config.get("pi.workspaceSandbox.shellReview")).toBe(true);
    expect(config.get("pi.codemode.enabled")).toBe(false);
  });
});
