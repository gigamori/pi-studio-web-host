import { describe, expect, it } from "vitest";
import {
  MEMBER_ENV_NAMES,
  MEMBER_ENV_PREFIXES,
  memberEnvKeeps,
} from "pi-studio/src/member-env.ts";
import { KEPT_NAMES, KEPT_PREFIXES, SHARED_ENV_FORCED, sharedEnvKeeps } from "./shared-env.ts";

const sorted = (names: Iterable<string>): string[] => [...names].sort();

describe("the allowlist the extension hands to a Restricted access process", () => {
  it("names the same variables as the launcher keeps", () => {
    expect(
      sorted(MEMBER_ENV_NAMES),
      "pi-studio src/member-env.ts and src/shared-env.ts must list the same names",
    ).toEqual(sorted(KEPT_NAMES));
  });

  it("names the same families of variables as the launcher keeps", () => {
    expect(
      sorted(MEMBER_ENV_PREFIXES),
      "pi-studio src/member-env.ts and src/shared-env.ts must list the same prefixes",
    ).toEqual(sorted(KEPT_PREFIXES));
  });

  it.each(["win32", "linux"] as const)(
    "keeps a variable exactly when the launcher keeps it, on %s",
    (platform) => {
      const names = [
        ...KEPT_NAMES,
        ...MEMBER_ENV_NAMES,
        ...KEPT_PREFIXES.map((prefix) => `${prefix}X`),
        "path",
        "ProgramFiles(x86)",
        "lc_all",
        "=C:",
        "ANTHROPIC_API_KEY",
        "AWS_SECRET_ACCESS_KEY",
        "GITHUB_TOKEN",
        "ELECTRON_RUN_AS_NODE",
        "NODE_OPTIONS",
        "VSCODE_IPC_HOOK",
        "PI_SESSION_DIR",
      ];
      for (const name of names) {
        if (Object.hasOwn(SHARED_ENV_FORCED, name)) continue;
        expect(memberEnvKeeps(name, platform), name).toBe(sharedEnvKeeps(name, platform));
      }
    },
  );
});
