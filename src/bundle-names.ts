// bundle-names.ts — the two files of the web host's start-up, under dist/.
//
// Imports nothing: the launcher reads it, and the launcher may load nothing but Node's own modules.

/** The public entry (`node dist/web-host.cjs`): a launcher that loads nothing but Node's own modules. */
export const LAUNCHER_BUNDLE_FILE = "web-host.cjs";

/** The bundle that holds the host and everything it imports; the launcher loads it. */
export const MAIN_BUNDLE_FILE = "web-host-main.cjs";
