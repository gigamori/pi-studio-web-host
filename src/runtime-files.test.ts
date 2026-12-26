import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { STATIC_FILES } from "pi-studio/src/browser/page.ts";

const require = createRequire(import.meta.url);
const { RUNTIME_ENTRIES, REQUIRED_FILES, missingFiles, copyRuntimeFiles } =
  require("../scripts/runtime-files.cjs") as {
    RUNTIME_ENTRIES: string[];
    REQUIRED_FILES: string[];
    missingFiles(distDir: string, files?: string[]): string[];
    copyRuntimeFiles(piStudioRoot: string, outDir: string): number;
  };
const { findMissingRequired } = require("pi-studio/scripts/vsix-entries.cjs") as {
  findMissingRequired(entries: string[]): string[];
};

describe("the runtime files", () => {
  it("cover what pi-studio's package requires next to its bundles", () => {
    // The host passes pi-studio's root as the extension path, so the files found through it are
    // read from pi-studio's dist/, not copied next to web-host.cjs: the page files and the
    // pi-studio-env skill's script. bedrock.cjs is built by this package, as web-host.cjs is.
    const fromPiStudio = [...STATIC_FILES, "skills/pi-studio-env/pi-studio-env.mjs"];
    const here = [
      ...REQUIRED_FILES,
      ...fromPiStudio,
      "web-host.cjs",
      "web-host-main.cjs",
      "bedrock.cjs",
      "THIRD-PARTY-NOTICES.txt",
    ];
    // pi-studio's package also requires its build ID, the pin of the Claude Agent SDK (both are the
    // extension's own files, which this host does not read) and this host itself under
    // dist/web-host/: those are the only entries the files beside the bundles do not cover, and each
    // bundled one is a file this package builds.
    const bundled = ["web-host.cjs", "web-host-main.cjs", "worker.js"];
    const ownEntries = [
      "claude-agent-sdk-pin.json",
      "build-id.json",
      ...bundled.map((file) => `web-host/${file}`),
    ];
    expect(findMissingRequired(here.map((file) => `extension/dist/${file}`))).toEqual(
      ownEntries.map((entry) => `extension/dist/${entry}  [required entry missing]`),
    );
    for (const file of bundled) expect(here).toContain(file);
  });

  it("are all inside a copied entry", () => {
    for (const file of REQUIRED_FILES) {
      expect(RUNTIME_ENTRIES.some((entry) => file === entry || file.startsWith(`${entry}/`))).toBe(
        true,
      );
    }
  });
});

describe("copyRuntimeFiles", () => {
  let dir: string;
  let piStudio: string;
  let out: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "web-host-runtime-"));
    piStudio = path.join(dir, "pi-studio");
    out = path.join(dir, "out");
    for (const file of REQUIRED_FILES) {
      const target = path.join(piStudio, "dist", ...file.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file);
    }
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("copies every entry and the required files are there", () => {
    expect(copyRuntimeFiles(piStudio, out)).toBe(RUNTIME_ENTRIES.length);
    expect(missingFiles(out)).toEqual([]);
    expect(fs.readFileSync(path.join(out, "pi", "docs", "codemode.md"), "utf8")).toBe(
      "pi/docs/codemode.md",
    );
  });

  it("fails, naming the source, when pi-studio's dist/ lacks an entry", () => {
    fs.rmSync(path.join(piStudio, "dist", "modes"), { recursive: true });
    expect(() => copyRuntimeFiles(piStudio, out)).toThrow(
      `${path.join(piStudio, "dist", "modes", "interactive", "theme")} not found: build pi-studio first`,
    );
  });

  it("fails when an entry is copied but a required file in it is missing", () => {
    fs.rmSync(path.join(piStudio, "dist", "pi", "docs", "codemode.md"));
    expect(() => copyRuntimeFiles(piStudio, out)).toThrow(
      "missing after the copy: pi/docs/codemode.md",
    );
  });
});
