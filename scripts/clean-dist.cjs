// Remove dist/ before a build: the build writes in place, so a file the current build no longer
// produces would survive. Everything under dist/ is a product of the build (rolldown and the copy
// of the runtime files, which follows links); it holds no link to pi-studio.

const fs = require("node:fs");
const path = require("node:path");

fs.rmSync(path.join(__dirname, "..", "dist"), { recursive: true, force: true });
