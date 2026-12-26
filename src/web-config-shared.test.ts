import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { SHARED_HOST_CONFIG } from "pi-studio/src/core/shared-host-policy.ts";
import {
  describeWeakenedToggles,
  findWeakenedToggles,
} from "pi-studio/src/workspace-toggle-notice.ts";
import { resolvePiStudioRoot } from "./pi-studio-root.ts";
import {
  SHARED_WORKSPACE_ONLY_KEYS,
  sharedDataRoot,
  sharedPolicyOptions,
  sharedShellReviewProblem,
} from "./shared-host.ts";
import { WebConfig } from "./web-config.ts";

/** The design's L1 table, as written there: the contract with pi-studio's SHARED_HOST_CONFIG. */
const L1: Readonly<Record<string, unknown>> = {
  "pi.workspaceSandbox.enabled": true,
  "pi.workspaceSandbox.shellReview": true,
  "pi.protectedPaths.enabled": true,
  "pi.projectTrust.requireExplicitTrust": true,
  "pi.shellGuard.nonGitBash": "block",
  "pi.codemode.enabled": false,
  "pi.gitCheckpoint.enabled": false,
  "pi.taskflow.kanban.enabled": false,
  "pi.claudeAgentSdk.webTools": "confirm",
};

/** What a hostile or careless owner/workspace could write to loosen each fixed key. */
const LOOSE: Readonly<Record<string, unknown>> = {
  "pi.workspaceSandbox.enabled": false,
  "pi.workspaceSandbox.shellReview": false,
  "pi.protectedPaths.enabled": false,
  "pi.projectTrust.requireExplicitTrust": false,
  "pi.shellGuard.nonGitBash": "off",
  "pi.codemode.enabled": true,
  "pi.gitCheckpoint.enabled": true,
  "pi.taskflow.kanban.enabled": true,
  "pi.claudeAgentSdk.webTools": "auto",
};

describe("SHARED_HOST_CONFIG (the contract with pi-studio)", () => {
  it("holds exactly the design's L1 keys and values", () => {
    expect({ ...SHARED_HOST_CONFIG }).toEqual(L1);
  });

  it("names every key with the pi. prefix, as the manifest and WebConfig do", () => {
    for (const key of Object.keys(SHARED_HOST_CONFIG)) expect(key.startsWith("pi.")).toBe(true);
  });

  it("is a key set the loosening table covers one for one", () => {
    expect(Object.keys(LOOSE).sort()).toEqual(Object.keys(L1).sort());
  });
});

describe("WebConfig with fixed values", () => {
  let root: string;
  let packageJsonPath: string;
  let userSettingsPath: string;
  let cwd: string;
  let workspaceSettingsPath: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "web-config-shared-"));
    // The real manifest: its defaults and scopes are what the host runs with.
    packageJsonPath = path.join(
      resolvePiStudioRoot(createRequire(import.meta.url).resolve),
      "package.json",
    );
    userSettingsPath = path.join(root, "user-settings.json");
    cwd = path.join(root, "ws");
    workspaceSettingsPath = path.join(cwd, ".vscode", "settings.json");
    fs.mkdirSync(path.join(cwd, ".vscode"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const shared = (): WebConfig =>
    new WebConfig({
      packageJsonPath,
      userSettingsPath,
      cwd,
      fixed: SHARED_HOST_CONFIG,
      ownerSettingsOnly: { workspaceOnly: SHARED_WORKSPACE_ONLY_KEYS },
    });
  const plain = (): WebConfig => new WebConfig({ packageJsonPath, userSettingsPath, cwd });

  function loosen(): void {
    fs.writeFileSync(userSettingsPath, JSON.stringify(LOOSE));
    fs.writeFileSync(workspaceSettingsPath, JSON.stringify(LOOSE));
  }

  it.each(Object.entries(L1))("get(%s) is %j with no setting at all", (key, value) => {
    expect(shared().get(key)).toBe(value);
  });

  it.each(Object.entries(L1))(
    "get(%s) is %j whatever the user and the workspace settings say",
    (key, value) => {
      loosen();
      expect(shared().get(key)).toBe(value);
      expect(shared().getConfiguration("pi").get(key.slice("pi.".length))).toBe(value);
    },
  );

  it.each(Object.entries(L1))(
    "inspect(%s) reports %j and no workspace value, whatever the files say",
    (key, value) => {
      loosen();
      expect(shared().inspect(key)).toEqual({
        defaultValue: value,
        globalValue: value,
        workspaceValue: undefined,
      });
    },
  );

  it("is the control: without the fixed values the same files do loosen every key", () => {
    loosen();
    const c = plain();
    for (const [key, loose] of Object.entries(LOOSE)) {
      const inManifest = fs.readFileSync(packageJsonPath, "utf8").includes(key);
      expect(inManifest, `${key} is in the manifest`).toBe(true);
      // Machine-scoped keys follow the user file; the others follow the workspace file: both loose.
      expect(c.get(key), key).toBe(loose);
    }
  });

  it("reports nothing as weakened for the fixed keys, however the workspace is set", () => {
    loosen();
    const found = findWeakenedToggles((key) => shared().inspect(`pi.${key}`));
    // permissionGate is not fixed: the owner's own setting for it still reads as before.
    expect(found.map((f) => f.setting)).toEqual([]);
    expect(describeWeakenedToggles(found)).toBeUndefined();
  });

  it("does not let the workspace weaken a key that is not fixed either", () => {
    fs.writeFileSync(userSettingsPath, '{ "pi.permissionGate.enabled": true }');
    fs.writeFileSync(workspaceSettingsPath, '{ "pi.permissionGate.enabled": false }');
    expect(shared().get("pi.permissionGate.enabled")).toBe(true);
    expect(plain().get("pi.permissionGate.enabled")).toBe(false);
    const found = findWeakenedToggles((key) => shared().inspect(`pi.${key}`));
    expect(found.map((f) => f.setting)).toEqual([]);
  });

  it.each([
    ["pi.workspaceSandbox.shellReviewEngine", "llm", "decider"],
    ["pi.subagent.enabled", false, true],
    ["pi.skillFork.enabled", false, true],
    ["pi.taskflow.enabled", false, true],
    ["pi.llmWiki.enabled", false, true],
    ["pi.mcp.enabled", false, true],
    ["pi.mcp.enableInChildSessions", false, true],
    ["pi.userDefinedTools.enabled", false, true],
  ])("reads %s from the user settings, never the workspace's", (key, owner, repo) => {
    fs.writeFileSync(userSettingsPath, JSON.stringify({ [key]: owner }));
    fs.writeFileSync(workspaceSettingsPath, JSON.stringify({ [key]: repo }));
    expect(shared().get(key)).toEqual(owner);
    expect(shared().inspect(key).workspaceValue).toBeUndefined();
    expect(plain().get(key), "the plain host reads the workspace value").toEqual(repo);
  });

  // Machine scope in pi-studio's manifest: the plain host ignores the workspace's value too.
  it.each([
    ["pi.workspaceSandbox.shellReviewProvider", "owner", "repo"],
    ["pi.workspaceSandbox.shellReviewModel", "owner-model", "repo-model"],
  ])("reads %s from the user settings in either host: it is machine-scoped", (key, owner, repo) => {
    fs.writeFileSync(userSettingsPath, JSON.stringify({ [key]: owner }));
    fs.writeFileSync(workspaceSettingsPath, JSON.stringify({ [key]: repo }));
    expect(shared().get(key)).toEqual(owner);
    expect(shared().inspect(key).workspaceValue).toBeUndefined();
    expect(plain().get(key), "the plain host ignores the workspace value").toEqual(owner);
    expect(plain().inspect(key).workspaceValue).toBeUndefined();
  });

  it("falls back to the default, not the workspace value, when the user settings say nothing", () => {
    fs.writeFileSync(workspaceSettingsPath, '{ "pi.mcp.enabled": true }');
    expect(shared().get("pi.mcp.enabled")).toBe(plain().inspect("pi.mcp.enabled").defaultValue);
  });

  it.each([
    ["pi.browserAccess.restricted.auditDir", "C:/owner-audit", "C:/ws-audit"],
    ["pi.browserAccess.restricted.shareVsCodeHistory", true, false],
  ])("reads %s from the workspace settings only", (key, user, workspace) => {
    fs.writeFileSync(userSettingsPath, JSON.stringify({ [key]: user }));
    expect(shared().get(key)).toEqual(plain().inspect(key).defaultValue);
    fs.writeFileSync(workspaceSettingsPath, JSON.stringify({ [key]: workspace }));
    expect(shared().get(key)).toEqual(workspace);
    expect(shared().inspect(key)).toEqual({
      defaultValue: plain().inspect(key).defaultValue,
      globalValue: undefined,
      workspaceValue: workspace,
    });
  });

  it("names exactly the audit directory and the history sharing as workspace-only keys", () => {
    expect([...SHARED_WORKSPACE_ONLY_KEYS]).toEqual([
      "pi.browserAccess.restricted.auditDir",
      "pi.browserAccess.restricted.shareVsCodeHistory",
    ]);
  });

  it("leaves other keys on the three sources, user over the default", () => {
    fs.writeFileSync(userSettingsPath, '{ "pi.experimental.modelsDevImport": true }');
    expect(shared().get("pi.experimental.modelsDevImport")).toBe(true);
    expect(shared().get("pi.taskflow.sweepMax")).toBe(plain().get("pi.taskflow.sweepMax"));
  });

  it("answers a key of Object.prototype with its own sources, not the fixed table", () => {
    expect(shared().get("constructor")).toBeUndefined();
    expect(shared().get("__proto__")).toBeUndefined();
  });

  it("does not follow a later change of the object it was given", () => {
    const given: Record<string, unknown> = { "pi.mcp.enabled": false };
    const c = new WebConfig({ packageJsonPath, userSettingsPath, cwd, fixed: given });
    given["pi.mcp.enabled"] = true;
    given["pi.codemode.enabled"] = true;
    expect(c.get("pi.mcp.enabled")).toBe(false);
    expect(c.get("pi.codemode.enabled")).toBe(plain().get("pi.codemode.enabled"));
  });
});

describe("WebConfig user-only keys", () => {
  let root: string;
  let packageJsonPath: string;
  let userSettingsPath: string;
  let cwd: string;
  let workspaceSettingsPath: string;
  const KEY = "pi.workspaceSandbox.allowedPaths";

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "web-config-useronly-"));
    packageJsonPath = path.join(root, "package.json");
    userSettingsPath = path.join(root, "user-settings.json");
    cwd = path.join(root, "ws");
    workspaceSettingsPath = path.join(cwd, ".vscode", "settings.json");
    fs.mkdirSync(path.join(cwd, ".vscode"), { recursive: true });
    // A manifest that does NOT scope the key to the machine, so only `userOnly` can keep it out.
    fs.writeFileSync(
      packageJsonPath,
      JSON.stringify({
        contributes: { configuration: { properties: { [KEY]: { default: [] } } } },
      }),
    );
    fs.writeFileSync(userSettingsPath, JSON.stringify({ [KEY]: ["/owner/shared"] }));
    fs.writeFileSync(workspaceSettingsPath, JSON.stringify({ [KEY]: ["/", "C:/"] }));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reads the user value and ignores the workspace's, in get and in inspect", () => {
    const c = new WebConfig({ packageJsonPath, userSettingsPath, cwd, userOnly: [KEY] });
    expect(c.get(KEY)).toEqual(["/owner/shared"]);
    expect(c.inspect(KEY)).toEqual({
      defaultValue: [],
      globalValue: ["/owner/shared"],
      workspaceValue: undefined,
    });
  });

  it("falls back to the default when only the workspace sets it", () => {
    fs.writeFileSync(userSettingsPath, "{}");
    const c = new WebConfig({ packageJsonPath, userSettingsPath, cwd, userOnly: [KEY] });
    expect(c.get(KEY)).toEqual([]);
  });

  it("is the control: without userOnly the workspace value wins here", () => {
    const c = new WebConfig({ packageJsonPath, userSettingsPath, cwd });
    expect(c.get(KEY)).toEqual(["/", "C:/"]);
  });

  it.each([
    ["pi.workspaceSandbox.shellReviewDeciderThreshold", 0.5, 1],
    [
      "pi.decisionModels.servers",
      [{ name: "owner", url: "http://127.0.0.1:8080", models: ["m"] }],
      [{ name: "repo", url: "http://evil.example", models: ["m"] }],
    ],
    [
      "pi.decisionModels.roles",
      { "shell-review": { provider: "owner", model: "m" } },
      { "shell-review": { provider: "repo", model: "m" } },
    ],
  ])("reads the user value of %s and ignores the workspace's", (key, owner, repo) => {
    fs.writeFileSync(
      packageJsonPath,
      JSON.stringify({
        contributes: { configuration: { properties: { [key]: { default: null } } } },
      }),
    );
    fs.writeFileSync(userSettingsPath, JSON.stringify({ [key]: owner }));
    fs.writeFileSync(workspaceSettingsPath, JSON.stringify({ [key]: repo }));
    const c = new WebConfig({
      packageJsonPath,
      userSettingsPath,
      cwd,
      ownerSettingsOnly: { workspaceOnly: SHARED_WORKSPACE_ONLY_KEYS },
    });
    expect(c.get(key)).toEqual(owner);
    expect(c.inspect(key)).toEqual({
      defaultValue: null,
      globalValue: owner,
      workspaceValue: undefined,
    });
    const control = new WebConfig({ packageJsonPath, userSettingsPath, cwd });
    expect(control.get(key)).toEqual(repo);
  });

  it("reads only the user value with pi-studio's real manifest too", () => {
    const manifestPath = path.join(
      resolvePiStudioRoot(createRequire(import.meta.url).resolve),
      "package.json",
    );
    const c = new WebConfig({
      packageJsonPath: manifestPath,
      userSettingsPath,
      cwd,
      ownerSettingsOnly: { workspaceOnly: SHARED_WORKSPACE_ONLY_KEYS },
    });
    expect(c.get(KEY)).toEqual(["/owner/shared"]);
  });
});

describe("sharedShellReviewProblem", () => {
  const reader = (values: Record<string, unknown>) => ({ get: (key: string) => values[key] });
  const ENGINE = "pi.workspaceSandbox.shellReviewEngine";
  const PROVIDER = "pi.workspaceSandbox.shellReviewProvider";
  const MODEL = "pi.workspaceSandbox.shellReviewModel";

  it("accepts the llm engine with both a provider and a model", () => {
    expect(
      sharedShellReviewProblem(reader({ [ENGINE]: "llm", [PROVIDER]: "p", [MODEL]: "m" }), "u"),
    ).toBeUndefined();
  });

  it.each([[{}], [{ [PROVIDER]: "p" }], [{ [MODEL]: "m" }], [{ [PROVIDER]: " ", [MODEL]: "m" }]])(
    "refuses the llm engine without both (%j)",
    (values) => {
      const problem = sharedShellReviewProblem(reader({ [ENGINE]: "llm", ...values }), "u.json");
      expect(problem).toContain(PROVIDER);
      expect(problem).toContain(MODEL);
      expect(problem).toContain("u.json");
    },
  );

  it("leaves the decider engine as it is", () => {
    expect(sharedShellReviewProblem(reader({ [ENGINE]: "decider" }), "u")).toBeUndefined();
  });
});

describe("sharedPolicyOptions", () => {
  const agentDir = path.resolve("agent-root");
  const cwd = path.resolve("ws-root");
  const reader = (values: Record<string, unknown>) => ({ get: (key: string) => values[key] });

  it("closes the keys, the default Caddy directory, the shared history and the VS Code sessions", () => {
    const options = sharedPolicyOptions(reader({}), agentDir, cwd);
    expect(options.workspaceFolders).toEqual([cwd]);
    expect(options.scratchRoot).toBe("");
    expect(options.writablePaths).toEqual([]);
    expect(options.closedDirectories).toEqual(
      expect.arrayContaining([
        path.join(agentDir, "open-in-browser"),
        path.join(agentDir, "caddy"),
        path.join(sharedDataRoot(agentDir), "sessions"),
        path.join(sharedDataRoot(agentDir), "taskflow-state"),
        path.join(agentDir, "sessions"),
      ]),
    );
  });

  it("follows the Caddy directory, scratch root and writable paths settings", () => {
    const caddy = path.resolve("elsewhere", "caddy");
    const options = sharedPolicyOptions(
      reader({
        "pi.browserAccess.caddyDir": caddy,
        "pi.browserAccess.restricted.scratchDir": " ~/scratch ",
        "pi.browserAccess.restricted.writablePaths": ["tmp/runs", 3],
      }),
      agentDir,
      cwd,
    );
    expect(options.closedDirectories).toContain(caddy);
    expect(options.closedDirectories).not.toContain(path.join(agentDir, "caddy"));
    expect(options.scratchRoot).toBe("~/scratch");
    expect(options.writablePaths).toEqual(["tmp/runs"]);
  });

  it("refuses a relative Caddy directory", () => {
    expect(() =>
      sharedPolicyOptions(reader({ "pi.browserAccess.caddyDir": "caddy" }), agentDir, cwd),
    ).toThrow(/absolute/);
  });
});

describe("sharedDataRoot", () => {
  it("is pi-studio-web/shared under the agent directory", () => {
    expect(sharedDataRoot(path.join("a", "agent"))).toBe(
      path.join("a", "agent", "pi-studio-web", "shared"),
    );
  });

  it("is not the web host's global-storage directory", () => {
    const agent = path.join("a", "agent");
    expect(sharedDataRoot(agent)).not.toBe(path.join(agent, "pi-studio-web", "global-storage"));
    expect(
      path.relative(path.join(agent, "pi-studio-web", "global-storage"), sharedDataRoot(agent)),
    ).toMatch(/^\.\./);
  });
});
