import { describe, expect, it } from "vitest";
import { WriteLocks, type WriteClaim, type WriteLockState } from "./write-lock.ts";

const GRACE = 1000;

function setup(running = new Set<string>()) {
  let now = 0;
  const timers: { at: number; run: () => void; done: boolean }[] = [];
  const changed: [string, WriteLockState][] = [];
  const cancelled: string[] = [];
  const locks = new WriteLocks(GRACE, {
    isRunning: (id) => running.has(id),
    changed: (id, state) => changed.push([id, state]),
    cancelQuestions: (id) => cancelled.push(id),
    now: () => now,
    setTimer: (run, ms) => {
      const timer = { at: now + ms, run, done: false };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => {
      (timer as { done: boolean }).done = true;
    },
  });
  const advance = (ms: number) => {
    now += ms;
    for (const timer of timers) {
      if (!timer.done && timer.at <= now) {
        timer.done = true;
        timer.run();
      }
    }
  };
  return { locks, changed, cancelled, running, advance };
}

const a1: WriteClaim = { connection: "c1", user: "alice", token: "tab-a1-token-0001" };
const a1again: WriteClaim = { connection: "c3", user: "alice", token: "tab-a1-token-0001" };
const a2: WriteClaim = { connection: "c2", user: "alice", token: "tab-a2-token-0002" };
const b1: WriteClaim = { connection: "c4", user: "bob", token: "tab-b1-token-0003" };
const bWithA1Token: WriteClaim = { connection: "c5", user: "bob", token: "tab-a1-token-0001" };

describe("WriteLocks: the events of a session's write lock", () => {
  it("free: the connection that opens the session takes it", () => {
    const t = setup();
    expect(t.locks.claim("s", a1)).toBe("took");
    expect(t.locks.state("s")).toEqual({
      kind: "held",
      connection: "c1",
      user: "alice",
      token: a1.token,
    });
    expect(t.locks.writer("s")).toBe("c1");
  });

  it("held by another connection: an opening connection is a viewer, also the same member's other tab", () => {
    const t = setup();
    t.locks.claim("s", a1);
    expect(t.locks.claim("s", a2)).toBe("viewer");
    expect(t.locks.claim("s", b1)).toBe("viewer");
    expect(t.locks.writer("s")).toBe("c1");
    expect(t.locks.writerUser("s")).toBe("alice");
  });

  it("held: the writer claiming again keeps it and nothing changes", () => {
    const t = setup();
    t.locks.claim("s", a1);
    const before = t.changed.length;
    expect(t.locks.claim("s", a1)).toBe("took");
    expect(t.changed.length).toBe(before);
  });

  it("writer's connection drops: grace until now plus the grace period; questions are kept", () => {
    const t = setup();
    t.locks.claim("s", a1);
    t.locks.drop("s", "c1");
    expect(t.locks.state("s")).toEqual({
      kind: "grace",
      user: "alice",
      token: a1.token,
      until: GRACE,
    });
    expect(t.locks.writer("s")).toBeUndefined();
    expect(t.locks.writerUser("s")).toBe("alice");
    expect(t.cancelled).toEqual([]);
  });

  it("grace: the same member with the same token takes it back", () => {
    const t = setup();
    t.locks.claim("s", a1);
    t.locks.drop("s", "c1");
    t.advance(GRACE - 1);
    expect(t.locks.claim("s", a1again)).toBe("retook");
    expect(t.locks.writer("s")).toBe("c3");
    t.advance(10);
    expect(t.locks.writer("s")).toBe("c3");
    expect(t.cancelled).toEqual([]);
  });

  it("grace: another tab of the same member, another member, or another member with the token is a viewer", () => {
    const t = setup();
    t.locks.claim("s", a1);
    t.locks.drop("s", "c1");
    expect(t.locks.claim("s", a2)).toBe("viewer");
    expect(t.locks.claim("s", b1)).toBe("viewer");
    expect(t.locks.claim("s", bWithA1Token)).toBe("viewer");
    expect(t.locks.state("s").kind).toBe("grace");
  });

  it("grace ends with no run: free, and the pending questions are cancelled", () => {
    const t = setup();
    t.locks.claim("s", a1);
    t.locks.drop("s", "c1");
    t.advance(GRACE);
    expect(t.locks.state("s")).toEqual({ kind: "free" });
    expect(t.cancelled).toEqual(["s"]);
    expect(t.locks.claim("s", b1)).toBe("took");
  });

  it("grace ends while the run goes on: a run with no writer, and the questions are cancelled", () => {
    const t = setup(new Set(["s"]));
    t.locks.claim("s", a1);
    t.locks.drop("s", "c1");
    t.advance(GRACE);
    expect(t.locks.state("s")).toEqual({ kind: "running", user: "alice" });
    expect(t.cancelled).toEqual(["s"]);
  });

  it("the writer leaves with no run: free, questions cancelled", () => {
    const t = setup();
    t.locks.claim("s", a1);
    t.locks.leave("s", "c1");
    expect(t.locks.state("s")).toEqual({ kind: "free" });
    expect(t.cancelled).toEqual(["s"]);
  });

  it("the writer leaves while it runs: a run with no writer that only its member takes", () => {
    const t = setup(new Set(["s"]));
    t.locks.claim("s", a1);
    t.locks.leave("s", "c1");
    expect(t.locks.state("s")).toEqual({ kind: "running", user: "alice" });
    expect(t.locks.claim("s", b1)).toBe("viewer");
    expect(t.locks.claim("s", a2)).toBe("took");
    expect(t.locks.writer("s")).toBe("c2");
  });

  it("a connection that is not the writer leaving or dropping changes nothing", () => {
    const t = setup();
    t.locks.claim("s", a1);
    t.locks.claim("s", b1);
    t.locks.leave("s", "c4");
    t.locks.drop("s", "c4");
    expect(t.locks.writer("s")).toBe("c1");
    expect(t.cancelled).toEqual([]);
  });

  it("the run ends with no writer: free, told to the viewers, and nobody takes it by itself", () => {
    const t = setup(new Set(["s"]));
    t.locks.claim("s", a1);
    t.locks.leave("s", "c1");
    t.running.delete("s");
    t.locks.runEnded("s");
    expect(t.locks.state("s")).toEqual({ kind: "free" });
    expect(t.changed.at(-1)).toEqual(["s", { kind: "free" }]);
  });

  it("the run's end leaves a held or grace lock as it is", () => {
    const t = setup();
    t.locks.claim("s", a1);
    t.locks.runEnded("s");
    expect(t.locks.writer("s")).toBe("c1");
    t.locks.drop("s", "c1");
    t.locks.runEnded("s");
    expect(t.locks.state("s").kind).toBe("grace");
  });

  it("retry: free is taken by the first claim handled, the second is a viewer", () => {
    const t = setup();
    t.locks.claim("s", a1);
    t.locks.claim("s", b1);
    t.locks.claim("s", a2);
    t.locks.leave("s", "c1");
    expect(t.locks.canTake("s", b1)).toBe(true);
    expect(t.locks.claim("s", b1)).toBe("took");
    expect(t.locks.claim("s", a2)).toBe("viewer");
    expect(t.locks.writerUser("s")).toBe("bob");
  });

  it("a stop forgets every lock and timer", () => {
    const t = setup();
    t.locks.claim("s", a1);
    t.locks.drop("s", "c1");
    t.locks.claim("u", b1);
    t.locks.clear();
    t.advance(GRACE);
    expect(t.locks.state("s")).toEqual({ kind: "free" });
    expect(t.locks.state("u")).toEqual({ kind: "free" });
    expect(t.cancelled).toEqual([]);
  });

  it("keeps the locks of two sessions apart", () => {
    const t = setup();
    t.locks.claim("s", a1);
    expect(t.locks.claim("u", b1)).toBe("took");
    expect(t.locks.writer("s")).toBe("c1");
    expect(t.locks.writer("u")).toBe("c4");
  });
});
