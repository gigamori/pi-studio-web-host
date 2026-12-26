/**
 * Check that the main bundle carries the build ID pi-studio has now (pi-studio's
 * dist/build-id.json, src/build-id.ts): the build fails when pi-studio has no ID, when the bundle
 * still holds the placeholder, or when it holds another ID than pi-studio's.
 *
 * Usage: node scripts/check-build-id.cjs <bundle>
 */
const fs = require("node:fs");
const path = require("node:path");

const PLACEHOLDER = "__PI_STUDIO_BUILD_ID__";
const PATTERN = /^[0-9a-f]{32}$/;

function fail(message) {
  console.error(`check-build-id: ${message}`);
  process.exit(1);
}

const bundle = process.argv[2];
if (!bundle) fail("usage: node scripts/check-build-id.cjs <bundle>");
const piStudioRoot = fs.realpathSync(path.join(__dirname, "..", "node_modules", "pi-studio"));
const idFile = path.join(piStudioRoot, "dist", "build-id.json");
let buildId;
try {
  buildId = JSON.parse(fs.readFileSync(idFile, "utf8")).buildId;
} catch (error) {
  fail(`${idFile} cannot be read (${error.message}): build pi-studio first`);
}
if (typeof buildId !== "string" || !PATTERN.test(buildId)) fail(`${idFile} holds no build ID`);
const text = fs.readFileSync(bundle, "utf8");
if (text.includes(PLACEHOLDER)) fail(`${bundle} still holds the placeholder, not a build ID`);
if (!text.includes(JSON.stringify(buildId))) {
  fail(`${bundle} does not hold pi-studio's build ID ${buildId}: build this package again`);
}
console.log(`check-build-id: ${bundle} holds ${buildId}`);
