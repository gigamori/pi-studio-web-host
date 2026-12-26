import { describe, expect, it } from "vitest";
import {
  argvRequestsMember,
  pruneSharedEnv,
  publishRemovedAtBoot,
  SHARED_ENV_FORCED,
  sharedEnvKeeps,
  takeRemovedAtBoot,
} from "./shared-env.ts";

describe("argvRequestsMember", () => {
  it.each([
    [[], false],
    [["--member"], true],
    [["--member", "--pi-studio-root", "x"], true],
    [["--pi-studio-root", "x", "--member"], true],
    [["--cwd", "--member"], true],
    [["--member=1"], false],
    [["--Member"], false],
    [["member"], false],
  ] as const)("reads %j as member=%j", (argv, expected) => {
    expect(argvRequestsMember(argv)).toBe(expected);
  });

  it("does not keep the IPC channel's variables", () => {
    for (const name of [
      "NODE_CHANNEL_FD",
      "NODE_CHANNEL_SERIALIZATION_MODE",
      "ELECTRON_RUN_AS_NODE",
    ]) {
      expect(sharedEnvKeeps(name, "win32"), name).toBe(false);
      expect(sharedEnvKeeps(name, "linux"), name).toBe(false);
    }
  });
});

describe("sharedEnvKeeps", () => {
  it.each([
    "PATH",
    "PATHEXT",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "TEMP",
    "TMP",
    "USERPROFILE",
    "HOME",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "PROGRAMDATA",
    "PROGRAMFILES",
    "PROGRAMFILES(X86)",
    "USERNAME",
    "COMPUTERNAME",
    "OS",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_IDENTIFIER",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "TERM",
    "MSYSTEM",
    "PI_CODING_AGENT_DIR",
    "PI_OFFLINE",
    "SYSTEMDRIVE",
    "PROGRAMW6432",
  ])("keeps %s", (name) => {
    expect(sharedEnvKeeps(name, "linux")).toBe(true);
  });

  it.each([
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "AWS_SECRET_ACCESS_KEY",
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "NODE_OPTIONS",
    "NPM_TOKEN",
    "HTTPS_PROXY",
    "CLAUDE_CONFIG_DIR",
    "PI_CODING_AGENT_SESSION_DIR",
    "PYTHONPATH",
    "SSH_AUTH_SOCK",
    "SHARED_CANARY_SECRET",
    // Near-misses of the kept names.
    "PATHS",
    "MYPATH",
    "PROGRAMFILE",
    "PROCESSOR",
    "LC",
    "PI_OFFLINE_X",
  ])("removes %s", (name) => {
    expect(sharedEnvKeeps(name, "linux")).toBe(false);
  });

  it("matches names case-insensitively on Windows and exactly elsewhere", () => {
    expect(sharedEnvKeeps("Path", "win32")).toBe(true);
    expect(sharedEnvKeeps("SystemRoot", "win32")).toBe(true);
    expect(sharedEnvKeeps("ProgramFiles(x86)", "win32")).toBe(true);
    expect(sharedEnvKeeps("Path", "linux")).toBe(false);
    expect(sharedEnvKeeps("lang", "linux")).toBe(false);
    expect(sharedEnvKeeps("Anthropic_Api_Key", "win32")).toBe(false);
  });

  it("keeps the drive-directory entries of the Windows shell", () => {
    expect(sharedEnvKeeps("=C:", "win32")).toBe(true);
    expect(sharedEnvKeeps("=ExitCode", "win32")).toBe(true);
  });
});

describe("pruneSharedEnv", () => {
  it("removes what is not on the list, keeps the rest, and returns the removed names", () => {
    const env: NodeJS.ProcessEnv = {
      PATH: "/bin",
      HOME: "/home/x",
      LC_ALL: "C",
      PI_CODING_AGENT_DIR: "/agent",
      ANTHROPIC_API_KEY: "k",
      GITHUB_TOKEN: "t",
      NODE_OPTIONS: "--require x",
    };
    const removed = pruneSharedEnv(env, "linux");
    expect(removed.sort()).toEqual(["ANTHROPIC_API_KEY", "GITHUB_TOKEN", "NODE_OPTIONS"]);
    expect(Object.keys(env).sort()).toEqual(
      ["HOME", "LC_ALL", "PATH", "PI_CODING_AGENT_DIR", "PYTHONDONTWRITEBYTECODE"].sort(),
    );
    expect(env.PATH).toBe("/bin");
  });

  it("sets the forced names whatever the owner's environment held", () => {
    const env: NodeJS.ProcessEnv = { PYTHONDONTWRITEBYTECODE: "0" };
    pruneSharedEnv(env, "linux");
    expect(env).toEqual({ ...SHARED_ENV_FORCED });
    expect(SHARED_ENV_FORCED.PYTHONDONTWRITEBYTECODE).toBe("1");
  });

  it("is idempotent: a second cut removes nothing", () => {
    const env: NodeJS.ProcessEnv = { PATH: "p", SECRET: "s" };
    expect(pruneSharedEnv(env, "linux")).toEqual(["SECRET"]);
    expect(pruneSharedEnv(env, "linux")).toEqual([]);
  });

  it("removes a name in any case on Windows", () => {
    const env: NodeJS.ProcessEnv = { Path: "p", Ghp_Token: "t", Anthropic_Api_Key: "k" };
    expect(pruneSharedEnv(env, "win32").sort()).toEqual(["Anthropic_Api_Key", "Ghp_Token"]);
    expect(env.Path).toBe("p");
  });

  it("never lets a removed name reach a child process environment object", () => {
    const env: NodeJS.ProcessEnv = { PATH: "p", CANARY_SECRET: "s" };
    pruneSharedEnv(env, "linux");
    expect({ ...env }).not.toHaveProperty("CANARY_SECRET");
  });
});

describe("the launcher hand-over", () => {
  it("passes the removed names to the main bundle once, then clears the slot", () => {
    const scope = {};
    expect(takeRemovedAtBoot(scope)).toBeUndefined();
    publishRemovedAtBoot(scope, ["A", "B"]);
    expect(takeRemovedAtBoot(scope)).toEqual(["A", "B"]);
    expect(takeRemovedAtBoot(scope)).toBeUndefined();
  });

  it("reads a slot that is not a list of names as no hand-over", () => {
    const scope = { [Symbol.for("pi-studio-web-host:shared-env-removed-at-boot")]: [1, "A"] };
    expect(takeRemovedAtBoot(scope)).toBeUndefined();
  });
});
