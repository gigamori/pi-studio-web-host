# pi-studio-web-host

pi-studio's chat in a browser on this PC, served by a process of its own, without VS Code. You start it with a workspace folder and the VS Code `settings.json` to follow, and open the one-time URL it prints. It is for one person on one machine: it listens on `127.0.0.1` only and has no accounts.

This is the web host that pi-studio used to build as `dist/web-host.cjs` and start from VS Code with `Pi: Open Web Host`. It moved here from pi-studio (copied from pi-studio commit `d007ca6`, branch `web-host-v1`), and pi-studio's source no longer contains it; pi-studio's VSIX carries a build of this repository (see Packaged with pi-studio). The chat code is still pi-studio's: this package bundles pi-studio's `ChatCore` and the modules that do not import `vscode`, and adds the process around them (the command line, the settings reader, the one-tab chat, the platform). To see a chat session of VS Code in a browser from inside VS Code, use Power access of pi-studio's Browser Access (it used to be called Open in Browser) instead; it needs no second process.

## Requirements

- Node.js 22.19 or later (pi-studio's floor) and npm.
- A pi-studio checkout next to this repository, with its dependencies installed and built (`pnpm install` and `pnpm build` in pi-studio). The page's files (`webview.js`, `webview.css`, `pi-web-ui.css`, `web-theme.css`) and the files pi reads at run time are taken from pi-studio's `dist/`. pi-studio itself needs pi cloned at `../pi` (see its README).

## Install and build

```bash
npm install
npm run build
```

- `npm install` links the pi-studio checkout: the `pi-studio` dependency in `package.json` is a `file:` path, which npm turns into a junction on Windows.
- `npm run build` bundles `src/main.ts` into `dist/web-host-main.cjs` with rolldown and pi-studio's build plugins (`src/build/plugins.ts` there), writes the launcher `dist/web-host.cjs` from `src/launcher.ts` (it holds no code but Node's own modules and the environment cut of a Restricted access process), bundles pi-studio's `src/bedrock/entry.ts` into `dist/bedrock.cjs` (pi-ai's Bedrock implementation and the AWS SDK, which the host reads on the first Bedrock request), and copies the files pi reads next to the bundle from pi-studio's `dist/` (the list is in `scripts/runtime-files.cjs`; it includes a copy of the Claude Agent SDK, which a standalone start imports). It fails if pi-studio has not been built. Build pi-studio again first when a change there touches what this repository bundles or copies, and after a `pnpm package` there: the package removes the SDK from pi-studio's `dist/`, which `pnpm build` puts back.

### Packaged with pi-studio

pi-studio's `pnpm package` builds this repository and puts the result in the VSIX as `dist/web-host/`, where the extension starts it as the Restricted access process (`web-host.cjs --member --pi-studio-root <extension>`). pi-studio's `scripts/bundle-web-host.cjs` expects this repository next to pi-studio (`../pi-studio-web-host`), installed with `npm ci --ignore-scripts` so that `node_modules/pi-studio` links to that pi-studio checkout. It runs the `node …` steps of the `build` script here without a shell, copies `dist/` without source maps, and fails when the build ID inside the copied `dist/web-host-main.cjs` is not the one in pi-studio's `dist/build-id.json`. Keep the `build` script a chain of `node …` steps for that reason. Everything in `dist/` but source maps and the Claude Agent SDK is copied: `web-host.cjs`, `web-host-main.cjs`, `bedrock.cjs`, `THIRD-PARTY-NOTICES.txt` and the runtime files listed in `scripts/runtime-files.cjs`; the package fails when one of the launcher, the main bundle or those runtime files is missing. The SDK (`node_modules/@anthropic-ai/claude-agent-sdk` in `dist/`, and its `-<platform>` packages) is left out and its files are not required: the VSIX does not ship the SDK, because its license grants no redistribution, and the user's machine fetches it. A Restricted access process gets the directory of that copy from the extension (see below). The copy in this repository's `dist/` is for a standalone start from this checkout, and `THIRD-PARTY-NOTICES.txt` here does not list it, because this `dist/` is not distributed on its own. The package fails if the SDK is still in the copy.

## Start it

```bash
node dist/web-host.cjs --cwd <workspace root> --vscode-settings <settings.json> [--port <n>] [--grace-seconds <n>] [--offline]
```

`npm start -- <the same arguments>` runs the same command. The host prints the pi-studio it uses, the settings file it follows, and a one-time URL. Open the URL in a browser on this PC.

| Option                     | Meaning                                                                                                                                                     |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--cwd <dir>`              | Required. The workspace folder the chat works in (the only workspace folder). It must be an existing directory.                                             |
| `--vscode-settings <file>` | Required. The VS Code user `settings.json` to follow, for example `…/User/settings.json`, or the `settings.json` of a profile. It must be an existing file. |
| `--port <n>`               | The port to listen on. Default: a free port the system picks.                                                                                               |
| `--grace-seconds <n>`      | How long sessions keep running after the page closes or the connection drops, so a page that comes back continues where it was. Default: 120.               |
| `--offline`                | Sets `PI_OFFLINE`: pi does not install missing packages or refresh the model catalog over the network.                                                      |

The host does not look for a settings file or a workspace folder: both arguments are required, and a mistake in any argument prints the usage and ends the process with exit code 2. Other failures end with exit code 1. That includes pi-studio not being built.

The URL works once and does not expire. The first browser that opens it gets in; to open the chat in another browser, start the host again.

### The settings it follows

The host needs no switch: running the command is what allows it, and the file given with `--vscode-settings` may be empty.

The host uses the same `pi.*` values as VS Code: the defaults from pi-studio's `package.json`, then the file given with `--vscode-settings`, then the workspace folder's `.vscode/settings.json` (machine- and application-scoped settings only from the first two). A later source wins. The files are read again when they change, so a setting changed in VS Code applies to the host's next read. VS Code writes an application-scoped setting, such as `pi.browserChat.allowRemoteImages`, to the default profile's `User/settings.json` whichever profile it is changed from, so a profile's `settings.json` given with `--vscode-settings` holds such a setting only if it was written there by hand. Model, compaction and other settings that live in pi's `settings.json` are shared with VS Code and the pi CLI as usual.

A workspace's `.vscode/settings.json` can work against your own settings in two ways: it switches off a guard that the file given with `--vscode-settings` switches on (`pi.workspaceSandbox.enabled`, `pi.workspaceSandbox.shellReview`, `pi.permissionGate.enabled`, `pi.protectedPaths.enabled`), or it switches on a capability that your settings leave off (`pi.mcp.enabled`, `pi.mcp.enableInChildSessions`, `pi.codemode.enabled`). The host checks this when it sets up its sessions, which happens when the first page connects, and again when `/reload` picks up a changed set of settings; it then shows a notice in the chat that names those settings. The same set of settings is shown once per run of the host. The notice does not block anything: the workspace's value still applies until it is removed from the workspace settings.

## Stop it

Press Ctrl+C, or send SIGINT or SIGTERM. The host sends the page the close code 4002 (the page shows "The web host stopped."), closes its sessions, and exits with code 0. A host started by a parent process with an IPC channel also stops when the parent sends `{ kind: "stop" }` or the channel closes.

## One tab

The host has one chat tab. This section is about the host you start yourself; a Restricted access process (`--member`) works as in [Connections in Restricted access](#connections-in-restricted-access).

- Opening the chat in a second browser tab closes it in the first one (close code 4001, "This chat was opened in another tab."). The first page does not reconnect.
- `/new` (and an extension that starts a new session without a callback) replaces the session in the tab, as `/resume` does. The previous session closes once it has finished answering. `/new` typed in the page is refused while the session is answering. An extension that starts a new session and passes a callback to run in it (`/handoff` and `/remove` are two) gets the previous session closed first, stopping an answer still running, and runs the callback after that.
- When the page closes or the connection drops and no other page is connected, pending confirmations are refused at once, but the sessions keep running for the grace period. A page that connects while an earlier connection is still open (a second tab, or a reconnect before the host has noticed the old connection is gone) replaces it instead. Nothing is refused then: the dialogs still waiting for an answer (confirmations, input and select prompts, the `/resume` picker) are shown again in the new page once it has loaded, and its answer counts. Reloading the page within the grace period shows the chat as it was, except for an extension overlay (the answer of `/btw`, for example): an overlay open in a page is closed, as the Close button does, when that page reloads, closes, loses its connection or is replaced, and it is not shown again in the new page. Only dialogs are shown again. After it, the sessions close and the next page starts a new one.
- A page that stops answering (a phone whose screen went off, for example) is not dropped at once. The server pings the page every 30 seconds and closes the connection only after the page has been silent for 600 seconds, at the next ping, so between 600 and 630 seconds. The grace period starts then, so such a page keeps its sessions for about ten minutes plus the grace period. The host has no setting for the 600 seconds (pi-studio's Power access has one: `pi.browserAccess.power.unresponsiveTimeoutSeconds`).
- The server also closes the connection when more than 256 MiB of what it sent to the page is still waiting to go out. A page that is still there connects again.
- When the page comes back to the front, it checks its connection. Without an answer within 10 seconds, it reloads itself; within the grace period, that still shows the chat as it was (an open extension overlay is closed, as above).
- The host does not reopen earlier tabs at start. Open a past session with `/resume`.
- `/new` starts with project and mode `(none)`, without inheriting the previous session's choices. `/resume` restores the destination session's confirmed project. The page shows one session, so `/new` and `/resume` discard the replaced session's unsent choices and draft: returning to it with `/resume` shows its confirmed project, no mode and an empty body. Unsent choices and drafts last only while the session stays displayed and are not preserved across a page reload. Sending `/reload` keeps the project and mode choices; that line replaces any draft body. Project selection is now local to the input and needs no `project_select` command; project creation remains unsupported. Sending a normal message consumes the selected mode once, while steer, follow-up and a local command keep it. A send whose chat binding changed is refused rather than redirected to the replacement session.
- An automatic resume after a usage limit (a pi-studio feature, off by default) waits only while the page is open or during the grace period, because the session closes after it. A wait is restored only when you open the session again with `/resume`; a wait whose time has passed is then shown as overdue and is not sent on its own. `/new` replaces the session and drops the wait from memory, but its record stays in the session file, so `/resume` restores it. The page refuses `!`, `/bash` and `/tree`, so here those cannot cancel a wait; a message, `/usage-resume cancel`, a model change or a switch with `‹ n/m ›` to a branch that does not contain the error still does.
- A page that was open when the host stopped cannot reach a host that is started again. Open the new URL it prints.

Each time the page's connection closes, the host prints one line on its standard output, `[pi-studio browser] page closed: tab=- connected=<n>s silent=<n>s reason=<reason>`, where the reason is one of:

- `unresponsive`: the page was silent for 600 seconds.
- `backlog`: more than 256 MiB was waiting to be sent to the page.
- `server-closed code=<n>`: the host closed it, for example 4001 (another tab) or 4002 (the host stopped).
- `protocol-error code=<code>`: the page sent a frame the server does not accept; the code is the `ws` library's error code. The host also prints `[pi-studio browser] page protocol error: tab=- code=<code>` on its standard error.
- `network`: the connection dropped without a close frame (close code 1006).
- `page-closed code=<n>`: the page closed it.

The lines carry no key, no URL and no message content.

## Connections in Restricted access

A Restricted access process (`--member`) serves the members of a workspace through the front, so it has no single tab:

- Each connection is a page of its own and shows one session: the one its address names when that session is loaded or is in the workspace's shared history, else a new session. A connection never closes another one (no 4001); several connections, of one member or of several, can show the same session.
- Each connection knows who it comes from (the member the front named) and gets an id of its own; both go with every operation it starts.
- When no connection shows a session any more, that session gets the grace period (`pi.browserAccess.restricted.graceSeconds`). A connection that opens it meanwhile keeps it. After the grace period the session closes, unless it is still answering or waits for an answer; then it gets another grace period. Its file stays, and opening the session again loads it. Only the stop closes every session.
- `/new` and `/resume` move only the connection they were typed on, also while the session answers; the session it showed stays open for the other connections.
- A copy, a link and a question go only to the connection whose operation made them. A notification of an operation goes to that connection, else to the connections that show its session. Warnings about the whole process (an untrusted folder, a weakened setting, the access rules) and notifications no operation raised go to the administrator as a `notice`, never to a page. The tab list a page gets holds its own session only, without the session file's path.
- pi's settings writes of a member's session are dropped, so they reach no other session.
- One connection at a time writes in a session (it sends, stops, edits, answers questions); the others that show it, another tab of the same member included, are viewers. A viewer sees the conversation as it streams and who writes, and is refused what would change the session. The connection that first opens a free session becomes its writer. When the writer's connection drops, the same tab can take it back within the grace period; when the writer moves to another session, or the grace period ends, the session is free and a viewer can ask for it again. While a run goes on with no writer, only the member who started it can take the session. A question waiting for the writer is cancelled when the writer leaves or the grace period ends, never handed to another writer. The locks live in the process's memory and are gone after a stop. Each `write_lock` a page gets says why the lock stands as it does (`state`: held, grace, running, free, or history for a VS Code chat). The page's part is in pi-studio's `docs/dev/ui-guide.md` ("Restricted access のページが守る約束").
- `<base>/` lists the sessions of the workspace's shared history (name, last change, running or not, writer), newest first, with New chat; every member gets the same list, without file paths.
- Members can send files to the agent and fetch the files a run made. Only the process the extension starts does this, so how it works for a member and what it checks are in pi-studio's `docs/manual/en/browser-access.md` ("Files: uploads and downloads"), which is the source of truth, and `docs/manual/en/security.md`. The code here is in `src/web-chat.ts` (the hook that saves the attachments, the scan after a run, the download's judgment) and `src/member-audit.ts` (the audit lines).
- The automatic resume after a usage limit is not loaded, whatever `pi.usageLimitResume.*` says: it would send a message no member sent. A member sends the message again once the limit has reset.
- The Claude Agent SDK, for the `pi-claude-agent-sdk` provider (`pi.claudeAgentSdk.enabled`): the process loads it from the directory the extension names, which is the copy that Pi Studio in the owner's VS Code fetched. The extension puts it in `init` (`claudeAgentSdk: { version, dir? }`) when it is ready, else sends `{ kind: "claudeAgentSdk", dir }` once it is; the process checks that the directory is that package at that version before it loads it, and reads it from nowhere else. The process downloads nothing and reads no environment variable for this, because its environment is cut. Until it knows the directory, a request that needs the SDK is answered with a note that Pi Studio in VS Code is still fetching it. An extension that registers no source for the SDK sends no `claudeAgentSdk`, and the provider imports the SDK itself.
- A member can fork a session, as its writer (not while it answers) or as a viewer (what is saved so far): the page's Fork on a message, fork from the latest message, or a list of the messages. The fork is a new session of the shared history, which only that connection moves to and writes; the session it came from is not written. The fork can read the scratch of the sessions it came from, and write only its own. A typed `/fork` (or `/fork` from the menu) offers the same list of the messages to the connection that typed it alone.
- When the workspace's settings set `pi.browserAccess.restricted.shareVsCodeHistory` (only the workspace's value counts), the list also shows the workspace's VS Code history. Such a session opens read-only, from a copy of the lines that were whole when it was opened (the original file is only read), and can be forked; the fork keeps its copy under `<agentDir>/web-host/fork-snapshots/`. The administrator gets a `notice` when sharing starts. When sharing stops, the list drops the VS Code history and the connections that show it are closed (4003); forks stay. A member's page stops on 4003 ("This chat is no longer available here.", with a link to the list) instead of opening another chat.
- The process records what the members do in an audit: one JSON line per operation in `<audit dir>/<date>.jsonl`, each with the hash of the line before it. The directory is the workspace's `pi.browserAccess.restricted.auditDir`, else `<agentDir>/web-host/audit/<workspace id>/`, read once at the start; members cannot read or write it. An operation whose line cannot be written is refused, and no new connection is taken (4008) until it can; the administrator gets a `notice` and the `status` says so. What a line holds and how to check the chain is in pi-studio's `docs/manual/en/security.md` ("Browser Access: the audit of Restricted access"); `node scripts/verify-audit.cjs <audit dir>` checks it (a test tool, not shipped).

## What works in the page

- Sending messages, streaming replies, stopping a run, steer and follow-up, editing and resending, pasting or dropping images.
- Switching between the versions of a message with the `‹ n/m ›` control beside it in the timeline, and with the branch row at the end of the timeline (see "Switching branches in the timeline" in pi-studio's `docs/manual/en/chat.md`). This works here although `/tree` is refused.
- Choosing the model and the thinking level (`/model`, `/models`, `/thinking`).
- `/new`, `/resume`, `/compact`, `/session`, `/name`, `/reload`, `/copy`, `/help`.
- Extension, skill and prompt template commands, including `/mcp` when `pi.mcp.enabled` is on.
- Extension dialogs, status and widgets.
- The page opens in pi-studio's Simple Mode, as Power access does: tool rows are hidden until you turn it off with the toolbar's Simple mode button. Reloading the page, starting a new session with `/new` or opening another one with `/resume` turns it on again.

Everything else answers "Browser Access では未対応" (not available in Browser Access), whether you type it, pick it from the menu or the page sends it: `/fork`, `/tree`, `/export`, `/import`, `/trust`, `/sessions`, `/auth`, `/login`, `/logout`, `/tools`, `/providers`, `/debug`, `/checkpoint`, `/settings`, `/hotkeys`, and shell commands typed in the chat (`!`, `!!`, `/bash`, `/bash!`). The agent's own shell tool works as in VS Code.

Some things differ from pi-studio's Power access:

- `/debug`, `/checkpoint`, `/trust`, `/settings`, `/tools`, `/fork` and `/tree` work in Power access and are refused here.
- `/reload` works in both. Here it reloads the one session the host has; in Power access, the session the page shows.
- Copying (`/copy`, the copy buttons) shows the text with a copy button, since the host cannot write your clipboard.
- The `@` file completion lists no files.
- A link the host would open itself (an MCP sign-in, for example) is shown as a notice with its URL. Links in the chat open in a new browser tab.
- The save dialog of a todolist and `/kanban` say they are not available in the web host.
- The host makes no Git checkpoints, even when `pi.gitCheckpoint.enabled` is on: their records would live only in the host's memory.
- The browser tab's title stays `Pi`, and the page does not name its window. Power access shows the session's name as the title and names the window, so that its start list opens a session in the same tab again.
- Project trust is only read. In a folder that is not trusted, the host says so once and does not load the folder's project resources (`.pi/`). Change trust from VS Code or the pi CLI.

## Access rules

The host applies the access rules of the workspace folder (`<--cwd>/.pi/access-rules.yaml`) as pi-studio does: with `pi.workspaceSandbox.enabled` on they apply to the file tools, and with `pi.workspaceSandbox.shellReview` also on, to shell commands (see "Access rules" in pi-studio's `docs/manual/en/security.md`). What differs is that the host approves nothing:

- Only that name is read: a folder that has just an `access-rules.yml` or `access-rules.json` has no rules here, and the host has no approval record to keep earlier rules in effect.
- It reads the rules file when it sets up its sessions, which happens when the first page connects, and at each `/reload`. It does not watch the file.
- It keeps what it read in memory only and does not use what VS Code approved. The first valid content it reads applies, as a file seen for the first time, and the page shows a notice.
- A later change to the file (an edit, a deletion, a broken file) is not applied. The rules the host read before stay in effect until it stops, and the page shows a warning that says so. The host cannot approve a change: to apply the new file, stop the host and start it again.
- A file that is broken when the host first reads it makes the whole folder not accessible. Fix the file and run `/reload`; the fixed file then applies.
- A rules file that appears after the host first read the folder applies at the next `/reload`.
- The warnings about rules that cannot take effect (the Workspace Sandbox off, Shell Review off, a folder read-only as a whole without `scratchDir`) are shown in the page too, once each, and again if one comes back after it stopped holding.
- The host makes no Git checkpoints (above), so what the rules do to checkpoints does not arise here.

## Rules when VS Code, the web host and the pi CLI run together

They share `~/.pi/agent`. Nothing locks the files between them, so:

- Do not open the same session in two of them at once. Each appends to the session file without knowing about the other. If VS Code and the web host both have the session open while it waits for an automatic resume after a usage limit, each can send the resume, so it can run twice.
- Edit MCP servers (`mcp.json`) from one of them at a time.
- Change project trust from VS Code or the pi CLI; the web host only reads it.
- Install or remove packages from the pi CLI or VS Code, then start the web host. Start it with `--offline` if it must not install anything itself.

## How it protects the chat

Anyone who can use the chat can run commands through the agent, and with the default settings the confirmation gates (`pi.permissionGate.enabled`, `pi.workspaceSandbox.shellReview`) are off, as in VS Code. The host protects the chat from other pages and other users of the machine:

- It listens on `127.0.0.1` only, and answers 421 to a request whose `Host` is not `127.0.0.1:<port>` or `localhost:<port>` (DNS rebinding).
- The URL's token works once. Opening it gives the page a connection key in the part of the address after `#`, which the browser sends to no server; the page keeps the key in the storage of that browser tab, which belongs to this server's address and port alone, and removes it from the address bar. The WebSocket needs the key and an exact `Origin` (`http://127.0.0.1:<port>` or `http://localhost:<port>`). No cookie is used: a browser would also send a cookie to any other local web server it opens, whatever its port. A new browser tab has no key; start the host again for a new URL.
- The page's own idea of which tab sent a message is ignored; the host names each connection.
- Commands the host does not support are refused by the host, not only hidden. Shell commands typed in the chat are always refused.
- A frame larger than 32 MiB, or a text frame that is not UTF-8, closes that page's connection; the host keeps running.

It does not protect against programs running as your user (they can read `~/.pi/agent` anyway), or browser extensions. The server is the same code pi-studio's Power access uses; this host differs in that its one-time URL does not expire and is not tied to a tab, and in that it has no setting for how long a silent page stays connected (600 seconds, fixed).

## Development

| Command             | What it does                                                                                          |
| ------------------- | ----------------------------------------------------------------------------------------------------- |
| `npm run build`     | Clean `dist/`, bundle with rolldown, check the launcher and the bundle order, copy the runtime files. |
| `npm run start`     | `node dist/web-host.cjs`; give the arguments after `--`.                                              |
| `npm run lint`      | `oxlint .` and `oxfmt --check .`.                                                                     |
| `npm run typecheck` | `tsgo --noEmit`. It also checks the parts of pi-studio's `src/` that this repository imports.         |
| `npm run test`      | vitest.                                                                                               |
| `npm run smoke`     | The headless smoke (below).                                                                           |
| `npm run clean`     | Remove `dist/`.                                                                                       |

### The smoke

`npm run smoke` runs `scripts/smoke.cjs` against the built `dist/web-host.cjs`. Run `npm run build` first; the smoke builds nothing, and stops with a message if the bundle is missing. pi-studio must be built too.

- It starts the host on a temporary workspace and checks the command line (missing and wrong arguments), the HTTP surface (the one-time URL, the connection key, `Host` and `Origin` checks, the page's static files), the WebSocket (the messages `init` is answered with, refused messages from a forged origin, a reconnect keeping the session, the second connection closing the first with 4001), the runtime files next to the bundle, and the stop (4002 and exit code 0). It also starts Restricted access processes (`--member`) as the extension and the front would, passes files through one of them, and checks where a member resolves the Claude Agent SDK (the last bullets).
- Only the file checks (`f1` to `f11`) start model turns. They run against a provider of `models.json` that points at an HTTP server inside the smoke, which plays the chat model (a scripted reply for each message) and the shell review's judge; nothing goes to the network. The other checks need no model.
- The file checks need `uv` on `PATH`, and a Python that `uv` finds without a download: one of them has the agent run `uv run --no-project` on a Python script in its scratch directory.
- Everything it writes is in one directory it makes in the OS temp directory and removes at the end, also after a failure. The agent, session, Claude config and home directories of the processes it starts point there, and the host gets a temporary settings file, so neither `~/.pi` nor VS Code's settings are read or written.
- The client is the `ws` package from pi-studio's install, so this repository adds no dependency for it.
- It prints one line per check, `PASS` or `FAIL`, and ends with exit code 0 only if every planned check ran and passed. There are 63 checks: 30 standard checks, four extras (two more argument errors, an isolation check, `--shared` as an unknown argument), 18 checks of a Restricted access process (`--member`) and 11 checks of files.
- The 18 member checks (`m1` to `m18`) are about a process that `scripts/member-harness.cjs` starts and talks to as the pi-studio extension and the front would: its `ready`, its record and lock, the direct route, the front's route and `/?w=`, the refusals of a page, a second process for the workspace, the stop (4002, exit code 0), the removal of its record and lock, its output, a parent of another build, a missing `init`, the end of the IPC channel, and a workspace folder that is the agent directory or inside it. The last three (`m16` to `m18`) start the process with `scripts/sdk-resolve-hook.mjs` preloaded (`NODE_OPTIONS=--import=…`), which records every resolution that names the Claude Agent SDK, and a scratch SDK package named in `init` (`m17`) or by a later message (`m18`): the SDK is resolved inside that place only, and in `m18` not at all before the place is named. `m16` names no place: the provider then imports its own copy from `dist/node_modules`, and the check shows that the hook reports that as a resolution outside the scratch place, so the other two can be trusted when they report none.
- The 11 file checks (`f1` to `f11`) go through such a process: an upload is saved in the session's scratch `uploads/` with the bytes sent; the provider gets the `[Uploaded files]` paragraph after the message's text; the files that Python wrote in the scratch (by absolute path) and in the workspace (by relative path) are recorded after the run and shown as a card, while the reply names no path; the `files` route gives their bytes with the download headers; `/skill:` with an image still runs the skill and `pj:` stays first with several files attached, and a control check shows that a paragraph put before `/skill:` would stop the skill; a send during the scan after a run starts after it, with the record before its message; the route refuses a closed place, another session's scratch, a session the member does not show and a request without the front proof; a send whose file cannot be saved is refused, leaves none of its files, and its failed `upload` follows its `send` in the audit; the audit has the `upload`, `download` and record lines.
- Some checks read pi-studio's own words: the refusal text "Browser Access では未対応: ", the kinds `init` is answered with, `file_query` answered by `file_results` in arrival order, the status codes of the server, and, for the file checks, the heading of the uploads paragraph (`SHARED_UPLOADS_HEADING`), the `files_card` event and the download headers. A change in pi-studio can fail the smoke on purpose; see the contract below.

### Depending on pi-studio

This repository imports pi-studio's source (`pi-studio/src/…`) and calls its scripts, so a change in pi-studio can break it. What it depends on is written down as a contract in pi-studio's `docs/dev/architecture.md` (the section on the contract with the separate web host): the hooks of `ChatCore`, the `Platform` interface, the arguments of `src/browser/`, the build plugins and the scripts. pi-studio keeps `vscode` out of the modules this repository bundles (`scripts/check-web-graph.cjs` there), and a change to the contract is followed here in the same change: build, typecheck, test and smoke.

The `node_modules/pi-studio` link points into the pi-studio checkout. Before deleting this repository's `node_modules`, remove that link itself (on Windows, `rm -- node_modules/pi-studio` in Git Bash, with no trailing slash and no `-r`), so that a recursive delete cannot reach into pi-studio.

| Path                         | What it is                                                                                     |
| ---------------------------- | ---------------------------------------------------------------------------------------------- |
| `src/launcher.ts`            | `dist/web-host.cjs`: cuts the environment of a `--member` start, then loads the main bundle.   |
| `src/member.ts`              | A Restricted access process (`--member`): the IPC with the extension, the start, the stop.     |
| `src/member-checks.ts`       | What that process checks before `ready`: build ID, Caddy's admin off, workspace lock, origins. |
| `src/build-id.ts`            | pi-studio's build ID, put in the bundle by the build (`scripts/check-build-id.cjs` checks it). |
| `src/main.ts`                | The main bundle's entry: arguments, start-up, platform, server, stop.                          |
| `src/args.ts`                | The command line and its usage text.                                                           |
| `src/web-chat.ts`            | `WebChat` extends pi-studio's `ChatCore`: the faces, the grace periods, the command policy.    |
| `src/write-lock.ts`          | Restricted access: the write lock of each session (one writer, viewers, grace, retry).         |
| `src/audit.ts`               | Restricted access: the audit's writer (one line per operation, hash chain, failing, recovery). |
| `src/member-audit.ts`        | Restricted access: which page message is an operation of the audit, and what its line says.    |
| `src/member-page.ts`         | Restricted access: what a member's page says on each close code, and which codes stop it.      |
| `src/web-config.ts`          | The `pi.*` settings from pi-studio's manifest defaults and the two `settings.json` files.      |
| `src/web-platform.ts`        | pi-studio's `Platform` for the host: notices, confirmations and copy go to the page.           |
| `src/pi-studio-root.ts`      | Where pi-studio is installed, found once from the link.                                        |
| `rolldown.config.ts`         | The build, using pi-studio's plugins; it refuses any import of `vscode`.                       |
| `scripts/runtime-files.cjs`  | The files copied from pi-studio's `dist/` next to the bundle.                                  |
| `scripts/check-launcher.cjs` | The build's check of the generated launcher.                                                   |
| `scripts/smoke.cjs`          | The headless smoke.                                                                            |
| `scripts/member-harness.cjs` | The parent's and the front's part for a Restricted access process, for the smoke and checks.   |
| `scripts/verify-audit.cjs`   | Checks the hash chain of an audit directory (a test tool).                                     |
