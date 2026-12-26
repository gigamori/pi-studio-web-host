import { describe, expect, it } from "vitest";
import { CLOSE_RESTART, CLOSE_SHUTDOWN } from "pi-studio/src/browser/close-codes.ts";
import { stopCloseCode } from "./member-stop.ts";

describe("the close code of a stop", () => {
  it("keeps the pages closed only when the administrator turns Restricted access off", () => {
    expect(stopCloseCode("off")).toBe(CLOSE_SHUTDOWN);
  });

  it.each(["restart", "exit"] as const)(
    "lets the pages join again after a stop for %s, which a window reload cannot be told apart from",
    (reason) => {
      expect(stopCloseCode(reason)).toBe(CLOSE_RESTART);
    },
  );
});
