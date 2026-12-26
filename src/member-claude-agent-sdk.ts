// member-claude-agent-sdk.ts — where a Restricted access process gets the Claude Agent SDK from.
//
// The process has no VS Code to fetch the SDK with, and its environment is cut to an allowlist, so
// the extension (the parent) names the SDK's directory over IPC: in `init` when the SDK is ready,
// or in a later `claudeAgentSdk` message. The provider (pi-claude-agent-sdk) then loads the SDK
// from that directory and from nowhere else. Before the directory is known, a request that needs
// the SDK is refused with a message that says it is not here yet. The extension does not tell the
// process why (being fetched, fetching turned off, or failed), so the message does not say which.
//
// The separate web host (main.ts) registers no source: the provider imports the SDK from the copy
// in this package's dist/node_modules, as it did before.

import {
  loadSdkFromDir,
  registerClaudeAgentSdkHost,
  SdkUnavailableError,
  verifySdkPackage,
} from "pi-studio/src/claude-agent-sdk/source.ts";
import type { InitClaudeAgentSdk } from "pi-studio/src/web-host-ipc.ts";

/**
 * What a member is told while the SDK has not reached the process. It names no path and no setting,
 * and does not claim a download is running: the process cannot tell that from a stopped one.
 */
export const SDK_NOT_AVAILABLE_MESSAGE =
  'The Claude Agent SDK is not available here yet. Pi Studio in VS Code may still be fetching it, or fetching it may be turned off or have failed. The administrator can see which in VS Code, in the output "Pi: Claude Agent SDK". Once it is available, send the message again.';

/** What a member is told when the directory the extension named is not the SDK. It names no path. */
export const SDK_UNUSABLE_MESSAGE =
  "The Claude Agent SDK that Pi Studio in VS Code provides cannot be used here. The administrator can see why in the output of Browser Access.";

export interface MemberClaudeAgentSdk {
  /** The directory the extension named, once it did. The first one is kept. */
  setDir(dir: string): void;
  /** The directory in use, or undefined while none was named. */
  dir(): string | undefined;
  /** Stop offering the source to the provider. */
  dispose(): void;
}

/**
 * Registers the source the provider loads the SDK from, for the version the extension's `init`
 * named (and the directory, when it did). Returns the handle the later `claudeAgentSdk` message
 * is given to.
 */
export function registerMemberClaudeAgentSdk(
  init: InitClaudeAgentSdk,
  log: (message: string) => void = () => {},
): MemberClaudeAgentSdk {
  let dir: string | undefined = init.dir;
  let reportedWaiting = false;
  let loading: { dir: string; promise: ReturnType<typeof loadSdkFromDir> } | undefined;

  const loadFrom = async (wanted: string): ReturnType<typeof loadSdkFromDir> => {
    try {
      verifySdkPackage(wanted, { version: init.version });
      return await loadSdkFromDir(wanted);
    } catch (error) {
      // The detail names the directory, so only the administrator's output has it.
      const reason = error instanceof Error ? error.message : String(error);
      log(`the Claude Agent SDK cannot be loaded: ${reason}`);
      throw new SdkUnavailableError(SDK_UNUSABLE_MESSAGE, { cause: error });
    }
  };

  const load = (): ReturnType<typeof loadSdkFromDir> => {
    const wanted = dir;
    if (wanted === undefined) {
      if (!reportedWaiting)
        log("a request needs the Claude Agent SDK; the extension has not named its place yet");
      reportedWaiting = true;
      return Promise.reject(new SdkUnavailableError(SDK_NOT_AVAILABLE_MESSAGE));
    }
    if (loading?.dir === wanted) return loading.promise;
    const promise = loadFrom(wanted);
    loading = { dir: wanted, promise };
    // A failure is not remembered: the next request asks again.
    promise.catch(() => {
      if (loading?.promise === promise) loading = undefined;
    });
    return promise;
  };

  registerClaudeAgentSdkHost({
    source: { version: init.version, load },
    reloaded: () => {},
  });

  return {
    setDir(next) {
      if (dir !== undefined) {
        log(
          dir === next
            ? "the extension named the Claude Agent SDK's directory again; unchanged"
            : "the extension named another directory for the Claude Agent SDK; the first one stays",
        );
        return;
      }
      dir = next;
      log("the Claude Agent SDK is ready in the extension's place");
    },
    dir: () => dir,
    dispose() {
      registerClaudeAgentSdkHost(undefined);
    },
  };
}
