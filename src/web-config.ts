// web-config.ts — the `pi.*` settings the web host runs with (web host design 2.10, D3 (a)).
//
// The web host follows the same values as the extension, read without VS Code:
//   1. the manifest defaults (pi-studio's package.json contributes.configuration),
//   2. the VS Code user settings.json (read only),
//   3. the workspace .vscode/settings.json, except machine-scoped keys (VS Code ignores those in
//      a workspace too).
// A later source wins. Files are read again when their mtime changes, so a setting changed in
// VS Code reaches the next read here, as getConfiguration does in the extension.
//
// The shared mode adds two things in front of the three sources (shared-host design L1): `fixed`
// values that no source can change, answered by `get` and `inspect` alike, and `userOnly` keys
// that are never read from the workspace.

import * as fs from "node:fs";
import * as path from "node:path";
import type { PlatformConfiguration } from "pi-studio/src/core/platform.ts";
import type { SettingsSnapshot } from "pi-studio/src/web-host-ipc.ts";
import type { ToggleInspection } from "pi-studio/src/workspace-toggle-notice.ts";

type ManifestProperty = { default?: unknown; scope?: string };

/** Strip `//` and block comments and trailing commas from JSONC text, leaving strings intact. */
export function stripJsonc(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    out += c;
    i++;
  }
  return dropTrailingCommas(out);
}

/** Drop a comma followed only by whitespace before `}` or `]`; strings are copied as they are. */
function dropTrailingCommas(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (c === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === ",") {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j]!)) j++;
      if (text[j] === "}" || text[j] === "]") {
        i++;
        continue;
      }
    }
    out += c;
    i++;
  }
  return out;
}

/** The settings of one JSONC file as a flat object, or an empty one when it is absent or bad. */
export function readSettingsFile(file: string): Record<string, unknown> {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(stripJsonc(text));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch (e) {
    console.warn(`[web-config] ignoring ${file}: ${e instanceof Error ? e.message : String(e)}`);
    return {};
  }
}

/** The manifest's settings: default value and scope per full key (`pi.x.y`). */
export function readManifestProperties(packageJsonPath: string): Map<string, ManifestProperty> {
  const manifest = JSON.parse(fs.readFileSync(packageJsonPath, "utf8")) as {
    contributes?: { configuration?: unknown };
  };
  const configuration = manifest.contributes?.configuration;
  const sections = Array.isArray(configuration)
    ? configuration
    : configuration
      ? [configuration]
      : [];
  const out = new Map<string, ManifestProperty>();
  for (const section of sections as { properties?: Record<string, ManifestProperty> }[]) {
    for (const [key, prop] of Object.entries(section.properties ?? {})) out.set(key, prop);
  }
  return out;
}

/** The values of one source of settings, by full key. */
interface ValueSource {
  read(): Record<string, unknown>;
}

/** One side (user or workspace) of the settings the extension read with `inspect` and sent. */
class SnapshotSource implements ValueSource {
  private seen: SettingsSnapshot | undefined;
  private values: Record<string, unknown> = {};

  constructor(
    private readonly snapshot: () => SettingsSnapshot,
    private readonly field: "globalValue" | "workspaceValue",
  ) {}

  read(): Record<string, unknown> {
    const now = this.snapshot();
    if (now !== this.seen) {
      this.seen = now;
      this.values = {};
      for (const [key, inspection] of Object.entries(now)) {
        if (inspection[this.field] !== undefined) this.values[key] = inspection[this.field];
      }
    }
    return this.values;
  }
}

class FileSource implements ValueSource {
  private mtimeMs = -1;
  private values: Record<string, unknown> = {};

  constructor(readonly file: string | undefined) {}

  read(): Record<string, unknown> {
    if (!this.file) return {};
    let mtimeMs: number;
    try {
      mtimeMs = fs.statSync(this.file).mtimeMs;
    } catch {
      this.mtimeMs = -1;
      this.values = {};
      return this.values;
    }
    if (mtimeMs !== this.mtimeMs) {
      this.mtimeMs = mtimeMs;
      this.values = readSettingsFile(this.file);
    }
    return this.values;
  }
}

export interface WebConfigOptions {
  /** pi-studio's package.json (the manifest defaults). */
  readonly packageJsonPath: string;
  /** VS Code's user settings.json, or undefined to use none. */
  readonly userSettingsPath: string | undefined;
  /** The workspace folder; its .vscode/settings.json is read. */
  readonly cwd: string;
  /**
   * Values that hold whatever any source says, by full key (`pi.mcp.enabled`). The shared mode
   * gives pi-studio's SHARED_HOST_CONFIG; without it every key follows the sources.
   */
  readonly fixed?: Readonly<Record<string, unknown>>;
  /** Full keys read from the user settings only, never from the workspace's. */
  readonly userOnly?: readonly string[];
  /**
   * The shared mode: every key is read from the user settings and the manifest default only,
   * whatever its scope, except `workspaceOnly`, read from the workspace settings and the default
   * only. A fixed value still wins over both.
   */
  readonly ownerSettingsOnly?: { readonly workspaceOnly: readonly string[] };
  /**
   * Restricted access: the settings as the extension read them with `inspect` (asked at every read,
   * so a new snapshot applies to the next one). Its user and workspace values stand for the two
   * files, which are then not read; the defaults stay the manifest's.
   */
  readonly settings?: () => SettingsSnapshot;
}

/** Settings reader with VS Code's `getConfiguration(section).get(key)` shape. */
export class WebConfig {
  private readonly manifest: Map<string, ManifestProperty>;
  private readonly user: ValueSource;
  private readonly workspace: ValueSource;
  private readonly fixed: ReadonlyMap<string, unknown>;
  private readonly userOnly: ReadonlySet<string>;
  private readonly ownerOnly: boolean;
  private readonly workspaceOnly: ReadonlySet<string>;

  constructor(options: WebConfigOptions) {
    this.manifest = readManifestProperties(options.packageJsonPath);
    this.fixed = new Map(Object.entries(options.fixed ?? {}));
    this.userOnly = new Set(options.userOnly ?? []);
    this.ownerOnly = options.ownerSettingsOnly !== undefined;
    this.workspaceOnly = new Set(options.ownerSettingsOnly?.workspaceOnly ?? []);
    const settings = options.settings;
    this.user = settings
      ? new SnapshotSource(settings, "globalValue")
      : new FileSource(options.userSettingsPath);
    this.workspace = settings
      ? new SnapshotSource(settings, "workspaceValue")
      : new FileSource(path.join(options.cwd, ".vscode", "settings.json"));
  }

  /** The workspace settings that apply to `key`: none for a machine-scoped or user-only key. */
  private workspaceValues(key: string): Record<string, unknown> {
    if (this.ownerOnly || this.userOnly.has(key)) return {};
    const scope = this.manifest.get(key)?.scope;
    return scope === "machine" || scope === "application" ? {} : this.workspace.read();
  }

  /**
   * The value of full key `key`: the fixed value if there is one, else workspace, then user
   * settings, then the manifest default.
   */
  get(key: string): unknown {
    if (this.fixed.has(key)) return this.fixed.get(key);
    if (this.workspaceOnly.has(key)) {
      const workspace = this.workspace.read();
      return Object.hasOwn(workspace, key) ? workspace[key] : this.manifest.get(key)?.default;
    }
    const workspace = this.workspaceValues(key);
    if (Object.hasOwn(workspace, key)) return workspace[key];
    const user = this.user.read();
    if (Object.hasOwn(user, key)) return user[key];
    return this.manifest.get(key)?.default;
  }

  /**
   * The value of full key `key` in each source, as VS Code's `WorkspaceConfiguration.inspect`
   * reports them: the manifest default, the user settings (`globalValue`) and the workspace
   * settings (`workspaceValue`, never set for a machine-scoped key). A source that does not set the
   * key gives undefined. `get` returns the workspace value, else the user value, else the default.
   * A fixed key reports its fixed value as the default and as the user value, and no workspace
   * value: the workspace cannot weaken it, so nothing reads as weakened.
   */
  inspect(key: string): ToggleInspection {
    if (this.fixed.has(key)) {
      const value = this.fixed.get(key);
      return { defaultValue: value, globalValue: value, workspaceValue: undefined };
    }
    if (this.workspaceOnly.has(key)) {
      const workspace = this.workspace.read();
      return {
        defaultValue: this.manifest.get(key)?.default,
        globalValue: undefined,
        workspaceValue: Object.hasOwn(workspace, key) ? workspace[key] : undefined,
      };
    }
    const workspace = this.workspaceValues(key);
    const user = this.user.read();
    return {
      defaultValue: this.manifest.get(key)?.default,
      globalValue: Object.hasOwn(user, key) ? user[key] : undefined,
      workspaceValue: Object.hasOwn(workspace, key) ? workspace[key] : undefined,
    };
  }

  getConfiguration(section?: string): PlatformConfiguration {
    return {
      get: <T>(key: string) => this.get(section ? `${section}.${key}` : key) as T | undefined,
    };
  }
}
