// shared-host.ts — what the web host decides for itself in the shared mode (`--member`).
//
// The policy itself (the fixed settings, the session and scratch directories) is pi-studio's
// `core/shared-host-policy.ts`; this file holds what only the host knows: where the data lives,
// and which settings are read from the owner's user settings alone.

import * as path from "node:path";
import { CADDY_DIR_SETTING } from "pi-studio/src/browser-access-config.ts";
import { resolveCaddyDir } from "pi-studio/src/browser-caddy-files.ts";
import {
  sharedClosedDirectories,
  type SharedHostPolicyOptions,
} from "pi-studio/src/core/shared-host-policy.ts";
import { resolveFlatSessionDir } from "pi-studio/src/session-list.ts";

/** The shared host's data root: sessions, scratch and the taskflow state of its users. */
export function sharedDataRoot(agentDir: string): string {
  return path.join(agentDir, "pi-studio-web", "shared");
}

/**
 * In the shared mode every setting is read from the owner's user settings and the defaults only
 * (WebConfig's `ownerSettingsOnly`): a workspace's `.vscode/settings.json` cannot loosen the
 * guards, point the shell review at another model, or turn on what the owner left off. These keys
 * are the exception: they describe one workspace, so only the workspace's value is read.
 */
export const SHARED_WORKSPACE_ONLY_KEYS: readonly string[] = [
  "pi.browserAccess.restricted.auditDir",
  "pi.browserAccess.restricted.shareVsCodeHistory",
];

interface SettingsReader {
  get(key: string): unknown;
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/**
 * Why the shared mode cannot start with this shell review, or undefined. With the llm engine and
 * no provider and model of the owner's, the session's model would judge the commands, and a
 * member chooses that model.
 */
export function sharedShellReviewProblem(
  config: SettingsReader,
  userSettingsPath: string,
): string | undefined {
  if (config.get("pi.workspaceSandbox.shellReviewEngine") !== "llm") return undefined;
  if (
    text(config.get("pi.workspaceSandbox.shellReviewProvider")) !== "" &&
    text(config.get("pi.workspaceSandbox.shellReviewModel")) !== ""
  ) {
    return undefined;
  }
  return `shared mode needs the model that judges shell commands: set both "pi.workspaceSandbox.shellReviewProvider" and "pi.workspaceSandbox.shellReviewModel" in ${userSettingsPath}, then start it again.`;
}

/** The Caddy directory of the owner's settings (`pi.browserAccess.caddyDir`). */
export function ownerCaddyDir(config: SettingsReader, agentDir: string): string {
  const caddy = resolveCaddyDir(text(config.get(CADDY_DIR_SETTING)), agentDir);
  if ("error" in caddy) throw new Error(caddy.error);
  return caddy.dir;
}

/**
 * The shared host policy's options from the owner's settings: the scratch root, the writable
 * paths, and the directories no member path may reach (the Open in Browser keys, the Caddy
 * directory, the shared history, and the VS Code session directories). `extraClosed` adds
 * directories no member path may reach either (the extension's session directories of the
 * workspace, which a Restricted access process is told).
 */
export function sharedPolicyOptions(
  config: SettingsReader,
  agentDir: string,
  cwd: string,
  extraClosed: readonly string[] = [],
): SharedHostPolicyOptions {
  const caddyDir = ownerCaddyDir(config, agentDir);
  const flat = resolveFlatSessionDir();
  const writable = config.get("pi.browserAccess.restricted.writablePaths");
  return {
    workspaceFolders: [cwd],
    scratchRoot: text(config.get("pi.browserAccess.restricted.scratchDir")),
    writablePaths: Array.isArray(writable)
      ? writable.filter((p): p is string => typeof p === "string")
      : [],
    closedDirectories: sharedClosedDirectories({
      agentDir,
      caddyDir,
      sharedDataDir: sharedDataRoot(agentDir),
      sessionDirs: [path.join(agentDir, "sessions"), ...(flat ? [flat] : [])],
      extra: extraClosed,
    }),
  };
}
