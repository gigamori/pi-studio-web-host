// shared-env.ts — the environment of a shared host (shared-host design L4, "環境変数").
//
// A host started with `--member` serves people other than its owner, and every process the agent
// starts (the bash tool, hooks, scripts) inherits this process's environment. So the environment
// is cut down to an allowlist of names before anything else in the bundle runs: a key the owner
// exported in the shell that started the host (an API token, a cloud credential) is then not in
// the process at all. Provider credentials come from pi's `auth.json` or a provider's own login,
// never from the environment, in this mode.
//
// This file imports nothing, so the launcher (launcher.ts), which may load nothing but Node's own
// modules, can run it before the main bundle is loaded.

const REMOVED_AT_BOOT_KEY = Symbol.for("pi-studio-web-host:shared-env-removed-at-boot");

/** The launcher's side of the hand-over: the names the cut removed, left on `scope` for the main bundle. */
export function publishRemovedAtBoot(scope: object, names: readonly string[]): void {
  (scope as Record<symbol, unknown>)[REMOVED_AT_BOOT_KEY] = [...names];
}

/**
 * The main bundle's side: the names the launcher removed, or undefined when it did not cut (a start
 * without `--member`, or the main bundle started on its own). Reads once and clears the hand-over.
 */
export function takeRemovedAtBoot(scope: object): readonly string[] | undefined {
  const slot = scope as Record<symbol, unknown>;
  const value = slot[REMOVED_AT_BOOT_KEY];
  delete slot[REMOVED_AT_BOOT_KEY];
  return Array.isArray(value) && value.every((v) => typeof v === "string")
    ? (value as string[])
    : undefined;
}

/**
 * Whether `argv` (without the node binary and the script) holds `--member` anywhere: a Restricted
 * access process, which the extension starts. Any place counts, so a line that only looks like
 * another start is cut too; args.ts refuses a member line with anything else on it.
 */
export function argvRequestsMember(argv: readonly string[]): boolean {
  return argv.includes("--member");
}

/**
 * The names kept, exactly. The first block is the design's initial list; the second block holds
 * the Windows names that its `PROGRAMFILES*` entry stands for and that tools need to find the
 * system (`SYSTEMDRIVE`, `PROGRAMW6432`, `COMMONPROGRAMW6432`); none of them carries a secret.
 * `PI_CODING_AGENT_DIR` is kept so the owner's agent directory still resolves; the session and
 * config directory variables are not, because the shared host names its own directories.
 */
export const KEPT_NAMES: ReadonlySet<string> = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "USERNAME",
  "COMPUTERNAME",
  "OS",
  "NUMBER_OF_PROCESSORS",
  "LANG",
  "TERM",
  "MSYSTEM",
  "PI_CODING_AGENT_DIR",
  "PI_OFFLINE",
  "SYSTEMDRIVE",
  "PROGRAMW6432",
  "COMMONPROGRAMW6432",
]);

/** The name families kept: `PROGRAMFILES` and `PROGRAMFILES(X86)`, `PROCESSOR_*`, `LC_*`. */
export const KEPT_PREFIXES: readonly string[] = [
  "PROGRAMFILES",
  "COMMONPROGRAMFILES",
  "PROCESSOR_",
  "LC_",
];

/** Set after the cut, whatever the owner's shell held: no `.pyc` in the extension's install dir. */
export const SHARED_ENV_FORCED: Readonly<Record<string, string>> = Object.freeze({
  PYTHONDONTWRITEBYTECODE: "1",
});

/** Windows names are case-insensitive and are matched upper-cased; elsewhere they are exact. */
function normalizedName(name: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? name.toUpperCase() : name;
}

/** Whether the shared host keeps the variable `name`. */
export function sharedEnvKeeps(
  name: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  // `=C:` and the like are the shell's per-drive directories on Windows, not settings.
  if (name.startsWith("=")) return true;
  const key = normalizedName(name, platform);
  return (
    Object.hasOwn(SHARED_ENV_FORCED, key) ||
    KEPT_NAMES.has(key) ||
    KEPT_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

/**
 * Remove every variable of `env` that is not on the allowlist, then set the forced ones, in place
 * (pass `process.env`). Returns the names removed. Idempotent.
 */
export function pruneSharedEnv(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const removed: string[] = [];
  for (const name of Object.keys(env)) {
    if (sharedEnvKeeps(name, platform)) continue;
    delete env[name];
    removed.push(name);
  }
  Object.assign(env, SHARED_ENV_FORCED);
  return removed;
}
