/**
 * Headless smoke of the web host: starts dist/web-host.cjs on a temporary workspace and checks,
 * over the command line, HTTP and WebSocket, what a page can and cannot do. Run it after
 * `npm run build` (npm run smoke); it builds nothing.
 *
 * It needs no model and starts no model turn: the page it plays sends init, a few forged
 * messages the host must refuse, and nothing that submits a prompt.
 *
 * Everything it writes is under one directory it creates in the OS temp directory and removes at
 * the end, also after a failure. Every process it starts has PI_CODING_AGENT_DIR,
 * PI_CODING_AGENT_SESSION_DIR, CLAUDE_CONFIG_DIR, HOME and USERPROFILE pointing into that
 * directory, and the host is given its settings file explicitly, so neither ~/.pi nor VS Code's
 * settings are read or written (check x3 shows the host used the directory).
 *
 * The page's client is the `ws` that pi-studio brings, found through the link to pi-studio.
 *
 * One line per check, PASS or FAIL. The exit code is 0 only when every planned check ran and
 * passed. Checks 1 to 31 are the headless smoke of the move to this repository; the checks
 * named x are extras: two more argument errors, the isolation above, and --shared as an unknown argument.
 * The checks named m start Restricted access processes (--member) as the extension does, through
 * scripts/member-harness.cjs, which also plays the front.
 *
 * The checks named f pass files through a Restricted access process: uploads, the record of the
 * files a run made and its downloads. They are the only ones that start model turns: a provider
 * of models.json points at an HTTP server in this process, which plays the chat model (a scripted
 * reply per message) and the shell review's judge. Nothing goes to the network. One of them has
 * the agent run `uv run --no-project` on a Python script in its scratch directory, so `uv` and a
 * Python it finds without a download must be on PATH.
 */
const childProcess = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const { createRequire } = require("node:module");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const harness = require("./member-harness.cjs");
const { REQUIRED_FILES, missingFiles } = require("./runtime-files.cjs");

const REPO = path.join(__dirname, "..");
const BUNDLE = path.join(REPO, "dist", "web-host.cjs");
const TEMP_PREFIX = "pi-web-host-smoke-";

/** policy.ts browserRefusalText: what a page is told when it asks for something it may not do. */
const REFUSAL_PREFIX = "Browser Access では未対応: ";
/** What a page's init is answered with (the messages the page needs to draw the chat). */
const INIT_KINDS = [
  "snapshot",
  "project_list",
  "session_up",
  "tool_checkpoint_map",
  "history",
  "tabs",
  "cmd_catalog",
  "ui_config",
  "system_prompt",
];
/** The page's own files the server serves under /static/ (check 13 to 16 take one each). */
const STATIC_SLOTS = 4;
/** close-codes.ts: a newer page replaced this one; the host stopped. */
const CLOSE_REPLACED = 4001;
const CLOSE_SHUTDOWN = 4002;
/** The members' entry origin the smoke's front uses. */
const MEMBER_ORIGIN = "https://members.smoke.example:8444";
/** member.ts INIT_TIMEOUT_MS. */
const INIT_TIMEOUT_MS = 10_000;
const STEP_TIMEOUT_MS = 30_000;
const START_TIMEOUT_MS = 120_000;
const STOP_TIMEOUT_MS = 30_000;
/** How long one model turn of the f checks may take, a Bash call of the agent included. */
const RUN_TIMEOUT_MS = 120_000;
/** How long the host keeps its sessions after the last page; check 28 reconnects within it. */
const GRACE_SECONDS = "3";

/** [id, name] of every check, in the order they run. */
const PLAN = [
  ["1", "runtime files: all required files are beside the bundle"],
  ["2", "cli: no arguments exits 2 with the usage"],
  ["3", "cli: --cwd alone exits 2 with the usage"],
  ["4", "cli: --vscode-settings alone exits 2 with the usage"],
  ["x1", "cli: a --cwd that is not a directory exits 2 with the usage"],
  ["x2", "cli: a --vscode-settings that is not a file exits 2 with the usage"],
  ["6", "start: prints the pi-studio root the dependency points to"],
  ["7", "start: prints the settings file it follows (an empty one: no switch is needed)"],
  ["8", "http: /ping without the connection key is 403"],
  ["9", "http: a foreign Host header is 421"],
  [
    "10",
    "http: the one-time URL is swapped for the connection key in the fragment, no cookie (302 to /#c=)",
  ],
  ["11", "http: the same URL a second time is 403"],
  ["12", "http: GET / is 200 without the key (the page holds no secret) and names /ws"],
  ...Array.from({ length: STATIC_SLOTS }, (_, i) => [
    String(13 + i),
    `http: static file ${i + 1} of ${STATIC_SLOTS} is 200 and equals pi-studio's dist/ copy`,
  ]),
  ["17", "http: /ping with the connection key is 204"],
  ["18", "http: /s/<tab> is 404 (this host serves one chat page)"],
  ["19", "ws: an upgrade without the connection key is refused (403)"],
  ["20", "ws: an upgrade with a foreign Origin is refused (403)"],
  ["21", `ws: init is answered with the ${INIT_KINDS.length} start-up kinds`],
  ["22", "ws: no refusal notice while the page loads"],
  ["23", "ws: the snapshot's cwd is --cwd"],
  ["x3", "isolation: the host kept its state under the temporary agent directory"],
  ["24", "ws: tab_close from a forged origin is refused"],
  ["25", "ws: settings_open from a forged origin is refused"],
  ["26", "ws: fork from a forged origin is refused"],
  ["27", "ws: surface_focus is not refused"],
  ["28", "ws: reconnecting after a close keeps the session id"],
  ["29", "ws: a second connection closes the first with 4001"],
  ["30", "stop: an IPC stop closes the open page with 4002"],
  ["31", "stop: an IPC stop ends the process with exit code 0"],
  ["x4", "cli: --shared is an unknown argument and exits 2 with the usage"],
  ["m1", "member: without an IPC channel it exits 1 and says the extension starts it"],
  ["m2", "member: ready names its pid, port, build ID, workspace id and agent directory"],
  ["m3", "member: its record is written while it runs"],
  ["m4", "member: the direct route answers the health check and nothing else"],
  ["m5", "member: through the front, / lists the workspace and /?w=<id> sends on to its port"],
  ["m6", "member: without the front proof the front's route is 403"],
  ["m7", "member: a page through the front gets init, and shared-mode commands are refused"],
  ["m8", "member: a second process for the same workspace ends in fatal"],
  ["m9", "member: stop closes the page with 4002 and ends with exit code 0"],
  ["m10", "member: the stop removes its record and the workspace lock"],
  ["m11", "member: its output holds neither the front proof nor a URL"],
  ["m12", "member: a parent of another build ends in fatal and exit code 1"],
  ["m13", "member: no init within 10 seconds ends it with fatal"],
  ["m14", "member: the end of the IPC channel stops it"],
  ["m15", "member: a folder that is the agent directory or lies inside it ends in fatal"],
  [
    "m16",
    "member: (control) with no place named for the Claude Agent SDK, the resolve hook reports the SDK resolved outside the scratch place",
  ],
  [
    "m17",
    "member: with the SDK's place in init, the SDK is resolved inside that place only and is loaded from it",
  ],
  [
    "m18",
    "member: a place named after init (and a relative one dropped) is the only place the SDK is resolved in; before it none is",
  ],
  ["f1", "files: an upload is saved in the session's scratch uploads/ with the bytes sent"],
  ["f2", "files: the provider gets the uploads paragraph after the message's text"],
  [
    "f3",
    "files: what Python wrote by absolute path in the scratch and by relative path in the workspace is recorded after the run and shown as a card; the reply names no path",
  ],
  ["f4", "files: the files route gives those files' bytes with the download headers"],
  ["f5", "files: /skill: with an image runs the skill, the uploads paragraph after its arguments"],
  ["f6", "files: pj: before the text stays first with several files attached"],
  ["f7", "files: (control) a paragraph before /skill: would stop the skill, and f5 would see it"],
  [
    "f8",
    "files: a send during the scan after a run starts after it, and the record comes before its message",
  ],
  [
    "f9",
    "files: the files route refuses a closed place, another session's scratch, a session the member does not show, and a request without the front proof",
  ],
  [
    "f10",
    "files: a send whose file cannot be saved is refused, leaves none of its files, and its failed upload follows its send in the audit",
  ],
  ["f11", "files: the audit has the upload, download and record lines"],
];
const NAMES = new Map(PLAN);
const results = new Map();

function label(id) {
  if (id.startsWith("x")) return `extra ${id}`;
  if (id.startsWith("f")) return `files ${id}`;
  return id.startsWith("m") ? `member ${id}` : `${id.padStart(2)}/31`;
}

function record(id, ok, detail) {
  if (results.has(id)) return;
  results.set(id, ok);
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${label(id)}  ${NAMES.get(id)}${detail ? `  [${detail}]` : ""}`,
  );
}

/** Runs one check; `fn` returns a detail to print, or throws. */
async function check(id, fn) {
  try {
    record(id, true, await fn());
  } catch (error) {
    record(id, false, error instanceof Error ? error.message : String(error));
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Polls `read` until it returns something truthy, and returns that. */
async function waitFor(read, ms, what) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(20);
  }
}

/** A path as comparable text: resolved, real where it exists, one slash, case folded on Windows. */
function comparable(p) {
  let resolved = path.resolve(p);
  try {
    resolved = fs.realpathSync(resolved);
  } catch {
    // a path that does not exist is compared as given
  }
  resolved = resolved.replace(/\\/g, "/");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

// ---- the temporary tree and the environment -------------------------------------------------

/** Removes the directory this run created; refuses any other path. */
function removeTempRoot(root) {
  const resolved = path.resolve(root);
  if (
    path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
    !path.basename(resolved).startsWith(TEMP_PREFIX)
  ) {
    throw new Error(`refusing to remove ${resolved}: not a directory this smoke created`);
  }
  fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  assert(!fs.existsSync(resolved), `${resolved} is still there after the removal`);
}

/** The environment of every process the smoke starts: ours, with the config trees moved. */
function isolatedEnv(dirs) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(PI_|CLAUDE_CONFIG_DIR$)/i.test(key)) delete env[key];
  }
  return {
    ...env,
    PI_CODING_AGENT_DIR: dirs.agent,
    PI_CODING_AGENT_SESSION_DIR: dirs.sessions,
    CLAUDE_CONFIG_DIR: dirs.claude,
    HOME: dirs.home,
    USERPROFILE: dirs.home,
  };
}

// ---- processes --------------------------------------------------------------------------------

/** Runs the bundle with `args` to its end (the command-line checks). */
function runHost(args, env) {
  const run = childProcess.spawnSync(process.execPath, [BUNDLE, ...args], {
    cwd: REPO,
    env,
    encoding: "utf8",
    timeout: START_TIMEOUT_MS,
    windowsHide: true,
  });
  assert(!run.error, `could not run the bundle: ${run.error?.message}`);
  return { status: run.status, stdout: run.stdout ?? "", stderr: run.stderr ?? "" };
}

/** Starts the bundle and waits for the one-time URL it prints. */
async function startHost(args, env) {
  const child = childProcess.spawn(process.execPath, [BUNDLE, ...args], {
    cwd: REPO,
    env,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  const host = { child, stdout: "", stderr: "", exit: undefined };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (text) => (host.stdout += text));
  child.stderr.on("data", (text) => (host.stderr += text));
  child.once("exit", (code, signal) => (host.exit = { code, signal }));
  child.once("error", (error) => (host.exit = { code: null, signal: String(error) }));
  try {
    const found = await waitFor(
      () => /^(http:\/\/127\.0\.0\.1:\d+\/\?t=\S+)$/m.exec(host.stdout) || host.exit,
      START_TIMEOUT_MS,
      "the host to print its URL",
    );
    if (!Array.isArray(found)) {
      throw new Error(
        `the host ended before it printed a URL (exit ${found.code ?? found.signal}): ${host.stderr.trim().split("\n").slice(-3).join(" | ")}`,
      );
    }
    host.url = new URL(found[1]);
  } catch (error) {
    child.kill();
    throw error;
  }
  return host;
}

/** Asks the host to stop over IPC, and kills it if it has not ended in time. */
async function stopHost(host) {
  if (host.exit) return;
  try {
    host.child.send({ kind: "stop" });
  } catch {
    // the channel is gone; the host stops on that by itself
  }
  try {
    await waitFor(() => host.exit, STOP_TIMEOUT_MS, "the host to stop");
  } catch {
    host.child.kill();
    await waitFor(() => host.exit, STEP_TIMEOUT_MS, "the host to be killed").catch(() => {});
  }
}

// ---- HTTP -------------------------------------------------------------------------------------

function request(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: pathname, method: "GET", headers, agent: false },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
        );
      },
    );
    req.setTimeout(STEP_TIMEOUT_MS, () => req.destroy(new Error("the request timed out")));
    req.on("error", reject);
    req.end();
  });
}

// ---- WebSocket --------------------------------------------------------------------------------

/** A page: a WebSocket to the host, with what it received and how it ended. */
class Page {
  constructor(WebSocket, port, { key, origin }) {
    this.messages = [];
    this.closed = undefined;
    this.refused = undefined;
    this.failure = undefined;
    this.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, key ? [`pi.${key}`] : [], { origin });
    this.ws.on("message", (data) => {
      try {
        this.messages.push(JSON.parse(data.toString("utf8")));
      } catch {
        // not a message of the chat
      }
    });
    this.ws.on("close", (code, reason) => (this.closed = { code, reason: reason.toString() }));
    this.ws.on("error", (error) => (this.failure = error));
    this.ws.on("unexpected-response", (_req, res) => {
      this.refused = res.statusCode;
      res.resume();
      this.ws.terminate();
    });
  }

  /** Resolves when the upgrade ended, with 101 when the host accepted the page. */
  async upgrade() {
    await waitFor(
      () => this.ws.readyState === 1 || this.refused !== undefined || this.closed || this.failure,
      STEP_TIMEOUT_MS,
      "the upgrade to end",
    );
    return this.ws.readyState === 1 ? 101 : this.refused;
  }

  send(message) {
    this.ws.send(JSON.stringify(message));
  }

  /** The messages of `kind` received from index `from` on. */
  ofKind(kind, from = 0) {
    return this.messages.slice(from).filter((m) => m.kind === kind);
  }

  /** The refusals received from index `from` on, as the texts after the prefix. */
  refusals(from = 0) {
    return this.ofKind("notice", from)
      .map((m) => m.text)
      .filter((text) => typeof text === "string" && text.startsWith(REFUSAL_PREFIX))
      .map((text) => text.slice(REFUSAL_PREFIX.length));
  }

  /** Sends init and waits for all the start-up kinds. */
  async init() {
    this.send({ kind: "init" });
    await waitFor(
      () => INIT_KINDS.every((kind) => this.ofKind(kind).length > 0),
      STEP_TIMEOUT_MS,
      `init's answers (${INIT_KINDS.filter((kind) => this.ofKind(kind).length === 0).join(", ")} missing)`,
    );
  }

  /**
   * file_query is answered with file_results on the same path as every other command, one after
   * the other: once its answer is here, everything sent before it has been handled.
   */
  async settle() {
    const from = this.messages.length;
    this.send({ kind: "file_query", query: "" });
    await waitFor(
      () => this.ofKind("file_results", from).length > 0,
      STEP_TIMEOUT_MS,
      "file_results",
    );
  }

  async close() {
    this.ws.close();
    return waitFor(() => this.closed, STEP_TIMEOUT_MS, "the page to close");
  }
}

// ---- the run ---------------------------------------------------------------------------------

/** What the checks need that is found once. Throws when the smoke cannot start at all. */
function prerequisites() {
  assert(
    fs.existsSync(BUNDLE),
    "dist/web-host.cjs is not there: run `npm run build` before `npm run smoke`",
  );
  const link = path.join(REPO, "node_modules", "pi-studio");
  assert(fs.existsSync(path.join(link, "package.json")), "node_modules/pi-studio is not linked");
  const piStudioRoot = fs.realpathSync(link);
  const spec = JSON.parse(fs.readFileSync(path.join(REPO, "package.json"), "utf8")).dependencies?.[
    "pi-studio"
  ];
  // Where package.json says pi-studio is, so a link left over from another spec is a failure.
  const specRoot =
    typeof spec === "string" && spec.startsWith("file:")
      ? fs.realpathSync(path.resolve(REPO, spec.slice("file:".length)))
      : piStudioRoot;
  const WebSocket = createRequire(path.join(piStudioRoot, "package.json"))("ws");
  return { piStudioRoot, specRoot, WebSocket };
}

function makeTree() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), TEMP_PREFIX));
  const dirs = {
    root,
    workspace: path.join(root, "workspace"),
    agent: path.join(root, "agent"),
    sessions: path.join(root, "sessions"),
    claude: path.join(root, "claude"),
    home: path.join(root, "home"),
  };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });
  dirs.settings = path.join(root, "settings.json");
  fs.writeFileSync(dirs.settings, "{}");
  return dirs;
}

/** `state.host` is set as soon as the host runs, so main can stop it if a check throws. */
async function runChecks(dirs, env, need, state) {
  const { piStudioRoot, specRoot, WebSocket } = need;

  await check("1", () => {
    const missing = missingFiles(path.join(REPO, "dist"));
    assert(missing.length === 0, `missing: ${missing.join(", ")}`);
    return `${REQUIRED_FILES.length} of ${REQUIRED_FILES.length}`;
  });

  // ---- the command line
  const usageCheck = (id, args, mentions) =>
    check(id, () => {
      const run = runHost([...args, "--offline"], env);
      assert(run.status === 2, `exit ${run.status}, wanted 2`);
      assert(run.stderr.includes("Usage:"), "no usage on stderr");
      assert(run.stderr.includes(mentions), `stderr does not say "${mentions}"`);
      return "exit 2";
    });
  await usageCheck("2", [], "--cwd and --vscode-settings are required");
  await usageCheck("3", ["--cwd", dirs.workspace], "--vscode-settings is required");
  await usageCheck("4", ["--vscode-settings", dirs.settings], "--cwd is required");
  await usageCheck(
    "x1",
    ["--cwd", path.join(dirs.root, "no-such-dir"), "--vscode-settings", dirs.settings],
    "Not a directory",
  );
  await usageCheck(
    "x2",
    ["--cwd", dirs.workspace, "--vscode-settings", path.join(dirs.root, "no-such.json")],
    "Not a file",
  );

  // ---- start
  let host;
  try {
    host = state.host = await startHost(
      [
        "--cwd",
        dirs.workspace,
        "--vscode-settings",
        dirs.settings,
        "--offline",
        "--grace-seconds",
        GRACE_SECONDS,
      ],
      env,
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    record("6", false, reason);
    record("7", false, reason);
    return;
  }
  await check("6", () => {
    const printed = /^pi-studio web host: pi-studio from (.+)$/m.exec(host.stdout)?.[1]?.trim();
    assert(printed, "no `pi-studio from` line");
    assert(
      comparable(printed) === comparable(specRoot),
      "the root it prints is not where package.json points",
    );
    assert(
      comparable(printed) === comparable(piStudioRoot),
      "the root it prints is not where node_modules/pi-studio points",
    );
    return "the dependency's root";
  });
  await check("7", () => {
    const printed = /^pi-studio web host: settings from (.+)$/m.exec(host.stdout)?.[1]?.trim();
    assert(printed, "no `settings from` line");
    assert(comparable(printed) === comparable(dirs.settings), "not the settings file it was given");
    return "the temporary settings file";
  });

  // ---- HTTP
  const port = Number(host.url.port);
  const entry = host.url.pathname + host.url.search;
  let key;
  let staticFiles = [];
  await check("8", async () => {
    const res = await request(port, "/ping");
    assert(res.status === 403, `status ${res.status}, wanted 403`);
    return "403";
  });
  await check("9", async () => {
    const res = await request(port, "/", { Host: `example.invalid:${port}` });
    assert(res.status === 421, `status ${res.status}, wanted 421`);
    return "421";
  });
  await check("10", async () => {
    const res = await request(port, entry);
    assert(res.status === 302, `status ${res.status}, wanted 302`);
    const m = /^\/#c=([A-Za-z0-9_-]+)$/.exec(res.headers.location ?? "");
    assert(m, `Location is ${res.headers.location}, wanted /#c=<key>`);
    assert(res.headers["set-cookie"] === undefined, "the exchange set a cookie");
    key = m[1];
    return "302 to /#c=<key>, no cookie";
  });
  await check("11", async () => {
    const res = await request(port, entry);
    assert(res.status === 403, `status ${res.status}, wanted 403`);
    return "403";
  });
  await check("12", async () => {
    const res = await request(port, "/");
    assert(res.status === 200, `status ${res.status}, wanted 200`);
    const html = res.body.toString("utf8");
    assert(html.includes('"wsPath":"/ws"'), 'the page does not carry "wsPath":"/ws"');
    staticFiles = [...new Set([...html.matchAll(/\/static\/([A-Za-z0-9._-]+)/g)].map((m) => m[1]))];
    return `${staticFiles.length} static files referenced`;
  });
  for (let i = 0; i < STATIC_SLOTS; i++) {
    await check(String(13 + i), async () => {
      assert(
        staticFiles.length === STATIC_SLOTS,
        `the page references ${staticFiles.length} static files, this smoke checks ${STATIC_SLOTS}`,
      );
      const name = staticFiles[i];
      const res = await request(port, `/static/${name}`);
      assert(res.status === 200, `${name}: status ${res.status}, wanted 200`);
      const source = fs.readFileSync(path.join(piStudioRoot, "dist", name));
      assert(res.body.equals(source), `${name}: not the bytes of pi-studio's dist/ copy`);
      return `${name}, ${source.length} bytes`;
    });
  }
  await check("17", async () => {
    assert(key, "no key (check 10 failed)");
    const res = await request(port, "/ping", { "X-Pi-Key": key });
    assert(res.status === 204, `status ${res.status}, wanted 204`);
    return "204";
  });
  await check("18", async () => {
    const res = await request(port, "/s/smoke-tab");
    assert(res.status === 404, `status ${res.status}, wanted 404`);
    return "404";
  });

  // ---- WebSocket
  const origin = `http://127.0.0.1:${port}`;
  const open = async () => {
    const page = new Page(WebSocket, port, { key, origin });
    const status = await page.upgrade();
    assert(status === 101, `the upgrade ended with ${status}`);
    return page;
  };
  const refusedUpgrade = async (options) => {
    const page = new Page(WebSocket, port, options);
    const status = await page.upgrade();
    if (status === 101) await page.close();
    assert(status === 403, `status ${status}, wanted 403`);
    return "403";
  };
  await check("19", () => refusedUpgrade({ origin }));
  await check("20", () => {
    assert(key, "no key (check 10 failed)");
    return refusedUpgrade({ key, origin: "http://example.invalid" });
  });

  let first;
  let sessionId;
  await check("21", async () => {
    first = await open();
    await first.init();
    const snapshot = first.ofKind("snapshot")[0];
    sessionId = snapshot.data?.sessionId;
    return INIT_KINDS.join(", ");
  });
  await check("22", async () => {
    assert(first, "no page (check 21 failed)");
    await first.settle();
    const refused = first.refusals();
    assert(refused.length === 0, `refused while loading: ${refused.join(", ")}`);
    return "0 refusals";
  });
  await check("23", () => {
    assert(first, "no page (check 21 failed)");
    const cwd = first.ofKind("snapshot")[0].data?.cwd;
    assert(cwd, "the snapshot has no cwd");
    assert(comparable(cwd) === comparable(dirs.workspace), "the snapshot's cwd is not --cwd");
    return "--cwd";
  });
  // Proof that the environment was honored: a host that ignored PI_CODING_AGENT_DIR would have
  // written to the real ~/.pi, and this run would have touched it.
  await check("x3", async () => {
    const entries = await waitFor(
      () => fs.readdirSync(dirs.agent).length,
      STEP_TIMEOUT_MS,
      "the host to write under PI_CODING_AGENT_DIR (it may be using another directory)",
    );
    return `${entries} entries`;
  });
  const forged = (id, message) =>
    check(id, async () => {
      assert(first, "no page (check 21 failed)");
      const from = first.messages.length;
      first.send({ ...message, origin: "forged-by-the-page" });
      await waitFor(
        () => first.refusals(from).includes(message.kind),
        STEP_TIMEOUT_MS,
        `the refusal of ${message.kind}`,
      );
      return `${REFUSAL_PREFIX}${message.kind}`;
    });
  await forged("24", { kind: "tab_close", sessionId: "forged-session" });
  await forged("25", { kind: "settings_open" });
  await forged("26", { kind: "fork" });
  await check("27", async () => {
    assert(first, "no page (check 21 failed)");
    const from = first.messages.length;
    first.send({ kind: "surface_focus", origin: "forged-by-the-page" });
    await first.settle();
    const refused = first.refusals(from);
    assert(refused.length === 0, `refused: ${refused.join(", ")}`);
    return "answered, not refused";
  });
  await check("28", async () => {
    assert(first && sessionId, "no page or session (check 21 failed)");
    await first.close();
    // Within the grace period: the sessions outlive the last page for GRACE_SECONDS.
    const again = await open();
    await again.init();
    const id = again.ofKind("snapshot")[0].data?.sessionId;
    assert(id === sessionId, `session ${id}, wanted ${sessionId}`);
    first = again;
    return "same session id";
  });
  let second;
  await check("29", async () => {
    assert(first, "no page (check 28 failed)");
    second = await open();
    const closed = await waitFor(
      () => first.closed,
      STEP_TIMEOUT_MS,
      "the first page to be closed",
    );
    assert(closed.code === CLOSE_REPLACED, `code ${closed.code}, wanted ${CLOSE_REPLACED}`);
    return String(closed.code);
  });

  // ---- stop
  try {
    host.child.send({ kind: "stop" });
  } catch {
    // reported by the two checks below
  }
  await check("30", async () => {
    assert(second, "no open page (check 29 failed)");
    const closed = await waitFor(() => second.closed, STOP_TIMEOUT_MS, "the page to be closed");
    assert(closed.code === CLOSE_SHUTDOWN, `code ${closed.code}, wanted ${CLOSE_SHUTDOWN}`);
    return String(closed.code);
  });
  await check("31", async () => {
    const exit = await waitFor(() => host.exit, STOP_TIMEOUT_MS, "the host to end");
    assert(exit.code === 0, `exit ${exit.code ?? exit.signal}, wanted 0`);
    return "exit 0";
  });

  await check("x4", () => {
    const run = runHost(
      ["--cwd", dirs.workspace, "--vscode-settings", dirs.settings, "--shared"],
      env,
    );
    assert(run.status === 2, `exit ${run.status}, wanted 2`);
    assert(run.stderr.includes("Unknown argument: --shared"), "the unknown argument is not named");
    assert(run.stderr.includes("Usage:"), "no usage on stderr");
    return "exit 2";
  });

  await runMemberChecks(dirs, env, need, state);
  await runFileChecks(dirs, env, need, state);
}

/** The checks of Restricted access processes (m1 to m15). */
async function runMemberChecks(dirs, env, need, state) {
  const { piStudioRoot, WebSocket } = need;
  const memberEnv = { ...env, PI_SHARED_FIXTURE_SENTINEL: "non-secret test value" };
  const start = (options = {}) => {
    const member = harness.startMember({
      piStudioRoot,
      env: memberEnv,
      folder: dirs.workspace,
      origin: MEMBER_ORIGIN,
      name: "smoke-workspace",
      ...options,
    });
    state.members.push(member);
    return member;
  };
  const front = { agentDir: dirs.agent, origin: MEMBER_ORIGIN };

  await check("m1", () => {
    const run = runHost(["--member", "--pi-studio-root", piStudioRoot], env);
    assert(run.status === 1, `exit ${run.status}, wanted 1`);
    assert(run.stderr.includes("does not run on its own"), "the reason is missing");
    return "exit 1";
  });

  const member = start();
  let ready;
  await check("m2", async () => {
    ready = await member.waitFor("ready", START_TIMEOUT_MS);
    assert(ready.pid === member.pid, `pid ${ready.pid}, wanted ${member.pid}`);
    assert(ready.buildId === harness.readBuildId(piStudioRoot), "another build ID");
    assert(ready.workspaceId === harness.workspaceIdOf(dirs.workspace), "another workspace id");
    assert(comparable(ready.agentDir) === comparable(dirs.agent), "another agent directory");
    assert(Number.isInteger(ready.port) && ready.port >= 8201 && ready.port <= 8220, "port");
    return `port ${ready.port}`;
  });
  if (!ready) return;
  const record = path.join(dirs.agent, "web-host", "hosts", `${ready.pid}.json`);
  const lock = path.join(dirs.agent, "web-host", "locks", `${ready.workspaceId}.lock`);
  await check("m3", () => {
    const written = JSON.parse(fs.readFileSync(record, "utf8"));
    assert(written.port === ready.port && written.workspaceId === ready.workspaceId, "record");
    assert(written.workspace === "smoke-workspace", "the record has no name");
    assert(fs.readFileSync(lock, "utf8") === String(ready.pid), "the lock names another pid");
    return "record and lock";
  });
  await check("m4", async () => {
    const health = await harness.frontRequest({
      port: ready.port,
      path: "/.pi-studio",
      direct: true,
    });
    assert(health.status === 200 && health.body === "pi-studio-restricted-access", "health");
    for (const p of ["/", `/p/${ready.port}/w/${ready.workspaceId}/ping`]) {
      const reply = await harness.frontRequest({ port: ready.port, path: p, direct: true });
      assert(reply.status === 403, `direct ${p}: ${reply.status}`);
    }
    return "health only";
  });
  await check("m5", async () => {
    const list = await harness.frontRequest({ port: ready.port, path: "/", ...front });
    assert(list.status === 200 && list.body.includes("smoke-workspace"), "list");
    const sent = await harness.frontRequest({
      port: ready.port,
      path: `/?w=${ready.workspaceId}`,
      ...front,
    });
    const target = `/p/${ready.port}/w/${ready.workspaceId}/`;
    assert(sent.status === 302 && sent.headers.location === target, `/?w=: ${sent.status}`);
    return target;
  });
  await check("m6", async () => {
    const reply = await harness.frontRequest({
      port: ready.port,
      path: "/",
      ...front,
      secret: null,
    });
    assert(reply.status === 403, `${reply.status}`);
    const wrong = await harness.frontRequest({
      port: ready.port,
      path: "/",
      ...front,
      secret: "x",
    });
    assert(wrong.status === 403, `${wrong.status}`);
    return "403";
  });
  const page = harness.frontWebSocket({
    WebSocket,
    port: ready.port,
    workspaceId: ready.workspaceId,
    ...front,
  });
  await check("m7", async () => {
    assert((await page.opened()) === 101, "the page's WebSocket did not open");
    page.ws.send(JSON.stringify({ kind: "init" }));
    await waitFor(
      () => INIT_KINDS.every((kind) => page.messages.some((m) => m.kind === kind)),
      STEP_TIMEOUT_MS,
      "init's answers",
    );
    const from = page.messages.length;
    const labels = ["/share", "/progress", "/skill:pj-rules", "/reload"];
    for (const label of labels) page.ws.send(JSON.stringify({ kind: "exec_command", label }));
    page.ws.send(JSON.stringify({ kind: "file_query", query: "" }));
    await waitFor(
      () => page.messages.slice(from).some((m) => m.kind === "file_results"),
      STEP_TIMEOUT_MS,
      "file_results",
    );
    const refused = page.messages
      .slice(from)
      .filter((m) => m.kind === "notice" && typeof m.text === "string")
      .map((m) => m.text)
      .filter((text) => text.startsWith(REFUSAL_PREFIX))
      .map((text) => text.slice(REFUSAL_PREFIX.length));
    for (const label of labels) assert(refused.includes(label), `${label} was not refused`);
    return `${refused.length} refused`;
  });
  await check("m8", async () => {
    const second = start();
    const fatal = await second.waitFor("fatal", START_TIMEOUT_MS);
    assert(/already runs/.test(fatal.message), fatal.message);
    const exit = await second.waitExit(STOP_TIMEOUT_MS);
    assert(exit.code === 1, `exit ${exit.code}`);
    return "refused";
  });
  await check("m9", async () => {
    const exit = await member.stop("off", STOP_TIMEOUT_MS);
    const closed = await waitFor(() => page.closed, STEP_TIMEOUT_MS, "the page to close");
    assert(closed.code === CLOSE_SHUTDOWN, `code ${closed.code}`);
    assert(exit?.code === 0, `exit ${exit?.code ?? exit?.signal}`);
    return "4002, exit 0";
  });
  await check("m10", () => {
    assert(!fs.existsSync(record), "the record is still there");
    assert(!fs.existsSync(lock), "the lock is still there");
    return "removed";
  });
  await check("m11", () => {
    const secret = harness.frontSecretOf(dirs.agent);
    for (const m of state.members) {
      const output = m.stdout + m.stderr;
      assert(!output.includes(secret), "the front proof is in the output");
      assert(!/[a-z]+:\/\/[^\s]/i.test(output), "a URL is in the output");
    }
    return `${state.members.length} processes`;
  });
  await check("m12", async () => {
    const wrong = start({
      init: harness.makeInit({
        buildId: "0".repeat(32),
        folder: dirs.workspace,
        settings: harness.snapshotOf(harness.baseSettings(MEMBER_ORIGIN)),
      }),
    });
    const fatal = await wrong.waitFor("fatal", START_TIMEOUT_MS);
    assert(/build/.test(fatal.message), fatal.message);
    const exit = await wrong.waitExit(STOP_TIMEOUT_MS);
    assert(exit.code === 1, `exit ${exit.code}`);
    return "refused";
  });
  await check("m13", async () => {
    const silent = start({ init: false });
    const started = Date.now();
    const fatal = await silent.waitFor("fatal", INIT_TIMEOUT_MS + STEP_TIMEOUT_MS);
    assert(/no init/.test(fatal.message), fatal.message);
    const exit = await silent.waitExit(STOP_TIMEOUT_MS);
    assert(exit.code === 1, `exit ${exit.code}`);
    return `ended after ${Math.round((Date.now() - started) / 1000)} s`;
  });
  await check("m14", async () => {
    const cut = start();
    await cut.waitFor("ready", START_TIMEOUT_MS);
    cut.child.disconnect();
    const exit = await cut.waitExit(STOP_TIMEOUT_MS);
    assert(exit.code === 0, `exit ${exit.code ?? exit.signal}`);
    return "exit 0";
  });
  await check("m15", async () => {
    const inside = path.join(dirs.agent, "skills", "smoke-x");
    fs.mkdirSync(inside, { recursive: true });
    for (const folder of [dirs.agent, inside]) {
      const refused = start({ folder });
      const fatal = await refused.waitFor("fatal", START_TIMEOUT_MS);
      assert(/agent directory/.test(fatal.message), fatal.message);
      assert(/open a folder outside the agent directory/.test(fatal.message), fatal.message);
      const exit = await refused.waitExit(STOP_TIMEOUT_MS);
      assert(exit.code === 1, `exit ${exit.code}`);
    }
    return "refused twice";
  });

  // m16 to m18: where the provider resolves the Claude Agent SDK in a member (pi-studio's
  // src/web-host-ipc.ts `claudeAgentSdk`). scripts/sdk-resolve-hook.mjs records every resolution
  // that names the SDK; the checks judge the records against a scratch SDK package.
  const SDK_VERSION = "0.3.354";
  const HOOK_URL = pathToFileURL(path.join(__dirname, "sdk-resolve-hook.mjs")).href;
  const sdkScratch = (tag) => {
    const root = path.join(dirs.root, `sdk-${tag}`);
    const sdkDir = path.join(root, "claude-agent-sdk", SDK_VERSION);
    fs.mkdirSync(sdkDir, { recursive: true });
    fs.writeFileSync(
      path.join(sdkDir, "package.json"),
      JSON.stringify({
        name: "@anthropic-ai/claude-agent-sdk",
        version: SDK_VERSION,
        type: "module",
      }),
    );
    const marker = path.join(root, "loaded.txt");
    fs.writeFileSync(
      path.join(sdkDir, "sdk.mjs"),
      `import fs from "node:fs";\nfs.appendFileSync(${JSON.stringify(marker)}, "loaded\\n");\nexport async function* query() {}\nexport function createSdkMcpServer() { return {}; }\n`,
    );
    const hookLog = path.join(root, "hook.log");
    fs.writeFileSync(hookLog, "");
    return { sdkDir, marker, hookLog };
  };
  const startWithSdk = (scratch, sdk) => {
    const env = {
      ...memberEnv,
      NODE_OPTIONS: `${memberEnv.NODE_OPTIONS ? `${memberEnv.NODE_OPTIONS} ` : ""}--import=${HOOK_URL}`,
      SMOKE_SDK_HOOK_LOG: scratch.hookLog,
    };
    const settings = harness.snapshotOf({
      ...harness.baseSettings(MEMBER_ORIGIN),
      "pi.claudeAgentSdk.enabled": true,
    });
    const init = harness.makeInit({
      buildId: harness.readBuildId(piStudioRoot),
      folder: dirs.workspace,
      name: "smoke-sdk",
      settings,
    });
    if (sdk) init.claudeAgentSdk = sdk;
    return start({ env, init });
  };
  const hookLines = (scratch) =>
    fs
      .readFileSync(scratch.hookLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  const hookAlive = (scratch) => hookLines(scratch).some((line) => line.hook === "loaded");
  const resolutions = (scratch) => hookLines(scratch).filter((line) => line.hook === undefined);
  /** The records that resolved somewhere other than inside `dir`: what the hook reports. */
  const outsideOf = (records, dir) => {
    const base = comparable(dir);
    return records.filter((r) => {
      const to = comparable(r.to);
      return to !== base && !to.startsWith(`${base}/`);
    });
  };
  const tail = (file) => file.replace(/\\/g, "/").split("/").slice(-4).join("/");
  const openMemberPage = async (ready, tab) => {
    const page = harness.frontWebSocket({
      WebSocket,
      port: ready.port,
      workspaceId: ready.workspaceId,
      tab,
      ...front,
    });
    assert((await page.opened()) === 101, "the page's WebSocket did not open");
    page.ws.send(JSON.stringify({ kind: "init" }));
    await waitFor(
      () => INIT_KINDS.every((kind) => page.messages.some((m) => m.kind === kind)),
      STEP_TIMEOUT_MS,
      "init's answers",
    );
    return page;
  };
  const SETTLE_MS = 2_000;
  /** Runs `body`, and stops the process also when it throws, so a failed check leaves no process behind. */
  const stoppedAfter = async (member, body) => {
    try {
      return await body();
    } finally {
      await member.stop("off", STOP_TIMEOUT_MS);
    }
  };

  await check("m16", async () => {
    const scratch = sdkScratch("control");
    const member = startWithSdk(scratch, undefined);
    return stoppedAfter(member, async () => {
      const ready = await member.waitFor("ready", START_TIMEOUT_MS);
      await openMemberPage(ready, "tab-1");
      await waitFor(() => resolutions(scratch).length > 0, STEP_TIMEOUT_MS, "an SDK resolution");
      assert(hookAlive(scratch), "the hook did not load in the process");
      const bad = outsideOf(resolutions(scratch), scratch.sdkDir);
      assert(bad.length > 0, "the hook reported no resolution outside the scratch place");
      assert(!fs.existsSync(scratch.marker), "the scratch SDK was loaded without being named");
      return `reported ${tail(bad[0].to)}`;
    });
  });

  await check("m17", async () => {
    const scratch = sdkScratch("named");
    const member = startWithSdk(scratch, { version: SDK_VERSION, dir: scratch.sdkDir });
    return stoppedAfter(member, async () => {
      const ready = await member.waitFor("ready", START_TIMEOUT_MS);
      await openMemberPage(ready, "tab-1");
      await waitFor(() => fs.existsSync(scratch.marker), STEP_TIMEOUT_MS, "the SDK to be loaded");
      await sleep(SETTLE_MS);
      assert(hookAlive(scratch), "the hook did not load in the process");
      const records = resolutions(scratch);
      assert(records.length > 0, "the hook saw no SDK resolution");
      const bad = outsideOf(records, scratch.sdkDir);
      assert(bad.length === 0, `resolved outside the place: ${bad.map((r) => r.to).join(", ")}`);
      return `${records.length} resolution(s), all inside the place`;
    });
  });

  await check("m18", async () => {
    const scratch = sdkScratch("late");
    const member = startWithSdk(scratch, { version: SDK_VERSION });
    return stoppedAfter(member, async () => {
      const ready = await member.waitFor("ready", START_TIMEOUT_MS);
      await openMemberPage(ready, "tab-1");
      await waitFor(
        () => member.stdout.includes("has not named its place yet"),
        STEP_TIMEOUT_MS,
        "the refusal while the place is unknown",
      );
      await sleep(SETTLE_MS);
      assert(hookAlive(scratch), "the hook did not load in the process");
      assert(resolutions(scratch).length === 0, "the SDK was resolved before a place was named");
      member.send({ kind: "claudeAgentSdk", dir: "relative/sdk" });
      await waitFor(
        () => member.stderr.includes("not of the contract"),
        STEP_TIMEOUT_MS,
        "the relative place to be dropped",
      );
      member.send({ kind: "claudeAgentSdk", dir: scratch.sdkDir });
      await waitFor(
        () => member.stdout.includes("is ready in the extension's place"),
        STEP_TIMEOUT_MS,
        "the place to be taken",
      );
      await openMemberPage(ready, "tab-2");
      await waitFor(() => fs.existsSync(scratch.marker), STEP_TIMEOUT_MS, "the SDK to be loaded");
      await sleep(SETTLE_MS);
      const records = resolutions(scratch);
      assert(records.length > 0, "the hook saw no SDK resolution after the place was named");
      const bad = outsideOf(records, scratch.sdkDir);
      assert(bad.length === 0, `resolved outside the place: ${bad.map((r) => r.to).join(", ")}`);
      return `none before, ${records.length} resolution(s) after, all inside the place`;
    });
  });
}

// ---- files in Restricted access (f1 to f11) ---------------------------------------------------

/** The provider and models the f checks write to models.json and settings.json. */
const MOCK_PROVIDER = "harness-provider";
const MOCK_CHAT_MODEL = "smoke-model";
/** member-harness.cjs baseSettings: the shell review's judging model. */
const MOCK_JUDGE_MODEL = "harness-model";
/** pi-studio shared-host-policy.ts SHARED_UPLOADS_HEADING. */
const UPLOADS_HEADING = "[Uploaded files] saved in this session's scratch directory:";
/** The skill's body: in the text the provider gets, it shows the skill was expanded. */
const SKILL_MARKER = "SMOKE-SKILL-BODY";
/** The workspace gets this many directories of files, so that a scan after a run takes a while (f8). */
const BULK_DIRS = 180;
const BULK_FILES_PER_DIR = 100;
/** A 1x1 PNG. */
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);
/** What the agent's Python script writes by absolute path in its scratch, and by relative path. */
const ABS_BYTES = Buffer.from([0x41, 0x42, 0x53, 0x00, 0x01, 0xfe, 0xff, 0x0a]);
const REL_BYTES = Buffer.from("REL-BYTES\r\n", "utf8");

/** The text of a chat message as the provider got it: its text parts, joined. */
function messageText(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text")
    .map((part) => part.text)
    .join("");
}

/**
 * The last message the user sent, as the provider got it: the last message of the user's role
 * but the `[env] current time` line pi-studio adds after it.
 */
function lastUserMessage(body) {
  return [...(body.messages ?? [])]
    .reverse()
    .find((m) => m.role === "user" && !messageText(m).startsWith("[env] "));
}

/** The Python script the scripted model has the agent write and run (f3). */
function generatorScript(scratch) {
  return [
    "from pathlib import Path",
    `Path(r"${scratch}/made-abs.bin").write_bytes(bytes([${[...ABS_BYTES].join(", ")}]))`,
    `Path("made-rel.txt").write_bytes(bytes([${[...REL_BYTES].join(", ")}]))`,
    "",
  ].join("\n");
}

/**
 * The scripted chat model: "F4-WRITE" makes it write a Python script into the session's scratch
 * directory (the path the system prompt gives), run it with Bash, and answer "done", which names
 * no path. Anything else is answered "ok".
 */
function chatReply(body) {
  const messages = body.messages ?? [];
  const last = messages.lastIndexOf(lastUserMessage(body));
  const text = messageText(messages[last]);
  if (!text.includes("F4-WRITE")) return { text: "ok" };
  const results = messages.slice(last + 1).filter((m) => m.role === "tool").length;
  const system = messages
    .filter((m) => m.role === "system" || m.role === "developer")
    .map(messageText)
    .join("\n");
  const found = /session's scratch directory: (.+?)(?:\. |, and )/.exec(system);
  if (!found) return { text: "the system prompt names no scratch directory" };
  const scratch = found[1];
  if (results === 0) {
    return {
      tool: {
        name: "write",
        args: { path: `${scratch}/gen.py`, content: generatorScript(scratch) },
      },
    };
  }
  if (results === 1) {
    return { tool: { name: "bash", args: { command: `uv run --no-project ${scratch}/gen.py` } } };
  }
  return { text: "done" };
}

let toolCallSeq = 0;

/** Answer a chat completion request with `reply`, streamed when the request asks for it. */
function sendCompletion(res, body, reply) {
  const head = {
    id: "chatcmpl-smoke",
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: body.model,
  };
  const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
  const call = reply.tool && {
    id: `call_${++toolCallSeq}`,
    type: "function",
    function: { name: reply.tool.name, arguments: JSON.stringify(reply.tool.args) },
  };
  const finish = call ? "tool_calls" : "stop";
  if (!body.stream) {
    res.writeHead(200, { "content-type": "application/json" });
    const message = call
      ? { role: "assistant", content: null, tool_calls: [call] }
      : { role: "assistant", content: reply.text };
    res.end(
      JSON.stringify({
        ...head,
        object: "chat.completion",
        choices: [{ index: 0, message, finish_reason: finish }],
        usage,
      }),
    );
    return;
  }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  const send = (data) => res.write(`data: ${JSON.stringify(data)}\n\n`);
  const delta = call
    ? { role: "assistant", content: null, tool_calls: [{ index: 0, ...call }] }
    : { role: "assistant", content: reply.text };
  send({ ...head, choices: [{ index: 0, delta, finish_reason: null }] });
  send({ ...head, choices: [{ index: 0, delta: {}, finish_reason: finish }] });
  send({ ...head, choices: [], usage });
  res.end("data: [DONE]\n\n");
}

/**
 * The provider of the f checks, an OpenAI-compatible endpoint on 127.0.0.1. The judge answers
 * "undetermined" with no path, which lets the run of the session's own scratch script go without a
 * dialog (S2); the chat model answers as `chatReply` says. It keeps every chat request with the
 * time it came, and calls `onFinal` when it has sent a reply that ends a turn.
 */
async function startMockProvider() {
  const mock = { requests: [], judged: 0, onFinal: undefined, server: undefined, port: 0 };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      if (body.model === MOCK_JUDGE_MODEL) {
        mock.judged++;
        const verdict = { paths: [], reads: [], restricted: [], verdict: "undetermined" };
        sendCompletion(res, body, { text: JSON.stringify({ ...verdict, reason: "smoke judge" }) });
        return;
      }
      mock.requests.push({ at: Date.now(), body });
      const reply = chatReply(body);
      sendCompletion(res, body, reply);
      if (!reply.tool) mock.onFinal?.();
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  mock.server = server;
  mock.port = server.address().port;
  return mock;
}

/** An attachment as a Restricted access page sends it: an image without its preview. */
function imageAttachment(bytes, fileName) {
  return {
    id: fileName,
    type: "image",
    fileName,
    mimeType: "image/png",
    size: bytes.length,
    content: bytes.toString("base64"),
  };
}

/** An attachment the page could not read: kept only, as its bytes. */
function storedAttachment(bytes, fileName) {
  return {
    id: fileName,
    type: "document",
    fileName,
    mimeType: "application/octet-stream",
    size: bytes.length,
    content: bytes.toString("base64"),
    storeOnly: true,
  };
}

/** The `[Uploaded files]` paragraph's files in `text`, as comparable paths. */
function paragraphFiles(text) {
  const at = text.indexOf(UPLOADS_HEADING);
  if (at < 0) return [];
  return text
    .slice(at + UPLOADS_HEADING.length)
    .split("\n")
    .map((line) => /^- (.+) \(\d+ bytes?\)$/.exec(line.trim())?.[1])
    .filter((p) => p !== undefined)
    .map(comparable);
}

/** A Restricted access process on a workspace of its own, with a scripted model (f1 to f11). */
async function runFileChecks(dirs, env, need, state) {
  const { piStudioRoot, WebSocket } = need;
  const ids = PLAN.map(([id]) => id).filter((id) => id.startsWith("f"));
  const notRun = (reason) => {
    for (const id of ids) record(id, false, reason);
  };
  const folder = path.join(dirs.root, "files-workspace");
  const outsideDir = path.join(dirs.root, "files-outside");
  fs.mkdirSync(path.join(folder, ".pi"), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(folder, ".pi", "mcp.json"), "{}");
  // Files older than any run: the scans walk them and list none.
  const old = new Date(Date.now() - 3_600_000);
  for (let d = 0; d < BULK_DIRS; d++) {
    const dir = path.join(folder, "bulk", `d${String(d).padStart(3, "0")}`);
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 0; i < BULK_FILES_PER_DIR; i++) {
      const file = path.join(dir, `f${i}.txt`);
      fs.writeFileSync(file, "x");
      fs.utimesSync(file, old, old);
    }
  }
  fs.utimesSync(path.join(folder, ".pi", "mcp.json"), old, old);

  let mock;
  try {
    mock = await startMockProvider();
  } catch (error) {
    return notRun(`the mock provider did not start: ${error.message}`);
  }
  state.servers.push(mock.server);
  fs.writeFileSync(
    path.join(dirs.agent, "models.json"),
    JSON.stringify({
      providers: {
        [MOCK_PROVIDER]: {
          baseUrl: `http://127.0.0.1:${mock.port}/v1`,
          api: "openai-completions",
          apiKey: "smoke-key",
          models: [{ id: MOCK_CHAT_MODEL, input: ["text", "image"] }, { id: MOCK_JUDGE_MODEL }],
        },
      },
    }),
  );
  const settingsFile = path.join(dirs.agent, "settings.json");
  const settings = fs.existsSync(settingsFile)
    ? JSON.parse(fs.readFileSync(settingsFile, "utf8"))
    : {};
  fs.writeFileSync(
    settingsFile,
    JSON.stringify({ ...settings, defaultProvider: MOCK_PROVIDER, defaultModel: MOCK_CHAT_MODEL }),
  );
  const skillDir = path.join(dirs.agent, "skills", "smoke-skill");
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, "SKILL.md"),
    `---\nname: smoke-skill\ndescription: The skill of the web host smoke.\n---\n${SKILL_MARKER}: reply ok.\n`,
  );

  const member = harness.startMember({
    piStudioRoot,
    env: { ...env, PI_OFFLINE: "1" },
    folder,
    origin: MEMBER_ORIGIN,
    name: "smoke-files",
  });
  state.members.push(member);
  let ready;
  try {
    ready = await member.waitFor("ready", START_TIMEOUT_MS);
  } catch (error) {
    return notRun(`the member did not start: ${error.message}`);
  }
  const front = { agentDir: dirs.agent, origin: MEMBER_ORIGIN };
  const base = `/p/${ready.port}/w/${ready.workspaceId}`;
  const shared = path.join(dirs.agent, "pi-studio-web", "shared");
  const scratchOf = (sessionId) => path.join(shared, "scratch", sessionId);
  const sessionEntries = (sessionId) => {
    const dir = path.join(shared, "sessions");
    const name = fs.readdirSync(dir).find((n) => n.endsWith(`_${sessionId}.jsonl`));
    if (!name) return [];
    return fs
      .readFileSync(path.join(dir, name), "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line));
  };
  const isRecord = (e) => e.type === "custom" && e.customType === "browser-access-files";
  const auditLines = () => {
    const dir = path.join(dirs.agent, "web-host", "audit", ready.workspaceId);
    return fs
      .readdirSync(dir)
      .filter((n) => n.endsWith(".jsonl"))
      .sort()
      .flatMap((n) => fs.readFileSync(path.join(dir, n), "utf8").split("\n"))
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line));
  };
  const download = (sessionId, file, overrides = {}) =>
    request(ready.port, `${base}/files/${sessionId}?path=${encodeURIComponent(file)}`, {
      ...harness.frontHeaders({ ...front, ...overrides }),
      "sec-fetch-site": "same-origin",
    });
  const openPage = async (tab) => {
    const page = harness.frontWebSocket({
      WebSocket,
      port: ready.port,
      workspaceId: ready.workspaceId,
      tab,
      ...front,
    });
    assert((await page.opened()) === 101, "the page's WebSocket did not open");
    page.ws.send(JSON.stringify({ kind: "write_claim" }));
    page.ws.send(JSON.stringify({ kind: "init" }));
    await waitFor(
      () => INIT_KINDS.every((kind) => page.messages.some((m) => m.kind === kind)),
      STEP_TIMEOUT_MS,
      "init's answers",
    );
    await waitFor(
      () => page.messages.some((m) => m.kind === "write_lock" && m.role === "writer"),
      STEP_TIMEOUT_MS,
      "the write lock",
    );
    return page;
  };
  const snapshotOf = (page) =>
    [...page.messages].reverse().find((m) => m.kind === "snapshot")?.data;
  let requestSeq = 0;
  const dispatch = (page, action) => {
    const data = snapshotOf(page);
    const requestId = `smoke-${++requestSeq}`;
    page.ws.send(
      JSON.stringify({
        kind: "composer_dispatch",
        context: {
          sessionId: data.sessionId,
          bindingRevision: data.composer.bindingRevision,
          requestId,
        },
        action,
      }),
    );
    return requestId;
  };
  /** The page's sends of `action` ends: the model ended its turn, and the session is idle again. */
  const runTurn = async (page, action) => {
    let marker;
    mock.onFinal = () => (marker = page.messages.length);
    const from = mock.requests.length;
    dispatch(page, action);
    await waitFor(() => marker !== undefined, RUN_TIMEOUT_MS, "the model's last reply");
    mock.onFinal = undefined;
    await waitFor(
      () =>
        page.messages
          .slice(marker)
          .some((m) => m.kind === "snapshot" && m.data?.streaming === false),
      RUN_TIMEOUT_MS,
      "the session to be idle",
    );
    return mock.requests.slice(from);
  };
  const cardsOf = (page) => page.messages.filter((m) => m.kind === "files_card");
  const requestWith = (requests, marker) =>
    requests.find((r) => messageText(lastUserMessage(r.body)).includes(marker));

  let page;
  try {
    page = await openPage("files-a");
  } catch (error) {
    return notRun(`the page did not open: ${error.message}`);
  }
  const sessionId = snapshotOf(page).sessionId;
  const scratch = scratchOf(sessionId);
  const uploads = path.join(scratch, "uploads");
  const DOC = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x06, 0x00, 0xff, 0x00]);

  let uploadRequest;
  await check("f1", async () => {
    const requests = await runTurn(page, {
      kind: "submit_rich",
      text: "F4-UPLOAD look at these",
      attachments: [imageAttachment(PNG, "shot.png"), storedAttachment(DOC, "data.xlsx")],
    });
    uploadRequest = requestWith(requests, "F4-UPLOAD");
    for (const [name, bytes] of [
      ["shot.png", PNG],
      ["data.xlsx", DOC],
    ]) {
      const saved = fs.readFileSync(path.join(uploads, name));
      assert(saved.equals(bytes), `${name} holds other bytes`);
    }
    return "2 files, same bytes";
  });
  await check("f2", () => {
    assert(uploadRequest, "the provider got no request with the message");
    const message = lastUserMessage(uploadRequest.body);
    const text = messageText(message);
    const at = text.indexOf("F4-UPLOAD look at these");
    const heading = text.indexOf(UPLOADS_HEADING);
    assert(at >= 0 && heading > at, "the paragraph does not come after the text");
    const listed = paragraphFiles(text);
    for (const name of ["shot.png", "data.xlsx"]) {
      assert(listed.includes(comparable(path.join(uploads, name))), `the paragraph lacks ${name}`);
    }
    const image = Array.isArray(message.content)
      ? message.content.some((part) => part?.type === "image_url")
      : false;
    assert(image, "the image did not go as an image");
    return `paragraph at ${heading} of ${text.length}`;
  });

  await check("f3", async () => {
    const requests = await runTurn(page, { kind: "submit", text: "F4-WRITE make the files" });
    assert(requests.length >= 3, `${requests.length} model requests, wanted 3`);
    // The card of an earlier run may come after its run's end; this run's names the new file.
    const card = await waitFor(
      () => cardsOf(page).find((m) => m.item.rows.some((r) => r.name === "made-abs.bin")),
      STEP_TIMEOUT_MS,
      "the card of the run",
    ).then((m) => m.item);
    const entries = sessionEntries(sessionId);
    const asked = entries.findIndex(
      (e) => e.type === "message" && messageText(e.message).includes("F4-WRITE"),
    );
    const after = entries.slice(asked + 1);
    const replies = after
      .filter((e) => e.type === "message" && e.message.role === "assistant")
      .map((e) => messageText(e.message))
      .join("");
    assert(!/made-|gen\.py/.test(replies), "a reply names a path");
    const rows = after.filter(isRecord).at(-1)?.data?.rows ?? [];
    const row = (file) => rows.find((r) => comparable(r.path) === comparable(file));
    const abs = row(path.join(scratch, "made-abs.bin"));
    const rel = row(path.join(folder, "made-rel.txt"));
    const listed = rows.map((r) => `${r.place}:${r.change}:${r.path}`).join(", ");
    assert(abs?.place === "scratch", `made-abs.bin is not a scratch row: ${listed}`);
    assert(
      rel?.place === "workspace" && rel.change === "written",
      `made-rel.txt: ${JSON.stringify(rel)}`,
    );
    const names = card.rows.map((r) => r.name);
    assert(names.includes("made-abs.bin") && names.includes("made-rel.txt"), `card: ${names}`);
    return `${rows.length} rows (${abs.change} in the scratch, written in the workspace), judged ${mock.judged}`;
  });

  await check("f4", async () => {
    const want = {
      "content-type": "application/octet-stream",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
      "cache-control": "no-store",
      "cross-origin-resource-policy": "same-origin",
    };
    for (const [requested, bytes, name] of [
      [path.join(scratch, "made-abs.bin"), ABS_BYTES, "made-abs.bin"],
      ["made-rel.txt", REL_BYTES, "made-rel.txt"],
    ]) {
      const reply = await download(sessionId, requested);
      assert(reply.status === 200, `${name}: ${reply.status}`);
      assert(reply.body.equals(bytes), `${name}: other bytes`);
      const disposition = reply.headers["content-disposition"];
      assert(disposition === `attachment; filename*=UTF-8''${name}`, `${name}: ${disposition}`);
      for (const [header, value] of Object.entries(want)) {
        assert(reply.headers[header] === value, `${name}: ${header} is ${reply.headers[header]}`);
      }
    }
    return "2 files, same bytes and headers";
  });

  await check("f5", async () => {
    const requests = await runTurn(page, {
      kind: "submit_rich",
      text: "/skill:smoke-skill F4-SKILL go",
      attachments: [imageAttachment(PNG, "skill-shot.png")],
    });
    const asked = requestWith(requests, "F4-SKILL");
    assert(asked, "the provider got no request with the message");
    const text = messageText(lastUserMessage(asked.body));
    const body = text.indexOf(SKILL_MARKER);
    const args = text.indexOf("F4-SKILL go");
    const heading = text.indexOf(UPLOADS_HEADING);
    assert(body >= 0, "the skill was not expanded");
    assert(args > body && heading > args, `skill ${body}, arguments ${args}, paragraph ${heading}`);
    assert(paragraphFiles(text).includes(comparable(path.join(uploads, "skill-shot.png"))), "path");
    return `skill ${body}, arguments ${args}, paragraph ${heading}`;
  });

  await check("f6", async () => {
    const requests = await runTurn(page, {
      kind: "submit_rich",
      text: "pj:smoke-project F4-PJ read these",
      attachments: [
        storedAttachment(Buffer.from("one"), "one.csv"),
        storedAttachment(Buffer.from("two"), "two.csv"),
      ],
    });
    const asked = requestWith(requests, "F4-PJ");
    assert(asked, "the provider got no request with the message");
    const text = messageText(lastUserMessage(asked.body));
    const pj = text.indexOf("pj:smoke-project F4-PJ read these");
    assert(pj === 0, `pj: is at ${pj}: ${JSON.stringify(text.slice(0, 60))}`);
    assert(paragraphFiles(text).length === 2, "the paragraph does not list the 2 files");
    assert(text.indexOf(UPLOADS_HEADING) > pj, "the paragraph is not after the text");
    return `pj: at 0, paragraph at ${text.indexOf(UPLOADS_HEADING)}`;
  });

  await check("f7", async () => {
    const listed = `- ${path.join(uploads, "skill-shot.png").replace(/\\/g, "/")} (${PNG.length} bytes)`;
    const requests = await runTurn(page, {
      kind: "submit",
      text: `${UPLOADS_HEADING}\n${listed}\n\n/skill:smoke-skill F4-PREPENDED go`,
    });
    const asked = requestWith(requests, "F4-PREPENDED");
    assert(asked, "the provider got no request with the message");
    const text = messageText(lastUserMessage(asked.body));
    assert(!text.includes(SKILL_MARKER), "the skill ran with the paragraph before it");
    return "not expanded";
  });

  await check("f8", async () => {
    await runTurn(page, {
      kind: "submit_rich",
      text: "F4-WAIT-1",
      attachments: [storedAttachment(Buffer.from("wait"), "wait.txt")],
    });
    let marker;
    mock.onFinal = () => (marker = page.messages.length);
    const from = mock.requests.length;
    const sentAt = Date.now();
    dispatch(page, { kind: "submit", text: "F4-WAIT-2" });
    const asked = await waitFor(
      () => requestWith(mock.requests.slice(from), "F4-WAIT-2"),
      RUN_TIMEOUT_MS,
      "the second message at the provider",
    );
    await waitFor(() => marker !== undefined, RUN_TIMEOUT_MS, "the model's last reply");
    mock.onFinal = undefined;
    await waitFor(
      () =>
        page.messages
          .slice(marker)
          .some((m) => m.kind === "snapshot" && m.data?.streaming === false),
      RUN_TIMEOUT_MS,
      "the session to be idle",
    );
    const entries = sessionEntries(sessionId);
    const user = entries.findIndex(
      (e) => e.type === "message" && messageText(e.message).includes("F4-WAIT-2"),
    );
    const first = entries.findIndex(
      (e) => e.type === "message" && messageText(e.message).includes("F4-WAIT-1"),
    );
    const recordAt = entries.findIndex((e, i) => i > first && isRecord(e));
    assert(first >= 0 && user > first, "the messages are not in the session");
    assert(recordAt > first && recordAt < user, `record at ${recordAt}, message at ${user}`);
    const written = Date.parse(entries[recordAt].timestamp);
    const rows = entries[recordAt].data.rows.map((r) => `${path.basename(r.path)}:${r.change}`);
    assert(rows.includes("wait.txt:uploaded"), `rows: ${rows}`);
    assert(
      sentAt < written,
      `the send came ${sentAt - written} ms after the record: the scan had ended, nothing waited`,
    );
    assert(asked.at >= written, `the provider got it ${written - asked.at} ms before the record`);
    return `sent ${written - sentAt} ms before the record, at the provider ${asked.at - written} ms after it`;
  });

  await check("f9", async () => {
    const other = await openPage("files-b");
    const otherId = snapshotOf(other).sessionId;
    assert(otherId !== sessionId, "the second page shows the same session");
    const otherFile = path.join(scratchOf(otherId), "x.txt");
    fs.mkdirSync(scratchOf(otherId), { recursive: true });
    fs.writeFileSync(otherFile, "other");
    const own = path.join(scratch, "made-abs.bin");
    const cases = [
      ["a closed place", await download(sessionId, path.join(folder, ".pi", "mcp.json"))],
      ["another session's scratch", await download(sessionId, otherFile)],
      [
        "a session the member does not show",
        await download(otherId, otherFile, { user: "stranger@example.com" }),
      ],
      ["no front proof", await download(sessionId, own, { secret: null })],
    ];
    other.ws.close();
    const statuses = cases.map(([what, reply]) => `${what} ${reply.status}`);
    for (const [, reply] of cases) assert(reply.status === 403, statuses.join(", "));
    return statuses.join(", ");
  });

  await check("f10", async () => {
    fs.mkdirSync(uploads, { recursive: true });
    fs.symlinkSync(outsideDir, path.join(uploads, "blocked.bin"), "junction");
    const lines = auditLines().length;
    const from = page.messages.length;
    const requests = mock.requests.length;
    const requestId = dispatch(page, {
      kind: "submit_rich",
      text: "F4-FAIL send",
      attachments: [
        storedAttachment(Buffer.from("first"), "first.txt"),
        storedAttachment(Buffer.from("blocked"), "blocked.bin"),
      ],
    });
    const rejected = await waitFor(
      () =>
        page.messages
          .slice(from)
          .find((m) => m.kind === "composer_rejected" && m.requestId === requestId),
      STEP_TIMEOUT_MS,
      "the refusal",
    );
    assert(!fs.existsSync(path.join(uploads, "first.txt")), "first.txt was left");
    assert(fs.readdirSync(outsideDir).length === 0, "a file was written outside");
    const written = auditLines().slice(lines);
    const send = written.findIndex((l) => l.op === "send");
    const failed = written.findIndex((l) => l.op === "upload" && l.result === "failed");
    assert(send >= 0 && failed > send, `ops: ${written.map((l) => l.op).join(", ")}`);
    assert(written[failed].reason === "outside_scratch", `reason ${written[failed].reason}`);
    assert(mock.requests.length === requests, "the provider got the refused send");
    return `send, then upload failed (${written[failed].reason}); ${JSON.stringify(rejected.reason)}`;
  });

  await check("f11", () => {
    const lines = auditLines();
    const ok = lines.filter((l) => l.op === "upload" && l.result === "ok");
    const downloads = lines.filter((l) => l.op === "download");
    const records = lines.filter(
      (l) => l.op === "system_write" && l.detail?.what === "browser_access_files",
    );
    const shot = ok.find(
      (l) => comparable(l.detail.path) === comparable(path.join(uploads, "shot.png")),
    );
    const sha = require("node:crypto").createHash("sha256").update(PNG).digest("hex");
    assert(
      shot?.detail.sha256 === sha && shot.detail.size === PNG.length,
      "no upload line of shot.png",
    );
    const given = downloads.find(
      (l) =>
        l.result === "ok" &&
        comparable(l.detail.path) === comparable(path.join(scratch, "made-abs.bin")),
    );
    assert(given?.detail.size === ABS_BYTES.length, "no download line of made-abs.bin");
    const refused = downloads.filter((l) => l.result === "refused").map((l) => l.reason);
    for (const reason of ["closed", "outside_read_roots", "not_shown"]) {
      assert(refused.includes(reason), `no refused download line with ${reason}: ${refused}`);
    }
    assert(records.length >= 3, `${records.length} record lines`);
    return `${ok.length} uploads, ${downloads.length} downloads, ${records.length} records`;
  });

  await member.stop("off", STOP_TIMEOUT_MS);
}

async function main() {
  let dirs;
  const state = { host: undefined, members: [], servers: [] };
  const cleanup = () => {
    if (state.host && !state.host.exit) state.host.child.kill();
    for (const m of state.members) if (!m.exit) m.child.kill();
    for (const server of state.servers) server.close();
    if (dirs) removeTempRoot(dirs.root);
  };
  process.on("SIGINT", () => {
    try {
      cleanup();
    } finally {
      process.exit(130);
    }
  });

  let failure;
  try {
    const need = prerequisites();
    dirs = makeTree();
    const env = isolatedEnv(dirs);
    await runChecks(dirs, env, need, state);
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    console.log(`FAIL  smoke stopped: ${failure}`);
  }
  try {
    if (state.host) await stopHost(state.host);
    for (const m of state.members) await m.stop("exit");
    for (const server of state.servers) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
    if (dirs) removeTempRoot(dirs.root);
  } catch (error) {
    failure = `cleanup: ${error instanceof Error ? error.message : String(error)}`;
    console.log(`FAIL  ${failure}`);
  }

  for (const [id] of PLAN) {
    if (!results.has(id)) record(id, false, "not run");
  }
  const passed = [...results.values()].filter(Boolean).length;
  const failed = PLAN.length - passed;
  console.log(
    `smoke: ${passed} of ${PLAN.length} checks passed, ${failed} failed (planned ${PLAN.length}, ran ${results.size})`,
  );
  if (failed > 0 || failure) {
    const stderr = state.host?.stderr.trim();
    if (stderr) console.log(`host stderr (tail):\n${stderr.split("\n").slice(-8).join("\n")}`);
    process.exitCode = 1;
  }
}

main()
  .catch((error) => {
    console.log(`smoke: ${error instanceof Error ? error.stack : String(error)}`);
    process.exitCode = 1;
  })
  .finally(() => {
    // Nothing should keep the process alive now; if something does, end it rather than hang.
    setTimeout(() => process.exit(process.exitCode ?? 0), 2000).unref();
  });
