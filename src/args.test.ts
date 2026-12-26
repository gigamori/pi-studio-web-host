import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MEMBER_FLAG, parseArgs, parseMemberArgs, UsageError, USAGE } from "./args.ts";

describe("parseArgs", () => {
  let dir: string;
  let settings: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "web-host-args-"));
    settings = path.join(dir, "settings.json");
    fs.writeFileSync(settings, "{}");
    file = path.join(dir, "a-file");
    fs.writeFileSync(file, "");
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("needs both --cwd and --vscode-settings", () => {
    expect(() => parseArgs([])).toThrow(UsageError);
    expect(() => parseArgs([])).toThrow("--cwd and --vscode-settings are required");
    expect(() => parseArgs(["--cwd", dir])).toThrow("--vscode-settings is required");
    expect(() => parseArgs(["--vscode-settings", settings])).toThrow("--cwd is required");
  });

  it("does not look for a settings file or a workspace on its own", () => {
    expect(() => parseArgs(["--port", "8080", "--offline"])).toThrow(UsageError);
  });

  it("returns the two paths absolute, and the defaults for the rest", () => {
    const args = parseArgs(["--cwd", dir, "--vscode-settings", settings]);
    expect(args).toEqual({
      cwd: dir,
      vscodeSettings: settings,
      port: 0,
      graceSeconds: 120,
      offline: false,
    });
  });

  it("does not know --shared: it is an unknown argument wherever it is", () => {
    for (const argv of [
      ["--shared", "--cwd", dir, "--vscode-settings", settings],
      ["--cwd", dir, "--vscode-settings", settings, "--shared", "--offline"],
    ]) {
      expect(() => parseArgs(argv), argv.join(" ")).toThrow(UsageError);
      expect(() => parseArgs(argv), argv.join(" ")).toThrow("Unknown argument: --shared");
    }
  });

  it("resolves a relative path against the current directory", () => {
    const args = parseArgs(["--cwd", ".", "--vscode-settings", "package.json"]);
    expect(args.cwd).toBe(path.resolve("."));
    expect(args.vscodeSettings).toBe(path.resolve("package.json"));
  });

  it("takes the optional arguments", () => {
    const args = parseArgs([
      "--cwd",
      dir,
      "--vscode-settings",
      settings,
      "--port",
      "8080",
      "--grace-seconds",
      "5",
      "--offline",
    ]);
    expect(args).toMatchObject({ port: 8080, graceSeconds: 5, offline: true });
  });

  it.each([
    ["--cwd without a value", () => ["--cwd"], "--cwd needs a value"],
    [
      "--vscode-settings without a value",
      () => ["--cwd", dir, "--vscode-settings"],
      "--vscode-settings needs a value",
    ],
    [
      "an unknown argument",
      () => ["--cwd", dir, "--vscode-settings", settings, "--bogus"],
      "Unknown argument: --bogus",
    ],
    [
      "a port out of range",
      () => ["--cwd", dir, "--vscode-settings", settings, "--port", "70000"],
      "Not a port: 70000",
    ],
    [
      "a port that is not a number",
      () => ["--cwd", dir, "--vscode-settings", settings, "--port", "x"],
      "Not a port: NaN",
    ],
    [
      "a negative grace period",
      () => ["--cwd", dir, "--vscode-settings", settings, "--grace-seconds", "-1"],
      "Not a number of seconds: -1",
    ],
  ])("refuses %s as a usage error", (_name, argv, message) => {
    expect(() => parseArgs(argv())).toThrow(UsageError);
    expect(() => parseArgs(argv())).toThrow(message);
  });

  it.each([
    [
      "a workspace that is a file",
      () => ({ cwd: file, settings, message: `Not a directory: ${file}` }),
    ],
    [
      "a workspace that does not exist",
      () => ({
        cwd: path.join(dir, "missing"),
        settings,
        message: `Not a directory: ${path.join(dir, "missing")}`,
      }),
    ],
    [
      "a settings file that does not exist",
      () => ({
        cwd: dir,
        settings: path.join(dir, "missing.json"),
        message: `Not a file: ${path.join(dir, "missing.json")}`,
      }),
    ],
    [
      "a settings path that is a directory",
      () => ({ cwd: dir, settings: dir, message: `Not a file: ${dir}` }),
    ],
  ])("refuses %s as a usage error", (_name, paths) => {
    const given = paths();
    const argv = ["--cwd", given.cwd, "--vscode-settings", given.settings];
    expect(() => parseArgs(argv)).toThrow(UsageError);
    expect(() => parseArgs(argv)).toThrow(given.message);
  });
});

describe("USAGE", () => {
  it("names both required arguments", () => {
    expect(USAGE).toContain("--cwd <dir>");
    expect(USAGE).toContain("--vscode-settings <file>");
    expect(USAGE).toContain("(required)");
  });

  it("does not name --shared or --member", () => {
    expect(USAGE).not.toContain("--shared");
    expect(USAGE).not.toContain(MEMBER_FLAG);
  });
});

describe("parseMemberArgs", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "web-host-member-args-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("takes --member and an absolute --pi-studio-root in either order", () => {
    expect(parseMemberArgs([MEMBER_FLAG, "--pi-studio-root", dir])).toEqual({ piStudioRoot: dir });
    expect(parseMemberArgs(["--pi-studio-root", dir, MEMBER_FLAG])).toEqual({ piStudioRoot: dir });
  });

  it("refuses anything else on the line, and a missing or relative root", () => {
    const bad: string[][] = [
      [MEMBER_FLAG],
      ["--pi-studio-root", dir],
      [MEMBER_FLAG, "--pi-studio-root"],
      [MEMBER_FLAG, "--pi-studio-root", "relative/dir"],
      [MEMBER_FLAG, "--pi-studio-root", path.join(dir, "missing")],
      [MEMBER_FLAG, "--pi-studio-root", dir, "--cwd", dir],
      [MEMBER_FLAG, "--pi-studio-root", dir, "--shared"],
      [MEMBER_FLAG, "--pi-studio-root", dir, "--pi-studio-root", dir],
      [MEMBER_FLAG, MEMBER_FLAG, "--pi-studio-root", dir],
    ];
    for (const argv of bad) expect(() => parseMemberArgs(argv), argv.join(" ")).toThrow(UsageError);
  });
});
