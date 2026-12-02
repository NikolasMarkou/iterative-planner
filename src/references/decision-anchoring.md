# Decision Anchoring Reference

Code from failed iterations carries invisible context. Without anchors → someone "fixes" a deliberate choice back to known-broken.

## When to Anchor

Add `# DECISION <plan-id>/D-NNN` when ANY apply:

- Code implements approach chosen **after a prior approach failed**
- Implementation is **non-obvious** ("why not do X instead?")
- Simpler-looking alternative was **deliberately rejected**
- Code works around a **framework/library/dependency constraint**
- **3-strike** forced a different approach

## Format

Anchors carry the originating plan's directory name as a prefix on the decision ID. This makes anchors globally unambiguous and resolvable even after `plans/DECISIONS.md` sliding-window trim drops the originating plan section.

**Canonical form**: `# DECISION <plan-id>/D-NNN`

```python
# DECISION <plan-id>/D-NNN: Using stateless tokens instead of dual-write.
# Dual-write doubled Redis memory due to 30-day TTLs (see <plan-id> D-NNN).
# Do NOT switch back to session-store-based approach without addressing memory growth.
def create_token(user):
    ...
```

```ruby
# DECISION <plan-id>/D-NNN: Calling Redis directly, not through SessionStore.
# SessionStore#find deserializes into cookie format, which breaks token flow.
# Three attempts to adapt SessionStore failed (see decisions.md D-NNN).
def authenticate!(request)
  token = Redis.current.get("token:#{extract_token(request)}")
  ...
end
```

Short. Reference decision ID from the named plan's `decisions.md`. Enough to stop blind changes + pointer to full story.

### Bare anchors (legacy, deprecated)

Pre-v2.14.0 anchors lacking the plan-id prefix:

```python
# DECISION D-NNN: <legacy form, predates plan-id qualification>
```

The validator accepts bare anchors but emits `WARN [anchor-unqualified]` to nudge migration. Resolution falls back to the active plan's `decisions.md`. New anchors MUST be qualified.

## Rules

- One comment block per decision, at point of impact.
- Reference qualified decision ID (`<plan-id>/D-NNN`). Full story in that plan's `decisions.md`.
- State what NOT to do and why (prevent regression, not explain implementation).
- Strip anchors for reverted code.
- Don't anchor trivial choices.
- Plan-id = active plan's directory name at anchor placement time (e.g. `plan-2026-05-07T091743-7556fb98`); does not change if anchor is moved. Anchors written before v2.36.0 carry a **legacy** directory name (`plan_2026-05-07_7556fb98`); they stay valid and scannable forever — see § Plan-id Grammar below.

## Formal Grammar

The validator and any tooling MUST recognize anchors via these regex patterns. For the hash, slash, and SQL styles the leading comment marker is language-driven (extension dispatch) and forms part of the match. **The block-comment scan is the exception**: its inner match carries **no comment-marker prefix**, so there the `DECISION` token is recognized anywhere inside a `/* … */` block, not adjacent to the opener (see the Block-comment row and the note beneath the table). The token sequence after the marker is `DECISION`, an optional plan-id prefix `<plan-id>/`, then `D-` followed by three or more digits, optionally followed by ` [STALE]`, then either end-of-line, whitespace, or `:`.

### Plan-id Grammar — one write grammar, one read union

`<plan-id>` below is a **placeholder**, not a literal: it stands for the plan-id **read union**, which is the only grammar an anchor scanner may use.

| | Shape | Used for |
|---|---|---|
| **Write** (current, v2.36.0+) | `plan-YYYY-MM-DDTHHMMSS-XXXXXXXX` (UTC, colon-free, 8 lowercase-hex tail) | The **only** shape bootstrap generates. Every new anchor carries it. |
| **Legacy** (pre-v2.36.0) | `plan_YYYY-MM-DD_XXXXXXXX` | Never generated again. Still on disk, and still stamped into committed anchors. |
| **Read union** = write \| legacy | non-capturing `(?: … \| … )` | What **every** scanner, validator, and `retire` invocation matches against. |

Anchors written from v2.36.0 on carry the new-format id; **legacy-qualified anchors remain valid, scannable, and resolvable indefinitely**. A scanner that narrows to the write grammar alone does not turn legacy anchors into loud orphans — it makes them match *nothing at all*, silently deleting still-binding decisions from the audit net. Widen, never narrow.

The union **must be non-capturing**. It is interpolated into the anchor regexes below, whose consumers read capture groups by *index*; a capture group inside the plan-id shifts them and mis-parses every anchor in the repo.

**Single source of truth**: the executable definitions live in `src/scripts/shared.mjs` (`PLAN_ID_PATTERN`, `LEGACY_PLAN_ID_PATTERN`, `ANY_PLAN_ID_PATTERN`) and **nowhere else**. Do not re-declare a plan-id regex in a scanner, a test, or a doc — read it from there.

> **The commit tag is NOT the anchor prefix.** They differ by one segment: the EXECUTE commit tag drops `THHMMSS` (dir `plan-YYYY-MM-DDTHHMMSS-XXXXXXXX` → tag `plan-YYYY-MM-DD-XXXXXXXX`). An anchor takes the **full directory name**, `THHMMSS` included. Pasting the commit tag into an anchor produces a prefix that matches *no* anchor regex — the anchor becomes invisible rather than orphaned, so nothing errors. `validate-plan.mjs` reports these as `WARN [anchor-badprefix]`; that WARN means the anchor is currently outside the audit net entirely, not that it is merely untidy.

| Style | Comment marker | Regex (anchor first line) |
|---|---|---|
| Hash-comment (Python, Ruby) | `#` | `^\s*#\s+DECISION\s+(?:<plan-id>\/)?D-\d{3,}(?!\d)(\s+\[STALE\])?(:|\s|$)` |
| Slash-comment (JS, TS, Go, Rust, C, C++, Java, Kotlin) | `//` | `^\s*//\s+DECISION\s+(?:<plan-id>\/)?D-\d{3,}(?!\d)(\s+\[STALE\])?(:|\s|$)` |
| Block-comment (`BLOCK_COMMENT_EXTS` only — the 19 slash-comment extensions) — **two-stage; see note below** | `/* */` | outer delimiter-pair scan `/\*([\s\S]*?)\*/`, then a **marker-less** inner match `DECISION\s+(?:<plan-id>\/)?D-NNN(\s+\[STALE\])?` applied to the block body |
| HTML / Markdown — **two-stage; see note below** | `<!-- -->` | outer delimiter-pair scan `<!--([\s\S]*?)-->`, then a **marker-less** inner match `DECISION\s+(?:<plan-id>\/)?D-NNN(\s+\[STALE\])?` applied to the comment body |
| SQL | `--` | `^\s*--\s+DECISION\s+(?:<plan-id>\/)?D-\d{3,}(?!\d)(\s+\[STALE\])?(:|\s|$)` |

The plan-id prefix is an **optional non-capturing group** in each regex — `(?:<plan-id>\/)?`, with `<plan-id>` expanded to the read union above. Captured groups (in order): plan-id (if present, captured separately for resolution), STALE marker. Implementations may capture either or both as named groups.

**The Block-comment row is two-stage and marker-less.** The scanner first locates a `/* … */` delimiter pair with the outer scan, then applies the inner regex — which has **no `/*` prefix** — to the block body. An anchor therefore matches **anywhere inside the block**, not only immediately after the opener: a comment of the shape `/* foo DECISION <plan-id>/D-NNN bar */` is an anchor even though `DECISION` sits mid-block. This is why a comment that merely *quotes* a block-comment example, in any scanned C-family file, is read as a real anchor — the mandatory placeholder-id rule below exists for exactly this reason.

**The Block, HTML and line-marker rows are mutually exclusive by file extension.** Every scanned extension falls in exactly one of three classes — block-scanned (`BLOCK_COMMENT_EXTS`), HTML-style, or line-marker-only — and that partition is exhaustive, pinned by a test that turns the build red naming any member of `ANCHOR_SOURCE_EXTS` left unclassified. The block scan is gated off for `HTML_STYLE_EXTS` (`.md`, `.markdown`, `.mdx`, `.html`, `.htm` — of these, only `.md` is also in `ANCHOR_SOURCE_EXTS`, so only `.md` files ever reach any scan; the constant names the others so the gate stays correct if they are ever added to the scanned set); in those files the only recognized form is the `<!-- DECISION … -->` HTML comment. The five styles are no longer peers applied uniformly to every file — a given file receives the block scan, or the HTML scan, or neither, never two of them.

**Extension matrix** — validator dispatches by file extension. The rows below are exactly the 33 members of `ANCHOR_SOURCE_EXTS` (v2.57.6 grew this from 17 by adding the union of `findAnchorsInFile`'s own hash-style and slash-style per-family lists — extensions the scanner already knew how to parse but the collection-side allowlist had never grown to include), the one authoritative collection set — defined identically in `src/scripts/validate-plan.mjs` (`walkSourceFiles`) and `src/scripts/bootstrap.mjs` (`retire`). No other extension is ever collected:

| Extensions | Marker style |
|---|---|
| `.py .rb` | Hash only |
| `.js .ts .tsx .mjs .cjs .go .rs .c .h .cpp .hpp .java .kt` | Slash and Block |
| `.md` | HTML (the sole recognized form in Markdown — see the v2.32.0 section below) |
| `.sql` | Double-dash only |
| `.sh .bash .zsh .yml .yaml .toml .r .pl .pm .tf` | Hash only (added v2.57.6) |
| `.jsx .cc .swift .scala .cs .php` | Slash and Block (added v2.57.6) |

"Block" appears only in the two slash rows, because the block scan is gated by an **allowlist** — `BLOCK_COMMENT_EXTS` in `src/scripts/shared.mjs`, the 19 extensions whose grammar actually has `/* … */` — and both consumers (the validator's `findAnchorsInFile` and `retire`'s stamper) import that one set. Before D-032 the gate was the COMPLEMENT of the HTML-style set — every scanned extension except `.md` — which ran the scan on 13 languages where `/*` opens nothing: a shell script with `build/*` on one line and `src/*/lib` on another opened a span across the anchor between them, so the validator reported that anchor twice while `retire` stamped it once. Write anchors in the file's native comment style: in a hash or `--` file that is the only form either tool sees.

**Disclosed hole.** `.tf` and `.sql` do have real `/* … */` comments, and they are deliberately outside the allowlist. An anchor written in their native `#` / `--` style is scanned normally; one written inside a `/* … */` comment is invisible to the validator *and* to `retire`. That is a chosen trade, not an oversight (both tools stay in lockstep — nothing is stamped that is not reported), and it is pinned by a test.

**Not scanned — anchors in these files are ghosts.** Every extension outside the 33 above. This still includes `.css .scss .less` (block-style) and `.html .htm .mdx .vue .svelte` (HTML-style) — `findAnchorsInFile` has no per-family handling for any of these regardless of the v2.57.6 growth, so they remain genuinely unscanned, not merely uncollected. (Earlier revisions of this matrix also listed `.sh .bash .zsh .yml .yaml .toml .r .pl .pm .tf` and `.jsx .cc .swift .scala .cs .php` here; those are now scanned — see the table above — and are no longer ghosts.) File collection has always been by `ANCHOR_SOURCE_EXTS` membership, so an anchor in any of the extensions still listed here is invisible to the validator's anchor audit and un-stampable by `bootstrap.mjs retire` — exactly the ghost condition of the extension-less case below. Do not place anchors there; use the plain-comment-plus-**Reasoning**-pointer fallback described below.

**Extension-less files (e.g. `Makefile`) are NOT scanned.** File collection is by `extname()` membership in `ANCHOR_SOURCE_EXTS` (`src/scripts/validate-plan.mjs` `walkSourceFiles`); an extension-less file yields `""` and `.mk` is not in the set, so no tool — neither the validator's anchor audit nor `bootstrap.mjs retire`'s `[STALE]` stamper — can ever see an anchor there. An anchor in a Makefile is a ghost: unindexed forever, un-stampable at retire, worse than no anchor. Do not place anchors in such files; use a plain (non-`DECISION`-grammar) comment plus file:line pointers in prose at the end of the decision entry's **Reasoning** line instead (not in **Anchor-Refs**, which is reserved for real, scannable anchors).

### Markdown and HTML (implemented in v2.32.0)

`.md` is inside the scanned-extension set (`ANCHOR_SOURCE_EXTS`) of **both** `src/scripts/validate-plan.mjs` and `src/scripts/bootstrap.mjs retire`. Before v2.32.0 the HTML / Markdown row of the grammar table above described a form that no tool implemented; Markdown was a blind spot in which an orphan anchor could sit indefinitely, invisible to the validator and unreachable by `retire`. Three consequences:

- **Only the HTML-comment form is recognized in Markdown, and it is scanned two-stage (since v2.32.0).** An anchor in a `.md` file is a `DECISION … D-NNN` token appearing **anywhere inside a well-formed `<!-- … -->` comment span** — the same marker-less, two-stage model the block-comment scan uses for `/* … */`. The token need **not** be adjacent to the `<!--` opener, and a single comment may hold more than one anchor: **every** anchor in the span is found (before v2.32.0 the single-pass matcher stopped at the first). An **unclosed** `<!-- DECISION …` with no closing `-->` is an anchor to **neither** the validator nor `bootstrap.mjs retire` — the two tools agree it is not a valid anchor. Nothing else in a `.md` file is an anchor. A `#`- or `//`-style example inside a fenced code block — such as the Python and Ruby snippets under § Format above — is prose, not an anchor: the hash, slash, and SQL scans are extension-gated, and `.md` appears in none of their extension lists.
- **The block-comment scan is gated off for HTML-style extensions** (`.md`, `.markdown`, `.mdx`, `.html`, `.htm`, via `HTML_STYLE_EXTS`). Block-comment delimiters occur as ordinary prose in Markdown, and that scan's inner regex has no comment-marker prefix — see the placeholder-id rule below.
- **`retire` stamps exactly what the validator scans.** `bootstrap.mjs cmdRetire` selects an HTML-scoped matcher for `.md`, so bare-prose `DECISION <plan-id>/D-NNN` text in Markdown is left untouched by the irreversible `[STALE]` rewrite.

## Writing About Anchors — Placeholder Ids Are Mandatory

> **Rule.** Documentation examples of anchors — in Markdown **or** in source comments — MUST use placeholder ids (`<plan-id>`, `D-NNN`). A concrete plan-id in **either** grammar, followed by `/D-` and three or more digits — or a bare `D-` followed by three or more digits — inside a scanned comment becomes a **real, reportable anchor**.

This rule is **not Markdown-specific**. It holds for every extension in `ANCHOR_SOURCE_EXTS`.

**Why.** The block-comment scan's inner regex carries **no comment-marker prefix**: it matches the bare `DECISION` + id token sequence anywhere inside a block comment. A comment that *quotes* a block-comment example is therefore indistinguishable from the example itself.

The canonical instance is `CHANGELOG.md:331` — the release note describing a previous fix to this very scanner, which quotes an illustrative block comment holding two bare three-digit decision ids, purely as prose about the bug being fixed. Before the HTML-extension gate landed, adding `.md` to the scanned set turned that line into an immediate `ERROR [anchor-orphan]` plus two `WARN [anchor-unqualified]`, exit 1: the repository failing its own gate on a sentence about the gate.

The hazard is **not** confined to Markdown. The same trap fired inside `src/scripts/validate-plan.mjs` — a `.mjs` file, where the block scan correctly still runs — when a `NOTE:` comment reproduced that snippet verbatim. Describe block-comment delimiters in prose; do not reproduce a delimiter pair around a concrete id.

Placeholder examples are inert **by construction**, not by exclusion list: `<plan-id>` fails **both** halves of the read union (the date digits and the hex tail are letters), and `D-NNN` fails `D-\d{3,}`. Neither can ever be reported. The same holds for the shape placeholders `plan-YYYY-MM-DDTHHMMSS-XXXXXXXX` and `plan_YYYY-MM-DD_XXXXXXXX` used throughout this file.

## Multi-line Anchors

Anchors may span multiple comment lines for longer rationale. Rules:

- The qualified `<plan-id>/D-NNN` identifier MUST appear on the **first** line.
- Subsequent comment lines extend the rationale until the first non-comment line or blank line.
- One block per decision. Multiple decisions at the same location → multiple blocks, each with its own first line.

## `[STALE]` Marker

When code is reverted but the anchor cannot be removed in the same pass (e.g. during PIVOT triage when scope is being narrowed before commit), mark the anchor as `[STALE]`:

```python
# DECISION <plan-id>/D-NNN [STALE]: Reverted during PIVOT to approach C — see decisions.md D-NNN.
```

- STALE anchors signal "this anchor's referenced code path no longer applies but the marker is preserved temporarily for traceability."
- All STALE anchors SHOULD be removed before CLOSE. The CLOSE audit flags them so the agent can decide: remove (preferred), keep with explicit rationale in `summary.md` Decision Anchors Registry, or convert to a non-STALE anchor referencing a fresh decision entry.
- The validator emits WARN (not ERROR) for STALE orphans (STALE anchor with no backing entry) — plain (non-STALE) orphans remain ERROR. WARN is non-blocking; the agent owns the disposition.

## Expiration Handling

Anchors are permanent in code. Backing context lives in per-plan `decisions.md` + consolidated `plans/DECISIONS.md` (sliding-window trimmed to 25 plans), and — for anchored decisions of closed plans — in the committed `plans/ANCHORS.md` manifest. Plan-qualified anchors close the historical orphan gap.

Resolver order:

| # | Source | Note |
|---|---|---|
| 1 | `plans/<plan-id>/decisions.md` | source of truth, never trimmed — but inside the plans directory |
| 2 | `plans/DECISIONS.md ## <plan-id>` | if within sliding window — also inside the plans directory |
| 3 | `plans/ANCHORS.md` | **the durable tier**: committed, append-only, one line per anchored decision, written at CLOSE by ip-archivist |
| 4 | `summary.md ## Decision Anchors Registry` | plan-directory-local; a copy for human readers, not consulted by the validator |

Tiers 1, 2, and 4 all live inside the plans directory, which bootstrap tells git to ignore in every project — so being on disk is not the same as being durable, and none of them survives a fresh clone or a cleaned working copy. Tier 3 is the one that does: `plans/ANCHORS.md` is committed (bootstrap writes the plans glob plus a negation line for it), so an anchor whose plan directory is gone still resolves. A plan directory is deleted routinely, not rarely.

**Migration**: bare `D-NNN` anchors (pre-v2.14.0) lack prefix → validator `WARN [anchor-unqualified]`, resolved against active plan's `decisions.md`. New anchors MUST be qualified.

## Audit at CLOSE

Before `summary.md`: scan `decisions.md` for failed alternatives / 3-strike pivots. Verify corresponding code has anchor comments with the active plan-id prefix. Plan directory is ephemeral — anchors in code outlive it, and only the committed `plans/ANCHORS.md` line outlives it with them.

In `summary.md`:
- List files with anchors and which qualified `<plan-id>/D-NNN` they reference.
- Maintain the `## Decision Anchors Registry` block for critical-path anchors. It is a reader's index, not a survival mechanism: `summary.md` sits inside the plan directory, so it goes when the directory goes. What survives the directory is the `plans/ANCHORS.md` line ip-archivist appends at CLOSE.
