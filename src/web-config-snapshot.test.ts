import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { SHARED_HOST_CONFIG } from "pi-studio/src/core/shared-host-policy.ts";
import type { SettingsSnapshot } from "pi-studio/src/web-host-ipc.ts";
import { resolvePiStudioRoot } from "./pi-studio-root.ts";
import { SHARED_WORKSPACE_ONLY_KEYS } from "./shared-host.ts";
import { WebConfig } from "./web-config.ts";

const packageJsonPath = path.join(
  resolvePiStudioRoot(createRequire(import.meta.url).resolve),
  "package.json",
);

describe("WebConfig read from the extension's settings snapshot (Restricted access)", () => {
  let root: string;
  let cwd: string;
  let snapshot: SettingsSnapshot;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "web-config-snapshot-"));
    cwd = path.join(root, "ws");
    fs.mkdirSync(path.join(cwd, ".vscode"), { recursive: true });
    snapshot = {};
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const member = (): WebConfig =>
    new WebConfig({
      packageJsonPath,
      userSettingsPath: undefined,
      cwd,
      fixed: SHARED_HOST_CONFIG,
      ownerSettingsOnly: { workspaceOnly: SHARED_WORKSPACE_ONLY_KEYS },
      settings: () => snapshot,
    });

  it("takes the user's value over the default", () => {
    snapshot = { "pi.subagent.enabled": { defaultValue: true, globalValue: false } };
    expect(member().get("pi.subagent.enabled")).toBe(false);
  });

  it("does not let the workspace's value change a key, whatever its scope", () => {
    snapshot = {
      "pi.subagent.enabled": { globalValue: false, workspaceValue: true },
      "pi.workspaceSandbox.shellReviewEngine": { workspaceValue: "decider" },
      "pi.mcp.enabled": { workspaceValue: true },
    };
    const config = member();
    expect(config.get("pi.subagent.enabled")).toBe(false);
    expect(config.inspect("pi.subagent.enabled").workspaceValue).toBeUndefined();
    expect(config.get("pi.mcp.enabled")).not.toBe(true);
  });

  it("reads the two workspace-only keys from the workspace's value alone", () => {
    snapshot = {
      "pi.browserAccess.restricted.shareVsCodeHistory": { globalValue: true },
      "pi.browserAccess.restricted.auditDir": { globalValue: "C:/user", workspaceValue: "audit" },
    };
    const config = member();
    expect(config.get("pi.browserAccess.restricted.shareVsCodeHistory")).toBe(false);
    expect(config.get("pi.browserAccess.restricted.auditDir")).toBe("audit");
  });

  it("keeps the fixed values over the user's and the workspace's", () => {
    snapshot = Object.fromEntries(
      Object.keys(SHARED_HOST_CONFIG).map((key) => [
        key,
        { globalValue: "loose", workspaceValue: "loose" },
      ]),
    );
    const config = member();
    for (const [key, value] of Object.entries(SHARED_HOST_CONFIG)) {
      expect(config.get(key), key).toBe(value);
    }
  });

  it("reads neither settings file", () => {
    fs.writeFileSync(
      path.join(cwd, ".vscode", "settings.json"),
      JSON.stringify({ "pi.browserAccess.restricted.auditDir": "from-file" }),
    );
    expect(member().get("pi.browserAccess.restricted.auditDir")).toBe("");
  });

  it("follows a new snapshot at the next read", () => {
    const config = member();
    snapshot = { "pi.subagent.enabled": { globalValue: false } };
    expect(config.get("pi.subagent.enabled")).toBe(false);
    snapshot = { "pi.subagent.enabled": { globalValue: true } };
    expect(config.get("pi.subagent.enabled")).toBe(true);
  });
});
