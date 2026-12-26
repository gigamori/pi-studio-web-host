// audit.ts — the audit of the members' operations in a Restricted access process.
//
// One JSON object per line in `<dir>/<YYYY-MM-DD>.jsonl` (the local date of the line's time), with
// LF line ends. This process is the only writer of these files; each line is appended on its own,
// synchronously, so lines never interleave and each is on disk before the operation it records
// runs. The administrator's operations go to another file, written by the extension.
//
// Each line carries `prev`: the SHA-256 (lowercase hex) of the line before it, its UTF-8 bytes as
// written without the line end. The first line of a day follows the last line of the day before;
// the first line of the directory follows AUDIT_GENESIS. `seq` counts the lines of the directory
// from 1. This finds a line changed or removed in the middle, not lines cut off at the end, and it
// does not keep a program of the same OS user from rewriting the files.
//
// A line says who did what, where and with what result; never what was said: no message, answer or
// name text, no front proof, no access key. A message is named by the id of its session entry.

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/** What the first line of an audit directory follows. */
export const AUDIT_GENESIS = "0".repeat(64);

/** The name of a file of the members' audit. */
export const AUDIT_FILE_PATTERN = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

/** The operation that ends a run of the process; a run whose last line is another one ended without it. */
export const AUDIT_STOP_OP = "host_stop";

/** How much of a file's end is read to find its last line. */
const TAIL_BYTES = 64 * 1024;

/** "ok": done or handed to the session; "refused": not done by a rule; "failed": tried and failed. */
export type AuditResult = "ok" | "refused" | "failed";

/** What a line holds besides the time, its number, the workspace, the run and the chain. */
export interface AuditEntry {
  readonly op: string;
  readonly result?: AuditResult;
  /** A code (not free text) for a refusal, a failure or an end. */
  readonly reason?: string;
  /** The connection's id (OriginMember.connectionId). */
  readonly connection?: string;
  /** The member's id as the front sent it. */
  readonly user?: string;
  /** The origin of the members' entry the connection came through. */
  readonly origin?: string;
  readonly session?: string;
  /** Ids, codes, numbers and paths the operation names; never text a member wrote. */
  readonly detail?: Readonly<Record<string, string | number | boolean | null>>;
}

/** Whether the audit can be written now. */
export type AuditWriteState = "ok" | "failing";

/** The last line of the directory as read back: what the next one follows. */
export interface AuditTail {
  readonly hash: string;
  readonly seq: number;
  readonly op?: string;
  readonly run?: string;
}

export interface AuditLogOptions {
  readonly dir: string;
  readonly workspaceId: string;
  /** This run of the process. */
  readonly runId: string;
  readonly now?: () => Date;
  /** Append `text` to `file`; throws when it cannot. */
  readonly append?: (file: string, text: string) => void;
  /** The state changed: failing (with the error's code), or writable again. */
  readonly stateChanged?: (state: AuditWriteState, code?: string) => void;
}

/** SHA-256 (lowercase hex) of a line, its UTF-8 bytes without the line end. */
export function auditLineHash(line: string): string {
  return createHash("sha256").update(line, "utf8").digest("hex");
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, "0");
}

/** The local date of `time`: the name of the file its line goes to, without `.jsonl`. */
export function auditDateOf(time: Date): string {
  return `${time.getFullYear()}-${pad(time.getMonth() + 1)}-${pad(time.getDate())}`;
}

/** `time` in ISO 8601 with the local offset, to the millisecond. */
export function auditTimeOf(time: Date): string {
  const offset = -time.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const abs = Math.abs(offset);
  return (
    `${auditDateOf(time)}T${pad(time.getHours())}:${pad(time.getMinutes())}:` +
    `${pad(time.getSeconds())}.${pad(time.getMilliseconds(), 3)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

/** A file of the audit cannot be read as one: its end is not a whole line of the audit. */
export class AuditFileBroken extends Error {
  readonly code = "EAUDITBROKEN";
}

/** The last line of `file`, or undefined when the file is empty. Throws AuditFileBroken. */
function lastLineOf(file: string): string | undefined {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return undefined;
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    const text = buffer.toString("utf8");
    if (!text.endsWith("\n")) throw new AuditFileBroken(`${file} does not end with a whole line`);
    const body = text.slice(0, -1);
    const start = body.lastIndexOf("\n");
    if (start < 0 && length < size) throw new AuditFileBroken(`${file} has a line too long`);
    return body.slice(start + 1);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The last line of the audit in `dir`: the newest day's file that has a line. A directory without
 * one starts the chain at AUDIT_GENESIS. Throws when that line is not a line of the audit.
 */
export function readAuditTail(dir: string): AuditTail {
  const files = fs
    .readdirSync(dir)
    .filter((name) => AUDIT_FILE_PATTERN.test(name))
    .sort()
    .reverse();
  for (const name of files) {
    const line = lastLineOf(path.join(dir, name));
    if (line === undefined) continue;
    let parsed: { seq?: unknown; op?: unknown; run?: unknown };
    try {
      parsed = JSON.parse(line) as typeof parsed;
    } catch {
      throw new AuditFileBroken(`the last line of ${name} is not JSON`);
    }
    if (!Number.isInteger(parsed.seq) || (parsed.seq as number) < 1) {
      throw new AuditFileBroken(`the last line of ${name} has no line number`);
    }
    return {
      hash: auditLineHash(line),
      seq: parsed.seq as number,
      ...(typeof parsed.op === "string" ? { op: parsed.op } : {}),
      ...(typeof parsed.run === "string" ? { run: parsed.run } : {}),
    };
  }
  return { hash: AUDIT_GENESIS, seq: 0 };
}

/** The error code to report for `error` (no message: it may hold a path the notice need not show). */
function codeOf(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : "EUNKNOWN";
}

/**
 * The writer of one audit directory. `open()` is the start check: it makes the directory and reads
 * the last line back. `record()` appends one line and says whether it is written; while it cannot
 * write, the state is "failing" and each `record()` tries again, from the last line on disk. A line
 * that could not be written is not written later.
 */
export class AuditLog {
  readonly dir: string;
  private readonly workspaceId: string;
  private readonly runId: string;
  private readonly now: () => Date;
  private readonly append: (file: string, text: string) => void;
  private readonly stateChanged: ((state: AuditWriteState, code?: string) => void) | undefined;
  /** What the next line follows; undefined until it is read again from disk. */
  private tail: AuditTail | undefined;
  private writeState: AuditWriteState = "ok";

  constructor(options: AuditLogOptions) {
    this.dir = options.dir;
    this.workspaceId = options.workspaceId;
    this.runId = options.runId;
    this.now = options.now ?? (() => new Date());
    this.append = options.append ?? ((file, text) => fs.appendFileSync(file, text, "utf8"));
    this.stateChanged = options.stateChanged;
  }

  /** Make the directory and read its last line. Throws when either cannot be done. */
  open(): AuditTail {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.tail = readAuditTail(this.dir);
    return this.tail;
  }

  get state(): AuditWriteState {
    return this.writeState;
  }

  /** Append the line of `entry`; false when it could not be written (the operation must not run). */
  record(entry: AuditEntry): boolean {
    try {
      this.tail ??= readAuditTail(this.dir);
      const time = this.now();
      const seq = this.tail.seq + 1;
      const line = JSON.stringify({
        time: auditTimeOf(time),
        seq,
        workspace: this.workspaceId,
        run: this.runId,
        connection: entry.connection ?? null,
        user: entry.user ?? null,
        origin: entry.origin ?? null,
        session: entry.session ?? null,
        op: entry.op,
        result: entry.result ?? "ok",
        reason: entry.reason ?? null,
        detail: entry.detail ?? {},
        prev: this.tail.hash,
      });
      this.append(path.join(this.dir, `${auditDateOf(time)}.jsonl`), `${line}\n`);
      this.tail = { hash: auditLineHash(line), seq, op: entry.op, run: this.runId };
      if (this.writeState !== "ok") {
        this.writeState = "ok";
        this.stateChanged?.("ok");
      }
      return true;
    } catch (error) {
      // Read the end again before the next line: a line written in part breaks the file, which
      // keeps the audit failing until the administrator mends it.
      this.tail = undefined;
      if (this.writeState !== "failing") {
        this.writeState = "failing";
        this.stateChanged?.("failing", codeOf(error));
      }
      return false;
    }
  }
}
