import { describe, expect, it } from "vitest";
import { classifyCommandLabel } from "pi-studio/src/core/command-policy.ts";
import type { CmdEntry } from "pi-studio/src/webview/protocol.ts";
import {
  SHARED_REFUSED_NAMES,
  sharedLabelRefused,
  sharedMenuEntries,
  sharedNameRefused,
  sharedTextRefused,
  slashName,
} from "./shared-commands.ts";

const noExtension = () => false;
const allExtensions = () => true;

describe("slashName", () => {
  it.each([
    ["/progress", "progress"],
    ["/progress now", "progress"],
    ["/Progress", "progress"],
    ["/PJ-RULES x", "pj-rules"],
    ["  /progress", "progress"],
    ["\t/progress", "progress"],
    ["\u3000/progress", "progress"],
    ["/progress\tfoo", "progress"],
    ["/progress\nfoo", "progress"],
    ["/progress\u00a0foo", "progress"],
    ["/skill:progress go", "skill:progress"],
    ["/", ""],
  ])("reads %j as the name %j", (text, name) => {
    expect(slashName(text)).toBe(name);
  });

  it.each(["progress", "", "hello /progress", "!/progress", "x\n/progress"])(
    "reads %j as no command",
    (text) => {
      expect(slashName(text)).toBeUndefined();
    },
  );
});

describe("the names refused by name", () => {
  it("are exactly the design's list", () => {
    expect([...SHARED_REFUSED_NAMES].sort()).toEqual(
      ["kanban", "pj-rules", "progress", "share", "skill:pj-rules", "skill:progress"].sort(),
    );
  });

  it.each([
    "/share",
    "/progress",
    "/progress 7",
    "/pj-rules",
    "/pj-rules add",
    "/skill:progress",
    "/skill:pj-rules",
    "/skill:progress arg",
    "/kanban",
    "/Kanban",
    " /progress",
    "\u3000/pj-rules",
    "/progress\tx",
    "/skill:PROGRESS",
  ])("refuses the line %j with no extension at all", (text) => {
    expect(sharedTextRefused(text, noExtension)).toBe(true);
  });

  it.each([
    "/progressive",
    "/progress2",
    "/pj-rule",
    "/skill:progressive",
    "/skill:other",
    "/skill",
    "/sharing",
    "/kanbans",
    "progress",
    "please run /progress",
    "text\n/progress",
    "",
  ])("does not refuse the near miss %j by name", (text) => {
    expect(sharedTextRefused(text, noExtension)).toBe(false);
  });
});

describe("the extension commands", () => {
  it("refuses a slash line the lookup says an extension registered", () => {
    const names = new Set(["/handoff", "/handoff now"]);
    expect(sharedTextRefused("/handoff", (t) => names.has(t))).toBe(true);
    expect(sharedTextRefused("/handoff now", (t) => names.has(t))).toBe(true);
    expect(sharedTextRefused("/other", (t) => names.has(t))).toBe(false);
  });

  it("gives the lookup the line as it is, and only a line that starts with a slash", () => {
    const seen: string[] = [];
    sharedTextRefused("/ext  two spaces", (t) => (seen.push(t), false));
    sharedTextRefused("plain text", (t) => (seen.push(t), false));
    sharedTextRefused("", (t) => (seen.push(t), false));
    expect(seen).toEqual(["/ext  two spaces"]);
  });

  it("refuses a built-in label too when an extension registered the same invocation name", () => {
    // The menu shows one label; the runner runs the extension's command under it (a collision).
    const collides = (t: string) => t === "/help";
    expect(sharedTextRefused("/help", collides)).toBe(true);
    expect(sharedTextRefused("/new", collides)).toBe(false);
  });

  it("refuses an invocation name with a collision suffix as the lookup reports it", () => {
    const suffixed = (t: string) => t === "/dup:2";
    expect(sharedTextRefused("/dup:2", suffixed)).toBe(true);
    expect(sharedTextRefused("/dup", suffixed)).toBe(false);
  });
});

describe("sharedLabelRefused", () => {
  const refused = (label: string, isExtension: (text: string) => boolean = noExtension) =>
    sharedLabelRefused(classifyCommandLabel(label), isExtension);

  it.each(["/progress", "/pj-rules", "/skill:progress", "/skill:pj-rules", "/kanban"])(
    "refuses %s picked or typed as a label",
    (label) => {
      expect(refused(label)).toBe(true);
      expect(refused(`${label} x`)).toBe(true);
    },
  );

  it("refuses /share, a built-in label of the executor", () => {
    expect(classifyCommandLabel("/share").kind).toBe("builtin");
    expect(refused("/share")).toBe(true);
  });

  it("refuses an extension command's label and lets a skill's through", () => {
    const ext = (t: string) => t === "/handoff";
    expect(refused("/handoff", ext)).toBe(true);
    expect(refused("/skill:review", ext)).toBe(false);
    expect(refused("/some-prompt-template", ext)).toBe(false);
  });

  it.each([
    "/new",
    "/compact",
    "/session",
    "/copy",
    "/resume",
    "/reload",
    "/help",
    "/model",
    "/model sonnet",
    "/models",
    "/models x",
    "/name",
    "/name My session",
    "/thinking",
    "/thinking high",
  ])("leaves the web host's own command %s to its own rules", (label) => {
    expect(refused(label)).toBe(false);
  });
});

describe("sharedMenuEntries", () => {
  const entry = (label: string, extra: Partial<CmdEntry> = {}): CmdEntry => ({
    label,
    description: "",
    category: "prompt",
    ...extra,
  });

  it("drops extension commands and the refused names, keeps skills, prompts and built-ins", () => {
    const entries = [
      entry("/new", { category: "built-in" }),
      entry("/compact", { category: "built-in" }),
      entry("/handoff", { category: "prompt", isExtension: true }),
      entry("/kanban", { isExtension: true }),
      entry("/progress", { category: "skill" }),
      entry("/skill:progress", { category: "skill" }),
      entry("/skill:pj-rules", { category: "skill" }),
      entry("/skill:review", { category: "skill" }),
      entry("/review-prompt"),
      entry("/@helper", { category: "agent" }),
    ];
    expect(sharedMenuEntries(entries).map((e) => e.label)).toEqual([
      "/new",
      "/compact",
      "/skill:review",
      "/review-prompt",
      "/@helper",
    ]);
  });

  it("names the refused names the same way the line check does", () => {
    for (const name of SHARED_REFUSED_NAMES) {
      expect(sharedNameRefused(slashName(`/${name}`))).toBe(true);
    }
    expect(sharedNameRefused(undefined)).toBe(false);
  });
});

describe("a stub that says every slash line is an extension's", () => {
  it("refuses any slash line and no other text", () => {
    expect(sharedTextRefused("/anything", allExtensions)).toBe(true);
    expect(sharedTextRefused("anything", allExtensions)).toBe(false);
  });
});
