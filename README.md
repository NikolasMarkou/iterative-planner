<p align="center">
  <a href="LICENSE">
    <img alt="License: Apache 2.0" src="https://img.shields.io/badge/License-Apache%202.0-blue.svg">
  </a>
  <a href="CHANGELOG.md">
    <img alt="Skill Version" src="https://img.shields.io/badge/Skill-v2.73.0-green.svg">
  </a>
  <a href="src/scripts/bootstrap.test.mjs">
    <img alt="Tests" src="https://img.shields.io/badge/tests-1365%20passing-brightgreen.svg">
  </a>
  <a href="https://www.electiconsulting.com">
    <img alt="Sponsored by Electi Consulting" src="https://img.shields.io/badge/Sponsored%20by-Electi%20Consulting-8B1C34">
  </a>
</p>

<p align="center">
  <img src="imgs/logo_v4.jpg" alt="Iterative Planner" width="550">
</p>

**A [Claude Code](https://docs.anthropic.com/en/docs/claude-code) skill that stops an agent from losing the plot halfway through a hard task.**

Turn an agent loose on something big and a familiar failure shows up. It plans once, starts strong, then hits a wall. It patches the wall. The patch breaks something else, so it patches that. A few turns later it has forgotten which fixes it already tried, the codebase is a thicket of half-reverted experiments, and nobody — human or model — can say what state anything is in.

The root cause is not intelligence. It is memory. **The context window is RAM: fast, volatile, and it rots mid-task.** Push enough tokens through it and the early decisions blur, the failed approaches fade, and the agent starts relitigating settled ground.

Iterative Planner gives the agent a disk. Every finding, decision, pivot, and dead end is written to the filesystem the moment it happens — structured, indexed, and re-read on a schedule. The work is driven by a six-state machine: **Explore → Plan → Execute → Reflect → Pivot → Close**. The context window can forget. The plan directory does not.

> The context window is RAM. The filesystem is disk. Truth lives on disk.

And here is the part that sneaks up on you. Those files are not just scratch space for one task — they are a record the *next* task inherits. Every plan leaves behind findings, decisions, hard-won lessons, and a living map of the system it worked on. So the agent stops starting cold. It begins each new job already knowing the terrain, and that knowledge compounds: the tenth plan is sharper than the first because it stands on the nine before it. This tool is least impressive on day one and most valuable on day thirty — it quietly gets better at *your* codebase the more you use it.

Use it for refactors, migrations, debugging, system design, or deep research — anything where "just do it" quietly turns into a mess.

---

## At a Glance

Say "plan this" and here is what actually happens:

- The agent explores first — reading the codebase, not guessing at it — before proposing anything.
- A written plan comes back for your approval before any code changes.
- Work proceeds one step at a time, each one committed, so a bad turn is a `git revert`, not a rewrite.
- Progress is checked against the plan as it goes, and the plan adjusts if reality disagrees with it.

This is one skill file plus a handful of scripts — no server, no extra service to run. See [Get Started](#get-started-in-60-seconds) to install it, and [A Worked Example](#a-worked-example) to see the whole loop on a real task.

## Table of Contents

**Start here**
- [When to Use This](#when-to-use-this)
- [Get Started in 60 Seconds](#get-started-in-60-seconds)
- [A Worked Example](#a-worked-example)
- [Why This Works](#why-this-works)

**Reference**
[How It Works](#how-it-works) · [The Plan Directory](#the-plan-directory) · [Bootstrapping](#bootstrapping) · [Sub-Agent Architecture](#sub-agent-architecture) · [Presentation Contracts](#presentation-contracts) · [Validator](#validator) · [Dashboard](#dashboard) · [Git Integration](#git-integration) · [FAQ](#faq)

**Project**
[Contributing](#contributing) · [Project Structure](#project-structure) · [Sponsored by](#sponsored-by) · [License](#license)

---

## When to Use This

Reach for it when the task is big enough that "what did I already try?" is a question you expect to ask. Skip it when the answer is already in front of you.

| Use it | Skip it |
|--------|---------|
| Multi-step tasks touching 3+ files or 2+ systems | Single-file, single-step changes |
| Migrations, refactors, architectural changes | Well-known, straightforward solutions |
| Tasks that have already failed once | Quick fixes where you already know the answer |
| Complex research or analysis with many moving parts | One-shot questions |
| System design and technical decision-making | |
| Debugging where the root cause is unclear | |
| Anything where you'd benefit from "what did I already try?" | |

**Trigger phrases**: *"plan this"*, *"figure out"*, *"help me think through"*, *"I've been struggling with"*, *"debug this complex issue"*.

---

## Get Started in 60 Seconds

One command puts the planner, its sub-agents and the `/ip-dashboard` command in place. Pick a route below; the first is the short one.

**Requires**: Node.js 18+ (for the bootstrap and validator scripts). No npm install, no runtime dependencies — the scripts are plain ESM on Node builtins. The tests run on Node 20, 22 and 24; the exact test-suite requirement is under Contributing.

### Option 1 — Clone and install (recommended)

```bash
git clone https://github.com/NikolasMarkou/iterative-planner.git
cd iterative-planner
make sync-skill          # Unix/Linux/macOS
.\build.ps1 sync-skill   # Windows (PowerShell 7)
```

That single command installs the skill into `~/.claude/skills/iterative-planner`, the sub-agents into `~/.claude/agents` and the `/ip-dashboard` command into `~/.claude/commands`. It writes only under `~/.claude`, so it needs `HOME` set (it refuses to run when `HOME` is empty). It prunes before copying, so files deleted upstream actually disappear from the install. The same command updates an existing from-source install: `git pull`, then run it again.

How does it check its own work, and what if the install folder is a git checkout? The details are folded away:

<details>
<summary><strong>How sync-skill verifies the install, and the git-checkout case</strong></summary>

After copying, it verifies the result: `make sync-skill` runs `diff -rq` over whole trees, while `.\build.ps1 sync-skill` compares the names and SHA256 contents of the `.mjs`, `.json` and `.md` files per tree, so a stray file of another type or a subdirectory is not flagged there. If the install folder is itself a git checkout (it has a `.git`), sync-skill skips the prune and the folder check, prints a warning, and only overwrites files; delete that folder and sync again for a plain install.

</details>

Prefer to copy by hand for a first install? Build the package and copy it, then add the optional extras yourself:

<details>
<summary><strong>Manual copy from a build (no sync)</strong></summary>

```bash
make build
cp -r build/iterative-planner ~/.claude/skills/
```

To enable parallel agent dispatch (explorers in parallel, a dedicated verifier, an adversarial reviewer), copy the sub-agent definitions from source into Claude Code's shared agents directory:

```bash
mkdir -p ~/.claude/agents
cp src/agents/*.md ~/.claude/agents/
```

To get the `/ip-dashboard` slash command, copy it into Claude Code's commands directory too:

```bash
mkdir -p ~/.claude/commands
cp src/commands/ip-dashboard.md ~/.claude/commands/
```

The skill works without these steps too — sub-agents and the slash command are optional extras, not requirements.

`cp -r` above is fine for a first install, but it only ever adds files — it can't remove one that was deleted upstream, so re-running it after a `git pull` leaves orphans behind. To update an existing from-source install, `git pull` then run the sync command from the top of this option instead.

</details>

### Option 2 — Zip package (no make needed)

Download the latest zip from [Releases](https://github.com/NikolasMarkou/iterative-planner/releases) and unzip into your local skills directory:

```bash
unzip iterative-planner-v*.zip -d ~/.claude/skills/
```

The skill works without further steps — sub-agents and the slash command are optional extras, not requirements. If you want them, two short copy blocks add them:

<details>
<summary><strong>Optional extras: sub-agents and the /ip-dashboard command</strong></summary>

The unzipped skill already contains the sub-agent definitions at `~/.claude/skills/iterative-planner/agents/*.md`. To enable parallel agent dispatch (explorers in parallel, a dedicated verifier, an adversarial reviewer), copy them into Claude Code's shared agents directory:

```bash
mkdir -p ~/.claude/agents
cp ~/.claude/skills/iterative-planner/agents/*.md ~/.claude/agents/
```

To get the `/ip-dashboard` slash command, copy it into Claude Code's commands directory too:

```bash
mkdir -p ~/.claude/commands
cp ~/.claude/skills/iterative-planner/commands/ip-dashboard.md ~/.claude/commands/
```

</details>

### Option 3 — Single-file skill (fallback)

A fallback for when you can only paste text: this version has no scripts, no sub-agents and no slash command.

<details>
<summary><strong>Fallback: paste the single file into Custom Instructions</strong></summary>

Download `iterative-planner-combined.md` from [Releases](https://github.com/NikolasMarkou/iterative-planner/releases) and add it to Claude Code's Custom Instructions (Settings → Custom Instructions).

> The single-file version does not include `bootstrap.mjs` or the sub-agent definitions (`src/agents/*.md`) — no agent files ship with this option at all. The combined file runs in SKILL.md's single-thread monolithic-fallback mode. Plan directories must be created manually. The combined file has no `/ip-dashboard` slash command either; only the terminal command in the Dashboard section applies. For full bootstrap and sub-agent support, use Option 1 or Option 2.

</details>

### First run

In any project directory, give Claude a complex task or just say **"plan this"**. Claude runs `bootstrap.mjs new "<your goal>"`, drops into EXPLORE, and walks the cycle.

A new release does not retroactively update an already-installed skill — re-run the relevant install step to pick up a new version: `git pull` + `make sync-skill` for Option 1, re-download and unzip for Option 2, or re-download for Option 3.

---

## A Worked Example

Here is one full cycle, condensed, as it feels inside Claude Code: what you ask, what Claude checks before it writes any code, what you are asked to approve, how a failure stays contained, and how the next task benefits. Nothing here is a mock-up. This is the shape every plan takes.

> **You**: "I want to migrate our auth from session cookies to stateless JWTs. Plan this."

**Claude researches first (EXPLORE).** It runs `bootstrap.mjs new "Migrate auth from session cookies to JWT"`, which creates `plans/plan-2026-05-07T091743-a3f1b2c9/`, reads what earlier plans left behind, and sends two or three research helpers (`ip-explorer`) off in parallel, one per question. Everything they find lands on disk, and Claude sorts it into hard constraints, soft preferences and ghosts (old assumptions that no longer apply), so a leftover comment is never mistaken for a requirement.

Open this to see what the research step reads, spawns and writes:

<details>
<summary><strong>The research step in detail</strong></summary>

- Reads `plans/FINDINGS.md`, `plans/DECISIONS.md`, `plans/LESSONS.md`, `plans/SYSTEM.md` for cross-plan context.
- Spawns 2-3 `ip-explorer` sub-agents in parallel: one maps the auth surface, one inventories existing JWT usage, one examines the test suite.
- Writes results to `findings/auth-system.md`, `findings/jwt-current.md`, `findings/test-coverage.md`.
- Classifies constraints: **HARD** (existing OAuth providers must keep working), **SOFT** (team prefers `jose` over `jsonwebtoken`), **GHOST** (a 5-year-old comment about Redis cluster topology that no longer applies).

</details>

**Claude writes the plan, and you approve it (PLAN).** The plan lives in `plan.md`: steps with the riskiest first, a test command and a pass condition for every success criterion, and an honest list of what could go wrong and when to stop. You do not read all of that in chat. Claude shows you the plan summary for approval (PC-PLAN, one of the named chat blocks described under [Presentation Contracts](#presentation-contracts)): the goal, a short summary, every step verbatim, and the path to `plan.md` for the rest, because the sections are long and chat is the wrong place to read them. You approve or push back. If you push back, Claude revises and re-presents the same contract.

Open this to see what goes into `plan.md`:

<details>
<summary><strong>The sections of the plan file</strong></summary>

- **Problem Statement** — expected behavior, invariants, edge cases.
- **Steps** — each annotated `[RISK: low/medium/high]` and `[deps: N,M]`. Riskiest first.
- **Success Criteria** + **Verification Strategy** — every criterion has a test command and a pass condition.
- **Assumptions** — each traced to a finding.
- **Failure Modes** — what if the JWT library is slow, returns garbage, or is down.
- **Pre-Mortem & Falsification Signals** — "STOP IF p99 latency increases more than 20ms."

</details>

**Claude builds it one step at a time (EXECUTE).** It implements step 1. After each file edit, an entry is appended to `changelog.md` recording timestamp, step, commit, file, op, **blast-radius score** (how far the edit reaches: LOW, MED or HIGH), decision-ref, and reason. After each successful step, the step is marked `[x]` in `plan.md`, `progress.md` is updated, the change manifest in `state.md` is extended, and the work is committed, for example `[plan-2026-05-07-a3f1b2c9/iter-1/step-1] add JWT verifier`.

**A failure stays small.** If a step fails, Claude reverts the uncommitted work and gets two fix attempts at most, each held to undo first, and a fix needing more than 10 new lines is a re-plan (Revert-First and the 10-Line rule). If both fail it stops, shows you what happened, and asks you.

**Claude checks its own work, and you decide (REFLECT).** A verifier runs, and its PASS/FAIL table from `verification.md` is shown to you verbatim in the results block (PC-REFLECT). From iteration 2 on, an adversarial reviewer (`ip-reviewer`) attacks the work and its concerns are folded in verbatim. The reviewer can run earlier by orchestrator choice, for example an iteration-1 attack-before-release pass ahead of a release or version bump. Claude recommends close, pivot, or explore (or execute for a same-iteration completion-fix loop). **You** decide.

**The next task benefits (CLOSE).** A bookkeeping helper (`ip-archivist`) writes `summary.md`, audits the `# DECISION <plan-id>/D-NNN` anchors in source, and rewrites `plans/LESSONS.md` and the `plans/SYSTEM.md` atlas. Then `bootstrap.mjs close` merges per-plan findings and decisions into the consolidated cross-plan files (sliding window of the 25 most recent plans).

The next plan starts with all of this on disk, waiting to be read.

---

## Why This Works

Five ideas separate this from "ask Claude to make a plan."

### 1. Memory that outlives the context window

Everything that matters lives on disk, not in the conversation. State, decisions, findings, progress, and verification results survive restarts, compression, and topic drift. **Mandatory re-reads** keep the agent anchored: `state.md` is re-read every 10 tool calls; after 50 messages, `state.md` and `plan.md` are re-read before every response. The window can rot. The plan directory is the disk that does not.

### 2. It compounds — the more you use it, the smarter it starts

This is the biggest second-order effect, and the easiest to miss. A single plan is a useful artifact. A *history* of plans is something else entirely: an understanding of your system that deepens every time you run one.

When a plan closes, its findings and decisions merge into consolidated files at the `plans/` root, and the next plan reads them during EXPLORE. Migrations build on earlier debugging sessions; design plans inherit constraints found in prior research; failed approaches stay visible so nobody walks into the same wall twice. A **sliding window** keeps the consolidated files to the 25 most recent plans — plus every older section whose plan directory has since been deleted, because that section is then the last surviving copy. `plans/INDEX.md` indexes them all.

At the center of this sits the **system atlas** (`plans/SYSTEM.md`): a curated, domain-neutral map of *what the system being planned against actually is* — Identity, Components, Boundaries, Invariants, Flows, Known Patterns. Capped at 300 lines, rewritten at CLOSE, read at the start of every EXPLORE and PLAN. It is why the agent walks into each task already understanding your codebase instead of rediscovering it from scratch — and because the atlas is rewritten at the close of every plan, that understanding gets sharper with use. The curve bends the right way: the work gets easier as the map gets better.

### 3. Research that catches itself lying

Every discovery is written to `findings.md` with file paths, code-path traces, and evidence. The agent cannot advance to PLAN until it holds at least 3 indexed findings covering problem scope, affected areas, and existing patterns. When execution proves a finding wrong, that finding gets a `[CORRECTED iter-N]` marker — the original stays put for traceability. Being wrong is recorded, not erased.

### 4. The autonomy leash

When a step fails during EXECUTE, the agent gets **2 fix attempts**, each constrained to reverting, deleting, or a minimal change. If neither lands, it stops, reverts uncommitted changes, presents what happened, and asks you. No silent third attempt. No "one more try." This single rule is what makes unattended agent work safe to leave running.

### 5. When in doubt, subtract

The default response to failure is to **simplify, never to add**: can I fix this by reverting? By deleting? With a one-line change? If none of those — **stop** and enter REFLECT. Hard limits enforce the instinct.

<details>
<summary><strong>The hard limits that keep complexity from winning</strong></summary>

| Rule | What it does |
|------|-------------|
| **10-Line Rule** | If a "fix" needs more than 10 new lines, it's not a fix. It needs a plan. |
| **3-Strike Rule** | Same area breaks 3 times? The approach is wrong. Mandatory PIVOT, with revert to a covering checkpoint. |
| **Complexity Budget** | Max 3 new files, max 2 new abstractions, target net negative or neutral line count. Tracked in `plan.md`. |
| **Nuclear Option** | At iteration 5, scope doubled? Recommend full revert to the iteration-1 checkpoint. The decision log preserves all learnings. |
| **6 Simplification Checks** | Structured REFLECT diagnostic: delete instead? symptom or root cause? essential or accidental complexity? fighting the framework? worth reverting everything? |

</details>

The rigor is not improvised turn by turn — each state ships with domain-agnostic thinking tools baked in.

<details>
<summary><strong>The reasoning framework wired into each state</strong></summary>

| Framework | State | What it does |
|-----------|-------|-------------|
| **Constraint classification** | EXPLORE | Tag every constraint *hard*, *soft*, or *ghost* (no longer applies). Ghost constraints reveal previously blocked options. |
| **Exploration confidence** | EXPLORE | Self-assess scope, solution space, risk visibility. "Shallow" on any dimension means keep exploring. |
| **Problem decomposition** | PLAN | Understand the whole, find natural boundaries, minimize dependencies, start with the riskiest part. |
| **Assumption tracking** | PLAN | Every assumption traced to a finding and linked to dependent steps. When one breaks, you know what's invalidated. |
| **Pre-mortem & falsification** | PLAN | Assume the plan failed. Why? Extract concrete STOP IF triggers. Counters confirmation bias. |
| **Prediction accuracy** | REFLECT | Compare predicted vs actual step/file/line counts. Calibrates future estimates via LESSONS.md. |
| **Root cause analysis** | REFLECT | On failure: immediate cause, contributing factor, failed defense, prevention. Stop rule against premature closure. |
| **Essential vs accidental complexity** | REFLECT | "Inherent in the problem, or did we create it?" Essential = partition. Accidental = remove. |
| **Ghost-constraint hunting** | PIVOT | Before pivoting, check whether the constraint behind the failed approach is still valid. |

</details>

And three mechanisms keep the workspace honest, all of them auditable on disk.

<details>
<summary><strong>The three honesty mechanisms</strong></summary>

- **Decision anchoring** — when code survives a failed alternative, the agent leaves a plan-qualified `# DECISION <plan-id>/D-NNN` comment at the point of impact, stating what *not* to do and why. The plan-id prefix stays resolvable even after the consolidated `plans/DECISIONS.md` sliding-window trim. The validator audits every anchor at CLOSE. (Details: [`src/references/decision-anchoring.md`](src/references/decision-anchoring.md).)
- **Per-edit changelog + blast-radius scoring** — every file edit appends one line to `{plan-dir}/changelog.md` (timestamp, iter/step, commit, path, op, blast-radius tier, decision-ref, reason). A deterministic scorer tiers each edit LOW/MED/HIGH and surfaces "tiny edit, big radius" outliers that plan-level failure modes miss. Always advisory, never blocks CLOSE. (Details: [`src/references/blast-radius.md`](src/references/blast-radius.md).)
- **Clean output hygiene** — every change is tracked in a manifest, failed steps revert immediately, and forbidden leftovers (TODOs, debug prints, commented-out code, orphan helpers) are flagged at REFLECT. The workspace is always known-good before new work begins.

</details>

That's the pitch. Everything from here is reference: the exact mechanism, every file, every gate.

---

## How It Works

Six states, one loop. Every transition is logged, every decision recorded, and the filesystem — not the conversation — is the source of truth.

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

<details>
<summary><strong>No mermaid renderer? The same six states as a table</strong></summary>

| State | What happens | Guardrails |
|-------|-------------|------------|
| **EXPLORE** | Read, search, ask. Pull cross-plan findings, decisions, lessons, and the system atlas. | Read-only on the project. All notes go to the plan directory. Minimum 3 indexed findings before PLAN. |
| **PLAN** | Design the approach. Identify every artifact to create or modify. Write success criteria, verification strategy, assumptions, failure modes, and a pre-mortem. | No code changes. User must approve before execution. |
| **EXECUTE** | Implement one step at a time. Commit after each success. Append a per-edit changelog line for every file edited. | 2 fix attempts max. Revert-first on failure. Surprises trigger REFLECT. |
| **REFLECT** | Three phases: Gate-In (read everything), Evaluate (verify, diff review, regression check, scope drift, root cause, run validator), Gate-Out (write results, present to user). | Evidence-based only. Regressions and simplification blockers prevent CLOSE. Contradicted findings trigger EXPLORE. |
| **PIVOT** | Diagnose the failure, hunt for ghost constraints, propose a new direction. | Must explain what failed and why. User approves new direction. |
| **CLOSE** | Write summary. Audit decision anchors. Merge knowledge into consolidated files. Rewrite LESSONS.md and SYSTEM.md. | Verify clean output. No leftover artifacts. |

</details>

**The runaway brake.** Iterations increment on each PLAN → EXECUTE transition. At **iteration 5** the protocol forces a decomposition analysis — carve the goal into 2-3 independent sub-goals that could each be their own plan. At **iteration 6+** it hard-stops. A separate cap stops a plan after 18 rounds of execution and review, so a loop that never re-plans cannot run forever. Either stop ends in a partial close, then a new plan per sub-goal. This is the deliberate cure for the "just one more iteration" spiral that quietly destroys plans.

---

## The Plan Directory

Everything the agent knows about a task lives in one directory. Peek inside and you can reconstruct the entire train of thought.

```
plans/
├── .current_plan                  # active plan directory name
├── FINDINGS.md                    # consolidated findings, newest first, sliding window of 25 plans
├── DECISIONS.md                   # consolidated decisions, newest first, sliding window of 25 plans
├── LESSONS.md                     # cross-plan institutional memory (max 200 lines, rewritten on close)
├── SYSTEM.md                      # system atlas, domain-neutral map (max 300 lines, rewritten on close)
├── INDEX.md                       # topic-to-directory mapping (survives sliding-window trim)
├── ANCHORS.md                     # committed append-only manifest, one line per anchored decision; the one tracked path under plans/
└── plan-2026-05-07T091743-a3f1b2c9/
    ├── state.md                   # current state, iteration, step, change manifest, transition log
    ├── plan.md                    # the living plan (rewritten each iteration)
    ├── decisions.md               # append-only log of every decision and pivot
    ├── findings.md                # index of discoveries (corrected when wrong)
    ├── findings/                  # detailed research files (one per topic)
    ├── progress.md                # done vs in-progress vs remaining
    ├── verification.md            # verification results per REFLECT cycle
    ├── changelog.md               # per-edit ledger (one line per file edit)
    ├── checkpoints/               # snapshots before risky changes
    ├── lessons_snapshot.md        # LESSONS.md snapshot at close (auto-created)
    └── summary.md                 # written at close
```

**Directory naming** — a plan directory is `plan-YYYY-MM-DDTHHMMSS-XXXXXXXX` (UTC timestamp, colon-free so it is legal on Windows, plus an 8-char hex tail). Directories created before v2.36.0 use the legacy shape `plan_YYYY-MM-DD_XXXXXXXX`; that shape is **never generated again but is always still read** — the pointer, `retire`, the `# DECISION` anchor scan, the consolidated-file sections, and the sliding-window trim all accept both grammars, so old plans and the anchors they left in your source keep resolving.

Templates for every file are in [`src/references/file-formats.md`](src/references/file-formats.md). Each file also has a **lifecycle** — which states write it, which read it, which never touch it — and the protocol enforces a **read-before-write** rule on every plan file: the writing agent must read first, even on the first update after bootstrap.

### File ownership

One rule keeps parallel sub-agents from colliding: **each file has a single owner.** Only the owner writes; everyone else reads. Co-ownership is allowed only where writes are disjoint and never concurrent (the orchestrator sequences the writers), and each co-owner's scope is named explicitly.

<details>
<summary><strong>Peek under the hood: who owns which file</strong></summary>

Usually the orchestrator is the non-authoring co-writer, confined to Post-Step Gate cursor/ledger updates. `decisions.md` inverts this — the Orchestrator and Plan-writer author the entries, while the Executor writes into entries it did not author (back-filling `Anchor-Refs`, recording DRY exceptions) inside its own step's commit.

| File | Owner (Writes) | Readers |
|------|----------------|---------|
| `state.md` | Orchestrator | All agents |
| `plan.md` | Plan-writer (full rewrite) + Orchestrator (Post-Step Gate: step checkbox, marker, complexity budget) | Executor, Verifier, Reviewer |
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

</details>

---

## Bootstrapping

A single Node script manages every plan directory from your project root. You rarely type these by hand — Claude runs them for you — but they are the whole lifecycle, and worth knowing.

The command you will reach for most is **`resume`**: at the start of a new conversation, after compression, or any time the agent seems to have lost track, it reconstructs the current state from disk and prints a structured re-entry summary. The agent never starts over — it picks up from `state.md`.

<details>
<summary><strong>The full bootstrap CLI</strong></summary>

```bash
node <skill-path>/scripts/bootstrap.mjs new "goal"           # create new plan
node <skill-path>/scripts/bootstrap.mjs new --force "goal"   # close active plan, create new one
node <skill-path>/scripts/bootstrap.mjs new -- "-goal"       # "--" ends options: for a goal that starts with "-"
node <skill-path>/scripts/bootstrap.mjs resume               # output current plan state for re-entry
node <skill-path>/scripts/bootstrap.mjs status               # one-line state summary
node <skill-path>/scripts/bootstrap.mjs close                # close active plan (merges + preserves)
node <skill-path>/scripts/bootstrap.mjs list                 # show all plan directories
node <skill-path>/scripts/bootstrap.mjs banner               # print version + credit banner (no active plan needed)
node <skill-path>/scripts/bootstrap.mjs retire <plan-id>     # mark a removed plan's DECISION anchors [STALE], drop its dir
node <skill-path>/scripts/bootstrap.mjs reset-attempts       # clear active plan's Fix Attempts (unjam stale leash counter)
node <skill-path>/scripts/bootstrap.mjs compress             # compress the active plan's decisions.md and changelog.md (PLAN gate)
node <skill-path>/scripts/validate-plan.mjs                  # validate active plan compliance
```

- **`new`** creates the plan directory, writes the `.current_plan` pointer, ensures cross-plan files exist (`FINDINGS.md`, `DECISIONS.md`, `LESSONS.md`, `SYSTEM.md`, `INDEX.md`, `ANCHORS.md`), adds `plans/*` to `.gitignore` with a `!plans/ANCHORS.md` exception, and drops the agent into EXPLORE. Refuses if an active plan already exists — use `resume` to continue, `close` to end it, or `new --force` to close-and-replace. The bare form `node bootstrap.mjs "goal"` is a backward-compatible alias for `new "goal"`.
- **`close`** merges per-plan findings and decisions into the consolidated files (newest first), appends to `INDEX.md`, snapshots `LESSONS.md` to the plan directory, removes the pointer, and preserves the plan directory for reference.
- **`resume`** reads `state.md`, `plan.md`, `progress.md`, and `decisions.md` and prints the re-entry summary. **`status`** prints a one-line summary; **`list`** shows all plan directories with state and goal.

</details>

<details>
<summary><strong>What close does when it merges — the edge cases</strong></summary>

When `close` merges per-plan files into `plans/FINDINGS.md` and `plans/DECISIONS.md`: only content at and below the first `##` heading is merged; per-plan files with no `##` headings are skipped as boilerplate; cross-plan boilerplate notes are stripped to avoid duplication; relative links like `(findings/foo.md)` are rewritten to include the plan directory path.

</details>

---

## Sub-Agent Architecture

The orchestrator coordinates seven specialized agents. Sub-agents cannot spawn other sub-agents — the orchestrator is the sole coordinator. And the whole layer is **optional**: if the agent definitions are not installed under `~/.claude/agents/`, the monolithic skill drives the same state machine in a single thread.

When the skill activates with the definitions present, the conversation assumes the orchestrator role **in-thread** — it reads `agents/ip-orchestrator.md` and adopts it, rather than spawning a separate orchestrator. See [`src/SKILL.md`](src/SKILL.md) "Orchestrator Role Assumption."

When the orchestrator starts a sub agent, it prints one line with that agent's UTC start time and records the same line in `state.md`.

<details>
<summary><strong>The orchestrator and its seven agents: roles, tools, models</strong></summary>

| Agent | Role | Tools | Model |
|-------|------|-------|-------|
| **Orchestrator** | State machine owner, dispatcher, user-facing relay | Agent, Read, Write, Edit, Bash, Grep, Glob | inherit |
| **ip-explorer** | Codebase-first research, with web fallback (EXPLORE) | Read, Write, Grep, Glob, Bash, WebFetch, WebSearch | sonnet |
| **ip-plan-writer** | Generates `plan.md` and the `verification.md` template (PLAN) | Read, Write, Edit, Grep, Glob | opus |
| **ip-executor** | Implements one plan step at a time (EXECUTE) | Read, Edit, Write, Bash, Grep, Glob | inherit |
| **ip-verifier** | Runs verification checks, returns results for the Orchestrator to merge into `verification.md` (REFLECT) | Read, Bash, Grep, Glob | sonnet |
| **ip-reviewer** | Adversarial review, iteration ≥ 2 by default; earlier by orchestrator choice, e.g. an iteration-1 attack-before-release pass (REFLECT) | Read, Write, Grep, Glob, Bash | opus |
| **ip-boyscout** | Read-only hygiene sweep once the work looks close-ready, separating residue this plan introduced from residue already there, plus a consolidation review of the plan's code on software plans (REFLECT) | Read, Write, Bash, Grep, Glob | sonnet |
| **ip-archivist** | CLOSE housekeeping: `summary.md`, anchor audit, LESSONS, SYSTEM | Read, Write, Edit, Grep, Glob, Bash | sonnet |

**Dispatch by state**: EXPLORE — 1-3 explorers in parallel, one per topic. PLAN — one plan-writer. EXECUTE — one executor per step, sequential (exactly one executor at a time — plan steps are sequential, so executor file conflicts cannot arise). REFLECT — verifier(s) for checks, reviewer (iteration 2+ by default, or earlier by orchestrator choice — e.g. an iteration-1 attack-before-release pass) for adversarial review, and a boyscout for the hygiene sweep once the work looks close-ready. CLOSE — archivist for the housekeeping.

</details>

---

## Presentation Contracts

Sub-agents are invisible to you — only the orchestrator's chat text reaches you, and disk artifacts are memory, not a user-facing channel. Left to its own devices, an orchestrator will collapse a critical artifact (the verifier's PASS/FAIL table, the reviewer's concerns, a leash-failure block) into a terse summary and quietly drop the detail you needed. **Presentation Contracts** forbid that: every user-facing transition is governed by a named contract that fixes when it fires, the ordered content, the fidelity (verbatim vs digest), and the minimum sections it must include.

<details>
<summary><strong>The six contracts and what each guarantees</strong></summary>

| Contract | When | Floor |
|----------|------|-------|
| **PC-EXPLORE** | EXPLORE handoff to PLAN | Findings index, key constraints (HARD/SOFT/GHOST), exploration confidence, synthesis paragraph |
| **PC-PLAN** | Before user approval to EXECUTE | Goal verbatim, 2-4 sentence summary, every step verbatim, the `plan.md` path for the rest |
| **PC-EXECUTE-STEP** | After each successful step | 5 fields: step, files, commit, surprises, next-preview |
| **PC-EXECUTE-LEASH** | On autonomy leash hit | 5 fields: step intent, 2 attempts, root cause guess, checkpoint registry, prompt |
| **PC-REFLECT** | Phase-3 Gate-Out | Exactly 5 items: completed, remaining, verifier table verbatim, issues + reviewer concerns, recommendation + prompt |
| **PC-PIVOT** | Pivot Options | Pivot reason, checkpoint registry, ghost constraints, 1-3 candidate directions framed "X at the cost of Y", explicit prompt |

</details>

Canonical definitions live in [`src/references/file-formats.md`](src/references/file-formats.md) under "Presentation Contracts." This closes the old gap where the protocol used single verbs ("Present", "Report", "Surface") and the orchestrator defaulted to terse summaries.

---

## Validator

`src/scripts/validate-plan.mjs` is a read-only protocol-compliance check. It runs automatically during REFLECT and can be run by hand any time. Exit 0 = pass, exit 1 = errors; warnings are non-blocking. A separate `--pre-step` mode runs before each EXECUTE step and HARD-blocks (exit 2) on a leash-cap, wrong-state, iteration-cap, round-cap (18 rounds of execution and review), or no-plan condition — the mechanism that turns the autonomy leash from advice into enforcement.

<details>
<summary><strong>Everything the validator checks</strong></summary>

State-transition validity; the mandatory `plan.md` sections (Problem Statement, Verification Strategy, Failure Modes, Assumptions, Pre-Mortem); the ≥3-findings gate before PLAN; cross-file consistency (state ↔ plan ↔ progress ↔ verification); the decisions schema (D-NNN sequential, "X at the cost of Y" trade-off, PIVOT complexity assessment); plan-qualified DECISION anchors in source (forward + reverse audit); the `verification.md` verdict structure; convergence metrics (iteration 2+); iteration limits; the SYSTEM.md cap; and the 8-field changelog format.

</details>

The validator cannot inspect chat content — it surfaces metadata signals only. Content fidelity is enforced by the agent prompts themselves.

---

## Dashboard

Inside Claude Code, in any project that uses the planner, type `/ip-dashboard`. It starts the dashboard as a background task, opens it in your browser, and keeps it current while a plan runs. Stop the background task to stop it. `make sync-skill` installs the command to `~/.claude/commands/`; the zip install and the manual build copy need the copy step shown under Get Started in 60 Seconds. The planner's banner names `/ip-dashboard` only when that command file is installed, and otherwise shows just the terminal command.

From a plain terminal, run `node <skill-path>/scripts/dashboard.mjs --open` (add `--watch` to keep it current).

`src/scripts/dashboard.mjs` turns the plans directory into a small website you open in a browser. It is a viewer for people: no agent reads or runs it. It only reads, it writes into the repo only if you point `--out` there, and its pages load nothing from the network.

```bash
node <skill-path>/scripts/dashboard.mjs                        # write it once and print where it is
node <skill-path>/scripts/dashboard.mjs --watch               # keep it current while a plan runs
node <skill-path>/scripts/dashboard.mjs --open                # also open it in the browser
node <skill-path>/scripts/dashboard.mjs --out site/plans.html # write to a place you choose
node <skill-path>/scripts/dashboard.mjs --plan <plan-id>      # treat this plan as the live one
node <skill-path>/scripts/dashboard.mjs --no-usage            # skip token usage
```

**What you get**

- **A live page for the running plan.** `dashboard.html` shows the plan `plans/.current_plan` names (else the one with the most recent activity): a phase rail showing how often each phase was entered and where you are now, the steps with their commits and completion fixes, decisions, the transition timeline, verification checks, recent commits and edits, and hand-off flags. When any plan is still open, a chip strip names every open plan and marks the pointer; the page says when the protocol is waiting on you, and pairs each review with its hygiene sweep.
- **One page per plan, and every file in it.** Each plan has its own page, and every markdown file in the plan directory (`plan.md`, `findings/`, `checkpoints/`, and the rest) is rendered as a page of its own.
- **An All plans page.** Every plan, newest first, including closed plans whose directory was removed: they are built from their row in `plans/INDEX.md` and their sections in the consolidated files. Plans in other git worktrees of the same repo are included.
- **The cross-plan ledgers.** `SYSTEM.md`, `LESSONS.md`, `FINDINGS.md`, `DECISIONS.md`, `ANCHORS.md` and `INDEX.md` are rendered as pages too.
- **Search.** One search box over plans, documents, ledgers and individual decisions. Arrow keys and Enter pick a result, Esc closes it.
- **Light, dark or automatic theme**, your choice remembered in the browser.
- **Live updates with `--watch`.** Open pages poll a small manifest and reload only when their own content changed, keeping your scroll position. The script checks every 10 seconds (`--interval` changes this) and slows to once a minute while nothing changes.
- **Token usage per plan** (see below).

Unless `--out` names a `.html` or `.htm` file elsewhere, the output goes to a private folder for the repo in the system temp directory, and the script refuses to use that folder if another user can reach it. An explicit `--out` is used as given. It also writes a site folder beside the file (`--out docs.html` uses `docs/`), and it will not write into an existing folder unless that folder holds a finished dashboard run (its `assets/live.js`).

<details>
<summary><strong>Token usage, and how it is counted</strong></summary>

Token usage and the models used come from Claude Code's own session logs, under `$CLAUDE_CONFIG_DIR/projects` or `~/.claude/projects`. Each plan shows its total, the split between cache reads, fresh input and output, usage over time, usage per agent and per executor step, and every sub agent run with its model and duration.

Only sessions that ran this skill are counted, and they are assigned to plans by time: a plan owns the time from its start to its close, and a sub agent run goes to the plan that was open when it started. Usage between plans, and usage from sessions that never ran the planner, is shown on its own and never added to a plan. A streamed reply is logged several times under one message id, and a forked sub agent's log repeats the message that started it; both are counted once, and the tests pin the arithmetic with hand-computed totals.

The log format belongs to Claude Code and is not a published interface. If it is missing or changes, the usage section says it found nothing; `--no-usage` turns it off entirely.

</details>

### Session title hint

Optional. A small hook script, `src/scripts/session-title.mjs`, sets the Claude Code session title to `<project> · <STATE> · <goal>` (for example `my-app · EXECUTE · Migrate the auth layer`), so a session list shows what the project's active plan is doing.

<details>
<summary><strong>How it works, how to turn it on, and what is not verified</strong></summary>

The state comes from the active plan's `state.md` and the goal from its `plan.md`, cut to 50 characters. It runs on two hook events, `SessionStart` (startup, resume and fork) and `UserPromptSubmit`, and it only reads: it writes no file, starts no process and uses no network. If anything goes wrong, or there is no active plan, it prints nothing.

It is opt-in. Nothing installs it and nothing edits your `settings.json`. To enable it, print the snippet and paste it into the `hooks` section of `~/.claude/settings.json`, merging with any hooks you already have:

```bash
node ~/.claude/skills/iterative-planner/scripts/session-title.mjs --print-settings
```

About `/rename`, plainly: the hook skips its output only when the hook input carries a `session_title` that is not one of its own earlier titles. Whether Claude Code sends `session_title` on `UserPromptSubmit` is unverified. If it does not, a name you set with `/rename` is overwritten on every prompt. An AI-generated title may count as a foreign title and keep the hint from being set. The hint also only appears after you paste the snippet.

Scope: the title follows the active plan of the project directory the session runs in. Several sessions in one project show the same plan. After CLOSE there is no active plan, so the next hook run prints nothing and the old title stays as it was, with the last state in it.

Limits: if you rename the project folder, the old title looks foreign and the hint is not updated for that session. Zero-width characters in the goal are stripped. `--print-settings` prints this script's resolved path (through a symlink, the real file), wrapped in double quotes but not shell-escaped, so an install path containing quote characters needs manual editing.

Removing it: delete the two hook entries (`SessionStart` and `UserPromptSubmit`) from `~/.claude/settings.json`. If you uninstall the skill but leave the hook in place, the hook command fails on every prompt.

Tested only with piped sample hook input, not in a live Claude Code session. To check it yourself:

1. Paste the snippet from `--print-settings` into `~/.claude/settings.json`.
2. Start a new session in a project that has an active plan.
3. Look at the session title (`/status`; whether it also shows in a terminal tab is not verified); it should read `<project> · <STATE> · <goal>`. Then run `/rename something`, send a prompt, and see whether your name survives.

</details>

---

## Git Integration

Commits are the agent's undo history, and the protocol is deliberate about when they happen.

| Phase | Git behavior |
|-------|-------------|
| EXPLORE / PLAN / REFLECT / PIVOT | No commits. |
| EXECUTE (success) | Commit after each step: `[plan-YYYY-MM-DD-HASH/iter-N/step-M] description`. Tag id = the plan-dir name with the `THHMMSS` segment dropped (`plan-2026-07-14T051317-317362c4` → `plan-2026-07-14-317362c4`); a legacy dir derives the same way with `_` normalized to `-`. The changelog's own `step` field carries no such prefix — it always names a numbered step, `iter-N/step-M`, or `iter-N/step-M.K` for a completion fix on step M. |
| EXECUTE (failure) | Revert all uncommitted changes to the last clean commit. |
| PIVOT | Decide: keep successful commits, or `git checkout <checkpoint-commit> -- .` to revert. Choice logged in `decisions.md`. |
| CLOSE | Finalizes **on disk**: writes `summary.md`, audits DECISION anchors, rewrites `plans/LESSONS.md` + `plans/SYSTEM.md`, merges the consolidated cross-plan files, then runs `bootstrap.mjs close`. **No git commit or tag is made at CLOSE unless the user opts into the squash.** With CLOSE, the orchestrator asks whether to squash the plan's commits into one (default no). Only after an explicit yes, and only after `bootstrap.mjs close`, it runs `squash-plan.mjs --plan <plan-id> --with-anchors`: one commit on the same tree replaces the plan's step commits at the branch tip, the `plans/ANCHORS.md` append goes into it, and the old commits stay at `refs/plans/<plan-id>`. It refuses, changing nothing in git, if another branch, a tag or a remote-tracking ref (a remote's branch as git last fetched it) already holds any of those commits; a push that left no remote-tracking ref, such as a push to a URL, is not seen. The script records its own outcome in the plan's `state.md`. A refused or failed squash is reported and not run again, with two exceptions: a wrong command of the agent's own (a bad flag, a malformed plan id, or a folder with no `plans/` in it) is corrected and run once more, and after a refusal that asks you to fix `plans/ANCHORS.md` first, the agent gives you the command to run the squash yourself and runs it once more only if you ask. Any repair command the script prints is passed on exactly as printed. Order: close, then the squash, then any tag or push. Without a squash, the user commits `plans/ANCHORS.md` by hand. |

Bootstrap writes two lines into `.gitignore`: `plans/*` and the negation `!plans/ANCHORS.md`. Nothing commits `.gitignore` for you. `plans/ANCHORS.md` goes into a commit for you only when you say yes to the squash at CLOSE; otherwise commit both files yourself. `ANCHORS.md` is the durable record that lets `# DECISION` anchors resolve after plan directories are gone, so leaving it uncommitted defeats it. Remove the `plans/*` line if your team wants the full decision logs versioned.

---

## FAQ

**What if bootstrap refuses to create a new plan?**
An active plan already exists. Use `resume` to continue it, `close` to end it, or `new --force` to close it and start fresh.

**Can I have multiple active plans at once?**
No. One active plan at a time, tracked by `plans/.current_plan`. Close the current plan before starting a new one.

**Where do plan files go?**
Always under `plans/` in the project root. Bootstrap creates this directory automatically.

**Are plan files committed to git?**
No, except `plans/ANCHORS.md`. Bootstrap adds `plans/*` to `.gitignore` with a `!plans/ANCHORS.md` exception; you commit that one file (and `.gitignore`) yourself. The skill stages nothing for you, with one exception: if you say yes to the squash at CLOSE, the squash stages `plans/ANCHORS.md`, and only that file, and puts its change into the squash commit. Remove the `plans/*` line if you want decision logs versioned.

**What if I want to start completely over?**
Run `bootstrap.mjs new --force "new goal"`. This closes the active plan (merging its findings) and creates a fresh one. All previous plan directories are preserved.

**What happens at iteration 5?**
The protocol forces a decomposition analysis: identify 2-3 independent sub-goals that could each be a separate plan. At iteration 6+, or after 18 rounds of execution and review (a warning appears from round 15, and hygiene and fix rounds count too), execution stops entirely and the way forward is a partial close plus new plans.

**Can I run the agents in parallel?**
Explorers always parallelize. Verifiers can parallelize across independent checks. Executors never parallelize — exactly one runs at a time, because plan steps are sequential. The orchestrator sequences anything that touches the same plan file.

**Do I need the sub-agent definitions?**
No. They are an optimization layer. Without them, the monolithic skill drives the same state machine in a single thread.

**What if I lose context mid-plan?**
Run `bootstrap.mjs resume`. It reconstructs the current state from disk and prints a summary. The agent never starts over — it picks up from `state.md`.

**Why plan-qualified DECISION anchors?**
The consolidated `plans/DECISIONS.md` uses a 25-plan sliding window. Bare `D-NNN` anchors become orphans once their plan is trimmed. Plan-qualified anchors (`# DECISION <plan-id>/D-NNN`) survive the trim and resolve unambiguously.

---

## Contributing

The test suite covers bootstrap operations, state transitions, consolidated file management, sliding-window behavior, anchor validation, and edge cases — see the tests badge above for the current total, all on `node:test` with zero external dependencies.

<details>
<summary><strong>Running the tests (and the per-suite breakdown)</strong></summary>

Running the test suite (contributors) needs Node.js 20.11+, because the test files use `import.meta.dirname`; CI runs Node 20, 22 and 24. A second CI job runs `build.ps1 validate` and `test` under `pwsh` on Linux with Node 22; it was added in 2.73.0 and had not run before that release. The scripts avoid newer syntax and are meant to run on 18, but nothing below 20 is tested.

```bash
node --test src/scripts/*.test.mjs     # every suite; make test runs them through check-test-count
```

`node src/scripts/check-test-count.mjs` re-runs the suite and fails if the live passed plus skipped count disagrees with the `TEST_COUNT` file, or if any test is skipped on a platform other than Windows (on Windows about 38 tests skip, in four test files; a guard test keeps that skip off any `describe`), or if any test is marked todo (a todo test is counted nowhere and would hide a disabled test). It runs as part of `make test` (not `make validate`, which stays suite-free and fast). The README states no per-suite counts; `TEST_COUNT` and the badge are the machine-checked total.

</details>

`VERSION` is the single source of truth for the version number. Both `Makefile` and `build.ps1` read from it. Bump `VERSION` and `CHANGELOG.md`; nothing else.

<details>
<summary><strong>Build and package commands (Make / PowerShell)</strong></summary>

```bash
# Windows (PowerShell 7+ — build.ps1 declares `#Requires -Version 7` and will refuse
# to run under the Windows PowerShell 5.1 that ships with Windows; use `pwsh`)
.\build.ps1 build            # build skill package structure
.\build.ps1 build-combined   # build single-file skill with inlined references
.\build.ps1 package          # create zip package
.\build.ps1 package-combined # single-file skill in dist/
.\build.ps1 package-tar      # tarball package
.\build.ps1 validate         # validate skill structure
.\build.ps1 lint             # check script syntax
.\build.ps1 test             # run tests (lint + round-trip)
.\build.ps1 clean            # remove build artifacts
.\build.ps1 list             # show package contents
.\build.ps1 sync-skill       # opt-in: deploy repo source to the installed skill (writes to $HOME)
.\build.ps1 help             # show available commands

# Unix / Linux / macOS
make build
make build-combined
make package                 # default
make package-combined
make package-tar
make validate
make lint
make test
make clean
make list
make sync-skill              # opt-in: deploy repo source to the installed skill (writes to $HOME)
make help
```

</details>

<details>
<summary><strong>Validation checklist before submitting changes</strong></summary>

- [ ] `make validate` (or `.\build.ps1 validate`) passes
- [ ] `node --test src/scripts/*.test.mjs` passes (0 failing; the total is the tests badge / `TEST_COUNT`) and `node src/scripts/check-test-count.mjs` exits 0
- [ ] `src/SKILL.md` has `name:` and `description:` in YAML frontmatter
- [ ] All cross-references in `src/SKILL.md` point to existing files in `src/references/`
- [ ] State machine diagram matches transition rules table
- [ ] Plan directory structure in `src/SKILL.md` matches `bootstrap.mjs` output
- [ ] Agent definitions in `src/agents/` have `name:`, `description:`, `tools:` in YAML frontmatter
- [ ] File Ownership Model table matches agent tool permissions

</details>

---

## Project Structure

<details>
<summary><strong>The full file tree</strong></summary>

```
iterative-planner/
├── README.md                       # this file
├── CLAUDE.md                       # AI assistant guidance for contributors
├── CHANGELOG.md                    # version history
├── LICENSE                         # Apache License 2.0
├── VERSION                         # single source of truth for version number
├── TEST_COUNT                      # live passed plus skipped test total, checked by make test
├── Makefile                        # Unix/Linux/macOS build
├── build.ps1                       # Windows PowerShell build
├── .github/
│   └── workflows/
│       └── ci.yml                  # CI runs make validate and make test; a second job runs build.ps1 validate and test under pwsh
└── src/
    ├── SKILL.md                    # core protocol — the complete skill specification
    ├── commands/
    │   └── ip-dashboard.md         # the /ip-dashboard slash command (installed to ~/.claude/commands/)
    ├── agents/                     # sub-agent definitions (optional, install to ~/.claude/agents/)
    │   ├── ip-orchestrator.md      # state machine owner, spawns all other agents
    │   ├── ip-explorer.md          # codebase-first research, with web fallback (EXPLORE)
    │   ├── ip-plan-writer.md       # plan generation (PLAN)
    │   ├── ip-executor.md          # code execution (EXECUTE)
    │   ├── ip-verifier.md          # verification checks (REFLECT)
    │   ├── ip-reviewer.md          # adversarial review (REFLECT, iteration ≥ 2 by default; earlier by orchestrator choice)
    │   ├── ip-boyscout.md          # read-only hygiene sweep (REFLECT, once the work looks close-ready)
    │   └── ip-archivist.md         # CLOSE housekeeping
    ├── scripts/
    │   ├── bootstrap.mjs           # plan directory lifecycle (Node.js 18+)
    │   ├── bootstrap.test.mjs      # bootstrap test suite (node:test)
    │   ├── validate-plan.mjs       # protocol compliance validator (+ `--pre-step` gate, exit 2)
    │   ├── validate-plan.test.mjs  # validator test suite
    │   ├── blast-radius.mjs        # deterministic per-file blast-radius scorer (spawnSync argv — no shell)
    │   ├── blast-radius.test.mjs   # blast-radius test suite (node:test)
    │   ├── check-doc-parity.mjs    # README<->SKILL.md File Ownership parity gate: keys + owner-cell text + anti-vacuity key floor (run via make validate)
    │   ├── check-doc-parity.test.mjs # doc-parity test suite (node:test)
    │   ├── check-readme-parity.mjs         # README version badge and test count parity gate (used by make/build.ps1 validate; Node.js 18+)
    │   ├── check-readme-parity.test.mjs    # Test suite (node:test)
    │   ├── check-changelog-parity.mjs      # CHANGELOG.md top-entry version and VERSION file parity gate (run via make validate)
    │   ├── check-changelog-parity.test.mjs # Test suite (node:test)
    │   ├── check-test-count.mjs    # TEST_COUNT vs live `node --test` passed plus skipped gate (run via make test)
    │   ├── check-test-count.test.mjs # check-test-count test suite (node:test)
    │   ├── check-agent-wiring.mjs  # prose-layer gate: script paths, reference citations, section pointers, anti-vacuity scan floor (run via make validate)
    │   ├── check-agent-wiring.test.mjs # agent-wiring test suite (node:test)
    │   ├── check-template-parity.mjs # byte-parity gate: bootstrap.mjs's PLAN_TEMPLATES vs file-formats.md's `<!-- SKELETON:* -->` regions (run via make validate)
    │   ├── check-template-parity.test.mjs # template-parity test suite (node:test)
    │   ├── check-register.mjs      # register-density ratchet gate (run via make validate)
    │   ├── check-register.test.mjs # register test suite (node:test)
    │   ├── register-baseline.json  # per-file jargon-density ceilings consumed by check-register.mjs
    │   ├── scar-scan.mjs           # hygiene scanner: five sweep categories, inherited vs introduced partition (run by ip-boyscout, reports rather than gates)
    │   ├── scar-scan.test.mjs      # scar-scan test suite (node:test)
    │   ├── squash-plan.mjs         # opt-in squash of a closed plan's commits into one, run at CLOSE only after the user says yes
    │   ├── squash-plan.test.mjs    # squash-plan test suite (node:test, temp git repos)
    │   ├── schema.mjs              # CHANGELOG_SPEC — the one declarative definition of the changelog's field shapes (used by validate-plan.mjs)
    │   ├── schema.test.mjs         # schema test suite (node:test)
    │   ├── emit-state.mjs          # per-state rule router; emits scripts/modules/state-<s>.md on demand
    │   ├── emit-state.test.mjs     # emit-state test suite (node:test)
    │   ├── emit-template.mjs       # per-template slicer; emits one plan-file template from references/file-formats.md via --name <slug>
    │   ├── emit-template.test.mjs  # emit-template test suite (node:test)
    │   ├── dashboard.mjs           # read-only HTML view of plans/ for people, live with --watch; optional token usage from Claude Code's logs
    │   ├── dashboard.test.mjs      # dashboard test suite (node:test)
    │   ├── session-title.mjs       # optional hook helper: prints a session title for the active plan; opt-in, read-only
    │   ├── session-title.test.mjs  # session-title test suite (node:test)
    │   ├── shared.mjs              # shared helpers (field extraction, changelog field split, compression markers, id grammars)
    │   ├── shared.test.mjs         # shared test suite (node:test)
    │   └── modules/                # verbatim per-state rule bodies (EXPLORE/PLAN/EXECUTE/REFLECT/PIVOT), emitted on demand
    └── references/
        ├── blast-radius.md         # tiers, signals, scoring formula for the per-edit ledger
        ├── code-hygiene.md         # change manifests, revert procedures, cleanup rules
        ├── complexity-control.md   # anti-complexity protocol and forbidden patterns
        ├── convergence-metrics.md  # convergence score, momentum tracker, iteration health
        ├── decision-anchoring.md   # when and how to anchor decisions in code (plan-qualified)
        ├── file-formats.md         # templates for every plan directory file + Presentation Contracts
        ├── planning-rigor.md       # assumptions, pre-mortem, falsification, root cause, decomposition
        ├── python-software.md      # software-engineering caveat, any language incl. Python (conditional)
        └── root-cause-analysis.md  # 5 Whys, fishbone, opt-in fault tree, Cynefin selector (extends planning-rigor.md)
```

</details>

For the complete protocol specification, see [`src/SKILL.md`](src/SKILL.md).

---

## Sponsored by

This project is sponsored by **[Electi Consulting](https://www.electiconsulting.com)**, a technology consultancy specializing in AI, blockchain, cryptography, and data science. Founded in 2017, headquartered in Limassol, Cyprus, with a London presence. Clients include the European Central Bank, US Navy, and Cyprus Securities and Exchange Commission.

---

## License

[Apache License 2.0](LICENSE)
