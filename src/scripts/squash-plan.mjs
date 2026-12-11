#!/usr/bin/env node
// Requires Node.js 18+
// squash-plan.mjs — collapse a closed plan's step commits into ONE commit.
//
//   node <skill-path>/scripts/squash-plan.mjs --plan <plan-id> [--dry-run] [--with-anchors] [--no-backup-ref]
//
// Run it from the project root (the folder holding plans/), like bootstrap.mjs. The project root
// may be a subfolder of the git work tree.
//
// What it does, in order, and only when every check passes:
//   1. Finds the plan's commits: the unbroken run of first-parent commits at the tip of the current
//      branch whose subject carries this plan's step tag (`[plan-<date>-<hash>/...]`; the date and
//      the 8-hex hash must both match the plan id).
//   2. Keeps the original commits reachable at refs/plans/<plan-id> (not pushed by default, survives gc),
//      so every hash in changelog.md, checkpoints/ and decisions.md still resolves, and undo is one command.
//   3. Builds one commit with `git commit-tree` on the SAME tree as the old tip, parented on the commit
//      before the plan's first step, and moves the branch with a compare-and-swap `git update-ref`.
//      The working tree is never touched, so a dirty tree is neither lost nor swept in. The index is
//      not touched either, except under --with-anchors (below).
//   4. Appends one arrow-free `- SQUASH ...` line to the plan's state.md Transition History.
//
// Outcome record: every run except a dry run then appends one more arrow-free line to that history,
// `- SQUASH RESULT (<time>): <result>`. <result> is the run's first output line (`SQUASH:OK ...`, on
// exit 3 too, `SQUASH:NOOP [slug] ...` or `SQUASH:REFUSED [slug] ...`), or `exit 1: <first error
// line>`, with any arrow (→ or ->) turned into a space. After a squash it follows the `- SQUASH` line.
// A usage error, [bad-plan-id] and [no-plans-dir] come before the plan folder is known and record
// nothing. Writing the line is a plan-file write, never a git change: HEAD, refs and the index stay as
// they were, and bootstrap's .gitignore keeps the plan folder out of `git status`. When it cannot be
// written (no plan folder, state.md or Transition History, or a write error), the exit code and the
// result line stay as they are and one `note:` line says so (on stderr after exit 1, else on stdout).
//
// --with-anchors: when plans/ANCHORS.md has uncommitted changes, the squash commit's tree is the old
// tip's tree plus the working-tree copy of that one file (built in a private index, so other staged
// changes stay out). After the branch moves, the real index entry for plans/ANCHORS.md is refreshed
// to match the new HEAD; a partly staged ANCHORS.md is replaced by the working-tree copy. This is the
// one place the script writes to the real index. If that refresh fails (another process holds the
// index lock), the squash stands: the run prints SQUASH:OK, the undo lines and a note naming the
// repair command (`git restore --staged -- :/plans/ANCHORS.md`), and exits 3. Until the repair runs,
// the next commit would undo the ANCHORS.md change. Pending changes are read with
// --untracked-files=all, so a never-committed ANCHORS.md counts even under
// status.showUntrackedFiles=no. A file that status lists is pending only when a commit would record
// something for it. `git status` lists a file whose size changed without reading it, so under
// core.autocrlf or a .gitattributes eol rule a CRLF copy of the same text is listed. When HEAD, the
// index and the working-tree copy as git would store it (after the clean filters and line-ending
// conversion) hold the same blob and file mode, the run neither claims nor adds ANCHORS.md, and
// after a squash it is NOOP [already-squashed]. If the plan is already squashed (its own squash
// commit is on the branch) and ANCHORS.md is pending, the run refuses [anchors-after-squash] and
// prints the `git commit` to run by hand, with a plain subject that carries no plan tag; it never
// amends the squash. When HEAD and the working tree already agree on ANCHORS.md and only the staged
// copy differs (what an exit 3, or a run killed between the branch move and the index refresh, leaves
// behind), a hand commit would fix nothing, so the run refuses [anchors-index-stale] and prints the
// repair instead: `git restore --staged -- :/plans/ANCHORS.md`. It is a refusal (exit 2), not a
// NOOP, because until the repair runs the next commit would undo the ANCHORS.md change, and exit 0
// would hide that.
// When ANCHORS.md is missing from the working tree while HEAD still has it (deleted, the deletion
// staged or not), the run refuses [anchors-deleted], before a squash and after one, so that neither
// the squash nor a hand commit records the deletion of the committed anchor manifest; the reason
// prints the restore command, `git restore --staged --worktree -- :/plans/ANCHORS.md`.
// When the index holds a stage 1, 2 or 3 entry for ANCHORS.md (an unresolved merge conflict, which
// `git stash pop` or a pull with rebase.autoStash leaves with no merge or rebase in progress, so
// [in-progress-op] does not see it), the run refuses [anchors-unmerged], before a squash and after one,
// ahead of [anchors-deleted], [anchors-index-stale] and [anchors-after-squash]. The working copy holds
// conflict markers that the squash or a hand commit would record, and the index refresh would mark the
// conflict resolved, so `git status` would show nothing. The reason asks for the conflict to be
// resolved and the file marked resolved with `git add -- :/plans/ANCHORS.md` before the script runs
// again; it prints no commit. Without --with-anchors the file is not read: the squash keeps the old
// tip's tree, the index is not touched, and the conflict stays in `git status`.
// Before a squash these two refusals come after [in-progress-op], [detached-head] and the refusals no
// ANCHORS.md change can lift ([not-at-tip], [non-contiguous], [merge-in-range], [root-commit]), and
// before [single-commit] and [referenced]. With commits carrying the plan's step tag on top of its
// squash, [tagged-after-squash] (below) ends with the same repair, restore or resolve advice in place
// of the hand commit.
//
// A squashed plan is never squashed again: once the plan's own squash commit (title tag plus the
// `Plan: <plan-id>` trailer) is on the branch, the run ends there. Commits carrying the plan's step tag
// on top of it (a hand-made `[plan-.../close]` commit, say) are refused [tagged-after-squash] and left
// alone; with none on top the run is NOOP [already-squashed], wherever the squash sits.
//
// The message: the title line `[plan-<date>-<hash>] <title>`, then one column-0 line per original
// commit, oldest first, `- [tag/path] subject (was <short hash>)`, so `git log --grep` for a step tag
// still finds the commit and the dashboard can rebuild the per-step view from git alone. Each original
// body follows its line, indented two spaces (blank lines stay blank), so no body line can pass for a
// step line or for a trailer. Then one trailer block, last: `Plan:`, `Squashed-From:` and one
// `Co-authored-by:` per distinct person, oldest first: every original author other than the identity
// that runs the squash, plus the co-author lines the bodies carried (those lines move out of the
// bodies). The squash's author and author date are whoever runs it, now; neither is rewritten.
//
// Undo: the OK output prints every command needed, in order: move the branch back
// (`git update-ref HEAD <old> <new>`), drop the backup ref, and under --with-anchors unstage
// ANCHORS.md. The `- SQUASH` and `- SQUASH RESULT` lines stay in state.md as a record. If a backup
// ref already exists and is an ancestor of the tip (a squash was undone and the plan got more
// commits), it is moved forward by compare-and-swap, and moved back if the squash then fails. A
// backup ref anywhere else is an error (exit 1) saying it holds the originals of an earlier squash and
// may be their only copy; it prints the command that keeps them at refs/plans/<plan-id>-old first, and
// only then `git update-ref -d`.
//
// Known shapes it does not handle (documented, not fixed):
//   - Plan commits that sit only on the second parent of a merge at the tip (the plan ran on a branch
//     that was merged with --no-ff) are not on the first-parent walk, so the run reports
//     NOOP [no-commits], which reads as if the plan had no commits at all.
//   - A `Revert "[plan-...]"` commit inside the plan's commits carries no step tag, so it counts as a
//     foreign commit and the plan refuses [non-contiguous] for good.
//   - The squash's own author and committer name (user.name, or GIT_AUTHOR_NAME / GIT_COMMITTER_NAME)
//     is written as stored. The commit is UTF-8 (see Text encoding below), and git reads header bytes
//     that are not UTF-8 as Latin-1, so a name stored in another encoding comes out garbled in that one
//     commit. The plan's own authors, read through `git log`, are not affected.
//
// It REFUSES (exit 2, `SQUASH:REFUSED [slug] reason`, nothing in git changed) rather than guess when:
// there is no plans/ folder here, the plan is still open (plans/.current_plan names it) or its state.md
// does not read `# Current State: CLOSE`, HEAD is detached or points at a ref outside refs/heads/ (both
// [detached-head]), a merge/rebase/cherry-pick/revert/bisect is in progress (also in a linked worktree
// or a submodule), the plan's commits are not the tip run (a foreign commit sits on top or between
// them), the run holds a merge or the root commit, or any other branch, tag or remote-tracking ref
// already contains one of the commits (rewriting those would need a force push or strand a tag).
// "Other" means every ref but the current branch's full name (refs/heads/<branch>), so a tag named like
// the branch is another ref. Output names the branch (`on <branch>`) as that full name with refs/heads/
// cut off, as `git branch --show-current` prints it; git's `--short` form reads `heads/<branch>`
// whenever another ref shares the name.
// It stops with exit 1 and changes nothing in git when a git command that a check reads fails or
// times out (`rev-parse --git-path`, `for-each-ref --contains`, the ANCHORS.md status, blob, mode and stage reads,
// `rev-parse HEAD`, `log`), and when the log prints anything but a full commit hash (40 or 64 hex) where a hash or
// parent belongs, or a record short of its five fields. The log is read with --no-show-signature, so
// log.showSignature=true adds nothing, and with NUL between fields and commits (`-z`), so a control
// character in any commit message is carried as it is and never splits a record.
// Text encoding: the log is also read with --encoding=UTF-8, which wins over i18n.logOutputEncoding
// and i18n.commitEncoding, so git converts each original message and author name from the encoding
// its commit records (UTF-8 when it records none) to UTF-8. The squash is written with
// `git -c i18n.commitEncoding=UTF-8 commit-tree`: UTF-8 text and no `encoding` header, whatever the
// user's i18n.commitEncoding says.
// Exit codes: 0 squashed or nothing to do (`SQUASH:OK` / `SQUASH:NOOP [slug]`), 1 usage, git or I/O
// error, 2 refused, 3 squashed but the ANCHORS.md index refresh failed (the note line names the
// repair command; the branch has moved and is not moved back).
//
// Not done here (hooks): commit-tree runs no pre-commit or commit-msg hook. Signing follows
// `commit.gpgsign` (passed as -S, because commit-tree ignores that setting by itself).

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { ANY_PLAN_ID_RE, isMain, parsePlanCommitTag, planDateFromId } from "./shared.mjs";

const IN_PROGRESS = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG", "rebase-merge", "rebase-apply"];

// DECISION plan-2026-12-11T082537-e4f148a0/D-010 — this git runner and recordInState() below stay
// local on purpose. Do NOT swap in another script's git helper: those return null on failure and drop
// stderr, and the squash needs stderr for the user and stdin for the message. Do NOT move the history
// append into shared.mjs either until a third writer of history lines exists; the test that compares
// the SQUASH line's place with bootstrap's close line keeps the two copies in agreement.
/** Run git with argv (never a shell). Contract: -> { ok, out, err }; never throws. */
function git(cwd, args, opts = {}) {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 << 20, timeout: 30_000, ...opts });
  return { ok: !r.error && r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() || r.error?.message || "" };
}

// DECISION plan-2026-12-11T082537-e4f148a0/D-012 — every git result a safety check reads goes
// through gitOut() or an explicit ok check, and every log hash through parseLog()'s full-hash test.
// Do NOT read `git(...).out` alone for a check: a failed or timed-out `for-each-ref --contains`
// printed nothing, which read as "no other ref holds these commits", and log.showSignature lines
// turned hashes into text no check could match; both let the squash rewrite tagged history.
/** git() whose output a check reads. Contract: -> trimmed stdout; throws Error on a failure or timeout. */
function gitOut(cwd, args, opts) {
  const r = git(cwd, args, opts);
  if (!r.ok) throw new Error(`git ${args.join(" ")} failed: ${r.err}`);
  return r.out;
}

const FULL_HASH_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
// DECISION plan-2026-12-11T082537-e4f148a0/D-016 — NUL between fields, and `-z` puts NUL after each
// commit. Do NOT go back to `%x1e`/`%x1f` (or any other printable or control byte) as separators: a
// commit message may hold them, git refuses only NUL, so one old commit holding \x1e stopped every
// squash on the repo (exit 1) and a \x1f in a plan commit's body silently cut it short.
// DECISION plan-2026-12-11T082537-e4f148a0/D-017 — `--encoding=UTF-8`, because this output is decoded
// as UTF-8. Do NOT drop it to honor the user's i18n.logOutputEncoding or i18n.commitEncoding: git then
// prints the plan's messages and author names in that encoding, so under ISO-8859-7 every non-ASCII
// character became U+FFFD in the squash message, and UTF-16 put NUL bytes everywhere (exit 1).
/** The `git log` arguments planSquash() reads, and the field count of one commit's record. */
const LOG_ARGS = ["-z", "--encoding=UTF-8", "--format=%H%x00%P%x00%an <%ae>%x00%s%x00%b"];
const LOG_FIELDS = 5;

/**
 * Parse `git log` output written with LOG_ARGS.
 * Contract: (text) -> [{ hash, parents[], author, subject, body }], newest first; throws Error when
 * a record is short or any hash or parent is not a full commit hash (40 or 64 lower-case hex).
 */
export function parseLog(text) {
  const f = text.split("\0");
  if (f[f.length - 1] === "") f.pop();
  const rows = [];
  for (let i = 0; i < f.length; i += LOG_FIELDS) {
    const [hash, parents, author, subject, body] = f.slice(i, i + LOG_FIELDS);
    const where = `after commit ${rows.length ? rows[rows.length - 1].hash : "(none: this is the branch tip)"}`;
    if (body === undefined) throw new Error(`git log printed a record with ${f.length - i} of ${LOG_FIELDS} fields ${where}; nothing in git was changed`);
    const row = { hash, parents: parents.split(" ").filter(Boolean), author, subject, body };
    const bad = [hash, ...row.parents].find((h) => !FULL_HASH_RE.test(h));
    if (bad !== undefined) throw new Error(`git log printed ${JSON.stringify(bad.slice(0, 60))} where a commit hash belongs (${where}; a log setting may add lines); nothing in git was changed`);
    rows.push(row);
  }
  return rows;
}

/** The 8-hex tail of a plan id, the part every commit tag of the plan carries. */
export const planHash = (planId) => planId.slice(-8);
/** `plan-YYYY-MM-DD-<hash>`: the plan-level tag (the step tag without `/iter-N/step-M`). */
export const planTag = (planId) => `plan-${planDateFromId(planId)}-${planHash(planId)}`;

/**
 * Which of this plan's tags a subject carries: "step" (`[tag/path]`), "squash" (`[tag] title`) or null.
 * Both the date and the hash must match the plan id, so an older plan that shares the 8-hex tail is
 * foreign (SQ-8).
 */
function tagKind(planId, subject) {
  const t = parsePlanCommitTag(subject);
  if (!t || t.hash !== planHash(planId) || t.date !== planDateFromId(planId)) return null;
  return t.path ? "step" : "squash";
}

class Refusal extends Error { constructor(slug, why) { super(why); this.slug = slug; } }
class Noop extends Error { constructor(slug, why) { super(why); this.slug = slug; } }

// SQ-12: markdown bold and code marks are dropped from a title.
const oneLine = (s) => String(s || "").replace(/\*\*|`/g, "").replace(/\s+/g, " ").trim();
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** Quote one argument for a POSIX shell when it holds anything outside a safe set (printed commands). */
const shArg = (s) => (/^[\w.,:/@=+-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);
/** The e-mail inside `Name <email>`, lower-cased; the whole value when there is none. Dedupe key. */
const personKey = (v) => ((/<([^>]*)>/.exec(v) || [])[1] ?? v).trim().toLowerCase();

function planTitle(planDir, planId) {
  const read = (f) => { try { return readFileSync(join(planDir, f), "utf8"); } catch { return ""; } };
  // SQ-12: a bare `# Summary` heading names nothing, so the plan.md Goal is used instead.
  const heading = oneLine((read("summary.md").match(/^# (.+)$/m) || [])[1]).replace(/^Summary:\s*/, "");
  const fromSummary = /^Summary:?$/i.test(heading) ? "" : heading;
  const goal = (read("plan.md").match(/^## Goal[^\S\n]*\n([\s\S]*?)(?=^## |(?![\s\S]))/m) || [])[1] || "";
  const t = fromSummary || oneLine(goal.split("\n").find((l) => l.trim() && !/^\*.*\*$/.test(l.trim()))) || planId;
  return t.length > 72 ? t.slice(0, 71).trimEnd() + "…" : t;
}

/** `Name <email>` of the identity git uses for a new commit's `kind` ("AUTHOR" or "COMMITTER"); "" when unset. */
function ident(repo, kind) {
  const r = git(repo, ["var", `GIT_${kind}_IDENT`]);
  return r.ok ? r.out.replace(/\s+\d+\s+[+-]\d{4}$/, "") : "";
}

/**
 * The squash message (SQ-5, SQ-6). `ordered` is oldest first; each row has hash, subject, body,
 * author ("Name <email>"). Contract: -> string ending in "\n"; pure.
 */
function squashMessage({ planId, title, ordered, base, old, runner }) {
  const short = (h) => h.slice(0, 7);
  const isCoAuthor = (l) => /^co-authored-by:/i.test(l.trim());
  const people = new Map();
  const add = (v) => { const k = personKey(v); if (v && !runner.has(k) && !people.has(k)) people.set(k, v); };
  const steps = [];
  for (const c of ordered) {
    add(c.author);
    const body = c.body.split("\n").map((l) => l.trimEnd());
    for (const l of body) if (isCoAuthor(l)) add(l.trim().replace(/^co-authored-by:\s*/i, "").trim());
    const kept = body.filter((l) => !isCoAuthor(l)).join("\n").replace(/^\n+|\n+$/g, "");
    steps.push(`- ${c.subject} (was ${short(c.hash)})`, ...(kept ? kept.split("\n").map((l) => (l ? `  ${l}` : "")) : []));
  }
  return [
    `[${planTag(planId)}] ${title}`,
    "",
    `Squashed ${plural(ordered.length, "commit")} of ${planId}:`,
    "",
    ...steps,
    "",
    `Plan: ${planId}`,
    `Squashed-From: ${short(base)}..${short(old)}`,
    ...[...people.values()].map((v) => `Co-authored-by: ${v}`),
    "",
  ].join("\n");
}

/**
 * The blob hash of `path` (relative to the git toplevel `repo`) in HEAD, in the working tree and in the
 * index (stage 0), each "" when the path is absent there; `unmerged`: true when the index holds a stage
 * 1, 2 or 3 entry for the path (an unresolved conflict); and `same`: true when all three hold one blob
 * under one file mode, so a commit would record nothing for the path. The working-tree hash is the blob
 * git would store: `hash-object -- <path>` applies the clean filters and the line-ending conversion
 * that core.autocrlf and the path's .gitattributes ask for. Its mode comes from `diff-files`, which
 * prints the mode git would record (core.filemode, core.symlinks) when the stat data differs, and
 * nothing when it matches. All four reads are plumbing, none of which writes the index; porcelain
 * `git diff` may rewrite it to refresh stat data.
 * Contract: (repo, path) -> { head, work, index, unmerged, same }; throws Error (via gitOut) when a git read fails or times out.
 */
function blobCopies(repo, path) {
  const [headMode, , head = ""] = (gitOut(repo, ["ls-tree", "HEAD", "--", path]).split("\t")[0] || "").split(" ");
  const work = existsSync(join(repo, path)) ? gitOut(repo, ["hash-object", "--", path]) : "";
  const staged = gitOut(repo, ["ls-files", "-s", "--", path]).split("\n"); // `<mode> <blob> <stage>\t<path>` lines
  const [indexMode, index = ""] = (staged.find((l) => /^\S+ \S+ 0\t/.test(l)) || "").split(" ");
  const workMode = (/^:\d+ (\d+) /.exec(gitOut(repo, ["diff-files", "--raw", "--", path])) || [])[1] || indexMode;
  const unmerged = staged.some((l) => /^\S+ \S+ [123]\t/.test(l));
  return { head, work, index, unmerged, same: head !== "" && work === head && index === head && headMode === indexMode && workMode === indexMode };
}

/** `<project root>/plans/<plan-id>`: the folder planSquash() reads the plan from and the CLI records each outcome in. */
const planDirOf = (root, planId) => join(resolve(root, "plans"), planId);

/**
 * Work out the squash without changing anything.
 * Contract: ({ root, planId, withAnchors }) -> plan object; throws Refusal / Noop / Error.
 * `root` is the project root: the folder holding plans/ (the current directory for the CLI).
 */
export function planSquash({ root, planId, withAnchors = false }) {
  if (!ANY_PLAN_ID_RE.test(planId || "")) throw new Refusal("bad-plan-id", `"${planId}" is not a plan id`);
  // SQ-2: plans/ is read from the project root, like bootstrap.mjs, never from the git toplevel. It is
  // checked before git is asked anything, so every later outcome has a plan folder to be recorded in.
  const planDir = planDirOf(root, planId), plansDir = dirname(planDir);
  if (!existsSync(plansDir)) throw new Refusal("no-plans-dir", `no plans/ folder in ${resolve(root)}; run from the project root`);
  const top = git(root, ["rev-parse", "--show-toplevel"]);
  if (!top.ok) throw new Refusal("not-a-repo", "not inside a git work tree");
  const repo = top.out;
  let pointer = ""; try { pointer = readFileSync(join(plansDir, ".current_plan"), "utf8").trim(); } catch { /* no pointer */ }
  if (pointer === planId) throw new Refusal("plan-open", "the plan is still active (plans/.current_plan names it); close it first");
  let state = ""; try { state = readFileSync(join(planDir, "state.md"), "utf8"); } catch { /* no plan dir */ }
  if (!/^# Current State:[^\S\n]*CLOSE[^\S\n]*\r?$/m.test(state)) {
    throw new Refusal("plan-not-closed", `${planId}/state.md is missing or does not read "# Current State: CLOSE"`);
  }
  // The ANCHORS.md of THIS project, as a path relative to the git toplevel (git's own path form).
  const anchors = relative(realpathSync(repo), join(realpathSync(plansDir), "ANCHORS.md")).split(sep).join("/");

  for (const f of IN_PROGRESS) {
    const p = gitOut(repo, ["rev-parse", "--git-path", f]);
    // SQ-1: in a linked worktree or a submodule, --git-path prints an absolute path; resolve, never join.
    if (p && existsSync(resolve(repo, p))) throw new Refusal("in-progress-op", `a git operation is in progress (${f})`);
  }
  // DECISION plan-2026-12-11T082537-e4f148a0/D-024 — the branch is read by its full ref name, which the
  // [referenced] filter compares, and the printed name is that ref with `refs/heads/` cut off. Do NOT
  // use `--short` (or `rev-parse --abbrev-ref`): when a tag or another ref shares the branch's name it
  // prints `heads/<name>`, so the filter kept the current branch and every squash refused [referenced].
  // Do NOT drop the refs/heads/ test: leaving HEAD's own ref out by full name would then hide a tag or
  // remote-tracking ref that HEAD points at, and the squash would move that ref.
  const head = git(repo, ["symbolic-ref", "-q", "HEAD"]);
  if (!head.ok) throw new Refusal("detached-head", "HEAD is detached; check out the branch the plan ran on");
  const branchRef = head.out, branch = (/^refs\/heads\/(.+)$/.exec(branchRef) || [])[1];
  if (!branch) throw new Refusal("detached-head", `HEAD points at ${branchRef}, which is not a branch; check out the branch the plan ran on`);
  const old = gitOut(repo, ["rev-parse", "HEAD"]);

  const log = git(repo, ["log", "--no-show-signature", "--first-parent", "-n", "5000", ...LOG_ARGS, "HEAD"]);
  if (!log.ok) throw new Error(`git log failed: ${log.err}`);
  const rows = parseLog(log.out);
  const isStep = (c) => tagKind(planId, c.subject) === "step";
  const run = [];
  for (const c of rows) { if (!isStep(c)) break; run.push(c); }

  // An untracked ANCHORS.md must count even under status.showUntrackedFiles=no.
  const listed = withAnchors && gitOut(repo, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=all", "--", anchors]) !== "";
  const copies = listed ? blobCopies(repo, anchors) : { head: "", work: "", index: "", unmerged: false, same: true };
  // DECISION plan-2026-12-11T082537-e4f148a0/D-021 — pending means a commit would record something,
  // decided by blob and mode. Do NOT trust the status line alone: status lists a file whose size
  // changed without reading it, so a CRLF copy of the same text under core.autocrlf or a .gitattributes
  // eol rule read as pending: `+ plans/ANCHORS.md` on an unchanged tree, a one-commit plan rewritten
  // for nothing, and after a squash a hand commit that stopped at "nothing to commit". Do NOT compare
  // blobs alone either: a chmod changes no blob, and a commit records it.
  const pendingAnchors = listed && !copies.same;
  // DECISION plan-2026-12-11T082537-e4f148a0/D-025 — an unmerged ANCHORS.md (any stage 1, 2 or 3 index
  // entry) is refused [anchors-unmerged], before a squash and after one, ahead of the other ANCHORS.md
  // refusals. Do NOT treat it as pending: `git stash pop` and a rebase.autoStash pull leave it with no
  // operation in progress, the squash committed the working copy's conflict markers, and the index
  // refresh marked the conflict resolved, so status showed nothing. Do NOT print a commit for it
  // either: a hand commit records the same markers.
  const resolveFirst = `${anchors} has an unresolved merge conflict, and a commit of the file as it is would record its conflict markers; resolve the conflict in the file and, before running squash-plan.mjs again with --with-anchors, mark it resolved with: git add -- ${shArg(`:/${anchors}`)}`;
  // DECISION plan-2026-12-11T082537-e4f148a0/D-019 — an ANCHORS.md that HEAD has and the working tree
  // lacks is refused [anchors-deleted], before a squash and after one. Do NOT fold it into
  // [anchors-after-squash]: following that hand commit recorded the deletion of the committed anchor
  // manifest. Do NOT let it reach applySquash() either: `update-index --add` failed there with exit 1,
  // after a dry run had announced `+ plans/ANCHORS.md`.
  const deleted = copies.head !== "" && copies.work === "";
  const restoreDeleted = `${anchors} is missing from the working tree, but it is the committed manifest that keeps decision anchors resolving once plan folders are gone, so no commit should record its deletion; restore the committed copy to the working tree and the index with: ${restoreAnchors({ anchors }, { worktree: true })}`;
  // SQ-4: the subject alone is not proof; this tool's own squash carries a `Plan: <plan-id>` trailer.
  const squashAt = rows.findIndex((c) => tagKind(planId, c.subject) === "squash"
    && c.body.split("\n").some((l) => l.trimEnd() === `Plan: ${planId}`));
  if (squashAt >= 0) {
    // DECISION plan-2026-12-11T082537-e4f148a0/D-013 — the run stops at the plan's own squash.
    // Do NOT let tagged commits above it form a new run: a hand-made `[plan-.../close]` commit was
    // squashed onto the squash and the run then died on the backup ref, whose error pointed at
    // deleting the only copy of the originals. Do NOT suggest a tagged subject for the hand commit.
    const sq = rows[squashAt].hash.slice(0, 7);
    // DECISION plan-2026-12-11T082537-e4f148a0/D-004 — anchors appended after the squash are refused
    // with the manual commit to run. Do NOT amend the squash commit here: that is a second
    // history-rewrite path (new parent, new tree, backup ref to keep in step) for a one-file change
    // that a plain commit on top records just as well.
    const cmd = `git commit -m ${shArg(`Record decision anchors for ${planId}`)} -- ${shArg(`:/${anchors}`)}`;
    // DECISION plan-2026-12-11T082537-e4f148a0/D-015 — when HEAD and the working tree agree on
    // ANCHORS.md and only the staged copy differs (an exit 3, or a run killed between the branch move
    // and the index refresh), the answer is the `git restore --staged` repair, never a hand commit.
    // Do NOT fold this into [anchors-after-squash]: its commit fails "nothing to commit" and leaves the
    // stale entry, so the next ordinary commit undoes the ANCHORS.md change. Do NOT report it as a
    // NOOP either: exit 0 tells a caller nothing is pending while that hazard stands.
    const stale = copies.head !== "" && copies.work === copies.head && copies.index !== copies.head;
    const repair = `only the staged copy of ${anchors} is out of date (HEAD and the working tree already agree, because an earlier run could not refresh it), so there is nothing to commit, but the next commit would undo the ${anchors} change; once no other git process holds the index lock, repair it with: ${restoreAnchors({ anchors })}`;
    const hand = !pendingAnchors ? "" : `; ${copies.unmerged ? resolveFirst : deleted ? restoreDeleted : stale ? repair : `${anchors} has uncommitted changes: commit that one file by hand, under a subject with no plan tag: ${cmd}`}`;
    const above = rows.slice(0, squashAt).filter(isStep).length;
    if (above) throw new Refusal("tagged-after-squash", `${sq} is already this plan's squash and ${plural(above, "commit")} with this plan's step tag ${above === 1 ? "sits" : "sit"} on top of it; a squashed plan is never squashed again, so nothing in git was changed${hand}`);
    if (copies.unmerged) throw new Refusal("anchors-unmerged", `${sq} is already this plan's squash and nothing in git was changed${hand}`);
    if (deleted) throw new Refusal("anchors-deleted", `${sq} is already this plan's squash and nothing in git was changed${hand}`);
    if (stale) throw new Refusal("anchors-index-stale", `${sq} is already this plan's squash and nothing in git was changed${hand}`);
    if (hand) throw new Refusal("anchors-after-squash", `${sq} is already this plan's squash${hand}`);
    throw new Noop("already-squashed", `${sq} is already this plan's single commit`);
  }
  if (!run.length) {
    const elsewhere = rows.filter(isStep).length;
    if (elsewhere) throw new Refusal("not-at-tip", `${elsewhere} commit(s) of this plan exist, but other commits sit on top of them`);
    throw new Noop("no-commits", "no commit on this branch carries this plan's tag");
  }
  const total = rows.filter(isStep).length;
  if (total !== run.length) throw new Refusal("non-contiguous", `${total} commits carry this plan's tag but only the newest ${run.length} form an unbroken run; foreign commits sit between them`);
  if (run.some((c) => c.parents.length > 1)) throw new Refusal("merge-in-range", "a merge commit sits inside the plan's commits");
  const oldest = run[run.length - 1];
  if (!oldest.parents.length) throw new Refusal("root-commit", "the plan's first commit is the repository's root commit");
  if (copies.unmerged) throw new Refusal("anchors-unmerged", `the plan was not squashed and nothing in git was changed; ${resolveFirst}`);
  if (deleted) throw new Refusal("anchors-deleted", `the plan was not squashed and nothing in git was changed; ${restoreDeleted}`);
  if (run.length === 1 && !pendingAnchors) throw new Noop("single-commit", "the plan has one commit; nothing to squash");
  const base = oldest.parents[0];

  const others = gitOut(repo, ["for-each-ref", "--format=%(refname)", "--contains", oldest.hash, "refs/heads", "refs/remotes", "refs/tags"])
    .split("\n").filter(Boolean).filter((r) => r !== branchRef);
  if (others.length) throw new Refusal("referenced", `other refs already contain these commits (${others.slice(0, 4).join(", ")}${others.length > 4 ? ", …" : ""}); squashing would need a force push or strand them`);

  const ordered = [...run].reverse();
  // SQ-6: the person running the squash becomes its author and committer, so is never a co-author.
  const runner = new Set(["AUTHOR", "COMMITTER"].map((k) => ident(repo, k)).filter(Boolean).map(personKey));
  const message = squashMessage({ planId, title: planTitle(planDir, planId), ordered, base, old, runner });
  return { repo, planDir, planId, anchors, branch, old, base, commits: ordered, message, pendingAnchors, backupRef: `refs/plans/${planId}` };
}

/** The current time to the second, `YYYY-MM-DDTHH:MM:SSZ`: the time on every line this script writes to state.md. */
const isoNow = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

/** Insert one bullet at the end of state.md's Transition History (same placement rule as `bootstrap.mjs close`). Best effort; returns true when written. */
function recordInState(planDir, line) {
  const file = join(planDir, "state.md");
  try {
    const text = readFileSync(file, "utf8");
    const at = text.indexOf("## Transition History:");
    if (at < 0) return false;
    let end = text.indexOf("\n## ", at + 1);
    if (end < 0) end = text.length;
    const before = text.slice(0, end).replace(/\s+$/, ""), after = text.slice(end);
    writeFileSync(file + ".tmp", `${before}\n${line}\n${after.replace(/^\n?/, after ? "\n" : "")}`);
    renameSync(file + ".tmp", file);
    return true;
  } catch { return false; }
}

/**
 * Carry out a plan from planSquash(). Contract: (plan, { backupRef }) -> { hash, statePatched, indexError };
 * throws Error on a git failure, with nothing half-moved. `indexError` is "" unless the branch moved
 * but the ANCHORS.md index refresh failed (then it holds git's error text).
 */
export function applySquash(p, { backupRef = true } = {}) {
  const { repo } = p;
  let tree = git(repo, ["rev-parse", `${p.old}^{tree}`]).out;
  let madeRef = false;
  if (p.pendingAnchors) {
    // A private index: the user's own staged changes never enter the commit; exactly one path is added.
    const dir = mkdtempSync(join(tmpdir(), "ip-squash-"));
    try {
      const env = { ...process.env, GIT_INDEX_FILE: join(dir, "index") };
      for (const a of [["read-tree", p.old], ["update-index", "--add", "--", p.anchors]]) {
        const r = git(repo, a, { env }); if (!r.ok) throw new Error(`git ${a[0]} failed: ${r.err}`);
      }
      const w = git(repo, ["write-tree"], { env }); if (!w.ok) throw new Error(`git write-tree failed: ${w.err}`);
      tree = w.out;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
  let priorRef = ""; // the backup ref's value before this run moved it forward (SQ-7)
  if (backupRef) {
    const have = git(repo, ["rev-parse", "-q", "--verify", p.backupRef]);
    if (have.ok && have.out !== p.old) {
      // SQ-7: a squash was undone and the plan got more commits; the old ref is history of the new tip.
      if (!git(repo, ["merge-base", "--is-ancestor", have.out, p.old]).ok) {
        // The keep command's '' old value makes it fail rather than overwrite an existing -old ref.
        throw new Error(`${p.backupRef} already exists and points at ${have.out.slice(0, 7)}, which is not part of this branch. It holds the original commits of an earlier squash of this plan and may be the only copy of them. To keep them, first run: git update-ref ${p.backupRef}-old ${p.backupRef} ''\nOnly then delete the ref with: git update-ref -d ${p.backupRef}`);
      }
      const r = git(repo, ["update-ref", p.backupRef, p.old, have.out]);
      if (!r.ok) throw new Error(`could not move ${p.backupRef} forward: ${r.err}`);
      priorRef = have.out;
    }
    if (!have.ok) { const r = git(repo, ["update-ref", p.backupRef, p.old, ""]); if (!r.ok) throw new Error(`could not create ${p.backupRef}: ${r.err}`); madeRef = true; }
  }
  // A failed squash leaves the backup ref as it found it: dropped if this run made it, moved back if it moved it.
  const dropRef = () => {
    if (madeRef) git(repo, ["update-ref", "-d", p.backupRef, p.old]);
    if (priorRef) git(repo, ["update-ref", p.backupRef, priorRef, p.old]);
  };
  // DECISION plan-2026-12-11T082537-e4f148a0/D-003 — commit-tree on the old tip's tree, then a
  // compare-and-swap update-ref. Do NOT replace this with `git reset --soft <base>` plus `git commit`:
  // that leaves a window with the branch at the base, needs a restore on failure, and sweeps whatever
  // the user had staged into the commit. The cost (no commit hooks run) is disclosed in the header.
  const sign = git(repo, ["config", "--bool", "--get", "commit.gpgsign"]).out === "true" ? ["-S"] : [];
  // DECISION plan-2026-12-11T082537-e4f148a0/D-017 — the message is UTF-8, so the commit is written
  // with i18n.commitEncoding=UTF-8 and records no `encoding`. Do NOT drop the `-c` to honor the user's
  // setting: commit-tree labels the commit with i18n.commitEncoding, and an `encoding ISO-8859-7`
  // header over UTF-8 bytes makes every reader show the squash message's non-ASCII text garbled.
  const made = git(repo, ["-c", "i18n.commitEncoding=UTF-8", "commit-tree", tree, "-p", p.base, ...sign, "-F", "-"], { input: p.message });
  if (!made.ok) { dropRef(); throw new Error(`git commit-tree failed: ${made.err}`); }
  // Compare-and-swap: fails, changing nothing, if the branch moved since planSquash() read it.
  const moved = git(repo, ["update-ref", "-m", `iterative-planner: squash ${p.planId} (${plural(p.commits.length, "commit")})`, "HEAD", made.out, p.old]);
  if (!moved.ok) { dropRef(); throw new Error(`the branch moved while squashing; nothing in git was changed (${moved.err})`); }
  // DECISION plan-2026-12-11T082537-e4f148a0/D-012 — a failed refresh of the real index is reported
  // (a note naming the repair command, exit 3), never ignored and never rolled back. Do NOT move the
  // branch back here: the squash commit is complete, and a second compare-and-swap could itself fail.
  // Do NOT drop the check either: a stale index entry makes the next commit undo the ANCHORS.md change.
  let indexError = "";
  if (p.pendingAnchors) { // the index entry now equals the new HEAD's
    const r = git(repo, ["update-index", "--add", "--", p.anchors]);
    if (!r.ok) indexError = r.err.split("\n")[0] || "git update-index failed";
  }
  const statePatched = recordInState(p.planDir, `- SQUASH (${isoNow()}): ${plural(p.commits.length, "commit")} ${p.base.slice(0, 7)}..${p.old.slice(0, 7)} into ${made.out.slice(0, 7)}${backupRef ? `; originals kept at ${p.backupRef}` : ""}`);
  return { hash: made.out, statePatched, indexError };
}

/**
 * The command that sets the index entry of ANCHORS.md to the HEAD version (undo after an undo of HEAD,
 * repair after a squash); with `worktree`, the working-tree copy too (restore after a deletion).
 */
const restoreAnchors = (p, { worktree = false } = {}) => `git restore --staged${worktree ? " --worktree" : ""} -- ${shArg(`:/${p.anchors}`)}`;

/** SQ-11: every command that undoes a squash, in the order to run them. Contract: (plan, applySquash result, { backupRef }) -> string[]. */
export function undoCommands(p, r, { backupRef = true } = {}) {
  return [
    `git update-ref HEAD ${p.old.slice(0, 12)} ${r.hash.slice(0, 12)}`,
    ...(backupRef ? [`git update-ref -d ${p.backupRef} ${p.old.slice(0, 12)}`] : []),
    ...(p.pendingAnchors ? [restoreAnchors(p)] : []),
  ];
}

const USAGE = "Usage: node squash-plan.mjs --plan <plan-id> [--dry-run] [--with-anchors] [--no-backup-ref]";
/** The refusals planSquash() raises before the plan folder is known; no outcome line is written for them. */
const BEFORE_PLAN_DIR = new Set(["bad-plan-id", "no-plans-dir"]);
/** A history note line holds no arrow: the validator and the dashboard read `→` or `->` as a transition. */
const arrowFree = (s) => s.replace(/\s*(?:→|->)\s*/g, " ");
const NOT_WRITTEN = "(no plan folder, state.md or Transition History, or the file could not be written)";

if (isMain(import.meta.url)) {
  const argv = process.argv.slice(2);
  const at = argv.indexOf("--plan");
  const value = argv[at + 1];
  const known = new Set(["--plan", "--dry-run", "--with-anchors", "--no-backup-ref"]);
  const stray = argv.filter((a, i) => !known.has(a) && i !== at + 1);
  // SQ-9: a flag in the value slot (`--plan --dry-run`) is a usage error, not a bad plan id.
  const doubled = argv.filter((a) => a === "--plan").length > 1;
  if (at < 0 || !value || value.startsWith("--") || doubled || stray.length) { console.error(USAGE); process.exit(1); }
  const dryRun = argv.includes("--dry-run");
  const out = [], err = []; // stdout and stderr lines, printed after the outcome is recorded
  let code = 0, record = !dryRun;
  try {
    const p = planSquash({ root: process.cwd(), planId: value, withAnchors: argv.includes("--with-anchors") });
    if (dryRun) {
      out.push(`SQUASH:DRY-RUN ${plural(p.commits.length, "commit")} ${p.base.slice(0, 7)}..${p.old.slice(0, 7)} on ${p.branch}${p.pendingAnchors ? ` + ${p.anchors}` : ""}\n\n${p.message}`);
    } else {
      const backupRef = !argv.includes("--no-backup-ref");
      const r = applySquash(p, { backupRef });
      out.push(`SQUASH:OK ${r.hash.slice(0, 7)} replaces ${plural(p.commits.length, "commit")} ${p.base.slice(0, 7)}..${p.old.slice(0, 7)} on ${p.branch}${p.pendingAnchors ? ` (+ ${p.anchors})` : ""}`);
      out.push(...undoCommands(p, r, { backupRef }).map((c) => `  undo: ${c}`));
      // The outcome line would fail the same way, so it is not tried, and this one note covers both lines.
      if (!r.statePatched) { out.push(`  note: state.md was not updated ${NOT_WRITTEN}`); record = false; }
      if (r.indexError) {
        out.push(`  note: the branch has moved, but the staged copy of ${p.anchors} was not refreshed (${r.indexError}); until it is, the next commit would undo the ${p.anchors} change. Once no other git process holds the index lock, run: ${restoreAnchors(p)}`);
        code = 3;
      }
    }
  } catch (e) {
    if (e instanceof Noop) out.push(`SQUASH:NOOP [${e.slug}] ${e.message}`);
    else if (e instanceof Refusal) { out.push(`SQUASH:REFUSED [${e.slug}] ${e.message}`); code = 2; if (BEFORE_PLAN_DIR.has(e.slug)) record = false; }
    else { err.push(`squash-plan: ${e.message}`); code = 1; }
  }
  // DECISION plan-2026-12-11T082537-e4f148a0/D-018 — the script records its own outcome, every one but
  // a dry run, once the plan folder is known. Do NOT go back to recording only a squash: a refusal or an
  // error then rested on a line the orchestrator writes afterwards, which a skipped write or a session
  // stopped first loses, so recovery ran the squash again, and squashed once the refusal's cause had
  // cleared. Do NOT let a failed write change the exit code or the result line: the outcome stands.
  if (record) {
    const result = code === 1 ? `exit 1: ${err[0].split("\n")[0]}` : out[0];
    if (!recordInState(planDirOf(process.cwd(), value), `- SQUASH RESULT (${isoNow()}): ${arrowFree(result)}`)) {
      (code === 1 ? err : out).push(`  note: no SQUASH RESULT line was written to state.md ${NOT_WRITTEN}`);
    }
  }
  if (out.length) console.log(out.join("\n"));
  if (err.length) console.error(err.join("\n"));
  process.exitCode = code;
}
