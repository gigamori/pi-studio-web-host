// member-stop.ts — what the pages of a Restricted access process get when it stops.

import { CLOSE_RESTART, CLOSE_SHUTDOWN } from "pi-studio/src/browser/close-codes.ts";
import type { StopReason } from "pi-studio/src/web-host-ipc.ts";

/**
 * The close code the pages get when the process stops: CLOSE_SHUTDOWN (the page stays closed) for
 * off only. A restart and the end of the extension host, which a window reload cannot be told
 * apart from, close with CLOSE_RESTART, so a reloaded window's page joins again.
 */
export function stopCloseCode(reason: StopReason): number {
  return reason === "off" ? CLOSE_SHUTDOWN : CLOSE_RESTART;
}
