import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import {
  AUDIT_GENESIS,
  auditDateOf,
  auditLineHash,
  AuditLog,
  auditTimeOf,
  readAuditTail,
  type AuditWriteState,
} from "./audit.ts";

const require = createRequire(import.meta.url);
const { verifyAuditDir } = require("../scripts/verify-audit.cjs") as {
  verifyAuditDir: (
    dir: string,
  ) => { ok: true; lines: number } | { ok: false; file: string; line: number; problem: string };
};

const WS = "0123456789abcdefabcd";

function linesOf(file: string): Record<string, unknown>[] {
  return fs
    .readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("the audit", () => {
  let dir: string;
  let clock: Date;
  const states: [AuditWriteState, string | undefined][] = [];

  function log(options: { run?: string; append?: (file: string, text: string) => void } = {}) {
    return new AuditLog({
      dir,
      workspaceId: WS,
      runId: options.run ?? "run-1",
      now: () => clock,
      ...(options.append ? { append: options.append } : {}),
      stateChanged: (state, code) => states.push([state, code]),
    });
  }

  beforeEach(() => {
    dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "audit-")), "out");
    clock = new Date(2026, 11, 16, 15, 0, 0, 5);
    states.length = 0;
  });

  afterEach(() => {
    for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      fs.chmodSync(path.join(dir, name), 0o644);
    }
    fs.rmSync(path.dirname(dir), { recursive: true, force: true });
  });

  it("writes one line per operation with every field, numbered and chained from the genesis", () => {
    const audit = log();
    expect(audit.open()).toEqual({ hash: AUDIT_GENESIS, seq: 0 });
    expect(
      audit.record({
        op: "send",
        connection: "c-1",
        user: "alice",
        origin: "https://members.example",
        session: "s-1",
        detail: { mode: "steer" },
      }),
    ).toBe(true);
    expect(audit.record({ op: "abort", result: "refused", reason: "viewer", user: "bob" })).toBe(
      true,
    );
    const file = path.join(dir, `${auditDateOf(clock)}.jsonl`);
    const raw = fs.readFileSync(file, "utf8");
    expect(raw.endsWith("\n")).toBe(true);
    expect(raw.includes("\r")).toBe(false);
    const [first, second] = raw.slice(0, -1).split("\n");
    expect(JSON.parse(first!)).toEqual({
      time: auditTimeOf(clock),
      seq: 1,
      workspace: WS,
      run: "run-1",
      connection: "c-1",
      user: "alice",
      origin: "https://members.example",
      session: "s-1",
      op: "send",
      result: "ok",
      reason: null,
      detail: { mode: "steer" },
      prev: AUDIT_GENESIS,
    });
    expect(Object.keys(JSON.parse(second!))).toEqual(Object.keys(JSON.parse(first!)));
    expect(JSON.parse(second!)).toMatchObject({
      seq: 2,
      connection: null,
      session: null,
      result: "refused",
      reason: "viewer",
      prev: auditLineHash(first!),
    });
    expect(verifyAuditDir(dir)).toEqual({ ok: true, lines: 2 });
  });

  it("writes the time with the local offset", () => {
    expect(auditTimeOf(clock)).toMatch(/^2026-12-16T15:00:00\.005[+-]\d{2}:\d{2}$/);
    expect(auditDateOf(clock)).toBe("2026-12-16");
  });

  it("starts a new day's file from the last line of the day before", () => {
    const audit = log();
    audit.open();
    audit.record({ op: "host_start" });
    clock = new Date(2026, 11, 17, 0, 0, 1);
    audit.record({ op: "connection_open" });
    const day1 = linesOf(path.join(dir, "2026-12-16.jsonl"));
    const day2 = linesOf(path.join(dir, "2026-12-17.jsonl"));
    expect(day1).toHaveLength(1);
    expect(day2).toHaveLength(1);
    const lastOfDay1 = fs.readFileSync(path.join(dir, "2026-12-16.jsonl"), "utf8").trimEnd();
    expect(day2[0]).toMatchObject({ seq: 2, prev: auditLineHash(lastOfDay1) });
    expect(verifyAuditDir(dir)).toEqual({ ok: true, lines: 2 });
  });

  it("goes on from the last line on disk in the next run", () => {
    const first = log({ run: "run-1" });
    first.open();
    first.record({ op: "host_start" });
    first.record({ op: "host_stop" });
    const tail = log({ run: "run-2" }).open();
    expect(tail).toMatchObject({ seq: 2, op: "host_stop", run: "run-1" });
    const second = log({ run: "run-2" });
    second.open();
    second.record({ op: "host_start" });
    expect(verifyAuditDir(dir)).toEqual({ ok: true, lines: 3 });
    expect(readAuditTail(dir)).toMatchObject({ seq: 3, op: "host_start", run: "run-2" });
  });

  it("is found broken when a line in the middle is changed or removed", () => {
    const audit = log();
    audit.open();
    for (let i = 0; i < 4; i++) audit.record({ op: "send", session: `s-${i}` });
    const file = path.join(dir, `${auditDateOf(clock)}.jsonl`);
    const original = fs.readFileSync(file, "utf8");
    fs.writeFileSync(file, original.replace('"session":"s-1"', '"session":"s-9"'));
    expect(verifyAuditDir(dir)).toMatchObject({ ok: false, line: 3 });
    const lines = original.split("\n");
    fs.writeFileSync(file, [...lines.slice(0, 1), ...lines.slice(2)].join("\n"));
    expect(verifyAuditDir(dir)).toMatchObject({ ok: false, line: 2 });
    fs.writeFileSync(file, original);
    expect(verifyAuditDir(dir)).toEqual({ ok: true, lines: 4 });
  });

  it("numbers lines written one after another without a gap", () => {
    const audit = log();
    audit.open();
    for (let i = 0; i < 200; i++) expect(audit.record({ op: "lock" })).toBe(true);
    const seqs = linesOf(path.join(dir, `${auditDateOf(clock)}.jsonl`)).map((l) => l.seq);
    expect(seqs).toEqual(Array.from({ length: 200 }, (_, i) => i + 1));
    expect(verifyAuditDir(dir)).toEqual({ ok: true, lines: 200 });
  });

  it("says it cannot write, writes nothing later for what failed, and writes again once it can", () => {
    let broken = true;
    const audit = log({
      append: (file, text) => {
        if (broken) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
        fs.appendFileSync(file, text);
      },
    });
    audit.open();
    expect(audit.record({ op: "send" })).toBe(false);
    expect(audit.state).toBe("failing");
    expect(audit.record({ op: "abort" })).toBe(false);
    expect(states).toEqual([["failing", "ENOSPC"]]);
    broken = false;
    expect(audit.record({ op: "connection_open" })).toBe(true);
    expect(audit.state).toBe("ok");
    expect(states).toEqual([
      ["failing", "ENOSPC"],
      ["ok", undefined],
    ]);
    const lines = linesOf(path.join(dir, `${auditDateOf(clock)}.jsonl`));
    expect(lines.map((l) => l.op)).toEqual(["connection_open"]);
    expect(verifyAuditDir(dir)).toEqual({ ok: true, lines: 1 });
  });

  it("fails while its file is read-only and recovers when it is writable again", () => {
    const audit = log();
    audit.open();
    expect(audit.record({ op: "host_start" })).toBe(true);
    const file = path.join(dir, `${auditDateOf(clock)}.jsonl`);
    fs.chmodSync(file, 0o444);
    expect(audit.record({ op: "send" })).toBe(false);
    expect(audit.state).toBe("failing");
    fs.chmodSync(file, 0o644);
    expect(audit.record({ op: "abort" })).toBe(true);
    expect(linesOf(file).map((l) => l.op)).toEqual(["host_start", "abort"]);
    expect(verifyAuditDir(dir)).toEqual({ ok: true, lines: 2 });
  });

  it("refuses to start on a file whose end is not a whole line of the audit, and stays failing", () => {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "2026-12-15.jsonl");
    fs.writeFileSync(file, '{"seq":1,"op":"host_start"}\n{"seq":2,"op":"se');
    expect(() => log().open()).toThrow(/whole line/);
    fs.writeFileSync(file, "not json\n");
    expect(() => log().open()).toThrow(/not JSON/);
    fs.writeFileSync(file, '{"op":"host_start"}\n');
    expect(() => log().open()).toThrow(/line number/);
    const audit = log();
    expect(audit.record({ op: "send" })).toBe(false);
    expect(audit.state).toBe("failing");
    expect(states).toEqual([["failing", "EAUDITBROKEN"]]);
  });

  it("refuses to start when the directory cannot be made", () => {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.writeFileSync(dir, "a file where the directory goes");
    expect(() => log().open()).toThrow();
    fs.rmSync(dir);
  });
});
