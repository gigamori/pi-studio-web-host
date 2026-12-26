// member-checks.ts — what a Restricted access process (`--member`) checks before it says `ready`.
// Each check ends in a refusal (MemberStartRefusal) when what it needs is missing or wrong: the
// process then sends `fatal` and ends. It never starts in a weaker mode instead.

import * as fs from "node:fs";
import * as path from "node:path";
import { processAlive } from "pi-studio/src/browser-directory.ts";
import { buildIdsMatch } from "pi-studio/src/web-host-ipc.ts";
import { webHostFolderOf } from "pi-studio/src/web-host-directory.ts";

/** Why the process cannot start; the message goes to the parent in `fatal`, so it holds no secret. */
export class MemberStartRefusal extends Error {}

/** Refuse a parent of another build than this bundle's. */
export function checkBuildId(embedded: string, fromParent: string): void {
  if (!buildIdsMatch(embedded, fromParent)) {
    throw new MemberStartRefusal(
      "the Restricted access files are of another build than the extension (build ID). Install the extension again.",
    );
  }
}

/** Remove a `#` comment from a line of a Caddyfile (a `#` that starts a token). */
function withoutComment(line: string): string {
  const match = /(^|\s)#/.exec(line);
  return match ? line.slice(0, match.index) : line;
}

/**
 * Whether the Caddyfile text opens with a global options block that has `admin off` directly in
 * it. Anything else (no global block, `admin` with an address, `admin off` inside a nested block)
 * is not.
 */
export function caddyfileHasAdminOff(text: string): boolean {
  const lines = text
    .split(/\r?\n/)
    .map((line) => withoutComment(line).trim())
    .filter((line) => line.length > 0);
  if (lines[0] !== "{") return false;
  let depth = 1;
  for (const line of lines.slice(1)) {
    if (depth === 1 && /^admin\s+off$/.test(line)) return true;
    for (const c of line) {
      if (c === "{") depth++;
      else if (c === "}") depth--;
    }
    if (depth <= 0) return false;
  }
  return false;
}

/**
 * The wrapper Caddyfile the pi-studio-caddy skill writes, `<caddyDir>/Caddyfile`: when it is there
 * it must turn the admin API off, or the process refuses to start (a member's shell could change
 * the front through the API). When it is not there the administrator runs Caddy another way, and
 * the returned notice says that keeping the admin API from this PC's processes is theirs to do.
 */
export function checkCaddyAdmin(caddyDir: string): string | undefined {
  const file = path.join(caddyDir, "Caddyfile");
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return `${file} is not there: Caddy is run another way. Make sure Caddy's admin API cannot be used by the processes of this PC (admin off), as members' shell commands run on it.`;
    }
    throw new MemberStartRefusal(`${file} cannot be read, so "admin off" cannot be checked.`);
  }
  if (!caddyfileHasAdminOff(text)) {
    throw new MemberStartRefusal(
      `${file} does not turn Caddy's admin API off: its global options block must have "admin off". Write it again with /skill:pi-studio-caddy, restart Caddy, then start Restricted access again.`,
    );
  }
  return undefined;
}

/** The members' entry origins: every entry an http(s) origin, and at least one. */
export function checkMemberOrigins(value: unknown, setting: string): string[] {
  const entries = Array.isArray(value) ? value : [];
  if (entries.length === 0) {
    throw new MemberStartRefusal(`"${setting}" has no origin: members have no entry.`);
  }
  const origins: string[] = [];
  for (const entry of entries) {
    let ok = false;
    if (typeof entry === "string") {
      try {
        const url = new URL(entry);
        ok = (url.protocol === "http:" || url.protocol === "https:") && url.origin === entry;
      } catch {
        ok = false;
      }
    }
    if (!ok) {
      throw new MemberStartRefusal(
        `"${setting}" has an entry that is not an http(s) origin such as https://pc.example:8444.`,
      );
    }
    origins.push(entry as string);
  }
  return origins;
}

/** The ports to try, in order: the last one first when it is in the range, then the range. */
export function memberPortOrder(
  range: { readonly base: number; readonly count: number },
  lastPort?: number,
): number[] {
  const ports = Array.from({ length: range.count }, (_, i) => range.base + i);
  return lastPort !== undefined && ports.includes(lastPort)
    ? [lastPort, ...ports.filter((p) => p !== lastPort)]
    : ports;
}

/** The lock file of one workspace: one Restricted access process per workspace id. */
export function workspaceLockFileOf(agentDir: string, workspaceId: string): string {
  return path.join(webHostFolderOf(agentDir), "locks", `${workspaceId}.lock`);
}

export interface WorkspaceLock {
  /** Remove the lock file when it still names this process. */
  release(): void;
}

export interface WorkspaceLockOptions {
  readonly pid?: number;
  readonly isAlive?: (pid: number) => boolean;
  /** How long to wait for a process that holds the lock to end (it may be stopping). */
  readonly waitMs?: number;
  readonly pollMs?: number;
}

/** The pid a lock file names, or undefined when it names none (being written, or broken). */
function lockHolder(file: string): number | undefined {
  try {
    const text = fs.readFileSync(file, "utf8").trim();
    const pid = /^\d+$/.test(text) ? Number(text) : Number.NaN;
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Take the lock of `workspaceId`: a file made with `wx` that holds this process's pid. A lock whose
 * process is gone is taken over; one whose process lives is waited for up to `waitMs` (that
 * process may be stopping), and then refused. A file that names no pid for that long is taken
 * over too (a process that ended between making it and writing it).
 */
export async function acquireWorkspaceLock(
  agentDir: string,
  workspaceId: string,
  options: WorkspaceLockOptions = {},
): Promise<WorkspaceLock> {
  const pid = options.pid ?? process.pid;
  const isAlive = options.isAlive ?? processAlive;
  const waitMs = options.waitMs ?? 15_000;
  const pollMs = options.pollMs ?? 250;
  const file = workspaceLockFileOf(agentDir, workspaceId);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      fs.writeFileSync(file, String(pid), { flag: "wx", mode: 0o600 });
      // Two processes that took over the same stale lock at once: the one whose pid is not in
      // the file now lost.
      if (lockHolder(file) !== pid) {
        throw new MemberStartRefusal("another Restricted access process took this workspace.");
      }
      return {
        release: () => {
          if (lockHolder(file) !== pid) return;
          try {
            fs.unlinkSync(file);
          } catch {
            // Already gone.
          }
        },
      };
    } catch (error) {
      if (error instanceof MemberStartRefusal) throw error;
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new MemberStartRefusal(
          `the lock of this workspace cannot be made in ${path.dirname(file)}.`,
        );
      }
    }
    const holder = lockHolder(file);
    const stale = holder === undefined ? Date.now() >= deadline : !isAlive(holder);
    if (stale) {
      try {
        fs.unlinkSync(file);
      } catch {
        // Another process took it over first; the next round sees its file.
      }
      continue;
    }
    if (Date.now() >= deadline) {
      throw new MemberStartRefusal(
        `Restricted access already runs for this workspace (process ${holder}).`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}
