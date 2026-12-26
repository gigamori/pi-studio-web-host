import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, type Plugin } from "rolldown";
import {
  createPiBuild,
  isUnresolvedLlamaExtensionImport,
  shimImportMetaResolvePlugin,
  thirdPartyNoticesPlugin,
  type ThirdPartyNotices,
} from "pi-studio/src/build/plugins.ts";
import { readBuildId } from "pi-studio/src/build-id.ts";
import { LAUNCHER_BUNDLE_FILE, MAIN_BUNDLE_FILE } from "./src/bundle-names.ts";
import { launcherBuild } from "./src/launcher-build.ts";
import { resolvePiStudioRoot } from "./src/pi-studio-root.ts";

// The plugins and source patches are pi-studio's (src/build/plugins.ts): this build does not copy
// them. They take pi-studio's root, found once here, and patch the packages installed under it.
const require = createRequire(import.meta.url);
const piStudioRoot = resolvePiStudioRoot((id) => require.resolve(id));
const piBuild = createPiBuild(piStudioRoot);
const ownSrc = path.join(path.dirname(fileURLToPath(import.meta.url)), "src") + path.sep;

const { copyRuntimeFiles } = require("./scripts/runtime-files.cjs") as {
  copyRuntimeFiles(piStudioRoot: string, outDir: string): number;
};
const { thirdPartyNoticesCollector } = require("pi-studio/scripts/third-party-notices.cjs") as {
  thirdPartyNoticesCollector(options: {
    bundles: string[];
    outFile: string;
    required: string[];
    extraRoots: () => string[];
  }): ThirdPartyNotices;
};
const { findPackageRoot } = require("pi-studio/scripts/vsix-entries.cjs") as {
  findPackageRoot(specifier: string): string;
};

/** The web host must not reach vscode, statically or dynamically (no vscode shim, web host design). */
function refuseVscodePlugin(): Plugin {
  return {
    name: "refuse-vscode",
    resolveId(id, importer) {
      if (id === "vscode") {
        throw new Error(`[refuse-vscode] the web host imports vscode (from ${importer ?? "?"})`);
      }
      return null;
    },
  };
}

/**
 * This package's own files name pi's packages (getAgentDir, the OAuth flows) the way pi-studio's
 * files do, but they are not installed here: resolve them from pi-studio's install, so the bundle
 * holds one copy of each package, the one pi-studio's code uses and the plugins above patch.
 */
function resolveFromPiStudioPlugin(): Plugin {
  const anchor = path.join(piStudioRoot, "package.json");
  return {
    name: "resolve-from-pi-studio",
    async resolveId(id, importer, options) {
      if (importer === undefined || !path.resolve(importer).startsWith(ownSrc)) return null;
      if (id.startsWith(".") || id.startsWith("node:") || path.isAbsolute(id)) return null;
      if (id.startsWith("pi-studio/")) return null;
      return this.resolve(id, anchor, { ...options, skipSelf: true });
    },
  };
}

// dist/THIRD-PARTY-NOTICES.txt lists the packages the bundle carries and the ones copied next to
// it. pi-studio's collector writes it once the bundle has reported; this package's own modules are
// left out, as pi-studio's are. The Claude Agent SDK is copied next to the bundle too (for a
// standalone start, scripts/runtime-files.cjs) but is not listed: it is not distributed with the
// package (pi-studio's package leaves it out of dist/web-host/), and the notices describe what the
// package carries. This dist/ is not distributed on its own.
const bundledRuntimePackages = ["@sinclair/typebox", "quickjs-wasi"];
const collector = thirdPartyNoticesCollector({
  bundles: ["web-host", "bedrock"],
  outFile: "dist/THIRD-PARTY-NOTICES.txt",
  required: [
    "@earendil-works/pi-coding-agent",
    "ws",
    "quickjs-wasi",
    "@silvia-odwyer/photon-node",
    "@aws-sdk/client-bedrock-runtime",
  ],
  extraRoots: () => {
    const codingAgent = realpathSync(
      path.join(piStudioRoot, "node_modules", "@earendil-works", "pi-coding-agent"),
    );
    return [
      ...bundledRuntimePackages.map((spec) => findPackageRoot(spec)),
      path.dirname(
        require.resolve("@silvia-odwyer/photon-node/package.json", { paths: [codingAgent] }),
      ),
    ];
  },
});
const notices: ThirdPartyNotices = {
  report: (bundle, moduleIds) =>
    collector.report(
      bundle,
      moduleIds.filter((id) => !path.resolve(id.split("?", 1)[0] ?? id).startsWith(ownSrc)),
    ),
};

/**
 * Puts pi-studio's build ID (its dist/build-id.json) into src/build-id.ts. pi-studio without an ID
 * (not built, or a build that stopped part way) fails this build, so no bundle carries an old ID.
 */
function embedBuildIdPlugin(): Plugin {
  const file = path.join(ownSrc, "build-id.ts");
  const placeholder = '"__PI_STUDIO_BUILD_ID__"';
  return {
    name: "embed-build-id",
    transform(code, id) {
      if (path.resolve(id.split("?", 1)[0] ?? id) !== file) return null;
      const buildId = readBuildId(path.join(piStudioRoot, "dist"));
      if (!buildId) {
        throw new Error(
          `[embed-build-id] ${path.join(piStudioRoot, "dist", "build-id.json")} has no build ID: build pi-studio first`,
        );
      }
      if (!code.includes(placeholder)) throw new Error("[embed-build-id] no placeholder");
      return { code: code.replace(placeholder, JSON.stringify(buildId)), map: null };
    },
  };
}

/** Copies the files the bundle reads from its own directory (scripts/runtime-files.cjs). */
function copyRuntimeFilesPlugin(): Plugin {
  return {
    name: "copy-runtime-files",
    writeBundle(options) {
      const outDir = path.resolve(
        options.dir ?? path.dirname(options.file ?? `dist/${MAIN_BUNDLE_FILE}`),
      );
      copyRuntimeFiles(piStudioRoot, outDir);
    },
  };
}

export default defineConfig([
  // Launcher (Node.js / CJS): the public entry, dist/web-host.cjs. It loads nothing but Node's own
  // modules, cuts the environment of a --shared start, and then loads the main bundle below. The
  // cut has to come first because the main bundle requires some packages before any module of
  // its own runs. The build refuses a launcher that requires anything else (scripts/check-launcher.cjs).
  launcherBuild(`dist/${LAUNCHER_BUNDLE_FILE}`),
  // Web host (Node.js / CJS): the chat served to a browser on this PC, dist/web-host-main.cjs.
  // External like pi-studio's extension host bundle, plus ws's optional native add-ons, which ws
  // loads only when present. The Claude Agent SDK stays external and must not be inlined: it is not
  // distributed with pi-studio's package (see pi-studio's rolldown.config.ts), and a bundle that
  // inlined it would ship it. The provider imports it from the directory a Restricted access
  // process is given, or, in a standalone start, from the copy in this dist/ (scripts/runtime-files.cjs).
  {
    input: "src/main.ts",
    external: [
      "@sinclair/typebox",
      "@anthropic-ai/claude-agent-sdk",
      "bufferutil",
      "utf-8-validate",
    ],
    platform: "node",
    output: {
      file: `dist/${MAIN_BUNDLE_FILE}`,
      format: "cjs",
      sourcemap: true,
      codeSplitting: false,
      banner:
        'var __import_meta_resolve = (s) => { try { return require("url").pathToFileURL(require.resolve(s)).href; } catch { return undefined; } };',
    },
    plugins: [
      refuseVscodePlugin(),
      resolveFromPiStudioPlugin(),
      embedBuildIdPlugin(),
      piBuild.codingAgentVersionPlugin(),
      piBuild.pinPiAssetPathsPlugin(),
      piBuild.pinPiBuiltinDirsPlugin(),
      piBuild.perLoginCallbackHostPlugin(),
      piBuild.llamaExtensionPlugin(),
      thirdPartyNoticesPlugin("web-host", notices),
      shimImportMetaResolvePlugin,
      copyRuntimeFilesPlugin(),
    ],
    onLog(level, log, handler) {
      if (log.code === "EMPTY_IMPORT_META") return;
      handler(isUnresolvedLlamaExtensionImport(log) ? "error" : level, log);
    },
  },
  // Bedrock (Node / CJS): pi-studio's Bedrock entry, built here rather than copied from pi-studio's
  // dist/ so the notices above list the AWS SDK it carries. pi-studio's src/bedrock/loader.ts,
  // inlined into web-host-main.cjs, requires it from this directory on the first Bedrock request.
  {
    input: path.join(piStudioRoot, "src", "bedrock", "entry.ts"),
    platform: "node",
    output: {
      file: "dist/bedrock.cjs",
      format: "cjs",
      sourcemap: false,
      codeSplitting: false,
    },
    plugins: [refuseVscodePlugin(), thirdPartyNoticesPlugin("bedrock", notices)],
  },
]);
