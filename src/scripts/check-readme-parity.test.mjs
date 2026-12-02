// check-readme-parity.test.mjs — node:test suite for check-readme-parity.mjs

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { checkVersionBadge, checkTestCount } from "./check-readme-parity.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(__dirname, "..", "..");
const script = join(__dirname, "check-readme-parity.mjs");

/**
 * Build a temp fixture root with the layout the CLI expects
 * (VERSION, TEST_COUNT, README.md) and return its path. Caller removes it.
 */
function makeFixtureRoot({ version, testCount, badgeVersion, badgeCount, readme }) {
  const root = mkdtempSync(join(tmpdir(), "crp-fixture-"));
  writeFileSync(join(root, "VERSION"), `${version}\n`);
  writeFileSync(join(root, "TEST_COUNT"), `${testCount}\n`);
  writeFileSync(
    join(root, "README.md"),
    readme ??
      `[![Skill](https://img.shields.io/badge/Skill-v${badgeVersion}-green.svg)](CHANGELOG.md)\n` +
        `[![Tests](https://img.shields.io/badge/tests-${badgeCount}%20passing-brightgreen.svg)](src/scripts/bootstrap.test.mjs)\n`,
  );
  return root;
}

/** Spawn the REAL CLI against a fixture root via the opt-in env override. */
function runCliAgainst(root) {
  return spawnSync(process.execPath, [script], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, IP_CHECK_README_PARITY_ROOT: root },
  });
}

describe("check-readme-parity", () => {
  it("real-repo: VERSION and TEST_COUNT match README badges — exits 0", () => {
    const result = spawnSync(
      process.execPath,
      [join(__dirname, "check-readme-parity.mjs")],
      { cwd: repoRoot, encoding: "utf8" },
    );
    assert.strictEqual(
      result.status,
      0,
      `Expected exit 0; got ${result.status}.\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
    );
  });

  it("checkVersionBadge: wrong version string -> ok: false", () => {
    const readmeText = readFileSync(join(repoRoot, "README.md"), "utf8");
    const result = checkVersionBadge(readmeText, "0.0.0");
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.expected, "0.0.0");
    assert.match(result.readmeVersion, /^\d+\.\d+\.\d+$/);
  });

  it("checkVersionBadge (C4): anchored to the BADGE — a bare version string is not a badge", () => {
    // Pre-fix this PASSed: /Skill-v(\d+\.\d+\.\d+)-/ matched anywhere, so a
    // README with no badge but any surviving `Skill-v<VER>-` text looked fine.
    const noBadge = "# Title\n\nThe badge markup is `Skill-v2.60.0-green.svg`.\n";
    assert.strictEqual(checkVersionBadge(noBadge, "2.60.0").ok, false);
    assert.strictEqual(checkVersionBadge(noBadge, "2.60.0").readmeVersion, "");
    // The real badge line still passes (previously-clean stays clean).
    const badge =
      "[![Skill](https://img.shields.io/badge/Skill-v2.60.0-green.svg)](CHANGELOG.md)\n";
    assert.strictEqual(checkVersionBadge(badge, "2.60.0").ok, true);
    assert.strictEqual(checkVersionBadge(badge + noBadge, "2.60.0").ok, true);
  });

  // HTML badge form tightening (plan-2026-11-07-2d3e3920, D-009).
  it("HTML <img> badge: data-src, mismatched quotes rejected; single quotes accepted", () => {
    const u = "https://img.shields.io/badge/Skill-v2.60.0-green.svg";
    assert.strictEqual(checkVersionBadge(`<img src="${u}">`, "2.60.0").ok, true);
    assert.strictEqual(checkVersionBadge(`<img src='${u}'>`, "2.60.0").ok, true);
    // data-src carrying the badge, real src not a badge -> not a badge
    assert.strictEqual(
      checkVersionBadge(`<img data-src="${u}" src="x.png">`, "2.60.0").found,
      false,
    );
    // opening and closing quotes differ
    assert.strictEqual(checkVersionBadge(`<img src="${u}'>`, "2.60.0").found, false);
    assert.strictEqual(checkVersionBadge(`<img src='${u}">`, "2.60.0").found, false);
    const t = "https://img.shields.io/badge/tests-806%20passing-brightgreen.svg";
    assert.strictEqual(checkTestCount(`<img src='${t}'>`, 806).ok, true);
    assert.strictEqual(checkTestCount(`<img data-src="${t}">`, 806).found, false);
  });

  it("real CLI FAIL (C4): badge deleted, version string still present -> exit 1", () => {
    const root = mkdtempSync(join(tmpdir(), "crp-badge-"));
    try {
      writeFileSync(join(root, "VERSION"), "2.60.0\n");
      writeFileSync(join(root, "TEST_COUNT"), "269\n");
      writeFileSync(
        join(root, "README.md"),
        "# Title\n\nRelease `Skill-v2.60.0-green.svg` was cut today.\n" +
          "[![Tests](https://img.shields.io/badge/tests-269%20passing-brightgreen.svg)](x)\n",
      );
      const result = runCliAgainst(root);
      assert.strictEqual(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
      assert.match(result.stderr, /FAIL version badge/);
      assert.match(result.stdout, /PASS test count/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("checkTestCount: anchored to the BADGE — a bare count string is not a badge", () => {
    // Pre-fix this PASSed: /tests-(\d+)%20passing/ matched anywhere, so a README
    // with no test badge but any surviving `tests-<N>%20passing` text looked fine.
    const noBadge = "# Title\n\nThe badge markup is `tests-806%20passing-brightgreen.svg`.\n";
    assert.strictEqual(checkTestCount(noBadge, 806).ok, false);
    assert.ok(Number.isNaN(checkTestCount(noBadge, 806).readmeCount));
    // The real badge line still passes (previously-clean stays clean).
    const badge =
      "[![Tests](https://img.shields.io/badge/tests-806%20passing-brightgreen.svg)](x)\n";
    assert.strictEqual(checkTestCount(badge, 806).ok, true);
    assert.strictEqual(checkTestCount(badge + noBadge, 806).ok, true);
  });

  it("real CLI FAIL: test badge deleted, count string still present -> exit 1", () => {
    const root = mkdtempSync(join(tmpdir(), "crp-tbadge-"));
    try {
      writeFileSync(join(root, "VERSION"), "2.60.0\n");
      writeFileSync(join(root, "TEST_COUNT"), "269\n");
      writeFileSync(
        join(root, "README.md"),
        "[![Skill](https://img.shields.io/badge/Skill-v2.60.0-green.svg)](CHANGELOG.md)\n" +
          "\nThe suite badge reads `tests-269%20passing-brightgreen.svg` today.\n",
      );
      const result = runCliAgainst(root);
      assert.strictEqual(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
      assert.match(result.stderr, /FAIL test count/);
      assert.match(result.stdout, /PASS version badge/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("checkTestCount: wrong test count -> ok: false", () => {
    const readmeText = readFileSync(join(repoRoot, "README.md"), "utf8");
    const result = checkTestCount(readmeText, 999999);
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.expected, 999999);
    assert.ok(Number.isFinite(result.readmeCount));
  });

  it("real CLI FAIL: version mismatch -> exit 1 + FAIL version badge on stderr", () => {
    // VERSION does NOT match the badge; TEST_COUNT DOES (only the version check fails).
    const root = makeFixtureRoot({
      version: "9.9.9",
      testCount: 269,
      badgeVersion: "2.26.0",
      badgeCount: 269,
    });
    try {
      const result = runCliAgainst(root);
      assert.strictEqual(
        result.status,
        1,
        `Expected exit 1 (version mismatch); got ${result.status}.\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      );
      assert.match(
        result.stderr,
        /check-readme-parity: FAIL version badge — README has v2\.26\.0, expected v9\.9\.9/,
      );
      // The passing half still reports PASS on stdout.
      assert.match(result.stdout, /check-readme-parity: PASS test count \(269 == 269\)/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("real CLI FAIL: test-count mismatch -> exit 1 + FAIL test count on stderr", () => {
    // TEST_COUNT does NOT match the badge; VERSION DOES (only the count check fails).
    const root = makeFixtureRoot({
      version: "2.26.0",
      testCount: 999,
      badgeVersion: "2.26.0",
      badgeCount: 269,
    });
    try {
      const result = runCliAgainst(root);
      assert.strictEqual(
        result.status,
        1,
        `Expected exit 1 (count mismatch); got ${result.status}.\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      );
      assert.match(
        result.stderr,
        /check-readme-parity: FAIL test count — README has 269, expected 999/,
      );
      assert.match(result.stdout, /check-readme-parity: PASS version badge \(v2\.26\.0 == v2\.26\.0\)/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("real CLI FAIL: version AND count mismatch -> exit 1 + both FAIL lines", () => {
    const root = makeFixtureRoot({
      version: "9.9.9",
      testCount: 999,
      badgeVersion: "2.26.0",
      badgeCount: 269,
    });
    try {
      const result = runCliAgainst(root);
      assert.strictEqual(
        result.status,
        1,
        `Expected exit 1 (both mismatches); got ${result.status}.\nstdout: ${result.stdout}\nstderr: ${result.stderr}`,
      );
      assert.match(
        result.stderr,
        /check-readme-parity: FAIL version badge — README has v2\.26\.0, expected v9\.9\.9/,
      );
      assert.match(
        result.stderr,
        /check-readme-parity: FAIL test count — README has 269, expected 999/,
      );
      const failLines = result.stderr
        .split("\n")
        .filter((l) => l.includes("check-readme-parity: FAIL"));
      assert.strictEqual(failLines.length, 2, `expected exactly 2 FAIL lines:\n${result.stderr}`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // --- W14: the two failure modes must not print the same sentence ----------

  it("real CLI FAIL: NO version badge at all -> `(no badge found)`, not `README has v`", () => {
    const root = makeFixtureRoot({
      version: "2.26.0",
      testCount: 269,
      readme:
        "# Skill\n\nNo badges here at all.\n" +
        "[![Tests](https://img.shields.io/badge/tests-269%20passing-brightgreen.svg)](x)\n",
    });
    try {
      const result = runCliAgainst(root);
      assert.strictEqual(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
      assert.match(
        result.stderr,
        /check-readme-parity: FAIL version badge — README has \(no badge found\), expected v2\.26\.0/,
      );
      // The old message read "README has v, expected v2.26.0" — as if the file
      // contained a bare "v". That exact shape must be gone.
      assert.doesNotMatch(result.stderr, /README has v,/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("real CLI FAIL: NO test badge at all -> `(no badge found)`, not `README has NaN`", () => {
    const root = makeFixtureRoot({
      version: "2.26.0",
      testCount: 269,
      readme:
        "[![Skill](https://img.shields.io/badge/Skill-v2.26.0-green.svg)](CHANGELOG.md)\n" +
        "No test badge on this page.\n",
    });
    try {
      const result = runCliAgainst(root);
      assert.strictEqual(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
      assert.match(
        result.stderr,
        /check-readme-parity: FAIL test count — README has \(no badge found\), expected 269/,
      );
      assert.doesNotMatch(result.stderr, /README has NaN/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("W14 does not swallow the wrong-value case: a badge with the WRONG version still prints the comparison", () => {
    const root = makeFixtureRoot({
      version: "9.9.9",
      testCount: 999,
      badgeVersion: "2.26.0",
      badgeCount: 269,
    });
    try {
      const result = runCliAgainst(root);
      assert.match(
        result.stderr,
        /FAIL version badge — README has v2\.26\.0, expected v9\.9\.9/,
      );
      assert.match(result.stderr, /FAIL test count — README has 269, expected 999/);
      assert.doesNotMatch(result.stderr, /no badge found/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("checkVersionBadge/checkTestCount report `found` so callers can tell the two failures apart", () => {
    const none = "# Skill\n\nnothing here\n";
    assert.deepStrictEqual(checkVersionBadge(none, "1.2.3"), {
      ok: false,
      found: false,
      readmeVersion: "",
      expected: "1.2.3",
    });
    const t = checkTestCount(none, 7);
    assert.strictEqual(t.found, false);
    assert.ok(Number.isNaN(t.readmeCount));
    const real = readFileSync(join(repoRoot, "README.md"), "utf8");
    assert.strictEqual(checkVersionBadge(real, "0.0.0").found, true);
    assert.strictEqual(checkTestCount(real, -1).found, true);
  });

  it("HTML <img> badges: accepted, wrong value rejected, both attribute orders", () => {
    const v = '<img alt="Skill Version" src="https://img.shields.io/badge/Skill-v2.67.0-green.svg">';
    const t = '<img src="https://img.shields.io/badge/tests-1070%20passing-brightgreen.svg" alt="Tests" width="90">';
    assert.deepStrictEqual(checkVersionBadge(v, "2.67.0"), { ok: true, found: true, readmeVersion: "2.67.0", expected: "2.67.0" });
    assert.strictEqual(checkVersionBadge(v, "2.68.0").ok, false);
    assert.strictEqual(checkVersionBadge(v, "2.68.0").readmeVersion, "2.67.0");
    assert.strictEqual(checkTestCount(t, 1070).ok, true);
    assert.strictEqual(checkTestCount(t, 1071).ok, false);
    assert.strictEqual(checkTestCount(t, 1071).readmeCount, 1070);
  });

  it("HTML badge gate stays anchored: non-shields host, other tag, and bare strings are not badges", () => {
    const other = '<img alt="x" src="https://example.com/badge/Skill-v2.67.0-green.svg">';
    assert.strictEqual(checkVersionBadge(other, "2.67.0").found, false);
    // the shields host in a DIFFERENT tag must not satisfy a label in this one
    const split = '<img src="https://img.shields.io/badge/License-x-blue.svg"> <a href="Skill-v2.67.0-green.svg">';
    assert.strictEqual(checkVersionBadge(split, "2.67.0").found, false);
    const notImg = '<a src="https://img.shields.io/badge/Skill-v2.67.0-green.svg">';
    assert.strictEqual(checkVersionBadge(notImg, "2.67.0").found, false);
    const bare = "Use `Skill-v2.67.0-green.svg` and tests-1070%20passing- in prose.";
    assert.strictEqual(checkVersionBadge(bare, "2.67.0").found, false);
    assert.strictEqual(checkTestCount(bare, 1070).found, false);
  });

  it("a badge inside a fenced block or an HTML comment is not a badge", () => {
    const badge = "![Skill](https://img.shields.io/badge/Skill-v2.67.0-green.svg)";
    const tbadge = "![T](https://img.shields.io/badge/tests-1070%20passing-green.svg)";
    for (const wrap of [(b) => "```\n" + b + "\n```", (b) => "<!-- " + b + " -->", (b) => "~~~\n" + b + "\n~~~"]) {
      assert.strictEqual(checkVersionBadge(wrap(badge), "2.67.0").ok, false);
      assert.strictEqual(checkVersionBadge(wrap(badge), "2.67.0").found, false);
      assert.strictEqual(checkTestCount(wrap(tbadge), 1070).ok, false);
    }
    // a real badge after a fenced decoy still passes
    assert.strictEqual(checkVersionBadge("```\nx\n```\n" + badge, "2.67.0").ok, true);
  });

  it("an empty or malformed expected VERSION never passes", () => {
    assert.strictEqual(checkVersionBadge("nothing", "").ok, false);
    assert.strictEqual(checkVersionBadge("![Skill](https://img.shields.io/badge/Skill-v2.67.0-green.svg)", "").ok, false);
    assert.strictEqual(checkTestCount("nothing", NaN).ok, false);
  });

  it("CLI: a TEST_COUNT with trailing junk (\"5abc\") fails instead of parsing as 5", () => {
    const root = makeFixtureRoot({ version: "1.0.0", testCount: "5abc", badgeVersion: "1.0.0", badgeCount: 5 });
    try {
      const r = runCliAgainst(root);
      assert.strictEqual(r.status, 1);
      assert.match(r.stderr, /TEST_COUNT/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("CLI: an empty VERSION file fails instead of printing PASS", () => {
    const root = makeFixtureRoot({ version: "", testCount: 5, badgeVersion: "1.0.0", badgeCount: 5 });
    try {
      const r = spawnSync(process.execPath, [script], { env: { ...process.env, IP_CHECK_README_PARITY_ROOT: root }, encoding: "utf8" });
      assert.strictEqual(r.status, 1);
      assert.match(r.stderr, /FAIL — VERSION/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  for (const missing of ["VERSION", "TEST_COUNT", "README.md"]) {
    it(`CLI: a missing ${missing} -> one FAIL line naming it, exit 1, no stack trace`, () => {
      const root = makeFixtureRoot({ version: "1.0.0", testCount: 5, badgeVersion: "1.0.0", badgeCount: 5 });
      try {
        rmSync(join(root, missing));
        const r = runCliAgainst(root);
        assert.strictEqual(r.status, 1, `stdout: ${r.stdout}\nstderr: ${r.stderr}`);
        assert.match(r.stderr, new RegExp(`check-readme-parity: FAIL — ${missing.replace(".", "\\.")} unreadable \\(ENOENT\\)`));
        assert.doesNotMatch(r.stderr, /^\s+at /m);
        assert.strictEqual(r.stderr.trim().split("\n").length, 1);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
