// web-chat.ts — the chat for the web host: ChatCore with browser faces over WebSocket and the web
// policy (web host design 2.3, 2.5).
//
// The web host: one tab, one face at a time. Restricted access (`browserHost: "restricted"`): one
// browser face per connection, each showing its own session, and each session closed on its own
// once no connection has shown it for the grace period. Every message a face sends is stamped with
// that face's id here, whatever origin the page wrote. Commands v1 does not support are refused on
// every entry (route kind, command label, typed line, shell runner, picker answer), not only hidden
// in the UI.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  AgentSession,
  ExtensionCommandContextActions,
  SessionInfo,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  claimAccessRulesWarnings,
  describeAccessRulesNotice,
  type AccessRulesWarning,
} from "pi-studio/src/access-rules-notice.ts";
import {
  CLOSE_AUDIT_UNAVAILABLE,
  CLOSE_REPLACED,
  CLOSE_SHUTDOWN,
  CLOSE_TAB_CLOSED,
} from "pi-studio/src/browser/close-codes.ts";
import { BrowserFaceHost } from "pi-studio/src/browser/face-host.ts";
import {
  browserExecCommandAllowed,
  browserMenuEntries,
  browserPickerAllowed,
  browserRefusalText,
  browserRouteAllowed,
  browserSubmitAllowed,
  browserUserBashAllowed,
  stampInboundMessage,
  viewerMessageAllowed,
  type BrowserHost,
} from "pi-studio/src/browser/policy.ts";
import type { Member } from "pi-studio/src/browser/restricted.ts";
import type {
  FaceChannel,
  RestrictedDownload,
  RestrictedSessionList,
} from "pi-studio/src/browser/server.ts";
import { CheckpointManager, type CheckpointDiffViewer } from "pi-studio/src/checkpoint-manager.ts";
import {
  BROWSER_ACCESS_FILES_TYPE,
  browserAccessFilePlaces,
  FILES_SCAN_TIME_LIMIT_MS,
  lastBrowserAccessFilesScanAt,
  scanBrowserAccessFiles,
  type BrowserAccessFilesSnapshot,
} from "pi-studio/src/core/browser-access-files.ts";
import {
  ChatCore,
  HOST_ROUTE_KINDS,
  NO_ACTIVE_SESSION_OWNER,
  type HostRouteKind,
  type HostRoutes,
  type ReceivedAttachments,
} from "pi-studio/src/core/chat-core.ts";
import {
  classifyCommandLabel,
  type ClassifiedCommandLabel,
} from "pi-studio/src/core/command-policy.ts";
import { ModelPicker } from "pi-studio/src/core/model-picker.ts";
import { currentOrigin, type OriginMember } from "pi-studio/src/core/origin-context.ts";
import type { NotifyLevel } from "pi-studio/src/core/platform.ts";
import type { SessionEntry } from "pi-studio/src/core/session-entry.ts";
import {
  sharedDownloadDecision,
  sharedReadRefusal,
} from "pi-studio/src/core/shared-host-download.ts";
import {
  saveSharedUpload,
  sharedScratchPath,
  SharedUploadError,
  sharedUploadsParagraph,
  type BrowserAccessForkRecord,
  type SharedHostPolicy,
  type SharedUploadSaved,
} from "pi-studio/src/core/shared-host-policy.ts";
import { sharedSessionReadPolicy } from "pi-studio/src/extensions/workspace-sandbox.ts";
import type { BlockedKind, SessionStatus } from "pi-studio/src/webview/session-status.ts";
import type { PostTarget } from "pi-studio/src/chat-host.ts";
import type { AccessRulesCheck } from "pi-studio/src/extensions/access-rules-service.ts";
import type {
  ChatHostBase,
  CoreSurface,
  DisposableLike,
  MementoLike,
} from "pi-studio/src/core/transport.ts";
import { ProjectSelector } from "pi-studio/src/project-selector.ts";
import { getProjectTrust, hasGatedProjectResources } from "pi-studio/src/project-trust.ts";
import { SessionTabRegistry } from "pi-studio/src/session-tab-registry.ts";
import type {
  AddressedHostBoundMsg,
  CmdEntry,
  HostBoundMsg,
  SurfaceId,
  ViewBoundMsg,
} from "pi-studio/src/webview/protocol.ts";
import {
  describeWeakenedToggles,
  findWeakenedToggles,
  weakenedTogglesSignature,
} from "pi-studio/src/workspace-toggle-notice.ts";
import {
  sharedLabelRefused,
  sharedMenuEntries,
  sharedNameRefused,
  sharedTextRefused,
  slashName,
} from "./shared-commands.ts";
import {
  forkSessionManager,
  listVsCodeHistory,
  writeHistorySnapshot,
} from "pi-studio/src/core/restricted-history.ts";
import type { AuditEntry } from "./audit.ts";
import {
  AUDIT_REFUSAL_TEXT,
  DOWNLOAD_NOT_SHOWN_TEXT,
  DOWNLOAD_REFUSAL_STATUS,
  downloadLine,
  downloadRefusalReason,
  filesRecordLine,
  memberOperationOf,
  messageKindOf,
  UPLOAD_FAILED_TEXT,
  uploadFailedLine,
  uploadFailureReason,
  uploadLine,
  type DownloadRefusalReason,
  type MemberOperation,
  type UploadFailureReason,
} from "./member-audit.ts";
import type { WebConfig } from "./web-config.ts";
import type { WebPlatformFaces } from "./web-platform.ts";
import { WRITE_TOKEN_PATTERN, WriteLocks, type WriteLockState } from "./write-lock.ts";

export { CLOSE_REPLACED, CLOSE_SHUTDOWN };

/** A browser face's backing connection, as the chat needs it. */
export type WebFaceChannel = FaceChannel;

/** The face host the shared chat code sees, plus what this host sends through. */
interface WebChatHost extends ChatHostBase {
  post(event: ViewBoundMsg): void;
}

/** In-memory MementoLike: the web host restores nothing at start (web host design H3). */
export class MemoryMemento implements MementoLike {
  private readonly values = new Map<string, unknown>();
  get<T>(key: string): T | undefined;
  get<T>(key: string, defaultValue: T): T;
  get<T>(key: string, defaultValue?: T): T | undefined {
    return this.values.has(key) ? (this.values.get(key) as T) : defaultValue;
  }
  async update(key: string, value: unknown): Promise<void> {
    this.values.set(key, value);
  }
}

/** How long sessions outlive the last face, waiting for the page to reconnect (web host design 2.8). */
export const DEFAULT_GRACE_MS = 120_000;

/** Wait between checks while a replaced session finishes its prompt. */
const RETIRE_POLL_MS = 250;

/** Same file by path: resolved, and case-insensitive on Windows (as pi-studio's tab lookup). */
function samePath(a: string, b: string): boolean {
  const norm = (p: string): string => {
    const r = path.resolve(p);
    return process.platform === "win32" ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

/**
 * The web host makes no checkpoints, whatever pi.gitCheckpoint.enabled says (D8): their records
 * would live in this host's memory only, and the extension could not restore them.
 */
class WebCheckpointManager extends CheckpointManager {
  override isCheckpointEnabled(): boolean {
    return false;
  }
}

export interface WebChatOptions {
  /** pi-studio's package root (dist/ lives under it). */
  readonly extensionPath: string;
  /** Where generated files go (taskflow skills). */
  readonly globalStoragePath: string;
  /** How long sessions outlive the last face. Default DEFAULT_GRACE_MS. */
  readonly graceMs?: number;
  /**
   * The settings the host runs with. Without it the chat cannot compare the workspace's settings
   * with the user's, so it does not warn about a workspace that weakens a guard.
   */
  readonly config?: WebConfig;
  /**
   * The shared mode (`--member`): the policy ChatCore enforces (sessions, scratch, settings,
   * taskflow state). With it this chat also refuses the commands of shared-commands.ts.
   */
  readonly sharedHost?: SharedHostPolicy;
  /**
   * Whose rules the page's routes and commands follow (browser/policy.ts): "restricted" for a
   * Restricted access process (`--member`), which also refuses the administrator's routes and
   * serves one face per connection. Default "webHost".
   */
  readonly browserHost?: Extract<BrowserHost, "webHost" | "restricted">;
  /**
   * Restricted access: where the warnings about the whole process go (an untrusted folder, a
   * weakened setting, the access rules, a notification no member's work raised). Members never
   * get them. Unset: the console.
   */
  readonly adminNotice?: (message: string) => void;
  /**
   * Restricted access: the workspace's VS Code history, which members may view read-only and fork
   * while `shared()` says so (asked at every use). Unset: none is shown.
   */
  readonly vscodeHistory?: VsCodeHistoryOptions;
  /** Restricted access: told when a member starts or ends viewing the VS Code history, and forks. */
  readonly memberEvents?: (event: MemberHistoryEvent) => void;
  /**
   * Restricted access: where the members' operations are recorded. An operation whose line cannot
   * be written is not done, and no new connection is taken while it cannot.
   */
  readonly audit?: MemberAudit;
  /**
   * Restricted access: pi's agent directory, which the scan after each run does not list. Without
   * it (or without `sharedHost`) no scan runs and no record of the files a run made is written.
   */
  readonly agentDir?: string;
}

/**
 * Restricted access: what the scan after each run of one session (one AgentSession: a session
 * loaded again starts with none) carries from run to run.
 */
interface FilesScanState {
  /** When the run that goes on began (its first `agent_start`); unset between runs. */
  runStartedAt?: number;
  /** What the last scan saw in the scratch places; unset until the first scan of this load. */
  snapshot?: BrowserAccessFilesSnapshot;
  /** The files uploaded for the run that goes on (taken from `uploads` at its start). */
  runUploads: SharedUploadSaved[];
  /** The files uploaded for the next run. */
  uploads: SharedUploadSaved[];
  /** The scan that runs now, until its record is written and shown; it never rejects. */
  scanning?: Promise<void>;
}

/** The audit a Restricted access chat writes to (audit.ts's AuditLog). */
export interface MemberAudit {
  /** Write the line of `entry`; false when it could not be written. */
  record(entry: AuditEntry): boolean;
}

/** How many connections, members, loaded and running sessions a Restricted access chat has. */
export interface MemberStatus {
  readonly connections: number;
  readonly users: number;
  readonly sessions: number;
  readonly running: number;
}

/** Where the VS Code history of the workspace is, and whether its settings share it now. */
export interface VsCodeHistoryOptions {
  /** Where VS Code keeps it: the default directory and the configured one. Read only. */
  readonly dirs: readonly string[];
  /** Whether the workspace's settings share it now. */
  readonly shared: () => boolean;
  /** Where the copies being viewed are written (one per session, made again at each view). */
  readonly snapshotsDir: string;
  /** Where the copy each fork of it branched from is kept. */
  readonly forkSnapshotsDir: string;
}

/**
 * What a member did with the VS Code history and forks, for the audit: who (`user`), through which
 * connection (`connectionId`, as in OriginMember), on which session.
 */
export type MemberHistoryEvent =
  | {
      readonly kind: "history_view_start";
      readonly user: string;
      readonly connectionId: string;
      readonly sessionId: string;
    }
  | {
      readonly kind: "history_view_end";
      readonly user: string;
      readonly connectionId: string;
      readonly sessionId: string;
      /** "left": the connection closed or moved away; "unshared": the settings stopped sharing. */
      readonly reason: "left" | "unshared";
    }
  | ({
      readonly kind: "fork";
      readonly user: string;
      readonly connectionId: string;
      /** The new session. */
      readonly sessionId: string;
    } & BrowserAccessForkRecord);

/** A VS Code history session a member views: its original file and the copy loaded from it. */
interface HistoryView {
  readonly original: string;
  readonly snapshot: string;
}

/**
 * A connection of Restricted access: who it comes from, the id the chat gave it, and the token of
 * its tab (set by its first frame) that lets it take its write lock back after a reconnect.
 */
interface MemberFace {
  readonly member: Member;
  readonly connectionId: string;
  token?: string;
}

export class WebChat extends ChatCore<ModelPicker> {
  private readonly memento = new MemoryMemento();
  /**
   * The approved access rules, in memory: the rules files as this process first read them apply,
   * and a later change waits for a restart, since this host has no approval UI.
   */
  private readonly globalMemento = new MemoryMemento();
  private readonly storagePath: string;
  private readonly graceMs: number;
  private graceTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly untrustedNoticeShown = new Set<string>();
  private readonly weakenedNoticeShown = new Set<string>();
  /** The access rules warnings told to the page that still hold (`presentAccessRulesWarnings`). */
  private accessRulesWarningsShown: readonly string[] = [];
  private readonly webConfig: WebConfig | undefined;
  private readonly browserHost: Extract<BrowserHost, "webHost" | "restricted">;
  private faceSeq = 0;
  /** How many operations that repaint the page are open (`holdWarnings`). */
  private warningHolds = 0;
  /** Warnings the services build raised while an operation was open, in the order raised. */
  private readonly heldWarnings: { level: NotifyLevel; message: string }[] = [];
  /** Faces whose `init` has run to its end: after that, no `history` of it is still to come. */
  private readonly initSettledFaces = new Set<SurfaceId>();
  private readonly adminNotice: ((message: string) => void) | undefined;
  /** Restricted access: the member and connection of each face. */
  private readonly memberFaces = new Map<SurfaceId, MemberFace>();
  /** Restricted access: the timer of each loaded session no connection shows. */
  private readonly sessionGraceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Restricted access: the sessions a close of the last tab opened in its place. */
  private readonly lastCloseSessions = new Set<string>();
  /** Restricted access: the write lock of each session (keyed by the face id of the writer). */
  private readonly writeLocks: WriteLocks;
  private readonly vscodeHistory: VsCodeHistoryOptions | undefined;
  private readonly memberEvents: ((event: MemberHistoryEvent) => void) | undefined;
  private readonly memberAudit: MemberAudit | undefined;
  /** The last lock state each session's audit line said, to write where a change came from. */
  private readonly auditedLocks = new Map<string, WriteLockState["kind"]>();
  /** Set while the chat shuts down: a connection that ends then ends for the stop. */
  private shuttingDown = false;
  /** Restricted access: the loaded sessions that are views of the VS Code history (no writer). */
  private readonly historyViews = new Map<string, HistoryView>();
  /** Whether the VS Code history was shared at the last look ({@link vscodeHistorySharingChanged}). */
  private historyShared = false;
  /** Restricted access: the fork list each face was offered last, by the session it showed. */
  private readonly forkOffers = new Map<SurfaceId, { sessionId: string; ids: Set<string> }>();
  /** Restricted access: pi's agent directory, for the scan after each run. */
  private readonly agentDir: string | undefined;
  /** Restricted access: the scan after each run, by the session it is for. */
  private readonly filesScans = new WeakMap<AgentSession, FilesScanState>();

  constructor(options: WebChatOptions) {
    super(options.extensionPath, options.sharedHost);
    this.storagePath = options.globalStoragePath;
    this.graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
    this.webConfig = options.config;
    this.browserHost = options.browserHost ?? "webHost";
    this.adminNotice = options.adminNotice;
    this.vscodeHistory = options.vscodeHistory;
    this.memberEvents = options.memberEvents;
    this.memberAudit = options.audit;
    this.agentDir = options.agentDir;
    this.writeLocks = new WriteLocks(this.graceMs, {
      isRunning: (sessionId) =>
        this.isSessionBusy(this.sessionTabRegistry.sessionRegistry.get(sessionId)?.session),
      changed: (sessionId, state) => {
        this.auditLock(sessionId, state);
        this.pushWriteLock(sessionId);
      },
      cancelQuestions: (sessionId) => this.cancelSessionQuestions(sessionId),
    });
    this.sessionTabRegistry = new SessionTabRegistry(this.createSessionTabRegistryHost());
    this.checkpointManager = new WebCheckpointManager(this.createCheckpointHost());
    this.authModelController = new ModelPicker(this.createModelPickerHost());
    this.projectSelector = new ProjectSelector(this.createProjectSelectorHost());
  }

  /** What the platform needs to reach the faces. */
  faces(): WebPlatformFaces {
    if (this.browserHost === "restricted") return this.memberPlatformFaces();
    return {
      notify: (level, message) => this.notifyFaces(level, message),
      ask: async (message, items) => {
        const choice = await this.confirmViaWebView(message, [...items, "Cancel"]);
        return choice !== null && items.includes(choice) ? choice : undefined;
      },
      offerCopy: (text) =>
        this.postEvent(
          { to: "allSurfaces" },
          { kind: "info", title: "Copy", body: text, copyText: text },
        ),
      openLink: (url) => this.notifyFaces("info", `Open this link in your browser: ${url}`),
    };
  }

  /**
   * Restricted access: a question, a copy and a link go only to the connection whose operation
   * raised them, and are dropped when that connection is gone or shows another session; they never
   * reach another connection. A notification goes as {@link notifyFaces} says.
   */
  private memberPlatformFaces(): WebPlatformFaces {
    return {
      notify: (level, message) => this.notifyFaces(level, message),
      ask: async (message, items) => {
        const origin = currentOrigin();
        return origin ? this.askAtBrowserOrigin(origin, message, items) : undefined;
      },
      offerCopy: (text) => {
        const origin = currentOrigin();
        if (!origin || !this.copyToBrowserOrigin(origin, text)) {
          console.log("[pi-studio web] a copy no connection asked for was dropped");
        }
      },
      openLink: (url) => {
        const origin = currentOrigin();
        if (
          !origin ||
          !this.noticeToBrowserOrigin(origin, `Open this link in your browser: ${url}`)
        ) {
          console.log("[pi-studio web] a link no connection asked for was dropped");
        }
      },
    };
  }

  /**
   * Attach a browser connection. The web host: as the single face; a face already attached is
   * closed with CLOSE_REPLACED and removed without the last-face teardown, as a sidebar re-attach
   * does. Restricted access: as one more face ({@link attachMemberFace}).
   */
  attachFace(channel: WebFaceChannel, tabId = "", member?: Member): SurfaceId {
    if (this.browserHost === "restricted") return this.attachMemberFace(channel, tabId, member);
    for (const existing of this.surfaces.values()) {
      (existing.host as WebFaceHost).closeChannel(CLOSE_REPLACED, "Opened in another tab");
      this.detachSurface(existing.id);
      this.initSettledFaces.delete(existing.id);
    }
    this.cancelGrace();
    const id = `web-${Date.now().toString(36)}-${++this.faceSeq}` as SurfaceId;
    const subscriptions: DisposableLike[] = [];
    const host = new WebFaceHost(channel);
    const surface: CoreSurface = { id, host, subscriptions, initSeen: false, kind: "sidebar" };
    this.surfaces.set(id, surface);
    this.sidebarSurfaceId = id;
    channel.onMessage((text) => {
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        return;
      }
      const msg = this.inboundMessage(raw, id);
      if (!msg) return;
      void this.handleCommand(msg).catch((e) => {
        const error = e instanceof Error ? e.message : String(e);
        console.error("[handleCommand] unhandled error", e);
        this.postEvent(
          { to: "surface", surfaceId: id },
          { kind: "fault", error: `Command failed: ${error}` },
        );
      });
    });
    channel.onClose(() => {
      if (!this.surfaces.has(id)) return; // replaced: already detached above
      this.detachSurface(id);
      this.initSettledFaces.delete(id);
      this.flushHeldWarnings();
      if (this.lastActiveSurfaceId === id) this.lastActiveSurfaceId = undefined;
      this.afterSurfaceRemoved("sidebar");
    });
    return id;
  }

  /**
   * The last face is gone (page closed, reloaded or the connection dropped). Pending confirms
   * settle as refused at once, so a gated tool call stops; the sessions keep running for the
   * grace period, so a page that comes back continues where it was. A confirm raised meanwhile
   * is refused too (no face to show it). After the grace period the sessions close, and the
   * next page starts a new one, as when the extension's last chat view closes.
   */
  protected override onLastSurfaceGone(): void {
    // Restricted access keeps a grace period per session (startSessionGrace), not one for all.
    if (this.browserHost === "restricted") return;
    this.drainPendingDialogs();
    this.cancelGrace();
    this.graceTimer = setTimeout(() => {
      this.graceTimer = undefined;
      if (this.surfaces.size > 0) return;
      this.drainPendingDialogs();
      void this.sessionTabRegistry.disposeAll();
    }, this.graceMs);
  }

  private cancelGrace(): void {
    if (this.graceTimer === undefined) return;
    clearTimeout(this.graceTimer);
    this.graceTimer = undefined;
  }

  // ---- Restricted access: connections and sessions --------------------------------------------

  /**
   * Attach a connection of Restricted access as a browser face of its own, next to the others:
   * none is closed for it. It shows the session `tabId` names (loaded, or opened from the shared
   * history), else a new session. `member` is fixed for the connection's life and goes into the
   * origin of each of its commands. Frames that arrive while the session opens wait for it.
   */
  private attachMemberFace(channel: WebFaceChannel, tabId: string, member?: Member): SurfaceId {
    const id = `web-${Date.now().toString(36)}-${++this.faceSeq}` as SurfaceId;
    if (!member) {
      channel.close(1008, "No member");
      return id;
    }
    const connectionId = crypto.randomUUID();
    const who = { connection: connectionId, user: member.user, origin: member.origin };
    // A connection is an operation of the audit: none is taken while its line cannot be written.
    if (!this.audit({ ...who, op: "connection_open" })) {
      channel.close(CLOSE_AUDIT_UNAVAILABLE, "The audit cannot be written");
      return id;
    }
    const waiting: string[] = [];
    let attached = false;
    let closed = false;
    channel.onMessage((text) => {
      if (attached) this.receiveFaceText(id, text);
      else if (!closed) waiting.push(text);
    });
    channel.onClose(() => {
      closed = true;
      const surface = this.surfaces.get(id);
      const reason = this.shuttingDown ? "host_stop" : "closed";
      if (surface?.kind !== "browser") {
        this.audit({ ...who, op: "connection_close", reason });
        return;
      }
      const shown = surface.sessionId;
      this.historyViewEnded(id, shown, "left");
      this.detachSurface(id);
      this.memberFaces.delete(id);
      this.forkOffers.delete(id);
      this.writeLocks.drop(shown, id);
      this.audit({ ...who, session: shown, op: "connection_close", reason });
      this.startSessionGrace(shown);
      this.afterSurfaceRemoved("browser");
    });
    void this.memberSessionFor(tabId)
      .then((sessionId) => {
        if (sessionId === undefined) {
          if (!closed) channel.close(1011, "The chat could not be opened");
          return;
        }
        if (closed) {
          this.startSessionGrace(sessionId);
          return;
        }
        const host = new MemberFaceHost(
          channel,
          sessionId,
          (tab) => this.sessionTabRegistry.tabs.find((t) => t.tabId === tab)?.sessionId,
        );
        const surface: Extract<CoreSurface, { kind: "browser" }> = {
          id,
          host,
          subscriptions: [],
          initSeen: false,
          kind: "browser",
          sessionId,
        };
        this.surfaces.set(id, surface);
        this.indexBrowserSurface(surface);
        this.memberFaces.set(id, { member, connectionId });
        this.cancelSessionGrace(sessionId);
        const recorded = this.historyViews.has(sessionId)
          ? this.memberEvent({
              kind: "history_view_start",
              user: member.user,
              connectionId,
              sessionId,
            })
          : this.auditSessionShown(id, sessionId);
        if (!recorded) {
          // The connection was recorded, what it shows could not be: it is not served.
          channel.close(CLOSE_AUDIT_UNAVAILABLE, "The audit cannot be written");
          return;
        }
        attached = true;
        for (const text of waiting.splice(0)) this.receiveFaceText(id, text);
      })
      .catch((e) => {
        console.error("[pi-studio web] opening a connection's session failed", e);
        if (!closed) channel.close(1011, "The chat could not be opened");
      });
    return id;
  }

  /** One frame of face `id`, stamped with its id; a face that is gone runs nothing. */
  private receiveFaceText(id: SurfaceId, text: string): void {
    if (!this.surfaces.has(id)) return;
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      return;
    }
    if (this.receiveLockMessage(id, raw)) return;
    const msg = this.inboundMessage(raw, id);
    if (!msg) return;
    void this.handleCommand(msg).catch((e) => {
      const error = e instanceof Error ? e.message : String(e);
      console.error("[handleCommand] unhandled error", e);
      this.postEvent(
        { to: "surface", surfaceId: id },
        { kind: "fault", error: `Command failed: ${error}` },
      );
    });
  }

  /**
   * Read a frame about the write lock (WriteLockPageMsg); true when it was one. The first frame of a
   * connection sets its token: the one `write_claim` brings back, else a new one. The connection
   * then claims the lock of the session it shows, before any other frame of it runs.
   */
  private receiveLockMessage(id: SurfaceId, raw: unknown): boolean {
    const face = this.memberFaces.get(id);
    if (!face) return false;
    const kind = (raw as { kind?: unknown } | null)?.kind;
    if (kind === "write_claim") {
      if (face.token !== undefined) return true;
      const token = (raw as { token?: unknown }).token;
      face.token =
        typeof token === "string" && WRITE_TOKEN_PATTERN.test(token) ? token : crypto.randomUUID();
      this.claimWriteLock(id);
      return true;
    }
    if (face.token === undefined) {
      face.token = crypto.randomUUID();
      this.claimWriteLock(id);
    }
    if (kind === "write_retry") {
      this.claimWriteLock(id);
      return true;
    }
    return false;
  }

  /** Face `id` asks for the lock of the session it shows; it is told whether it got it. */
  private claimWriteLock(id: SurfaceId): void {
    const surface = this.surfaces.get(id);
    const face = this.memberFaces.get(id);
    if (surface?.kind !== "browser" || !face || face.token === undefined) return;
    // A view of the VS Code history has no writer: every face of it is a viewer.
    if (this.historyViews.has(surface.sessionId)) {
      this.postWriteLock(id, surface.sessionId);
      return;
    }
    const held = this.writeLocks.writer(surface.sessionId) === id;
    const result = this.writeLocks.claim(surface.sessionId, {
      connection: id,
      user: face.member.user,
      token: face.token,
    });
    // A claim that changed the lock told every face already (`changed`); one that did not is
    // answered to this face alone.
    if (result === "viewer" || held) this.postWriteLock(id, surface.sessionId);
  }

  /** Tell every face that shows `sessionId` where its lock stands for it. */
  private pushWriteLock(sessionId: string): void {
    for (const id of this.browserSurfacesBySession.get(sessionId) ?? []) {
      this.postWriteLock(id, sessionId);
    }
  }

  private postWriteLock(id: SurfaceId, sessionId: string): void {
    const face = this.memberFaces.get(id);
    if (!face || face.token === undefined) return;
    const writer = this.writeLocks.writer(sessionId) === id;
    const writerUser = this.writeLocks.writerUser(sessionId);
    this.postEvent(
      { to: "surface", surfaceId: id },
      {
        kind: "write_lock",
        sessionId,
        role: writer ? "writer" : "viewer",
        ...(writerUser !== undefined ? { writer: writerUser } : {}),
        canRetry:
          !writer &&
          !this.historyViews.has(sessionId) &&
          this.writeLocks.canTake(sessionId, { user: face.member.user, token: face.token }),
        // The writer may not fork while a response runs (it is refused then, with a notice).
        canFork: true,
        ...(writer ? { token: face.token } : {}),
        state: this.historyViews.has(sessionId) ? "history" : this.writeLocks.state(sessionId).kind,
      },
    );
  }

  /** Whether face `origin` holds the lock of the session it shows. */
  private isWriter(origin: SurfaceId): boolean {
    const surface = this.surfaces.get(origin);
    return surface?.kind === "browser" && this.writeLocks.writer(surface.sessionId) === origin;
  }

  /**
   * Whether `cmd` may run: the writer may send anything the routes allow, a viewer only what acts
   * on its own connection (viewerMessageAllowed). A refused one is answered with `write_refused`
   * (and `composer_rejected` for a message of the composer, which waits for an answer).
   */
  private writeAllowed(cmd: AddressedHostBoundMsg): boolean {
    if (this.isWriter(cmd.origin)) return true;
    const action = cmd.kind === "composer_dispatch" ? cmd.action : cmd;
    // What no page may send is refused by the route policy, with its own reason, not as a viewer's.
    if (!this.routeAllowed(action.kind, cmd.origin)) return true;
    const detail = action as { label?: unknown; text?: unknown; pickerId?: unknown };
    const allowed = viewerMessageAllowed(action.kind, {
      ...(typeof detail.label === "string" ? { label: detail.label } : {}),
      ...(typeof detail.text === "string" ? { text: detail.text } : {}),
      ...(typeof detail.pickerId === "string" ? { pickerId: detail.pickerId } : {}),
    });
    if (allowed) return true;
    const surface = this.surfaces.get(cmd.origin);
    const sessionId = surface?.kind === "browser" ? surface.sessionId : "";
    const writer = this.writeLocks.writerUser(sessionId);
    const what = action.kind === "exec_command" ? String(detail.label ?? "").trim() : action.kind;
    const target = { to: "surface" as const, surfaceId: cmd.origin };
    this.postEvent(target, {
      kind: "write_refused",
      sessionId,
      what,
      ...(writer !== undefined ? { writer } : {}),
    });
    if (cmd.kind === "composer_dispatch") {
      this.postEvent(target, {
        kind: "composer_rejected",
        requestId: typeof cmd.context?.requestId === "string" ? cmd.context.requestId : "",
        sessionId,
        reason:
          writer !== undefined
            ? `${writer} is using this chat. You can read it, but not send.`
            : "You are not the writer of this chat. Retry to take it.",
      });
    }
    console.log(`[pi-studio web] refused to a viewer: ${what}`);
    this.audit({
      ...this.faceOfAudit(cmd.origin),
      op: this.operationOf(cmd)?.op ?? "message",
      result: "refused",
      reason: "viewer",
      detail: { kind: messageKindOf(action.kind) },
    });
    return false;
  }

  /**
   * The writer of `sessionId` is gone for good: its pending questions are cancelled (an `ask_user`
   * form returns as cancelled and the agent goes on), and every face that shows them closes them.
   */
  private cancelSessionQuestions(sessionId: string): void {
    const state = this.dialogsByOwner.get(sessionId);
    if (!state) return;
    const ids = [
      ...state.confirms.keys(),
      ...state.inputs.keys(),
      ...state.selects.keys(),
      ...state.askUsers.keys(),
    ];
    for (const dialogId of ids) {
      this.postEvent({ to: "sessionIfShown", sessionId }, { kind: "dismiss_dialog", dialogId });
    }
    this.drainPendingDialogsForOwner(sessionId);
  }

  /**
   * Restricted access: the sessions of the shared history for the session list page, the same for
   * every member: name, last change, whether a response runs, and who writes. No file path.
   */
  async memberSessionList(): Promise<RestrictedSessionList> {
    const stored = await this.listHostSessions(this.getCwd());
    const history = await this.sharedVsCodeHistory();
    return {
      ...(history.length > 0
        ? {
            vscode: history.map((s) => ({
              id: s.id,
              name: s.name ?? s.firstMessage.slice(0, 80),
              modified: s.modified.getTime(),
            })),
          }
        : {}),
      shared: stored.map((s) => {
        const writer = this.writeLocks.writerUser(s.id);
        return {
          id: s.id,
          name: s.name ?? s.firstMessage.slice(0, 80),
          modified: new Date(s.modified).getTime(),
          running: this.isSessionBusy(this.sessionTabRegistry.sessionRegistry.get(s.id)?.session),
          ...(writer !== undefined ? { writer } : {}),
        };
      }),
    };
  }

  /**
   * The session a new connection shows: the loaded session `tabId` names, else the session of the
   * shared history with that id, else a loaded session no connection shows that has no message yet
   * (the first session, or the one a last close left), else a new session. Undefined when it could
   * not be loaded.
   */
  private async memberSessionFor(tabId: string): Promise<string | undefined> {
    await this.ensureSession();
    await this.sessionTabRegistry.whenTabsAdded();
    const registry = this.sessionTabRegistry;
    // A view of the VS Code history opens only while the settings share it.
    const usable = tabId !== "" && (!this.historyViews.has(tabId) || this.historyIsShared());
    const open = usable ? registry.tabs.find((t) => t.sessionId === tabId) : undefined;
    if (open) {
      return (await registry.hydrateTab(open.tabId)) === undefined ? undefined : open.sessionId;
    }
    const stored = tabId
      ? (await this.listHostSessions(this.getCwd())).find((s) => s.id === tabId)
      : undefined;
    if (stored) {
      return (await registry.openTabInBackground(stored)) === undefined ? undefined : stored.id;
    }
    const history = tabId
      ? (await this.sharedVsCodeHistory()).find((s) => s.id === tabId)
      : undefined;
    if (history) return this.openHistoryView(history);
    for (const tab of registry.tabs) {
      const session = registry.sessionRegistry.get(tab.sessionId)?.session;
      if (
        session &&
        !this.historyViews.has(tab.sessionId) &&
        session.messages.length === 0 &&
        !this.browserSurfacesBySession.has(tab.sessionId) &&
        !this.isSessionBusy(session)
      ) {
        return tab.sessionId;
      }
    }
    let created: string | undefined;
    await this.newSession({
      setup: async (sm) => {
        created = sm.getSessionId();
      },
    });
    return created !== undefined && registry.sessionRegistry.has(created) ? created : undefined;
  }

  // ---- Restricted access: the VS Code history and forks ----------------------------------------

  private historyIsShared(): boolean {
    return this.browserHost === "restricted" && (this.vscodeHistory?.shared() ?? false);
  }

  /** The workspace's VS Code history while its settings share it, else nothing. */
  private async sharedVsCodeHistory(): Promise<SessionInfo[]> {
    if (!this.vscodeHistory || !this.historyIsShared()) return [];
    try {
      return await listVsCodeHistory(this.vscodeHistory.dirs, this.getCwd());
    } catch (e) {
      console.error("[pi-studio web] the VS Code history could not be listed", e);
      return [];
    }
  }

  /**
   * Open a session of the VS Code history to view: its whole lines are copied (the original is
   * read only, never given to pi's loader) and the copy is loaded. The copy is made again at each
   * view that loads it; a face that comes while it is loaded shows the loaded one.
   */
  private async openHistoryView(info: SessionInfo): Promise<string | undefined> {
    const options = this.vscodeHistory;
    if (!options) return undefined;
    const snapshot = path.join(options.snapshotsDir, `${info.id}.jsonl`);
    try {
      if (!writeHistorySnapshot(info.path, snapshot)) return undefined;
    } catch (e) {
      console.error("[pi-studio web] the VS Code history could not be copied", e);
      return undefined;
    }
    this.historyViews.set(info.id, { original: info.path, snapshot });
    const opened = await this.sessionTabRegistry.openTabInBackground({
      id: info.id,
      path: snapshot,
      ...(info.name !== undefined ? { name: info.name } : {}),
      firstMessage: info.firstMessage,
    });
    if (opened === undefined) {
      this.dropHistoryView(info.id);
      return undefined;
    }
    return info.id;
  }

  /** Face `id` stops showing `sessionId`: when that is a view of the VS Code history, it ends. */
  private historyViewEnded(id: SurfaceId, sessionId: string, reason: "left" | "unshared"): void {
    const face = this.memberFaces.get(id);
    if (!face || !this.historyViews.has(sessionId)) return;
    this.memberEvent({
      kind: "history_view_end",
      user: face.member.user,
      connectionId: face.connectionId,
      sessionId,
      reason,
    });
  }

  // ---- Restricted access: the audit ---------------------------------------------------------

  /** Write one line of the audit; true when there is no audit (the web host on its own). */
  private audit(entry: AuditEntry): boolean {
    return this.memberAudit ? this.memberAudit.record(entry) : true;
  }

  /** Who face `id` is, for a line: its connection, member and entry, and the session it shows. */
  private faceOfAudit(id: SurfaceId): Omit<AuditEntry, "op"> {
    const face = this.memberFaces.get(id);
    const surface = this.surfaces.get(id);
    return {
      ...(face
        ? { connection: face.connectionId, user: face.member.user, origin: face.member.origin }
        : {}),
      ...(surface?.kind === "browser" ? { session: surface.sessionId } : {}),
    };
  }

  /** The scratch directory of `sessionId` for a line (not made here), or null. */
  private scratchOfAudit(sessionId: string): string | null {
    try {
      return this.sharedHost ? (sharedScratchPath(this.sharedHost, sessionId) ?? null) : null;
    } catch {
      return null;
    }
  }

  /**
   * Face `id` shows `sessionId` now (a new connection, `/new`, `/resume`, a fork): the session is
   * created (it has no message yet) or resumed, with its scratch directory.
   */
  private auditSessionShown(id: SurfaceId, sessionId: string): boolean {
    if (!this.memberAudit) return true;
    const session = this.sessionTabRegistry.sessionRegistry.get(sessionId)?.session;
    return this.audit({
      ...this.faceOfAudit(id),
      session: sessionId,
      op: session && session.messages.length > 0 ? "session_resume" : "session_create",
      detail: { scratch: this.scratchOfAudit(sessionId) },
    });
  }

  /** A member's history view or fork: told to `memberEvents` and written to the audit. */
  private memberEvent(event: MemberHistoryEvent): boolean {
    this.memberEvents?.(event);
    if (!this.memberAudit) return true;
    const face = [...this.memberFaces.values()].find((f) => f.connectionId === event.connectionId);
    const who = {
      connection: event.connectionId,
      user: event.user,
      ...(face ? { origin: face.member.origin } : {}),
      session: event.sessionId,
    };
    switch (event.kind) {
      case "history_view_start":
        return this.audit({ ...who, op: "history_view_start" });
      case "history_view_end":
        return this.audit({ ...who, op: "history_view_end", reason: event.reason });
      case "fork":
        return this.audit({
          ...who,
          op: "session_fork",
          detail: {
            sourceSession: event.sourceSessionId,
            sourceEntry: event.sourceEntryId,
            sourceKind: event.sourceKind,
            scratch: this.scratchOfAudit(event.sessionId),
          },
        });
    }
  }

  /** A lock changed: from what the last line of the session said to `state`. */
  private auditLock(sessionId: string, state: WriteLockState): void {
    if (!this.memberAudit) return;
    const from = this.auditedLocks.get(sessionId) ?? "free";
    if (state.kind === "free") this.auditedLocks.delete(sessionId);
    else this.auditedLocks.set(sessionId, state.kind);
    const holder =
      state.kind === "held" ? this.memberFaces.get(state.connection as SurfaceId) : undefined;
    this.audit({
      ...(holder
        ? {
            connection: holder.connectionId,
            user: holder.member.user,
            origin: holder.member.origin,
          }
        : state.kind !== "free"
          ? { user: state.user }
          : {}),
      session: sessionId,
      op: "lock",
      detail: { from, to: state.kind },
    });
  }

  /** A message of face `origin` that the audit could not record is answered as not done. */
  private refuseUnrecorded(cmd: AddressedHostBoundMsg): void {
    const target = { to: "surface" as const, surfaceId: cmd.origin };
    this.postEvent(target, { kind: "notice", text: AUDIT_REFUSAL_TEXT });
    if (cmd.kind === "composer_dispatch") {
      const surface = this.surfaces.get(cmd.origin);
      this.postEvent(target, {
        kind: "composer_rejected",
        requestId: typeof cmd.context?.requestId === "string" ? cmd.context.requestId : "",
        sessionId: surface?.kind === "browser" ? surface.sessionId : "",
        reason: AUDIT_REFUSAL_TEXT,
      });
    }
  }

  /**
   * The operation of `cmd` for the audit, or undefined when it only acts on its own page. A message
   * a viewer may not send changes the session: it is recorded even when it has no name here.
   */
  private operationOf(cmd: AddressedHostBoundMsg): MemberOperation | undefined {
    const action = cmd.kind === "composer_dispatch" ? cmd.action : cmd;
    const named = memberOperationOf(action);
    if (named) return named;
    const detail = action as { label?: unknown; text?: unknown; pickerId?: unknown };
    const viewers = viewerMessageAllowed(action.kind, {
      ...(typeof detail.label === "string" ? { label: detail.label } : {}),
      ...(typeof detail.text === "string" ? { text: detail.text } : {}),
      ...(typeof detail.pickerId === "string" ? { pickerId: detail.pickerId } : {}),
    });
    return viewers ? undefined : { op: "message", detail: { kind: messageKindOf(action.kind) } };
  }

  /**
   * Write the line of `cmd` before it runs; false when it is an operation the audit could not
   * record, which must then not run. What the routes refuse is written by the refusal instead.
   */
  private auditCommand(cmd: AddressedHostBoundMsg): boolean {
    const action = cmd.kind === "composer_dispatch" ? cmd.action : cmd;
    if (!this.routeAllowed(action.kind, cmd.origin)) return true;
    if (
      action.kind === "exec_command" &&
      !this.execCommandAllowed(classifyCommandLabel(action.label), cmd.origin)
    ) {
      return true;
    }
    if (action.kind === "submit" && !this.submitAllowed(action.text, cmd.origin)) return true;
    const operation = this.operationOf(cmd);
    if (!operation) return true;
    return this.audit({ ...this.faceOfAudit(cmd.origin), ...operation });
  }

  /** The process is stopping: a connection that ends from now on ends for the stop. */
  markStopping(): void {
    this.shuttingDown = true;
  }

  /** How many connections, members, loaded and running sessions there are now. */
  memberStatus(): MemberStatus {
    const sessions = this.sessionTabRegistry.tabs.map((t) => t.sessionId);
    return {
      connections: this.memberFaces.size,
      users: new Set([...this.memberFaces.values()].map((f) => f.member.user)).size,
      sessions: sessions.length,
      running: sessions.filter((id) =>
        this.isSessionBusy(this.sessionTabRegistry.sessionRegistry.get(id)?.session),
      ).length,
    };
  }

  /** Forget a view that closed, and remove its copy (the next view makes another). */
  private dropHistoryView(sessionId: string): void {
    const view = this.historyViews.get(sessionId);
    if (!view) return;
    this.historyViews.delete(sessionId);
    fs.rm(view.snapshot, { force: true }, () => {});
  }

  /**
   * Follow the setting that shares the VS Code history (at the start and at each new set of
   * settings). When it starts sharing, the administrator is told: the workspace's settings file is
   * part of the repository and may change from outside. When it stops, every view ends: its faces
   * are told and closed, and the view closes. Forks made from it stay.
   */
  vscodeHistorySharingChanged(): void {
    const shared = this.historyIsShared();
    if (shared === this.historyShared) return;
    this.historyShared = shared;
    if (shared) {
      this.toAdministrator(
        "warning",
        'Members can view and fork this workspace\'s VS Code history: the workspace settings set "pi.browserAccess.restricted.shareVsCodeHistory".',
      );
      return;
    }
    for (const sessionId of Array.from(this.historyViews.keys())) {
      for (const id of Array.from(this.browserSurfacesBySession.get(sessionId) ?? [])) {
        const surface = this.surfaces.get(id);
        if (surface?.kind !== "browser") continue;
        this.historyViewEnded(id, sessionId, "unshared");
        this.postEvent(
          { to: "surface", surfaceId: id },
          { kind: "notice", text: "The VS Code history is no longer shared." },
        );
        surface.host.close(CLOSE_TAB_CLOSED, "The VS Code history is no longer shared");
      }
      this.writeLocks.forget(sessionId);
      void this.sessionTabRegistry
        .closeTabAndWait(sessionId)
        .catch((e) => console.error("[pi-studio web] closing a view failed", e))
        .finally(() => this.dropHistoryView(sessionId));
    }
  }

  /**
   * `/fork`'s list, for the face that asked alone: the user messages of the session it shows,
   * newest first. Its answer (`pick_item` "fork") forks from the one picked ({@link forkForFace}).
   */
  private offerForkList(origin: SurfaceId, session: AgentSession): void {
    const surface = this.surfaces.get(origin);
    if (surface?.kind !== "browser") return;
    const messages = session.getUserMessagesForForking();
    if (messages.length === 0) {
      this.postEvent(
        { to: "surface", surfaceId: origin },
        { kind: "notice", text: "No messages to fork from" },
      );
      return;
    }
    const items = [...messages].reverse().map((message, index) => ({
      id: message.entryId,
      label: (message.text ?? "").replace(/\s+/g, " ").trim().slice(0, 100),
      ...(index === 0 ? { description: "latest" } : {}),
    }));
    this.forkOffers.set(origin, {
      sessionId: surface.sessionId,
      ids: new Set(items.map((item) => item.id)),
    });
    this.postEvent(
      { to: "surface", surfaceId: origin },
      {
        kind: "item_list",
        pickerId: "fork",
        title: "Fork from message",
        items,
        sessionId: surface.sessionId,
      },
    );
  }

  /** The answer to {@link offerForkList}: one of the rows offered, while the face shows that session. */
  private async answerForkList(origin: SurfaceId, itemId: string): Promise<void> {
    const offer = this.forkOffers.get(origin);
    this.forkOffers.delete(origin);
    const surface = this.surfaces.get(origin);
    if (
      !offer ||
      !offer.ids.has(itemId) ||
      surface?.kind !== "browser" ||
      surface.sessionId !== offer.sessionId
    ) {
      return;
    }
    await this.forkForFace(origin, itemId);
  }

  /**
   * Fork the session face `origin` shows, before the user message `entryId` (the latest when
   * unset), into a new session of the shared history; the face moves to it and holds its lock, and
   * the message goes back into its input. The source's file is not written. The writer may not fork
   * while a response runs; a viewer may, and gets what is saved. A view of the VS Code history is
   * forked from a copy of the copy it shows, kept in the fork snapshots. The new session starts
   * with its fork record and nothing else of the source's but the path (no usage-limit wait, system
   * prompt or project: they belong to the source's session id).
   */
  private async forkForFace(origin: SurfaceId, entryId?: string): Promise<void> {
    const surface = this.surfaces.get(origin);
    const face = this.memberFaces.get(origin);
    const sessionsDir = this.sharedHost?.sessionsDir;
    if (surface?.kind !== "browser" || !face || !this.servicesConfig || !sessionsDir) return;
    const notice = (text: string): void =>
      this.postEvent({ to: "surface", surfaceId: origin }, { kind: "notice", text });
    // The fork's request line is written before this runs; a fork that is not made gets its own.
    const fail = (text: string, reason: string): void => {
      this.audit({ ...this.faceOfAudit(origin), op: "fork", result: "failed", reason });
      notice(text);
    };
    const sourceId = surface.sessionId;
    const source = this.sessionTabRegistry.sessionRegistry.get(sourceId)?.session;
    if (!source) return;
    const view = this.historyViews.get(sourceId);
    if (!view && this.isWriter(origin) && this.isSessionBusy(source)) {
      fail("Cannot fork while streaming is in progress.", "running");
      return;
    }
    const messages = source.getUserMessagesForForking();
    const chosen =
      entryId === undefined
        ? messages[messages.length - 1]
        : messages.find((message) => message.entryId === entryId);
    if (!chosen) {
      fail("No messages to fork from", "no_message");
      return;
    }
    let file = source.sessionFile;
    if (view) {
      const dir = this.vscodeHistory!.forkSnapshotsDir;
      file = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}_${sourceId}.jsonl`);
      try {
        fs.mkdirSync(dir, { recursive: true });
        fs.copyFileSync(view.snapshot, file, fs.constants.COPYFILE_EXCL);
      } catch (e) {
        console.error("[pi-studio web] the copy to fork from could not be made", e);
        fail("The fork could not be made.", "copy_failed");
        return;
      }
    }
    if (!file || !fs.existsSync(file)) {
      fail("Cannot fork a session that has no saved message.", "not_saved");
      return;
    }
    let made: ReturnType<typeof forkSessionManager>;
    try {
      made = forkSessionManager({
        file,
        entryId: chosen.entryId,
        sessionsDir,
        cwd: this.getCwd(),
        sourceSessionId: sourceId,
        sourceKind: view ? "vscode" : "shared",
      });
    } catch (e) {
      fail(
        `The fork could not be made: ${e instanceof Error ? e.message : String(e)}`,
        "fork_failed",
      );
      return;
    }
    const follow = this.captureFollowOrigin(origin);
    const { session } = await this.createMainSessionQueued({
      sessionManager: made.manager,
      model: source.model,
      thinkingLevel: source.thinkingLevel,
      sessionStartEvent: { type: "session_start", reason: "fork", previousSessionFile: file },
    });
    this.sessionTabRegistry.registerNewTab(session);
    follow(session);
    this.memberEvent({
      kind: "fork",
      user: face.member.user,
      connectionId: face.connectionId,
      sessionId: session.sessionId,
      ...made.record,
    });
    const shown = this.surfaces.get(origin);
    if (chosen.text && shown?.kind === "browser" && shown.sessionId === session.sessionId) {
      this.postEvent(
        { to: "surface", surfaceId: origin },
        { kind: "inject_text", text: chosen.text, raw: true, replaceBody: true },
      );
    }
  }

  /**
   * Start the grace period of a session that no connection shows now. When it ends, the session
   * closes if still no connection shows it and it neither runs nor waits for an answer; one that
   * does gets another period. The file stays, and opening the session again loads it.
   */
  private startSessionGrace(sessionId: string): void {
    if (this.browserSurfacesBySession.has(sessionId)) return;
    this.cancelSessionGrace(sessionId);
    const timer = setTimeout(() => {
      this.sessionGraceTimers.delete(sessionId);
      void this.closeSessionAfterGrace(sessionId).catch((e) =>
        console.error("[pi-studio web] closing a session after its grace period failed", e),
      );
    }, this.graceMs);
    this.sessionGraceTimers.set(sessionId, timer);
  }

  private cancelSessionGrace(sessionId: string): void {
    const timer = this.sessionGraceTimers.get(sessionId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.sessionGraceTimers.delete(sessionId);
  }

  private async closeSessionAfterGrace(sessionId: string): Promise<void> {
    if (this.browserSurfacesBySession.has(sessionId)) return;
    const session = this.sessionTabRegistry.sessionRegistry.get(sessionId)?.session;
    if (!session) return;
    if (this.isSessionBusy(session) || this.waitingKind(sessionId) !== undefined) {
      this.startSessionGrace(sessionId);
      return;
    }
    const tabs = this.sessionTabRegistry.tabs;
    // The session a last close opened is kept while it is still the only one and empty: closing it
    // would only open another empty one in its place.
    if (
      this.lastCloseSessions.has(sessionId) &&
      tabs.length === 1 &&
      session.messages.length === 0
    ) {
      return;
    }
    this.lastCloseSessions.delete(sessionId);
    this.writeLocks.forget(sessionId);
    const before = new Set(tabs.map((t) => t.sessionId));
    await this.sessionTabRegistry.closeTabAndWait(sessionId);
    this.dropHistoryView(sessionId);
    // Closing the last tab opens a new session in its place; it gets a grace period of its own.
    for (const tab of this.sessionTabRegistry.tabs) {
      if (before.has(tab.sessionId)) continue;
      this.lastCloseSessions.add(tab.sessionId);
      this.startSessionGrace(tab.sessionId);
    }
  }

  /** A face that leaves a session for another (`/new`, `/resume`) starts the left one's grace. */
  protected override moveBrowserSurface(id: SurfaceId, sessionId: string): boolean {
    const surface = this.surfaces.get(id);
    const left = surface?.kind === "browser" ? surface.sessionId : undefined;
    const moved = super.moveBrowserSurface(id, sessionId);
    if (moved && this.browserHost === "restricted") {
      this.cancelSessionGrace(sessionId);
      if (left !== undefined && left !== sessionId) {
        this.historyViewEnded(id, left, "left");
        // Moving away is leaving: the lock of the left session does not wait for this face.
        this.writeLocks.leave(left, id);
        this.startSessionGrace(left);
        // The request that moved it (`/new`, `/resume`, a fork) was written before it ran.
        if (this.memberFaces.has(id)) this.auditSessionShown(id, sessionId);
      }
      this.claimWriteLock(id);
    }
    return moved;
  }

  /**
   * Restricted access: when every face of a session moves to another (an extension's
   * `ctx.newSession` with `withSession`, a regenerated session), the writer moves first, so it is
   * the writer of the new session and the others are its viewers.
   */
  protected override retargetBrowserSurfaces(oldSessionId: string, newSessionId: string): void {
    const writer = this.writeLocks.writer(oldSessionId);
    if (
      this.browserHost === "restricted" &&
      writer !== undefined &&
      oldSessionId !== newSessionId
    ) {
      this.moveBrowserSurface(writer as SurfaceId, newSessionId);
    }
    super.retargetBrowserSurfaces(oldSessionId, newSessionId);
  }

  /** Restricted access: only the writer answers its session's questions (and settles them on init). */
  protected override dialogAnswerAllowed(origin: SurfaceId): boolean {
    return this.browserHost !== "restricted"
      ? super.dialogAnswerAllowed(origin)
      : this.isWriter(origin);
  }

  /** Restricted access: a question with no session behind it has no member to ask; it is refused. */
  protected override ownerlessDialogsAllowed(): boolean {
    if (this.browserHost !== "restricted") return super.ownerlessDialogsAllowed();
    console.warn("[pi-studio web] a question that names no session was cancelled");
    return false;
  }

  /** Restricted access: the `/resume` list goes to the connection that asked for it alone. */
  protected override sessionListTarget(owner: string, origin: SurfaceId | undefined): PostTarget {
    if (this.browserHost === "restricted" && origin !== undefined) {
      return { to: "surface", surfaceId: origin };
    }
    return super.sessionListTarget(owner, origin);
  }

  /**
   * Restricted access: a command acts on the session of the face it came from, and with no face on
   * none; never on the active session, which may be another member's.
   */
  protected override resolveCommandSession(origin?: SurfaceId): AgentSession | undefined {
    if (this.browserHost !== "restricted") return super.resolveCommandSession(origin);
    return origin === undefined ? undefined : this.originSession(origin);
  }

  /**
   * Restricted access: a background run's result is a write no page sent; it is recorded, for the
   * member whose operation started the run when its origin carries one, before it is appended.
   */
  protected override systemWriteAllowed(sessionId: string, what: "subagent_result"): boolean {
    if (this.browserHost !== "restricted") return true;
    const member = currentOrigin()?.member;
    return this.audit({
      ...(member ? { connection: member.connectionId, user: member.user } : {}),
      session: sessionId,
      op: "system_write",
      detail: { what },
    });
  }

  /**
   * Restricted access: each message of the user's role saved to a session gets a line with its
   * entry id, the id a send line's message is found by in the session file. pi saves the message
   * right after it tells the listeners, in the same turn, so the entry is read a microtask later.
   * A run's first `agent_start` is when it began, and its `agent_settled` (an aborted or failed run
   * included) starts the scan of the files it made ({@link startFilesScan}).
   */
  protected override createSessionSubscriber(entry: SessionEntry): (event: unknown) => void {
    const inner = super.createSessionSubscriber(entry);
    if (this.browserHost !== "restricted") return inner;
    return (event) => {
      inner(event);
      const e = event as { type?: unknown; message?: { role?: unknown } };
      if (e.type === "agent_start") this.filesRunStarted(entry.session);
      else if (e.type === "agent_settled") this.startFilesScan(entry.session);
      if (!this.memberAudit || e.type !== "message_end" || e.message?.role !== "user") return;
      const manager = entry.session.sessionManager;
      queueMicrotask(() => {
        const id = manager.getLeafId();
        const saved = id ? manager.getEntry(id) : undefined;
        if (!id || saved?.type !== "message" || saved.message.role !== "user") return;
        this.audit({ session: entry.sessionId, op: "message_saved", detail: { entry: id } });
      });
    };
  }

  // ---- Restricted access: the files of a session ---------------------------------------------

  /** Whether the scan after each run runs: Restricted access with its policy and agent directory. */
  private scansFiles(): boolean {
    return (
      this.browserHost === "restricted" &&
      this.sharedHost !== undefined &&
      this.agentDir !== undefined
    );
  }

  /** The scan state of `session`, made at its first use. */
  private filesScanOf(session: AgentSession): FilesScanState {
    let state = this.filesScans.get(session);
    if (!state) {
      state = { runUploads: [], uploads: [] };
      this.filesScans.set(session, state);
    }
    return state;
  }

  /**
   * A run of `session` begins. Its first `agent_start` (a retry or a recovery repeats it inside the
   * run) is the time the writable places and the workspace are compared with, and the files
   * uploaded for the next run become this run's.
   */
  private filesRunStarted(session: AgentSession): void {
    if (!this.scansFiles()) return;
    const state = this.filesScanOf(session);
    if (state.runStartedAt !== undefined) return;
    state.runStartedAt = Date.now();
    state.runUploads.push(...state.uploads.splice(0));
  }

  /**
   * A run of `session` settled: scan the files it made, after the scan before it if that one still
   * runs. The session's next prompt waits for the scan ({@link beforePrompt}). The member whose
   * operation started the run, when its origin carries one, is the one the audit line names.
   */
  private startFilesScan(session: AgentSession): void {
    if (!this.scansFiles()) return;
    const state = this.filesScanOf(session);
    const member = currentOrigin()?.member;
    const run = {
      startedAt: state.runStartedAt,
      uploads: state.runUploads.splice(0),
      ...(member ? { member } : {}),
    };
    state.runStartedAt = undefined;
    const scanning = (state.scanning ?? Promise.resolve())
      .then(() => this.scanFiles(session, state, run))
      .catch((e) => console.error("[pi-studio web] the files of a run could not be recorded", e));
    state.scanning = scanning;
    void scanning.then(() => {
      if (state.scanning === scanning) state.scanning = undefined;
    });
  }

  /**
   * Scan the four places of `session` for the files its run made or changed. When there is a row or
   * a cut, write the record (`browser-access-files`) to the session, then the audit's line of that
   * write (it names the entry), then show the card to the faces that show the session. A row the
   * session could not read is left out, and so is a file uploaded meanwhile for the next run, which
   * belongs to that run's record. A view of the VS Code history is not scanned.
   */
  private async scanFiles(
    session: AgentSession,
    state: FilesScanState,
    run: {
      readonly startedAt: number | undefined;
      readonly uploads: readonly SharedUploadSaved[];
      readonly member?: OriginMember;
    },
  ): Promise<void> {
    const policy = this.sharedHost;
    const sessionId = session.sessionId;
    if (!policy || this.agentDir === undefined || this.historyViews.has(sessionId)) return;
    const manager = session.sessionManager;
    const entries = manager.getEntries();
    const places = browserAccessFilePlaces(policy, { sessionId, entries, agentDir: this.agentDir });
    if (!places) return;
    const readPolicy = sharedSessionReadPolicy({ sessionId, cwd: manager.getCwd(), entries });
    const forNextRun = (file: string): boolean =>
      state.uploads.some((upload) => samePath(upload.path, file));
    const readable = (file: string): boolean => {
      try {
        return readPolicy !== undefined && sharedReadRefusal(file, readPolicy) === undefined;
      } catch {
        return false;
      }
    };
    const created = Date.parse(manager.getHeader()?.timestamp ?? "");
    const scan = await scanBrowserAccessFiles({
      places,
      snapshot: state.snapshot,
      since:
        lastBrowserAccessFilesScanAt(entries) ??
        (Number.isFinite(created) ? created : (run.startedAt ?? Date.now())),
      runStartedAt: run.startedAt,
      uploads: run.uploads,
      listable: (file) => readable(file) && !forNextRun(file),
    });
    state.snapshot = new Map([...scan.snapshot].filter(([file]) => !forNextRun(file)));
    if (!scan.worthRecording) return;
    const entryId = manager.appendCustomEntry(BROWSER_ACCESS_FILES_TYPE, scan.record);
    const recorded = this.audit({
      ...(run.member ? { connection: run.member.connectionId, user: run.member.user } : {}),
      session: sessionId,
      ...filesRecordLine(entryId, scan.record),
    });
    if (!recorded) {
      // The entry is in the session already; the next history shows it.
      console.error("[pi-studio web] the record of a run's files is not shown: the audit failed");
      return;
    }
    this.pushFilesCard(sessionId, entryId);
  }

  /**
   * Restricted access: a prompt waits for the scan after the session's last run, at most
   * FILES_SCAN_TIME_LIMIT_MS, so that run's record comes before the new message and the new run's
   * files are not in it. With no scan running it starts at once.
   */
  protected override beforePrompt(session: AgentSession): Promise<void> | void {
    const scanning = this.filesScans.get(session)?.scanning;
    if (!scanning) return super.beforePrompt(session);
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, FILES_SCAN_TIME_LIMIT_MS);
      void scanning.then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /**
   * Restricted access: save each file of a send as it was sent (an image or a read document too) in
   * the session's `<scratch>/uploads/` (`saveSharedUpload`), write an `upload` line for each, and
   * add the `[Uploaded files]` paragraph after the text. A file that cannot be saved refuses the
   * send: the files saved for it are removed, and a failed `upload` line says why (after the send's
   * own line, written before the send ran). A line that cannot be written removes them and refuses
   * the send too.
   */
  protected override async receiveAttachments(
    session: AgentSession,
    attachments: readonly unknown[],
    origin: SurfaceId,
  ): Promise<ReceivedAttachments> {
    const policy = this.sharedHost;
    if (this.browserHost !== "restricted" || !policy) {
      return super.receiveAttachments(session, attachments, origin);
    }
    const sessionId = session.sessionId;
    const who = { ...this.faceOfAudit(origin), session: sessionId };
    const saved: SharedUploadSaved[] = [];
    const removeSaved = (): void => {
      for (const file of saved) {
        try {
          fs.rmSync(file.path, { force: true });
        } catch (e) {
          console.error("[pi-studio web] an upload of a refused send could not be removed", e);
        }
      }
    };
    const fail = (reason: UploadFailureReason, bytes?: Uint8Array): ReceivedAttachments => {
      removeSaved();
      const sent = bytes && {
        size: bytes.length,
        sha256: crypto.createHash("sha256").update(bytes).digest("hex"),
      };
      this.audit({ ...who, ...uploadFailedLine(reason, sent) });
      return { ok: false, reason: UPLOAD_FAILED_TEXT };
    };
    let scratch: string;
    try {
      scratch = policy.scratchDir(sessionId);
    } catch {
      return fail("scratch");
    }
    for (const attachment of attachments) {
      const { fileName, content } = (attachment ?? {}) as { fileName?: unknown; content?: unknown };
      if (typeof content !== "string") return fail("invalid");
      const bytes = Buffer.from(content, "base64");
      try {
        saved.push(saveSharedUpload(scratch, typeof fileName === "string" ? fileName : "", bytes));
      } catch (e) {
        const code = e instanceof SharedUploadError ? uploadFailureReason(e.code) : "write_failed";
        return fail(code, bytes);
      }
    }
    for (const file of saved) {
      if (!this.audit({ ...who, ...uploadLine(file) })) {
        removeSaved();
        return { ok: false, reason: AUDIT_REFUSAL_TEXT };
      }
    }
    this.filesScanOf(session).uploads.push(...saved);
    return { ok: true, append: sharedUploadsParagraph(saved) };
  }

  /**
   * Restricted access: a member's download of `requested` through session `sessionId`
   * (RestrictedRoute.download). It is judged only for a session that a connection of that member
   * shows now, and not for a view of the VS Code history; whoever shows it may download, a viewer
   * too. The session's own read policy judges the path (`sharedDownloadDecision`: the read tool's
   * checks, a regular file, one hard link). A refusal's line is written before it is answered; a
   * file's line is written with what the server found when it opened it, and the file is refused
   * when that line cannot be written.
   */
  async memberDownload(
    member: Member,
    sessionId: string,
    requested: string,
  ): Promise<RestrictedDownload> {
    const who = { user: member.user, origin: member.origin, session: sessionId };
    const refuse = (reason: DownloadRefusalReason, judged: string | null): RestrictedDownload => {
      this.audit({ ...who, ...downloadLine({ given: false, path: judged, reason }) });
      return {
        ok: false,
        status: DOWNLOAD_REFUSAL_STATUS[reason],
        ...(reason === "not_shown" ? { message: DOWNLOAD_NOT_SHOWN_TEXT } : {}),
      };
    };
    const shown = [...(this.browserSurfacesBySession.get(sessionId) ?? [])].some(
      (id) => this.memberFaces.get(id)?.member.user === member.user,
    );
    const session = this.sessionTabRegistry.sessionRegistry.get(sessionId)?.session;
    if (this.browserHost !== "restricted" || !shown || !session) {
      return refuse("not_shown", null);
    }
    if (this.historyViews.has(sessionId)) return refuse("history_view", null);
    const manager = session.sessionManager;
    const policy = sharedSessionReadPolicy({
      sessionId,
      cwd: manager.getCwd(),
      entries: manager.getEntries(),
    });
    if (!policy) return refuse("no_read_policy", null);
    const decision = sharedDownloadDecision(requested, policy);
    if (!decision.ok) return refuse(downloadRefusalReason(decision.reason), decision.path);
    return {
      ok: true,
      path: decision.path,
      dev: decision.dev,
      ino: decision.ino,
      record: (opened) => {
        const line =
          opened.result === "ok"
            ? downloadLine({ given: true, path: decision.path, size: opened.size })
            : downloadLine({ given: false, path: decision.path, reason: opened.result });
        if (this.audit({ ...who, ...line })) return undefined;
        return { ok: false, status: 403, message: AUDIT_REFUSAL_TEXT };
      },
    };
  }

  /** Restricted access: a run that ended frees a lock no writer holds. */
  protected override onSessionStatusChanged(
    sessionId: string,
    status: SessionStatus | undefined,
  ): void {
    super.onSessionStatusChanged(sessionId, status);
    if (this.browserHost === "restricted") this.writeLocks.runEnded(sessionId);
  }

  protected override originMember(origin: SurfaceId): OriginMember | undefined {
    const face = this.memberFaces.get(origin);
    return face ? { user: face.member.user, connectionId: face.connectionId } : undefined;
  }

  /** Restricted access: an origin that names no live face has no session (not the active one). */
  protected override originEntry(origin: SurfaceId): SessionEntry | undefined {
    if (this.browserHost === "restricted" && !this.surfaces.has(origin)) {
      const context = currentOrigin();
      if (!context?.composer || context.surfaceId !== origin) return undefined;
    }
    return super.originEntry(origin);
  }

  /** Restricted access: `/resume` moves only the connection that asked; its session stays open. */
  protected override resumeReplacesSession(origin: SurfaceId): boolean {
    return this.browserHost !== "restricted" && super.resumeReplacesSession(origin);
  }

  /** Restricted access tells no member of a question of another session. */
  protected override notifyHeldQuestion(owner: string, kind?: BlockedKind): void {
    if (this.browserHost !== "restricted") super.notifyHeldQuestion(owner, kind);
  }

  /** Restricted access: a snapshot carries its own session's todolist progress. */
  protected override todolistSessionOf(sessionId: string): string | undefined {
    return this.browserHost === "restricted" ? sessionId : super.todolistSessionOf(sessionId);
  }

  /** Close every face and every session; the host process exits after this. */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.cancelGrace();
    for (const timer of this.sessionGraceTimers.values()) clearTimeout(timer);
    this.sessionGraceTimers.clear();
    this.writeLocks.clear();
    for (const s of Array.from(this.surfaces.values())) {
      if (s.kind === "browser") s.host.close(CLOSE_SHUTDOWN, "The web host stopped");
      else (s.host as WebFaceHost).closeChannel(CLOSE_SHUTDOWN, "The web host stopped");
      this.detachSurface(s.id);
      this.initSettledFaces.delete(s.id);
      this.memberFaces.delete(s.id);
    }
    this.flushHeldWarnings();
    this.drainPendingDialogs();
    await this.closeAllSessions();
  }

  /**
   * Tell the user something. Restricted access: the connection whose operation it comes from, else
   * the connections that show the session that operation started in; what no member's work raised
   * goes to the administrator ({@link toAdministrator}).
   */
  private notifyFaces(level: NotifyLevel, message: string): void {
    if (this.browserHost === "restricted") {
      const origin = currentOrigin();
      if (origin && this.noticeToBrowserOrigin(origin, message)) return;
      const sessionId = origin?.sessionId;
      if (sessionId !== undefined && this.browserSurfacesBySession.has(sessionId)) {
        this.postEvent({ to: "session", sessionId }, { kind: "notice", text: message });
        return;
      }
      if (!origin) this.toAdministrator(level, message);
      return;
    }
    if (this.surfaces.size === 0) {
      console.log(`[pi-studio web] ${level}: ${message}`);
      return;
    }
    this.postEvent({ to: "allSurfaces" }, { kind: "notice", text: message });
  }

  // ---- warnings of the services build -------------------------------------------------------

  // The page replaces its conversation on every `history`. The first `init` builds the services,
  // which raises the warnings, and sends two `history` after that; a `/reload` that picks up a
  // changed set of settings raises them and then sends the regenerated session's `history`. So
  // the warning hooks (`maybeWarnUntrustedProject`, `maybeWarnWeakenedToggles` and the two of the
  // access rules, `presentAccessRulesCheck` and `presentAccessRulesWarnings`) hold their warnings
  // until the operation that raised them ends, and send them to a page that has run its `init`.
  // Other notices are sent when raised.

  /** A warning about the whole process: the administrator's, never a member's. */
  private toAdministrator(level: NotifyLevel, message: string): void {
    if (this.adminNotice) this.adminNotice(message);
    else console.log(`[pi-studio web] ${level}: ${message}`);
  }

  /**
   * Raise a warning of the services build: held while an operation is open, else sent at once.
   * Restricted access sends it to the administrator at once.
   */
  private warnAfterRepaint(level: NotifyLevel, message: string): void {
    if (this.browserHost === "restricted") {
      this.toAdministrator(level, message);
      return;
    }
    if (this.warningHolds > 0 || (this.heldWarnings.length > 0 && this.surfaces.size > 0)) {
      this.heldWarnings.push({ level, message });
      return;
    }
    this.notifyFaces(level, message);
  }

  /**
   * Run an operation that repaints the page; warnings raised meanwhile are held until every open
   * operation has ended. There is no timer, which would bring back the race with the `history`:
   * an operation that never ends leaves its warnings unsent.
   */
  private async holdWarnings<T>(run: () => Promise<T>): Promise<T> {
    this.warningHolds++;
    try {
      return await run();
    } finally {
      this.warningHolds--;
      this.flushHeldWarnings();
    }
  }

  /**
   * Send the held warnings once no operation is open and every attached face has run its `init`.
   * With no face attached they go to the console, as `notifyFaces` does. A face that has not run
   * `init` yet leaves them held for its own; one that never does (a client that is not the page)
   * gets none.
   */
  private flushHeldWarnings(): void {
    if (this.warningHolds > 0 || this.heldWarnings.length === 0) return;
    for (const id of this.surfaces.keys()) {
      if (!this.initSettledFaces.has(id)) return;
    }
    for (const { level, message } of this.heldWarnings.splice(0)) {
      try {
        this.notifyFaces(level, message);
      } catch (e) {
        console.warn(
          `[pi-studio web] could not send a held warning: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  }

  /** The page's `init` is an operation: the first one builds the services (`holdWarnings`). */
  protected override async handleCommand(cmd: AddressedHostBoundMsg): Promise<void> {
    if (this.browserHost === "restricted") {
      // A frame of a face that is gone (closed while it was on its way) runs nothing.
      if (!this.surfaces.has(cmd.origin)) return;
      if (!this.writeAllowed(cmd)) return;
      if (!this.auditCommand(cmd)) return this.refuseUnrecorded(cmd);
      // The fork list went to this face alone; its answer is read here, not as a session's question.
      if (cmd.kind === "pick_item" && cmd.pickerId === "fork") {
        return this.answerForkList(cmd.origin, cmd.itemId);
      }
      return super.handleCommand(cmd);
    }
    if (cmd.kind !== "init") return super.handleCommand(cmd);
    const run = async (): Promise<void> => {
      try {
        await super.handleCommand(cmd);
      } finally {
        if (this.surfaces.has(cmd.origin)) this.initSettledFaces.add(cmd.origin);
      }
    };
    return this.holdWarnings(run);
  }

  /** `/reload` is an operation: it can rebuild the services and then regenerate the session. */
  override async reloadSession(sessionId?: string): Promise<void> {
    return this.holdWarnings(() => super.reloadSession(sessionId));
  }

  // ---- transport ----------------------------------------------------------------------------

  protected override postToHost(surface: CoreSurface, event: ViewBoundMsg): void {
    if (surface.kind === "browser" && event.kind === "tabs") {
      surface.host.post(tabsOfOneSession(event, surface.sessionId));
      return;
    }
    (surface.host as WebChatHost).post(event);
  }

  /** A face's message, stamped with that face's id; anything that is not a message is dropped. */
  protected inboundMessage(raw: unknown, surfaceId: SurfaceId): AddressedHostBoundMsg | undefined {
    return stampInboundMessage(raw, surfaceId);
  }

  // ---- command policy (web host design 2.5) --------------------------------------------------

  // The rules are browser/policy.ts's, shared with the extension's chat; this host gives them the
  // state they read.

  /** Restricted access refuses an origin that names no live face (a connection that is gone). */
  protected override routeAllowed(kind: HostBoundMsg["kind"], origin: SurfaceId): boolean {
    if (this.browserHost === "restricted" && !this.surfaces.has(origin)) return false;
    return browserRouteAllowed(this.browserHost, kind);
  }

  protected override execCommandAllowed(
    command: ClassifiedCommandLabel,
    origin: SurfaceId,
  ): boolean {
    if (this.browserHost === "restricted" && !this.surfaces.has(origin)) return false;
    return (
      browserExecCommandAllowed(this.browserHost, command, (text) =>
        this.builtInOnlyToken(text, this.originSession(origin)),
      ) &&
      (!this.sharedHost ||
        !sharedLabelRefused(command, (text) => this.isExtensionCommand(text, origin)))
    );
  }

  /**
   * In the shared mode ChatCore asks this about the text each path is about to send to the
   * session (typed line, attachment, edited resend, steer, follow-up), after its rewrites: so
   * the extension-command lookup sees the text the SDK would see.
   */
  protected override submitAllowed(text: string, origin: SurfaceId): boolean {
    return (
      browserSubmitAllowed(this.browserHost, text, (line) =>
        this.builtInOnlyToken(line, this.originSession(origin)),
      ) &&
      (!this.sharedHost ||
        !sharedTextRefused(text, (line) => this.isExtensionCommand(line, origin)))
    );
  }

  /**
   * The last check before a host prompt, by name only: ChatCore's own backstop refuses extension
   * commands, and this one refuses the names of shared-commands.ts, whichever path sent them.
   */
  protected override async promptTracked(
    session: AgentSession,
    ...args: Parameters<AgentSession["prompt"]>
  ): Promise<void> {
    if (this.sharedHost && sharedNameRefused(slashName(args[0]))) {
      throw new Error("This command is unavailable in shared mode.");
    }
    return super.promptTracked(session, ...args);
  }

  protected override userBashAllowed(): boolean {
    return browserUserBashAllowed();
  }

  protected override pickerAllowed(pickerId: string, itemId: string, origin: SurfaceId): boolean {
    const owner = this.originEntry(origin)?.sessionId ?? NO_ACTIVE_SESSION_OWNER;
    return browserPickerAllowed(
      pickerId,
      itemId,
      this.dialogsByOwner.get(owner)?.pickerData.get(pickerId),
    );
  }

  protected override refuseCommand(what: string, origin: SurfaceId): void {
    // `what` may hold a command's argument: the line names no more than that one was refused.
    if (this.browserHost === "restricted") {
      this.audit({
        ...this.faceOfAudit(origin),
        op: "command",
        result: "refused",
        reason: "not_served",
      });
    }
    this.postEvent(
      { to: "surface", surfaceId: origin },
      { kind: "notice", text: browserRefusalText(what) },
    );
  }

  // ---- one tab (web host design H4, D9) ------------------------------------------------------

  /**
   * The user's /new waits for the current response: replacing the session would abort it.
   * Restricted access moves only that connection and leaves the session running.
   */
  protected override newSessionAllowed(
    options: { origin?: SurfaceId } | undefined,
    source: AgentSession | undefined,
  ): boolean {
    if (this.browserHost === "restricted") return true;
    if (!options?.origin || !this.isSessionBusy(source)) return true;
    this.postEvent(
      { to: "surface", surfaceId: options.origin },
      {
        kind: "notice",
        text: "Wait for the current response to finish before starting a new session.",
      },
    );
    return false;
  }

  /**
   * A new session replaces the one in the tab, as /resume does, instead of opening a second tab.
   * The replaced session is closed once it is idle: an extension that starts a session from its
   * own command (handoff) is still inside that session's prompt here.
   */
  protected override placeNewSession(
    session: AgentSession,
    previous: AgentSession | undefined,
  ): void {
    const prevId = previous?.sessionId;
    // Restricted access: a tab of its own; the face that asked follows it (captureFollowOrigin).
    if (
      this.browserHost === "restricted" ||
      !prevId ||
      !this.sessionTabRegistry.tabs.some((t) => t.sessionId === prevId)
    ) {
      super.placeNewSession(session, previous);
      return;
    }
    const outgoing = this.sessionTabRegistry.sessionRegistry.get(prevId)?.uiCache;
    this.sessionTabRegistry.activateSession(session);
    this.sessionTabRegistry.replaceTabSession(prevId);
    const target = { to: "session" as const, sessionId: session.sessionId };
    this.clearExtensionUiState(outgoing, target);
    this.replayExtensionUiState(target);
    this.pushState(target);
    this.pushMessages(target);
    this.sessionTabRegistry.pushTabs();
    this.pushSystemPrompt(target);
    void this.retireWhenIdle(prevId, session.sessionFile);
  }

  private async retireWhenIdle(
    sessionId: string,
    targetSessionFile: string | undefined,
  ): Promise<void> {
    for (;;) {
      const entry = this.sessionTabRegistry.sessionRegistry.get(sessionId);
      if (!entry) return;
      if (!this.isSessionBusy(entry.session)) break;
      await new Promise((resolve) => setTimeout(resolve, RETIRE_POLL_MS));
    }
    await this.sessionTabRegistry.retireEntry(sessionId, targetSessionFile);
  }

  /**
   * ctx.switchSession to another file would open a second tab, so only the caller's own session
   * file is allowed (the base rebuilds the tab from the file); ctx.fork is refused by
   * forkActiveSession (a member forks from the page: `fork`, `fork_from`).
   */
  protected override commandContextOverrides(
    entry: SessionEntry,
    actions: ExtensionCommandContextActions,
  ): ExtensionCommandContextActions {
    return {
      ...actions,
      switchSession: async (sessionPath, options) => {
        const own = entry.session.sessionFile;
        if (own && sessionPath && samePath(own, sessionPath)) {
          return actions.switchSession(sessionPath, options);
        }
        this.notifyFaces("info", "Browser Access では未対応: switchSession");
        return { cancelled: true };
      },
    };
  }

  /** The menu lists only the built-ins the web host runs (the others are refused anyway). */
  protected override catalogFilter(entries: CmdEntry[]): CmdEntry[] {
    const menu = browserMenuEntries(this.browserHost, entries);
    return this.sharedHost ? sharedMenuEntries(menu) : menu;
  }

  // ---- routes the extension serves ----------------------------------------------------------

  protected override platformRoutes(): HostRoutes {
    const routes = {} as Record<HostRouteKind, (cmd: { origin: SurfaceId }) => void>;
    for (const kind of HOST_ROUTE_KINDS) {
      routes[kind] = (cmd) => this.refuseCommand(kind, cmd.origin);
    }
    // Sent by the page as you type `@`; answer with no files so its list closes.
    routes.file_query = (cmd) =>
      this.postEvent({ to: "surface", surfaceId: cmd.origin }, {
        kind: "file_results",
        files: [],
      } as ViewBoundMsg);
    // Only VS Code's compose-in-editor asks for this.
    routes.compose_draft = () => {};
    routes.overlay_focus = (cmd) => {
      const c = cmd as { origin: SurfaceId; active: boolean };
      this.overlayActiveBySurface.set(c.origin, c.active);
    };
    // Restricted access forks for a member (this runs in the base constructor: the host is read at
    // each call). The web host refuses both.
    routes.fork = (cmd) => {
      const c = cmd as { origin: SurfaceId; latest?: boolean };
      if (this.browserHost !== "restricted") return this.refuseCommand("fork", c.origin);
      if (c.latest) return void this.forkForFace(c.origin);
      return void this.forkFromSelection(this.originSession(c.origin), c.origin);
    };
    routes.fork_from = (cmd) => {
      const c = cmd as { origin: SurfaceId; entryId: string };
      if (this.browserHost !== "restricted") return this.refuseCommand("fork_from", c.origin);
      return void this.forkForFace(c.origin, c.entryId);
    };
    return routes as unknown as HostRoutes;
  }

  // ---- what only the extension has ----------------------------------------------------------

  protected override closeEditorSurface(): void {}
  protected override async openAuthPanel(): Promise<void> {
    this.notifyFaces("info", "Browser Access では未対応: /auth");
  }
  protected override async loginByReference(): Promise<void> {
    this.notifyFaces("info", "Browser Access では未対応: /login");
  }
  /** Nothing to apply: the shell comes from settings.json (web host design H2). */
  protected override applyHostSettings(_settingsManager: SettingsManager): void {}
  protected override globalStoragePath(): string | undefined {
    return this.storagePath;
  }
  protected override async resumeSessionFile(): Promise<void> {
    this.notifyFaces("info", "Browser Access では未対応: /sessions");
  }
  protected override onSessionRenamed(): void {}
  protected override hostWorkspaceState(): MementoLike {
    return this.memento;
  }
  protected override hostGlobalState(): MementoLike {
    return this.globalMemento;
  }
  /**
   * Tell the page what a check of the access rules found, as the other warnings of the services
   * build are told (held until the page has repainted). Notice only: this host approves nothing,
   * so a change made after it read a rules file stays waiting until it restarts. The service says
   * the same content once.
   */
  protected override presentAccessRulesCheck(check: AccessRulesCheck): void {
    for (const notice of check.notices) {
      const { level, message } = describeAccessRulesNotice(notice, "webHost");
      this.warnAfterRepaint(level, message);
    }
  }
  /**
   * Tell the page each warning about access rules that cannot take effect once, as the other
   * warnings of the services build are told (held until the page has repainted). A warning that no
   * longer holds is forgotten, so it is told again when it comes back; memory only, as this host's
   * other notices are.
   */
  protected override presentAccessRulesWarnings(warnings: readonly AccessRulesWarning[]): void {
    const { show, shown } = claimAccessRulesWarnings(this.accessRulesWarningsShown, warnings);
    this.accessRulesWarningsShown = shown;
    for (const warning of show) this.warnAfterRepaint("warning", warning.message);
  }
  protected override checkpointDiffViewer(): CheckpointDiffViewer {
    return {
      list: () => [],
      openSingle: async () =>
        this.notifyFaces("info", "Browser Access では未対応: checkpoint diff"),
      openMulti: async () => this.notifyFaces("info", "Browser Access では未対応: checkpoint diff"),
    };
  }
  protected override switchFollowOriginSurface(
    _entry: SessionEntry,
    _target: AgentSession,
  ): boolean {
    return false;
  }
  protected override syncSurfaceTitles(): void {}
  protected override async forkActiveSession(): Promise<AgentSession | undefined> {
    this.notifyFaces("info", "Browser Access では未対応: fork");
    return undefined;
  }
  /** Trust is read only here (web host design H7): say so once per folder, with no action. */
  protected override maybeWarnUntrustedProject(cwd: string): void {
    if (this.untrustedNoticeShown.has(cwd)) return;
    if (getProjectTrust(cwd) || !hasGatedProjectResources(cwd)) return;
    this.untrustedNoticeShown.add(cwd);
    this.warnAfterRepaint(
      "warning",
      "This folder is not trusted, so its project resources (.pi/) are not loaded. Trust it from VS Code or the pi CLI.",
    );
  }
  /**
   * Tell the page once per set of settings when the workspace's `.vscode/settings.json` switches
   * off a guard the user switched on, or switches on a capability the user left off
   * (`workspace-toggle-notice.ts`, as the extension does). A notice is not worth a failed start,
   * so this never throws.
   */
  protected override maybeWarnWeakenedToggles(): void {
    const config = this.webConfig;
    if (!config) return;
    try {
      const found = findWeakenedToggles((key) => config.inspect(`pi.${key}`));
      const message = describeWeakenedToggles(found);
      if (!message) return;
      const signature = weakenedTogglesSignature(found);
      if (this.weakenedNoticeShown.has(signature)) return;
      this.weakenedNoticeShown.add(signature);
      this.warnAfterRepaint("warning", message);
    } catch (e) {
      console.warn(
        `[pi-studio web] could not check the workspace settings for weakened guards: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
  /** One folder only: the cwd the host was started with. */
  protected override async pickPrimaryRoot(): Promise<string | null> {
    return null;
  }
  protected override retargetSurface(): void {}
  override async exportSession(origin?: SurfaceId): Promise<void> {
    this.refuseIfFace("/export", origin);
  }
  override focusChat(): void {}
  /** Restricted access: the list of the user messages to fork from, to the face that asked. */
  protected override async forkFromSelection(
    session: AgentSession | undefined,
    origin?: SurfaceId,
  ): Promise<void> {
    if (this.browserHost !== "restricted" || origin === undefined) {
      this.refuseIfFace("/fork", origin);
      return;
    }
    if (session) this.offerForkList(origin, session);
  }
  /** Restricted access: a `/resume` row is answered with its session id; no file path reaches a page. */
  protected override resumeItemId(session: SessionInfo): string {
    return this.browserHost === "restricted" ? session.id : super.resumeItemId(session);
  }
  /** The copies of the VS Code history being viewed may be loaded, although outside the store. */
  protected override viewOnlySessionFile(file: string): boolean {
    for (const view of this.historyViews.values()) {
      if (samePath(view.snapshot, file)) return true;
    }
    return false;
  }
  protected override async handleTreeOpen(origin: SurfaceId): Promise<void> {
    this.refuseCommand("/tree", origin);
  }
  override async handleTrustCommand(): Promise<void> {
    this.notifyFaces("info", "Browser Access では未対応: /trust");
  }
  protected override async importSession(origin: SurfaceId): Promise<void> {
    this.refuseCommand("/import", origin);
  }
  override async showDebugInfo(origin?: SurfaceId): Promise<void> {
    this.refuseIfFace("/debug", origin);
  }
  override async showHotkeys(origin?: SurfaceId): Promise<void> {
    this.refuseIfFace("/hotkeys", origin);
  }
  override async showSessionDashboard(): Promise<void> {
    this.notifyFaces("info", "Browser Access では未対応: /sessions");
  }
  protected override refreshTreeIfOpen(): void {}
  protected override async openSourceSession(
    _checkpointId: string,
    origin: SurfaceId,
  ): Promise<void> {
    this.refuseCommand("checkpoint", origin);
  }

  private refuseIfFace(what: string, origin: SurfaceId | undefined): void {
    if (origin) this.refuseCommand(what, origin);
    else this.notifyFaces("info", `Browser Access では未対応: ${what}`);
  }
}

/**
 * The `tabs` event as a connection of Restricted access gets it: the tab of the session it shows
 * only, with no session file path, and that session's state.
 */
function tabsOfOneSession(
  event: Extract<ViewBoundMsg, { kind: "tabs" }>,
  sessionId: string,
): Extract<ViewBoundMsg, { kind: "tabs" }> {
  const tabs = event.tabs
    .filter((t) => t.sessionId === sessionId)
    .map((t) => ({ ...t, sessionPath: "" }));
  const status = event.statuses?.[sessionId];
  const binding = event.bindings?.[sessionId];
  const transfers = event.composerTransfers?.filter(
    (t) => t.fromSessionId === sessionId || t.toSessionId === sessionId,
  );
  return {
    kind: "tabs",
    tabs,
    activeTabId: tabs[0]?.tabId ?? "",
    ...(transfers ? { composerTransfers: transfers } : {}),
    ...(status ? { statuses: { [sessionId]: status } } : {}),
    ...(binding ? { bindings: { [sessionId]: binding } } : {}),
  };
}

/**
 * A face of Restricted access. The page's address names a session, not a tab, so the tab the chat
 * points it at is told as that tab's session id.
 */
class MemberFaceHost extends BrowserFaceHost {
  constructor(
    channel: WebFaceChannel,
    sessionId: string,
    private readonly sessionOfTab: (tabId: string) => string | undefined,
  ) {
    super(channel, sessionId);
  }

  override showTab(tabId: string): void {
    const sessionId = this.sessionOfTab(tabId);
    if (sessionId !== undefined) super.showTab(sessionId);
  }
}

/** A face backed by one WebSocket: sends events as JSON text and reports its own close. */
class WebFaceHost implements WebChatHost {
  readonly kind = "sidebar" as const;
  private readonly disposeListeners = new Set<() => void>();

  constructor(private readonly channel: WebFaceChannel) {
    channel.onClose(() => {
      for (const l of this.disposeListeners) l();
    });
  }

  post(event: ViewBoundMsg): void {
    this.channel.send(JSON.stringify(event));
  }

  closeChannel(code: number, reason: string): void {
    this.channel.close(code, reason);
  }

  setTitle(): void {}
  reveal(): void {}

  onDidDispose(listener: () => void): DisposableLike {
    this.disposeListeners.add(listener);
    return { dispose: () => this.disposeListeners.delete(listener) };
  }
}
