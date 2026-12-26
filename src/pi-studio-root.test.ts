import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { STATIC_FILES } from "pi-studio/src/browser/page.ts";
import { assertPiStudioBuilt, resolvePiStudioRoot } from "./pi-studio-root.ts";
import { WebConfig } from "./web-config.ts";

const ownRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const resolve = createRequire(import.meta.url).resolve;

describe("resolvePiStudioRoot", () => {
  it("is the directory of pi-studio's package.json, which names pi-studio", () => {
    const root = resolvePiStudioRoot(resolve);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")) as {
      name?: string;
    };
    expect(manifest.name).toBe("pi-studio");
    expect(root).not.toBe(ownRoot);
  });

  it("is the link's target, not a path through node_modules", () => {
    const root = resolvePiStudioRoot(resolve);
    expect(root.split(path.sep)).not.toContain("node_modules");
    expect(fs.realpathSync(root)).toBe(root);
  });

  it("is where the settings defaults come from: pi-studio's manifest has them, this package's does not", () => {
    const root = resolvePiStudioRoot(resolve);
    const options = { userSettingsPath: undefined, cwd: ownRoot };
    const fromPiStudio = new WebConfig({
      ...options,
      packageJsonPath: path.join(root, "package.json"),
    });
    const fromHere = new WebConfig({
      ...options,
      packageJsonPath: path.join(ownRoot, "package.json"),
    });
    expect(fromPiStudio.getConfiguration("pi").get("tabNameMaxLength")).toBe(10);
    expect(fromPiStudio.getConfiguration("pi").get("subagent.enabled")).toBe(false);
    expect(fromPiStudio.getConfiguration("pi").get("browserAccess.power.enabled")).toBe(false);
    expect(fromHere.getConfiguration("pi").get("tabNameMaxLength")).toBeUndefined();
    expect(fromHere.getConfiguration("pi").get("browserAccess.power.enabled")).toBeUndefined();
  });
});

describe("assertPiStudioBuilt", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "web-host-root-"));
    fs.mkdirSync(path.join(root, "dist"));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("names every page file that dist/ lacks", () => {
    expect(() => assertPiStudioBuilt(root)).toThrow(
      `dist/ lacks ${STATIC_FILES.join(", ")}. Build pi-studio, then start again.`,
    );
    fs.writeFileSync(path.join(root, "dist", STATIC_FILES[0]), "");
    expect(() => assertPiStudioBuilt(root)).toThrow(
      `dist/ lacks ${STATIC_FILES.slice(1).join(", ")}.`,
    );
  });

  it("passes when dist/ holds the page files", () => {
    for (const file of STATIC_FILES) fs.writeFileSync(path.join(root, "dist", file), "");
    expect(() => assertPiStudioBuilt(root)).not.toThrow();
  });
});
