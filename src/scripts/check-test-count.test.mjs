// check-test-count.test.mjs — node:test suite for check-test-count.mjs
//
// NOTE: this suite NEVER invokes check-test-count.mjs's suite-running path. That path
// spawns `node --test src/scripts/*.test.mjs` — which includes THIS file — so calling
// it here would recurse (a fork bomb, or at best a multi-minute test). The TAP parser
// and the comparison logic are pure functions and are tested against CAPTURED FIXTURE
// STRINGS; the only CLI spawn below asserts the recursion guard itself, which exits
// immediately without running anything.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";

import {
  parseTapSummary,
  parseTestCount,
  evaluate,
  testFiles,
  failureExcerpt,
  SUITE_TIMEOUT_MS,
} from "./check-test-count.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..", "..");

// ---------------------------------------------------------------------------
// Captured fixtures — real `node --test` TAP output shapes, trimmed to the tail.
// ---------------------------------------------------------------------------

const TAP_GREEN = `ok 1 - parses a fresh plan dir
  ---
  duration_ms: 0.774145
  ...
1..4
# tests 4
# suites 0
# pass 4
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 125.675833
`;

const TAP_WITH_FAILURES = `not ok 2 - budget check fires
  ---
  duration_ms: 1.2
  location: 'src/scripts/validate-plan.test.mjs:88:3'
  failureType: 'testCodeFailure'
  ...
1..10
# tests 10
# suites 3
# pass 7
# fail 3
# cancelled 0
# skipped 0
# todo 0
# duration_ms 900.1
`;

// Node prints a per-file summary when several files run, then a final aggregate.
// The parser must take the LAST occurrence of each key, not the first.
const TAP_INTERLEAVED = `1..2
# tests 2
# pass 2
# fail 0
ok 3 - second file
1..333
# tests 333
# suites 47
# pass 333
# fail 0
# cancelled 0
# skipped 0
# todo 0
# duration_ms 16180.5
`;

// Node 24 default (spec) reporter on a pipe: summary lines are `ℹ key N`, failures are `✖`.
const SPEC_GREEN = `✔ parses a fresh plan dir (0.7ms)
ℹ tests 4
ℹ suites 0
ℹ pass 4
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
ℹ duration_ms 125.675833
`;

const SPEC_WITH_FAILURES = `✖ budget check fires (1.2ms)
ℹ tests 10
ℹ pass 7
ℹ fail 3
`;

// A run with one skipped test (the Windows shape: tests = pass + skipped).
const TAP_SKIPPED = `1..4
# tests 4
# suites 0
# pass 3
# fail 0
# cancelled 0
# skipped 1
# todo 0
`;

const SPEC_SKIPPED = `ℹ tests 4
ℹ pass 3
ℹ fail 0
ℹ skipped 1
`;

// A summary with no skipped line at all (a reporter shape that omits it).
const TAP_NO_SKIPPED_LINE = `# tests 4
# pass 4
# fail 0
`;

// Real `node --test` shape for a run holding todo tests: a todo test is counted in `tests` and
// `todo` but in neither `pass` nor `skipped`, and a failing todo does not raise `fail`.
const TAP_TODO = `1..5
# tests 5
# suites 0
# pass 3
# fail 0
# cancelled 0
# skipped 0
# todo 2
`;

const SPEC_TODO = `ℹ tests 2
ℹ pass 1
ℹ fail 0
ℹ skipped 0
ℹ todo 1
`;

const TAP_MALFORMED = `TypeError: Cannot read properties of undefined (reading 'x')
    at file:///repo/src/scripts/thing.mjs:12:5
`;

describe("check-test-count — parseTapSummary", () => {
  it("green run: extracts pass/fail/tests", () => {
    const r = parseTapSummary(TAP_GREEN);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.pass, 4);
    assert.strictEqual(r.fail, 0);
    assert.strictEqual(r.tests, 4);
  });

  it("run with failures: extracts a nonzero fail count", () => {
    const r = parseTapSummary(TAP_WITH_FAILURES);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.pass, 7);
    assert.strictEqual(r.fail, 3);
    assert.strictEqual(r.tests, 10);
  });

  it("interleaved summaries: last occurrence wins (aggregate, not per-file)", () => {
    const r = parseTapSummary(TAP_INTERLEAVED);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.pass, 333);
    assert.strictEqual(r.fail, 0);
    assert.strictEqual(r.tests, 333);
  });

  it("spec reporter (Node 24 default): extracts pass/fail/tests", () => {
    const r = parseTapSummary(SPEC_GREEN);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.pass, 4);
    assert.strictEqual(r.fail, 0);
    assert.strictEqual(r.tests, 4);
    const f = parseTapSummary(SPEC_WITH_FAILURES);
    assert.strictEqual(f.fail, 3);
  });

  it("skipped: TAP `# skipped 1` and spec `ℹ skipped 1` both parse; a summary without the line reads 0", () => {
    assert.strictEqual(parseTapSummary(TAP_SKIPPED).skipped, 1);
    assert.strictEqual(parseTapSummary(SPEC_SKIPPED).skipped, 1);
    assert.strictEqual(parseTapSummary(TAP_GREEN).skipped, 0);
    assert.strictEqual(parseTapSummary(TAP_NO_SKIPPED_LINE).skipped, 0);
  });

  it("todo: TAP `# todo 2` and spec `ℹ todo 1` parse; a summary without the line reads 0", () => {
    assert.strictEqual(parseTapSummary(TAP_TODO).todo, 2);
    assert.strictEqual(parseTapSummary(SPEC_TODO).todo, 1);
    assert.strictEqual(parseTapSummary(TAP_GREEN).todo, 0);
    assert.strictEqual(parseTapSummary(TAP_NO_SKIPPED_LINE).todo, 0);
  });

  it("spec reporter: failureExcerpt picks up ✖ lines", () => {
    assert.match(failureExcerpt(SPEC_WITH_FAILURES), /✖ budget check fires/);
  });

  it("malformed output (crash, no summary): ok:false with a message, no throw", () => {
    const r = parseTapSummary(TAP_MALFORMED);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.pass, null);
    assert.match(r.error, /could not parse a TAP summary/i);
  });

  it("empty / null / undefined output: ok:false, no throw", () => {
    for (const input of ["", null, undefined]) {
      const r = parseTapSummary(input);
      assert.strictEqual(r.ok, false, `input ${JSON.stringify(input)}`);
      assert.match(r.error, /could not parse a TAP summary/i);
    }
  });

  it("does not match `# pass` embedded mid-line (anchored at line start)", () => {
    const r = parseTapSummary("ok 1 - a test named # pass 999\n");
    assert.strictEqual(r.ok, false);
  });
});

describe("check-test-count — parseTestCount", () => {
  it("valid integer", () => {
    assert.deepStrictEqual(parseTestCount("333\n"), { ok: true, value: 333 });
  });

  it("missing file (null): ok:false with a clear message", () => {
    const r = parseTestCount(null);
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /TEST_COUNT file not found/i);
  });

  it("non-integer contents: ok:false with a clear message", () => {
    const r = parseTestCount("three hundred\n");
    assert.strictEqual(r.ok, false);
    assert.match(r.error, /not a plain integer/i);
  });
});

describe("check-test-count — evaluate", () => {
  it("counts match and suite is green: exit 0 with a PASS line", () => {
    const r = evaluate({ tapText: TAP_GREEN, testCountRaw: "4" });
    assert.strictEqual(r.exitCode, 0);
    assert.strictEqual(r.stderr.length, 0);
    assert.match(r.stdout.join("\n"), /PASS/);
  });

  it("on win32, skipped tests count toward TEST_COUNT: pass 3 + skipped 1 passes against 4, fails against 3", () => {
    for (const tapText of [TAP_SKIPPED, SPEC_SKIPPED]) {
      const ok = evaluate({ tapText, testCountRaw: "4", platform: "win32" });
      assert.strictEqual(ok.exitCode, 0);
      assert.match(ok.stdout.join("\n"), /3 passing \+ 1 skipped = 4/);
      const bad = evaluate({ tapText, testCountRaw: "3", platform: "win32" });
      assert.strictEqual(bad.exitCode, 1);
      const msg = bad.stderr.join("\n");
      assert.match(msg, /TEST_COUNT says 3/);
      assert.match(msg, /3 passing \+ 1 skipped = 4/);
      assert.match(msg, /update TEST_COUNT/i);
    }
  });

  it("on a non-win32 platform, any skipped test fails even when the count lines up, and the message names the skip", () => {
    for (const platform of ["linux", "darwin"]) {
      for (const tapText of [TAP_SKIPPED, SPEC_SKIPPED]) {
        const r = evaluate({ tapText, testCountRaw: "4", platform });
        assert.strictEqual(r.exitCode, 1, `platform=${platform}`);
        assert.deepStrictEqual(r.stdout, [], "no PASS line when a test is skipped");
        const msg = r.stderr.join("\n");
        assert.match(msg, /1 skipped test\(s\)/);
        assert.match(msg, /only expected on win32/);
        assert.match(msg, /re-enabled|justif/i);
      }
    }
  });

  it("any todo test fails on every platform, even when the count lines up, and the message names the todo count", () => {
    for (const platform of ["linux", "darwin", "win32"]) {
      for (const [tapText, testCountRaw, n] of [[TAP_TODO, "3", 2], [SPEC_TODO, "1", 1]]) {
        const r = evaluate({ tapText, testCountRaw, platform });
        assert.strictEqual(r.exitCode, 1, `platform=${platform}`);
        assert.deepStrictEqual(r.stdout, [], "no PASS line when a test is todo");
        const msg = r.stderr.join("\n");
        assert.match(msg, new RegExp(`${n} todo test\\(s\\)`));
        assert.match(msg, /not counted/);
        assert.match(msg, /re-enabled or removed/);
        assert.match(msg, /lower TEST_COUNT/i);
      }
    }
  });

  it("a summary without a todo line parses todo 0 and passes", () => {
    const r = evaluate({ tapText: TAP_NO_SKIPPED_LINE, testCountRaw: "4", platform: "linux" });
    assert.strictEqual(r.summary.todo, 0);
    assert.strictEqual(r.exitCode, 0);
  });

  it("the platform defaults to process.platform", () => {
    const r = evaluate({ tapText: TAP_SKIPPED, testCountRaw: "4" });
    assert.strictEqual(r.exitCode, process.platform === "win32" ? 0 : 1);
  });

  it("on a non-win32 platform, zero skipped still passes", () => {
    const r = evaluate({ tapText: TAP_GREEN, testCountRaw: "4", platform: "linux" });
    assert.strictEqual(r.exitCode, 0);
    assert.strictEqual(r.stderr.length, 0);
    assert.match(r.stdout.join("\n"), /PASS/);
  });

  it("mismatch: exit 1 and the message names BOTH numbers", () => {
    const r = evaluate({ tapText: TAP_INTERLEAVED, testCountRaw: "302" });
    assert.strictEqual(r.exitCode, 1);
    const msg = r.stderr.join("\n");
    assert.match(msg, /TEST_COUNT says 302/);
    assert.match(msg, /333 passing/);
    assert.match(msg, /update TEST_COUNT/i);
  });

  it("any failing test: exit 1 even when the pass count matches TEST_COUNT", () => {
    const r = evaluate({ tapText: TAP_WITH_FAILURES, testCountRaw: "7" });
    assert.strictEqual(r.exitCode, 1);
    assert.match(r.stderr.join("\n"), /3 failing test\(s\)/);
  });

  it("non-zero node --test exit fails even when TEST_COUNT matches and `# fail 0`", () => {
    for (const childStatus of [1, null]) {
      const r = evaluate({ tapText: TAP_GREEN, testCountRaw: "4", childStatus });
      assert.strictEqual(r.exitCode, 1, `childStatus=${childStatus}`);
      assert.match(r.stderr.join("\n"), /exited with status/);
      assert.deepStrictEqual(r.stdout, [], "no PASS line on a red run");
    }
    assert.strictEqual(evaluate({ tapText: TAP_GREEN, testCountRaw: "4", childStatus: 0 }).exitCode, 0);
  });

  it("malformed TAP: exit 1, clear message, surfaces the child exit status", () => {
    const r = evaluate({
      tapText: TAP_MALFORMED,
      testCountRaw: "333",
      childStatus: 1,
    });
    assert.strictEqual(r.exitCode, 1);
    const msg = r.stderr.join("\n");
    assert.match(msg, /could not parse a TAP summary/i);
    assert.match(msg, /exit status: 1/);
  });

  it("missing TEST_COUNT file: exit 1, clear message naming the live count", () => {
    const r = evaluate({ tapText: TAP_GREEN, testCountRaw: null });
    assert.strictEqual(r.exitCode, 1);
    const msg = r.stderr.join("\n");
    assert.match(msg, /TEST_COUNT file not found/i);
    assert.match(msg, /4 passing/);
  });

  it("no arguments at all: exit 1, no throw", () => {
    const r = evaluate();
    assert.strictEqual(r.exitCode, 1);
    assert.ok(r.stderr.length > 0);
  });
});

describe("check-test-count — testFiles", () => {
  it("enumerates the suite's *.test.mjs files, sorted, repo-root-relative", () => {
    const files = testFiles(repoRoot);
    assert.ok(files.length >= 8, `expected >= 8 test files, got ${files.length}`);
    assert.ok(files.every((f) => f.endsWith(".test.mjs")));
    assert.deepStrictEqual(files, [...files].sort());
    assert.ok(
      files.includes(join("src", "scripts", "check-test-count.test.mjs")),
      "its own test file must be part of the enumerated suite",
    );
  });
});

describe("check-test-count — failureExcerpt / timeout", () => {
  it("keeps each failing test with its trailing diagnostics and drops passing noise", () => {
    const tap = ["ok 1 - fine", "not ok 2 - broken", "  ---", "  error: 'boom'", "  ...", "ok 3 - later"].join("\n");
    const ex = failureExcerpt(tap);
    assert.match(ex, /not ok 2 - broken/);
    assert.match(ex, /error: 'boom'/);
    assert.ok(!/ok 1 - fine/.test(ex));
  });
  it("falls back to the tail when nothing is marked failing (crash before summary)", () => {
    const ex = failureExcerpt(Array.from({ length: 100 }, (_, i) => "line " + i).join("\n"));
    assert.match(ex, /line 99/);
    assert.ok(!/line 10\b/.test(ex));
    assert.strictEqual(failureExcerpt(""), "");
  });
  it("bounds the suite run", () => {
    assert.ok(Number.isInteger(SUITE_TIMEOUT_MS) && SUITE_TIMEOUT_MS >= 60000);
  });
});

describe("check-test-count — CLI recursion guard", () => {
  // Asserts the guard WITHOUT running the suite: with the child flag already set,
  // the CLI must refuse immediately. This is the only CLI spawn in this file.
  it("refuses to run when IP_CHECK_TEST_COUNT_CHILD is set", () => {
    const r = spawnSync(
      process.execPath,
      [join(__dirname, "check-test-count.mjs")],
      {
        cwd: repoRoot,
        encoding: "utf8",
        env: { ...process.env, IP_CHECK_TEST_COUNT_CHILD: "1" },
      },
    );
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /refusing to run recursively/i);
  });
});

// ---------------------------------------------------------------------------
// The win32 skip stays off every describe/suite, repo-wide (the one guard).
// A skipped describe hides its child tests from every counter, so the Windows
// passed-plus-skipped count would stop matching TEST_COUNT, and Linux CI cannot see it.
// What it matches: a describe( or suite( opener (up to its callback arrow, at most 3 lines)
// that names POSIX_ONLY or POSIX, or contains process.platform. What it does NOT see: a skip
// held in a constant with another name, an os.platform() check, an opener longer than 3 lines,
// or a skipped parent test() whose subtests are hidden the same way.
// The tokens are built by concatenation so this file's own source cannot match them.
// ---------------------------------------------------------------------------

/**
 * Line numbers (1-based) of describe/suite openers that carry a win32-conditional skip.
 * Contract: `source` is a test file's text; returns number[] (empty when clean); never throws.
 * The opener runs from `describe(` / `suite(` to the callback arrow, at most 3 lines; string
 * literals are blanked first so a title that merely says the word is not flagged.
 * @param {string} source
 * @returns {number[]}
 */
function skippedOpenerLines(source) {
  const lines = source.split("\n");
  const names = new RegExp("\\bPOS" + "IX(?:_ONLY)?\\b");
  const platform = "process." + "platform";
  const bad = [];
  lines.forEach((line, i) => {
    if (!/^\s*(?:describe|suite)\(/.test(line)) return;
    let opener = "";
    for (let j = i; j < Math.min(i + 3, lines.length) && !opener.includes("=>"); j++) opener += lines[j] + "\n";
    opener = opener.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""');
    if (names.test(opener) || opener.includes(platform)) bad.push(i + 1);
  });
  return bad;
}

describe("the win32 skip stays on single tests, in every test file", () => {
  it("no describe or suite opener in src/scripts/*.test.mjs carries a win32-conditional skip", () => {
    const found = [];
    for (const f of testFiles(repoRoot)) {
      const bad = skippedOpenerLines(readFileSync(join(repoRoot, f), "utf-8"));
      if (bad.length) found.push(`${f}:${bad.join(",")}`);
    }
    assert.deepEqual(found, [], `win32 skip on a describe/suite opener: ${found.join(" ")}`);
  });

  it("it can fail: each skip style used in the repo is caught on a describe and on a suite", () => {
    const styles = [
      "POS" + "IX_ONLY",
      "POS" + "IX",
      '{ skip: process.' + 'platform === "win32" }',
      '{ skip: process.' + 'platform === "win32" ? "why" : false }',
    ];
    for (const opener of ["describe", "suite"]) {
      for (const style of styles) {
        assert.deepEqual(skippedOpenerLines(`${opener}("x", ${style}, () => {\n});`), [1], `${opener} ${style}`);
      }
    }
    // an opener split over lines is still caught, at the line it starts on
    assert.deepEqual(skippedOpenerLines(`ok\n  describe("x",\n    ` + "POS" + `IX,\n    () => {});`), [2]);
  });

  it("it does not over-fire: a title with the word, a skip on an it/test, and a skip past the arrow are clean", () => {
    const word = "POS" + "IX";
    const plat = "process." + "platform";
    assert.deepEqual(skippedOpenerLines(`describe("${word} shims", () => {});`), []);
    assert.deepEqual(skippedOpenerLines(`it("x", ${word}, () => {});\ntest("y", { skip: ${plat} === "win32" }, () => {});`), []);
    assert.deepEqual(skippedOpenerLines(`describe("x", () => {\n  it("y", ${word}, () => {});\n});`), []);
  });
});
