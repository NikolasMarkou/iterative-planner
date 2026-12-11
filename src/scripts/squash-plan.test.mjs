#!/usr/bin/env node
// Tests for squash-plan.mjs, run against throwaway git repos.
// Run: node --test src/scripts/squash-plan.test.mjs
// Requires: Node.js 20.11+ (import.meta.dirname), git on PATH.
//
// Every repo lives in its own temp dir with its own HOME (a .gitconfig there sets user.name,
// user.email, init.defaultBranch and commit.gpgsign=false), GIT_CONFIG_NOSYSTEM=1 and no inherited
// GIT_* variables, so the developer's git config cannot change a result. The few tests that call
// planSquash()/applySquash() in this process swap the same variables into process.env for the call.
// Every CLI run except a dry run, a usage error, [bad-plan-id] and [no-plans-dir] appends a
// `- SQUASH RESULT` line to the plan's state.md, so a refusal or an error is checked against
// fx.recorded(): git exactly as before, and state.md changed by that one line only.

import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { applySquash, parseLog, planHash, planSquash, planTag } from "./squash-plan.mjs";

const SCRIPT = resolve(import.meta.dirname, "squash-plan.mjs");
const BOOTSTRAP = resolve(import.meta.dirname, "bootstrap.mjs");
const VALIDATE = resolve(import.meta.dirname, "validate-plan.mjs");

for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
process.env.GIT_CONFIG_NOSYSTEM = "1";

const ID = "plan-2026-12-01T101010-abcd1234";
const TAG = "plan-2026-12-01-abcd1234";
const GITIGNORE = "plans/*\n!plans/ANCHORS.md\n";
const STATE_CLOSED = [
  "# Current State: CLOSE",
  "## Iteration: 1",
  "## Current Plan Step: 3",
  "## Last Transition: REFLECT → CLOSE (2026-12-01T12:00:00Z)",
  "## Transition History:",
  "- INIT → EXPLORE (task started)",
  "<!-- trailing template comment",
  "- EXPLORE → PLAN (example, YYYY-MM-DDTHH:MM:SSZ) -->",
  "- REFLECT → CLOSE (bootstrap close)",
  "",
].join("\n");

const created = [];
process.on("exit", () => { for (const d of created) rmSync(d, { recursive: true, force: true }); });

/**
 * A temp dir holding an isolated HOME and one repo with a base history:
 * `init` (root: .gitignore, a.txt, plans/ANCHORS.md) then `base work`, unless `base: false`.
 */
function fixture({ base = true } = {}) {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "ip-squash-test-")));
  created.push(tmp);
  const home = join(tmp, "home");
  mkdirSync(join(home, ".gnupg"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, ".gitconfig"), [
    "[user]", "\tname = Test Runner", "\temail = runner@example.com",
    "[init]", "\tdefaultBranch = main",
    "[commit]", "\tgpgsign = false",
    "[tag]", "\tgpgsign = false",
    '[protocol "file"]', "\tallow = always",
    "",
  ].join("\n"));
  const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), GNUPGHOME: join(home, ".gnupg"), GIT_CONFIG_NOSYSTEM: "1" };
  const repo = join(tmp, "repo");
  mkdirSync(repo);
  const fx = {
    tmp, home, env, repo,
    /** git in `cwd`; throws on a non-zero exit unless `allowFail`. */
    git(args, cwd = repo, { allowFail = false, input } = {}) {
      const r = spawnSync("git", args, { cwd, env, encoding: "utf8", input });
      if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(" ")} failed: ${r.stderr}`);
      return allowFail ? r : r.stdout.trim();
    },
    write(rel, content, cwd = repo) { mkdirSync(dirname(join(cwd, rel)), { recursive: true }); writeFileSync(join(cwd, rel), content); },
    /** Write files, stage them, commit with `subject` (plus an optional body, author and author date); returns the full hash. */
    commit(subject, files = {}, cwd = repo, { body, author, date } = {}) {
      const names = Object.keys(files).length ? files : { "a.txt": `${subject}\n` };
      for (const [f, c] of Object.entries(names)) fx.write(f, c, cwd);
      fx.git(["add", "-f", "--", ...Object.keys(names)], cwd);
      const extra = [...(author ? [`--author=${author}`] : []), ...(date ? [`--date=${date}`] : [])];
      fx.git(["commit", "-q", "--cleanup=verbatim", ...extra, "-F", "-"], cwd, { input: body ? `${subject}\n\n${body}\n` : `${subject}\n` });
      return fx.git(["rev-parse", "HEAD"], cwd);
    },
    /** n step commits of plan `id` (tag defaults to the plan's own); returns hashes oldest first. */
    steps(n, { tag = TAG, cwd = repo, from = 1 } = {}) {
      const out = [];
      for (let i = from; i < from + n; i++) out.push(fx.commit(`[${tag}/iter-1/step-${i}] step ${i}`, { [`s${i}.txt`]: `step ${i}\n` }, cwd));
      return out;
    },
    /** A plan directory under `<root>/plans/` with a state.md (closed by default). */
    plan(id = ID, { state = STATE_CLOSED, root = repo, pointer = false, goal } = {}) {
      fx.write(join("plans", id, "state.md"), state, root);
      if (goal) fx.write(join("plans", id, "plan.md"), `# Plan v1\n\n## Goal\n${goal}\n\n## Steps\n1. x\n`, root);
      if (pointer) fx.write(join("plans", ".current_plan"), `${id}\n`, root);
      return join(root, "plans", id);
    },
    /** Run the CLI from `cwd`; `extraEnv` is laid over the fixture's environment (a PATH shim, say). */
    run(args, cwd = repo, extraEnv = {}) {
      const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env: { ...env, ...extraEnv }, encoding: "utf8" });
      return { status: r.status, stdout: r.stdout, stderr: r.stderr };
    },
    /** Everything a dry run must leave as it was: git (HEAD, refs, index, status) and state.md. */
    snapshot(cwd = repo, id = ID, root = cwd) {
      let state = null;
      try { state = readFileSync(join(root, "plans", id, "state.md"), "utf8"); } catch { /* none */ }
      return {
        head: fx.git(["rev-parse", "HEAD"], cwd),
        symref: fx.git(["symbolic-ref", "-q", "HEAD"], cwd, { allowFail: true }).stdout.trim(),
        refs: fx.git(["for-each-ref", "--format=%(refname) %(objectname)"], cwd),
        index: fx.git(["ls-files", "-s"], cwd),
        status: fx.git(["status", "--porcelain"], cwd),
        state,
      };
    },
    /**
     * The snapshot a run `r` that records its outcome and changes nothing in git must leave: `before`,
     * with one `- SQUASH RESULT (<time>): <result>` line closing state.md's history, where <result> is
     * the run's first output line, or `exit 1: <first error line>` after exit 1. The time is read back
     * from the file and must be an ISO time to the second. A missing state.md stays missing.
     */
    recorded(before, r, root = repo, id = ID) {
      if (before.state === null) return before;
      const now = readFileSync(join(root, "plans", id, "state.md"), "utf8");
      const time = [...now.matchAll(/^- SQUASH RESULT \((\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)\): /gm)].pop()?.[1] ?? "(no SQUASH RESULT line)";
      const result = r.status === 1 ? `exit 1: ${r.stderr.split("\n")[0]}` : r.stdout.split("\n")[0];
      return { ...before, state: `${before.state.trimEnd()}\n- SQUASH RESULT (${time}): ${result}\n` };
    },
    /** Call fn with this fixture's HOME and friends in process.env (for in-process API calls). */
    inEnv(fn) {
      const keys = ["HOME", "XDG_CONFIG_HOME", "GNUPGHOME"];
      const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
      for (const k of keys) process.env[k] = env[k];
      try { return fn(); } finally { for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
    },
  };
  fx.git(["init", "-q"]);
  if (base) {
    fx.commit("init", { ".gitignore": GITIGNORE, "a.txt": "a\n", "plans/ANCHORS.md": "# Anchors\n" });
    fx.base = fx.commit("base work", { "b.txt": "b\n" });
  }
  return fx;
}

/** A repo with a closed plan and three step commits on main. */
function threeSteps(opts = {}) {
  const fx = fixture();
  fx.plan(ID, opts);
  fx.steps(3);
  fx.old = fx.git(["rev-parse", "HEAD"]);
  return fx;
}

const lines = (s) => s.split("\n").filter(Boolean);
/** The start of a `- SQUASH RESULT` line, up to and including the `: ` before the recorded result. */
const RESULT_RE = /^- SQUASH RESULT \(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\): /;
/** state.md's `- SQUASH` lines (the SQUASH line and the SQUASH RESULT lines), in file order. */
const squashLines = (fx, root = fx.repo) => readFileSync(join(root, "plans", ID, "state.md"), "utf8").split("\n").filter((l) => l.startsWith("- SQUASH"));

// --- case 1: happy path, plus the dry run -----------------------------------

test("squash: three steps become one commit on the same tree, parented on the base", () => {
  const fx = threeSteps({ goal: "Ship the widget" });
  const steps = fx.git(["log", "--reverse", "--format=%H", `${fx.base}..HEAD`]).split("\n");
  const before = fx.snapshot();

  const dry = fx.run(["--plan", ID, "--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /^SQUASH:DRY-RUN 3 commits /);
  assert.deepEqual(fx.snapshot(), before, "a dry run changes nothing");

  const r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^SQUASH:OK [0-9a-f]{7} replaces 3 commits /);
  assert.equal(fx.git(["rev-parse", "HEAD^{tree}"]), fx.git(["rev-parse", `${fx.old}^{tree}`]));
  assert.equal(fx.git(["rev-parse", "HEAD^"]), fx.base);
  assert.equal(fx.git(["rev-list", "--count", `${fx.base}..HEAD`]), "1");
  assert.equal(fx.git(["symbolic-ref", "--short", "HEAD"]), "main");

  const msg = fx.git(["log", "-1", "--format=%B"]);
  assert.equal(msg.split("\n")[0], `[${TAG}] Ship the widget`);
  const listed = msg.split("\n").filter((l) => l.startsWith("- ["));
  assert.deepEqual(listed, steps.map((h, i) => `- [${TAG}/iter-1/step-${i + 1}] step ${i + 1} (was ${h.slice(0, 7)})`), "oldest first, each with its old hash");
  const trailers = fx.git(["interpret-trailers", "--parse"], fx.repo, { input: msg });
  assert.match(trailers, new RegExp(`^Plan: ${ID}$`, "m"));
  assert.match(trailers, new RegExp(`^Squashed-From: ${fx.base.slice(0, 7)}\\.\\.${fx.old.slice(0, 7)}$`, "m"));
});

// --- case 2: dirty, staged and untracked files ------------------------------

test("squash: dirty, staged and untracked files are unchanged and stay out of the commit", () => {
  const fx = threeSteps();
  fx.write("a.txt", "dirty\n");
  fx.write("staged.txt", "staged\n");
  fx.git(["add", "staged.txt"]);
  fx.write("untracked.txt", "u\n");
  const status = fx.git(["status", "--porcelain"]);
  const index = fx.git(["ls-files", "-s"]);
  const r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fx.git(["status", "--porcelain"]), status);
  assert.equal(fx.git(["ls-files", "-s"]), index);
  assert.equal(fx.git(["rev-parse", "HEAD^{tree}"]), fx.git(["rev-parse", `${fx.old}^{tree}`]));
  assert.equal(readFileSync(join(fx.repo, "a.txt"), "utf8"), "dirty\n");
});

// --- case 3: backup ref, gc, undo -------------------------------------------

test("squash: the backup ref keeps the old tip through gc, and the printed undo restores it", () => {
  const fx = threeSteps();
  fx.write("a.txt", "dirty\n");
  const status = fx.git(["status", "--porcelain"]);
  const r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fx.git(["rev-parse", `refs/plans/${ID}`]), fx.old);
  fx.git(["reflog", "expire", "--expire=now", "--all"]);
  fx.git(["gc", "-q", "--prune=now"]);
  assert.equal(fx.git(["cat-file", "-t", fx.old]), "commit");
  const undo = /undo: git (update-ref HEAD \S+ \S+)/.exec(r.stdout);
  assert.ok(undo, r.stdout);
  fx.git(undo[1].split(" "));
  assert.equal(fx.git(["rev-parse", "HEAD"]), fx.old);
  assert.equal(fx.git(["status", "--porcelain"]), status);
});

// --- case 4: --no-backup-ref -------------------------------------------------

test("squash --no-backup-ref: no ref, and the SQUASH line does not claim one", () => {
  const fx = threeSteps();
  const r = fx.run(["--plan", ID, "--no-backup-ref"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fx.git(["for-each-ref", "refs/plans"]), "");
  const state = readFileSync(join(fx.repo, "plans", ID, "state.md"), "utf8");
  const sq = state.split("\n").find((l) => l.startsWith("- SQUASH"));
  assert.ok(sq, state);
  assert.doesNotMatch(sq, /originals kept/);
  assert.match(sq, /^- SQUASH \(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\): 3 commits [0-9a-f]{7}\.\.[0-9a-f]{7} into [0-9a-f]{7}$/);
  assert.doesNotMatch(sq, /→|->/, "history note lines stay arrow-free");
});

// --- case 5: NOOPs ------------------------------------------------------------

test("squash: a re-run is NOOP [already-squashed], and changes nothing in git", () => {
  const fx = threeSteps();
  assert.equal(fx.run(["--plan", ID]).status, 0);
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^SQUASH:NOOP \[already-squashed\] /);
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
});

test("squash: one step commit is NOOP [single-commit]; no tagged commit is NOOP [no-commits]", () => {
  const fx = fixture();
  fx.plan();
  let before = fx.snapshot();
  let r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^SQUASH:NOOP \[no-commits\] /);
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
  fx.steps(1);
  before = fx.snapshot();
  r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^SQUASH:NOOP \[single-commit\] /);
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
});

// --- case 6, SQ-2, SQ-4: refusals --------------------------------------------

/**
 * Each refusal: exit 2, its slug, HEAD, refs, index and status exactly as before, and state.md as
 * before plus its `- SQUASH RESULT` line; [bad-plan-id] and [no-plans-dir] come before the plan folder
 * is known and leave state.md exactly as it was.
 */
const REFUSALS = [
  ["bad-plan-id", "uppercase hash in --plan", (fx) => { fx.args = ["--plan", "plan-2026-12-01T101010-ABCD1234"]; }],
  ["plan-open", "pointer names the plan", (fx) => { fx.plan(ID, { pointer: true }); }],
  ["plan-not-closed", "state.md reads REFLECT", (fx) => { fx.plan(ID, { state: STATE_CLOSED.replace("# Current State: CLOSE", "# Current State: REFLECT") }); }],
  ["plan-not-closed", "retired plan: no plan dir", (fx) => { rmSync(join(fx.repo, "plans", ID), { recursive: true }); }],
  ["no-plans-dir", "run from a folder with no plans/", (fx) => { mkdirSync(join(fx.repo, "sub")); fx.cwd = join(fx.repo, "sub"); }],
  ["detached-head", "detached HEAD", (fx) => { fx.git(["checkout", "-q", "--detach"]); }],
  ["in-progress-op", "MERGE_HEAD present", (fx) => { writeFileSync(join(fx.repo, ".git", "MERGE_HEAD"), `${fx.base}\n`); }],
  ["in-progress-op", "rebase-merge dir present", (fx) => { mkdirSync(join(fx.repo, ".git", "rebase-merge")); }],
  ["not-at-tip", "foreign commit on top", (fx) => { fx.commit("foreign on top"); }],
  ["not-at-tip", "SQ-4 hand-made squash subject on top", (fx) => { fx.commit(`[${TAG}] close: anchors`); }],
  ["non-contiguous", "foreign commit between steps", (fx) => { fx.commit("foreign between"); fx.steps(1, { from: 4 }); }],
  ["referenced", "lightweight tag on a middle step", (fx) => { fx.git(["tag", "v1", "HEAD~1"]); }],
  ["referenced", "annotated tag on the tip", (fx) => { fx.git(["tag", "-a", "-m", "release", "v2", "HEAD"]); }],
  ["referenced", "branch at the oldest step", (fx) => { fx.git(["branch", "other", "HEAD~2"]); }],
  ["referenced", "remote-tracking ref at the oldest step", (fx) => { fx.git(["update-ref", "refs/remotes/origin/main", "HEAD~2"]); }],
];

for (const [slug, label, setup] of REFUSALS) {
  test(`squash refuses [${slug}] and changes nothing in git: ${label}`, () => {
    const fx = threeSteps();
    fx.cwd = fx.repo; fx.args = ["--plan", ID];
    setup(fx);
    const before = fx.snapshot(fx.repo, ID, fx.repo);
    const r = fx.run(fx.args, fx.cwd);
    assert.equal(r.status, 2, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, new RegExp(`^SQUASH:REFUSED \\[${slug}\\] `));
    const unrecorded = slug === "bad-plan-id" || slug === "no-plans-dir";
    assert.deepEqual(fx.snapshot(fx.repo, ID, fx.repo), unrecorded ? before : fx.recorded(before, r));
  });
}

test("squash refuses [merge-in-range] when a merge sits inside the plan's commits", () => {
  const fx = fixture();
  fx.plan();
  fx.steps(1);
  fx.git(["checkout", "-q", "-b", "side"]);
  fx.commit("side work", { "side.txt": "s\n" });
  fx.git(["checkout", "-q", "main"]);
  fx.git(["merge", "-q", "--no-ff", "-m", `[${TAG}/iter-1/step-2] merge side`, "side"]);
  fx.git(["branch", "-q", "-D", "side"]);
  fx.steps(1, { from: 3 });
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:REFUSED \[merge-in-range\] /);
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
});

test("squash refuses [root-commit] when the plan's first commit is the root", () => {
  const fx = fixture({ base: false });
  fx.plan();
  fx.steps(2);
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:REFUSED \[root-commit\] /);
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
});

// --- case 7 / SQ-1: linked worktree and submodule mid-merge -----------------

test("SQ-1: a linked worktree in the middle of a merge refuses [in-progress-op]", () => {
  const fx = fixture();
  const wt = join(fx.tmp, "wt");
  fx.git(["worktree", "add", "-q", "-b", "feat", wt]);
  fx.git(["checkout", "-q", "-b", "other"]);
  fx.commit("other side", { "a.txt": "theirs\n" });
  fx.git(["checkout", "-q", "main"]);
  fx.plan(ID, { root: wt });
  fx.steps(2, { cwd: wt });
  fx.commit(`[${TAG}/iter-1/step-3] touch a`, { "a.txt": "ours\n" }, wt);
  const m = fx.git(["merge", "other"], wt, { allowFail: true });
  assert.notEqual(m.status, 0, "the merge must stop on a conflict");
  assert.ok(fx.git(["rev-parse", "--git-path", "MERGE_HEAD"], wt).startsWith("/"), "a linked worktree's git-path is absolute");
  const before = fx.snapshot(wt);
  const r = fx.run(["--plan", ID], wt);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:REFUSED \[in-progress-op\] .*MERGE_HEAD/);
  assert.deepEqual(fx.snapshot(wt), fx.recorded(before, r, wt));
});

test("SQ-1: a submodule with a merge in progress refuses [in-progress-op]", () => {
  const fx = fixture();
  const src = join(fx.tmp, "subsrc");
  mkdirSync(src);
  fx.git(["init", "-q"], src);
  fx.commit("init", { ".gitignore": GITIGNORE, "x.txt": "x\n" }, src);
  fx.git(["submodule", "add", "-q", src, "sm"]);
  fx.git(["commit", "-q", "-m", "add sm"]);
  const sm = join(fx.repo, "sm");
  fx.git(["checkout", "-q", "-B", "main"], sm);
  fx.commit("sub base", { "y.txt": "y\n" }, sm);
  fx.plan(ID, { root: sm });
  fx.steps(3, { cwd: sm });
  const gp = fx.git(["rev-parse", "--git-path", "MERGE_HEAD"], sm);
  const abs = resolve(sm, gp);
  assert.ok(!abs.startsWith(sm + "/"), `a submodule's git dir lives outside its work tree (${abs})`);
  writeFileSync(abs, `${fx.git(["rev-parse", "HEAD~1"], sm)}\n`);
  const before = fx.snapshot(sm);
  const r = fx.run(["--plan", ID], sm);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:REFUSED \[in-progress-op\] .*MERGE_HEAD/);
  assert.deepEqual(fx.snapshot(sm), fx.recorded(before, r, sm));
});

// --- SQ-2: a project root below the git toplevel ----------------------------

test("SQ-2: a project in a subfolder with its pointer naming the plan refuses [plan-open]", () => {
  const fx = fixture();
  const app = join(fx.repo, "app");
  fx.commit("app", { "app/.gitignore": GITIGNORE, "app/plans/ANCHORS.md": "# Anchors\n" });
  fx.plan(ID, { root: app, pointer: true });
  fx.steps(3);
  const before = fx.snapshot(fx.repo, ID, app);
  const r = fx.run(["--plan", ID], app);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:REFUSED \[plan-open\] /);
  assert.deepEqual(fx.snapshot(fx.repo, ID, app), fx.recorded(before, r, app));
});

test("SQ-2: a closed plan in a subfolder project squashes, and --with-anchors adds that project's ANCHORS.md", () => {
  const fx = fixture();
  const app = join(fx.repo, "app");
  fx.commit("app", { "app/.gitignore": GITIGNORE, "app/plans/ANCHORS.md": "# Anchors\n" });
  fx.plan(ID, { root: app });
  fx.steps(3);
  const old = fx.git(["rev-parse", "HEAD"]);
  fx.write("plans/ANCHORS.md", "# Anchors\n- new anchor\n", app);
  const r = fx.run(["--plan", ID, "--with-anchors"], app);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /\(\+ app\/plans\/ANCHORS\.md\)/);
  assert.equal(fx.git(["diff", "--name-only", old, "HEAD"]), "app/plans/ANCHORS.md");
  assert.match(readFileSync(join(app, "plans", ID, "state.md"), "utf8"), /^- SQUASH /m);
});

// --- case 8: compare-and-swap ------------------------------------------------

test("squash: a commit made between planning and applying fails the compare-and-swap; nothing moves", () => {
  const fx = threeSteps();
  const p = fx.inEnv(() => planSquash({ root: fx.repo, planId: ID }));
  const racer = fx.commit("racing commit");
  const state = readFileSync(join(fx.repo, "plans", ID, "state.md"), "utf8");
  assert.throws(() => fx.inEnv(() => applySquash(p)), /the branch moved while squashing; nothing in git was changed/);
  assert.equal(fx.git(["rev-parse", "HEAD"]), racer);
  assert.equal(fx.git(["for-each-ref", "refs/plans"]), "", "the fresh backup ref is dropped");
  assert.equal(readFileSync(join(fx.repo, "plans", ID, "state.md"), "utf8"), state);
});

// --- case 9: --with-anchors ---------------------------------------------------

test("squash --with-anchors: only plans/ANCHORS.md is added; another staged file stays staged and out", () => {
  const fx = threeSteps();
  fx.write("plans/ANCHORS.md", "# Anchors\n- one\n");
  fx.write("s.txt", "staged\n");
  fx.git(["add", "s.txt"]);
  const r = fx.run(["--plan", ID, "--with-anchors"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(fx.git(["diff", "--name-only", fx.old, "HEAD"]), "plans/ANCHORS.md");
  assert.equal(fx.git(["show", "HEAD:plans/ANCHORS.md"]), "# Anchors\n- one");
  assert.deepEqual(lines(fx.git(["status", "--porcelain"])), ["A  s.txt"]);
});

/** Run the restore command an [anchors-deleted] reason printed; HEAD's ANCHORS.md is back in the index and the working tree. */
function restoreAsPrinted(fx, r) {
  const m = /restore the committed copy to the working tree and the index with: git (.+)$/m.exec(r.stdout);
  assert.ok(m, r.stdout);
  assert.equal(m[1], "restore --staged --worktree -- :/plans/ANCHORS.md");
  fx.git(m[1].split(" "));
  assert.equal(fx.git(["hash-object", "--", "plans/ANCHORS.md"]), fx.git(["rev-parse", "HEAD:plans/ANCHORS.md"]));
  assert.equal(fx.git(["status", "--porcelain", "--untracked-files=all", "--", "plans/ANCHORS.md"]), "");
}

test("pass-3 note 4: before a squash, a deleted ANCHORS.md (staged or not) refuses [anchors-deleted] on the dry run and the run, changing nothing in git; the printed restore works and the squash then runs", () => {
  for (const remove of [(fx) => rmSync(join(fx.repo, "plans", "ANCHORS.md")), (fx) => fx.git(["rm", "-q", "--", "plans/ANCHORS.md"])]) {
    const fx = threeSteps();
    remove(fx);
    const before = fx.snapshot();
    let r;
    for (const dry of [true, false]) {
      r = fx.run(["--plan", ID, "--with-anchors", ...(dry ? ["--dry-run"] : [])]);
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stdout, /^SQUASH:REFUSED \[anchors-deleted\] the plan was not squashed and nothing in git was changed; plans\/ANCHORS\.md is missing from the working tree, but it is the committed manifest that keeps decision anchors resolving once plan folders are gone, so no commit should record its deletion; restore the committed copy to the working tree and the index with: git restore --staged --worktree -- :\/plans\/ANCHORS\.md\n$/);
      assert.deepEqual(fx.snapshot(), dry ? before : fx.recorded(before, r));
    }
    restoreAsPrinted(fx, r);
    const ok = fx.run(["--plan", ID, "--with-anchors"]);
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /^SQUASH:OK [0-9a-f]{7} replaces 3 commits \S+ on main$/m, "nothing pending, so no + plans/ANCHORS.md");
    assert.equal(fx.git(["rev-parse", "HEAD^{tree}"]), fx.git(["rev-parse", `${fx.old}^{tree}`]));
  }
  // Without --with-anchors the file is not looked at: the squash runs on the old tip's tree, and the deletion stays as it was.
  const fy = threeSteps();
  rmSync(join(fy.repo, "plans", "ANCHORS.md"));
  const r = fy.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(fy.git(["rev-parse", "HEAD^{tree}"]), fy.git(["rev-parse", `${fy.old}^{tree}`]));
  assert.equal(fy.git(["diff", "--name-status"]), "D\tplans/ANCHORS.md", "still deleted in the working tree, and only there");
});

// --- case 11: signing -----------------------------------------------------------

test("squash: commit.gpgsign=true with no usable key is exit 1 and changes nothing", () => {
  const fx = threeSteps();
  fx.git(["config", "commit.gpgsign", "true"]);
  fx.git(["config", "user.signingkey", "0000000000000000DEAD"]);
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /^squash-plan: git commit-tree failed/);
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
});

// --- case 12: the SQUASH line in state.md ------------------------------------

test("state.md: the SQUASH line, then the SQUASH RESULT line, land after bootstrap's close line, and validate-plan output is unchanged by them", () => {
  const fx = fixture();
  const boot = (args) => spawnSync(process.execPath, [BOOTSTRAP, ...args], { cwd: fx.repo, env: fx.env, encoding: "utf8" });
  assert.equal(boot(["new", "Ship the widget"]).status, 0);
  const id = readFileSync(join(fx.repo, "plans", ".current_plan"), "utf8").trim();
  assert.equal(boot(["close"]).status, 0);
  fx.steps(2, { tag: planTag(id) });
  const r = fx.run(["--plan", id]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const file = join(fx.repo, "plans", id, "state.md");
  const text = readFileSync(file, "utf8");
  const ls = text.split("\n");
  const close = ls.findIndex((l) => / → CLOSE \(bootstrap close/.test(l));
  const squash = ls.findIndex((l) => l.startsWith("- SQUASH ("));
  const result = ls.findIndex((l) => l.startsWith("- SQUASH RESULT ("));
  const comment = ls.findIndex((l) => l.includes("-->"));
  assert.ok(comment >= 0 && close > comment, text);
  assert.equal(squash, close + 1, text);
  assert.equal(result, squash + 1, text);
  assert.equal(ls.slice(result + 1).filter(Boolean).length, 0, "the SQUASH RESULT line is the history's last line");

  const validate = () => spawnSync(process.execPath, [VALIDATE, id], { cwd: fx.repo, env: fx.env, encoding: "utf8" });
  const withLines = validate();
  writeFileSync(file, text.split("\n").filter((l) => !l.startsWith("- SQUASH ")).join("\n"));
  const without = validate();
  assert.equal(withLines.status, without.status);
  assert.equal(withLines.stdout, without.stdout);
});

test("state.md: the SQUASH and SQUASH RESULT lines go before a section that follows the history, and so does a refusal's RESULT line", () => {
  const fx = fixture();
  fx.plan(ID, { state: `${STATE_CLOSED}\n## Notes\nkept\n` });
  fx.steps(2);
  const r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  let ls = readFileSync(join(fx.repo, "plans", ID, "state.md"), "utf8").split("\n");
  const squash = ls.findIndex((l) => l.startsWith("- SQUASH ("));
  assert.equal(ls[squash - 1], "- REFLECT → CLOSE (bootstrap close)");
  assert.equal(ls[squash + 1].replace(RESULT_RE, ""), r.stdout.split("\n")[0]);
  assert.deepEqual(ls.slice(squash + 2), ["", "## Notes", "kept", ""]);
  fx.commit(`[${TAG}/close] on top`);
  const refused = fx.run(["--plan", ID]);
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  assert.match(refused.stdout, /^SQUASH:REFUSED \[tagged-after-squash\] /);
  ls = readFileSync(join(fx.repo, "plans", ID, "state.md"), "utf8").split("\n");
  assert.equal(ls[squash + 2].replace(RESULT_RE, ""), refused.stdout.split("\n")[0]);
  assert.deepEqual(ls.slice(squash + 3), ["", "## Notes", "kept", ""]);
});

// --- case 13 / SQ-8: which subjects belong to the plan ----------------------

test("SQ-8: an older plan with the same hash and another date is foreign, so it neither joins nor breaks the run", () => {
  const fx = fixture();
  fx.commit("[plan-2025-01-01-abcd1234/iter-1/step-1] older plan, same hash");
  fx.commit("between");
  fx.plan();
  fx.steps(3);
  const r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /replaces 3 commits/);
  assert.doesNotMatch(fx.git(["log", "-1", "--format=%B"]), /older plan/);
});

test("subjects: an other-date tag or a superstring hash at the tip is foreign ([not-at-tip])", () => {
  for (const subject of ["[plan-2025-01-01-abcd1234/iter-1/step-4] other date", "[plan-2026-12-01-xabcd1234/iter-1/step-4] superstring"]) {
    const fx = threeSteps();
    fx.commit(subject);
    const r = fx.run(["--plan", ID]);
    assert.equal(r.status, 2, subject);
    assert.match(r.stdout, /^SQUASH:REFUSED \[not-at-tip\] 3 commit/, subject);
  }
});

test("subjects: a legacy plan id takes both tag spellings, a kept time segment and /close", () => {
  const legacy = "plan_2026-12-01_abcd1234";
  const fx = fixture();
  fx.plan(legacy);
  fx.commit("[plan-2026-12-01-abcd1234/iter-1/step-1] dash form");
  fx.commit("[plan_2026-12-01_abcd1234/iter-1/step-2] underscore form");
  fx.commit("[plan-2026-12-01-101010-abcd1234/iter-1/step-3] kept time");
  fx.commit("[plan-2026-12-01T101010-abcd1234/iter-1/step-4] T time");
  fx.commit("[plan-2026-12-01-abcd1234/close] anchors");
  const r = fx.run(["--plan", legacy]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /replaces 5 commits/);
  assert.equal(fx.git(["log", "-1", "--format=%s"]), `[${planTag(legacy)}] ${legacy}`);
  assert.equal(planTag(legacy), "plan-2026-12-01-abcd1234");
  assert.equal(planHash(legacy), "abcd1234");
});

// --- case 14: CLI usage ------------------------------------------------------

test("CLI: usage errors exit 1 before any git call and change nothing", () => {
  const fx = threeSteps();
  const before = fx.snapshot();
  const cases = [
    [],
    ["--plan"],
    ["--plan", "--dry-run"], // SQ-9
    ["--plan", "--with-anchors", ID], // SQ-9
    ["--plan", ID, "--plan", ID],
    ["--plan", ID, "--plan", "--dry-run"],
    ["--plan", ID, "stray"],
    [`--plan=${ID}`],
    ["--dry-run"],
  ];
  for (const args of cases) {
    const r = fx.run(args);
    assert.equal(r.status, 1, JSON.stringify(args));
    assert.match(r.stderr, /^Usage: node squash-plan\.mjs --plan <plan-id>/, JSON.stringify(args));
    assert.equal(r.stdout, "", JSON.stringify(args));
  }
  assert.deepEqual(fx.snapshot(), before);
  assert.ok(!existsSync(join(fx.repo, ".git", "refs", "plans")));
});

// --- SQ-5: original bodies, and one trailer block that git reads fully -------

test("SQ-5: bodies stay under their step line, indented; tricky body lines pass for neither a step line nor a trailer", () => {
  const fx = fixture();
  fx.plan();
  const h1 = fx.commit(`[${TAG}/iter-1/step-1] step 1`, { "s1.txt": "1\n" }, fx.repo, {
    body: "Why: the first reason.\n\nSecond paragraph.\nCo-authored-by: Bob <bob@example.com>",
  });
  const h2 = fx.commit(`[${TAG}/iter-1/step-2] step 2`, { "s2.txt": "2\n" });
  const h3 = fx.commit(`[${TAG}/iter-1/step-3] step 3`, { "s3.txt": "3\n" }, fx.repo, {
    body: [`[${TAG}/iter-1/step-9] quoted step subject`, `- [${TAG}/iter-1/step-8] quoted step line`, "Plan: plan-2020-01-01T000000-00000000", "---", "# a comment-looking line", "Signed-off-by: Carol <carol@example.com>"].join("\n"),
  });
  const r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const msg = fx.git(["log", "-1", "--format=%B"]);
  const s = (h) => h.slice(0, 7);
  assert.equal(msg, [
    `[${TAG}] ${ID}`,
    "",
    `Squashed 3 commits of ${ID}:`,
    "",
    `- [${TAG}/iter-1/step-1] step 1 (was ${s(h1)})`,
    "  Why: the first reason.",
    "",
    "  Second paragraph.",
    `- [${TAG}/iter-1/step-2] step 2 (was ${s(h2)})`,
    `- [${TAG}/iter-1/step-3] step 3 (was ${s(h3)})`,
    `  [${TAG}/iter-1/step-9] quoted step subject`,
    `  - [${TAG}/iter-1/step-8] quoted step line`,
    "  Plan: plan-2020-01-01T000000-00000000",
    "  ---",
    "  # a comment-looking line",
    "  Signed-off-by: Carol <carol@example.com>",
    "",
    `Plan: ${ID}`,
    `Squashed-From: ${s(fx.base)}..${s(h3)}`,
    "Co-authored-by: Bob <bob@example.com>",
  ].join("\n"));
  // Column-0 step lines are exactly the three originals; nothing in a body starts at column 0.
  assert.equal(msg.split("\n").filter((l) => /^[-*] \[plan/.test(l)).length, 3);
  assert.deepEqual(msg.split("\n").filter((l) => /^\[plan/.test(l)), [`[${TAG}] ${ID}`]);
  // git reads the whole final block as trailers, and nothing from the bodies.
  const trailers = fx.git(["interpret-trailers", "--parse"], fx.repo, { input: `${msg}\n` });
  assert.deepEqual(lines(trailers), [`Plan: ${ID}`, `Squashed-From: ${s(fx.base)}..${s(h3)}`, "Co-authored-by: Bob <bob@example.com>"]);
  // A re-run still sees its own squash (the indented `Plan:` body line is not the trailer it looks for).
  assert.match(fx.run(["--plan", ID]).stdout, /^SQUASH:NOOP \[already-squashed\] /);
});

// --- case 15 / SQ-6: authors become co-authors ------------------------------

test("SQ-6: other original authors become Co-authored-by trailers, deduplicated, oldest first; the runner is left out and the author date is not rewritten", () => {
  const fx = fixture();
  fx.plan();
  const alice = "Alice <alice@example.com>";
  fx.commit(`[${TAG}/iter-1/step-1] by alice`, { "s1.txt": "1\n" }, fx.repo, { author: alice, date: "2026-01-05T10:00:00Z" });
  fx.commit(`[${TAG}/iter-1/step-2] by runner, with carried co-authors`, { "s2.txt": "2\n" }, fx.repo, {
    body: "Co-authored-by: Bob <bob@example.com>\nco-authored-by: alice <ALICE@example.com>\nCo-authored-by: Test Runner <runner@example.com>",
  });
  fx.commit(`[${TAG}/iter-1/step-3] by dave`, { "s3.txt": "3\n" }, fx.repo, { author: "Dave <dave@example.com>", date: "2026-01-06T10:00:00Z" });
  fx.commit(`[${TAG}/iter-1/step-4] alice again`, { "s4.txt": "4\n" }, fx.repo, { author: alice, date: "2026-01-07T10:00:00Z" });
  const r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const msg = fx.git(["log", "-1", "--format=%B"]);
  const trailers = lines(fx.git(["interpret-trailers", "--parse"], fx.repo, { input: `${msg}\n` }));
  assert.deepEqual(trailers.filter((l) => l.startsWith("Co-authored-by:")), [
    `Co-authored-by: ${alice}`,
    "Co-authored-by: Bob <bob@example.com>",
    "Co-authored-by: Dave <dave@example.com>",
  ]);
  assert.doesNotMatch(msg, /^ {2}co-authored-by:/im, "carried co-author lines leave the bodies");
  assert.equal(fx.git(["log", "-1", "--format=%an <%ae>"]), "Test Runner <runner@example.com>");
  assert.notEqual(fx.git(["log", "-1", "--format=%aI"]).slice(0, 10), "2026-01-05", "the author date is not copied from the originals");
});

// --- case 10 / SQ-3: anchors appended after the squash ------------------------

test("SQ-3: --with-anchors on this plan's squash with ANCHORS.md changed refuses [anchors-after-squash], changes nothing in git, and the named commit works", () => {
  const fx = threeSteps();
  assert.equal(fx.run(["--plan", ID]).status, 0);
  fx.write("plans/ANCHORS.md", "# Anchors\n- late\n");
  fx.write("s.txt", "staged\n");
  fx.git(["add", "s.txt"]);
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID, "--with-anchors"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:REFUSED \[anchors-after-squash\] /);
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
  const cmd = /commit that one file by hand, under a subject with no plan tag: git (commit -m '([^']+)' -- (\S+))$/m.exec(r.stdout);
  assert.ok(cmd, r.stdout);
  assert.equal(cmd[2], `Record decision anchors for ${ID}`);
  fx.git(["commit", "-q", "-m", cmd[2], "--", cmd[3]]);
  assert.equal(fx.git(["diff", "--name-only", "HEAD~1", "HEAD"]), "plans/ANCHORS.md");
  assert.deepEqual(lines(fx.git(["status", "--porcelain"])), ["A  s.txt"], "the other staged file stays staged");
  // concern 7: the plain commit on top is not a plan commit, so the plan still reads as squashed,
  // and anchors appended later get the same refusal instead of a NOOP that leaves them uncommitted.
  let again = fx.run(["--plan", ID, "--with-anchors"]);
  assert.match(again.stdout, /^SQUASH:NOOP \[already-squashed\] /, again.stdout + again.stderr);
  fx.write("plans/ANCHORS.md", "# Anchors\n- late\n- later\n");
  const before2 = fx.snapshot();
  again = fx.run(["--plan", ID, "--with-anchors"]);
  assert.equal(again.status, 2, again.stdout + again.stderr);
  assert.match(again.stdout, /^SQUASH:REFUSED \[anchors-after-squash\] .*Record decision anchors for /);
  assert.deepEqual(fx.snapshot(), fx.recorded(before2, again));
  // Without pending anchors the squash tip is still a NOOP, never a refusal.
  const fy = threeSteps();
  assert.equal(fy.run(["--plan", ID]).status, 0);
  assert.match(fy.run(["--plan", ID, "--with-anchors"]).stdout, /^SQUASH:NOOP \[already-squashed\] /);
});

test("concern 7: tagged commits on top of the plan's own squash refuse [tagged-after-squash]; nothing in git changes, the backup ref included", () => {
  const fx = threeSteps();
  assert.equal(fx.run(["--plan", ID]).status, 0);
  const backup = fx.git(["rev-parse", `refs/plans/${ID}`]);
  // The hand commit the old [anchors-after-squash] message suggested (the /tmp/sqrev/r6 shape).
  fx.write("plans/ANCHORS.md", "# Anchors\n- late\n");
  fx.git(["commit", "-q", "-m", `[${TAG}/close] anchors`, "--", "plans/ANCHORS.md"]);
  fx.write("plans/ANCHORS.md", "# Anchors\n- late\n- later\n");
  let before = fx.snapshot();
  let r = fx.run(["--plan", ID, "--with-anchors"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:REFUSED \[tagged-after-squash\] \w{7} is already this plan's squash and 1 commit with this plan's step tag sits on top of it; a squashed plan is never squashed again, so nothing in git was changed; plans\/ANCHORS.md has uncommitted changes: commit that one file by hand, under a subject with no plan tag: git commit -m 'Record decision anchors for /);
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
  assert.equal(fx.git(["rev-parse", `refs/plans/${ID}`]), backup);
  // Two tagged commits on top and no backup ref to trip over: still refused, never squashed.
  fx.commit(`[${TAG}/close] more`, { "m.txt": "m\n" });
  before = fx.snapshot();
  r = fx.run(["--plan", ID, "--no-backup-ref"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:REFUSED \[tagged-after-squash\] .*2 commits with this plan's step tag sit on top/);
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
});

// --- SQ-7: an existing backup ref --------------------------------------------

test("SQ-7: squash, undo the branch only, add a fix commit, squash again: the backup ref moves forward", () => {
  const fx = threeSteps();
  const r1 = fx.run(["--plan", ID]);
  assert.equal(r1.status, 0, r1.stderr);
  fx.git(/undo: git (update-ref HEAD \S+ \S+)/.exec(r1.stdout)[1].split(" "));
  assert.equal(fx.git(["rev-parse", "HEAD"]), fx.old);
  const fix = fx.commit(`[${TAG}/iter-1/step-2.1] fix step 2`, { "fix.txt": "f\n" });
  const r2 = fx.run(["--plan", ID]);
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  assert.match(r2.stdout, /replaces 4 commits /);
  assert.equal(fx.git(["rev-parse", `refs/plans/${ID}`]), fix);
  assert.equal(fx.git(["rev-parse", "HEAD^"]), fx.base);
});

test("SQ-7: a backup ref outside the branch is exit 1 saying it may be the only copy, naming the keep command before `git update-ref -d`; nothing in git changes", () => {
  const fx = threeSteps();
  fx.git(["checkout", "-q", "-b", "elsewhere", fx.base]);
  const stray = fx.commit("unrelated", { "u.txt": "u\n" });
  fx.git(["checkout", "-q", "main"]);
  fx.git(["branch", "-q", "-D", "elsewhere"]);
  fx.git(["update-ref", `refs/plans/${ID}`, stray]);
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID]);
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /holds the original commits of an earlier squash of this plan and may be the only copy of them/);
  const keep = new RegExp(`To keep them, first run: git (update-ref refs/plans/${ID}-old refs/plans/${ID}) ''$`, "m").exec(r.stderr);
  assert.ok(keep, r.stderr);
  assert.match(r.stderr, new RegExp(`^Only then delete the ref with: git update-ref -d refs/plans/${ID}$`, "m"));
  assert.ok(r.stderr.indexOf("To keep them") < r.stderr.indexOf("Only then delete"), "the keep command comes before the delete");
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
  // The printed commands work, in order: the originals stay reachable and the squash then runs.
  fx.git([...keep[1].split(" "), ""]);
  assert.notEqual(fx.git([...keep[1].split(" "), ""], fx.repo, { allowFail: true }).status, 0, "a second keep never overwrites the -old ref");
  fx.git(["update-ref", "-d", `refs/plans/${ID}`]);
  assert.equal(fx.git(["rev-parse", `refs/plans/${ID}-old`]), stray);
  assert.equal(fx.run(["--plan", ID]).status, 0);
});

test("SQ-7: when the branch move fails after the backup ref moved forward, the ref is moved back", () => {
  const fx = threeSteps();
  const r1 = fx.run(["--plan", ID]);
  fx.git(/undo: git (update-ref HEAD \S+ \S+)/.exec(r1.stdout)[1].split(" "));
  fx.commit(`[${TAG}/iter-1/step-4] more`, { "s4.txt": "4\n" });
  const p = fx.inEnv(() => planSquash({ root: fx.repo, planId: ID }));
  const racer = fx.commit("racing commit");
  assert.throws(() => fx.inEnv(() => applySquash(p)), /the branch moved while squashing; nothing in git was changed/);
  assert.equal(fx.git(["rev-parse", "HEAD"]), racer);
  assert.equal(fx.git(["rev-parse", `refs/plans/${ID}`]), fx.old, "the backup ref is back where it was");
});

// --- SQ-11: the printed undo is complete -------------------------------------

test("SQ-11: running every printed undo line restores HEAD, refs and the index as they were", () => {
  const fx = threeSteps();
  fx.write("plans/ANCHORS.md", "# Anchors\n- one\n");
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID, "--with-anchors"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const undo = [...r.stdout.matchAll(/^ {2}undo: git (.+)$/gm)].map((m) => m[1]);
  assert.deepEqual(undo.map((u) => u.split(" ").slice(0, 2).join(" ")), ["update-ref HEAD", "update-ref -d", "restore --staged"]);
  for (const u of undo) fx.git(u.split(" "));
  const after = fx.snapshot();
  assert.deepEqual({ ...after, state: null }, { ...before, state: null });
  assert.match(after.state, /^- SQUASH /m, "the SQUASH line stays as a record");
  const noRef = fx.run(["--plan", ID, "--with-anchors", "--no-backup-ref"]);
  assert.deepEqual([...noRef.stdout.matchAll(/^ {2}undo: git (\S+ \S+)/gm)].map((m) => m[1]), ["update-ref HEAD", "restore --staged"]);
});

// --- SQ-12: titles and plurals ------------------------------------------------

test("SQ-12: a bare `# Summary` heading is skipped, markdown marks leave the title, and one commit is singular", () => {
  const fx = fixture();
  const dir = fx.plan(ID, { goal: "**Fix** the `x|y` parser" });
  writeFileSync(join(dir, "summary.md"), "# Summary\n\nbody\n");
  fx.steps(1);
  fx.write("plans/ANCHORS.md", "# Anchors\n- one\n");
  const dry = fx.run(["--plan", ID, "--with-anchors", "--dry-run"]);
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.match(dry.stdout, /^SQUASH:DRY-RUN 1 commit /);
  assert.match(dry.stdout, new RegExp(`^\\[${TAG}\\] Fix the x\\|y parser$`, "m"));
  const r = fx.run(["--plan", ID, "--with-anchors"]);
  assert.match(r.stdout, /^SQUASH:OK [0-9a-f]{7} replaces 1 commit /);
  assert.match(readFileSync(join(dir, "state.md"), "utf8"), /^- SQUASH \(\S+\): 1 commit [0-9a-f]{7}\.\./m);
  const fy = fixture();
  const d2 = fy.plan(ID);
  writeFileSync(join(d2, "summary.md"), "# Summary: **Bold** `code` title\n");
  fy.steps(2);
  assert.match(fy.run(["--plan", ID, "--dry-run"]).stdout, new RegExp(`^\\[${TAG}\\] Bold code title$`, "m"));
});

// --- review-iter-1 concerns 1, 2, 3 and 6: checks that must not fail open ---------

// The PATH shims are POSIX sh scripts, so those tests skip on Windows. The skip goes on each test,
// never on a group, so the Windows passed-plus-skipped count still matches TEST_COUNT.
const POSIX_ONLY = { skip: process.platform === "win32" ? "POSIX sh shims" : false };
const installed = (cmd) => !spawnSync(cmd, ["--version"], { stdio: "ignore" }).error;
/** True when `git --version` (`git version 2.34.1`, `2.43.0.windows.1`, ...) is at least maj.min. */
const gitAtLeast = (maj, min) => {
  const m = /(\d+)\.(\d+)/.exec(spawnSync("git", ["--version"], { encoding: "utf8" }).stdout || "");
  return !!m && (Number(m[1]) > maj || (Number(m[1]) === maj && Number(m[2]) >= min));
};
// ssh signing (gpg.format=ssh) needs git 2.34 or newer; an older git falls back to gpg.
const SIGNER = installed("ssh-keygen") && gitAtLeast(2, 34) ? "ssh" : installed("gpg") ? "gpg" : null;

/** A `git` shim in its own dir that fails (exit 128) any call whose argv holds `word`; everything else runs the real git. Returns the env to lay over the run. */
function failingGit(fx, word) {
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const dir = join(fx.tmp, `shim-${word.replace(/\W/g, "")}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "git"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = '${word}' ] && { echo "fatal: simulated ${word} failure" >&2; exit 128; }; done\nexec '${realGit}' "$@"\n`);
  chmodSync(join(dir, "git"), 0o755);
  return { PATH: `${dir}${delimiter}${process.env.PATH}` };
}

/** Make this repo sign every commit with a throwaway key (ssh if possible, else gpg) and verify signatures in `git log`. */
function signCommits(fx) {
  if (SIGNER === "ssh") {
    const key = join(fx.tmp, "signing-key");
    const k = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "runner", "-f", key], { encoding: "utf8" });
    assert.equal(k.status, 0, k.stderr);
    writeFileSync(join(fx.tmp, "allowed-signers"), `runner@example.com ${readFileSync(`${key}.pub`, "utf8")}`);
    fx.git(["config", "gpg.format", "ssh"]);
    fx.git(["config", "gpg.ssh.allowedSignersFile", join(fx.tmp, "allowed-signers")]);
    fx.git(["config", "user.signingkey", key]);
  } else {
    const g = spawnSync("gpg", ["--batch", "--passphrase", "", "--quick-gen-key", "Test Runner <runner@example.com>", "ed25519", "sign", "never"], { env: fx.env, encoding: "utf8" });
    assert.equal(g.status, 0, g.stderr);
    fx.git(["config", "user.signingkey", "runner@example.com"]);
  }
  fx.git(["config", "commit.gpgsign", "true"]);
  fx.git(["config", "log.showSignature", "true"]);
}

test("concern 1: signed commits under log.showSignature=true with a tag on a middle step refuse [referenced], changing nothing in git", { skip: SIGNER ? false : "no signer: ssh signing needs ssh-keygen and git 2.34 or newer, and gpg is not installed" }, () => {
  const fx = fixture();
  fx.plan();
  signCommits(fx);
  const steps = fx.steps(3);
  fx.git(["config", "commit.gpgsign", "false"]); // signing was only needed for the plan's commits
  fx.git(["tag", "v1", steps[1]]);
  assert.match(fx.git(["log", "-1", "--format=%H"]), /signature/i, "the setting really adds lines to plain git log output");
  const before = fx.snapshot();
  for (const args of [["--plan", ID, "--dry-run"], ["--plan", ID]]) {
    const r = fx.run(args);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout, /^SQUASH:REFUSED \[referenced\] .*refs\/tags\/v1/);
    assert.deepEqual(fx.snapshot(), args.includes("--dry-run") ? before : fx.recorded(before, r));
  }
});

test("concern 1: parseLog() takes 40- and 64-hex hashes and throws on anything else where a hash or parent belongs", () => {
  const h40 = "a".repeat(40), p40 = "b".repeat(40), h64 = "c".repeat(64);
  const rec = (hash, parents, subject = "s") => `${hash}\0${parents}\0A <a@x>\0${subject}\0body\0`;
  assert.deepEqual(parseLog(`${rec(h40, p40)}${rec(h64, "")}`).map((r) => [r.hash, r.parents]), [[h40, [p40]], [h64, []]]);
  const bad = [
    rec(`Good "git" signature for runner@example.com with ED25519 key SHA256:x\n${h40}`, p40), // log.showSignature
    rec(h40, p40.slice(0, 12)), // an abbreviated parent
    rec(h40.toUpperCase(), p40),
    rec(h40, `${p40} junk`),
  ];
  for (const text of bad) assert.throws(() => parseLog(text), /where a commit hash belongs/, JSON.stringify(text));
});

// --- review-iter-1-pass2 concern 4: control characters in commit messages ---------

test("concern 4: parseLog() reads NUL-separated records, keeps control characters in a body, and names the commit before a short record", () => {
  const h1 = "a".repeat(40), h2 = "b".repeat(40), p = "c".repeat(40);
  const rec = (hash, parents, subject, body) => `${hash}\0${parents}\0A <a@x>\0${subject}\0${body}\0`;
  const rows = parseLog(rec(h1, h2, "s \x1e \x1f", "x \x1f y\n\x1e z\n") + rec(h2, p, "t", ""));
  assert.deepEqual(rows.map((r) => [r.hash, r.subject, r.body]), [[h1, "s \x1e \x1f", "x \x1f y\n\x1e z\n"], [h2, "t", ""]]);
  assert.throws(() => parseLog(`${rec(h1, h2, "s", "b")}${h2}\0${p}\0A <a@x>\0`), new RegExp(`3 of 5 fields after commit ${h1}`));
});

test("concern 4: an older commit whose message holds \\x1e and \\x1f does not stop a squash", () => {
  const fx = fixture();
  fx.plan();
  fx.commit("older \x1e work \x1f", { "c.txt": "c\n" }, fx.repo, { body: "record sep \x1e here\nunit sep \x1f there" });
  fx.steps(3);
  const r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:OK [0-9a-f]{7} replaces 3 commits /);
});

test("concern 4: a plan commit body holding \\x1f is carried whole into the squash message", () => {
  const fx = fixture();
  fx.plan();
  fx.steps(1);
  fx.commit(`[${TAG}/iter-1/step-2] step 2`, { "s2.txt": "2\n" }, fx.repo, { body: "left \x1f right\nnext line\x1f\nlast line" });
  fx.steps(1, { from: 3 });
  const r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const msg = fx.git(["log", "-1", "--format=%B"]);
  assert.match(msg, /^- \[plan-2026-12-01-abcd1234\/iter-1\/step-2\] step 2 \(was [0-9a-f]{7}\)\n {2}left \x1f right\n {2}next line\x1f\n {2}last line\n- \[/m);
});

test("concern 1: a log that prints junk where a hash belongs is exit 1 and changes nothing in git", POSIX_ONLY, () => {
  const fx = threeSteps();
  const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
  const dir = join(fx.tmp, "shim-log");
  mkdirSync(dir);
  // Prefix every line of `git log` output, as a log setting that adds lines would.
  writeFileSync(join(dir, "git"), `#!/bin/sh\nif [ "$1" = log ]; then '${realGit}' "$@" | sed 's/^/junk /'; exit 0; fi\nexec '${realGit}' "$@"\n`);
  chmodSync(join(dir, "git"), 0o755);
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID], fx.repo, { PATH: `${dir}${delimiter}${process.env.PATH}` });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /^squash-plan: git log printed "junk /);
  assert.equal(r.stdout, "");
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
});

// Each case sets up the one condition its check guards, so a check that read the failure as
// "nothing found" would squash: a tag and a remote ref on the plan's commits, or a merge in progress.
for (const { word, call, expected, guarded, setup } of [
  {
    word: "for-each-ref", call: "for-each-ref --contains", guarded: /^SQUASH:REFUSED \[referenced\] /,
    expected: /^squash-plan: git for-each-ref .* failed: fatal: simulated for-each-ref failure/,
    setup(fx) {
      fx.git(["tag", "v1", fx.git(["rev-parse", "HEAD~1"])]);
      fx.git(["update-ref", "refs/remotes/origin/main", fx.old]);
    },
  },
  {
    word: "--git-path", call: "rev-parse --git-path", guarded: /^SQUASH:REFUSED \[in-progress-op\] /,
    expected: /^squash-plan: git rev-parse --git-path \S+ failed: fatal: simulated --git-path failure/,
    setup(fx) { writeFileSync(join(fx.repo, ".git", "MERGE_HEAD"), `${fx.base}\n`); },
  },
]) {
  test(`concern 2: a failing \`git ${call}\` is exit 1 and changes nothing in git where its check would refuse`, POSIX_ONLY, () => {
    const fx = threeSteps();
    setup(fx);
    assert.match(fx.run(["--plan", ID, "--dry-run"]).stdout, guarded, "the real git refuses");
    const before = fx.snapshot();
    for (const args of [["--plan", ID, "--dry-run"], ["--plan", ID, "--with-anchors"]]) {
      const r = fx.run(args, fx.repo, failingGit(fx, word));
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.match(r.stderr, expected);
      assert.equal(r.stdout, "");
      assert.deepEqual(fx.snapshot(), args.includes("--dry-run") ? before : fx.recorded(before, r));
    }
  });
}

test("concern 3: a held index.lock after the branch moved is exit 3 with a note naming the repair, and the repair works", () => {
  const fx = threeSteps();
  fx.write("plans/ANCHORS.md", "# Anchors\n- one\n");
  const lock = join(fx.repo, ".git", "index.lock");
  writeFileSync(lock, "");
  const r = fx.run(["--plan", ID, "--with-anchors"]);
  rmSync(lock);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:OK [0-9a-f]{7} replaces 3 commits .* \(\+ plans\/ANCHORS\.md\)$/m);
  assert.match(r.stdout, /^ {2}note: the branch has moved, but the staged copy of plans\/ANCHORS\.md was not refreshed \(.*index\.lock.*\)/m);
  assert.equal(fx.git(["show", "HEAD:plans/ANCHORS.md"]), "# Anchors\n- one", "the squash stands");
  assert.equal(fx.git(["rev-parse", "HEAD^"]), fx.base);
  assert.match(readFileSync(join(fx.repo, "plans", ID, "state.md"), "utf8"), /^- SQUASH /m);
  assert.equal(fx.git(["status", "--porcelain", "--", "plans/ANCHORS.md"]), "MM plans/ANCHORS.md", "unrepaired, the index holds the old copy");
  const repair = /run: git (.+)$/m.exec(r.stdout);
  assert.ok(repair, r.stdout);
  assert.equal(repair[1], "restore --staged -- :/plans/ANCHORS.md");
  fx.git(repair[1].split(" "));
  assert.equal(fx.git(["status", "--porcelain"]), "", "repaired: index and working tree equal the new HEAD");
});

/** threeSteps() squashed --with-anchors under a held index.lock (exit 3), the lock then released: the /tmp/sqrev2/r2b shape. */
function staleAfterExit3() {
  const fx = threeSteps();
  fx.write("plans/ANCHORS.md", "# Anchors\n- one\n");
  const lock = join(fx.repo, ".git", "index.lock");
  writeFileSync(lock, "");
  const r = fx.run(["--plan", ID, "--with-anchors"]);
  rmSync(lock);
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.equal(fx.git(["status", "--porcelain", "--", "plans/ANCHORS.md"]), "MM plans/ANCHORS.md");
  fx.exit3 = r;
  return fx;
}

test("pass-2 concern 1: after exit 3, a --with-anchors re-run refuses [anchors-index-stale] with the restore repair, never a hand commit; the repair leaves status clean and HEAD unchanged", () => {
  const fx = staleAfterExit3();
  const head = fx.git(["rev-parse", "HEAD"]);
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID, "--with-anchors"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:REFUSED \[anchors-index-stale\] [0-9a-f]{7} is already this plan's squash and nothing in git was changed; only the staged copy of plans\/ANCHORS\.md is out of date .*, so there is nothing to commit, but the next commit would undo the plans\/ANCHORS\.md change; once no other git process holds the index lock, repair it with: git restore --staged -- :\/plans\/ANCHORS\.md\n$/);
  assert.doesNotMatch(r.stdout, /git commit/);
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r), "the refusal changes nothing in git");
  const repair = /repair it with: git (.+)$/m.exec(r.stdout);
  fx.git(repair[1].split(" "));
  assert.equal(fx.git(["status", "--porcelain"]), "", "repaired: index and working tree equal HEAD");
  assert.equal(fx.git(["rev-parse", "HEAD"]), head, "the repair does not move HEAD");
  assert.equal(fx.git(["show", "HEAD:plans/ANCHORS.md"]), "# Anchors\n- one");
  assert.match(fx.run(["--plan", ID, "--with-anchors"]).stdout, /^SQUASH:NOOP \[already-squashed\] /);
});

test("pass-2 concern 1: with a tagged commit on top, a staged-only ANCHORS.md difference gets the repair inside [tagged-after-squash]", () => {
  const fx = staleAfterExit3();
  // Commit only m.txt, so the stale staged ANCHORS.md stays out of the commit and stays stale.
  fx.write("m.txt", "m\n");
  fx.git(["add", "m.txt"]);
  fx.git(["commit", "-q", "-m", `[${TAG}/close] more`, "--", "m.txt"]);
  assert.equal(fx.git(["status", "--porcelain", "--", "plans/ANCHORS.md"]), "MM plans/ANCHORS.md");
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID, "--with-anchors"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:REFUSED \[tagged-after-squash\] .*; only the staged copy of plans\/ANCHORS\.md is out of date .*repair it with: git restore --staged -- :\/plans\/ANCHORS\.md\n$/);
  assert.doesNotMatch(r.stdout, /git commit/);
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
});

test("pass-2 concern 1: a stale staged copy plus a later working-tree edit is a genuine pending change: [anchors-after-squash], and its hand commit works", () => {
  const fx = staleAfterExit3();
  fx.write("plans/ANCHORS.md", "# Anchors\n- one\n- two\n");
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID, "--with-anchors"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:REFUSED \[anchors-after-squash\] .*commit that one file by hand, under a subject with no plan tag: git commit -m 'Record decision anchors for /);
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
  const cmd = /no plan tag: git commit -m '([^']+)' -- (\S+)$/m.exec(r.stdout);
  fx.git(["commit", "-q", "-m", cmd[1], "--", cmd[2]]);
  assert.equal(fx.git(["status", "--porcelain"]), "");
  assert.equal(fx.git(["show", "HEAD:plans/ANCHORS.md"]), "# Anchors\n- one\n- two");
});

test("pass-2 concern 1: a failing blob read (`git hash-object`) is exit 1 and changes nothing in git", POSIX_ONLY, () => {
  const fx = staleAfterExit3();
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID, "--with-anchors"], fx.repo, failingGit(fx, "hash-object"));
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /^squash-plan: git hash-object .* failed: fatal: simulated hash-object failure/);
  assert.equal(r.stdout, "");
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
});

test("concern 6: --with-anchors sees an untracked ANCHORS.md under status.showUntrackedFiles=no", () => {
  const fx = fixture();
  fx.git(["rm", "-q", "--cached", "--", "plans/ANCHORS.md"]);
  fx.git(["commit", "-q", "-m", "stop tracking anchors"]);
  fx.base = fx.git(["rev-parse", "HEAD"]);
  fx.plan();
  fx.steps(3);
  fx.write("plans/ANCHORS.md", "# Anchors\n- one\n");
  fx.git(["config", "status.showUntrackedFiles", "no"]);
  assert.equal(fx.git(["status", "--porcelain"]), "", "plain status hides the file");
  const r = fx.run(["--plan", ID, "--with-anchors"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:OK .* \(\+ plans\/ANCHORS\.md\)$/m);
  assert.equal(fx.git(["show", "HEAD:plans/ANCHORS.md"]), "# Anchors\n- one");
  assert.equal(fx.git(["status", "--porcelain", "--untracked-files=all", "--", "plans/ANCHORS.md"]), "");
});

// --- review-iter-1-pass3 concern 1: non-UTF-8 i18n.logOutputEncoding / i18n.commitEncoding ---------

const GREEK_GOAL = "Παράδοση του γραφικού";
const GREEK_NAME = "Αλίκη Παπά";
const GREEK_AUTHOR = `${GREEK_NAME} <alice@example.com>`;

/**
 * ISO-8859-7 bytes of `s`: ASCII, plus the Greek letters at U+0386 and U+0388..U+03CE, which map to
 * 0xB6 and 0xB8..0xFE (code point minus 0x2D0). Throws on anything else (U+038B, U+038D and U+03A2 are
 * unassigned), so a test cannot store a character that encoding lacks.
 */
function iso88597(s) {
  return Buffer.from([...s].map((ch) => {
    const c = ch.codePointAt(0);
    if (c < 0x80) return c;
    if (c === 0x386 || (c >= 0x388 && c <= 0x3ce && c !== 0x38b && c !== 0x38d && c !== 0x3a2)) return c - 0x2d0;
    throw new Error(`no ISO-8859-7 byte for ${ch}`);
  }));
}

/**
 * Step commit `i` with a Greek subject and body, by GREEK_AUTHOR; returns { hash, subject, body }.
 * With `legacy` it is made the way a user whose terminal and git config use ISO-8859-7 makes it (the
 * repo must already set i18n.commitEncoding=ISO-8859-7): the message and the author name are
 * ISO-8859-7 bytes, and git records `encoding ISO-8859-7` in the commit. Otherwise it is plain UTF-8.
 */
function greekStep(fx, i, { legacy = false } = {}) {
  const subject = `[${TAG}/iter-1/step-${i}] βήμα ${i}: ΆΈΉΊΌΎΏ`;
  const body = `σώμα ${i}: άέήίόύώ ϊϋΐΰ`;
  fx.write(`s${i}.txt`, `${i}\n`);
  fx.git(["add", "--", `s${i}.txt`]);
  const config = join(fx.repo, ".git", "config");
  const kept = readFileSync(config);
  // git config values are raw bytes, so a name typed in an ISO-8859-7 terminal is stored as such.
  if (legacy) writeFileSync(config, Buffer.concat([kept, Buffer.from("[user]\n\tname = "), iso88597(GREEK_NAME), Buffer.from("\n\temail = alice@example.com\n")]));
  try {
    const text = `${subject}\n\n${body}\n`;
    fx.git(["commit", "-q", "--cleanup=verbatim", ...(legacy ? [] : [`--author=${GREEK_AUTHOR}`]), "-F", "-"], fx.repo, { input: legacy ? iso88597(text) : text });
  } finally { writeFileSync(config, kept); }
  const raw = fx.git(["cat-file", "commit", "HEAD"]);
  assert.equal(/^encoding ISO-8859-7$/m.test(raw.slice(0, raw.indexOf("\n\n"))), legacy, "the original records ISO-8859-7 only when it was made in it");
  assert.equal(fx.git(["log", "-1", "--encoding=UTF-8", "--format=%an <%ae>%n%s%n%b"]), `${GREEK_AUTHOR}\n${subject}\n${body}`, "git reads the original back as the exact text");
  return { hash: fx.git(["rev-parse", "HEAD"]), subject, body };
}

/** The squash message that the Greek `steps` (oldest first) must give, as UTF-8 text. */
const greekMessage = (fx, steps) => [
  `[${TAG}] ${GREEK_GOAL}`,
  "",
  `Squashed ${steps.length} commits of ${ID}:`,
  "",
  ...steps.flatMap((c) => [`- ${c.subject} (was ${c.hash.slice(0, 7)})`, `  ${c.body}`]),
  "",
  `Plan: ${ID}`,
  `Squashed-From: ${fx.base.slice(0, 7)}..${steps[steps.length - 1].hash.slice(0, 7)}`,
  `Co-authored-by: ${GREEK_AUTHOR}`,
].join("\n");

/** HEAD is the squash of `steps`: its raw object records no `encoding` (so it is read as UTF-8), and its message is greekMessage(), byte for byte. */
function assertGreekSquash(fx, steps) {
  const raw = fx.git(["cat-file", "commit", "HEAD"]);
  const at = raw.indexOf("\n\n");
  assert.doesNotMatch(raw.slice(0, at), /^encoding /m, "the squash records no encoding header");
  assert.doesNotMatch(raw, /�/, "no replacement character");
  assert.equal(raw.slice(at + 2), greekMessage(fx, steps));
}

for (const enc of ["ISO-8859-7", "UTF-16"]) {
  test(`pass-3 concern 1: under i18n.logOutputEncoding=${enc} the squash carries the plan's Greek subjects, bodies and author name exactly`, () => {
    const fx = fixture();
    fx.plan(ID, { goal: GREEK_GOAL });
    const steps = [greekStep(fx, 1), greekStep(fx, 2)];
    fx.git(["config", "i18n.logOutputEncoding", enc]);
    const r = fx.run(["--plan", ID]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^SQUASH:OK [0-9a-f]{7} replaces 2 commits /);
    assertGreekSquash(fx, steps);
  });
}

test("pass-3 concern 1: under i18n.commitEncoding=ISO-8859-7, originals stored in ISO-8859-7 come out as exact UTF-8 text, the squash records no encoding, and the user's own git log shows it right", () => {
  const fx = fixture();
  fx.plan(ID, { goal: GREEK_GOAL });
  fx.git(["config", "i18n.commitEncoding", "ISO-8859-7"]);
  const steps = [greekStep(fx, 1, { legacy: true }), greekStep(fx, 2, { legacy: true })];
  const r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assertGreekSquash(fx, steps);
  assert.equal(fx.git(["log", "-1", "--encoding=UTF-8", "--format=%B"]), greekMessage(fx, steps), "git reads the squash back as the same text");
  // Under this setting the user's own `git log` prints ISO-8859-7; git converts the UTF-8 squash into it.
  const own = spawnSync("git", ["log", "-1", "--format=%s"], { cwd: fx.repo, env: fx.env });
  assert.equal(own.stdout.toString("hex"), iso88597(`[${TAG}] ${GREEK_GOAL}\n`).toString("hex"));
});

test("pass-3 concern 1: with both settings, and plan commits made before (UTF-8) and after (ISO-8859-7) they were set, the dry run and the squash carry every original's exact text", () => {
  const fx = fixture();
  fx.plan(ID, { goal: GREEK_GOAL });
  const before = greekStep(fx, 1);
  fx.git(["config", "i18n.commitEncoding", "ISO-8859-7"]);
  fx.git(["config", "i18n.logOutputEncoding", "ISO-8859-7"]);
  const after = greekStep(fx, 2, { legacy: true });
  const dry = fx.run(["--plan", ID, "--dry-run"]);
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.equal(dry.stdout.slice(dry.stdout.indexOf("\n\n") + 2).trimEnd(), greekMessage(fx, [before, after]));
  const r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assertGreekSquash(fx, [before, after]);
});

// --- review-iter-1-pass3 note 3: the script records its own outcome in state.md -----------

test("pass-3 note 3: SQUASH:OK writes the - SQUASH line, then one - SQUASH RESULT line holding the first output line, as the history's last line", () => {
  const fx = threeSteps();
  const r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const [sq, result, ...more] = squashLines(fx);
  assert.match(sq, /^- SQUASH \(/);
  assert.match(result, RESULT_RE);
  assert.match(r.stdout, /^SQUASH:OK [0-9a-f]{7} replaces 3 commits /);
  assert.equal(result.replace(RESULT_RE, ""), r.stdout.split("\n")[0]);
  assert.deepEqual(more, []);
  assert.ok(readFileSync(join(fx.repo, "plans", ID, "state.md"), "utf8").endsWith(`\n${result}\n`));
  assert.doesNotMatch(result, /→|->/, "history note lines stay arrow-free");
});

test("pass-3 note 3: exit 3 records its SQUASH:OK line and still exits 3 with its note", () => {
  const fx = staleAfterExit3();
  const [sq, result, ...more] = squashLines(fx);
  assert.match(sq, /^- SQUASH \(/);
  assert.match(fx.exit3.stdout, /^SQUASH:OK .* \(\+ plans\/ANCHORS\.md\)\n/);
  assert.equal(result.replace(RESULT_RE, ""), fx.exit3.stdout.split("\n")[0]);
  assert.deepEqual(more, []);
  assert.match(fx.exit3.stdout, /^ {2}note: the branch has moved, but the staged copy of plans\/ANCHORS\.md was not refreshed /m);
  assert.doesNotMatch(fx.exit3.stdout, /SQUASH RESULT/, "a written line adds no note");
});

test("pass-3 note 3: NOOP and REFUSED record their result line and change nothing in git", () => {
  const fx = threeSteps();
  fx.git(["tag", "v1", "HEAD~1"]);
  let before = fx.snapshot();
  let r = fx.run(["--plan", ID]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:REFUSED \[referenced\] other refs already contain these commits \(refs\/tags\/v1\)/);
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
  assert.equal(squashLines(fx).length, 1, "a refusal writes its RESULT line and no SQUASH line");
  fx.git(["tag", "-d", "v1"]);
  assert.equal(fx.run(["--plan", ID]).status, 0);
  before = fx.snapshot();
  r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:NOOP \[already-squashed\] /);
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
  const kinds = squashLines(fx).map((l) => (RESULT_RE.test(l) ? l.replace(RESULT_RE, "").split(" ")[0] : l.slice(0, "- SQUASH (".length)));
  assert.deepEqual(kinds, ["SQUASH:REFUSED", "- SQUASH (", "SQUASH:OK", "SQUASH:NOOP"], "each run adds its own lines, in order");
});

test("pass-3 note 3: exit 1 records `exit 1: <first error line>` and keeps stdout empty; its dry run records nothing", POSIX_ONLY, () => {
  const fx = threeSteps();
  const before = fx.snapshot();
  const dry = fx.run(["--plan", ID, "--dry-run"], fx.repo, failingGit(fx, "for-each-ref"));
  assert.equal(dry.status, 1, dry.stdout + dry.stderr);
  assert.deepEqual(fx.snapshot(), before, "a dry run records nothing, an exit 1 included");
  const r = fx.run(["--plan", ID], fx.repo, failingGit(fx, "for-each-ref"));
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.stdout, "");
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
  assert.match(squashLines(fx).at(-1), /\): exit 1: squash-plan: git for-each-ref .* failed: fatal: simulated for-each-ref failure$/);
});

test("pass-3 note 3: a dry run records nothing, whether it would squash, refuses or finds nothing to do", () => {
  const fx = threeSteps();
  for (const [setup, status, first] of [
    [() => {}, 0, /^SQUASH:DRY-RUN 3 commits /],
    [() => fx.git(["tag", "v1", "HEAD~1"]), 2, /^SQUASH:REFUSED \[referenced\] /],
    [() => { fx.git(["tag", "-d", "v1"]); assert.equal(fx.run(["--plan", ID]).status, 0); }, 0, /^SQUASH:NOOP \[already-squashed\] /],
  ]) {
    setup();
    const before = fx.snapshot();
    const r = fx.run(["--plan", ID, "--dry-run"]);
    assert.equal(r.status, status, r.stdout + r.stderr);
    assert.match(r.stdout, first);
    assert.deepEqual(fx.snapshot(), before);
  }
});

test("pass-3 note 3: when state.md has no Transition History, the exit code and the result line stay and one note says the line was not written", () => {
  const fx = threeSteps({ state: STATE_CLOSED.replace("## Transition History:", "## History:") });
  fx.git(["tag", "v1", "HEAD~1"]);
  const before = fx.snapshot();
  let r = fx.run(["--plan", ID]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.deepEqual(lines(r.stdout).map((l) => l.replace(/\].*/, "]")), ["SQUASH:REFUSED [referenced]", "  note: no SQUASH RESULT line was written to state.md (no plan folder, state.md or Transition History, or the file could not be written)"]);
  assert.deepEqual(fx.snapshot(), before, "nothing written anywhere");
  fx.git(["tag", "-d", "v1"]);
  r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:OK /);
  assert.deepEqual(r.stdout.match(/^ {2}note: .*/gm), ["  note: state.md was not updated (no plan folder, state.md or Transition History, or the file could not be written)"], "one note covers both lines");
  r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:NOOP \[already-squashed\] .*\n {2}note: no SQUASH RESULT line was written to state\.md /);
});

test("pass-3 note 3: with no Transition History, an exit 1 keeps its code and empty stdout, and the note goes to stderr", POSIX_ONLY, () => {
  const fx = threeSteps({ state: STATE_CLOSED.replace("## Transition History:", "## History:") });
  const r = fx.run(["--plan", ID], fx.repo, failingGit(fx, "for-each-ref"));
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /^squash-plan: git for-each-ref .* failed: .*\n {2}note: no SQUASH RESULT line was written to state\.md /);
});

test("pass-3 note 3: an arrow in the result line (a branch named feat->x→y) becomes a space in the recorded line only", () => {
  const fx = fixture();
  fx.git(["checkout", "-q", "-b", "feat->x→y"]);
  fx.plan();
  fx.steps(3);
  const r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:OK .* on feat->x→y\n/, "the printed line keeps the branch name");
  const result = squashLines(fx).at(-1);
  assert.doesNotMatch(result, /→|->/);
  assert.equal(result.replace(RESULT_RE, ""), r.stdout.split("\n")[0].replace("feat->x→y", "feat x y"));
});

// --- review-iter-1-pass3 note 4: a deleted plans/ANCHORS.md after a squash -----------------

for (const [label, remove] of [
  ["deleted from the working tree", (fx) => rmSync(join(fx.repo, "plans", "ANCHORS.md"))],
  ["deleted with the deletion staged", (fx) => fx.git(["rm", "-q", "--", "plans/ANCHORS.md"])],
]) {
  test(`pass-3 note 4: after a squash, an ANCHORS.md ${label} refuses [anchors-deleted] with the restore command and no commit; the command works`, () => {
    const fx = threeSteps();
    fx.write("plans/ANCHORS.md", "# Anchors\n- one\n");
    assert.equal(fx.run(["--plan", ID, "--with-anchors"]).status, 0);
    remove(fx);
    const before = fx.snapshot();
    let r;
    for (const dry of [true, false]) {
      r = fx.run(["--plan", ID, "--with-anchors", ...(dry ? ["--dry-run"] : [])]);
      assert.equal(r.status, 2, r.stdout + r.stderr);
      assert.match(r.stdout, /^SQUASH:REFUSED \[anchors-deleted\] [0-9a-f]{7} is already this plan's squash and nothing in git was changed; plans\/ANCHORS\.md is missing from the working tree, but it is the committed manifest .*; restore the committed copy to the working tree and the index with: git restore --staged --worktree -- :\/plans\/ANCHORS\.md\n$/);
      assert.doesNotMatch(r.stdout, /git commit/);
      assert.deepEqual(fx.snapshot(), dry ? before : fx.recorded(before, r));
    }
    restoreAsPrinted(fx, r);
    assert.equal(fx.git(["status", "--porcelain"]), "");
    assert.equal(fx.git(["show", "HEAD:plans/ANCHORS.md"]), "# Anchors\n- one");
    assert.match(fx.run(["--plan", ID, "--with-anchors"]).stdout, /^SQUASH:NOOP \[already-squashed\] /);
  });
}

test("pass-3 note 4: the /tmp/sqrev3/ut shape (ANCHORS.md untracked before the squash, exit 3, then removed) refuses [anchors-deleted], and the printed command restores it", () => {
  const fx = fixture();
  fx.git(["rm", "-q", "--cached", "--", "plans/ANCHORS.md"]);
  fx.git(["commit", "-q", "-m", "stop tracking anchors"]);
  fx.plan();
  fx.steps(3);
  fx.write("plans/ANCHORS.md", "# Anchors\n- one\n");
  const lock = join(fx.repo, ".git", "index.lock");
  writeFileSync(lock, "");
  const r3 = fx.run(["--plan", ID, "--with-anchors"]);
  rmSync(lock);
  assert.equal(r3.status, 3, r3.stdout + r3.stderr);
  rmSync(join(fx.repo, "plans", "ANCHORS.md"));
  assert.equal(fx.git(["status", "--porcelain", "--untracked-files=all", "--", "plans/ANCHORS.md"]), "D  plans/ANCHORS.md");
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID, "--with-anchors"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:REFUSED \[anchors-deleted\] /);
  assert.doesNotMatch(r.stdout, /git commit/);
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
  restoreAsPrinted(fx, r);
  assert.equal(fx.git(["show", "HEAD:plans/ANCHORS.md"]), "# Anchors\n- one");
  assert.match(fx.run(["--plan", ID, "--with-anchors"]).stdout, /^SQUASH:NOOP \[already-squashed\] /);
});

test("pass-3 note 4: after exit 3 left a stale staged copy, a deleted ANCHORS.md refuses [anchors-deleted], and the restore takes HEAD's newer copy, not the stale staged one", () => {
  const fx = staleAfterExit3();
  rmSync(join(fx.repo, "plans", "ANCHORS.md"));
  assert.equal(fx.git(["status", "--porcelain", "--", "plans/ANCHORS.md"]), "MD plans/ANCHORS.md");
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID, "--with-anchors"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:REFUSED \[anchors-deleted\] /);
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
  restoreAsPrinted(fx, r);
  assert.equal(readFileSync(join(fx.repo, "plans", "ANCHORS.md"), "utf8"), "# Anchors\n- one\n");
  assert.equal(fx.git(["status", "--porcelain"]), "");
});

test("pass-3 note 4: with a tagged commit on top of the squash, a deleted ANCHORS.md gets the restore command inside [tagged-after-squash], never a commit", () => {
  const fx = threeSteps();
  assert.equal(fx.run(["--plan", ID]).status, 0);
  fx.commit(`[${TAG}/close] more`, { "m.txt": "m\n" });
  rmSync(join(fx.repo, "plans", "ANCHORS.md"));
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID, "--with-anchors"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:REFUSED \[tagged-after-squash\] .*so nothing in git was changed; plans\/ANCHORS\.md is missing from the working tree, .*with: git restore --staged --worktree -- :\/plans\/ANCHORS\.md\n$/);
  assert.doesNotMatch(r.stdout, /git commit/);
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
  restoreAsPrinted(fx, r);
});

// --- completion fix 2.4: an ANCHORS.md that differs only by line-ending conversion is not pending ---------

/**
 * Rewrite plans/ANCHORS.md with CRLF line ends and the same text, then check the shape the tests below
 * need: `git status` lists the file (its size changed), yet `hash-object`, which applies the line-ending
 * conversion, gives HEAD's blob, so a commit would record nothing.
 */
function crlfCopy(fx) {
  const file = join(fx.repo, "plans", "ANCHORS.md");
  writeFileSync(file, readFileSync(file, "utf8").replace(/\r?\n/g, "\r\n"));
  assert.equal(fx.git(["status", "--porcelain", "--", "plans/ANCHORS.md"], fx.repo, { allowFail: true }).stdout, " M plans/ANCHORS.md\n");
  assert.equal(fx.git(["hash-object", "--", "plans/ANCHORS.md"]), fx.git(["rev-parse", "HEAD:plans/ANCHORS.md"]));
}

/** The hand commit an [anchors-after-squash] reason printed, run as printed. */
function handCommitAsPrinted(fx, r) {
  const cmd = /no plan tag: git commit -m '([^']+)' -- (\S+)$/m.exec(r.stdout);
  assert.ok(cmd, r.stdout);
  fx.git(["commit", "-q", "-m", cmd[1], "--", cmd[2]]);
}

test("fix 2.4: before a squash, under core.autocrlf=true, a CRLF copy of the same ANCHORS.md text is not pending: no + plans/ANCHORS.md on the dry run or the run, no restore undo line, the real index not rewritten; with one step commit it stays NOOP [single-commit]", () => {
  const fx = threeSteps();
  fx.git(["config", "core.autocrlf", "true"]);
  crlfCopy(fx);
  const before = fx.snapshot();
  const dry = fx.run(["--plan", ID, "--with-anchors", "--dry-run"]);
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.match(dry.stdout, /^SQUASH:DRY-RUN 3 commits \S+ on main\n/);
  assert.deepEqual(fx.snapshot(), before);
  const r = fx.run(["--plan", ID, "--with-anchors"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:OK [0-9a-f]{7} replaces 3 commits \S+ on main$/m);
  assert.doesNotMatch(r.stdout, /ANCHORS/, "no + plans/ANCHORS.md claim and no git restore --staged undo line");
  assert.equal(fx.git(["rev-parse", "HEAD^{tree}"]), fx.git(["rev-parse", `${fx.old}^{tree}`]));
  assert.equal(fx.git(["status", "--porcelain", "--", "plans/ANCHORS.md"], fx.repo, { allowFail: true }).stdout, " M plans/ANCHORS.md\n", "no update-index ran on the real index");
  // One step commit and nothing pending: the commit is not rewritten.
  const fy = fixture();
  fy.plan();
  fy.steps(1);
  fy.git(["config", "core.autocrlf", "true"]);
  crlfCopy(fy);
  const before1 = fy.snapshot();
  const one = fy.run(["--plan", ID, "--with-anchors"]);
  assert.equal(one.status, 0, one.stdout + one.stderr);
  assert.match(one.stdout, /^SQUASH:NOOP \[single-commit\] /);
  assert.deepEqual(fy.snapshot(), fy.recorded(before1, one));
});

test("fix 2.4: after a squash, under core.autocrlf=true, a CRLF copy of the same ANCHORS.md text is NOOP [already-squashed] on the dry run and the run, never a hand commit that has nothing to commit; a real edit with CRLF line ends still refuses [anchors-after-squash], and its hand commit works", () => {
  const fx = threeSteps();
  assert.equal(fx.run(["--plan", ID]).status, 0);
  fx.git(["config", "core.autocrlf", "true"]);
  crlfCopy(fx);
  const before = fx.snapshot();
  for (const dry of [true, false]) {
    const r = fx.run(["--plan", ID, "--with-anchors", ...(dry ? ["--dry-run"] : [])]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^SQUASH:NOOP \[already-squashed\] [0-9a-f]{7} is already this plan's single commit\n$/);
    assert.deepEqual(fx.snapshot(), dry ? before : fx.recorded(before, r));
  }
  fx.write("plans/ANCHORS.md", "# Anchors\r\n- late\r\n");
  const before2 = fx.snapshot();
  const r = fx.run(["--plan", ID, "--with-anchors"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:REFUSED \[anchors-after-squash\] /);
  assert.deepEqual(fx.snapshot(), fx.recorded(before2, r));
  handCommitAsPrinted(fx, r);
  assert.equal(fx.git(["show", "HEAD:plans/ANCHORS.md"]), "# Anchors\n- late", "stored with LF line ends, as core.autocrlf asks");
  assert.equal(fx.git(["status", "--porcelain"]), "");
});

test("fix 2.4: a .gitattributes `text eol=crlf` rule with core.autocrlf unset gets the same answer: after a squash, a CRLF copy of the same ANCHORS.md text is NOOP [already-squashed]", () => {
  const fx = fixture();
  fx.commit("line ends", { ".gitattributes": "plans/ANCHORS.md text eol=crlf\n" });
  fx.plan();
  fx.steps(3);
  assert.equal(fx.run(["--plan", ID]).status, 0);
  crlfCopy(fx);
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID, "--with-anchors"]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:NOOP \[already-squashed\] /);
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
});

test("fix 2.4: a mode-only change to ANCHORS.md (chmod +x, same blob) after a squash is still pending: [anchors-after-squash], and its hand commit records the mode", { skip: process.platform === "win32" ? "no executable bit to set on Windows" : false }, () => {
  const fx = threeSteps();
  assert.equal(fx.run(["--plan", ID]).status, 0);
  chmodSync(join(fx.repo, "plans", "ANCHORS.md"), 0o755);
  assert.equal(fx.git(["hash-object", "--", "plans/ANCHORS.md"]), fx.git(["rev-parse", "HEAD:plans/ANCHORS.md"]), "the blob is unchanged");
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID, "--with-anchors"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:REFUSED \[anchors-after-squash\] /);
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
  handCommitAsPrinted(fx, r);
  assert.match(fx.git(["ls-tree", "HEAD", "--", "plans/ANCHORS.md"]), /^100755 blob /);
});

test("fix 2.4: a failing mode read (`git diff-files`) is exit 1 and changes nothing in git, so a failed read never passes for an unchanged ANCHORS.md", POSIX_ONLY, () => {
  const fx = threeSteps();
  assert.equal(fx.run(["--plan", ID]).status, 0);
  chmodSync(join(fx.repo, "plans", "ANCHORS.md"), 0o755);
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID, "--with-anchors"], fx.repo, failingGit(fx, "diff-files"));
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /^squash-plan: git diff-files .* failed: fatal: simulated diff-files failure/);
  assert.equal(r.stdout, "");
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
});

// --- review-iter-1-pass4 concern 2: the current branch is compared by its full ref name ------------
// With a tag named `main`, `git symbolic-ref --short HEAD` prints `heads/main` (git 2.34.1), so a filter
// built from the short name left refs/heads/main in the [referenced] list and every squash refused.

test("pass-4 concern 2: a tag named like the branch on a commit before the plan holds none of its commits: the dry run and the run squash, both name the branch `on main`, and the printed undo moves the branch back and leaves the tag", () => {
  const fx = threeSteps();
  fx.git(["tag", "main", fx.base]);
  const before = fx.snapshot();
  const dry = fx.run(["--plan", ID, "--dry-run"]);
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.match(dry.stdout, /^SQUASH:DRY-RUN 3 commits \S+ on main\n/);
  assert.deepEqual(fx.snapshot(), before);
  const r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:OK [0-9a-f]{7} replaces 3 commits \S+ on main\n/);
  assert.equal(squashLines(fx).at(-1).replace(RESULT_RE, ""), r.stdout.split("\n")[0], "the recorded result says `on main` too");
  assert.equal(fx.git(["rev-parse", "refs/heads/main^"]), fx.base, "the branch moved");
  assert.equal(fx.git(["rev-parse", "refs/tags/main"]), fx.base, "the tag did not");
  for (const [, u] of r.stdout.matchAll(/^ {2}undo: git (.+)$/gm)) fx.git(u.split(" "));
  assert.deepEqual({ ...fx.snapshot(), state: null }, { ...before, state: null }, "the undo puts the branch back and leaves the tag where it was");
});

test("pass-4 concern 2: a tag named like the branch that holds the plan's commits still refuses [referenced], naming refs/tags/main and not the current branch; nothing in git changes", () => {
  const fx = threeSteps();
  fx.git(["tag", "main", "HEAD~1"]);
  const before = fx.snapshot();
  for (const args of [["--plan", ID, "--dry-run"], ["--plan", ID]]) {
    const r = fx.run(args);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout, /^SQUASH:REFUSED \[referenced\] other refs already contain these commits \(refs\/tags\/main\); /);
    assert.deepEqual(fx.snapshot(), args.includes("--dry-run") ? before : fx.recorded(before, r));
  }
});

test("pass-4 concern 2: a HEAD that points at a tag, not a branch, refuses [detached-head] even when that tag alone holds the plan's commits, so leaving HEAD's own ref out of [referenced] never lets the squash move a tag; nothing in git changes", () => {
  const fx = threeSteps();
  fx.git(["tag", "t1"]);
  fx.git(["symbolic-ref", "HEAD", "refs/tags/t1"]);
  fx.git(["update-ref", "-d", "refs/heads/main"]); // `git branch -D` refuses while HEAD is outside refs/heads/
  const before = fx.snapshot();
  for (const args of [["--plan", ID, "--dry-run"], ["--plan", ID]]) {
    const r = fx.run(args);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout, /^SQUASH:REFUSED \[detached-head\] HEAD points at refs\/tags\/t1, which is not a branch; /);
    assert.deepEqual(fx.snapshot(), args.includes("--dry-run") ? before : fx.recorded(before, r));
  }
});

// --- review-iter-1-pass4 concern 1: an unmerged plans/ANCHORS.md ---------------------------------
// A `git stash pop`, or a pull with rebase.autoStash, that conflicts on ANCHORS.md leaves it unmerged
// (index stages 1, 2 and 3; status `UU`) with no merge or rebase in progress, so [in-progress-op] does
// not fire. The previous script read the file as pending: the squash took its conflict markers and the
// index refresh marked the conflict resolved; after a squash it printed a hand commit of the same file.

/** The advice every [anchors-unmerged] reason ends with (and [tagged-after-squash] when the file is unmerged). */
const RESOLVE_FIRST = "plans/ANCHORS.md has an unresolved merge conflict, and a commit of the file as it is would record its conflict markers; resolve the conflict in the file and, before running squash-plan.mjs again with --with-anchors, mark it resolved with: git add -- :/plans/ANCHORS.md";

/** Check the unmerged shape in `cwd`: `UU`, index stages 1 to 3, no git operation in progress, the stash entry kept. */
function assertUnmerged(fx, cwd = fx.repo) {
  assert.equal(fx.git(["status", "--porcelain", "--", "plans/ANCHORS.md"], cwd), "UU plans/ANCHORS.md");
  assert.deepEqual(lines(fx.git(["ls-files", "-s", "--", "plans/ANCHORS.md"], cwd)).map((l) => l.split("\t")[0].split(" ")[2]), ["1", "2", "3"]);
  for (const f of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply"]) {
    assert.ok(!existsSync(join(cwd, ".git", f)), `no ${f}: no operation is in progress`);
  }
  assert.equal(lines(fx.git(["stash", "list"], cwd)).length, 1, "the stash entry is kept");
}

/** The /tmp/sqrev4/conf shape: an ANCHORS.md append is stashed, a commit (`subject`) appends another line, and `git stash pop` conflicts. */
function popIntoConflict(fx, subject) {
  fx.write("plans/ANCHORS.md", "# Anchors\n- ours\n");
  fx.git(["stash", "-q"]);
  fx.commit(subject, { "plans/ANCHORS.md": "# Anchors\n- theirs\n" });
  assert.notEqual(fx.git(["stash", "pop"], fx.repo, { allowFail: true }).status, 0, "the pop stops on a conflict");
  assertUnmerged(fx);
}

/** Resolve the conflict (both lines kept), then run the `git add` the reason printed; the file is then staged and merged. */
function resolveAsPrinted(fx, r) {
  const add = /mark it resolved with: git (.+)$/m.exec(r.stdout);
  assert.ok(add, r.stdout);
  fx.write("plans/ANCHORS.md", "# Anchors\n- theirs\n- ours\n");
  fx.git(add[1].split(" "));
  assert.equal(fx.git(["status", "--porcelain", "--", "plans/ANCHORS.md"]), "M  plans/ANCHORS.md");
}

test("pass-4 concern 1: before a squash, a `git stash pop` conflict on ANCHORS.md refuses [anchors-unmerged] on the dry run and the run, printing no commit; HEAD, refs, the index and the `UU` status stay as they were; resolved and added as printed, the squash takes the resolved file", () => {
  const fx = fixture();
  fx.plan();
  fx.steps(2);
  popIntoConflict(fx, `[${TAG}/iter-1/step-3] step 3`);
  const before = fx.snapshot();
  let r;
  for (const dry of [true, false]) {
    r = fx.run(["--plan", ID, "--with-anchors", ...(dry ? ["--dry-run"] : [])]);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.equal(r.stdout, `SQUASH:REFUSED [anchors-unmerged] the plan was not squashed and nothing in git was changed; ${RESOLVE_FIRST}\n`);
    assert.deepEqual(fx.snapshot(), dry ? before : fx.recorded(before, r), "the conflict is still in the index and in status");
  }
  resolveAsPrinted(fx, r);
  const ok = fx.run(["--plan", ID, "--with-anchors"]);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /^SQUASH:OK [0-9a-f]{7} replaces 3 commits .* \(\+ plans\/ANCHORS\.md\)$/m);
  assert.equal(fx.git(["show", "HEAD:plans/ANCHORS.md"]), "# Anchors\n- theirs\n- ours");
  assert.equal(fx.git(["status", "--porcelain"]), "");
});

test("pass-4 concern 1: the /tmp/sqrev4/autost shape, a pull with pull.rebase=true and rebase.autoStash=true whose autostash conflicts on ANCHORS.md and leaves no rebase in progress, refuses [anchors-unmerged] on the dry run and the run; nothing in git changes", () => {
  const fx = fixture(); // the upstream a teammate pushes to
  const clone = join(fx.tmp, "clone");
  fx.git(["clone", "-q", fx.repo, clone], fx.tmp);
  fx.git(["config", "pull.rebase", "true"], clone);
  fx.git(["config", "rebase.autoStash", "true"], clone);
  fx.plan(ID, { root: clone });
  fx.steps(2, { cwd: clone });
  fx.commit("teammate anchors", { "plans/ANCHORS.md": "# Anchors\n- theirs\n" });
  fx.write("plans/ANCHORS.md", "# Anchors\n- ours\n", clone); // the archivist's append, not yet committed
  fx.git(["pull", "-q"], clone, { allowFail: true });
  assertUnmerged(fx, clone);
  const before = fx.snapshot(clone);
  for (const dry of [true, false]) {
    const r = fx.run(["--plan", ID, "--with-anchors", ...(dry ? ["--dry-run"] : [])], clone);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.equal(r.stdout, `SQUASH:REFUSED [anchors-unmerged] the plan was not squashed and nothing in git was changed; ${RESOLVE_FIRST}\n`);
    assert.deepEqual(fx.snapshot(clone), dry ? before : fx.recorded(before, r, clone));
  }
});

test("pass-4 concern 1: after a squash, an unmerged ANCHORS.md refuses [anchors-unmerged] on the dry run and the run, never [anchors-after-squash] and its hand commit; resolved and added as printed, the next run names the hand commit, which records the resolved file", () => {
  const fx = threeSteps();
  assert.equal(fx.run(["--plan", ID]).status, 0);
  popIntoConflict(fx, "teammate anchors");
  const before = fx.snapshot();
  let r;
  for (const dry of [true, false]) {
    r = fx.run(["--plan", ID, "--with-anchors", ...(dry ? ["--dry-run"] : [])]);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout, /^SQUASH:REFUSED \[anchors-unmerged\] [0-9a-f]{7} is already this plan's squash and nothing in git was changed; /);
    assert.ok(r.stdout.endsWith(`; ${RESOLVE_FIRST}\n`), r.stdout);
    assert.deepEqual(fx.snapshot(), dry ? before : fx.recorded(before, r));
  }
  resolveAsPrinted(fx, r);
  const next = fx.run(["--plan", ID, "--with-anchors"]);
  assert.equal(next.status, 2, next.stdout + next.stderr);
  assert.match(next.stdout, /^SQUASH:REFUSED \[anchors-after-squash\] /);
  handCommitAsPrinted(fx, next);
  assert.equal(fx.git(["show", "HEAD:plans/ANCHORS.md"]), "# Anchors\n- theirs\n- ours");
  assert.equal(fx.git(["status", "--porcelain"]), "");
});

test("pass-4 concern 1: with a tagged commit on top of the squash, an unmerged ANCHORS.md gets the resolve advice inside [tagged-after-squash], never a commit; nothing in git changes", () => {
  const fx = threeSteps();
  assert.equal(fx.run(["--plan", ID]).status, 0);
  popIntoConflict(fx, `[${TAG}/close] anchors`);
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID, "--with-anchors"]);
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:REFUSED \[tagged-after-squash\] [0-9a-f]{7} is already this plan's squash and 1 commit with this plan's step tag sits on top of it; a squashed plan is never squashed again, so nothing in git was changed; /);
  assert.ok(r.stdout.endsWith(`; ${RESOLVE_FIRST}\n`), r.stdout);
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
});

test("pass-4 concern 1: without --with-anchors an unmerged ANCHORS.md is not read: the squash runs on the old tip's tree, the index is not touched, and the conflict stays in status", () => {
  const fx = fixture();
  fx.plan();
  fx.steps(2);
  popIntoConflict(fx, `[${TAG}/iter-1/step-3] step 3`);
  const old = fx.git(["rev-parse", "HEAD"]);
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^SQUASH:OK [0-9a-f]{7} replaces 3 commits \S+ on main\n/);
  assert.doesNotMatch(r.stdout, /ANCHORS/, "no + plans/ANCHORS.md claim and no restore undo line");
  assert.equal(fx.git(["rev-parse", "HEAD^{tree}"]), fx.git(["rev-parse", `${old}^{tree}`]));
  const after = fx.snapshot();
  assert.equal(after.index, before.index, "stages 1, 2 and 3 are still in the index");
  assert.equal(after.status, before.status, "status still lists UU plans/ANCHORS.md");
});

test("pass-4 concern 1: a failing stage read (`git ls-files`) is exit 1 and changes nothing in git, so a failed read never passes for a merged ANCHORS.md", POSIX_ONLY, () => {
  const fx = fixture();
  fx.plan();
  fx.steps(2);
  popIntoConflict(fx, `[${TAG}/iter-1/step-3] step 3`);
  const before = fx.snapshot();
  const r = fx.run(["--plan", ID, "--with-anchors"], fx.repo, failingGit(fx, "ls-files"));
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /^squash-plan: git ls-files -s -- plans\/ANCHORS\.md failed: fatal: simulated ls-files failure/);
  assert.equal(r.stdout, "");
  assert.deepEqual(fx.snapshot(), fx.recorded(before, r));
});
