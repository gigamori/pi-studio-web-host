// args.ts — the command line of the web host.
//
// The host is not started by an editor, so nothing tells it which workspace to serve or which VS
// Code settings to follow: both are required and must exist, and neither is looked for.

import * as fs from "node:fs";
import * as path from "node:path";
import { DEFAULT_GRACE_MS } from "./web-chat.ts";

export const USAGE = [
  "Usage: node dist/web-host.cjs --cwd <workspace root> --vscode-settings <settings.json>",
  "                              [--port <n>] [--grace-seconds <n>] [--offline]",
  "",
  "  --cwd <dir>                the workspace root the chat works in (required)",
  "  --vscode-settings <file>   the VS Code user settings.json to follow (required)",
  "  --port <n>                 the port to listen on (default: any free port)",
  "  --grace-seconds <n>        how long sessions outlive the page, waiting for a reconnect",
  "  --offline                  set PI_OFFLINE: pi installs no package and refreshes no catalog",
].join("\n");

/** The flag of a Restricted access process, which the extension starts (member.ts). */
export const MEMBER_FLAG = "--member";

/** The command line of a Restricted access process: `--member --pi-studio-root <dir>`. */
export interface MemberArgs {
  /** pi-studio's install directory (the extension's), which holds dist/ and package.json. */
  piStudioRoot: string;
}

/** Read a Restricted access command line; anything else on it is a usage error. */
export function parseMemberArgs(argv: readonly string[]): MemberArgs {
  let member = false;
  let piStudioRoot: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === MEMBER_FLAG && !member) {
      member = true;
      continue;
    }
    if (flag === "--pi-studio-root" && piStudioRoot === undefined) {
      const value = argv[i + 1];
      if (value === undefined || value === "") throw new UsageError(`${flag} needs a value`);
      if (!path.isAbsolute(value)) throw new UsageError(`${flag} needs an absolute path`);
      piStudioRoot = path.resolve(value);
      i++;
      continue;
    }
    throw new UsageError(`Not an argument of ${MEMBER_FLAG}: ${flag}`);
  }
  if (!member) throw new UsageError(`${MEMBER_FLAG} is required`);
  if (piStudioRoot === undefined) throw new UsageError("--pi-studio-root is required");
  if (!fs.statSync(piStudioRoot, { throwIfNoEntry: false })?.isDirectory()) {
    throw new UsageError(`Not a directory: ${piStudioRoot}`);
  }
  return { piStudioRoot };
}

/** A command line that cannot be used; `main` prints it with USAGE. */
export class UsageError extends Error {}

export interface Args {
  cwd: string;
  port: number;
  vscodeSettings: string;
  graceSeconds: number;
  offline: boolean;
}

export function parseArgs(argv: readonly string[]): Args {
  let cwd: string | undefined;
  let vscodeSettings: string | undefined;
  let port = 0;
  let graceSeconds = DEFAULT_GRACE_MS / 1000;
  let offline = false;
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--offline") {
      offline = true;
      continue;
    }
    const value = argv[i + 1];
    if (
      (flag === "--cwd" ||
        flag === "--port" ||
        flag === "--vscode-settings" ||
        flag === "--grace-seconds") &&
      value === undefined
    ) {
      throw new UsageError(`${flag} needs a value`);
    }
    if (flag === "--cwd") cwd = path.resolve(value!);
    else if (flag === "--port") port = Number.parseInt(value!, 10);
    else if (flag === "--vscode-settings") vscodeSettings = path.resolve(value!);
    else if (flag === "--grace-seconds") graceSeconds = Number(value);
    else throw new UsageError(`Unknown argument: ${flag}`);
    i++;
  }
  const missing = [
    ...(cwd === undefined ? ["--cwd"] : []),
    ...(vscodeSettings === undefined ? ["--vscode-settings"] : []),
  ];
  if (cwd === undefined || vscodeSettings === undefined) {
    throw new UsageError(`${missing.join(" and ")} ${missing.length > 1 ? "are" : "is"} required`);
  }
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new UsageError(`Not a port: ${port}`);
  }
  if (!Number.isFinite(graceSeconds) || graceSeconds < 0) {
    throw new UsageError(`Not a number of seconds: ${graceSeconds}`);
  }
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new UsageError(`Not a directory: ${cwd}`);
  }
  // A settings file that is not there reads as an empty one, so a mistyped path would end as
  // "the web host is off"; it is a mistake in the arguments, and is reported as one.
  if (!fs.statSync(vscodeSettings, { throwIfNoEntry: false })?.isFile()) {
    throw new UsageError(`Not a file: ${vscodeSettings}`);
  }
  return { cwd, port, vscodeSettings, graceSeconds, offline };
}
