import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { stripJsonc, WebConfig } from "./web-config.ts";

describe("stripJsonc", () => {
  it("drops line and block comments and trailing commas", () => {
    const text = '{\n  // a comment\n  "a": 1, /* block */\n  "b": [1, 2,],\n}\n';
    expect(JSON.parse(stripJsonc(text))).toEqual({ a: 1, b: [1, 2] });
  });

  it("leaves comment and comma lookalikes inside strings alone", () => {
    const text = '{ "url": "https://example.com/x", "s": "a,}", "q": "say \\"//\\"", }';
    expect(JSON.parse(stripJsonc(text))).toEqual({
      url: "https://example.com/x",
      s: "a,}",
      q: 'say "//"',
    });
  });
});

describe("WebConfig", () => {
  let root: string;
  let packageJsonPath: string;
  let userSettingsPath: string;
  let cwd: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "web-config-"));
    packageJsonPath = path.join(root, "package.json");
    userSettingsPath = path.join(root, "user-settings.json");
    cwd = path.join(root, "ws");
    fs.mkdirSync(path.join(cwd, ".vscode"), { recursive: true });
    fs.writeFileSync(
      packageJsonPath,
      JSON.stringify({
        contributes: {
          configuration: {
            properties: {
              "pi.permissionGate.enabled": { default: false },
              "pi.gitCheckpoint.enabled": { default: false },
              "pi.shellGuard.nonGitBash": { default: "block", scope: "machine" },
            },
          },
        },
      }),
    );
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function config(): WebConfig {
    return new WebConfig({ packageJsonPath, userSettingsPath, cwd });
  }

  it("returns the manifest default when no settings file sets the key", () => {
    expect(config().getConfiguration("pi").get("permissionGate.enabled")).toBe(false);
  });

  it("reads a section-relative key under its full name", () => {
    fs.writeFileSync(userSettingsPath, '{ "pi.gitCheckpoint.enabled": true }');
    const c = config();
    expect(c.getConfiguration("pi.gitCheckpoint").get("enabled")).toBe(true);
    expect(c.getConfiguration("pi").get("gitCheckpoint.enabled")).toBe(true);
  });

  it("lets the workspace settings win over the user settings", () => {
    fs.writeFileSync(userSettingsPath, '{ "pi.permissionGate.enabled": true }');
    fs.writeFileSync(
      path.join(cwd, ".vscode", "settings.json"),
      '{ "pi.permissionGate.enabled": false }',
    );
    expect(config().getConfiguration("pi").get("permissionGate.enabled")).toBe(false);
  });

  it("ignores a machine-scoped key in the workspace settings", () => {
    fs.writeFileSync(userSettingsPath, '{ "pi.shellGuard.nonGitBash": "warn" }');
    fs.writeFileSync(
      path.join(cwd, ".vscode", "settings.json"),
      '{ "pi.shellGuard.nonGitBash": "off" }',
    );
    expect(config().getConfiguration("pi").get("shellGuard.nonGitBash")).toBe("warn");
  });

  it("returns undefined for a key outside the manifest that no file sets", () => {
    expect(config().getConfiguration("markdown-mermaid").get("languages")).toBeUndefined();
  });

  it("reads a settings file again once it changes", () => {
    fs.writeFileSync(userSettingsPath, '{ "pi.permissionGate.enabled": true }');
    const c = config();
    expect(c.getConfiguration("pi").get("permissionGate.enabled")).toBe(true);
    fs.writeFileSync(userSettingsPath, '{ "pi.permissionGate.enabled": false }');
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(userSettingsPath, later, later);
    expect(c.getConfiguration("pi").get("permissionGate.enabled")).toBe(false);
  });

  it("keeps the manifest default when a settings file is not valid JSONC", () => {
    fs.writeFileSync(userSettingsPath, "{ not json");
    expect(config().getConfiguration("pi").get("permissionGate.enabled")).toBe(false);
  });
});

describe("WebConfig.inspect", () => {
  let root: string;
  let packageJsonPath: string;
  let userSettingsPath: string;
  let workspaceSettingsPath: string;
  let cwd: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "web-config-inspect-"));
    packageJsonPath = path.join(root, "package.json");
    userSettingsPath = path.join(root, "user-settings.json");
    cwd = path.join(root, "ws");
    workspaceSettingsPath = path.join(cwd, ".vscode", "settings.json");
    fs.mkdirSync(path.join(cwd, ".vscode"), { recursive: true });
    fs.writeFileSync(
      packageJsonPath,
      JSON.stringify({
        contributes: {
          configuration: {
            properties: {
              "pi.permissionGate.enabled": { default: false },
              "pi.shellGuard.nonGitBash": { default: "block", scope: "machine" },
            },
          },
        },
      }),
    );
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function config(): WebConfig {
    return new WebConfig({ packageJsonPath, userSettingsPath, cwd });
  }

  it("reports the manifest default alone when no settings file sets the key", () => {
    expect(config().inspect("pi.permissionGate.enabled")).toStrictEqual({
      defaultValue: false,
      globalValue: undefined,
      workspaceValue: undefined,
    });
  });

  it("reports the user settings value as the global value", () => {
    fs.writeFileSync(userSettingsPath, '{ "pi.permissionGate.enabled": true }');
    expect(config().inspect("pi.permissionGate.enabled")).toStrictEqual({
      defaultValue: false,
      globalValue: true,
      workspaceValue: undefined,
    });
  });

  it("reports the workspace value next to the user value instead of letting it hide the user's", () => {
    fs.writeFileSync(userSettingsPath, '{ "pi.permissionGate.enabled": true }');
    fs.writeFileSync(workspaceSettingsPath, '{ "pi.permissionGate.enabled": false }');
    expect(config().inspect("pi.permissionGate.enabled")).toStrictEqual({
      defaultValue: false,
      globalValue: true,
      workspaceValue: false,
    });
  });

  it("reports a value that is set to false as set, not as absent", () => {
    fs.writeFileSync(workspaceSettingsPath, '{ "pi.permissionGate.enabled": false }');
    expect(config().inspect("pi.permissionGate.enabled").workspaceValue).toBe(false);
  });

  it("leaves out the workspace value of a machine-scoped key, as get does", () => {
    fs.writeFileSync(userSettingsPath, '{ "pi.shellGuard.nonGitBash": "warn" }');
    fs.writeFileSync(workspaceSettingsPath, '{ "pi.shellGuard.nonGitBash": "off" }');
    expect(config().inspect("pi.shellGuard.nonGitBash")).toStrictEqual({
      defaultValue: "block",
      globalValue: "warn",
      workspaceValue: undefined,
    });
  });

  it("reports nothing for a key outside the manifest that no file sets", () => {
    expect(config().inspect("markdown-mermaid.languages")).toStrictEqual({
      defaultValue: undefined,
      globalValue: undefined,
      workspaceValue: undefined,
    });
  });

  it("reports the layers whose winner is the value get returns", () => {
    const key = "pi.permissionGate.enabled";
    const winner = (c: WebConfig) => {
      const seen = c.inspect(key);
      return seen.workspaceValue ?? seen.globalValue ?? seen.defaultValue;
    };
    expect(winner(config())).toBe(config().get(key));
    fs.writeFileSync(userSettingsPath, `{ "${key}": true }`);
    expect(winner(config())).toBe(config().get(key));
    fs.writeFileSync(workspaceSettingsPath, `{ "${key}": false }`);
    expect(winner(config())).toBe(config().get(key));
  });
});
