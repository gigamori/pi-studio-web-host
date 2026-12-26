import path from "node:path";
import { describe, expect, it } from "vitest";
import { llmWikiModuleOf, llmWikiNoticeOf } from "./member-llm-wiki.ts";

describe("llm-wiki in Restricted access", () => {
  it("says nothing when llm-wiki is off or members get its read-only form", () => {
    expect(llmWikiNoticeOf(false, "no-read-only-form")).toBeUndefined();
    expect(llmWikiNoticeOf(false, "not-loaded")).toBeUndefined();
    expect(llmWikiNoticeOf(true, "read-only")).toBeUndefined();
  });

  it("tells the administrator when llm-wiki is on but members get none", () => {
    expect(llmWikiNoticeOf(true, "no-read-only-form")).toMatch(
      /^llm-wiki is not loaded in Restricted access although "pi\.llmWiki\.enabled" is on: the bundled llm-wiki has no read-only form/,
    );
    expect(llmWikiNoticeOf(true, "not-loaded")).toMatch(/could not be loaded\.$/);
  });

  it("loads the module pi-studio's package places in its dist", () => {
    expect(llmWikiModuleOf(path.join("x", "ext"))).toBe(
      path.join("x", "ext", "dist", "node_modules", "@gigamori", "pi-llm-wiki", "dist", "index.js"),
    );
  });
});
