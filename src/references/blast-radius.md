# Blast Radius Reference

Per-edit informational signal. Surfaces how far an individual file edit reaches. Never blocks execution. Computed by `scripts/blast-radius.mjs` and recorded in `{plan-dir}/changelog.md` field 6.

## Goal

A small change in a shared module can ripple to dozens of callers. A large change in an isolated leaf is local. The plan-level Failure Modes table sees this only at coarse grain. Blast radius surfaces it **per file edit** so the per-edit changelog tells the truth: "tiny edit, big radius" stops being invisible.

## Tiers

| Tier | Score | Meaning |
|---|---|---|
| `LOW(N)` | 0–2 | Localized, safe to interpret as low-risk on its own |
| `MED(N)` | 3–5 | Reaches multiple callers or shared paths; warrants a glance at REFLECT |
| `HIGH(N)` | ≥6 | Wide reach (shared module, public API, many reverse deps); reviewer must surface it |
| `UNKNOWN(reason)` | — | Could not score (no git, binary file, scan timeout, failed reverse-dependency search, script unavailable). Inform-only. |

`Score = Σ(signal weights)`. Tier = triage label; score = comparison within tier.

## Signals

| Signal | Range | Source / heuristic |
|---|---|---|
| LOC churn | 0–3 | `git diff --numstat` (added + removed): ≤20 → 0, 21–80 → 1, 81–200 → 2, >200 → 3 |
| Reverse-dep count | 0–3 | grep across repo for imports/requires of this file. 0 → 0, 1–5 → 1, 6–20 → 2, >20 → 3 |
| Shared-path flag | 0 or 2 | repo-root-relative path matches `(^|/)(lib|core|shared|common|utils|types)/` (case-insensitive) |
| Public-API touch | 0 or 2 | diff added line matches `^\+\s*(export\b|pub\s|public\s|def\s+[a-z]|func\s+[A-Z])` (extension-aware; `func\s+[A-Z]` covers Go exported funcs) |
| Test coverage delta | 0 or -1 | tests in same iteration added/modified for this file (subtracts 1 — testing reduces effective radius) |
| Iteration history | 0 or 1 | the file's path appears in the active plan's `state.md` (any section) or a `checkpoints/*.md` file, meaning it was already touched or named earlier in this plan (proximity to 3-strike) |

Signals are intentionally cheap. No AST, no language server, no LLM. False negatives on dynamic dispatch are accepted.

## Untracked / new files (the `CREATE` case)

**A file does not need to be staged or committed to be scored.** Score a file the moment you write it; the result is identical to the score after `git add`.

`git diff HEAD` excludes untracked files by design, so the diff-driven signals would report `0` for a brand-new file — the `OP=CREATE(+N)` case, and usually the riskiest edit. The scorer therefore probes tracked-ness (`git ls-files --error-unmatch`) and, for an untracked-but-existing file, **synthesizes the CREATE diff from the file's content**:

| Signal | Untracked (new file) behavior |
|---|---|
| LOC churn | `added` = the file's line count, `removed` = 0 (a trailing newline is a terminator, not a line; an empty file is `added = 0`). Same 0–3 thresholds. |
| Public-API touch | Scans the file **body** instead of diff `+` lines — every line of a new file is an added line. Same pattern, same 0-or-2 score. |
| Test coverage delta | The changed-file set unions `git diff --name-only` with the untracked entries of `git status --porcelain`, so a **new** test file written alongside a new module still counts. |
| Reverse-dep / shared-path / iteration-history | Unchanged — none of them read the diff. |

Tracked files keep the exact diff-driven path: their scores are unaffected by this synthesis (pinned by a regression test). Untracked files that are binary, a directory, or nonexistent still fall through to the `UNKNOWN(...)` guards below.

**Do not** `git add` a file just to score it — the scorer is advisory and never mutates the index.

## Output format

CLI:
```
node <skill-path>/scripts/blast-radius.mjs <file>              # default — single line
node <skill-path>/scripts/blast-radius.mjs <file> --verbose    # add per-signal breakdown
node <skill-path>/scripts/blast-radius.mjs <file> --json       # machine-readable JSON
```
`<file>` may be any path form (CWD-relative or absolute), invoked from any CWD — the script derives the repo root itself and scores in the repo-root frame.

Stdout (default, single line, exit 0):
```
radius:LOW(2)
```
With `--verbose`:
```
radius:LOW(2) loc=1(+12,-3) deps=1(2) shared=0 api=0(0) tests=0 hist=0
```
Field 1 (`radius:TIER(score)`) is what the executor pastes into changelog.md field 6. Remaining fields are the per-signal breakdown; counts in parens are LOC added/removed, reverse-dep count, public-API hit count.

`--json` mode emits a structured object with `tier`, `score`, `file`, and a `signals` map.

Failure modes (all exit 0; informational):
- No git in tree → `radius:UNKNOWN(no-git)`
- Binary / unreadable → `radius:UNKNOWN(unreadable)`
- File not on disk and not in the diff (deleted prior, never existed) → `radius:UNKNOWN(not-tracked)`
- Target path is a directory → `radius:UNKNOWN(is-directory)`
- No file argument supplied → `radius:UNKNOWN(no-file-arg)`
- Scan hit the time limit → `radius:UNKNOWN(timeout)`. Each git or grep call gets 1500 ms; on a large repo, set `IP_BLAST_RADIUS_TIMEOUT_MS` to a larger whole number of milliseconds (0, negative or non-numeric values are ignored).
- Reverse-dependency search failed (git grep and grep both) → `radius:UNKNOWN(grep-failed)`

## Limitations (known false negatives)

- Dynamic dispatch (Ruby metaprogramming, Python decorators, Go interface satisfaction) under-counts reverse deps.
- Dependency injection containers and string-based references (e.g. `service_locator.get("foo")`) are invisible to grep.
- Re-exports through barrel files inflate or hide reverse-dep count depending on grep pattern.
- Generated code: a small change in a generator template can have huge ripple invisible to git diff (only the template is in diff).
- `from`, `require` and `export ... from` count only when the name starts a path segment (after `/` or `\`) and carries at most one extension, so `./data.js` is not an importer of `a.js`.
- `import` and `use` match the name between non-identifier characters, and a hyphen or a dot in a quoted path is never a boundary, so `./my-foo` and `./foo.module.css` do not count for `foo.js`.
- `#include` needs the name at the start of a path segment with at most one extension, so `#include "data.h"` is not an importer of `a.c`.
- A query or hash after the path (`./foo?raw`, `./foo.js?worker`) counts in `from`, `require` and a quoted `import`, but only after the name: a name inside the query or hash (`./bar?x=/foo`) does not, while a leading `#` specifier (a bare `#foo` alias or `#internal/foo`) does; `./#a/foo` does not, because the `#` there starts a hash.
- Python `from X import y` (plain, relative or dotted: `from foo import x`, `from .foo import x`, `from pkg.foo import x`) is missed.
- A dynamic `import("./foo.js")` with no space after `import` is missed.
- Go `import ( ... )` blocks and Python parenthesized imports (`from pkg import (` over several lines) are missed; a multi-line JS `import { ... } from "./foo"` is found through its closing `from` line.
- A name that follows `import` after a quote on the same line is missed.
- The public-API pattern misses Python `async def` and `class`, CommonJS `module.exports` / `exports.x` and Go types and receiver methods.
- A path outside the repo is scored as an untracked file instead of being refused.
- Glob characters in a path (`pages/[id].tsx`) hide sibling files from the dependent count, and C-quoted non-ASCII names lose the test credit.
- Before a repository's first commit, a staged file that was edited again scores only its staged lines, because `git diff HEAD` has nothing to compare against; the score is correct from the first commit on.

These limitations are documented but not patched. Radius is **informative**, not authoritative.

## Usage

| Actor | When | Action |
|---|---|---|
| Reviewer (iter ≥ 2 by default; earlier by orchestrator choice) | REFLECT | Scan changelog for HIGH + tiny-LOC/HIGH-score outliers → surface in `findings/review-iter-N[-passM].md` |
| Executor | mid-step | Informational only; may log in commit footer. Never gates. |
| CLOSE | optional | List HIGH edits in `summary.md` |

A HIGH-radius edit with no decision-ref (changelog field 7 is `-`) IS a reviewer CONCERN worth raising in `## Concerns`, unless the reviewer can positively confirm none of `decision-anchoring.md`'s 5 anchor-trigger conditions apply to that edit. This is consistent with, not a contradiction of, the "Never gates" line above and the "Radius is **informative**, not authoritative" framing in Limitations: raising a CONCERN in review output is judgment surfaced for a human/orchestrator to weigh, not a gate that blocks execution.

## Anti-patterns

- Treating tier as a hard gate — radius is informational.
- Tuning thresholds — the point is outlier surfacing, not score optimization.
- Plan-level decisions from radius — that's Failure Modes' job.
