// web-platform.ts — the web host's implementation of core/platform.ts (web host design 2.2).
//
// There is no editor: notices, confirms, copy and links go to the browser faces through the
// chat (WebPlatformFaces, bound once the chat exists). With no face attached they go to the
// console, and a confirm resolves to undefined (refused).

import * as fs from "node:fs";
import * as path from "node:path";
import type { NotifyLevel, Platform } from "pi-studio/src/core/platform.ts";
import type { WebConfig } from "./web-config.ts";

/** What the platform needs from the chat to reach the browser faces. */
export interface WebPlatformFaces {
  notify(level: NotifyLevel, message: string): void;
  /** A blocking choice on the faces; undefined when refused, dismissed or no face is attached. */
  ask(message: string, items: readonly string[]): Promise<string | undefined>;
  /** Show `text` with a copy button: the browser writes the clipboard on the user's click. */
  offerCopy(text: string): void;
  /** Give the user a link to open in their browser. */
  openLink(url: string): void;
}

export interface WebPlatformOptions {
  readonly config: WebConfig;
  /** The single workspace folder. */
  readonly cwd: string;
  /** pi-studio's package root (dist/ lives under it). */
  readonly extensionPath: string;
  /** Where generated files go (taskflow skills). */
  readonly globalStoragePath: string;
}

export interface WebPlatform extends Platform {
  bindFaces(faces: WebPlatformFaces): void;
}

export function createWebPlatform(options: WebPlatformOptions): WebPlatform {
  let faces: WebPlatformFaces | undefined;
  const notify = (level: NotifyLevel, message: string): void => {
    if (faces) faces.notify(level, message);
    else
      console[level === "error" ? "error" : level === "warning" ? "warn" : "log"](
        `[pi-studio web] ${message}`,
      );
  };
  const unsupported = (what: string): void =>
    notify("info", `Not available in the web host: ${what}`);
  return {
    bindFaces: (f) => {
      faces = f;
    },
    config: {
      getConfiguration: (section) => options.config.getConfiguration(section),
    },
    workspace: {
      folders: () => [{ name: path.basename(options.cwd) || options.cwd, fsPath: options.cwd }],
      readFile: async (fsPath) => new Uint8Array(await fs.promises.readFile(fsPath)),
    },
    ui: {
      notify,
      ask: async (level, message, opts, items) => {
        if (!opts.modal || items.length === 0) {
          notify(level, message);
          return undefined;
        }
        return faces ? faces.ask(message, items) : undefined;
      },
      // Compaction progress shows in the chat itself; there is no status bar.
      setStatusMessage: () => {},
      // Its callers (the user shell runner, branch summaries from the tree) are refused here.
      withProgress: async () => {
        throw new Error("Not available in the web host: progress notifications");
      },
      showSaveDialog: async () => {
        unsupported("save dialogs");
        return undefined;
      },
    },
    env: {
      clipboardWrite: async (text) => {
        if (faces) faces.offerCopy(text);
        else unsupported("clipboard");
      },
      openExternal: async (url) => {
        if (faces) faces.openLink(url);
        else notify("info", `Open this link in your browser: ${url}`);
      },
      extensionPath: options.extensionPath,
      globalStoragePath: options.globalStoragePath,
    },
    commands: {
      execute: async (id) => {
        unsupported(`the command ${id}`);
        return undefined;
      },
    },
  };
}
