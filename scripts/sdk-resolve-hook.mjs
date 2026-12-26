// sdk-resolve-hook.mjs — a resolve hook that records where the Claude Agent SDK is resolved.
//
// The smoke (m16 to m18) starts a Restricted access process with `NODE_OPTIONS=--import=<this
// file>`. Every resolution whose request or result names the SDK package (`claude-agent-sdk`) or
// its entry file (`sdk.mjs`) is appended to the file `SMOKE_SDK_HOOK_LOG` names, as one JSON line
// `{ specifier, from, to }`; `to` is the resolved file path. The smoke judges the lines: this file
// only records. It uses node:module registerHooks(), which Node has from 22.15.
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

const logFile = process.env.SMOKE_SDK_HOOK_LOG;
const SDK_NAME = /claude-agent-sdk|[\\/]sdk\.mjs/i;

if (logFile) {
  appendFileSync(logFile, `${JSON.stringify({ hook: "loaded", pid: process.pid })}\n`);
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      if (SDK_NAME.test(specifier) || SDK_NAME.test(result.url)) {
        let to = result.url;
        try {
          if (to.startsWith("file:")) to = fileURLToPath(to);
        } catch {
          // recorded as the URL
        }
        appendFileSync(
          logFile,
          `${JSON.stringify({ specifier, from: context.parentURL ?? null, to })}\n`,
        );
      }
      return result;
    },
  });
}
