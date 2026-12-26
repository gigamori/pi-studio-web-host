import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  claudeAgentSdkSource,
  registerClaudeAgentSdkHost,
  SDK_UNAVAILABLE_CODE,
} from "pi-studio/src/claude-agent-sdk/source.ts";
import {
  registerMemberClaudeAgentSdk,
  SDK_NOT_AVAILABLE_MESSAGE,
  SDK_UNUSABLE_MESSAGE,
} from "./member-claude-agent-sdk.ts";

const VERSION = "0.3.354";

describe("the Claude Agent SDK in Restricted access", () => {
  let root: string;
  let sdkDir: string;
  let lines: string[];
  const log = (line: string): void => {
    lines.push(line);
  };

  const writeSdk = (dir: string, version = VERSION, entry = true): void => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", version, type: "module" }),
    );
    if (entry) {
      fs.writeFileSync(
        path.join(dir, "sdk.mjs"),
        "export async function* query() {}\nexport function createSdkMcpServer() { return {}; }\n",
      );
    }
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "member-sdk-"));
    sdkDir = path.join(root, "claude-agent-sdk", VERSION);
    lines = [];
  });

  afterEach(() => {
    registerClaudeAgentSdkHost(undefined);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("registers a source with the version init named, and removes it on dispose", () => {
    const handle = registerMemberClaudeAgentSdk({ version: VERSION, dir: sdkDir }, log);
    expect(claudeAgentSdkSource()?.version).toBe(VERSION);
    handle.dispose();
    expect(claudeAgentSdkSource()).toBeUndefined();
  });

  it("loads the SDK from the directory init named, and returns that directory", async () => {
    writeSdk(sdkDir);
    registerMemberClaudeAgentSdk({ version: VERSION, dir: sdkDir }, log);
    const loaded = await claudeAgentSdkSource()!.load({ wait: true });
    expect(loaded.packageDir).toBe(sdkDir);
    expect(typeof loaded.sdk.query).toBe("function");
    expect(typeof loaded.sdk.createSdkMcpServer).toBe("function");
    expect(await claudeAgentSdkSource()!.load()).toBe(loaded);
  });

  it("refuses with the not-available message while no directory is known, and names no path", async () => {
    const handle = registerMemberClaudeAgentSdk({ version: VERSION }, log);
    for (const options of [undefined, { wait: true }]) {
      const refusal = await claudeAgentSdkSource()!
        .load(options)
        .then(
          () => undefined,
          (error: unknown) => error as Error & { code?: string },
        );
      expect(refusal?.code).toBe(SDK_UNAVAILABLE_CODE);
      expect(refusal?.message).toBe(SDK_NOT_AVAILABLE_MESSAGE);
    }
    // The process cannot tell a running download from a stopped or failed one, so the message
    // must not claim one is running, and it names no path.
    expect(SDK_NOT_AVAILABLE_MESSAGE).not.toMatch(/is being fetched/);
    expect(SDK_NOT_AVAILABLE_MESSAGE).toMatch(/turned off/);
    expect(SDK_NOT_AVAILABLE_MESSAGE).not.toMatch(/[\\/]/);
    expect(handle.dir()).toBeUndefined();
    expect(lines.filter((line) => /has not named its place yet/.test(line))).toHaveLength(1);
  });

  it("loads from the directory a later message names", async () => {
    writeSdk(sdkDir);
    const handle = registerMemberClaudeAgentSdk({ version: VERSION }, log);
    await expect(claudeAgentSdkSource()!.load()).rejects.toMatchObject({
      code: SDK_UNAVAILABLE_CODE,
    });
    handle.setDir(sdkDir);
    expect(handle.dir()).toBe(sdkDir);
    const loaded = await claudeAgentSdkSource()!.load();
    expect(loaded.packageDir).toBe(sdkDir);
  });

  it("keeps the first directory, also when another is named", async () => {
    const other = path.join(root, "other", VERSION);
    writeSdk(sdkDir);
    writeSdk(other);
    const handle = registerMemberClaudeAgentSdk({ version: VERSION, dir: sdkDir }, log);
    handle.setDir(other);
    handle.setDir(sdkDir);
    expect(handle.dir()).toBe(sdkDir);
    expect((await claudeAgentSdkSource()!.load()).packageDir).toBe(sdkDir);
    expect(lines.some((line) => /another directory/.test(line))).toBe(true);
  });

  it("refuses a directory that is another version, another package or has no entry, without its path", async () => {
    const cases: [string, () => void][] = [
      ["another version", () => writeSdk(sdkDir, "0.3.353")],
      [
        "another package",
        () => {
          writeSdk(sdkDir);
          fs.writeFileSync(
            path.join(sdkDir, "package.json"),
            JSON.stringify({ name: "some-other-package", version: VERSION }),
          );
        },
      ],
      ["no entry", () => writeSdk(sdkDir, VERSION, false)],
      ["no directory", () => fs.rmSync(sdkDir, { recursive: true, force: true })],
    ];
    for (const [what, prepare] of cases) {
      fs.rmSync(sdkDir, { recursive: true, force: true });
      prepare();
      registerMemberClaudeAgentSdk({ version: VERSION, dir: sdkDir }, log);
      const refusal = (await claudeAgentSdkSource()!
        .load()
        .then(
          () => undefined,
          (error: unknown) => error,
        )) as (Error & { code?: string }) | undefined;
      expect(refusal?.code, what).toBe(SDK_UNAVAILABLE_CODE);
      expect(refusal?.message, what).toBe(SDK_UNUSABLE_MESSAGE);
      expect(refusal?.message, what).not.toContain(root);
      expect(lines.at(-1), what).toContain(root);
    }
  });

  it("does not remember a refusal: a repaired directory loads at the next request", async () => {
    writeSdk(sdkDir, "0.3.353");
    registerMemberClaudeAgentSdk({ version: VERSION, dir: sdkDir }, log);
    await expect(claudeAgentSdkSource()!.load()).rejects.toMatchObject({
      code: SDK_UNAVAILABLE_CODE,
    });
    writeSdk(sdkDir);
    expect((await claudeAgentSdkSource()!.load()).packageDir).toBe(sdkDir);
  });

  it("refuses an entry that does not export what the provider calls", async () => {
    writeSdk(sdkDir);
    fs.writeFileSync(path.join(sdkDir, "sdk.mjs"), "export const query = 1;\n");
    registerMemberClaudeAgentSdk({ version: VERSION, dir: sdkDir }, log);
    await expect(claudeAgentSdkSource()!.load()).rejects.toMatchObject({
      code: SDK_UNAVAILABLE_CODE,
      message: SDK_UNUSABLE_MESSAGE,
    });
  });
});
