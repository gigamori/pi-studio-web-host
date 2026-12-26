// pi-studio-root.ts — where pi-studio is installed, found once for everything that reads from it.
//
// This package depends on pi-studio through a `file:` link, so `node_modules/pi-studio` is a link
// to a checkout. The settings defaults (package.json), the extension path (dist/) and the files
// of the page all come from that checkout, not from this package.

import * as fs from "node:fs";
import * as path from "node:path";
import { STATIC_FILES } from "pi-studio/src/browser/page.ts";

/**
 * pi-studio's root: the real location of the link's target. `resolve` is a `require.resolve`; the
 * bundle passes its own, so the root is found from where the bundle runs.
 */
export function resolvePiStudioRoot(resolve: (id: string) => string): string {
  return path.dirname(fs.realpathSync(resolve("pi-studio/package.json")));
}

/**
 * Throws when pi-studio's dist/ lacks a file of the page (the server's STATIC_FILES, which
 * copy-assets builds): it has not been built.
 */
export function assertPiStudioBuilt(root: string): void {
  const missing = STATIC_FILES.filter((file) => !fs.existsSync(path.join(root, "dist", file)));
  if (missing.length > 0) {
    throw new Error(
      `pi-studio at ${root} has not been built: dist/ lacks ${missing.join(", ")}. Build pi-studio, then start again.`,
    );
  }
}
