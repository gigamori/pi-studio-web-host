// shared-commands.ts — the commands a shared host refuses on top of the web host's own list
// (shared-host design L8).
//
// The web host already refuses /fork, /tree, /export, /import, /trust, /sessions, /auth, /login,
// /logout, /tools, /providers, /debug, /checkpoint, /settings, /hotkeys and the shell notations
// (browser/policy.ts). The shared mode adds /share, every extension command, the taskflow
// commands that write (`/progress`, `/pj-rules`, in both spellings, and `/kanban`).
//
// The extension-command test is the SDK's own lookup, given in by the caller (ChatCore's
// `isExtensionCommand`, which asks the session's extension runner for the invocation name), not
// the menu's labels: two extensions can register one name and a label of the menu can name a
// built-in while the runner runs an extension's command under it.

import type { ClassifiedCommandLabel } from "pi-studio/src/core/command-policy.ts";
import type { CmdEntry } from "pi-studio/src/webview/protocol.ts";

/** Names refused whoever registered them (no slash, lower case). */
export const SHARED_REFUSED_NAMES: ReadonlySet<string> = new Set([
  "share",
  "progress",
  "pj-rules",
  "skill:progress",
  "skill:pj-rules",
  "kanban",
]);

/**
 * The command name a line starts with (no slash, lower case), or undefined when it does not start
 * with a slash. The name runs to the first whitespace of any kind, and the line is read after its
 * leading whitespace: wider than the SDK's own reading (a slash first, a name up to the first
 * space), so no spelling the SDK would run escapes it. Case does not matter: refusing `/Progress`
 * too costs nothing.
 */
export function slashName(text: string): string | undefined {
  const line = text.trimStart();
  if (!line.startsWith("/")) return undefined;
  const end = line.search(/\s/);
  return (end < 0 ? line.slice(1) : line.slice(1, end)).toLowerCase();
}

/** Whether a name is one the shared mode refuses by name. */
export function sharedNameRefused(name: string | undefined): boolean {
  return name !== undefined && SHARED_REFUSED_NAMES.has(name);
}

/**
 * Whether a line that is about to reach the session is refused: a refused name, or a command an
 * extension registered. `isExtensionCommand` receives the line as it is.
 */
export function sharedTextRefused(
  text: string,
  isExtensionCommand: (text: string) => boolean,
): boolean {
  const name = slashName(text);
  if (name === undefined) return false;
  return sharedNameRefused(name) || isExtensionCommand(text);
}

/**
 * Whether a command label (the menu's, or a typed line the executor reads as one) is refused.
 * Only the readings that end in a command for the session are looked at: the others are the web
 * host's own built-ins, decided by its rules.
 */
export function sharedLabelRefused(
  command: ClassifiedCommandLabel,
  isExtensionCommand: (text: string) => boolean,
): boolean {
  switch (command.kind) {
    case "default":
      return sharedTextRefused(command.label, isExtensionCommand);
    case "builtin":
      return sharedNameRefused(command.name.slice(1));
    default:
      return false;
  }
}

/** The command menu of a shared host: no extension command and no refused name. Display only. */
export function sharedMenuEntries(entries: CmdEntry[]): CmdEntry[] {
  return entries.filter(
    (entry) => entry.isExtension !== true && !sharedNameRefused(slashName(entry.label)),
  );
}
