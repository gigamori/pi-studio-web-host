// member-llm-wiki.ts — llm-wiki in Restricted access. pi-studio's extension table loads llm-wiki
// in a shared host only in its read-only form, and only when the loaded module states the form
// pi-studio knows (LLM_WIKI_READ_ONLY_FORM): an older llm-wiki ignores the read-only option and
// registers its writing tools. This file loads the module before the server starts and tells the
// administrator when "pi.llmWiki.enabled" is on but members get no llm-wiki.

import fs from "node:fs";
import path from "node:path";
import {
  awaitLlmWikiPreload,
  LLM_WIKI_READ_ONLY_FORM,
  llmWikiSharedForm,
  preloadLlmWikiFactory,
} from "pi-studio/src/extensions/index.ts";

export const LLM_WIKI_ENABLED_SETTING = "pi.llmWiki.enabled";

/** The module the extension table loads (pi-studio's package copies it there). */
export function llmWikiModuleOf(piStudioRoot: string): string {
  return path.join(
    piStudioRoot,
    "dist",
    "node_modules",
    "@gigamori",
    "pi-llm-wiki",
    "dist",
    "index.js",
  );
}

/** What the administrator is told at the start, or undefined when members get llm-wiki or it is off. */
export function llmWikiNoticeOf(
  enabled: boolean,
  form: ReturnType<typeof llmWikiSharedForm>,
): string | undefined {
  if (!enabled || form === "read-only") return undefined;
  const reason =
    form === "no-read-only-form"
      ? `the bundled llm-wiki has no read-only form (version ${LLM_WIKI_READ_ONLY_FORM} of LLM_WIKI_READ_ONLY_FORM), and that form is the only one members may get`
      : "the bundled llm-wiki could not be loaded";
  return `llm-wiki is not loaded in Restricted access although "${LLM_WIKI_ENABLED_SETTING}" is on: ${reason}.`;
}

/** Loads llm-wiki's module when pi-studio has it, then tells the administrator what members miss. */
export async function preloadMemberLlmWiki(
  piStudioRoot: string,
  enabled: boolean,
  notice: (message: string) => void,
): Promise<void> {
  if (fs.existsSync(llmWikiModuleOf(piStudioRoot))) {
    preloadLlmWikiFactory(piStudioRoot);
    await awaitLlmWikiPreload();
  }
  const message = llmWikiNoticeOf(enabled, llmWikiSharedForm());
  if (message) notice(message);
}
