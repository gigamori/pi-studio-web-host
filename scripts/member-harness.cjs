/**
 * The parent's part and the front's part for a Restricted access process, for tests and checks.
 *
 * The extension (the parent) starts dist/web-host.cjs with `--member --pi-studio-root <dir>` and an
 * IPC channel, sends `init` (pi-studio src/web-host-ipc.ts), and reads `ready`, `notice` and
 * `fatal`. The front (Caddy) adds X-Pi-Front, X-Pi-User and X-Pi-Workspaces, with the Host and
 * Origin of a members' entry. This file plays both, so the smoke and later checks can drive a real
 * process without VS Code or Caddy.
 *
 * As a module:
 *   const h = require("./member-harness.cjs");
 *   const member = h.startMember({ piStudioRoot, env, folder, settings, origin });
 *   const ready = await member.waitFor("ready");
 *   const reply = await h.frontRequest({ port: ready.port, path: "/", agentDir, origin });
 *   await member.stop("off");
 *
 * As a command (a parent that stays until it is stopped or killed; it prints the child's messages
 * as JSON lines, and the child's output with a prefix):
 *   node scripts/member-harness.cjs --workspace <dir> --origin <origin> [--settings <file.json>]
 *       [--exec <node or VSCodium.exe>] [--detached]
 *   The settings file holds `pi.*` user values ({ "pi.x": value }). The agent directory is the
 *   PI_CODING_AGENT_DIR of the environment, which the command requires.
 */
const childProcess = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");

const REPO = path.join(__dirname, "..");
const LAUNCHER = path.join(REPO, "dist", "web-host.cjs");
const IPC_VERSION = 1;

/** pi-studio's build ID (its dist/build-id.json). */
function readBuildId(piStudioRoot) {
  return JSON.parse(fs.readFileSync(path.join(piStudioRoot, "dist", "build-id.json"), "utf8"))
    .buildId;
}

/** pi-studio's workspaceIdOf: sha256 of the real path (lowercased on Windows), 20 hex. */
function workspaceIdOf(folder) {
  const real = fs.realpathSync.native(folder);
  const key = process.platform === "win32" ? real.toLowerCase() : real;
  return crypto.createHash("sha256").update(key).digest("hex").slice(0, 20);
}

/** A settings snapshot from user values (`globalValue`) and workspace values. */
function snapshotOf(user = {}, workspace = {}) {
  const out = {};
  for (const [key, value] of Object.entries(user)) out[key] = { globalValue: value };
  for (const [key, value] of Object.entries(workspace)) {
    out[key] = { ...out[key], workspaceValue: value };
  }
  return out;
}

/** The user values every Restricted access start needs: the entry and the judging model. */
function baseSettings(origin) {
  return {
    "pi.browserAccess.restricted.origins": [origin],
    "pi.workspaceSandbox.shellReviewProvider": "harness-provider",
    "pi.workspaceSandbox.shellReviewModel": "harness-model",
  };
}

/** An init message for `folder`. */
function makeInit({ buildId, folder, name = "", settings = {}, lastPort, vscodeSessionDirs = [] }) {
  return {
    kind: "init",
    version: IPC_VERSION,
    buildId,
    workspace: { folder, workspaceId: workspaceIdOf(folder), name },
    settings,
    ...(lastPort !== undefined ? { lastPort } : {}),
    vscodeSessionDirs,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(read, ms, what) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(50);
  }
}

/**
 * Start a Restricted access process as the extension does, and send `init` unless `init` is false.
 * `init` may be an object (sent as it is) or left out (made from `folder`, `settings`, `origin`).
 */
function startMember(options) {
  const {
    piStudioRoot,
    env,
    folder,
    origin,
    settings,
    name,
    lastPort,
    execPath = process.execPath,
    launcher = LAUNCHER,
    args = ["--member", "--pi-studio-root", piStudioRoot],
    init,
    ipc = true,
    detached = false,
  } = options;
  const child = childProcess.spawn(execPath, [launcher, ...args], {
    cwd: folder ?? REPO,
    env,
    stdio: ipc ? ["ignore", "pipe", "pipe", "ipc"] : ["ignore", "pipe", "pipe"],
    windowsHide: true,
    // On Windows a child that is not detached ends with its parent (libuv's job object); detached
    // shows what the child itself does when its parent goes.
    detached,
  });
  const member = {
    child,
    pid: child.pid,
    stdout: "",
    stderr: "",
    messages: [],
    exit: undefined,
    send(message) {
      child.send(message);
    },
    /** The first message of `kind` (from index `from`), or a fatal, whichever comes first. */
    async waitFor(kind, ms = 120_000, from = 0) {
      const found = await waitUntil(
        () =>
          member.messages.slice(from).find((m) => m.kind === kind || m.kind === "fatal") ??
          (member.exit ? { kind: "exit", ...member.exit } : undefined),
        ms,
        `the member's ${kind}`,
      );
      if (found.kind !== kind) {
        throw new Error(
          `wanted ${kind}, got ${JSON.stringify(found)}; stderr: ${member.stderr.trim().split("\n").slice(-3).join(" | ")}`,
        );
      }
      return found;
    },
    waitExit(ms = 30_000) {
      return waitUntil(() => member.exit, ms, "the member to end");
    },
    /** Send stop and wait for the end; kill it when it does not end in `ms`. */
    async stop(reason = "off", ms = 30_000) {
      if (member.exit) return member.exit;
      try {
        child.send({ kind: "stop", reason });
      } catch {
        // the channel is gone; the member stops on that
      }
      try {
        return await member.waitExit(ms);
      } catch {
        child.kill();
        return member.waitExit(10_000).catch(() => undefined);
      }
    },
  };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (text) => (member.stdout += text));
  child.stderr.on("data", (text) => (member.stderr += text));
  child.on("message", (message) => member.messages.push(message));
  child.once("exit", (code, signal) => (member.exit = { code, signal }));
  child.once("error", (error) => (member.exit = { code: null, signal: String(error) }));
  if (ipc && init !== false) {
    const message =
      init ??
      makeInit({
        buildId: readBuildId(piStudioRoot),
        folder,
        name,
        lastPort,
        settings: settings ?? snapshotOf(baseSettings(origin)),
      });
    child.send(message);
  }
  return member;
}

/** The front proof the process reads (`<agentDir>/web-host/front-secret`). */
function frontSecretOf(agentDir) {
  return fs.readFileSync(path.join(agentDir, "web-host", "front-secret"), "utf8");
}

/**
 * The headers the front adds. Pass `secret: null` (or `user`/`workspaces: null`) to leave one out.
 */
function frontHeaders({ agentDir, origin, secret, user = "member@example.com", workspaces = "*" }) {
  const headers = { host: new URL(origin).host };
  const proof = secret === undefined ? frontSecretOf(agentDir) : secret;
  if (proof !== null) headers["x-pi-front"] = proof;
  if (user !== null) headers["x-pi-user"] = user;
  if (workspaces !== null) headers["x-pi-workspaces"] = workspaces;
  return headers;
}

/** A GET to the process, as through the front (or with `direct: true`, with no front at all). */
function frontRequest({ port, path: pathname, direct = false, timeoutMs = 30_000, ...front }) {
  const headers = direct ? {} : frontHeaders(front);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: pathname, method: "GET", headers, agent: false },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      },
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error("the request timed out")));
    req.on("error", reject);
    req.end();
  });
}

/**
 * A page's WebSocket through the front: `<base>/ws?tab=<tab>`. Resolves with the socket and what
 * it gets ({ ws, messages, closed, refused }).
 */
function frontWebSocket({ WebSocket, port, workspaceId, tab = "tab-1", ...front }) {
  const page = { messages: [], closed: undefined, refused: undefined, failure: undefined };
  const ws = new WebSocket(`ws://127.0.0.1:${port}/p/${port}/w/${workspaceId}/ws?tab=${tab}`, [], {
    headers: frontHeaders(front),
    origin: front.origin,
  });
  page.ws = ws;
  ws.on("message", (data) => {
    try {
      page.messages.push(JSON.parse(data.toString("utf8")));
    } catch {
      // not a message of the chat
    }
  });
  ws.on("close", (code, reason) => (page.closed = { code, reason: reason.toString() }));
  ws.on("error", (error) => (page.failure = error));
  ws.on("unexpected-response", (_req, res) => {
    page.refused = res.statusCode;
    res.resume();
    ws.terminate();
  });
  page.opened = () =>
    waitUntil(
      () => ws.readyState === 1 || page.refused !== undefined || page.closed || page.failure,
      30_000,
      "the upgrade to end",
    ).then(() => (ws.readyState === 1 ? 101 : page.refused));
  return page;
}

module.exports = {
  LAUNCHER,
  baseSettings,
  frontHeaders,
  frontRequest,
  frontSecretOf,
  frontWebSocket,
  makeInit,
  readBuildId,
  snapshotOf,
  startMember,
  waitUntil,
  workspaceIdOf,
};

async function cli(argv) {
  const value = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const folder = value("--workspace");
  const origin = value("--origin");
  if (!folder || !origin || !process.env.PI_CODING_AGENT_DIR) {
    console.error(
      "usage: PI_CODING_AGENT_DIR=<dir> node scripts/member-harness.cjs --workspace <dir> --origin <origin> [--settings <file.json>] [--exec <path>]",
    );
    process.exit(2);
  }
  const piStudioRoot = fs.realpathSync(path.join(REPO, "node_modules", "pi-studio"));
  const file = value("--settings");
  const user = {
    ...baseSettings(origin),
    ...(file ? JSON.parse(fs.readFileSync(file, "utf8")) : {}),
  };
  const execPath = value("--exec") ?? process.execPath;
  const env = {
    ...process.env,
    ...(execPath !== process.execPath ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
  };
  const member = startMember({
    piStudioRoot,
    env,
    folder: path.resolve(folder),
    origin,
    execPath,
    settings: snapshotOf(user),
    detached: argv.includes("--detached"),
  });
  member.child.stdout.on("data", (text) => process.stdout.write(`[member out] ${text}`));
  member.child.stderr.on("data", (text) => process.stdout.write(`[member err] ${text}`));
  member.child.on("message", (message) => console.log(JSON.stringify(message)));
  member.child.once("exit", (code, signal) => {
    console.log(JSON.stringify({ kind: "exit", code, signal }));
    process.exit(0);
  });
  const stop = () => void member.stop("off");
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

if (require.main === module) {
  cli(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exit(1);
  });
}
