// member-page.ts — what the page of a Restricted access member says about its connection, and
// which close codes stop it.

import {
  CLOSE_AUDIT_UNAVAILABLE,
  CLOSE_REPLACED,
  CLOSE_RESTART,
  CLOSE_SHUTDOWN,
  CLOSE_TAB_CLOSED,
} from "pi-studio/src/browser/close-codes.ts";
import type { PageTexts } from "pi-studio/src/browser/page.ts";
import { AUDIT_CLOSE_TEXT } from "./member-audit.ts";

/** What a member's page says about its connection. */
export const MEMBER_PAGE: PageTexts = {
  closeBanners: {
    [CLOSE_REPLACED]: "This chat was opened in another tab.",
    [CLOSE_SHUTDOWN]: "Restricted access stopped.",
    [CLOSE_RESTART]: "Restricted access is restarting.",
    [CLOSE_AUDIT_UNAVAILABLE]: AUDIT_CLOSE_TEXT,
    // The session the page showed is gone: a VS Code chat no longer shared, or a closed chat.
    // Coming back would open another chat, so the page stops and links the list.
    [CLOSE_TAB_CLOSED]: "This chat is no longer available here.",
  },
  stopCodes: [CLOSE_REPLACED, CLOSE_SHUTDOWN, CLOSE_AUDIT_UNAVAILABLE, CLOSE_TAB_CLOSED],
  unreachableBanner:
    "This page can no longer reach the chat. Open the list of workspaces of Restricted access again.",
  notSignedInMessage: "Restricted access needs you to sign in again. Reload this page to sign in.",
};
