// launcher.ts — entry of the public bundle dist/web-host.cjs (`node dist/web-host.cjs ...`).
//
// A Restricted access process (`--member`, started by the extension) cuts its environment to an
// allowlist before any code that could read the environment runs. The main bundle (web-host-main.cjs) holds the packages the host imports, and
// some of them are loaded with `require` at the top of that file, ahead of any module of ours. So
// the cut cannot live in the main bundle: this launcher does it, then loads the main bundle.
//
// The launcher imports Node's own modules and ./shared-env.ts, which imports nothing; the build
// refuses a launcher that requires anything else (scripts/check-launcher.cjs). Keep it that way.
// A normal start (no `--member`) changes nothing but the extra `require`.

import * as path from "node:path";
import { MAIN_BUNDLE_FILE } from "./bundle-names.ts";
import { argvRequestsMember, publishRemovedAtBoot, pruneSharedEnv } from "./shared-env.ts";

const argv = process.argv.slice(2);
if (argvRequestsMember(argv)) {
  publishRemovedAtBoot(globalThis, pruneSharedEnv(process.env));
}

// The path is built at run time so that the bundler leaves this call as it is.
require(path.join(__dirname, MAIN_BUNDLE_FILE));
