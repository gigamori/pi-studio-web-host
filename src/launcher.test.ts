import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { build } from "rolldown";
import { LAUNCHER_BUNDLE_FILE, MAIN_BUNDLE_FILE } from "./bundle-names.ts";
import { launcherBuild } from "./launcher-build.ts";

const require = createRequire(import.meta.url);
const { checkLauncher } = require("../scripts/check-launcher.cjs") as {
  checkLauncher(source: string, mainBundleFile?: string): { builtins: string[] };
};

const CANARY = "PI_WEB_HOST_LAUNCHER_CANARY";

// The launcher is built here with the same options as the real build (launcher-build.ts), next to
// a stand-in for the main bundle that reports what it sees when it is loaded. The real main
// bundle needs pi-studio's build; the order of events at start-up does not.
describe("the launcher bundle", () => {
  let dir: string;
  let launcher: string;
  let source: string;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "web-host-launcher-"));
    launcher = path.join(dir, LAUNCHER_BUNDLE_FILE);
    await build({ ...launcherBuild(launcher), logLevel: "silent" });
    source = fs.readFileSync(launcher, "utf8");
    fs.writeFileSync(
      path.join(dir, MAIN_BUNDLE_FILE),
      `
const key = Symbol.for("pi-studio-web-host:shared-env-removed-at-boot");
process.stdout.write(JSON.stringify({
  canary: process.env.${CANARY} ?? null,
  python: process.env.PYTHONDONTWRITEBYTECODE ?? null,
  removed: globalThis[key] ?? null,
  argv: process.argv.slice(2),
}));
`,
    );
  });

  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  function start(args: string[], extraEnv: Record<string, string> = {}) {
    const run = spawnSync(process.execPath, [launcher, ...args], {
      env: { ...process.env, ...extraEnv },
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(run.status, run.stderr).toBe(0);
    return JSON.parse(run.stdout) as {
      canary: string | null;
      python: string | null;
      removed: string[] | null;
      argv: string[];
    };
  }

  it("requires only Node built-ins, then the main bundle, after the cut", () => {
    const found = checkLauncher(source);
    expect(found.builtins.every((name) => name === "node:path" || name === "path")).toBe(true);
  });

  it("cuts the environment before the main bundle loads, for a --member start", () => {
    const seen = start(["--member", "--pi-studio-root", "x"], { [CANARY]: "secret" });
    expect(seen.canary).toBeNull();
    expect(seen.python).toBe("1");
    expect(seen.removed).toContain(CANARY);
    expect(seen.argv).toEqual(["--member", "--pi-studio-root", "x"]);
  });

  it("leaves the environment alone and hands nothing over without --member (the control)", () => {
    const seen = start(["--cwd", "x"], { [CANARY]: "secret" });
    expect(seen.canary).toBe("secret");
    expect(seen.removed).toBeNull();
  });

  it("cuts for --shared no more: it is an argument like any other, which the main bundle refuses", () => {
    const seen = start(["--cwd", "x", "--shared"], { [CANARY]: "secret" });
    expect(seen.canary).toBe("secret");
    expect(seen.removed).toBeNull();
  });
});

describe("checkLauncher", () => {
  const good = `let node_path = require("node:path");
const x = "PYTHONDONTWRITEBYTECODE";
require(node_path.join(__dirname, "web-host-main.cjs"));
`;

  it("accepts the shape the launcher has", () => {
    expect(checkLauncher(good).builtins).toEqual(["node:path"]);
  });

  it("accepts the main bundle's name bound to a constant, as the bundler writes it", () => {
    const bound =
      good.replace('"web-host-main.cjs")', "MAIN)") + 'const MAIN = "web-host-main.cjs";\n';
    expect(checkLauncher(bound).builtins).toEqual(["node:path"]);
  });

  it("refuses a constant bound to another file", () => {
    const bound = good.replace('"web-host-main.cjs")', "MAIN)") + 'const MAIN = "elsewhere.cjs";\n';
    expect(() => checkLauncher(bound)).toThrow(/\[check-launcher\]/);
  });

  it.each([
    ["a package required before the cut", good.replace('require("node:path")', 'require("ws")')],
    [
      "a package required after the main bundle",
      good + 'require("@anthropic-ai/claude-agent-sdk");\n',
    ],
    ["the main bundle loaded before the cut", good.split("\n").reverse().join("\n")],
    ["a launcher without a cut", good.replace("PYTHONDONTWRITEBYTECODE", "other")],
    ["a call that wraps require", good + "const r = require;\n"],
    ["a dynamic import", good + 'import("ws");\n'],
    ["another dynamic require", good.replace("web-host-main.cjs", "elsewhere.cjs")],
    [
      "two loads of the main bundle",
      good + 'require(node_path.join(__dirname, "web-host-main.cjs"));\n',
    ],
  ])("refuses %s", (_name, source) => {
    expect(() => checkLauncher(source)).toThrow(/\[check-launcher\]/);
  });
});
