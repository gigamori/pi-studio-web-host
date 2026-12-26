/**
 * The files dist/web-host.cjs reads from its own directory at run time, and the copy of them.
 *
 * The bundle carries pi's coding agent inline. The agent finds its workers, its Photon wasm, the
 * QuickJS sandbox, its README and docs, the export template and the themes next to the bundle (the
 * paths pi-studio's rolldown plugins pin; pi-studio's copy-assets.cjs places them in its dist/).
 * pi-studio's bash command parser, which the bundle carries with pi-studio's extensions, reads the
 * tree-sitter wasm files next to the bundle too.
 * Neither the bundle nor the page needs the rest of pi-studio's dist/ here: the page files, the
 * role-mode defaults and the taskflow tree are read from pi-studio's own dist/ (the extension
 * path), and pi-studio's build puts every one of these files there.
 *
 * The five JSON schemas of pi's settings, models, keybindings, theme and MCP files (schemas/) are not read
 * by the bundle: pi-studio's package requires them beside its bundles, and the test of this list
 * holds it to the same set.
 *
 * Each entry is a path under dist/, a file or a directory. A missing source fails the build: a
 * bundle without one still starts, and the feature that needs it fails only when it is used.
 *
 * The Claude Agent SDK (`node_modules/@anthropic-ai/claude-agent-sdk`) is copied for a standalone
 * start from this checkout, whose provider imports it from the bundle's location. pi-studio's
 * package does not ship it: scripts/bundle-web-host.cjs there leaves it out of dist/web-host/ and
 * does not require its files, and a Restricted access process gets the place of the SDK that the
 * extension fetched through its `init` message (src/member-claude-agent-sdk.ts). pi-studio's own
 * `pnpm package` removes the SDK from its dist/ after it built this repository, so build pi-studio
 * again (`pnpm build`) before this build when its dist/ came from a package.
 */
const fs = require("node:fs");
const path = require("node:path");

const RUNTIME_ENTRIES = [
  "worker.js",
  "image-resize-worker.js",
  "photon_rs_bg.wasm",
  "web-tree-sitter.wasm",
  "tree-sitter-bash.wasm",
  "node_modules/@sinclair/typebox",
  "node_modules/@anthropic-ai/claude-agent-sdk",
  "node_modules/quickjs-wasi",
  "pi",
  "schemas",
  "core/export-html",
  "modes/interactive/theme",
];

/** Files that must exist under dist/ once the entries are copied. */
const REQUIRED_FILES = [
  "worker.js",
  "image-resize-worker.js",
  "photon_rs_bg.wasm",
  "web-tree-sitter.wasm",
  "tree-sitter-bash.wasm",
  "node_modules/@sinclair/typebox/package.json",
  "node_modules/@anthropic-ai/claude-agent-sdk/package.json",
  "node_modules/quickjs-wasi/package.json",
  "node_modules/quickjs-wasi/quickjs.wasm",
  "pi/README.md",
  "pi/CHANGELOG.md",
  "pi/docs/codemode.md",
  "schemas/settings.schema.json",
  "schemas/models.schema.json",
  "schemas/keybindings.schema.json",
  "schemas/theme.schema.json",
  "schemas/mcp.schema.json",
  "core/export-html/template.html",
  "core/export-html/template.css",
  "core/export-html/template.js",
  "core/export-html/vendor/marked.min.js",
  "core/export-html/vendor/highlight.min.js",
  "core/export-html/vendor/marked-cjk-friendly.min.js",
  "modes/interactive/theme/dark.json",
  "modes/interactive/theme/light.json",
];

function under(root, entry) {
  return path.join(root, ...entry.split("/"));
}

/** The entries of `files` that do not exist under `distDir`. */
function missingFiles(distDir, files = REQUIRED_FILES) {
  return files.filter((file) => !fs.existsSync(under(distDir, file)));
}

/**
 * Copies each entry from `<piStudioRoot>/dist/` to `outDir`, following links, and checks the
 * required files. Returns the number of entries copied.
 */
function copyRuntimeFiles(piStudioRoot, outDir) {
  const from = path.join(piStudioRoot, "dist");
  for (const entry of RUNTIME_ENTRIES) {
    const src = under(from, entry);
    if (!fs.existsSync(src)) {
      throw new Error(`[copy-runtime-files] ${src} not found: build pi-studio first`);
    }
    const dst = under(outDir, entry);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.cpSync(src, dst, { recursive: true, dereference: true, force: true });
  }
  const missing = missingFiles(outDir);
  if (missing.length > 0) {
    throw new Error(`[copy-runtime-files] missing after the copy: ${missing.join(", ")}`);
  }
  return RUNTIME_ENTRIES.length;
}

module.exports = { RUNTIME_ENTRIES, REQUIRED_FILES, missingFiles, copyRuntimeFiles };
