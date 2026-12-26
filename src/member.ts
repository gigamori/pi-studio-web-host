// member.ts — a Restricted access process: `node dist/web-host.cjs --member --pi-studio-root <dir>`,
// started by the pi-studio extension with an IPC channel (pi-studio src/web-host-ipc.ts).
//
// The launcher has already cut the environment to the allowlist (shared-env.ts). The process then
//   1. ends unless it has an IPC channel, and unless `init` comes within INIT_TIMEOUT_MS;
//   2. checks, before `ready`: the build ID, the workspace id, the settings (read from the
//      extension's snapshot as Restricted access reads them), the front proof file, the members'
//      places against the closed directories (the audit directory among them), Caddy's admin API,
//      the lock of the workspace, the members' entry, that the audit can be written, the port; and
//      the further checks the caller adds. Any of them failing sends `fatal` and ends the process:
//      it never starts in a weaker mode instead;
//   3. serves the members through the front (no one-time URL), writes its record for the list,
//      and sends `ready`;
//   4. stops on `stop`, on the end of the IPC channel, and when its parent process is gone.
// It prints neither a URL nor a secret: its output goes to the extension's output channel.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
  parsePortRange,
  RESTRICTED_ORIGINS_SETTING,
  RESTRICTED_PORT_RANGE_SETTING,
} from "pi-studio/src/browser-access-config.ts";
import { processAlive } from "pi-studio/src/browser-directory.ts";
import { reauthMsOf } from "pi-studio/src/browser/restricted.ts";
import { startWebServer, type WebServer } from "pi-studio/src/browser/server.ts";
import { registerPlatform } from "pi-studio/src/core/platform.ts";
import {
  createSharedHostPolicy,
  SHARED_HOST_CONFIG,
  sharedAgentDirFolderProblem,
  type SharedHostPolicy,
} from "pi-studio/src/core/shared-host-policy.ts";
import { sharedWithheldAllowedPaths } from "pi-studio/src/extensions/workspace-sandbox.ts";
import {
  AUDIT_DIR_SETTING,
  ensureFrontSecret,
  frontSecretReader,
  liveHosts,
  removeHostRecord,
  resolveAuditDir,
  webHostFolderOf,
  workspaceIdOf,
  writeHostRecord,
} from "pi-studio/src/web-host-directory.ts";
import {
  parseParentMessage,
  WEB_HOST_IPC_VERSION,
  type ChildMessage,
  type InitMessage,
  type SettingsSnapshot,
  type StopReason,
} from "pi-studio/src/web-host-ipc.ts";
import { parseMemberArgs } from "./args.ts";
import { AUDIT_STOP_OP, AuditLog } from "./audit.ts";
import { EMBEDDED_BUILD_ID } from "./build-id.ts";
import {
  acquireWorkspaceLock,
  checkBuildId,
  checkCaddyAdmin,
  checkMemberOrigins,
  MemberStartRefusal,
  memberPortOrder,
  type WorkspaceLock,
} from "./member-checks.ts";
import { assertPiStudioBuilt } from "./pi-studio-root.ts";
import { setUpRuntime } from "./runtime-setup.ts";
import {
  ownerCaddyDir,
  SHARED_WORKSPACE_ONLY_KEYS,
  sharedDataRoot,
  sharedPolicyOptions,
  sharedShellReviewProblem,
} from "./shared-host.ts";
import {
  forkSnapshotsDirOf,
  historySnapshotsDirOf,
  SHARE_VSCODE_HISTORY_SETTING,
} from "pi-studio/src/core/restricted-history.ts";
import { MEMBER_PAGE } from "./member-page.ts";
import {
  registerMemberClaudeAgentSdk,
  type MemberClaudeAgentSdk,
} from "./member-claude-agent-sdk.ts";
import { LLM_WIKI_ENABLED_SETTING, preloadMemberLlmWiki } from "./member-llm-wiki.ts";
import { stopCloseCode } from "./member-stop.ts";
import { WebChat, type MemberHistoryEvent } from "./web-chat.ts";
import { WebConfig } from "./web-config.ts";
import { createWebPlatform } from "./web-platform.ts";

/** How long the process waits for `init` before it ends. */
export const INIT_TIMEOUT_MS = 10_000;
/** How often the process looks for its parent; it stops when the parent is gone. */
export const PARENT_CHECK_MS = 5_000;
/** How long the stop waits for the sessions to end before it ends the process anyway. */
export const SESSION_STOP_MS = 5_000;
/** What the output says of this process. */
const LOG_PREFIX = "pi-studio Restricted access:";

const GRACE_SETTING = "pi.browserAccess.restricted.graceSeconds";
const REAUTH_SETTING = "pi.browserAccess.restricted.reauthSeconds";

/** What a check the caller adds is given. */
export interface MemberStartContext {
  readonly agentDir: string;
  readonly workspaceId: string;
  readonly folder: string;
  readonly config: WebConfig;
  readonly policy: SharedHostPolicy;
  /** Tell the administrator something (a `notice`). */
  readonly notice: (message: string) => void;
}

/** A check the caller adds; it throws MemberStartRefusal to refuse the start. */
export interface MemberStartCheck {
  readonly name: string;
  run(context: MemberStartContext): void | Promise<void>;
}

/** What the caller adds to the start and the stop. */
export interface MemberHooks {
  /** Run after the built-in checks, before the server starts. */
  readonly checks?: readonly MemberStartCheck[];
  /** Run in the stop, after the sessions closed and before the process ends. */
  readonly onStop?: readonly ((reason: StopReason) => void | Promise<void>)[];
  /** Told when a member starts or ends viewing the VS Code history, and when one forks. */
  readonly memberEvents?: (event: MemberHistoryEvent) => void;
}

function log(message: string): void {
  console.log(`${LOG_PREFIX} ${message}`);
}

function logError(message: string, error?: unknown): void {
  const detail =
    error === undefined ? "" : `: ${error instanceof Error ? error.message : String(error)}`;
  console.error(`${LOG_PREFIX} ${message}${detail}`);
}

/** Send to the parent; resolves once the message is handed over (or the channel is gone). */
function send(message: ChildMessage): Promise<void> {
  return new Promise((resolve) => {
    if (!process.send || !process.connected) return resolve();
    const timer = setTimeout(resolve, 2_000);
    try {
      process.send(message, undefined, {}, () => {
        clearTimeout(timer);
        resolve();
      });
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Run a Restricted access process. `removedAtBoot` is what the launcher cut (undefined when the
 * main bundle was started on its own, which is refused).
 */
export async function runMember(
  argv: readonly string[],
  removedAtBoot: readonly string[] | undefined,
  hooks: MemberHooks = {},
): Promise<void> {
  const args = parseMemberArgs(argv);
  if (removedAtBoot === undefined) {
    throw new Error("Start Restricted access with dist/web-host.cjs, not the main bundle.");
  }
  if (!process.send) {
    throw new Error(
      "Restricted access is started by the pi-studio extension (Browser Access); it does not run on its own.",
    );
  }
  // The output goes to pipes the parent reads. Once the parent is gone, writing to them fails
  // (EPIPE); that must not end the stop half way, before the record and the lock are removed.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => {});
  // A member's session reads the installed packages and installs none into the owner's store.
  process.env.PI_OFFLINE = "1";
  log(
    `${removedAtBoot.length} environment variables not on the allowlist were removed at start-up`,
  );

  const parentPid = process.ppid;
  const cleanups: (() => void)[] = [];
  const cleanUp = (): void => {
    for (const step of cleanups.splice(0).reverse()) {
      try {
        step();
      } catch (error) {
        logError("clean-up failed", error);
      }
    }
  };

  let stopHandler: ((reason: StopReason) => void) | undefined;
  let earlyStop = false;
  const requestStop = (reason: StopReason): void => {
    if (stopHandler) return stopHandler(reason);
    // Before the server runs there is nothing to close but what the start made.
    if (earlyStop) return;
    earlyStop = true;
    cleanUp();
    process.exit(0);
  };

  let initArrived: ((init: InitMessage) => void) | undefined;
  let snapshot: SettingsSnapshot = {};
  /** What follows a new set of settings once the chat runs. */
  let onSettings: (() => void) | undefined;
  /** The SDK's source (once `init` named one) and the directory a message named before it. */
  let memberSdk: MemberClaudeAgentSdk | undefined;
  let earlySdkDir: string | undefined;
  process.on("message", (raw) => {
    const message = parseParentMessage(raw);
    if (!message) {
      logError("dropped a message from the parent that is not of the contract");
      return;
    }
    if (message.kind === "init") {
      if (!initArrived) return logError("dropped a second init");
      const arrived = initArrived;
      initArrived = undefined;
      arrived(message);
    } else if (message.kind === "config") {
      snapshot = message.settings;
      onSettings?.();
    } else if (message.kind === "claudeAgentSdk") {
      if (memberSdk) memberSdk.setDir(message.dir);
      else earlySdkDir ??= message.dir;
    } else {
      requestStop(message.reason);
    }
  });
  process.on("disconnect", () => requestStop("exit"));
  process.on("SIGINT", () => requestStop("exit"));
  process.on("SIGTERM", () => requestStop("exit"));
  const parentWatch = setInterval(() => {
    if (!processAlive(parentPid)) {
      log("the parent process is gone: stopping");
      requestStop("exit");
    }
  }, PARENT_CHECK_MS);
  cleanups.push(() => clearInterval(parentWatch));

  const init = await new Promise<InitMessage | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(undefined), INIT_TIMEOUT_MS);
    initArrived = (message) => {
      clearTimeout(timer);
      resolve(message);
    };
  });

  const refuse = async (message: string): Promise<never> => {
    logError(`cannot start: ${message}`);
    await send({ kind: "fatal", message });
    cleanUp();
    process.exit(1);
  };
  const notice = (message: string): void => {
    log(`notice: ${message}`);
    void send({ kind: "notice", message });
  };

  if (!init) {
    return refuse(`no init came within ${INIT_TIMEOUT_MS / 1000} seconds.`);
  }
  snapshot = init.settings;
  // The provider loads the SDK from the place the extension names, and from nowhere else. Without
  // it in `init` (an extension that registered no source), the provider imports the SDK itself.
  if (init.claudeAgentSdk) {
    const sdk = registerMemberClaudeAgentSdk(init.claudeAgentSdk, log);
    memberSdk = sdk;
    cleanups.push(() => sdk.dispose());
    if (earlySdkDir !== undefined) sdk.setDir(earlySdkDir);
  }

  let started: StartedMember | undefined;
  /** Tell the parent where things stand (after `ready`, and when the audit's state changes). */
  const sendStatus = (): void => {
    if (!started) return;
    void send({
      kind: "status",
      ...started.chat.memberStatus(),
      audit: started.audit.state,
      auditDir: started.audit.dir,
    });
  };
  const auditChanged = (state: "ok" | "failing", dir: string, code?: string): void => {
    notice(
      state === "failing"
        ? `The audit cannot be written in ${dir} (${code ?? "error"}): members' operations are refused and no new connection is taken until it can be written again.`
        : `The audit can be written again in ${dir}: members' operations are taken again.`,
    );
    sendStatus();
  };
  try {
    started = await startMember(
      args.piStudioRoot,
      init,
      () => snapshot,
      notice,
      cleanups,
      hooks,
      auditChanged,
    );
  } catch (error) {
    if (error instanceof MemberStartRefusal) return refuse(error.message);
    return refuse(error instanceof Error ? error.message : String(error));
  }
  const { server, chat, agentDir, audit, config } = started;
  if (earlyStop) return;
  onSettings = () => {
    chat.vscodeHistorySharingChanged();
    const now = resolveAuditDir(
      config.get(AUDIT_DIR_SETTING),
      agentDir,
      init.workspace.workspaceId,
    );
    if (!("dir" in now) || path.resolve(now.dir) !== path.resolve(audit.dir)) {
      notice(
        `"${AUDIT_DIR_SETTING}" changed; the audit stays in ${audit.dir} until Restricted access starts again.`,
      );
    }
  };
  chat.vscodeHistorySharingChanged();

  writeHostRecord(agentDir, {
    pid: process.pid,
    port: server.port,
    workspaceId: init.workspace.workspaceId,
    ...(init.workspace.name ? { workspace: init.workspace.name } : {}),
  });
  cleanups.push(() => removeHostRecord(agentDir, process.pid));

  let stopping = false;
  stopHandler = (reason) => {
    if (stopping) return;
    stopping = true;
    log(`stopping (${reason})`);
    chat.markStopping();
    void (async () => {
      // No new connection, every page closed (stopCloseCode), then the pending confirms refused
      // and the sessions aborted and closed, for SESSION_STOP_MS at most.
      await server
        .close(stopCloseCode(reason))
        .catch((error) => logError("closing the server failed", error));
      await Promise.race([
        chat.shutdown().catch((error) => logError("closing the sessions failed", error)),
        sleep(SESSION_STOP_MS),
      ]);
      if (!audit.record({ op: AUDIT_STOP_OP, reason })) logError("the stop could not be audited");
      for (const step of hooks.onStop ?? []) {
        await Promise.resolve()
          .then(() => step(reason))
          .catch((error) => logError("a stop step failed", error));
      }
      cleanUp();
      process.exit(0);
    })();
  };

  await send({
    kind: "ready",
    pid: process.pid,
    port: server.port,
    buildId: EMBEDDED_BUILD_ID,
    workspaceId: init.workspace.workspaceId,
    agentDir,
  });
  log(`ready: workspace ${init.workspace.workspaceId} on port ${server.port}`);
  sendStatus();
}

/** What the start made. */
interface StartedMember {
  readonly server: WebServer;
  readonly chat: WebChat;
  readonly agentDir: string;
  readonly lock: WorkspaceLock;
  readonly audit: AuditLog;
  readonly config: WebConfig;
}

/** The checks and the start, in the order the process makes them; throws to refuse. */
async function startMember(
  piStudioRoot: string,
  init: InitMessage,
  settings: () => SettingsSnapshot,
  notice: (message: string) => void,
  cleanups: (() => void)[],
  hooks: MemberHooks,
  auditChanged: (state: "ok" | "failing", dir: string, code?: string) => void,
): Promise<StartedMember> {
  if (init.version !== WEB_HOST_IPC_VERSION) {
    throw new MemberStartRefusal(
      `the extension speaks version ${init.version} of the contract, this process ${WEB_HOST_IPC_VERSION}.`,
    );
  }
  checkBuildId(EMBEDDED_BUILD_ID, init.buildId);
  assertPiStudioBuilt(piStudioRoot);

  const folder = init.workspace.folder;
  if (!fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory()) {
    throw new MemberStartRefusal(`the workspace folder is not there: ${folder}`);
  }
  if (workspaceIdOf(folder) !== init.workspace.workspaceId) {
    throw new MemberStartRefusal("the workspace id does not belong to the workspace folder.");
  }
  const workspaceId = init.workspace.workspaceId;
  const agentDir = getAgentDir();
  const agentDirProblem = sharedAgentDirFolderProblem(folder, agentDir);
  if (agentDirProblem) throw new MemberStartRefusal(agentDirProblem);

  const config = new WebConfig({
    packageJsonPath: path.join(piStudioRoot, "package.json"),
    userSettingsPath: undefined,
    cwd: folder,
    fixed: SHARED_HOST_CONFIG,
    ownerSettingsOnly: { workspaceOnly: SHARED_WORKSPACE_ONLY_KEYS },
    settings,
  });

  // The policy's reads (the allowed paths it withholds) go through the platform.
  setUpRuntime();
  const globalStoragePath = path.join(agentDir, "pi-studio-web", "global-storage");
  const platform = createWebPlatform({
    config,
    cwd: folder,
    extensionPath: piStudioRoot,
    globalStoragePath,
  });
  registerPlatform(platform);

  try {
    ensureFrontSecret(agentDir);
  } catch {
    throw new MemberStartRefusal(
      `the front proof file cannot be made in ${webHostFolderOf(agentDir)}.`,
    );
  }

  const reviewProblem = sharedShellReviewProblem(config, "VS Code's user settings");
  if (reviewProblem) throw new MemberStartRefusal(reviewProblem);

  // The audit's directory is read once: a change takes effect at the next start. It is closed to
  // every member path, and may not lie in what a member reads or writes.
  const auditDir = resolveAuditDir(config.get(AUDIT_DIR_SETTING), agentDir, workspaceId);
  if ("error" in auditDir) throw new MemberStartRefusal(auditDir.error);

  let caddyDir: string;
  let policy: SharedHostPolicy;
  try {
    caddyDir = ownerCaddyDir(config, agentDir);
    policy = createSharedHostPolicy(sharedDataRoot(agentDir), {
      ...sharedPolicyOptions(config, agentDir, folder, [...init.vscodeSessionDirs, auditDir.dir]),
      discardSettingsWrites: true,
    });
  } catch (error) {
    throw new MemberStartRefusal(error instanceof Error ? error.message : String(error));
  }
  for (const w of sharedWithheldAllowedPaths(policy)) {
    notice(
      `${w.closedDirectory} is not readable by members although "pi.workspaceSandbox.allowedPaths" lists ${w.allowedPath}.`,
    );
  }

  const caddyNotice = checkCaddyAdmin(caddyDir);
  if (caddyNotice) notice(caddyNotice);

  const origins = checkMemberOrigins(
    config.get(RESTRICTED_ORIGINS_SETTING),
    RESTRICTED_ORIGINS_SETTING,
  );
  const range = parsePortRange(
    config.get(RESTRICTED_PORT_RANGE_SETTING),
    RESTRICTED_PORT_RANGE_SETTING,
  );
  if ("error" in range) throw new MemberStartRefusal(range.error);
  const graceSeconds = config.get(GRACE_SETTING);
  if (typeof graceSeconds !== "number" || !Number.isInteger(graceSeconds) || graceSeconds < 0) {
    throw new MemberStartRefusal(`"${GRACE_SETTING}" must be a whole number of seconds from 0.`);
  }

  const lock = await acquireWorkspaceLock(agentDir, workspaceId);
  cleanups.push(() => lock.release());

  const audit = new AuditLog({
    dir: auditDir.dir,
    workspaceId,
    runId: crypto.randomUUID(),
    stateChanged: (state, code) => auditChanged(state, auditDir.dir, code),
  });
  let last;
  try {
    last = audit.open();
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    throw new MemberStartRefusal(
      `the audit cannot be written in ${auditDir.dir} (${typeof code === "string" ? code : "error"}).`,
    );
  }
  log(`audit: ${auditDir.dir}`);

  for (const check of hooks.checks ?? []) {
    await check.run({ agentDir, workspaceId, folder, config, policy, notice });
  }

  await preloadMemberLlmWiki(piStudioRoot, config.get(LLM_WIKI_ENABLED_SETTING) === true, notice);

  const chat = new WebChat({
    extensionPath: piStudioRoot,
    globalStoragePath,
    graceMs: graceSeconds * 1000,
    config,
    sharedHost: policy,
    browserHost: "restricted",
    adminNotice: notice,
    vscodeHistory: {
      dirs: init.vscodeSessionDirs,
      shared: () => config.get(SHARE_VSCODE_HISTORY_SETTING) === true,
      snapshotsDir: historySnapshotsDirOf(agentDir, workspaceId),
      forkSnapshotsDir: forkSnapshotsDirOf(agentDir, workspaceId),
    },
    ...(hooks.memberEvents ? { memberEvents: hooks.memberEvents } : {}),
    audit,
    agentDir,
  });
  chat.onUndeliveredFault = (sessionId, error) =>
    logError(`undelivered fault (${sessionId})`, error);
  chat.taskflowLog = (level, message) => log(`[taskflow ${level}] ${message}`);
  platform.bindFaces(chat.faces());

  // The start is written before any member can connect. A run that ended without its stop line
  // (the parent ended at once, and this process with it) is written first.
  const unended =
    last.seq > 0 && last.op !== AUDIT_STOP_OP
      ? audit.record({
          op: "host_end_unrecorded",
          detail: { run: last.run ?? null, lastOp: last.op ?? null },
        })
      : true;
  if (!unended || !audit.record({ op: "host_start" })) {
    throw new MemberStartRefusal(`the audit cannot be written in ${auditDir.dir}.`);
  }

  const ports = memberPortOrder(range, init.lastPort);
  let server: WebServer;
  try {
    server = await startWebServer({
      port: ports,
      distDir: path.join(piStudioRoot, "dist"),
      acceptor: {
        attachFace: (channel, tabId, member) => void chat.attachFace(channel, tabId, member),
      },
      layout: "tabs",
      page: MEMBER_PAGE,
      proxyOrigins: () => origins,
      restricted: {
        workspaceId,
        frontSecret: frontSecretReader(agentDir),
        reauthMs: () => reauthMsOf(config.get(REAUTH_SETTING)),
        workspaces: async () => liveHosts(agentDir),
        sessions: () => chat.memberSessionList(),
        download: (member, sessionId, requested) =>
          chat.memberDownload(member, sessionId, requested),
      },
      allowRemoteImages: () =>
        config.getConfiguration("pi").get<boolean>("browserChat.allowRemoteImages") ?? true,
    });
  } catch (error) {
    audit.record({ op: AUDIT_STOP_OP, result: "failed", reason: "no_port" });
    throw new MemberStartRefusal(
      `no port of "${RESTRICTED_PORT_RANGE_SETTING}" (${range.base}-${range.base + range.count - 1}) could be listened on: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { server, chat, agentDir, lock, audit, config };
}
