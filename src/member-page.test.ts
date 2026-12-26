import { describe, expect, it } from "vitest";
import {
  CLOSE_AUDIT_UNAVAILABLE,
  CLOSE_REAUTH,
  CLOSE_REPLACED,
  CLOSE_RESTART,
  CLOSE_SHUTDOWN,
  CLOSE_TAB_CLOSED,
} from "pi-studio/src/browser/close-codes.ts";
import { MEMBER_PAGE } from "./member-page.ts";

describe("what a member's page does on each close code", () => {
  it.each([CLOSE_REPLACED, CLOSE_SHUTDOWN, CLOSE_AUDIT_UNAVAILABLE, CLOSE_TAB_CLOSED])(
    "stops and does not come back on %s",
    (code) => {
      expect(MEMBER_PAGE.stopCodes).toContain(code);
      expect(MEMBER_PAGE.closeBanners[code]).toBeTruthy();
    },
  );

  it.each([CLOSE_REAUTH, CLOSE_RESTART])("comes back through the front on %s", (code) => {
    expect(MEMBER_PAGE.stopCodes).not.toContain(code);
  });

  it("says a chat that is gone is no longer available, not that VS Code closed it", () => {
    expect(MEMBER_PAGE.closeBanners[CLOSE_TAB_CLOSED]).toBe(
      "This chat is no longer available here.",
    );
  });

  it("asks the member to tell the administrator when the audit cannot be written", () => {
    expect(MEMBER_PAGE.closeBanners[CLOSE_AUDIT_UNAVAILABLE]).toContain(
      "Please tell the administrator",
    );
  });
});
