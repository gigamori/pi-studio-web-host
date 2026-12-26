// launcher-build.ts — the rolldown options of the launcher bundle (src/launcher.ts), shared by
// rolldown.config.ts and the launcher test so that both build it the same way.

import { fileURLToPath } from "node:url";
import type { InputOptions, OutputOptions } from "rolldown";

/** The launcher, written to `outFile` as CommonJS. No external package, no source map. */
export function launcherBuild(outFile: string): InputOptions & { output: OutputOptions } {
  return {
    input: fileURLToPath(new URL("./launcher.ts", import.meta.url)),
    platform: "node",
    output: { file: outFile, format: "cjs", sourcemap: false, codeSplitting: false },
  };
}
