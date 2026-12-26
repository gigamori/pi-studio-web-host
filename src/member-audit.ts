// member-audit.ts — which message of a member's page is an operation of the audit (audit.ts), and
// what its line says; and the lines of the files a member uploads and downloads, and of the record
// of the files a run made. Only ids, codes, numbers, fixed words and the absolute paths of those
// files: never the text of a message, an answer, a name or a command's argument, nor a file's
// contents.

import {
  BROWSER_ACCESS_FILE_PLACES,
  type BrowserAccessFilesRecord,
} from "pi-studio/src/core/browser-access-files.ts";
import { classifyCommandLabel } from "pi-studio/src/core/command-policy.ts";
import type { SharedDownloadRefusal } from "pi-studio/src/core/shared-host-download.ts";
import type { SharedUploadFailure } from "pi-studio/src/core/shared-host-policy.ts";
import type { HostBoundMsg } from "pi-studio/src/webview/protocol.ts";
import type { AuditEntry } from "./audit.ts";

/** What a member is told when the audit cannot record an operation, which is then not done. */
export const AUDIT_REFUSAL_TEXT =
  "This was not done: Restricted access cannot record it in its audit log now. Please tell the administrator.";

/** What a member's page says when the audit refuses a new connection. */
export const AUDIT_CLOSE_TEXT =
  "Restricted access cannot record its audit log now, so it takes no new connection. Please tell the administrator, then open this page again later.";

const ID = /^[A-Za-z0-9._:@+-]{1,128}$/;
const KIND = /^[a-z_]{1,40}$/;
const THINKING_LEVELS: ReadonlySet<string> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
/** Built-ins that only show something on the page that ran them. */
const SHOWING_BUILTINS: ReadonlySet<string> = new Set([
  "/model",
  "/session",
  "/copy",
  "/resume",
  "/help",
  "/hotkeys",
]);

/** What a member is told when a send's attachments could not be saved; nothing is sent. */
export const UPLOAD_FAILED_TEXT =
  "Not sent: an attached file could not be saved. Send it again, or without that file.";

/** What a member's download page says when no connection of that member shows the session. */
export const DOWNLOAD_NOT_SHOWN_TEXT =
  "This file can be downloaded only from a chat you have open in Restricted access.";

/** The op and detail of a line; who and where come from the connection. */
export type MemberOperation = Pick<AuditEntry, "op" | "detail">;

/** The op, result, reason and detail of a line; who and where come from the caller. */
export type MemberLine = Pick<AuditEntry, "op" | "result" | "reason" | "detail">;

/** Why a file a member sent was not saved, as an `upload` line says it. */
export type UploadFailureReason =
  /** The attachment had no content the page should send (not base64 text). */
  | "invalid"
  /** The session's scratch directory could not be made or was redirected. */
  | "scratch"
  /** The path would leave the scratch directory (a link or a hard link in it). */
  | "outside_scratch"
  /** Every numbered name was taken. */
  | "names_taken"
  /** The file system refused the directory or the write. */
  | "write_failed";

const UPLOAD_FAILURES: Readonly<Record<SharedUploadFailure, UploadFailureReason>> = {
  "outside-scratch": "outside_scratch",
  "names-taken": "names_taken",
  "write-failed": "write_failed",
};

/** The reason of an `upload` line for a failure of `saveSharedUpload`. */
export function uploadFailureReason(code: SharedUploadFailure): UploadFailureReason {
  return UPLOAD_FAILURES[code] ?? "write_failed";
}

/** The line of a file a member uploaded and the host saved: where, how large, its SHA-256. */
export function uploadLine(saved: {
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}): MemberLine {
  return { op: "upload", detail: { path: saved.path, size: saved.size, sha256: saved.sha256 } };
}

/**
 * The line of a file a member uploaded that was not saved: no path (none was made), and the size
 * and SHA-256 of what was sent when there was something to read.
 */
export function uploadFailedLine(
  reason: UploadFailureReason,
  sent?: { readonly size: number; readonly sha256: string },
): MemberLine {
  return {
    op: "upload",
    result: "failed",
    reason,
    detail: { path: null, size: sent?.size ?? null, sha256: sent?.sha256 ?? null },
  };
}

/** Why a download was refused, as a `download` line says it. */
export type DownloadRefusalReason =
  /** No connection of the member who asked shows the session. */
  | "not_shown"
  /** The session is a view of the VS Code history. */
  | "history_view"
  /** The session's Workspace Sandbox has not published its read policy. */
  | "no_read_policy"
  /** The judged path is outside every read root of the session. */
  | "outside_read_roots"
  /** A place no session may read: a closed directory, another session's scratch, `.pi/mcp.json`. */
  | "closed"
  /** The owner's access rules give no read access, or could not be checked. */
  | "access_rules"
  /** A link takes the path to a place the session may not read. */
  | "linked"
  /** Nothing is there. */
  | "not_found"
  /** It is not a regular file. */
  | "not_a_file"
  /** The file has more than one hard link. */
  | "hard_link"
  /** When the server opened it, another file was there. */
  | "replaced"
  /** The server could not open it. */
  | "unopened";

const DOWNLOAD_REFUSALS: Readonly<Record<SharedDownloadRefusal, DownloadRefusalReason>> = {
  "outside-read-roots": "outside_read_roots",
  closed: "closed",
  "access-rules": "access_rules",
  linked: "linked",
  "not-found": "not_found",
  "not-a-file": "not_a_file",
  "hard-link": "hard_link",
};

/** The reason of a `download` line for a refusal of `sharedDownloadDecision`. */
export function downloadRefusalReason(reason: SharedDownloadRefusal): DownloadRefusalReason {
  return DOWNLOAD_REFUSALS[reason];
}

/**
 * The status a refused download is answered with: 404 when there is no file to give (nothing, or
 * not a regular file, there, or the server could not open it), else 403.
 */
export const DOWNLOAD_REFUSAL_STATUS: Readonly<Record<DownloadRefusalReason, 403 | 404>> = {
  not_shown: 403,
  history_view: 403,
  no_read_policy: 403,
  outside_read_roots: 403,
  closed: 403,
  access_rules: 403,
  linked: 403,
  not_found: 404,
  not_a_file: 404,
  hard_link: 403,
  replaced: 403,
  unopened: 404,
};

/**
 * The line of a download: the absolute path judged (null when the refusal came before a path was
 * judged), and the size the server gave. A refusal is "refused", an open that failed "failed".
 */
export function downloadLine(
  outcome:
    | { readonly given: true; readonly path: string; readonly size: number }
    | {
        readonly given: false;
        readonly path: string | null;
        readonly reason: DownloadRefusalReason;
      },
): MemberLine {
  if (outcome.given) {
    return { op: "download", detail: { path: outcome.path, size: outcome.size } };
  }
  return {
    op: "download",
    result: outcome.reason === "unopened" ? "failed" : "refused",
    reason: outcome.reason,
    detail: { path: outcome.path, size: null },
  };
}

/** The `what` of the system write that records the files a run made (`browser-access-files`). */
export const FILES_RECORD_WRITE = "browser_access_files";

/**
 * The line of a record of the files a run made, written to the session with no writer: the entry's
 * id and how many rows it has in each place (no path: the entry holds them).
 */
export function filesRecordLine(entryId: string, record: BrowserAccessFilesRecord): MemberLine {
  const rows: Record<string, number> = {};
  for (const place of BROWSER_ACCESS_FILE_PLACES) {
    rows[place] = record.rows.filter((row) => row.place === place).length;
  }
  return {
    op: "system_write",
    detail: { what: FILES_RECORD_WRITE, entry: idOf(entryId), ...rows },
  };
}

function idOf(value: unknown): string | null {
  return typeof value === "string" && ID.test(value) ? value : null;
}

function levelOf(value: unknown): string | null {
  return typeof value === "string" && THINKING_LEVELS.has(value.trim()) ? value.trim() : null;
}

/** A message's kind as a line may say it: a protocol word, else "unknown". */
export function messageKindOf(kind: unknown): string {
  return typeof kind === "string" && KIND.test(kind) ? kind : "unknown";
}

/** The operation a command label runs, or undefined for one that only shows something. */
function commandOperation(label: string): MemberOperation | undefined {
  const command = classifyCommandLabel(label);
  switch (command.kind) {
    case "rolePick":
    case "hotkeys":
    case "insert":
      return undefined;
    case "name":
      return command.arg === undefined ? undefined : { op: "rename" };
    case "thinking":
      return command.arg === undefined
        ? undefined
        : { op: "thinking", detail: { level: levelOf(command.arg) } };
    case "arg":
      return command.name === "model" ? { op: "model" } : { op: "command" };
    case "builtin":
      if (command.name === "/new") return { op: "new_session" };
      if (command.name === "/compact") return { op: "compact" };
      if (SHOWING_BUILTINS.has(command.name)) return undefined;
      return { op: "command", detail: { name: command.name } };
    default:
      return { op: "command" };
  }
}

/**
 * The operation `action` (a page's message, or the action of a composer message) is, or undefined
 * when it only shows something on its own page. A message that changes a session and is not named
 * here is recorded by the caller as a "message" of its kind.
 */
export function memberOperationOf(action: HostBoundMsg): MemberOperation | undefined {
  switch (action.kind) {
    case "submit":
    case "submit_rich": {
      const line = typeof action.text === "string" ? action.text.trim() : "";
      return line.startsWith("/")
        ? commandOperation(line)
        : { op: "send", detail: { mode: "prompt" } };
    }
    case "steer":
      return { op: "send", detail: { mode: "steer" } };
    case "follow_up":
      return { op: "send", detail: { mode: "follow_up" } };
    case "edit_and_resend":
      return { op: "send", detail: { mode: "edit", entry: idOf(action.entryId) } };
    case "cancel":
      return { op: "abort" };
    case "ask_user_result":
    case "confirm_result":
    case "input_result":
      return { op: "answer", detail: { kind: action.kind } };
    case "pick_item":
      if (action.pickerId === "resume") return { op: "resume" };
      if (action.pickerId === "fork") return { op: "fork", detail: { entry: idOf(action.itemId) } };
      return { op: "answer", detail: { kind: "pick_item" } };
    case "set_thinking":
      return { op: "thinking", detail: { level: levelOf(action.level) } };
    case "model_thinking_set":
    case "model_thinking_clear":
      return { op: "thinking", detail: { kind: action.kind } };
    case "apply_model":
      return { op: "model" };
    case "compact":
      return { op: "compact" };
    case "rename":
    case "tab_rename":
      return { op: "rename" };
    case "fork":
      return { op: "fork", detail: { latest: (action as { latest?: unknown }).latest === true } };
    case "fork_from":
      return { op: "fork", detail: { entry: idOf(action.entryId) } };
    case "new_session":
      return { op: "new_session" };
    case "exec_command":
      return commandOperation(typeof action.label === "string" ? action.label : "");
    default:
      return undefined;
  }
}
