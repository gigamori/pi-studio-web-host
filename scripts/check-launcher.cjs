/**
 * Post-build guard for the launcher, dist/web-host.cjs (src/launcher.ts).
 *
 * A `--member` host cuts its environment in the launcher, before the main bundle is loaded. That
 * holds only while the launcher loads nothing that could read the environment first: every
 * `require` of the launcher must name a Node built-in, except one, the load of the main bundle,
 * and that one must come after the cut. The check reads the generated file, so it sees what the
 * bundler produced, not what the source says. Anything it cannot classify fails the build.
 *
 * Usage: node scripts/check-launcher.cjs [launcher]   (default dist/web-host.cjs)
 */
const fs = require("node:fs");
const { builtinModules } = require("node:module");
const path = require("node:path");

const MAIN_BUNDLE_FILE = "web-host-main.cjs";
/** A name from SHARED_ENV_FORCED (src/shared-env.ts): inlined into the launcher by the cut. */
const CUT_MARKER = "PYTHONDONTWRITEBYTECODE";

function isBuiltin(specifier) {
  return specifier.startsWith("node:") || builtinModules.includes(specifier);
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether `arg` is `<path module>.join(__dirname, <file>)`, where <file> is the main bundle's name
 * as a literal or as a name the source binds to that literal (the bundler may keep the constant).
 */
function isMainBundleLoad(source, arg, mainBundleFile) {
  const join = /^[\w$]+\.join\(__dirname, (?:([\w$]+)|(["'])([^"']*)\2)\)$/.exec(arg);
  if (!join) return false;
  if (join[3] !== undefined) return join[3] === mainBundleFile;
  const binding = new RegExp(
    `\\b(?:const|let|var) ${escapeRegExp(join[1])} = "${escapeRegExp(mainBundleFile)}";`,
  );
  return binding.test(source);
}

/**
 * Checks the launcher source. Returns what it found; throws with the reason when the launcher
 * loads something other than Node built-ins before the main bundle, or loads the main bundle
 * before the cut.
 */
function checkLauncher(source, mainBundleFile = MAIN_BUNDLE_FILE) {
  const fail = (reason) => {
    throw new Error(`[check-launcher] ${reason}`);
  };

  // Every use of `require`, or of a name that wraps it, must be a plain call.
  if (
    /\b__require\b|\bcreateRequire\b|\bprocess\.binding\b|\bimport\s*\(|\bimport\s+[\w{*"']/.test(
      source,
    )
  ) {
    fail(
      "the launcher loads modules in a way this check does not classify (import, __require, createRequire)",
    );
  }
  const uses = [...source.matchAll(/\brequire\b/g)];
  const calls = [...source.matchAll(/\brequire\s*\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g)];
  if (uses.length !== calls.length) {
    fail("the launcher uses `require` other than as a direct call (require.resolve, an alias)");
  }

  const builtins = [];
  const mains = [];
  for (const call of calls) {
    const arg = call[1].trim();
    const literal = /^(["'])([^"']*)\1$/.exec(arg);
    if (literal) {
      if (!isBuiltin(literal[2]))
        fail(`the launcher requires "${literal[2]}", which is not a Node built-in`);
      builtins.push(literal[2]);
    } else if (isMainBundleLoad(source, arg, mainBundleFile)) {
      mains.push(call.index);
    } else {
      fail(
        `the launcher requires something other than a built-in or ${mainBundleFile}: require(${arg})`,
      );
    }
  }

  if (mains.length !== 1)
    fail(`expected exactly one load of ${mainBundleFile}, found ${mains.length}`);
  const cut = source.indexOf(CUT_MARKER);
  if (cut === -1) fail("the launcher holds no environment cut");
  if (cut > mains[0]) fail(`${mainBundleFile} is loaded before the environment cut`);
  const lastCall = calls[calls.length - 1];
  if (lastCall.index !== mains[0])
    fail(`${mainBundleFile} is not the last module the launcher loads`);
  return { builtins: [...new Set(builtins)], mainBundleFile };
}

if (require.main === module) {
  const file = path.resolve(process.argv[2] ?? path.join(__dirname, "..", "dist", "web-host.cjs"));
  let result;
  try {
    result = checkLauncher(fs.readFileSync(file, "utf8"));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
  console.log(
    `[check-launcher] OK: requires only Node built-ins (${result.builtins.join(", ") || "none"}), then ${result.mainBundleFile}, after the environment cut`,
  );
}

module.exports = { checkLauncher };
