import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  acquireWorkspaceLock,
  caddyfileHasAdminOff,
  checkBuildId,
  checkCaddyAdmin,
  checkMemberOrigins,
  MemberStartRefusal,
  memberPortOrder,
  workspaceLockFileOf,
} from "./member-checks.ts";

const BUILD = "0123456789abcdef0123456789abcdef";
const WS_ID = "0123456789abcdefabcd";
const WRAPPER = [
  "{",
  "\tadmin off",
  "\tpersist_config off",
  "\tdefault_bind 127.0.0.1",
  "\tlog {",
  "\t\tlevel INFO",
  "\t}",
  "}",
  "",
  'import "C:/agent/caddy/pi-studio.caddy"',
].join("\n");

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "member-checks-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("checkBuildId", () => {
  it("passes the same build and refuses another, a missing or an unbuilt one", () => {
    expect(() => checkBuildId(BUILD, BUILD)).not.toThrow();
    for (const [embedded, parent] of [
      [BUILD, "fedcba9876543210fedcba9876543210"],
      ["__PI_STUDIO_BUILD_ID__", BUILD],
      ["__PI_STUDIO_BUILD_ID__", "__PI_STUDIO_BUILD_ID__"],
      ["", ""],
    ]) {
      expect(() => checkBuildId(embedded!, parent!), `${embedded} ${parent}`).toThrow(
        MemberStartRefusal,
      );
    }
  });
});

describe("caddyfileHasAdminOff", () => {
  it("finds admin off directly in the global options block", () => {
    expect(caddyfileHasAdminOff(WRAPPER)).toBe(true);
    expect(caddyfileHasAdminOff(WRAPPER.replace(/\n/g, "\r\n"))).toBe(true);
    expect(
      caddyfileHasAdminOff(
        "# made by the skill\n{\n  persist_config off\n  admin off # no API\n}\n",
      ),
    ).toBe(true);
  });

  it("does not take a file without it, with it elsewhere, or with the API on an address", () => {
    for (const text of [
      "",
      'import "x.caddy"',
      "{\n\tpersist_config off\n}\n",
      "{\n\tadmin localhost:2019\n}\n",
      "{\n\tadmin off {\n\t}\n}\n",
      "{\n\tlog {\n\t\tadmin off\n\t}\n}\n",
      "{\n\t# admin off\n}\n",
      "example.com {\n\tadmin off\n}\n",
      "{\n}\n{\n\tadmin off\n}\n",
    ]) {
      expect(caddyfileHasAdminOff(text), JSON.stringify(text)).toBe(false);
    }
  });
});

describe("checkCaddyAdmin", () => {
  it("passes a wrapper with admin off", () => {
    fs.writeFileSync(path.join(dir, "Caddyfile"), WRAPPER);
    expect(checkCaddyAdmin(dir)).toBeUndefined();
  });

  it("refuses a wrapper without admin off", () => {
    fs.writeFileSync(path.join(dir, "Caddyfile"), "{\n\tpersist_config off\n}\n");
    expect(() => checkCaddyAdmin(dir)).toThrow(MemberStartRefusal);
    expect(() => checkCaddyAdmin(dir)).toThrow(/admin off/);
  });

  it("refuses a wrapper it cannot read", () => {
    fs.mkdirSync(path.join(dir, "Caddyfile"));
    expect(() => checkCaddyAdmin(dir)).toThrow(MemberStartRefusal);
  });

  it("starts without a wrapper, telling the administrator the admin API is theirs to close", () => {
    const notice = checkCaddyAdmin(dir);
    expect(notice).toContain("admin API");
    expect(notice).toContain("admin off");
  });
});

describe("checkMemberOrigins", () => {
  const SETTING = "pi.browserAccess.restricted.origins";

  it("returns the origins", () => {
    expect(
      checkMemberOrigins(["https://pc.example:8444", "http://127.0.0.1:9000"], SETTING),
    ).toEqual(["https://pc.example:8444", "http://127.0.0.1:9000"]);
  });

  it("refuses none, and any entry that is not an http(s) origin, without echoing it", () => {
    for (const value of [
      undefined,
      [],
      "https://pc.example:8444",
      ["https://pc.example:8444/"],
      ["https://pc.example:8444/path"],
      ["ftp://pc.example"],
      ["https://pc.example:8444", 1],
      ["not an origin"],
    ]) {
      let message = "";
      try {
        checkMemberOrigins(value, SETTING);
      } catch (error) {
        expect(error, JSON.stringify(value)).toBeInstanceOf(MemberStartRefusal);
        message = (error as Error).message;
      }
      expect(message, JSON.stringify(value)).toContain(SETTING);
      expect(message).not.toContain("/path");
      expect(message).not.toContain("ftp:");
    }
  });
});

describe("memberPortOrder", () => {
  it("tries the last port first when it is in the range, and the range otherwise", () => {
    expect(memberPortOrder({ base: 8201, count: 3 }, 8202)).toEqual([8202, 8201, 8203]);
    expect(memberPortOrder({ base: 8201, count: 3 }, 9000)).toEqual([8201, 8202, 8203]);
    expect(memberPortOrder({ base: 8201, count: 3 })).toEqual([8201, 8202, 8203]);
  });
});

describe("acquireWorkspaceLock", () => {
  const fast = { waitMs: 300, pollMs: 20 };

  it("takes a free workspace, writes its pid, and removes the file on release", async () => {
    const lock = await acquireWorkspaceLock(dir, WS_ID, { ...fast, pid: 111 });
    const file = workspaceLockFileOf(dir, WS_ID);
    expect(fs.readFileSync(file, "utf8")).toBe("111");
    lock.release();
    expect(fs.existsSync(file)).toBe(false);
  });

  it("refuses a workspace another living process holds, after waiting for it", async () => {
    await acquireWorkspaceLock(dir, WS_ID, { ...fast, pid: 111 });
    const started = Date.now();
    await expect(
      acquireWorkspaceLock(dir, WS_ID, { ...fast, pid: 222, isAlive: () => true }),
    ).rejects.toThrow(/already runs/);
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    expect(fs.readFileSync(workspaceLockFileOf(dir, WS_ID), "utf8")).toBe("111");
  });

  it("takes the workspace once the process that held it ends within the wait", async () => {
    await acquireWorkspaceLock(dir, WS_ID, { ...fast, pid: 111 });
    let alive = true;
    setTimeout(() => (alive = false), 100);
    const lock = await acquireWorkspaceLock(dir, WS_ID, {
      waitMs: 2_000,
      pollMs: 20,
      pid: 222,
      isAlive: () => alive,
    });
    expect(fs.readFileSync(workspaceLockFileOf(dir, WS_ID), "utf8")).toBe("222");
    lock.release();
  });

  it("takes over the lock of a process that is gone", async () => {
    await acquireWorkspaceLock(dir, WS_ID, { ...fast, pid: 111 });
    await acquireWorkspaceLock(dir, WS_ID, { ...fast, pid: 222, isAlive: () => false });
    expect(fs.readFileSync(workspaceLockFileOf(dir, WS_ID), "utf8")).toBe("222");
  });

  it("takes over a lock file that names no process once the wait is over", async () => {
    fs.mkdirSync(path.dirname(workspaceLockFileOf(dir, WS_ID)), { recursive: true });
    fs.writeFileSync(workspaceLockFileOf(dir, WS_ID), "");
    await acquireWorkspaceLock(dir, WS_ID, { ...fast, pid: 222, isAlive: () => true });
    expect(fs.readFileSync(workspaceLockFileOf(dir, WS_ID), "utf8")).toBe("222");
  });

  it("does not remove a lock another process holds now", async () => {
    const lock = await acquireWorkspaceLock(dir, WS_ID, { ...fast, pid: 111 });
    fs.writeFileSync(workspaceLockFileOf(dir, WS_ID), "333");
    lock.release();
    expect(fs.readFileSync(workspaceLockFileOf(dir, WS_ID), "utf8")).toBe("333");
  });

  it("keeps each workspace's lock apart", async () => {
    await acquireWorkspaceLock(dir, WS_ID, { ...fast, pid: 111 });
    await acquireWorkspaceLock(dir, "abcdefabcd0123456789", { ...fast, pid: 222 });
    expect(fs.readFileSync(workspaceLockFileOf(dir, "abcdefabcd0123456789"), "utf8")).toBe("222");
  });
});
