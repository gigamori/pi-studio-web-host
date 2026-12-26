// main.ts — entry of the web host (dist/web-host.cjs): pi-studio's chat in a browser on this
// PC, without VS Code (web host design 2.12).
//
//   node dist/web-host.cjs --cwd <dir> --vscode-settings <path>
//                          [--port <n>] [--grace-seconds <n>] [--offline]
//
// It prints a one-time URL; open it in a browser on the same machine. The URL carries a token
// that works once; to open the chat elsewhere, start the host again.
//
// With --member the process is Restricted access, which the pi-studio extension starts for a
// workspace and talks to over IPC (member.ts). Its environment is cut to an allowlist before this
// bundle is loaded: dist/web-host.cjs is a launcher that does the cut (launcher.ts) and then loads
// this bundle (dist/web-host-main.cjs).

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { CLOSE_REPLACED, CLOSE_SHUTDOWN } from "pi-studio/src/browser/close-codes.ts";
import type { PageTexts } from "pi-studio/src/browser/page.ts";
import { startWebServer } from "pi-studio/src/browser/server.ts";
import { registerPlatform } from "pi-studio/src/core/platform.ts";
import { preloadLlmWikiFactory } from "pi-studio/src/extensions/index.ts";
import { MEMBER_FLAG, parseArgs, UsageError, USAGE } from "./args.ts";
import { runMember } from "./member.ts";
import { assertPiStudioBuilt, resolvePiStudioRoot } from "./pi-studio-root.ts";
import { setUpRuntime } from "./runtime-setup.ts";
import { takeRemovedAtBoot } from "./shared-env.ts";
import { WebChat } from "./web-chat.ts";
import { WebConfig } from "./web-config.ts";
import { createWebPlatform } from "./web-platform.ts";

/** What the page says about its connection: it stops for another tab, and waits for a restart. */
const WEB_HOST_PAGE: PageTexts = {
  closeBanners: {
    [CLOSE_REPLACED]: "This chat was opened in another tab.",
    [CLOSE_SHUTDOWN]: "The web host stopped.",
  },
  stopCodes: [CLOSE_REPLACED],
  unreachableBanner:
    "This page can no longer reach the chat. Start the web host again and open the URL it prints.",
  notSignedInMessage:
    "This page needs the URL the web host printed when it started. A URL works only once: start the web host again and open the new URL.",
};

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const removedAtBoot = takeRemovedAtBoot(globalThis);
  if (argv.includes(MEMBER_FLAG)) return runMember(argv, removedAtBoot);
  const args = parseArgs(argv);
  // pi installs a missing package whenever it resolves resources, with no lock against VS Code
  // or the CLI doing the same; PI_OFFLINE stops that (and the model catalog's network refresh).
  if (args.offline) process.env.PI_OFFLINE = "1";
  // pi-studio's root, found from where this bundle runs: the settings defaults (package.json),
  // the extension path and the files of the page come from there, not from this package.
  // `require` is the bundle's own (CommonJS).
  const packageRoot = resolvePiStudioRoot((id) => require.resolve(id));
  assertPiStudioBuilt(packageRoot);
  const distDir = path.join(packageRoot, "dist");

  setUpRuntime();

  const userSettingsPath = args.vscodeSettings;
  const config = new WebConfig({
    packageJsonPath: path.join(packageRoot, "package.json"),
    userSettingsPath,
    cwd: args.cwd,
  });
  const globalStoragePath = path.join(getAgentDir(), "pi-studio-web", "global-storage");
  const platform = createWebPlatform({
    config,
    cwd: args.cwd,
    extensionPath: packageRoot,
    globalStoragePath,
  });
  registerPlatform(platform);

  // The vendored llm-wiki copy exists only after `pnpm package` (copy-vendor); without it the
  // preload would only warn (web host design H8). Restricted access loads it in member-llm-wiki.ts.
  if (
    fs.existsSync(
      path.join(distDir, "node_modules", "@gigamori", "pi-llm-wiki", "dist", "index.js"),
    )
  ) {
    preloadLlmWikiFactory(packageRoot);
  }

  const chat = new WebChat({
    extensionPath: packageRoot,
    globalStoragePath,
    graceMs: args.graceSeconds * 1000,
    config,
  });
  chat.onUndeliveredFault = (sessionId, error) =>
    console.error(`[pi-studio web] undelivered fault (${sessionId}): ${error}`);
  chat.taskflowLog = (level, message) => console.log(`[taskflow ${level}] ${message}`);
  platform.bindFaces(chat.faces());

  const server = await startWebServer({
    port: args.port,
    distDir,
    acceptor: { attachFace: (channel) => void chat.attachFace(channel) },
    layout: "root",
    page: WEB_HOST_PAGE,
    allowRemoteImages: () =>
      config.getConfiguration("pi").get<boolean>("browserChat.allowRemoteImages") ?? true,
  });
  console.log(`pi-studio web host: pi-studio from ${packageRoot}`);
  console.log(`pi-studio web host: settings from ${userSettingsPath}`);
  console.log(`Open this URL in a browser on this PC (it works once):\n${server.issueUrl()}`);

  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    void (async () => {
      await chat.shutdown().catch((e) => console.error("[pi-studio web] shutdown:", e));
      await server.close();
      process.exit(0);
    })();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  // Started by a parent process with an IPC channel (child_process.fork): stop when it asks, and
  // when the channel goes away with it, so no server is left behind that nobody started.
  if (process.send) {
    process.on("message", (message) => {
      if ((message as { kind?: unknown } | null)?.kind === "stop") stop();
    });
    process.on("disconnect", stop);
  }
}

main().catch((e) => {
  console.error(`pi-studio web host: ${e instanceof Error ? e.message : String(e)}`);
  if (e instanceof UsageError) {
    console.error(`\n${USAGE}`);
    process.exit(2);
  }
  process.exit(1);
});
