#!/usr/bin/env node
// verify-audit.cjs — check the hash chain of a Restricted access audit directory. A test tool of
// this repository; it is not shipped.
//
//   node scripts/verify-audit.cjs <audit dir>
//
// Reads every `<YYYY-MM-DD>.jsonl` of the directory in the order of their names, and checks that
// each file ends with a whole line, each line is JSON, its `seq` is the one before plus 1 (the first
// line 1), and its `prev` is the SHA-256 (lowercase hex) of the line before it, as its UTF-8 bytes
// without the line end (the first line: 64 zeros). Prints the number of lines and exits 0, or
// prints the first line that breaks the chain and exits 1. Lines cut off at the end of the last file
// cannot be found this way.

"use strict";

const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const GENESIS = "0".repeat(64);
const FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

/** { ok: true, lines } or { ok: false, file, line, problem } for the first break. */
function verifyAuditDir(dir) {
  const files = fs
    .readdirSync(dir)
    .filter((name) => FILE.test(name))
    .sort();
  let prev = GENESIS;
  let seq = 0;
  let lines = 0;
  for (const name of files) {
    const text = fs.readFileSync(path.join(dir, name), "utf8");
    if (text === "") continue;
    if (!text.endsWith("\n")) {
      return { ok: false, file: name, line: 0, problem: "the file does not end with a whole line" };
    }
    const fileLines = text.slice(0, -1).split("\n");
    for (let i = 0; i < fileLines.length; i++) {
      const line = fileLines[i];
      const at = { file: name, line: i + 1 };
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        return { ok: false, ...at, problem: "not JSON" };
      }
      if (parsed.seq !== seq + 1) {
        return { ok: false, ...at, problem: `seq is ${parsed.seq}, not ${seq + 1}` };
      }
      if (parsed.prev !== prev) {
        return { ok: false, ...at, problem: "prev is not the hash of the line before" };
      }
      prev = createHash("sha256").update(line, "utf8").digest("hex");
      seq = parsed.seq;
      lines++;
    }
  }
  return { ok: true, lines };
}

module.exports = { verifyAuditDir };

if (require.main === module) {
  const dir = process.argv[2];
  if (!dir) {
    console.error("usage: node scripts/verify-audit.cjs <audit dir>");
    process.exit(2);
  }
  const result = verifyAuditDir(dir);
  if (result.ok) {
    console.log(`ok: ${result.lines} lines`);
  } else {
    console.log(`broken: ${result.file} line ${result.line}: ${result.problem}`);
    process.exit(1);
  }
}
