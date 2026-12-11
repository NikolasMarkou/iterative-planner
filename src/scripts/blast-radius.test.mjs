#!/usr/bin/env node
// Tests for blast-radius.mjs.
// Run: node --test src/scripts/blast-radius.test.mjs
// Requires: Node.js 18+

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, chmodSync, symlinkSync } from "fs";
import { join, resolve } from "path";
import { spawnSync } from "child_process";
import { tmpdir } from "os";
import { randomBytes } from "crypto";

const SCRIPT = resolve(import.meta.dirname, "blast-radius.mjs");

function makeTempDir() {
  const name = `radius-test-${randomBytes(4).toString("hex")}`;
  const dir = join(tmpdir(), name);
  mkdirSync(dir, { recursive: true });
  // initialize as git repo
  spawnSync("git", ["init", "-q"], { cwd: dir });
  spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-qm", "init"], { cwd: dir });
  return dir;
}

function removeTempDir(dir) {
  try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

function run(cwd, ...args) {
  const r = spawnSync("node", [SCRIPT, ...args], { cwd, encoding: "utf-8", timeout: 5000 });
  return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", exitCode: r.status ?? 1 };
}

function git(cwd, ...a) {
  return spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd, encoding: "utf-8" });
}
function commitAll(cwd, msg = "c") { git(cwd, "add", "-A"); git(cwd, "commit", "-qm", msg); }
/** A temp dir that is NOT a git repo. */
function makeNonGitDir() {
  const dir = join(tmpdir(), `radius-nogit-${randomBytes(4).toString("hex")}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

// --- defect #2 observability harness -----------------------------------------
// The script is a CLI (no isEntryPoint guard, no exported functions), so the only
// way to observe WHICH subprocess it spawned is to intercept the spawn. It resolves
// `git` / `grep` through PATH, so a shim bin dir prepended to PATH gives us the real
// argv without adding a mocking dependency.
//   - the `grep` shim logs its argv (one call per line), then execs the real grep;
//   - the optional `git` shim makes ONLY `git grep` fail with status 128 (a genuine
//     git error — verified live: not-a-repo and bad-regex both exit 128, while a
//     legitimate zero-match exits 1), passing every other git subcommand through.
// POSIX-only (sh shebang + exec bit), hence the win32 skip on the tests that use a shim.
// POSIX_ONLY is passed to each `it`, never to a `describe`: a skipped describe hides its
// child tests from every counter, so the Windows pass+skipped count would stop matching TEST_COUNT.
// check-test-count.test.mjs holds the one guard that enforces this in every test file.
const POSIX_ONLY = { skip: process.platform === "win32" ? "POSIX sh shims" : false };

function which(cmd) {
  return spawnSync("sh", ["-c", `command -v ${cmd}`], { encoding: "utf-8" }).stdout.trim();
}

function makeShimDir({ failGitGrep = false, failRevParseToplevel = false } = {}) {
  const dir = join(tmpdir(), `radius-shim-${randomBytes(4).toString("hex")}`);
  mkdirSync(dir, { recursive: true });
  const log = join(dir, "grep-argv.log");
  const realGrep = which("grep");
  const realGit = which("git");

  const grepShim = `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nexec '${realGrep}' "$@"\n`;
  writeFileSync(join(dir, "grep"), grepShim);
  chmodSync(join(dir, "grep"), 0o755);

  if (failGitGrep) {
    const gitShim = `#!/bin/sh\nif [ "$1" = "grep" ]; then exit 128; fi\nexec '${realGit}' "$@"\n`;
    writeFileSync(join(dir, "git"), gitShim);
    chmodSync(join(dir, "git"), 0o755);
  }
  if (failRevParseToplevel) {
    // Fail ONLY `git rev-parse --show-toplevel` (the F1 root derivation);
    // `rev-parse --is-inside-work-tree` and every other subcommand pass through,
    // so isGitRepo() still succeeds and the script must fall back to the CWD frame.
    const gitShim = `#!/bin/sh\nif [ "$1" = "rev-parse" ] && [ "$2" = "--show-toplevel" ]; then exit 128; fi\nexec '${realGit}' "$@"\n`;
    writeFileSync(join(dir, "git"), gitShim);
    chmodSync(join(dir, "git"), 0o755);
  }
  return { dir, log };
}

/** grep invocations recorded by the shim (empty array = grep was never spawned). */
function grepCalls(log) {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf-8").split("\n").filter((l) => l.trim().length > 0);
}

/** run() with the shim dir prepended to PATH. */
function runShimmed(cwd, shimDir, ...args) {
  const r = spawnSync("node", [SCRIPT, ...args], {
    cwd, encoding: "utf-8", timeout: 5000,
    env: { ...process.env, PATH: `${shimDir}:${process.env.PATH}` },
  });
  return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", exitCode: r.status ?? 1 };
}

describe("blast-radius.mjs — D-003: spawnSync argv shape prevents shell injection (OBS-002)", () => {
  // Injection happens in `git diff ... -- "${repoRel}"` and similar — the
  // filename is interpolated into the shell argv BEFORE the file-existence
  // check (see blast-radius.mjs `if (!existsSync(filePath)) { tryExec(...) }`).
  // So the file does NOT need to exist on disk to trip the injection — only
  // the argv string handling matters.
  it("filename containing $() must not execute via shell expansion", () => {
    const cwd = makeTempDir();
    try {
      const sentinel = join(tmpdir(), `radius_pwn_${randomBytes(6).toString("hex")}`);
      assert.ok(!existsSync(sentinel), "sentinel must not exist pre-run");

      const badName = `x$(touch ${sentinel}).js`;
      const r = run(cwd, badName, "--verbose");

      assert.equal(r.exitCode, 0, `blast-radius must always exit 0; got ${r.exitCode}`);
      assert.ok(!existsSync(sentinel),
        `shell injection: ${sentinel} was created — argv must never reach a shell. stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    } finally {
      removeTempDir(cwd);
    }
  });

  it("filename containing backticks must not execute via shell expansion", () => {
    const cwd = makeTempDir();
    try {
      const sentinel = join(tmpdir(), `radius_tic_${randomBytes(6).toString("hex")}`);
      assert.ok(!existsSync(sentinel), "sentinel must not exist pre-run");

      const badName = "x`touch " + sentinel + "`.js";
      const r = run(cwd, badName, "--verbose");
      assert.equal(r.exitCode, 0, `blast-radius must always exit 0; got ${r.exitCode}`);
      assert.ok(!existsSync(sentinel),
        `shell injection (backtick): ${sentinel} was created. stdout:\n${r.stdout}`);
    } finally {
      removeTempDir(cwd);
    }
  });

  it("clean filename produces normal radius output (regression)", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "clean.js"), "var x = 1;\n");
      spawnSync("git", ["add", "-A"], { cwd });
      spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "add"], { cwd });
      const r = run(cwd, "clean.js", "--verbose");
      assert.equal(r.exitCode, 0);
      assert.ok(/^radius:(LOW|MED|HIGH|UNKNOWN)\b/.test(r.stdout.trim()),
        `expected radius:TIER format, got:\n${r.stdout}`);
    } finally {
      removeTempDir(cwd);
    }
  });
});

// H2 — the UNKNOWN exit paths were entirely untested. Each must exit 0 and
// emit the documented reason token.
describe("blast-radius.mjs — H2: UNKNOWN exit paths", () => {
  it("no file arg → UNKNOWN(no-file-arg)", () => {
    const cwd = makeTempDir();
    try {
      const r = run(cwd);
      assert.equal(r.exitCode, 0);
      assert.match(r.stdout.trim(), /^radius:UNKNOWN\(no-file-arg\)$/);
    } finally { removeTempDir(cwd); }
  });

  it("outside a git repo → UNKNOWN(no-git)", () => {
    const dir = makeNonGitDir();
    try {
      writeFileSync(join(dir, "f.js"), "x\n");
      const r = run(dir, "f.js");
      assert.equal(r.exitCode, 0);
      assert.match(r.stdout.trim(), /^radius:UNKNOWN\(no-git\)$/);
    } finally { removeTempDir(dir); }
  });

  it("directory argument → UNKNOWN(is-directory)", () => {
    const cwd = makeTempDir();
    try {
      mkdirSync(join(cwd, "subdir"));
      const r = run(cwd, "subdir");
      assert.equal(r.exitCode, 0);
      assert.match(r.stdout.trim(), /^radius:UNKNOWN\(is-directory\)$/);
    } finally { removeTempDir(cwd); }
  });

  it("nonexistent untracked file → UNKNOWN(not-tracked)", () => {
    const cwd = makeTempDir();
    try {
      const r = run(cwd, "ghost.js");
      assert.equal(r.exitCode, 0);
      assert.match(r.stdout.trim(), /^radius:UNKNOWN\(not-tracked\)$/);
    } finally { removeTempDir(cwd); }
  });
});

// H2 — the --json mode is consumed by the orchestrator but was tested nowhere.
describe("blast-radius.mjs — H2: --json output", () => {
  it("clean tracked file emits the full JSON schema", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "clean.js"), "var x = 1;\n");
      commitAll(cwd);
      const r = run(cwd, "clean.js", "--json");
      assert.equal(r.exitCode, 0);
      const obj = JSON.parse(r.stdout.trim());
      assert.ok(["LOW", "MED", "HIGH"].includes(obj.tier), `tier: ${obj.tier}`);
      assert.equal(typeof obj.score, "number");
      assert.equal(obj.file, "clean.js");
      for (const k of ["loc", "deps", "shared", "api", "tests", "hist"]) {
        assert.ok(obj.signals[k], `signals.${k} present`);
        assert.equal(typeof obj.signals[k].score, "number", `signals.${k}.score numeric`);
      }
    } finally { removeTempDir(cwd); }
  });

  it("UNKNOWN path emits JSON with tier+reason+file", () => {
    const dir = makeNonGitDir();
    try {
      writeFileSync(join(dir, "f.js"), "x\n");
      const r = run(dir, "f.js", "--json");
      assert.equal(r.exitCode, 0);
      const o = JSON.parse(r.stdout.trim());
      assert.equal(o.tier, "UNKNOWN");
      assert.equal(o.reason, "no-git");
      assert.equal(o.file, "f.js");
    } finally { removeTempDir(dir); }
  });
});

// H2 — individual signal scoring was untested (a broken signal would return a
// wrong tier silently). Assert per-signal scores via the --json breakdown.
describe("blast-radius.mjs — H2: signal scoring", () => {
  it("shared-path file (lib/) scores shared=2", () => {
    const cwd = makeTempDir();
    try {
      mkdirSync(join(cwd, "lib"));
      writeFileSync(join(cwd, "lib", "thing.js"), "var a = 1;\n");
      commitAll(cwd);
      const r = run(cwd, join("lib", "thing.js"), "--json");
      const o = JSON.parse(r.stdout.trim());
      assert.equal(o.signals.shared.score, 2, JSON.stringify(o.signals.shared));
      assert.equal(o.signals.shared.match, true);
    } finally { removeTempDir(cwd); }
  });

  it("non-shared path scores shared=0", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "app.js"), "var a = 1;\n");
      commitAll(cwd);
      const r = run(cwd, "app.js", "--json");
      assert.equal(JSON.parse(r.stdout.trim()).signals.shared.score, 0);
    } finally { removeTempDir(cwd); }
  });

  it("added `export` line scores api=2", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "mod.js"), "var a = 1;\n");
      commitAll(cwd);
      writeFileSync(join(cwd, "mod.js"), "var a = 1;\nexport function foo() {}\n"); // unstaged
      const r = run(cwd, "mod.js", "--json");
      const o = JSON.parse(r.stdout.trim());
      assert.equal(o.signals.api.score, 2, JSON.stringify(o.signals.api));
      assert.ok(o.signals.api.hits >= 1);
    } finally { removeTempDir(cwd); }
  });

  it("an upper-case extension (UP.JS, untracked) still earns the public-API signal", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "UP.JS"), "export const up = 1;\n");
      const r = run(cwd, "UP.JS", "--json");
      const o = JSON.parse(r.stdout.trim());
      assert.equal(o.signals.api.score, 2, JSON.stringify(o.signals.api));
    } finally { removeTempDir(cwd); }
  });

  it("LOC churn > 20 lines scores loc >= 1", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "big.js"), "x\n");
      commitAll(cwd);
      const added = Array.from({ length: 30 }, (_, i) => `line${i}`).join("\n");
      writeFileSync(join(cwd, "big.js"), "x\n" + added + "\n"); // unstaged
      const r = run(cwd, "big.js", "--json");
      const o = JSON.parse(r.stdout.trim());
      assert.ok(o.signals.loc.score >= 1, `expected loc>=1, got ${JSON.stringify(o.signals.loc)}`);
      assert.ok(o.signals.loc.added >= 20);
    } finally { removeTempDir(cwd); }
  });

  it("--verbose appends the per-signal breakdown", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "v.js"), "x\n");
      commitAll(cwd);
      const r = run(cwd, "v.js", "--verbose");
      assert.equal(r.exitCode, 0);
      for (const sig of [/loc=\d+/, /deps=\d+/, /shared=\d+/, /api=\d+/, /tests=/, /hist=\d+/]) {
        assert.match(r.stdout, sig);
      }
    } finally { removeTempDir(cwd); }
  });
});

// #9 — the tier mapping (blast-radius.mjs:263 `score <= 2 ? "LOW" : score <= 5
// ? "MED" : "HIGH"`) and the deps/tests signals were untested: a scoring
// regression could feed the executor a wrong tier and bypass blast-radius
// review. The tier mapping is an inline ternary (not an importable function),
// so each boundary is exercised by composing signals whose total score lands
// exactly on the boundary, then asserting the `tier` field via --json.
//
// Boundary thresholds confirmed from source: LOW for score <= 2, MED for
// 3 <= score <= 5, HIGH for score >= 6. Boundary scores tested: 2->LOW (upper
// edge of LOW), 3->MED (lower edge of MED), 5->MED (upper edge of MED),
// 6->HIGH (lower edge of HIGH). Signal building blocks used (all deterministic
// in an isolated temp repo with no plans/ dir, so loc=0 and hist=0):
//   shared = 2  when the file path is under lib/ (sharedPath)
//   api    = 2  when the working-tree diff adds an `export` line (publicApiTouch)
//   deps   = 1  when 1..5 other files import the file's basename (reverseDeps)
describe("blast-radius.mjs — #9: tier-boundary mapping (LOW<=2, MED 3-5, HIGH>=6)", () => {
  it("score 2 -> LOW (upper edge of LOW): api=2 alone", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "mod.js"), "var a=1;\n");
      commitAll(cwd);
      writeFileSync(join(cwd, "mod.js"), "var a=1;\nexport function foo(){}\n"); // unstaged: api=2
      const o = JSON.parse(run(cwd, "mod.js", "--json").stdout.trim());
      assert.equal(o.score, 2, JSON.stringify(o.signals));
      assert.equal(o.tier, "LOW", JSON.stringify(o));
    } finally { removeTempDir(cwd); }
  });

  it("score 3 -> MED (lower edge of MED): shared=2 + deps=1", () => {
    const cwd = makeTempDir();
    try {
      mkdirSync(join(cwd, "lib"));
      writeFileSync(join(cwd, "lib", "a.js"), "export const a=1;\n"); // shared=2 (lib/)
      writeFileSync(join(cwd, "one.js"), 'import { a } from "./lib/a.js";\n'); // deps=1
      commitAll(cwd);
      const o = JSON.parse(run(cwd, join("lib", "a.js"), "--json").stdout.trim());
      assert.equal(o.signals.shared.score, 2);
      assert.equal(o.signals.deps.score, 1, JSON.stringify(o.signals.deps));
      assert.equal(o.score, 3, JSON.stringify(o.signals));
      assert.equal(o.tier, "MED", JSON.stringify(o));
    } finally { removeTempDir(cwd); }
  });

  it("score 5 -> MED (upper edge of MED): shared=2 + api=2 + deps=1", () => {
    const cwd = makeTempDir();
    try {
      mkdirSync(join(cwd, "lib"));
      writeFileSync(join(cwd, "lib", "b.js"), "export const b=1;\n");
      writeFileSync(join(cwd, "oneb.js"), 'import { b } from "./lib/b.js";\n'); // deps=1
      commitAll(cwd);
      writeFileSync(join(cwd, "lib", "b.js"), "export const b=1;\nexport function f(){}\n"); // api=2 (unstaged)
      const o = JSON.parse(run(cwd, join("lib", "b.js"), "--json").stdout.trim());
      assert.equal(o.signals.shared.score, 2);
      assert.equal(o.signals.api.score, 2);
      assert.equal(o.signals.deps.score, 1, JSON.stringify(o.signals.deps));
      assert.equal(o.score, 5, JSON.stringify(o.signals));
      assert.equal(o.tier, "MED", JSON.stringify(o));
    } finally { removeTempDir(cwd); }
  });

  it("score 6 -> HIGH (lower edge of HIGH): shared=2 + api=2 + deps=2", () => {
    const cwd = makeTempDir();
    try {
      mkdirSync(join(cwd, "lib"));
      writeFileSync(join(cwd, "lib", "core.js"), "export const c=1;\n");
      for (let i = 1; i <= 6; i++) {
        writeFileSync(join(cwd, `u${i}.js`), 'import { c } from "./lib/core.js";\n'); // 6 importers -> deps=2
      }
      commitAll(cwd);
      writeFileSync(join(cwd, "lib", "core.js"), "export const c=1;\nexport function more(){}\n"); // api=2
      const o = JSON.parse(run(cwd, join("lib", "core.js"), "--json").stdout.trim());
      assert.equal(o.signals.deps.score, 2, JSON.stringify(o.signals.deps)); // count 6 in [6,20]
      assert.equal(o.score, 6, JSON.stringify(o.signals));
      assert.equal(o.tier, "HIGH", JSON.stringify(o));
    } finally { removeTempDir(cwd); }
  });
});

// #9 — deps (reverseDeps) and tests (testDelta) signal contributions were
// untested. Assert each contributes its expected non-zero score via --json on
// the minimal fixture that triggers it.
describe("blast-radius.mjs — #9: deps + tests signal contributions", () => {
  it("deps signal: a single importer contributes deps.score=1 (count=1)", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "dep.js"), "export const x=1;\n");
      writeFileSync(join(cwd, "user.js"), 'import { x } from "./dep.js";\n');
      commitAll(cwd);
      const o = JSON.parse(run(cwd, "dep.js", "--json").stdout.trim());
      assert.equal(o.signals.deps.count, 1, JSON.stringify(o.signals.deps));
      assert.equal(o.signals.deps.score, 1, JSON.stringify(o.signals.deps));
    } finally { removeTempDir(cwd); }
  });

  it("deps signal: require(\"./lib/foo.js\") and export { a } from \"./lib/foo.js\" both count (explicit extension)", () => {
    const cwd = makeTempDir();
    try {
      mkdirSync(join(cwd, "lib"));
      writeFileSync(join(cwd, "lib", "foo.js"), "exports.a = 1;\n");
      writeFileSync(join(cwd, "c.js"), 'const f = require("./lib/foo.js");\n');
      writeFileSync(join(cwd, "r.js"), 'export { a } from "./lib/foo.js";\n');
      commitAll(cwd);
      const o = JSON.parse(run(cwd, "lib/foo.js", "--json").stdout.trim());
      assert.equal(o.signals.deps.count, 2, JSON.stringify(o.signals.deps));
    } finally { removeTempDir(cwd); }
  });

  it("deps signal: a name that is only a substring of another word is not an importer (a.js vs ./bar, config.js vs ./configuration)", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "a.js"), "export const a = 1;\n");
      writeFileSync(join(cwd, "config.js"), "export const c = 1;\n");
      writeFileSync(join(cwd, "u1.js"), 'import { data } from "./bar";\n');
      writeFileSync(join(cwd, "u2.js"), 'import x from "./configuration";\n');
      commitAll(cwd);
      const a = JSON.parse(run(cwd, "a.js", "--json").stdout.trim());
      assert.equal(a.signals.deps.count, 0, JSON.stringify(a.signals.deps));
      const c = JSON.parse(run(cwd, "config.js", "--json").stdout.trim());
      assert.equal(c.signals.deps.count, 0, JSON.stringify(c.signals.deps));
    } finally { removeTempDir(cwd); }
  });

  it("deps signal: a name that is only the tail of another path segment is not an importer even with an extension (a.js vs ./data.js, config.js vs ./myconfig.js)", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "a.js"), "export const a = 1;\n");
      writeFileSync(join(cwd, "config.js"), "export const c = 1;\n");
      writeFileSync(join(cwd, "u1.js"), 'const d = require("./data.js");\n');
      writeFileSync(join(cwd, "u2.js"), 'export { q } from "./myconfig.js";\n');
      commitAll(cwd);
      const a = JSON.parse(run(cwd, "a.js", "--json").stdout.trim());
      assert.equal(a.signals.deps.count, 0, JSON.stringify(a.signals.deps));
      const c = JSON.parse(run(cwd, "config.js", "--json").stdout.trim());
      assert.equal(c.signals.deps.count, 0, JSON.stringify(c.signals.deps));
    } finally { removeTempDir(cwd); }
  });

  it("deps signal: a hyphen or a dot in a quoted module path is not a name boundary (foo.js vs ./my-foo, foo-utils, ./foo.module.css, side-effect import)", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "foo.js"), "export const f = 1;\n");
      writeFileSync(join(cwd, "u1.js"), 'import x from "./my-foo";\n');
      writeFileSync(join(cwd, "u2.js"), 'import y from "foo-utils";\n');
      writeFileSync(join(cwd, "u3.js"), 'import z from "./foo.module.css";\n');
      writeFileSync(join(cwd, "u4.js"), 'import "./my-foo";\nimport "./foo.module.css";\n');
      commitAll(cwd);
      const o = JSON.parse(run(cwd, "foo.js", "--json").stdout.trim());
      assert.equal(o.signals.deps.count, 0, JSON.stringify(o.signals.deps));
    } finally { removeTempDir(cwd); }
  });

  it("deps signal: a bundler query or hash after the path still counts (foo.js importers with ./foo?raw, ./foo.js?worker, ./foo.svg?url, ./foo#frag)", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "foo.js"), "export const f = 1;\n");
      writeFileSync(join(cwd, "u1.js"), 'import raw from "./foo?raw";\n');
      writeFileSync(join(cwd, "u2.js"), 'import W from "./foo.js?worker";\n');
      writeFileSync(join(cwd, "u3.js"), 'import url from "./foo.svg?url";\n');
      writeFileSync(join(cwd, "u4.js"), 'import x from "./foo#frag";\n');
      commitAll(cwd);
      const o = JSON.parse(run(cwd, "foo.js", "--json").stdout.trim());
      assert.equal(o.signals.deps.count, 4, JSON.stringify(o.signals.deps));
    } finally { removeTempDir(cwd); }
  });

  it("deps signal: a query or hash cannot make another path an importer (foo.js vs ./my-foo?raw, ./foo-bar?x, ./foo.module.css?inline)", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "foo.js"), "export const f = 1;\n");
      writeFileSync(join(cwd, "u1.js"), 'import a from "./my-foo?raw";\n');
      writeFileSync(join(cwd, "u2.js"), 'import b from "./foo-bar?x";\n');
      writeFileSync(join(cwd, "u3.js"), 'import c from "./foo.module.css?inline";\n');
      writeFileSync(join(cwd, "u4.js"), 'const d = require("./my-foo.js?x");\n');
      commitAll(cwd);
      const o = JSON.parse(run(cwd, "foo.js", "--json").stdout.trim());
      assert.equal(o.signals.deps.count, 0, JSON.stringify(o.signals.deps));
    } finally { removeTempDir(cwd); }
  });

  it("deps signal: a name inside a query or hash after a slash is not an importer, a leading # specifier still is (./bar?x=/foo, ./bar#a/foo no; #internal/foo, bare #foo yes)", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "foo.js"), "export const f = 1;\n");
      writeFileSync(join(cwd, "u1.js"), 'import a from "./bar?x=/foo";\n');
      writeFileSync(join(cwd, "u2.js"), 'export { b } from "./bar#a/foo";\n');
      writeFileSync(join(cwd, "u3.js"), 'const c = require("./bar?x=/foo");\n');
      writeFileSync(join(cwd, "u4.js"), 'import "./bar?x=/foo";\n');
      commitAll(cwd);
      const o = JSON.parse(run(cwd, "foo.js", "--json").stdout.trim());
      assert.equal(o.signals.deps.count, 0, JSON.stringify(o.signals.deps));
      writeFileSync(join(cwd, "u5.js"), 'import d from "#internal/foo";\n');
      writeFileSync(join(cwd, "u6.js"), 'import e from "#foo";\n');
      writeFileSync(join(cwd, "u7.js"), 'const g = require("#foo");\n');
      commitAll(cwd);
      const p = JSON.parse(run(cwd, "foo.js", "--json").stdout.trim());
      assert.equal(p.signals.deps.count, 3, JSON.stringify(p.signals.deps));
    } finally { removeTempDir(cwd); }
  });

  it("deps signal: unquoted idioms and quoted side-effect imports still count (Python import foo, Java import com.x.foo, Rust use crate::foo, import \"./foo.js\")", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "foo.js"), "export const f = 1;\n");
      writeFileSync(join(cwd, "p.py"), "import foo\n");
      writeFileSync(join(cwd, "J.java"), "import com.x.foo;\n");
      writeFileSync(join(cwd, "r.rs"), "use crate::foo;\n");
      writeFileSync(join(cwd, "s.js"), 'import "./foo.js";\n');
      commitAll(cwd);
      const o = JSON.parse(run(cwd, "foo.js", "--json").stdout.trim());
      assert.equal(o.signals.deps.count, 4, JSON.stringify(o.signals.deps));
    } finally { removeTempDir(cwd); }
  });

  it("deps signal: #include matches the file name at the start of a path segment (a.c vs \"data.h\" no; \"a.h\", <sys/a.h> yes)", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "a.c"), "int a;\n");
      writeFileSync(join(cwd, "d.c"), '#include "data.h"\n#include "data_a.h"\n');
      commitAll(cwd);
      assert.equal(JSON.parse(run(cwd, "a.c", "--json").stdout.trim()).signals.deps.count, 0);
      writeFileSync(join(cwd, "e.c"), '#include "a.h"\n');
      writeFileSync(join(cwd, "f.c"), "#include <sys/a.h>\n");
      commitAll(cwd);
      assert.equal(JSON.parse(run(cwd, "a.c", "--json").stdout.trim()).signals.deps.count, 2);
    } finally { removeTempDir(cwd); }
  });

  it("deps signal: a Windows-style backslash path separator still starts a path segment (require and from)", () => {
    const cwd = makeTempDir();
    try {
      mkdirSync(join(cwd, "lib"));
      writeFileSync(join(cwd, "lib", "foo.js"), "exports.a = 1;\n");
      writeFileSync(join(cwd, "w1.js"), 'const f = require(".\\\\lib\\\\foo.js");\n');
      writeFileSync(join(cwd, "w2.js"), "export { a } from '..\\foo';\n");
      writeFileSync(join(cwd, "w3.js"), 'const g = require(".\\\\lib\\\\myfoo.js");\n');
      commitAll(cwd);
      const o = JSON.parse(run(cwd, "lib/foo.js", "--json").stdout.trim());
      assert.equal(o.signals.deps.count, 2, JSON.stringify(o.signals.deps));
    } finally { removeTempDir(cwd); }
  });

  it("deps signal: no importer contributes deps.score=0 (count=0)", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "lonely.js"), "export const z=1;\n");
      commitAll(cwd);
      const o = JSON.parse(run(cwd, "lonely.js", "--json").stdout.trim());
      assert.equal(o.signals.deps.count, 0, JSON.stringify(o.signals.deps));
      assert.equal(o.signals.deps.score, 0);
    } finally { removeTempDir(cwd); }
  });

  it("tests signal: a changed test referencing the file contributes tests.score=-1", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "widget.js"), "export const y=1;\n");
      commitAll(cwd);
      mkdirSync(join(cwd, "test"));
      // Staged (changed vs HEAD) test file under test/ referencing the basename.
      writeFileSync(join(cwd, "test", "widget.test.js"), "import { y } from \"../widget.js\";\n// widget test\n");
      git(cwd, "add", "-A");
      const o = JSON.parse(run(cwd, "widget.js", "--json").stdout.trim());
      assert.equal(o.signals.tests.hit, true, JSON.stringify(o.signals.tests));
      assert.equal(o.signals.tests.score, -1, JSON.stringify(o.signals.tests));
    } finally { removeTempDir(cwd); }
  });

  it("tests signal: no related test change contributes tests.score=0", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "solo.js"), "export const s=1;\n");
      commitAll(cwd);
      const o = JSON.parse(run(cwd, "solo.js", "--json").stdout.trim());
      assert.equal(o.signals.tests.hit, false);
      assert.equal(o.signals.tests.score, 0);
    } finally { removeTempDir(cwd); }
  });

  it("hist signal: file in active plan state.md Change Manifest -> hist.score=1, hist.prior=true", () => {
    // iterationHistory() reads plans/.current_plan to find the active plan dir,
    // then searches state.md (and checkpoints/*.md) for the target file path.
    // Constructing a fake plans/ dir here exercises that path directly.
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "tracked.js"), "export const t=1;\n");
      commitAll(cwd);

      // Build a minimal plans/ dir with .current_plan and a state.md that
      // references "tracked.js" in the Change Manifest section.
      const planId = "plan_2026-01-01_aaaaaaaa";
      const planDir = join(cwd, "plans", planId);
      mkdirSync(planDir, { recursive: true });
      writeFileSync(join(cwd, "plans", ".current_plan"), planId + "\n");
      const stateContent = [
        "# Current State: EXECUTE",
        "## Iteration: 1",
        "## Current Plan Step: 1",
        "## Change Manifest (current iteration)",
        "- step-1: tracked.js — some change (abc1234)",
        "## Last Transition: INIT -> EXECUTE",
      ].join("\n") + "\n";
      writeFileSync(join(planDir, "state.md"), stateContent);

      const o = JSON.parse(run(cwd, "tracked.js", "--json").stdout.trim());
      assert.equal(o.signals.hist.score, 1,
        `expected hist.score=1 (file in plan manifest); got ${JSON.stringify(o.signals.hist)}`);
      assert.equal(o.signals.hist.prior, true,
        `expected hist.prior=true; got ${JSON.stringify(o.signals.hist)}`);
    } finally { removeTempDir(cwd); }
  });
});

// Defect #1 — untracked/new files scored LOW(0). Every signal that read the diff
// called `git diff HEAD`, which by design excludes untracked files, so a brand-new
// file (the `OP=CREATE` case, and typically the riskiest edit) got the LOWEST
// possible radius. This had ZERO coverage precisely because every test above stages
// or commits its fixture first. These tests score files WITHOUT `git add`.
//
// Pre-fix repro (500-line new file): unstaged → `radius:LOW(0) loc=0(+0,-0)`;
// after `git add` with zero content change → `radius:MED(3) loc=3(+500,-0)`.
describe("blast-radius.mjs — defect #1: untracked (CREATE) files are scored from content", () => {
  it("500-line UNTRACKED file: loc.added=500, loc.score=3, total score > 0, exit 0", () => {
    const cwd = makeTempDir();
    try {
      const body = Array.from({ length: 500 }, (_, i) => `line${i}`).join("\n") + "\n";
      writeFileSync(join(cwd, "big.js"), body); // NOT staged, NOT committed
      const r = run(cwd, "big.js", "--json");
      assert.equal(r.exitCode, 0, "blast-radius must always exit 0");
      const o = JSON.parse(r.stdout.trim());
      assert.equal(o.signals.loc.added, 500,
        `untracked file must be scored by content; got ${JSON.stringify(o.signals.loc)}`);
      assert.equal(o.signals.loc.removed, 0);
      assert.equal(o.signals.loc.score, 3, JSON.stringify(o.signals.loc));
      assert.ok(o.score > 0, `expected score > 0 for a 500-line new file, got ${o.score}`);
      assert.notEqual(o.tier, "UNKNOWN");
    } finally { removeTempDir(cwd); }
  });

  it("staging an untracked file changes nothing (the pre-fix LOW(0) -> MED(3) jump is gone)", () => {
    const cwd = makeTempDir();
    try {
      const body = Array.from({ length: 500 }, (_, i) => `line${i}`).join("\n") + "\n";
      writeFileSync(join(cwd, "big.js"), body);
      const before = JSON.parse(run(cwd, "big.js", "--json").stdout.trim());
      git(cwd, "add", "big.js"); // zero content change
      const after = JSON.parse(run(cwd, "big.js", "--json").stdout.trim());
      assert.deepEqual(before.signals.loc, after.signals.loc,
        `git add alone must not move the score: ${JSON.stringify(before.signals.loc)} vs ${JSON.stringify(after.signals.loc)}`);
      assert.equal(before.score, after.score);
      assert.equal(before.tier, after.tier);
    } finally { removeTempDir(cwd); }
  });

  it("UNTRACKED file exporting a public symbol scores api=2 (body scanned, no diff exists)", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "newapi.js"), "const priv = 1;\nexport function foo() {}\n"); // untracked
      const r = run(cwd, "newapi.js", "--json");
      assert.equal(r.exitCode, 0);
      const o = JSON.parse(r.stdout.trim());
      assert.equal(o.signals.api.score, 2, JSON.stringify(o.signals.api));
      assert.equal(o.signals.api.hits, 1, JSON.stringify(o.signals.api));
    } finally { removeTempDir(cwd); }
  });

  it("UNTRACKED test file is seen by testDelta (tests.score=-1) for an untracked module", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "widget.js"), "export const w = 1;\n"); // untracked module
      mkdirSync(join(cwd, "test"));
      writeFileSync(join(cwd, "test", "widget.test.js"), 'import { w } from "../widget.js";\n'); // untracked test
      const o = JSON.parse(run(cwd, "widget.js", "--json").stdout.trim());
      assert.equal(o.signals.tests.hit, true, JSON.stringify(o.signals.tests));
      assert.equal(o.signals.tests.score, -1, JSON.stringify(o.signals.tests));
    } finally { removeTempDir(cwd); }
  });

  it("empty UNTRACKED file scores loc.added=0 and stays LOW (no off-by-one from the trailing newline)", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "empty.js"), "");
      const r = run(cwd, "empty.js", "--json");
      assert.equal(r.exitCode, 0);
      const o = JSON.parse(r.stdout.trim());
      assert.equal(o.signals.loc.added, 0, JSON.stringify(o.signals.loc));
      assert.equal(o.signals.loc.score, 0);
    } finally { removeTempDir(cwd); }
  });

  it("REGRESSION PIN: tracked-file scores are unchanged by the untracked-file fix", () => {
    // Same three fixtures the tier-boundary suite pins, re-asserted with exact
    // pre-fix values. If the CREATE synthesis ever leaks into the tracked path,
    // these move.
    const cwd = makeTempDir();
    try {
      // (a) committed, unmodified file -> everything 0 -> LOW(0)
      writeFileSync(join(cwd, "quiet.js"), "var a = 1;\n");
      commitAll(cwd);
      const quiet = JSON.parse(run(cwd, "quiet.js", "--json").stdout.trim());
      assert.deepEqual(
        { loc: quiet.signals.loc.score, added: quiet.signals.loc.added, api: quiet.signals.api.score, score: quiet.score, tier: quiet.tier },
        { loc: 0, added: 0, api: 0, score: 0, tier: "LOW" }, JSON.stringify(quiet));

      // (b) committed file, unstaged 30-line append -> loc=1, added=30
      writeFileSync(join(cwd, "churn.js"), "x\n");
      commitAll(cwd);
      writeFileSync(join(cwd, "churn.js"), "x\n" + Array.from({ length: 30 }, (_, i) => `l${i}`).join("\n") + "\n");
      const churn = JSON.parse(run(cwd, "churn.js", "--json").stdout.trim());
      assert.equal(churn.signals.loc.added, 30, JSON.stringify(churn.signals.loc));
      assert.equal(churn.signals.loc.removed, 0);
      assert.equal(churn.signals.loc.score, 1, JSON.stringify(churn.signals.loc));

      // (c) committed file, unstaged export added -> api=2 via the DIFF path
      //     (only the added line counts — the pre-existing export must NOT be
      //     re-counted, which is exactly what a body scan on a tracked file would do)
      writeFileSync(join(cwd, "api.js"), "export const old = 1;\n");
      commitAll(cwd);
      writeFileSync(join(cwd, "api.js"), "export const old = 1;\nexport function added() {}\n");
      const api = JSON.parse(run(cwd, "api.js", "--json").stdout.trim());
      assert.equal(api.signals.api.hits, 1,
        `tracked file must be scored from the diff, not the body; got ${JSON.stringify(api.signals.api)}`);
      assert.equal(api.signals.api.score, 2);
    } finally { removeTempDir(cwd); }
  });

  it("UNTRACKED binary file still emits UNKNOWN(unreadable), exit 0", () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "blob.js"), Buffer.from([0x61, 0x00, 0x62, 0x00]));
      const r = run(cwd, "blob.js");
      assert.equal(r.exitCode, 0);
      assert.match(r.stdout.trim(), /^radius:UNKNOWN\(unreadable\)$/);
    } finally { removeTempDir(cwd); }
  });

  it("nonexistent path still emits UNKNOWN(not-tracked), exit 0 (guard preserved)", () => {
    const cwd = makeTempDir();
    try {
      const r = run(cwd, "nope.js", "--json");
      assert.equal(r.exitCode, 0);
      const o = JSON.parse(r.stdout.trim());
      assert.equal(o.tier, "UNKNOWN");
      assert.equal(o.reason, "not-tracked");
    } finally { removeTempDir(cwd); }
  });

  it("untracked file outside a git repo still emits UNKNOWN(no-git), exit 0 (guard preserved)", () => {
    const dir = makeNonGitDir();
    try {
      writeFileSync(join(dir, "loose.js"), "export const q = 1;\n");
      const r = run(dir, "loose.js");
      assert.equal(r.exitCode, 0);
      assert.match(r.stdout.trim(), /^radius:UNKNOWN\(no-git\)$/);
    } finally { removeTempDir(dir); }
  });
});

// Defect #2 — `git grep -l` exits 1 with empty stdout when there are ZERO matches.
// That is a normal result, not a failure, but tryExecArgs folded it into "null", so
// the `??` chain in reverseDeps() fell through to an unscoped `grep -r .` on the
// COMMON case (a file with no reverse-dependents): a second subprocess on nearly
// every call, scanning the whole tree with none of the git-grep path's exclusions
// (.git, node_modules, dist, plans/) — so it could also inflate the deps count with
// prose matches from inside plans/.
//
// These tests assert on the INVOCATION, not just the result: a PATH shim records the
// argv grep is actually spawned with (see makeShimDir above). A test that only checked
// `count === 0` would pass both pre- and post-fix.
describe("blast-radius.mjs — defect #2: git-grep no-match is a result, not an error", () => {
  it("zero reverse-dependents -> deps.count=0 AND the grep fallback is NEVER spawned", POSIX_ONLY, () => {
    const cwd = makeTempDir();
    const { dir: shim, log } = makeShimDir();
    try {
      writeFileSync(join(cwd, "lonely.js"), "export const z = 1;\n"); // nothing imports it
      commitAll(cwd);
      const r = runShimmed(cwd, shim, "lonely.js", "--json");
      assert.equal(r.exitCode, 0, "blast-radius must always exit 0");
      const o = JSON.parse(r.stdout.trim());
      assert.equal(o.signals.deps.count, 0, JSON.stringify(o.signals.deps));
      assert.equal(o.signals.deps.score, 0);
      assert.deepEqual(grepCalls(log), [],
        `no-match must NOT invoke the grep fallback; grep was spawned with: ${JSON.stringify(grepCalls(log))}`);
    } finally { removeTempDir(cwd); removeTempDir(shim); }
  });

  it("exec count: no-match path spawns grep 0 times; the real-failure path spawns it exactly 1 time", POSIX_ONLY, () => {
    // The perf half of the defect: pre-fix, the zero-dep case paid an extra
    // whole-tree subprocess (up to the 1500ms timeout). Asserting the exec count is
    // the deterministic form of "no slower than the git-grep path".
    const ok = makeTempDir();
    const shimOk = makeShimDir();                          // git works -> git grep exits 1 (no match)
    const bad = makeTempDir();
    const shimBad = makeShimDir({ failGitGrep: true });    // git grep exits 128 -> real failure
    try {
      writeFileSync(join(ok, "solo.js"), "export const s = 1;\n");
      commitAll(ok);
      runShimmed(ok, shimOk.dir, "solo.js", "--json");
      assert.equal(grepCalls(shimOk.log).length, 0, "no-match path must spawn zero grep processes");

      writeFileSync(join(bad, "solo.js"), "export const s = 1;\n");
      commitAll(bad);
      runShimmed(bad, shimBad.dir, "solo.js", "--json");
      assert.equal(grepCalls(shimBad.log).length, 1, "real-failure path must spawn the fallback exactly once");
    } finally {
      removeTempDir(ok); removeTempDir(shimOk.dir);
      removeTempDir(bad); removeTempDir(shimBad.dir);
    }
  });

  it("when the fallback DOES fire (git grep errors, status 128), its argv carries all four --exclude-dir flags", POSIX_ONLY, () => {
    const cwd = makeTempDir();
    const { dir: shim, log } = makeShimDir({ failGitGrep: true });
    try {
      writeFileSync(join(cwd, "dep.js"), "export const x = 1;\n");
      writeFileSync(join(cwd, "user.js"), 'import { x } from "./dep.js";\n');
      commitAll(cwd);
      const r = runShimmed(cwd, shim, "dep.js", "--json");
      assert.equal(r.exitCode, 0);

      const calls = grepCalls(log);
      assert.equal(calls.length, 1, `expected the fallback to fire exactly once, got: ${JSON.stringify(calls)}`);
      const argv = calls[0];
      for (const flag of ["--exclude-dir=.git", "--exclude-dir=node_modules", "--exclude-dir=dist", "--exclude-dir=plans"]) {
        assert.ok(argv.includes(flag), `fallback argv is missing ${flag}; got: ${argv}`);
      }
      // ...and it still finds the importer, so the fallback remains a working fallback.
      const o = JSON.parse(r.stdout.trim());
      assert.equal(o.signals.deps.count, 1, JSON.stringify(o.signals.deps));
    } finally { removeTempDir(cwd); removeTempDir(shim); }
  });

  it("REGRESSION PIN: a file WITH reverse-dependents keeps the exact same count, score and tier", POSIX_ONLY, () => {
    // Same fixture as the tier-boundary suite's score-3 case (shared=2 + deps=1).
    // If the no-match short-circuit ever leaks into the has-matches path, this moves.
    const cwd = makeTempDir();
    try {
      mkdirSync(join(cwd, "lib"));
      writeFileSync(join(cwd, "lib", "a.js"), "export const a=1;\n");
      writeFileSync(join(cwd, "one.js"), 'import { a } from "./lib/a.js";\n');
      commitAll(cwd);
      const o = JSON.parse(run(cwd, join("lib", "a.js"), "--json").stdout.trim());
      assert.equal(o.signals.deps.count, 1, JSON.stringify(o.signals.deps));
      assert.equal(o.signals.deps.score, 1, JSON.stringify(o.signals.deps));
      assert.equal(o.score, 3, JSON.stringify(o.signals));
      assert.equal(o.tier, "MED", JSON.stringify(o));
    } finally { removeTempDir(cwd); }
  });

  it("6 reverse-dependents still score deps=2 (the count -> score tiers are untouched)", POSIX_ONLY, () => {
    const cwd = makeTempDir();
    try {
      writeFileSync(join(cwd, "core.js"), "export const c=1;\n");
      for (let i = 1; i <= 6; i++) {
        writeFileSync(join(cwd, `u${i}.js`), 'import { c } from "./core.js";\n');
      }
      commitAll(cwd);
      const o = JSON.parse(run(cwd, "core.js", "--json").stdout.trim());
      assert.equal(o.signals.deps.count, 6, JSON.stringify(o.signals.deps));
      assert.equal(o.signals.deps.score, 2, JSON.stringify(o.signals.deps));
    } finally { removeTempDir(cwd); }
  });
});

// F1 — three signals were CWD-framed while the tool's contract is root-framed:
// sharedPath() regexed the cwd-relative arg (lib/thing.js scored shared=0 when
// invoked from inside lib/), reverseDeps() excluded the WRONG self path via
// `:(top,exclude)${cwd-relative}` AND searched only the cwd subtree (git grep
// with exclude-only pathspecs does NOT widen to the repo root — verified live,
// hence the explicit inclusive `:(top)`; see D-002), and iterationHistory()
// resolved plans/ against cwd and matched the cwd-relative path against
// manifests that record root-relative paths. These tests score the SAME edit
// from the repo root and from a subdirectory and require identical results.
describe("blast-radius.mjs — F1: CWD-invariant scoring (root-frame signals)", () => {
  it("same edit scores an IDENTICAL verbose line from repo root and from inside lib/", () => {
    const cwd = makeTempDir();
    try {
      mkdirSync(join(cwd, "lib"));
      writeFileSync(join(cwd, "lib", "thing.js"), "export const a=1;\n");
      writeFileSync(join(cwd, "one.js"), 'import { a } from "./lib/thing.js";\n'); // importer at ROOT
      commitAll(cwd);
      writeFileSync(join(cwd, "lib", "thing.js"), "export const a=1;\nexport function f(){}\n"); // unstaged edit
      const fromRoot = run(cwd, join("lib", "thing.js"), "--verbose");
      const fromSub = run(join(cwd, "lib"), "thing.js", "--verbose");
      assert.equal(fromRoot.exitCode, 0);
      assert.equal(fromSub.exitCode, 0);
      // Pre-fix from lib/: shared=0 (regex saw "thing.js") and deps=0 (subtree
      // search missed ../one.js) -> LOW(2). Post-fix both invocations agree.
      assert.equal(fromSub.stdout.trim(), fromRoot.stdout.trim(),
        `verbose line must be CWD-invariant:\nroot: ${fromRoot.stdout}sub:  ${fromSub.stdout}`);
      assert.match(fromRoot.stdout, /shared=2/, "lib/ file must flag shared from any cwd");
      assert.match(fromRoot.stdout, /deps=1\(1\)/, "the root-level importer must be counted from any cwd");
      assert.match(fromRoot.stdout.trim(), /^radius:MED\(5\)/); // shared=2 + api=2 + deps=1
    } finally { removeTempDir(cwd); }
  });

  it("tests signal: module + its NEW untracked test score an IDENTICAL tests=-1 line from root and from inside lib/", () => {
    const cwd = makeTempDir();
    try {
      mkdirSync(join(cwd, "lib"));
      writeFileSync(join(cwd, "lib", "mod.js"), "export const a=1;\n");
      commitAll(cwd);
      writeFileSync(join(cwd, "lib", "mod.js"), "export const a=1;\nexport function f(){}\n"); // unstaged edit
      writeFileSync(join(cwd, "lib", "mod.test.js"), 'import { a } from "./mod.js";\n'); // NEW untracked test
      const fromRoot = run(cwd, join("lib", "mod.js"), "--verbose");
      const fromSub = run(join(cwd, "lib"), "mod.js", "--verbose");
      assert.equal(fromRoot.exitCode, 0);
      assert.equal(fromSub.exitCode, 0);
      // Pre-fix from lib/: testDelta joined cwd with the ROOT-relative
      // "lib/mod.test.js", readFileSync threw, the catch swallowed it, and the
      // -1 credit vanished — tests=0 and a total one point higher than root
      // (MED(5) vs MED(4)). Post-fix both frames grant the credit identically.
      assert.match(fromRoot.stdout, /tests=-1/, "untracked test must earn the -1 credit from the root");
      assert.equal(fromSub.stdout.trim(), fromRoot.stdout.trim(),
        `tests= signal and total/tier must be CWD-invariant:\nroot: ${fromRoot.stdout}sub:  ${fromSub.stdout}`);
    } finally { removeTempDir(cwd); }
  });

  it("hist signal: subdir invocation still finds plans/ at the root and matches the root-relative manifest path", () => {
    const cwd = makeTempDir();
    try {
      mkdirSync(join(cwd, "sub"));
      writeFileSync(join(cwd, "tracked.js"), "export const t=1;\n");
      commitAll(cwd);
      const planId = "plan_2026-01-01_aaaaaaaa";
      const planDir = join(cwd, "plans", planId);
      mkdirSync(planDir, { recursive: true });
      writeFileSync(join(cwd, "plans", ".current_plan"), planId + "\n");
      writeFileSync(join(planDir, "state.md"), [
        "# Current State: EXECUTE",
        "## Change Manifest (current iteration)",
        "- step-1: tracked.js — some change (abc1234)", // root-relative, as manifests record
      ].join("\n") + "\n");
      // Pre-fix from sub/: plans/ lookup hit join(cwd, "plans") (nonexistent) and
      // the regex matched "../tracked.js" against the manifest -> hist=0.
      const o = JSON.parse(run(join(cwd, "sub"), join("..", "tracked.js"), "--json").stdout.trim());
      assert.equal(o.signals.hist.score, 1, JSON.stringify(o.signals.hist));
      assert.equal(o.signals.hist.prior, true, JSON.stringify(o.signals.hist));
    } finally { removeTempDir(cwd); }
  });

  it("failing `rev-parse --show-toplevel` falls back to the CWD frame: normal output, exit 0", POSIX_ONLY, () => {
    const cwd = makeTempDir();
    const { dir: shim } = makeShimDir({ failRevParseToplevel: true });
    try {
      mkdirSync(join(cwd, "lib"));
      writeFileSync(join(cwd, "lib", "thing.js"), "export const a=1;\n");
      commitAll(cwd);
      const r = runShimmed(cwd, shim, join("lib", "thing.js"), "--verbose");
      assert.equal(r.exitCode, 0, `must exit 0 when rev-parse fails; got ${r.exitCode}\n${r.stderr}`);
      // cwd IS the root here, so the fallback frame is still correct: shared=2.
      assert.match(r.stdout.trim(), /^radius:(LOW|MED|HIGH)\(\d+\)/, r.stdout);
      assert.match(r.stdout, /shared=2/, "CWD-frame fallback from the root must keep root-invoked scores");
    } finally { removeTempDir(cwd); removeTempDir(shim); }
  });
});

// plan-2026-11-08-b464ad63 step 9 (scripts-core #5, #11): UNKNOWN on timeout / failed search,
// self-exclusion in the fallback's frame, short-basename test credit.
describe("blast-radius.mjs — degraded signals report UNKNOWN, not an understated tier", () => {
  function shimDirWith(gitBody, grepBody) {
    const dir = join(tmpdir(), `radius-shim2-${randomBytes(4).toString("hex")}`);
    mkdirSync(dir, { recursive: true });
    const realGit = which("git");
    const realGrep = which("grep");
    if (gitBody) {
      writeFileSync(join(dir, "git"), `#!/bin/sh\n${gitBody}\nexec '${realGit}' "$@"\n`);
      chmodSync(join(dir, "git"), 0o755);
    }
    if (grepBody) {
      writeFileSync(join(dir, "grep"), `#!/bin/sh\n${grepBody}\nexec '${realGrep}' "$@"\n`);
      chmodSync(join(dir, "grep"), 0o755);
    }
    return dir;
  }
  function runWithEnv(cwd, shim, extraEnv, ...args) {
    const r = spawnSync("node", [SCRIPT, ...args], {
      cwd, encoding: "utf-8", timeout: 8000,
      env: { ...process.env, ...extraEnv, PATH: `${shim}:${process.env.PATH}` },
    });
    return { stdout: r.stdout ?? "", exitCode: r.status ?? 1 };
  }
  function runWith(cwd, shim, ...args) {
    return runWithEnv(cwd, shim, {}, ...args);
  }

  it("a timed-out `git grep` yields radius:UNKNOWN(timeout), exit 0", POSIX_ONLY, () => {
    const repo = makeTempDir();
    const shim = shimDirWith('if [ "$1" = "grep" ]; then sleep 4; fi');
    try {
      writeFileSync(join(repo, "m.js"), "export const m = 1;\n");
      commitAll(repo);
      const r = runWith(repo, shim, "m.js");
      assert.equal(r.stdout.trim(), "radius:UNKNOWN(timeout)");
      assert.equal(r.exitCode, 0);
    } finally { removeTempDir(repo); removeTempDir(shim); }
  });

  it("a timeout during the git repo check yields radius:UNKNOWN(timeout), not no-git", POSIX_ONLY, () => {
    const repo = makeTempDir();
    const shim = shimDirWith('if [ "$1" = "rev-parse" ]; then sleep 4; fi');
    try {
      writeFileSync(join(repo, "m.js"), "export const m = 1;\n");
      commitAll(repo);
      const r = runWith(repo, shim, "m.js");
      assert.equal(r.stdout.trim(), "radius:UNKNOWN(timeout)");
      assert.equal(r.exitCode, 0);
    } finally { removeTempDir(repo); removeTempDir(shim); }
  });

  it("a timeout during the deleted-file diff yields radius:UNKNOWN(timeout), not not-tracked", POSIX_ONLY, () => {
    const repo = makeTempDir();
    const shim = shimDirWith('if [ "$1" = "diff" ]; then sleep 4; fi');
    try {
      writeFileSync(join(repo, "m.js"), "export const m = 1;\n");
      commitAll(repo);
      rmSync(join(repo, "m.js"));
      const r = runWith(repo, shim, "m.js");
      assert.equal(r.stdout.trim(), "radius:UNKNOWN(timeout)");
      assert.equal(r.exitCode, 0);
    } finally { removeTempDir(repo); removeTempDir(shim); }
  });

  // IP_BLAST_RADIUS_TIMEOUT_MS: a `git grep` that takes 2 s times out under the 1500 ms default
  // and finishes under a raised limit. The env var is unset explicitly so a developer's own
  // value cannot leak into the default case.
  const SLOW_GREP = 'if [ "$1" = "grep" ]; then sleep 2; fi';

  it("with IP_BLAST_RADIUS_TIMEOUT_MS unset, a 2 s `git grep` hits the 1500 ms default: UNKNOWN(timeout)", POSIX_ONLY, () => {
    const repo = makeTempDir();
    const shim = shimDirWith(SLOW_GREP);
    try {
      writeFileSync(join(repo, "m.js"), "export const m = 1;\n");
      commitAll(repo);
      const r = runWithEnv(repo, shim, { IP_BLAST_RADIUS_TIMEOUT_MS: undefined }, "m.js");
      assert.equal(r.stdout.trim(), "radius:UNKNOWN(timeout)");
      assert.equal(r.exitCode, 0);
    } finally { removeTempDir(repo); removeTempDir(shim); }
  });

  it("IP_BLAST_RADIUS_TIMEOUT_MS=6000 lets the same 2 s `git grep` finish: a real tier, not UNKNOWN", POSIX_ONLY, () => {
    const repo = makeTempDir();
    const shim = shimDirWith(SLOW_GREP);
    try {
      writeFileSync(join(repo, "m.js"), "export const m = 1;\n");
      commitAll(repo);
      const r = runWithEnv(repo, shim, { IP_BLAST_RADIUS_TIMEOUT_MS: "6000" }, "m.js");
      assert.match(r.stdout.trim(), /^radius:(LOW|MED|HIGH)\(\d+\)$/, r.stdout);
      assert.equal(r.exitCode, 0);
    } finally { removeTempDir(repo); removeTempDir(shim); }
  });

  it("an IP_BLAST_RADIUS_TIMEOUT_MS of 0, a negative number or text falls back to 1500 ms", POSIX_ONLY, () => {
    // Passed through unchecked, 0 would mean "no limit" (the slow grep finishes) and a negative
    // or NaN value makes spawnSync throw (every call fails, read as no-git). Only the 1500 ms
    // fallback gives UNKNOWN(timeout) here.
    const repo = makeTempDir();
    const shim = shimDirWith(SLOW_GREP);
    try {
      writeFileSync(join(repo, "m.js"), "export const m = 1;\n");
      commitAll(repo);
      for (const bad of ["0", "-3000", "abc"]) {
        const r = runWithEnv(repo, shim, { IP_BLAST_RADIUS_TIMEOUT_MS: bad }, "m.js");
        assert.equal(r.stdout.trim(), "radius:UNKNOWN(timeout)", `value ${JSON.stringify(bad)}`);
        assert.equal(r.exitCode, 0);
      }
    } finally { removeTempDir(repo); removeTempDir(shim); }
  });

  it("git grep AND the grep fallback both failing yields radius:UNKNOWN(grep-failed)", POSIX_ONLY, () => {
    const repo = makeTempDir();
    const shim = shimDirWith('if [ "$1" = "grep" ]; then exit 128; fi', "exit 2");
    try {
      writeFileSync(join(repo, "m.js"), "export const m = 1;\n");
      commitAll(repo);
      assert.equal(runWith(repo, shim, "m.js").stdout.trim(), "radius:UNKNOWN(grep-failed)");
    } finally { removeTempDir(repo); removeTempDir(shim); }
  });

  it("fallback path: the file's own `./path` line is not counted as its own reverse dependency", POSIX_ONLY, () => {
    const repo = makeTempDir();
    const shim = shimDirWith('if [ "$1" = "grep" ]; then exit 128; fi');
    try {
      // The file mentions its own basename in an import-shaped line, so grep -l lists `./self.js`.
      writeFileSync(join(repo, "self.js"), "import x from './self.js';\n");
      commitAll(repo);
      const r = runWith(repo, shim, "self.js", "--json");
      assert.equal(JSON.parse(r.stdout).signals.deps.count, 0);
    } finally { removeTempDir(repo); removeTempDir(shim); }
  });

  it("a 1-2 character basename does not earn the test credit from an unrelated test file", POSIX_ONLY, () => {
    const repo = makeTempDir();
    try {
      writeFileSync(join(repo, "a.js"), "export const a = 1;\n");
      mkdirSync(join(repo, "test"));
      writeFileSync(join(repo, "test", "other.test.js"), "// a quick brown fox, a lazy dog\n");
      const r = run(repo, "a.js", "--json");
      assert.equal(JSON.parse(r.stdout).signals.tests.hit, false);
      writeFileSync(join(repo, "test", "other.test.js"), "import { a } from '../a.js';\n");
      assert.equal(JSON.parse(run(repo, "a.js", "--json").stdout).signals.tests.hit, true);
    } finally { removeTempDir(repo); }
  });
});

describe("blast-radius.mjs — file argument through a symlinked directory", () => {
  it("an absolute path through a directory symlink scores the same as the real path", POSIX_ONLY, () => {
    const repo = makeTempDir();
    const link = join(tmpdir(), `radius-link-${randomBytes(4).toString("hex")}`);
    try {
      mkdirSync(join(repo, "src"));
      writeFileSync(join(repo, "src", "a.js"), "export const a = 1;\n");
      writeFileSync(join(repo, "src", "b.js"), "import { a } from './a.js';\n");
      commitAll(repo);
      symlinkSync(repo, link, "dir");
      const real = run(repo, join(repo, "src", "a.js"), "--json");
      const viaLink = run(repo, join(link, "src", "a.js"), "--json");
      assert.equal(real.exitCode, 0);
      assert.equal(viaLink.exitCode, 0);
      const r = JSON.parse(real.stdout);
      const l = JSON.parse(viaLink.stdout);
      assert.equal(l.file, "src/a.js");
      assert.equal(l.file, r.file);
      assert.equal(l.score, r.score);
      assert.equal(l.tier, r.tier);
      assert.equal(run(repo, join(link, "src", "a.js")).stdout, run(repo, join(repo, "src", "a.js")).stdout);
    } finally { removeTempDir(repo); try { rmSync(link, { force: true }); } catch { /* best effort */ } }
  });
});
