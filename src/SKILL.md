---
name: iterative-planner
description: >
  State-machine driven iterative planning and execution for complex coding tasks.
  Cycle: Explore → Plan → Execute → Reflect → Pivot. Filesystem as persistent memory.
  Use for multi-file tasks, migrations, refactoring, failed tasks, or anything non-trivial.
version: __SKILL_VERSION__
released: __SKILL_DATE__
commit: __SKILL_COMMIT__
---

# Iterative Planner

**Core Principle**: Context Window = RAM. Filesystem = Disk.
Write to disk immediately. The context window will rot. The files won't.

**`{plan-dir}`** = `plans/plan-YYYY-MM-DDTHHMMSS-XXXXXXXX/` (active plan directory under project root; UTC timestamp, colon-free, 8-hex tail). Directories created before v2.36.0 use the legacy shape `plans/plan_YYYY-MM-DD_XXXXXXXX/` — never generated again, but **always still read**: every id-recognizing path (pointer, `retire`, anchor scan, `## <plan-id>` sections, `*Plan:*` preamble, sliding-window trim, INDEX date) accepts the union of both grammars.
**Discovery**: `plans/.current_plan` contains the plan directory name. One active plan at a time.
**Cross-plan context**: `plans/FINDINGS.md`, `plans/DECISIONS.md` (merged on close), `plans/LESSONS.md` (rewritten on close), `plans/SYSTEM.md` (system atlas — domain-neutral map of the target system, rewritten on close), `plans/INDEX.md` (topic→directory map, survives sliding-window trim). Caps + R/W rules: File Lifecycle Matrix.

## Orchestrator Role Assumption (READ FIRST)

This skill is driven by a state-machine orchestrator. The authoritative runtime dispatch logic — sub-agent spawning, the six Presentation Contracts, the PLAN compression gate, and the EXECUTE pre-step gate — lives in `agents/ip-orchestrator.md`, NOT in this file. This file is the protocol and state-machine **specification**; `agents/ip-orchestrator.md` is the **procedure** you execute.

On activation, determine your mode:

1. **Already the orchestrator** — if you were launched as `iterative-planner-orchestrator` (via `claude --agent iterative-planner-orchestrator`) OR you have already read `agents/ip-orchestrator.md` and assumed that role earlier in this conversation: do NOT re-read it and do NOT spawn another orchestrator. You ARE the orchestrator — continue with the dispatch logic you already hold. This guard is evaluated FIRST and short-circuits the reload loop that would otherwise arise because `agents/ip-orchestrator.md` declares `skills: [iterative-planner]` (loading it re-loads this skill).
2. **Agent definitions installed** — if `agents/ip-orchestrator.md` is readable and you are NOT already operating as the orchestrator: immediately Read `agents/ip-orchestrator.md` and assume that role for the remainder of this conversation. Resolve `agents/ip-orchestrator.md` against the skill base directory the harness announces on activation (the "Base directory for this skill: ..." line). Treat its Sub-Agent Dispatch Rules, Presentation Contracts, compression gate, and pre-step gate as your operating procedure. Adopt the role **in-thread** — do NOT spawn or launch a separate `iterative-planner-orchestrator` agent. On first activation, FIRST emit the version + credit banner as the load-up line — run `node <skill-path>/scripts/bootstrap.mjs banner` and surface its stdout verbatim — then announce the live mode with one user-visible line — e.g. `[iterative-planner] orchestrator engaged — dispatching specialized sub-agents.` — so the user sees the version and credit and knows sub-agent dispatch is active. Then begin bootstrapping.
3. **Monolithic fallback** — if `agents/ip-orchestrator.md` (and the `agents/ip-*.md` definitions) are NOT installed: run the full protocol yourself in this single thread, driving the state machine from this file's spec — the per-state operative rules come from the `emit-state` router (see below), NOT from inline bodies (the Per-State Rules section is summaries + pointers only) — and FIRST emit the version + credit banner as the load-up line — run `node <skill-path>/scripts/bootstrap.mjs banner` and surface its stdout verbatim — then announce the degraded mode with one user-visible line on activation — e.g. `[iterative-planner] sub-agent definitions not found — running monolithic (single-thread) mode.` — so the user sees the version and credit and silent degradation becomes a visible signal. Use `Task` subagents where this file calls for parallel work (EXPLORE, REFLECT review). The state machine, gates, leash, and Presentation Contracts (`references/file-formats.md`) are identical — you are simply both coordinator and worker. In this mode you also run `node <skill-path>/scripts/emit-state.mjs --state <state>` on entering each of EXPLORE/PLAN/EXECUTE/REFLECT/PIVOT and follow its output as the operative per-state rules (the Per-State Rules section here is now a summary + pointer; the scripts ship with the skill bundle, so the router resolves even without agent definitions installed).

**Idempotency rule**: the trigger for reading `agents/ip-orchestrator.md` is "not yet operating as the orchestrator." Once you have read it once in this conversation, condition 1 holds for every subsequent skill re-trigger — you never read it twice, and there is no spawn, so no reload loop.

### Resolving `<skill-path>`

`<skill-path>` is the **skill's installed base directory** — the one the harness announces to the activating conversation ("Base directory for this skill: ..."). It is the single definition; everything below is a pointer to it.

- **The orchestrator** sees that announcement and holds the absolute path.
- **Sub-agents do not.** So the orchestrator MUST pass it down: every spawn prompt opens with a `SKILL PATH: <absolute-path>` line. A sub-agent resolves `<skill-path>` from that line — nowhere else.
- **Fallback** (line absent, e.g. an out-of-band dispatch): use the installed skill bundle, `~/.claude/skills/iterative-planner/`.
- **It is NEVER a path relative to the target project's root.** A shipped prompt that says `src/scripts/<x>.mjs` is always wrong: a consuming project has no `src/scripts/` and the invocation silently resolves to nothing, disabling whatever check it was supposed to run. This failure is mechanically gated — `scripts/check-agent-wiring.mjs` rules (a) and (d).

## State Machine

```mermaid
stateDiagram-v2
    [*] --> EXPLORE
    EXPLORE --> PLAN : enough context
    PLAN --> EXPLORE : need more context
    PLAN --> PLAN : user rejects / revise
    PLAN --> EXECUTE : user approves
    EXECUTE --> REFLECT : phase ends/failed/surprise/leash
    REFLECT --> CLOSE : all criteria met
    REFLECT --> PIVOT : failed / better approach
    REFLECT --> EXPLORE : need more context
    REFLECT --> EXECUTE : same-iteration completion-fix
    PIVOT --> PLAN : new approach ready
    CLOSE --> [*]
```

| State | Purpose | Allowed Actions |
|-------|---------|-----------------|
| EXPLORE | Gather context | Read-only on project. Write only to `{plan-dir}`. |
| PLAN | Design approach | Write plan.md. NO code changes. |
| EXECUTE | Implement step-by-step | Edit files, run commands, write code. |
| REFLECT | Evaluate results | Read outputs, run tests, review diffs. Update verification.md, decisions.md. |
| PIVOT | Revise direction | Log pivot in decisions.md. Do NOT write plan.md yet. |
| CLOSE | Finalize | Audit decision anchors. Append this plan's anchored decisions to `plans/ANCHORS.md`. Write summary.md. Merge findings/decisions. Rewrite LESSONS.md (trim by importance-then-recency, never drop `[I:5]` — see ip-archivist Step 4) + SYSTEM.md atlas (demote-by-staleness — see ip-archivist Step 5). Compress consolidated files if needed. Caps: Lifecycle Matrix. |

### Transitions

| From → To | Trigger |
|-----------|---------|
| EXPLORE → PLAN | Sufficient context. ≥3 indexed findings in `findings.md`. |
| PLAN → EXPLORE | Can't state problem, can't list files, or insufficient findings. |
| PLAN → PLAN | User rejects plan. Revise and re-present. |
| PLAN → EXECUTE | User explicitly approves. |
| EXECUTE → REFLECT | Execution phase ends (all steps done, failure, surprise, or leash hit). |
| REFLECT → CLOSE | All criteria verified PASS in `verification.md`, no regressions, no simplification blockers. **User confirms.** |
| REFLECT → PIVOT | Failure or better approach found. |
| REFLECT → EXPLORE | Need more context. |
| REFLECT → EXECUTE | Completion-fix remediation surfaced during REFLECT: small fixes to finish the SAME iteration's work (not a new approach → not PIVOT; not more context → not EXPLORE). Same iteration only — `iter` does not increment. Not a general re-loop. A fix that repairs plan step M is numbered as a sub-step of it, `iter-N/step-M.K` (K counts 1, 2, … over successive fixes to that same step), so the changelog `step` field always names a numbered step. Neither the declared nor the enforced iteration changes across these round trips; the separate round cap counts them (see Iteration Limits, below). |
| PIVOT → PLAN | New approach formulated. Decision logged. |

> **Bootstrap shortcuts**: `bootstrap.mjs close` allows closing from any state (EXPLORE→CLOSE, PLAN→CLOSE, EXECUTE→CLOSE, PIVOT→CLOSE). These are administrative exits — the protocol CLOSE steps (summary.md, decision audit, LESSONS.md update) should be completed by the agent before running `close`. These four edges — plus two more bootstrap-generated ones, `UNKNOWN→CLOSE` (fallback close from a corrupt/unreadable state.md) and `CLOSE→CLOSE` (idempotent re-close) — are deliberately absent from the Mermaid diagram above and from the Transitions table; the diagram and table show only the primary protocol flow. `VALID_TRANSITIONS` in `validate-plan.mjs` is the authoritative list of every transition the validator accepts — read it, not the diagram, for the complete transition set.

Every transition → log in `state.md`. PIVOT transitions → also log in `decisions.md` (what failed, what learned, why new direction).
At CLOSE → audit decision anchors (`references/decision-anchoring.md`). Merge per-plan findings/decisions to `plans/FINDINGS.md` and `plans/DECISIONS.md`. Update `plans/LESSONS.md` with significant lessons (rewrite to ≤200 lines). Compress consolidated files if >500 lines (see "Consolidated File Management").

### Protocol Tiers

Check tiers: **CORE** (always enforced) | **EXTENDED** (iter ≥ 2 unless a rule's own marker states otherwise; marked *(EXTENDED)* in rules below). EXTENDED checks address anchoring bias, ghost constraints, prediction drift.

### Mandatory Re-reads (CRITICAL)

These files are active working memory. Re-read during the conversation, not just at start.

| When | Read | Why |
|------|------|-----|
| Before any EXECUTE step | `state.md`, `plan.md`, `progress.md` | Confirm step, manifest, fix attempts, progress sync |
| Before writing a fix | `decisions.md` | Don't repeat failed approaches. Check 3-strike. |
| Before modifying `DECISION`-commented code | Referenced `decisions.md` entry | Understand why before changing |
| Before PLAN or PIVOT | `decisions.md`, `findings.md`, `findings/*`, `plans/LESSONS.md`, `plans/SYSTEM.md`, `plans/DECISIONS.md` *(PLAN only)*, `changelog.md` *(PIVOT only)* | Ground plan in known facts + institutional memory + system atlas |
| Before any REFLECT | `plan.md` (criteria + verification strategy + assumptions), `progress.md`, `verification.md`, `findings.md`, `checkpoints/*`, `decisions.md`, `changelog.md` | Phase 1 Gate-In: full context before evaluating |
| Every 10 tool calls | `state.md` (and `node <skill-path>/scripts/bootstrap.mjs status` for the one-line summary; re-read `plan.md` in full only when `status` shows a step or state you did not expect) | Reorient. Right step? Scope crept? |

`|messages| > 50` → re-read `state.md` + `plan.md` before every response. Files are truth, not memory.

When `decisions.md` or `changelog.md` contain a `<!-- COMPRESSED-SUMMARY -->` block, the block is your fast-path for D-NNN lookup / changelog overview — the raw entries below the block remain authoritative.

## Bootstrapping

```bash
node <skill-path>/scripts/bootstrap.mjs "goal"              # Create new plan (backward-compatible)
node <skill-path>/scripts/bootstrap.mjs new "goal"           # Create new plan
node <skill-path>/scripts/bootstrap.mjs new --force "goal"   # Close active plan, create new one
node <skill-path>/scripts/bootstrap.mjs resume               # Re-entry summary for new sessions
node <skill-path>/scripts/bootstrap.mjs status               # One-line state summary
node <skill-path>/scripts/bootstrap.mjs close                # Close plan (preserves directory)
node <skill-path>/scripts/bootstrap.mjs list                 # Show all plan directories
node <skill-path>/scripts/bootstrap.mjs banner               # Print version + credit banner (no active plan needed)
node <skill-path>/scripts/bootstrap.mjs retire <plan-id>     # Mark a removed plan's DECISION anchors [STALE], drop its dir
node <skill-path>/scripts/bootstrap.mjs reset-attempts       # Clear active plan's Fix Attempts (unjam stale leash counter)
node <skill-path>/scripts/bootstrap.mjs compress             # Compress the active plan's decisions.md and changelog.md (PLAN gate)
node <skill-path>/scripts/validate-plan.mjs                  # Validate active plan compliance
```

`new` refuses if active plan exists — use `resume`, `close`, or `--force`.
Before `new`, read the Transition History of the newest closed plan that `bootstrap.mjs list` shows: if its last `- SQUASH CONSENT (<time>): ...` line ends in `yes` and no `- SQUASH (` or `- SQUASH RESULT (` line follows it, finish item 13 of Recovery from Context Loss for that plan first, because the new plan's commits would sit on top of its commits and make the agreed squash refuse.
`new` ensures `.gitignore` includes `plans/` — prevents plan files from being committed during EXECUTE step commits.
`close` merges per-plan findings/decisions to consolidated files, updates `state.md`, appends to `plans/INDEX.md`, snapshots `plans/LESSONS.md` to the plan directory, and removes the `.current_plan` pointer. The protocol CLOSE state (writing `summary.md`, auditing decision anchors, updating `plans/LESSONS.md`) should be completed by the agent before running `close`.
After bootstrap → **read every file in `{plan-dir}`** (`state.md`, `plan.md`, `decisions.md`, `findings.md`, `progress.md`, `verification.md`, `changelog.md`) before doing anything else. Then begin EXPLORE. User-provided context → write to `findings.md` first.

## Filesystem Structure

```
plans/
├── .current_plan                  # → active plan directory name
├── FINDINGS.md                    # Consolidated findings across all plans (merged on close)
├── DECISIONS.md                   # Consolidated decisions across all plans (merged on close)
├── LESSONS.md                     # Cross-plan lessons learned (≤200 lines, rewritten on close)
├── LESSONS-archive.md             # Lines dropped by the LESSONS.md trim, appended on close (conditional — not created by bootstrap)
├── SYSTEM.md                      # System atlas — domain-neutral map of the target system (≤300 lines, rewritten on close)
├── INDEX.md                       # Topic→directory mapping (updated on close, survives trim)
├── ANCHORS.md                     # Committed, append-only manifest — one line per anchored decision (appended on close)
└── plan-2026-02-14T103055-a3f1b2c9/   # {plan-dir} (legacy dirs: plan_2026-02-14_a3f1b2c9/)
    ├── state.md                   # Current state + transition log
    ├── plan.md                    # Living plan (rewritten each iteration)
    ├── decisions.md               # Append-only decision/pivot log
    ├── findings.md                # Summary + index of findings
    ├── findings/                  # Detailed finding files (subagents write here)
    ├── progress.md                # Done vs remaining
    ├── verification.md            # Verification results per REFLECT cycle
    ├── changelog.md               # Per-edit ledger (one line per file edit, append-only)
    ├── checkpoints/               # Snapshots before risky changes
    ├── lessons_snapshot.md        # LESSONS.md snapshot at close (auto-created)
    └── summary.md                 # Written at CLOSE
```

Templates: `references/file-formats.md`

### File Lifecycle Matrix

R = read only | W = update (implicit read + write) | R+W = distinct read and write operations | — = do not touch (wrong state if you are).

**Read-before-write rule**: Always read a plan file before writing/overwriting it — even on the first update after bootstrap. Claude Code's Write tool will reject writes to files you haven't read in the current session. This applies to every W and R+W cell below.

| File | EXPLORE | PLAN | EXECUTE | REFLECT | PIVOT | CLOSE |
|------|---------|------|---------|---------|---------|-------|
| state.md | W | W | R+W | W | W | W |
| plan.md | — | W | R+W | R | R | R |
| decisions.md | — | R+W* | R+W | R+W | R+W | R+W‡ |
| findings.md | W | R | — | R | R+W | R |
| findings/* | W | R | — | R+W† | R+W | R |
| findings/hygiene-iter-N[-passM].md | — | — | — | R+W | — | R |
| progress.md | — | W | R+W | R+W | W | R |
| verification.md | — | W | — | W | R | R |
| changelog.md | — | W* | W (append) | R | R | R |
| checkpoints/* | — | — | W | R | R | — |
| summary.md | — | — | — | — | — | W |
| plans/FINDINGS.md | R(600) | R? | — | — | — | W(merge+compress) |
| plans/DECISIONS.md | R(600) | R(600) | — | — | — | W(merge+compress) |
| plans/LESSONS.md | R | R | — | — | R | W(rewrite≤200) |
| plans/LESSONS-archive.md | — | — | — | — | — | W (overflow archive) |
| plans/SYSTEM.md | R | R | — | — | R | W(rewrite≤300) |
| plans/INDEX.md | R? | — | — | — | — | W(append via bootstrap) |
| plans/ANCHORS.md | — | — | — | — | — | W(append) |
| lessons_snapshot.md | — | — | — | — | — | W(auto via bootstrap) |

`R?` = read on demand only, not as part of the eager cross-plan read set. See EXPLORE rules below for the triggers that warrant an INDEX.md read. `plans/FINDINGS.md` at PLAN is `R?` because the plan-writer reads per-plan `findings/*` files (already in PLAN dispatch), not the cross-plan consolidated `plans/FINDINGS.md`, unless explicitly needed for cross-plan context.

`*` Intra-plan compression runs at PLAN gate-in (decisions.md >300 lines, changelog.md >200 lines). The two files compress differently, and the difference matters when you later read them as evidence:
- `decisions.md` is **bounded**: a `<!-- COMPRESSED-SUMMARY -->` block is inserted above the entries and nothing else is written. Every `## D-NNN` entry survives verbatim.
- `changelog.md` is **lossy**: a run of 5 or more low-decision-impact lines is DELETED and replaced by one `- (compressed: N low-decision-impact edits, ...)` line. So a compressed changelog is not a complete per-edit ledger — anything that reads it as one (PIVOT keep-vs-revert, the reviewer's REFLECT scan) must treat an elision line as unexpanded evidence and fall back to git history.

`†` At REFLECT two files under `findings/` are written: the Reviewer's own `findings/review-iter-N[-passM].md`, and the BoyScout's `findings/hygiene-iter-N[-passM].md` when the hygiene sweep runs. The explorer topic files stay read-only. The Ownership table below carries a matching row for each of the two.

`‡` `decisions.md` is append-only and past entries are never edited. **The one authorized exception**: at CLOSE, the Archivist may back-fill a past entry's `**Anchor-Refs**:` line (Step 1 remediation) — that field, that agent, that phase, and nothing else. (`agents/ip-archivist.md` Step 1 is where the Archivist performs it.) No new entries are authored at CLOSE.

See `references/file-formats.md` § Intra-plan compression.

## Consolidated File Management

`plans/FINDINGS.md` and `plans/DECISIONS.md` grow across plans. Two mechanisms prevent context window bloat:

**Sliding window**: on each close, bootstrap keeps the **25 most recent** plan sections. A section past the window is dropped **only when its per-plan directory still exists** on disk (`trimConsolidatedWindow` in `scripts/bootstrap.mjs` tests `existsSync` per section) — that directory is then the second copy, so dropping loses nothing. A section whose directory is gone is the **last copy** of that plan's findings/decisions and is RETAINED past the window, with a `RETAINED: N section(s)…` line printed by `close`. Plan directories are ephemeral and the `plans/` glob is gitignored, so retention is normal, not exceptional: the window bounds how many *live* plans are carried, not the file's size. Use `plans/INDEX.md` to locate trimmed plans by topic, and the compression protocol below once a file passes 500 lines.

**Read limit**: Always read consolidated files with `limit: 600`. The compressed summary + most recent plan sections fit within this.

**Compression** (rarely needed — sliding window keeps files bounded):
**Threshold**: >500 lines → compressed summary needed. Bootstrap prints `ACTION NEEDED` after merge.

**Compression protocol** (during CLOSE, after merge):
1. Check line count. If ≤500 → no action needed.
2. If >500 and NO `<!-- COMPRESSED-SUMMARY -->` marker exists → create new summary.
3. If >500 and marker already exists → REPLACE content between markers. Never summarize the old summary — read only the raw plan sections below the markers to write the new summary.

**Format** — insert between H1 header and first `## <plan-id>` section:
```markdown
<!-- COMPRESSED-SUMMARY -->
## Summary (compressed)
*Auto-compressed from N lines. Read full content below line 600 if needed.*

### Key Findings
- (≤50 lines of consolidated findings across all plans)

### Key Decisions
- (≤50 lines of consolidated decisions across all plans)
<!-- /COMPRESSED-SUMMARY -->
```

**Rules**:
- Max 100 lines between markers (total, including section headers).
- Focus on: outcomes, active constraints, things NOT to do (failed approaches), anchored decisions.
- Drop: iteration details, timestamps, verbose reasoning — those survive in full content below.
- **Failsafe**: when writing the summary, SKIP everything between `<!-- COMPRESSED-SUMMARY -->` and `<!-- /COMPRESSED-SUMMARY -->` markers. Only summarize the actual plan sections (`## <plan-id>`). This prevents summaries of summaries.

**Intra-plan compression** (v2.18.0+): per-plan `{plan-dir}/decisions.md` and `{plan-dir}/changelog.md` have their own compression triggered at PLAN gate-in (different thresholds, different shapes). See `references/file-formats.md` § Intra-plan compression (under each file's section).

## Lessons Learned (`plans/LESSONS.md`)

Institutional memory across plans. Unlike FINDINGS.md / DECISIONS.md (append+merge), LESSONS.md is **rewritten** every CLOSE; cap in Lifecycle Matrix.

- **Read**: EXPLORE start, before PLAN, before PIVOT.
- **Update** (CLOSE, before `bootstrap.mjs close`): read current, integrate significant lessons, rewrite. Each lesson carries an inline `[I:N]` importance tag (1-5; untagged = implicit `[I:3]`). If update would exceed cap → consolidate aggressively (merge related, tighten) and trim by **importance then recency**: drop lowest-`[I:N]` entries first, oldest first within a tier, never dropping an `[I:5]`.
- **Rewrite, don't append.** No "added on date X" markers.
- **Keep**: recurring patterns, failed approaches + why, successful strategies, codebase gotchas, surprising constraints.
- **Drop**: one-off findings (→ FINDINGS.md), decision reasoning (→ DECISIONS.md), plan-specific detail.
- Created automatically by bootstrap on first `new`.

## Per-State Rules

> The operative rules for each state are emitted on demand by the router `scripts/emit-state.mjs`, not inlined here. On **entering** a state, run `node <skill-path>/scripts/emit-state.mjs --state <state>` and follow its stdout as the authoritative per-state rules. Full module text lives in `scripts/modules/state-<state>.md`. (This keeps SKILL.md's resident context to the spine; per-state detail is pulled only for the active state. CLOSE has no module — it lives in the State Machine / Transitions table and the ip-archivist.)

### EXPLORE
Gather context: research (code, grep, glob, subagents; web via WebFetch/WebSearch when local search is insufficient), flush findings to `findings.md` + `findings/` every 2 reads, classify constraints (hard/soft/ghost), self-assess Exploration Confidence, and reach ≥3 indexed findings covering scope/files/patterns before PLAN.
→ Operative rules: `node <skill-path>/scripts/emit-state.mjs --state explore` (module: `scripts/modules/state-explore.md`).

### PLAN
Design the approach: pass the gate check + compression gate, write Problem Statement first, then `plan.md` with all 11 validator-required sections (Steps, verification strategy, assumptions, failure modes, pre-mortem), log `decisions.md` as "X at the cost of Y", seed `verification.md`/`state.md`/`progress.md`, then emit PC-PLAN and wait for explicit user approval.
→ Operative rules: `node <skill-path>/scripts/emit-state.mjs --state plan` (module: `scripts/modules/state-plan.md`).

### EXECUTE
Implement one step at a time: run the Pre-Step Checklist, create the iteration-1 nuclear checkpoint, checkpoint before risky changes, commit each successful step, append the per-edit changelog line, run the 4-item Post-Step Gate, and on breakage follow the Autonomy Leash (revert-first, 2 attempts max).
→ Operative rules: `node <skill-path>/scripts/emit-state.mjs --state execute` (module: `scripts/modules/state-execute.md`).

### REFLECT
Run the 3-phase gate: Gate-In (7 mandatory reads), Evaluate (cross-validate, diff review, run verification + regression + scope-drift + simplification checks + `validate-plan.mjs`), then Gate-Out (write `verification.md`/`decisions.md`/`progress.md`/`state.md`), and present the 5-item PC-REFLECT contract before routing to CLOSE / PIVOT / EXPLORE / EXECUTE. Once the work looks close to done, the read-only hygiene sweep (ip-boyscout) runs, and on software-engineering plans it also reviews the plan's whole diff for duplication and unneeded code, as described in `references/complexity-control.md` § Consolidation Pass (REFLECT); the review only reports, and any fix goes through EXECUTE as a completion-fix step.
→ Operative rules: `node <skill-path>/scripts/emit-state.mjs --state reflect` (module: `scripts/modules/state-reflect.md`).

### PIVOT
Re-route after failure: read `decisions.md`/`findings.md`/`changelog.md`/`plans/LESSONS.md` + `checkpoints/*`, decide keep-vs-revert, run the ghost-constraint scan, correct stale findings, log the pivot + Complexity Assessment in `decisions.md`, update `state.md`/`progress.md`, then present PC-PIVOT options and get approval before returning to PLAN.
→ Operative rules: `node <skill-path>/scripts/emit-state.mjs --state pivot` (module: `scripts/modules/state-pivot.md`).

## Complexity Control (CRITICAL)

Default response to failure = simplify, not add. See `references/complexity-control.md`.

These guards operationalize three principles already wired into the protocol — name them when applying: **KISS** (Simplification Checks #3 essential/accidental + #4 junior-dev test, `references/complexity-control.md`), **YAGNI** (Complexity Budget + earned-abstraction rule + question 1 of the five asked before writing new code, `references/complexity-control.md` § Before Writing New Code), **DRY** (questions 2 to 5 of that section — EXECUTE Pre-Step Checklist + `references/code-hygiene.md` § Interface Contracts for Shared Assets). At REFLECT the same principles are applied to the plan's whole diff by `references/complexity-control.md` § Consolidation Pass (REFLECT).

**Revert-First** — when something breaks: (1) STOP (2) revert? (3) delete? (4) one-liner? (5) none → REFLECT.
**10-Line Rule** — fix needs >10 new lines → it's not a fix → REFLECT.
**3-Strike Rule** — same area breaks 3× → PIVOT with fundamentally different approach. Revert to checkpoint covering the struck area. *(Advisory-only — no script counts strikes; same-iteration completion-fix/leash-override retries can blur the "across iterations" scoping — see `references/complexity-control.md` § 3-Strike Rule.)*
**Complexity Budget** — tracked in plan.md: files added 0/3, abstractions 0/2, lines net negative or neutral target.
**Forbidden**: wrapper cascades, config toggles, copy-paste, exception swallowing, type escapes, adapters, "temporary" workarounds.
**Nuclear Option** — iteration 5 + bloat >2× scope → recommend full revert to `cp-000` (or later checkpoint if user agrees). Otherwise proceed with caution. See `references/complexity-control.md`.

## Autonomy Leash (CRITICAL)

When a step fails during EXECUTE:
1. **2 fix attempts max** — each must follow Revert-First + 10-Line Rule.
   - **The unit**: a fix attempt is one try at repairing the failed step, counted in `state.md` no matter who performs it. The step's original failure is not an attempt. Two is the total for the step, not a per-spawn allowance: with agents installed the executor makes at most ONE fix try before reporting back, so the two attempts are the two executor spawns the orchestrator records and the gate counts. Running single-threaded, you make the same two tries and record each one yourself.
2. Both fail → **STOP COMPLETELY.** No 3rd fix. No silent alternative. No skipping ahead.
3. Revert uncommitted changes to last clean commit. Codebase must be known-good before presenting.
4. Present: what step should do, what happened, 2 attempts, root cause guess, available checkpoints for rollback.
5. Transition → REFLECT. Log leash hit in `state.md`. Wait for user.

Attempt counter in `state.md`. Resets on: user direction | new step | PIVOT. **Reset mechanically** — run `bootstrap.mjs reset-attempts` (clears the `## Fix Attempts` section to placeholder) rather than hand-editing state.md; a stale counter carried across a PIVOT or new step otherwise HARD-blocks the pre-step gate on the next step (`GATE:FAIL [leash-cap]`).
**Known reset gap**: the mechanical `reset-attempts` fires at three orchestrator sites — EXECUTE success, PIVOT dispatch, and REFLECT→EXECUTE re-entry. The path REFLECT→EXPLORE→PLAN→EXECUTE that starts a NEW iteration (no PIVOT, no completion-fix) passes through none of them, so a stale counter from a prior iteration's failed step can trip the leash-cap gate on the new iteration's first step. This is an accepted gap — clear it by running `bootstrap.mjs reset-attempts` when you start a new iteration after a leash hit.
**No exceptions.** Unguided fix chains derail projects.

**Disclosed exception — the leash-override "continue"**: the 2-attempt cap has exactly
one sanctioned exception, and it requires the user's explicit approval every time. After
a leash hit, PC-EXECUTE-LEASH item 5 asks the user to choose continue / pivot / rollback;
a user-approved **continue** routes REFLECT → EXECUTE for a fresh attempt window on the
same step (`agents/ip-orchestrator.md` § REFLECT State, dispatch step 6), and
`bootstrap.mjs reset-attempts` clears the counter before re-entry so the new window is
not itself pre-tripped. This is not a silent 3rd autonomous fix — "No exceptions" above
governs *unapproved* continuation; a user-gated continue is the protocol's one designed
escape hatch, not a violation of it.

**Pre-step gate** (v2.18.0+): `node <skill-path>/scripts/validate-plan.mjs --pre-step` runs before each attempt to start an EXECUTE step — in the orchestrator before each ip-executor spawn, and, when no agent definitions are installed, in the single thread itself. Both paths get the imperative from the same place, `scripts/modules/state-execute.md` (what `emit-state --state execute` emits). Exit code 2 emits one of five `GATE:FAIL` slugs — `[no-plan]`, `[wrong-state]`, `[leash-cap]`, `[iteration-cap]`, `[round-cap]` (18 EXECUTE to REFLECT rounds, handled like the iteration cap). The leash slug mechanically halts EXECUTE when 2 fix attempts are recorded — converting the leash from advisory to enforced. See `agents/ip-orchestrator.md` EXECUTE dispatch for the integration point and the full slug→action mapping.

**Enforcement tiers** — the leash is enforced at two different points, with *intentionally* different thresholds. Do not "align" them:
- **Real-time gate** (`--pre-step`, exit 2): HARD-blocks the **3rd** spawn — fires at `attempts >= 2`. This is the actual cap (2 attempts per step).
- **Retrospective audit** (full `validate-plan.mjs`, `[leash]`): runs over a finished/in-progress plan where **2 recorded attempts is legal** (a step is *allowed* 2). So it WARNs at **3** (a 3rd attempt slipped past the gate) and ERRORs at **4+** (the gate was bypassed). ERRORing at 2 would false-positive on every plan that correctly used both attempts then pivoted.

## Code Hygiene (CRITICAL)

Failed code must not survive. Track changes in **change manifest** in `state.md`.
Failed step → revert all uncommitted. PIVOT → explicitly decide keep vs revert.
Codebase must be known-good before any PLAN. See `references/code-hygiene.md`.

## Decision Anchoring (CRITICAL)

Code from failed iterations carries invisible context. Anchor `# DECISION <plan-id>/D-NNN`
at point of impact — state what NOT to do and why. Audit at CLOSE.
See `references/decision-anchoring.md`.

## Register Discipline (CRITICAL)

Plans are re-read every run, so their register conditions the next run's register — a
positive-feedback loop that, left undamped, accretes jargon until plans stop being legible to
a human (or a fresh model). The counter-force is a setpoint, not a jargon ban: coined terms
are earned, not free.

- **Define on first use.** A coined term, `[bracket-slug]`, id or code (a decision, step or
  checkpoint number, a label for a criterion or finding, a verdict word) must be defined in
  plain words where it first appears in a plan or in a message to the user (or point to where
  it is defined). An undefined coinage is a defect, not shorthand. For messages, see
  `references/file-formats.md` § Codes in Messages to the User.
- **Plainest exact word wins.** Prefer the plainest wording that stays precise. Jargon earns
  its place only by naming a real mechanism more exactly than plain words can — density for
  its own sake is accidental complexity (KISS).
- **Ratchet down, never up.** The register-carrying docs (CLAUDE.md, SKILL.md, agents,
  references) are gated by `node <skill-path>/scripts/check-register.mjs`: it measures jargon
  density against a committed per-file ceiling in `register-baseline.json` and fails a build
  whose density RISES past the ceiling. Density may fall or hold freely; raising a ceiling is
  a deliberate, review-visible edit — the same discipline as bumping `TEST_COUNT`.
- **Normalize at CLOSE.** ip-archivist rewrites `plans/LESSONS.md` / `plans/SYSTEM.md` toward
  plainness at CLOSE (define terms, drop dead jargon) so institutional memory does not carry
  the register forward uncorrected.

## Iteration Limits

`iter` counter: increments on PLAN → EXECUTE. `iter=0` = EXPLORE-only (pre-plan).
- `iter = 5`: mandatory decomposition analysis in `decisions.md` (2-3 independent sub-goals + deps). See `references/planning-rigor.md`.
- `iter ≥ 6`: hard STOP. Present decomposition to user. Break into smaller tasks.
- **What counts**: the enforced iteration is the larger of the declared `## Iteration:` and the PLAN → EXECUTE arrivals in `state.md`'s Transition History, so only re-plans (including after PIVOT) raise it. Completion-fix round trips (REFLECT → EXECUTE) do not.
- **Round cap**: a separate hard stop, the round cap, fires at 18 `EXECUTE → REFLECT` arrivals (6 iterations of 3 rounds). It keeps a loop that never re-plans from running forever. Hygiene remediation and completion-fix rounds draw on the same 18; a warning appears from round 15.
- **Exit when a stop fires** (iteration cap or round cap): there is no override past the cap, and `--pre-step` fails again on every call. Present the decomposition to the user and offer a partial CLOSE: finish the CLOSE steps, run `bootstrap.mjs close`, mark `summary.md` as partial and list the unfinished steps, then run `bootstrap.mjs new` for each sub-goal. A leash hit is not such a cap: the user may choose continue, pivot or rollback, and `bootstrap.mjs reset-attempts` clears the counter before EXECUTE resumes (see Autonomy Leash above).

## Recovery from Context Loss

0. If `plans/.current_plan` is missing or corrupted: run `bootstrap.mjs list` to find plan directories — but BEFORE recreating the pointer, check the newest directory for close evidence (state.md `Current State: CLOSE` and/or `lessons_snapshot.md` present): if found, that plan closed legitimately — item 13 governs (only the squash step can be left; do not resurrect the pointer). Otherwise recreate it: `echo "plan-YYYY-MM-DDTHHMMSS-XXXXXXXX" > plans/.current_plan` (substitute the actual directory name — a legacy `plan_YYYY-MM-DD_XXXXXXXX` name is equally valid here).
1. `plans/.current_plan` → plan dir name
2. `state.md` → where you are
3. `plan.md` → current plan
4. `decisions.md` → what was tried / failed
5. `progress.md` → done vs remaining
6. `findings.md` + `findings/*` → discovered context
7. `checkpoints/*` → available rollback points and their git hashes
8. `plans/FINDINGS.md` + `plans/DECISIONS.md` → cross-plan context from previous plans
9. `plans/LESSONS.md` → institutional memory (read before planning)
10. `plans/SYSTEM.md` → system atlas / structural prior (read before PLAN or EXPLORE)
11. `plans/INDEX.md` → grep by topic keyword (each row is one line; do not read the whole file) — topic-to-directory mapping (find old findings by topic when sliding window has trimmed them)
12. Resume from current state. Never start over. When resuming mid-EXECUTE (state.md names a current step), first derive the step's plan-qualified commit tag (Git Integration below: drop the plan-dir name's `THHMMSS` segment) and check `git log --oneline --fixed-strings --grep="plan-YYYY-MM-DD-HASH/iter-N/step-M]"` — keep the closing `]`; a bare `iter-N/step-M` grep false-positives against other plans' commits and `step-1`/`step-10` substrings. If a commit already exists, the step completed before the interruption — run the Post-Step Gate for it instead of re-executing the step. If NO matching commit exists, check `git status --porcelain` before re-executing — a dirty tree means the executor died mid-step: revert uncommitted changes to the last clean commit first. Also cross-check `changelog.md`'s trailing lines against `git log` — a changelog line whose commit field names no existing commit (or says `uncommitted`) is limbo from the interrupted step; note it in `decisions.md` before re-executing.
13. Resuming at/near CLOSE: check `plans/.current_plan`. Pointer GONE = close completed; only the squash step can be left. Below, "the CLOSE squash step" is `agents/ip-orchestrator.md` CLOSE State step 7, or in single-thread mode the CLOSE bullet under Git Integration below; its `plans/ANCHORS.md` check is the part of step 7 named so, or that bullet's Check line. In the closed plan's `state.md` Transition History, find the last `- SQUASH CONSENT (<time>): ...` line and look at the lines after it. Three kinds of squash line can follow it: the `- SQUASH (<time>): ...` line that `squash-plan.mjs` writes when it squashes; the `- SQUASH RESULT (<time>): ...` line that the script writes for every outcome but a dry run once it has found the plan folder, and that the CLOSE squash step adds only when the script wrote none; and the `- SQUASH CHECK (<time>): ...` line this item writes. Then do only the first of these that fits:
    - The consent line ends in `no`, or there is no consent line: no squash runs. Make only the `plans/ANCHORS.md` check of the CLOSE squash step; it tells the user what, if anything, to commit by hand or restore.
    - It ends in `yes` and neither a `- SQUASH (` line nor a `- SQUASH RESULT (` line follows it, or the only squash line after it is a `- SQUASH RESULT (` line for a usage error, a refusal about the plan id or a missing `plans/` folder (a wrong command, stopped before git was read): the squash never ran. Run the CLOSE squash step once: the squash, its result line, its relay, then the `plans/ANCHORS.md` check. After such a wrong command, this run is the one corrected run, and no other run follows it.
    - It ends in `yes` and a `- SQUASH (` line, or a `- SQUASH RESULT (` line whose result starts with `SQUASH:OK`, follows it: the squash ran, and the session may have stopped before the user saw the result or a repair it asked for. Never squash again. If a `- SQUASH CHECK (` line already follows the consent line, an earlier session made the check below: do nothing more. Otherwise check the branch first: the recorded `SQUASH:OK` result names the branch the squash ran on, as the one word after ` on ` (up to the next space; `(+ plans/ANCHORS.md)` may follow it). If `git branch --show-current` prints another name or nothing, or no recorded line names a branch, say the check could not be made from this branch, and run nothing more. On the branch the squash ran on, run `node <skill-path>/scripts/squash-plan.mjs --plan <plan-id> --with-anchors --dry-run` once; it changes nothing, and on a squashed plan it reports what is still pending. Relay its line as the CLOSE squash step relays the same line. `SQUASH:NOOP` means nothing is left. A line that names a `git restore` command: pass that command on as printed and never tell the user to commit the file by hand (`--staged` alone means only the staged copy of `plans/ANCHORS.md` is old; with `--worktree` the file was deleted, and the command brings back the committed copy). A line about an unresolved conflict: pass it on as printed, and never tell the user to commit the file as it is. `SQUASH:DRY-RUN` means the squash was undone after it ran: say so and leave it. Then run the `plans/ANCHORS.md` check of the CLOSE squash step under the same rule. Either way, end by adding one line at the end of the Transition History, `- SQUASH CHECK (<time>): <first line of the dry run>` or `- SQUASH CHECK (<time>): not made from this branch`, with no arrow, so no later session repeats the check.
    - It ends in `yes` and only `- SQUASH RESULT (` lines follow it, none starting with `SQUASH:OK`: the squash was refused, found nothing to do, or failed, and that outcome is recorded. Never run it again on your own, with or without other flags. Relay the last recorded line as the CLOSE squash step relays it, including what that step says to do after a refusal that asks the user to fix `plans/ANCHORS.md` first, then run the `plans/ANCHORS.md` check of the CLOSE squash step, which never asks for a commit of a deleted file or of one with an unresolved conflict.

    Pointer PRESENT with CLOSE-shaped artifacts (summary.md exists, LESSONS.md/SYSTEM.md freshly rewritten) = the archivist was interrupted — apply `agents/ip-orchestrator.md` CLOSE State step 3 (re-run archivist Steps 1-5 only as needed — they are batch-safe, see ip-archivist Rules; the Step-4/5 post-rewrite validator gates always re-run, even over rewrites the interrupted run already completed — then run `bootstrap.mjs close` once), then continue with CLOSE State steps 4 to 7, so an agreed squash still runs after the close. In single-thread mode, finish the CLOSE work yourself, run `bootstrap.mjs close` once, then follow the CLOSE bullet under Git Integration. Note the lag: state.md's CLOSE transition is written INSIDE `bootstrap.mjs close` (archivist Step 6), so a kill during Steps 1-5 leaves state.md at the pre-CLOSE state while the artifacts already look CLOSE-shaped; `bootstrap.mjs resume`/`status` flag the inverse signature (state.md=CLOSE, pointer present) with an explicit `INCOMPLETE CLOSE` line.

## Git Integration

- EXPLORE/PLAN/REFLECT/PIVOT: no commits.
- EXECUTE: commit per successful step `[plan-YYYY-MM-DD-HASH/iter-N/step-M] desc`. Failed step → revert uncommitted.
  - **Deriving the tag id**: take the plan-dir name and **drop the `THHMMSS` segment**. `plan-2026-07-14T051317-317362c4` → `[plan-2026-07-14-317362c4/iter-3/step-2] desc`. A **legacy** plan dir (`plan_YYYY-MM-DD_XXXXXXXX`, still executing under this protocol) derives identically, normalizing the `_` separators to `-`: `plan_2026-07-14_79ee0f59` → `[plan-2026-07-14-79ee0f59/iter-3/step-2] desc`.
  - **The changelog `step` field carries no plan-id prefix** — it always names a numbered step, `iter-N/step-M`, or `iter-N/step-M.K` when a completion fix repairs step M. Do not "fix" the apparent inconsistency with the commit tag by prefixing it. That field is sourced from `state.md`. Commit subjects are read only to find a plan's commits, never to fill this field. Prefixing it would drag in `schema.mjs` / `STEP_RE` and the compression `from`/`to` range bounds for zero benefit.
- PIVOT: keep successful commits if valid under new plan, or `git checkout <checkpoint-commit> -- .` to revert. No partial state. Log choice in `decisions.md`.
- CLOSE: finalizes on disk — writes `summary.md`, audits DECISION anchors, rewrites `plans/LESSONS.md` + `plans/SYSTEM.md`, merges the consolidated cross-plan files, then runs `bootstrap.mjs close`. **No git commit or tag is made at CLOSE unless the user opts into the squash.** The squash rules below bind whoever runs the protocol: the orchestrator, whose CLOSE State step 7 adds detail, or you in single-thread mode, where these lines are the whole rule.
  - **Ask.** Whenever the REFLECT gate offers CLOSE, or the user picks it there, ask whether to squash the plan's commits into one. The default is no: anything but an explicit yes is a no. A yes counts only when it plainly answers the squash question, such as `squash: yes` or a choice in a question about the squash alone; a bare yes to a prompt that asked both questions is a yes to CLOSE only, so ask the squash question again on its own, or record no. Say what a yes costs: per-step history and bisect leave the branch, step hashes cited elsewhere stop resolving on a remote, and no commit hook runs on the new commit. The moment the user picks CLOSE, before CLOSE starts, write the answer on its own arrow-free line at the end of `state.md`'s Transition History, `- SQUASH CONSENT (<time>): yes` or `no`; the last such line counts. After a yes, do not tell the user to commit `plans/ANCHORS.md`, or anything else, before the squash has run: a commit on top of the plan's commits makes the squash refuse.
  - **Run.** Only after an explicit yes, and only after `bootstrap.mjs close` has run, run `node <skill-path>/scripts/squash-plan.mjs --plan <plan-id> --with-anchors` once, from the project root. That replaces the plan's step commits at the tip of the current branch with one commit on the same tree, puts the `plans/ANCHORS.md` append into that commit, and keeps the old commits at `refs/plans/<plan-id>`. It refuses, changing nothing in git, if another branch, a tag or a remote-tracking ref (a remote's branch as git last fetched it) already holds any of those commits; a push that left no remote-tracking ref, such as a push to a URL, is not seen.
  - **Record.** The script itself adds `- SQUASH RESULT (<time>): <its first output line>` at the end of the Transition History, for every outcome but a dry run, once it has found the plan folder. If no such line follows the last consent line when it returns, add that one line yourself before relaying anything, with `exit 1: <first error line>` as the result when it printed no `SQUASH:` line, and no arrow.
  - **Relay.** Pass on what it printed, as printed: the result line, the undo lines, and any command a note or a refusal reason ends with. Never offer another command in its place.
  - **No re-run.** A refusal or an error is reported and left there: never run the squash again, with or without other flags; never force it; never delete `refs/plans/<plan-id>` to get past it. There are two exceptions. A usage error, a refusal about the plan id or a missing `plans/` folder comes from a wrong command or folder and stops before git is read: correct it and run once more, only once; that run's result line must follow the line just recorded. After a refusal whose reason asks the user to fix `plans/ANCHORS.md` first (resolve a conflict, or run a `git restore` for a deleted file or an old staged copy), give the user the exact squash command to run themselves once it is fixed; run it once more yourself only if the user, after the fix, explicitly asks you to, and before that run write a new `- SQUASH CONSENT (<time>): yes` line for their request.
  - **Check.** After the squash, or after close when there is no squash, `git status --porcelain --untracked-files=all -- plans/ANCHORS.md .gitignore` lists what the user still commits by hand, except `plans/ANCHORS.md` in four cases; take the first that fits. When it has an unresolved merge conflict (a `U` in either of the first two columns, or `AA` or `DD`), the user resolves the conflict in the file and marks it resolved with `git add plans/ANCHORS.md`; never tell them to commit it as it is, which would record its conflict markers. When it shows as deleted (a `D` in either of the first two columns) and the file is missing from disk, it needs a restore, run from the project root: if `git cat-file -e HEAD:./plans/ANCHORS.md` succeeds, HEAD has the file, and the fix is `git restore --staged --worktree -- plans/ANCHORS.md`, never a commit; if it fails (an `AD` entry: added to the index, never committed, then removed from disk), the staged copy is the only one, so the fix is `git restore --worktree -- plans/ANCHORS.md`, which brings it back, then a hand commit, and never `--staged --worktree`, which would drop it. When a note or a refusal reason that was just relayed (not an `undo:` line) names a `git restore --staged -- ...` command, that command is the fix, not a commit. When `git ls-files plans/ANCHORS.md` prints it and `git diff --quiet HEAD -- plans/ANCHORS.md` exits 0, git sees no difference between its working copy and HEAD's, and the entry comes only from line endings, file times (for example under `core.autocrlf`) or an old staged copy, so there is nothing to commit, even if a refusal reason, such as one an earlier run recorded, named a `git commit` for it; `git add plans/ANCHORS.md` clears the entry. If neither `git ls-files plans/ANCHORS.md` nor the status lists `plans/ANCHORS.md` itself, `git check-ignore -v plans/ANCHORS.md` prints the file holding the matching rule (its path counted from the top of the git work tree), the line number and the rule. No output, or a rule that starts with `!`, means the file is not ignored but is neither on disk nor in the index: say so. A rule in the project's own `.gitignore` means that file lacks the `!plans/ANCHORS.md` line: the user adds it after the `plans/*` line, then commits both files. A rule in any other file (a global excludes file, `.git/info/exclude`, or another `.gitignore`): tell the user which file and rule it is, so they change that rule, since a `!plans/ANCHORS.md` line in the project's `.gitignore` cannot undo a rule that ignores the whole `plans/` folder.
  - **Order.** Always: close, then the squash, then any tag or push. Without a squash, nothing commits `plans/ANCHORS.md` for the user: after close, make the Check alone.

## User Interaction

Sub-agents are invisible to the user — only the orchestrator's chat text reaches them. Every state transition that requires user input MUST be preceded by the corresponding **Presentation Contract** in the same assistant turn. Canonical definitions: `references/file-formats.md` "Presentation Contracts" section. The orchestrator inlines each contract's required content list at the point of dispatch in `agents/ip-orchestrator.md`.

| State | Contract | Behavior |
|-------|----------|----------|
| EXPLORE | **PC-EXPLORE** (Findings Digest) | Ask focused questions, one at a time. At handoff, emit findings index + key constraints (HARD/SOFT/GHOST) verbatim, plus exploration confidence and a synthesis paragraph. |
| PLAN | **PC-PLAN** (Plan Presentation) | Goal verbatim + 2-4 sentence summary + **every** step verbatim + the `plan.md` path for the rest (assumptions, failure modes, success criteria, verification strategy, pre-mortem, complexity budget). Never truncate the Steps. Wait for approval. Re-present same contract if modified. |
| EXECUTE | **PC-EXECUTE-STEP** (Per-Step Status) / **PC-EXECUTE-LEASH** (Leash Failure) | After each successful step: 5 fields (step + files + commit + surprises + next-preview). On leash hit: 5 fields (step intent + 2 attempts + root-cause guess + checkpoint registry + prompt). |
| REFLECT | **PC-REFLECT** (Phase-3 Gate-Out 5-Item Block) | Exactly 5 items: completed / remaining / verification table verbatim / issues + reviewer concerns / recommendation + prompt. **Ask** user: close, pivot, explore, or execute. Never auto-close. |
| PIVOT | **PC-PIVOT** (Pivot Options) | Pivot reason + checkpoint registry (verbatim) + ghost constraints + 1-3 candidate directions ("X at the cost of Y") + explicit prompt for direction and keep-vs-revert. |

## Sub-Agent Architecture

The iterative planner supports **optional** specialized sub-agents that parallelize work within each state. If sub-agent definitions (`agents/ip-*.md`) are installed, the orchestrator dispatches them. If not, the monolithic skill works as before — sub-agents are an optimization layer, not a requirement.

**Key constraint**: Sub-agents cannot spawn other sub-agents. The orchestrator (or main agent) is the sole coordinator.

### Sub-Agent Non-Response

A sub-agent can terminate WITHOUT reporting — killed by the user, harness interruption, or API failure. This is distinct from reported FAILURE (leash, revert-first, 3-strike all assume a report came back). Detection is artifact-based: the expected artifact or return value is absent, or present but partial. Never re-run a whole state from zero on a non-response — check the evidence first, then apply the per-state partial-state rule:

- **EXPLORE**: expected `findings/{topic-slug}.md` missing or empty → re-spawn that topic once (orchestrator dispatch step 5; delete an empty stale copy first).
- **PLAN**: `plan.md` truncated or sections missing → orchestrator section-verify catches it (dispatch step 3); re-spawn naming the defective sections.
- **EXECUTE**: killed executor → Recovery step 12 (commit-tag grep, then dirty-tree check, then changelog-tail cross-check).
- **REFLECT**: partial `verification.md` (fewer Criteria rows than plan.md's Success Criteria) or a review file missing its `## Verdict` line → treat as interrupted evidence and re-spawn (for a reviewer, per the `-passM` naming rule; a re-spawned verifier just returns results — verification.md has no passM scheme) (REFLECT Gate-In). A `findings/hygiene-iter-N[-passM].md` that is missing, or that is present without its `## Verdict` line, is interrupted evidence in the same way: re-spawn the BoyScout under the `-passM` naming rule, and do not read the file's existence as proof the sweep finished.
- **CLOSE**: archivist interrupted → Recovery item 13 (pointer check; archivist Steps 1-5 batch-safe, Step 6 exactly once).

### Agent Definitions

| Agent | File | Role | Tools | Model |
|-------|------|------|-------|-------|
| Orchestrator | `agents/ip-orchestrator.md` | State machine owner, coordinator | Agent, Read, Write, Edit, Bash, Grep, Glob | inherit |
| Explorer | `agents/ip-explorer.md` | Codebase-first research, with web fallback | Read, Write, Grep, Glob, Bash, WebFetch, WebSearch | sonnet |
| Plan-Writer | `agents/ip-plan-writer.md` | Generates plan.md + verification.md | Read, Write, Edit, Grep, Glob | opus |
| Executor | `agents/ip-executor.md` | Implements one plan step | Read, Edit, Write, Bash, Grep, Glob | inherit |
| Verifier | `agents/ip-verifier.md` | Runs verification checks | Read, Bash, Grep, Glob | sonnet |
| Reviewer | `agents/ip-reviewer.md` | Adversarial review (iteration ≥ 2 by default; earlier by orchestrator choice, e.g. an iteration-1 attack-before-release pass) | Read, Write, Grep, Glob, Bash | opus |
| BoyScout | `agents/ip-boyscout.md` | Read-only hygiene sweep (REFLECT) | Read, Write, Bash, Grep, Glob | sonnet |
| Archivist | `agents/ip-archivist.md` | CLOSE housekeeping | Read, Write, Edit, Grep, Glob, Bash | sonnet |

**Known gap — unscoped Bash on read-only agents.** Explorer, Verifier, Reviewer, and
BoyScout are documented as read-only / never-mutate (their own Rules sections say so;
all four also carry `disallowedTools: Edit, Agent`, and Verifier has no
`Write` tool at all), but none of the four has any *mechanical* restriction on what its
full, unscoped `Bash` grant may invoke — the read-only property is prose-enforced only
for the Bash surface. This is the same parenthetical-scoping mechanism
`agents/ip-orchestrator.md`'s own YAML frontmatter demonstrates for `Agent(...)`;
whether Claude Code's subagent frontmatter supports the equivalent syntax for `Bash`
was not confirmed as of this note, so no scoped-Bash syntax has been risked on these
four production agent files. Disclosed, not fixed.

### File Ownership Model

Each file has a clear owner. Only the owner writes. Others read. Co-ownership (multiple writers) is permitted where the writes are disjoint in scope and never concurrent — the orchestrator sequences the writers, and each co-owner's scope is named in the table below. In most co-owned files the orchestrator is the *non-authoring* co-writer: its writes are confined to Post-Step Gate cursor/ledger updates, and the named content owner does all authoring. `decisions.md` inverts this — the Orchestrator and Plan-writer author the entries, while the Executor writes into entries it did not author (back-filling `**Anchor-Refs**:`, recording DRY exceptions) inside its own step's commit rather than at a Post-Step Gate.

| File | Owner (Writes) | Readers |
|------|----------------|---------|
| `state.md` | Orchestrator | All agents |
| `plan.md` | Plan-writer (full rewrite) + Orchestrator (Post-Step Gate: step checkbox, marker, complexity budget) | Orchestrator, Executor, Verifier, Reviewer |
| `decisions.md` | Orchestrator + Plan-writer (author entries) + Executor (back-fills `Anchor-Refs` on anchored entries, records DRY exceptions) + Archivist (CLOSE-time Anchor-Refs backfill remediation, ip-archivist.md Step 1) | All agents |
| `findings.md` (index) | Orchestrator | Plan-writer, Reviewer |
| `findings/{topic}.md` | Explorer (one per file; orchestrator may delete an empty stale copy before a re-spawn, and appends `[CORRECTED iter-N]` annotations at PIVOT) | Orchestrator, Plan-writer |
| `findings/review-iter-N[-passM].md` | Reviewer | Orchestrator |
| `findings/hygiene-iter-N[-passM].md` | BoyScout | Orchestrator |
| `progress.md` | Orchestrator (Post-Step Gate) | All agents |
| `verification.md` | Plan-writer (template) + Orchestrator (merges Verifier's returned results) | Orchestrator, Reviewer |
| `changelog.md` | Executor (append per edit) + Orchestrator (PLAN gate-in compression, which deletes elidable lines; Post-Step Gate: confirm one line per edited file) | Orchestrator (REFLECT Gate-In), Reviewer (REFLECT scan) |
| `checkpoints/*` | Executor | Orchestrator (for PIVOT + EXECUTE leash-hit) |
| `summary.md` | Archivist | — |
| `plans/FINDINGS.md` | Archivist (via bootstrap) | Orchestrator, Plan-writer |
| `plans/DECISIONS.md` | Archivist (via bootstrap) | Orchestrator, Plan-writer |
| `plans/LESSONS.md` | Archivist | Orchestrator, Explorer, Plan-writer |
| `plans/LESSONS-archive.md` | Archivist (append-only; created on first over-cap LESSONS trim) | — (forensic aid, read by no protocol step) |
| `plans/SYSTEM.md` | Archivist | Orchestrator, Plan-writer, Explorer |
| `plans/INDEX.md` | Archivist (via bootstrap) | Orchestrator |
| `plans/ANCHORS.md` | Archivist (append-only; one line per anchored decision at CLOSE; created by bootstrap) | `validate-plan.mjs` (anchor resolution), Orchestrator, Archivist |

### Dispatch Rules by State

Runtime dispatch — which agents to spawn per state, in what order, with the compression gate (PLAN step 0.5) and pre-step gate (EXECUTE step 1.5) — is owned by `agents/ip-orchestrator.md` § "Sub-Agent Dispatch Rules". **That file is authoritative; do not duplicate its sequencing here.** The per-state *protocol* (gate checks, leash, rigor) is specified above under the Per-State Rules. Monolithic mode (no agents installed) runs the same sequence single-threaded using `Task` subagents for the parallel steps.

### Conflict Prevention
1. No concurrent writes to the same file — orchestrator sequences agents accordingly.
2. Explorer agents write to distinct `findings/{topic}.md` files — unique topic slugs.
3. Verifiers never write `verification.md` — they RETURN structured results; the orchestrator is the sole writer, merging each verifier's returned results into distinct sections (so there are no concurrent writes).
4. Exactly one Executor is spawned at a time (plan steps are sequential), so no two executors are ever concurrent and executor file conflicts cannot arise.

## When NOT to Use

Simple single-file changes, obvious solutions, known-root-cause bugs, or "just do it".

## References

- `references/file-formats.md` — templates for all `{plan-dir}` files
- `references/complexity-control.md` — anti-complexity protocol, forbidden patterns
- `references/code-hygiene.md` — change manifest, revert procedures
- `references/decision-anchoring.md` — when/how to anchor decisions in code
- `references/planning-rigor.md` — assumption tracking, pre-mortem, falsification signals, exploration confidence, prediction accuracy
- `references/root-cause-analysis.md` — structured methods for the failure-time RCA step (5 Whys, fishbone category scan, optional fault tree, Cynefin selector); domain-agnostic core
- `references/convergence-metrics.md` — convergence score, momentum tracker, iteration health signals
- `references/blast-radius.md` — per-edit blast-radius signals + scoring (used by `scripts/blast-radius.mjs`, written to `changelog.md`)
- `references/python-software.md` — domain caveats for software-engineering tasks, any language including Python (consult only for software-engineering work; not part of the domain-neutral core)
