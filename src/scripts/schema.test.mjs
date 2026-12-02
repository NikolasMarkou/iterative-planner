// Tests for schema.mjs — the declarative definition of the changelog's field shapes.
//
// C10 IS THE BAR: "schema.mjs rejects every field-shape violation the 6 deleted regexes rejected."
// The named failure mode of this module is a spec that is quietly MORE PERMISSIVE than the six
// hand-maintained regexes it replaces — such a spec passes every test you write for it and
// silently destroys validation the repo already had. So the bulk of this file is not "does a good
// value pass" but a case-by-case PORT of what each old regex REJECTED:
//
//   TS     /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
//   STEP   /^iter-\d+\/step-\d+$/
//   COMMIT /^([0-9a-f]{7,40}|uncommitted)$/
//   OP     /^(CREATE\(\+\d+\)|EDIT\(\+\d+,-\d+\)|DELETE\(-\d+\)|RENAME\([^→]+→[^)]+\)|REVERT\([^)]+\))$/
//   RADIUS /^(radius:(LOW|MED|HIGH)\(-?\d+\)|radius:UNKNOWN\([^)]+\))$/
//   DREF   /^(D-\d{3,}(?!\d)|-)$/
//   plus the two inline field checks: path (non-empty, no "|") and reason (non-empty).
//
// One field has since been WIDENED on purpose: STEP now also accepts a `.K` sub-step suffix
// (`iter-1/step-9.1`), a bounded superset added in v2.58.0. Everything the old STEP regex rejected
// is still rejected — including `iter-1/completion-fix`, the value that forced the widening.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { validateElement, entryFromFields, CHANGELOG_SPEC, DREF_RE } from "./schema.mjs";
import { DECISION_ID_NUM_PATTERN } from "./shared.mjs";

// --- fixtures ---------------------------------------------------------------

const GOOD_ENTRY = {
  ts: "2026-07-14T05:49:13Z",
  step: "iter-1/step-6",
  commit: "3bdcd6c",
  path: "src/scripts/shared.mjs",
  op: "EDIT(+81,-0)",
  radius: "radius:MED(3)",
  dref: "D-005",
  reason: "hoist the id grammars into shared.mjs",
};

const el = (name, attrs = {}, children = []) => ({ type: "element", name, attrs, children });
const entry = (over = {}) => el("entry", { ...GOOD_ENTRY, ...over });
const changelog = (children) => el("changelog", {}, children);
const check = (children) => validateElement(changelog(children), CHANGELOG_SPEC, "<changelog>");
const checkEntry = (over) => check([entry(over)]);

/** Assert an entry attribute value is REJECTED, and that the finding names that attribute. */
function rejects(attr, value, label = value) {
  const issues = checkEntry({ [attr]: value });
  assert.ok(issues.length > 0, `expected "${label}" to be rejected for ${attr}, but it passed`);
  assert.ok(
    issues.some((i) => i.message.includes(`"${attr}"`)),
    `expected an issue naming attribute "${attr}", got: ${issues.map((i) => i.message).join(" ;; ")}`,
  );
  for (const i of issues) {
    assert.equal(i.severity, "WARN");
    assert.equal(i.check, "changelog-malformed");
  }
}

/** Assert an entry attribute value is ACCEPTED (the whole doc is clean). */
function accepts(attr, value, label = value) {
  const issues = checkEntry({ [attr]: value });
  assert.deepEqual(issues, [], `expected "${label}" to be accepted for ${attr}`);
}

// --- happy path -------------------------------------------------------------

test("a valid changelog doc produces zero issues", () => {
  assert.deepEqual(check([entry(), entry({ dref: "-" })]), []);
});

test("an empty changelog (root only, no entries) is valid — entry is `*`", () => {
  assert.deepEqual(check([]), []);
});

test("a full changelog with every element kind is valid", () => {
  const issues = check([
    entry(),
    { type: "comment", value: " a comment is ignored " },
    el("raw", { line: "12" }, [{ type: "text", value: "a line that never parsed | cleanly" }]),
    entry({ dref: "-" }),
  ]);
  assert.deepEqual(issues, []);
});

test("CHANGELOG_SPEC declares only the two reachable elements — entry and raw", () => {
  // The compressor's output never reaches this spec: validate-plan.mjs skips the
  // `<!-- entries-at-compress -->` comment and the inline `- (compressed: ...)` summary lines by
  // string prefix before building a node. The v2.33.0 `compressed` / `compressed-summary`
  // declarations were therefore unreachable and were DELETED in v2.57.7, not extended. This test
  // is the ratchet: re-adding an unconstructable element turns it red.
  assert.deepEqual(Object.keys(CHANGELOG_SPEC.elements).sort(), ["changelog", "entry", "raw"]);
  assert.deepEqual(CHANGELOG_SPEC.elements.changelog.children, { entry: "*", raw: "*" });
});

test("issues carry the published tier and slug (WARN / changelog-malformed) — advisory contract", () => {
  const issues = checkEntry({ ts: "nope" });
  assert.equal(issues[0].severity, "WARN");
  assert.equal(issues[0].check, "changelog-malformed");
});

test("issue messages locate the offending element by index", () => {
  const issues = check([entry(), entry({ commit: "ZZZ" })]);
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /<changelog>\/<entry>\[2\]/);
});

// --- field 1: ts (former TS regex) ------------------------------------------

test("ts: valid ISO-8601 UTC second-precision timestamp passes", () => {
  accepts("ts", "2026-07-14T05:49:13Z");
  accepts("ts", "1999-12-31T23:59:59Z");
});

test("ts: every shape the TS regex rejected is still rejected", () => {
  rejects("ts", "2026-07-14 05:49:13Z", "space instead of T");
  rejects("ts", "2026-07-14T05:49:13", "missing Z");
  rejects("ts", "2026-07-14T05:49Z", "no seconds");
  rejects("ts", "2026-07-14T05:49:13.123Z", "millisecond precision");
  rejects("ts", "2026-07-14T05:49:13+02:00", "offset instead of Z");
  rejects("ts", "26-07-14T05:49:13Z", "2-digit year");
  rejects("ts", "2026-7-14T05:49:13Z", "unpadded month");
  rejects("ts", "2026-07-14", "date only");
  rejects("ts", "not-a-date");
  rejects("ts", "", "empty");
  rejects("ts", " 2026-07-14T05:49:13Z", "leading space");
  rejects("ts", "2026-07-14T05:49:13Z ", "trailing space");
});

test("ts: iso-datetime is STRICTLY STRONGER than the old regex — calendar-impossible dates fail", () => {
  // The old TS regex was shape-only: it accepted 2026-13-45T99:99:99Z. This is a deliberate
  // tightening, never a loosening. Documented so a future reader does not "restore parity".
  rejects("ts", "2026-13-01T00:00:00Z", "month 13");
  rejects("ts", "2026-02-30T00:00:00Z", "Feb 30");
  rejects("ts", "2026-07-14T25:00:00Z", "hour 25");
});

// --- field 2: step (former STEP regex) --------------------------------------

test("step: valid iter-N/step-M passes, including multi-digit", () => {
  accepts("step", "iter-1/step-1");
  accepts("step", "iter-12/step-345");
});

test("step: every shape the STEP regex rejected is still rejected", () => {
  rejects("step", "iter1/step2", "missing hyphens");
  rejects("step", "iter-1/step-", "missing step number");
  rejects("step", "iter-/step-1", "missing iter number");
  rejects("step", "step-1", "no iter part");
  rejects("step", "iter-1", "no step part");
  rejects("step", "iter-a/step-1", "non-numeric iter");
  rejects("step", "iter-1/step-b", "non-numeric step");
  rejects("step", "iter-1/step-1x", "trailing junk");
  rejects("step", "xiter-1/step-1", "leading junk");
  rejects("step", "iter-1\\step-1", "backslash separator");
  rejects("step", "", "empty");
});

// --- field 2, continued: the v2.58.0 `.K` sub-step widening --------------------
//
// A completion fix runs REFLECT -> EXECUTE without raising the iteration, so it has no NEW step
// number of its own. It is recorded as a sub-step of the step it remediates: a fix to step 9 in
// iteration 1 is `iter-1/step-9.1`. The tests below pin BOTH halves of that: the new shape is
// accepted, and the widening is a strict, bounded superset rather than a slide toward free text.

test("step: the `.K` sub-step suffix is accepted — a completion fix on step M is step-M.K", () => {
  accepts("step", "iter-1/step-9.1");
  accepts("step", "iter-12/step-3.10");
});

test("step: the widening is a STRICT SUPERSET of the pre-widening grammar", () => {
  // Checked against the OLD pattern itself, not against a hand-copied list of favourites: for a
  // spread of iter/step numbers, anything the pre-widening regex accepted must still be accepted,
  // and nothing it rejected may have become acceptable except via the `.K` suffix.
  const OLD_STEP_RE = /^iter-\d+\/step-\d+$/;
  for (const iter of ["0", "1", "9", "12", "100"]) {
    for (const step of ["0", "1", "7", "345", "1000"]) {
      const v = `iter-${iter}/step-${step}`;
      assert.ok(OLD_STEP_RE.test(v), `fixture "${v}" is not in the old grammar — bad fixture`);
      accepts("step", v);
      accepts("step", `${v}.1`, `${v}.1 (sub-step form)`);
    }
  }
});

test("step: the widening is BOUNDED — the free-text forms it was NOT allowed to admit still reject", () => {
  // `iter-1/completion-fix` is the important one: it is the value two plans in this repo actually
  // wrote, producing a batch of WARN [changelog-malformed] lines. Widening the grammar to admit a
  // sub-step must not admit it. Deleting any of these rejections is the loud, reviewable act the
  // module header describes.
  rejects("step", "iter-1/completion-fix", "the historical free-text value");
  rejects("step", "iter-1/step-9.", "trailing bare dot");
  rejects("step", "iter-1/step-9.1.2", "doubled sub-step");
  rejects("step", "iter-1/step-.1", "empty step number");
  rejects("step", "iter-1/step-9.x", "non-numeric sub-step");
  rejects("step", "iter-1/step-9.1x", "trailing junk after a sub-step");
});

// --- field 3: commit (former COMMIT regex) ----------------------------------

test("commit: 7..40 lowercase hex, or the literal `uncommitted`", () => {
  accepts("commit", "3bdcd6c");
  accepts("commit", "a".repeat(40));
  accepts("commit", "uncommitted");
});

test("commit: every shape the COMMIT regex rejected is still rejected", () => {
  rejects("commit", "3bdcd6", "6 chars — too short");
  rejects("commit", "a".repeat(41), "41 chars — too long");
  rejects("commit", "3BDCD6C", "uppercase hex");
  rejects("commit", "zzzzzzz", "non-hex letters");
  rejects("commit", "3bdcd6c ", "trailing space");
  rejects("commit", "UNCOMMITTED", "wrong case literal");
  rejects("commit", "uncommitted!", "literal with junk");
  rejects("commit", "", "empty");
});

// --- field 4: path (former inline `!path || path.includes("|")` check) ------

test("path: a normal repo-relative path passes", () => {
  accepts("path", "src/scripts/schema.mjs");
  accepts("path", "plans/plan_2026-07-14_79ee0f59/decisions.md");
});

test("path: every shape the inline path check rejected is still rejected", () => {
  rejects("path", "", "empty");
  rejects("path", "   ", "whitespace only");
  rejects("path", "src/a|b.mjs", "contains a pipe");
});

test("path: a newline is rejected — stricter than the old check, never weaker", () => {
  rejects("path", "src/a\nb.mjs", "contains a newline");
});

// --- field 5: op (former OP regex) ------------------------------------------

test("op: all five legal op forms pass", () => {
  accepts("op", "CREATE(+298)");
  accepts("op", "EDIT(+45,-12)");
  accepts("op", "DELETE(-30)");
  accepts("op", "RENAME(src/old.mjs→src/new.mjs)");
  accepts("op", "REVERT(src/foo.js)");
});

test("op: every shape the OP regex rejected is still rejected", () => {
  rejects("op", "EDIT(+1)", "EDIT without removed count");
  rejects("op", "EDIT(+1,-2)trailing", "trailing junk after a valid op");
  rejects("op", "CREATE(-1)", "CREATE with a negative count");
  rejects("op", "CREATE(+)", "CREATE with no number");
  rejects("op", "DELETE(+30)", "DELETE with a positive count");
  rejects("op", "MOVE(+1,-1)", "unknown op verb");
  rejects("op", "edit(+1,-2)", "lowercase verb");
  rejects("op", "RENAME(src/old.mjs->src/new.mjs)", "ASCII arrow instead of →");
  rejects("op", "REVERT()", "REVERT with an empty file");
  rejects("op", "EDIT", "verb with no LOC");
  rejects("op", "", "empty");
});

test("op: a closing paren inside a REVERT or RENAME file name is allowed, an empty or unclosed one is not", () => {
  accepts("op", "REVERT(app/(auth)/page.tsx)");
  accepts("op", "REVERT(src/foo(1).js)");
  accepts("op", "RENAME(app/b/x.js→app/(a)/x.js)");
  rejects("op", "REVERT()", "REVERT with an empty file");
  rejects("op", "RENAME(a→)", "RENAME with an empty target");
  rejects("op", "REVERT(x", "REVERT with no closing paren");
});

// --- field 6: radius (former RADIUS regex) ----------------------------------

test("radius: all four tiers pass, including a negative score and UNKNOWN(reason)", () => {
  accepts("radius", "radius:LOW(0)");
  accepts("radius", "radius:MED(3)");
  accepts("radius", "radius:HIGH(6)");
  accepts("radius", "radius:LOW(-1)");
  accepts("radius", "radius:UNKNOWN(script-missing)");
  accepts("radius", "radius:UNKNOWN(no-git)");
  // Parity, not taste: the old regex's UNKNOWN reason is `[^)]+`, so a digit is a legal reason.
  // Tightening it here would be a behavior change smuggled in under a refactor. It stays legal.
  accepts("radius", "radius:UNKNOWN(2)");
});

test("radius: every shape the RADIUS regex rejected is still rejected", () => {
  rejects("radius", "LOW(2)", "missing radius: prefix");
  rejects("radius", "radius:HUGE(2)", "unknown tier");
  rejects("radius", "radius:low(2)", "lowercase tier");
  rejects("radius", "radius:LOW(x)", "non-numeric score");
  rejects("radius", "radius:LOW()", "empty score");
  rejects("radius", "radius:LOW", "no score at all");
  rejects("radius", "radius:UNKNOWN()", "UNKNOWN with an empty reason");
  rejects("radius", "", "empty");
});

test("radius: the anchoring bug the grouped alternation fixed stays fixed", () => {
  // Without the outer group, ^ anchors only the first alternative and $ only the last, so these
  // two passed. They are the regression cases for that fix; they must never pass again.
  rejects("radius", "radius:LOW(2)trailing", "trailing junk after a scored tier");
  rejects("radius", "leadingradius:UNKNOWN(x)", "leading junk before UNKNOWN");
});

// --- field 7: dref (former DREF regex, built from DECISION_ID_NUM_PATTERN) --

test("dref: a padded decision id, a 4+ digit id, or a bare `-` passes", () => {
  accepts("dref", "D-001");
  accepts("dref", "D-005");
  accepts("dref", "D-1000");
  accepts("dref", "D-123456");
  accepts("dref", "-");
});

test("dref: every shape the DREF regex rejected is still rejected", () => {
  rejects("dref", "D-1", "under-padded (1 digit)");
  rejects("dref", "D-12", "under-padded (2 digits)");
  rejects("dref", "d-001", "lowercase D");
  rejects("dref", "D001", "missing hyphen");
  rejects("dref", "D-001x", "trailing junk");
  rejects("dref", "D-", "no digits");
  rejects("dref", "--", "double dash");
  rejects("dref", "none", "prose instead of a ref");
  rejects("dref", "", "empty");
});

test("dref is BUILT FROM the shared D-005 grammar — not a re-derived digit run", () => {
  // Re-deriving the digit run without D-005's trailing boundary is what corrupted source in
  // bootstrap retire. Assert the composition, not just the behavior: a copy-pasted pattern that
  // happens to behave the same today would pass a behavioral test and rot tomorrow.
  assert.equal(DECISION_ID_NUM_PATTERN, "\\d{3,}(?!\\d)");
  assert.ok(DREF_RE.source.includes(DECISION_ID_NUM_PATTERN), "DREF_RE must embed DECISION_ID_NUM_PATTERN verbatim");
  assert.ok(DREF_RE.test("D-1000"), "the boundary must not truncate D-1000 to D-100");
  assert.ok(!DREF_RE.test("D-100x"));
});

// --- field 8: reason (former inline non-empty check) + free-text -------------

test("reason: a normal one-clause reason passes", () => {
  accepts("reason", "wire executor changelog protocol");
});

test("reason: empty / whitespace-only is rejected, as the inline check did", () => {
  rejects("reason", "", "empty");
  rejects("reason", "   ", "whitespace only");
  rejects("reason", "\n", "newline only");
});

test("reason is free-text: pipes are accepted (the legacy escaping concession)", () => {
  accepts("reason", "fix race: a | b | c");
  accepts("reason", "a | b", "pipes");
});

test("reason is free-text: newlines and unicode arrows are accepted", () => {
  accepts("reason", "first line\nsecond line");
  accepts("reason", "rename src/old.mjs → src/new.mjs");
  accepts("reason", "suite 302 → 372, 0 failures\ttab too");
});

// --- structural: required / unknown / cardinality ---------------------------
//
// Two driver features — `?` cardinality and int min/max typing — are exercised against a SYNTHETIC
// spec, not CHANGELOG_SPEC. CHANGELOG_SPEC no longer declares an at-most-once child or an int
// field: the only ones it ever had (`compressed-summary` / `compressed`) were unreachable
// declarations deleted in v2.57.7. The driver still supports both, so both keep coverage here.
// Do NOT "restore" them to CHANGELOG_SPEC to get this coverage back from the real spec — that
// re-adds dead declarations to buy a test fixture.

const SYNTH_SPEC = {
  root: "doc",
  severity: "WARN",
  check: "changelog-malformed",
  elements: {
    doc: { attrs: {}, children: { header: "?", item: "*" } },
    header: {
      attrs: {
        count: { type: "int", required: true, min: 1 },
        from: { type: "regex", required: true, pattern: /^iter-\d+\/step-\d+$/ },
        files: { type: "int", required: true, min: 1, max: 99 },
      },
      children: {},
    },
    item: { attrs: {}, children: {} },
  },
};
const checkSynth = (children) => validateElement(el("doc", {}, children), SYNTH_SPEC, "<doc>");

test("missing required attribute is reported, one issue per missing field", () => {
  const bare = el("entry", { ts: GOOD_ENTRY.ts });
  const issues = check([bare]);
  for (const name of ["step", "commit", "path", "op", "radius", "dref", "reason"]) {
    assert.ok(
      issues.some((i) => i.message.includes(`missing required attribute "${name}"`)),
      `expected a missing-attribute issue for "${name}"`,
    );
  }
  assert.equal(issues.length, 7);
});

test("unknown attribute is reported", () => {
  const issues = checkEntry({ author: "claude" });
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /unknown attribute "author"/);
});

test("unknown element is reported", () => {
  const issues = check([el("note", {}, [])]);
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /unexpected child element <note>/);
});

test("wrong child cardinality is reported: a `?` child may appear at most once", () => {
  const header = () => el("header", { count: "1", from: "iter-1/step-1", files: "1" });
  assert.deepEqual(checkSynth([header()]), [], "one `?` child is legal");
  assert.deepEqual(checkSynth([]), [], "zero `?` children is legal");
  const issues = checkSynth([header(), header()]);
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /<header> may appear at most once \(found 2\)/);
});

test("text content in an element that forbids it is reported", () => {
  const issues = check([el("entry", GOOD_ENTRY, [{ type: "text", value: "stray prose" }])]);
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /text content is not allowed in <entry>/);
});

test("<raw> carries text on purpose — an unparseable line is preserved, never dropped", () => {
  const issues = check([el("raw", {}, [{ type: "text", value: "garbage || not | an | entry" }])]);
  assert.deepEqual(issues, []);
});

test("<raw> still rejects an unknown attribute and a bad line number", () => {
  assert.match(check([el("raw", { lien: "3" })])[0].message, /unknown attribute "lien"/);
  assert.match(check([el("raw", { line: "zero" })])[0].message, /attribute "line" must be an integer/);
});

test("int and range fields are typed: non-integer, below min, above max", () => {
  const ok = el("header", { count: "14", from: "iter-1/step-3", files: "4" });
  assert.deepEqual(checkSynth([ok]), []);
  const bad = el("header", { count: "many", from: "step-3", files: "0" });
  const issues = checkSynth([bad]);
  assert.equal(issues.length, 3);
  const text = issues.map((i) => i.message).join("\n");
  assert.match(text, /attribute "count" must be an integer/);
  assert.match(text, /attribute "from" must match/);
  assert.match(text, /attribute "files" must be >= 1/);
  const over = checkSynth([el("header", { count: "1", from: "iter-1/step-1", files: "100" })]);
  assert.equal(over.length, 1);
  assert.match(over[0].message, /attribute "files" must be <= 99/);
});

test("whitespace-only text between records is not text content", () => {
  assert.deepEqual(check([{ type: "text", value: "\n  " }, entry(), { type: "text", value: "\n" }]), []);
});

test("comment nodes are ignored, not validated", () => {
  assert.deepEqual(check([{ type: "comment", value: " append-only ledger " }, entry()]), []);
});

// --- the load-bearing invariant: report, never throw -------------------------
// The changelog is ADVISORY (never blocks CLOSE), so a bad row must become a FINDING, never a
// crash. Feed the driver garbage and assert it always answers with an issue array.

test("validateElement REPORTS invalid content — it never throws", () => {
  const nasties = [
    changelog([entry({ ts: null })]),
    changelog([entry({ radius: undefined })]),
    { type: "element", name: "changelog" },
    { type: "document", name: null, attrs: {}, children: [] },
    { type: "document" },
    null,
    undefined,
    "a string",
    42,
  ];
  for (const d of nasties) {
    let issues;
    assert.doesNotThrow(() => {
      issues = validateElement(d, CHANGELOG_SPEC, "<changelog>");
    }, `validateElement threw on ${JSON.stringify(d)}`);
    assert.ok(Array.isArray(issues));
    for (const i of issues) {
      assert.ok(typeof i.severity === "string" && typeof i.check === "string" && typeof i.message === "string");
    }
  }
});

test("a cyclic node graph is reported, not a stack overflow crash", () => {
  const bad = el("changelog", {}, []);
  bad.children.push(bad);
  assert.doesNotThrow(() => validateElement(bad, CHANGELOG_SPEC, "<changelog>"));
});

test("every issue has exactly the validator's standard issue shape", () => {
  const issues = check([entry({ ts: "x", op: "y", dref: "z" })]);
  assert.equal(issues.length, 3);
  for (const i of issues) assert.deepEqual(Object.keys(i).sort(), ["check", "message", "severity"]);
});

// --- entryFromFields + validateElement: THE seam the markdown validator uses -----------------
//
// validate-plan.mjs splits a changelog.md line with splitChangelogFields(), builds the node with
// entryFromFields(), and checks it with validateElement(). That chain is why the six field regexes
// could be DELETED from validate-plan.mjs instead of duplicated. Pin the chain here.

test("validateElement validates a synthetic <entry> — the markdown validator's seam", () => {
  assert.deepEqual(validateElement(entry(), CHANGELOG_SPEC, "changelog.md:12"), []);
  const issues = validateElement(entry({ commit: "nope" }), CHANGELOG_SPEC, "changelog.md:12");
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /^changelog\.md:12: attribute "commit" must match/);
});

test("validateElement on a non-element reports rather than throwing", () => {
  assert.deepEqual(validateElement(null, CHANGELOG_SPEC), [
    { severity: "WARN", check: "changelog-malformed", message: "expected an element node" },
  ]);
});

test("entryFromFields maps the 8 pipe-delimited fields onto the 8 attributes, in order", () => {
  const fields = [
    "2026-07-14T05:49:13Z", "iter-1/step-6", "3bdcd6c", "src/scripts/shared.mjs",
    "EDIT(+81,-0)", "radius:MED(3)", "D-005", "hoist the id grammars into shared.mjs",
  ];
  const e = entryFromFields(fields);
  assert.equal(e.name, "entry");
  assert.deepEqual(e.attrs, GOOD_ENTRY, "field order is the line's field order — a swap here is silent corruption");
  assert.deepEqual(validateElement(e, CHANGELOG_SPEC, "changelog.md:1"), []);
});

test("a short changelog line (missing reason) is reported, never read as the string \"undefined\"", () => {
  const seven = ["2026-07-14T05:49:13Z", "iter-1/step-6", "3bdcd6c", "src/a.mjs", "EDIT(+1,-0)", "radius:LOW(0)", "D-005"];
  const issues = validateElement(entryFromFields(seven, false), CHANGELOG_SPEC, "changelog.md:1");
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /missing required attribute "reason"/);
  assert.equal(entryFromFields(seven), null);
  assert.ok(validateElement(entry({ reason: null }), CHANGELOG_SPEC).length > 0);
});

test("entryFromFields validates by default (null on a bad field) and defers on validate:false", () => {
  const bad = [
    "2026-02-30T00:00:00Z", "iter-1/step-6", "3bdcd6c", "src/a.mjs",
    "EDIT(+1,-0)", "radius:LOW(0)", "-", "calendar-impossible ts",
  ];
  assert.equal(entryFromFields(bad), null, "a field that fails the spec yields null");

  // The validator passes `false`: it wants the ISSUES (to report them), not a yes/no.
  const e = entryFromFields(bad, false);
  const issues = validateElement(e, CHANGELOG_SPEC, "changelog.md:9");
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /^changelog\.md:9: attribute "ts" is not a real calendar date\/time/);
});

test("entryFromFields on a short field list reports the missing attributes, never throws", () => {
  const e = entryFromFields(["2026-07-14T05:49:13Z", "iter-1/step-1"], false);
  const issues = validateElement(e, CHANGELOG_SPEC, "changelog.md:3");
  assert.ok(issues.length > 0);
  for (const i of issues) assert.equal(i.severity, "WARN");
});

// --- the spec is the single source of truth ---------------------------------

test("the changelog spec declares exactly the 8 fields, no more", () => {
  const attrs = Object.keys(CHANGELOG_SPEC.elements.entry.attrs).sort();
  assert.deepEqual(attrs, ["commit", "dref", "op", "path", "radius", "reason", "step", "ts"]);
  for (const a of Object.values(CHANGELOG_SPEC.elements.entry.attrs)) assert.equal(a.required, true);
});

test("the spec carries the artifact's published advisory tier and slug", () => {
  assert.equal(CHANGELOG_SPEC.severity, "WARN");
  assert.equal(CHANGELOG_SPEC.check, "changelog-malformed");
  assert.equal(CHANGELOG_SPEC.root, "changelog");
});

test("schema.mjs is a library: importing it has no side effects, and it exports its seams", async () => {
  const mod = await import("./schema.mjs");
  assert.equal(typeof mod.validateElement, "function");
  assert.equal(typeof mod.entryFromFields, "function");
  assert.equal(typeof mod.CHANGELOG_SPEC, "object");
  // The XML document layer is GONE (v2.35.0). These must never come back with it.
  assert.equal(mod.validateDoc, undefined, "validateDoc walked a parsed XML doc — it is gone");
  assert.equal(mod.rootElement, undefined, "rootElement walked a parsed XML doc — it is gone");
});

// --- the `.K` widening's one cross-module consumer: the changelog compressor -------------------
//
// bootstrap.mjs's maybeCompressChangelog is the only other code that touches the `step` field. It
// stores it as an OPAQUE STRING (classifyChangelogLine keeps `fields[1]` verbatim; the elide
// summary echoes the first and last of a run as `first..last`) and never parses, compares, or
// number-sorts it. That is what made the widening free.
//
// This test PINS that indifference rather than trusting it: compress one fixture whose steps carry
// `.K` sub-steps and the SAME fixture with plain steps, and require the two outputs to be identical
// once the `.K` suffixes are erased. Group boundaries, elide counts, run ranges, the metadata block
// and the inline summary positions must all land in exactly the same places. A future change that
// starts parsing this field — sorting by step number, grouping by step, rejecting a non-integer —
// will move one of them and fail here, loudly, instead of silently corrupting a ledger.

const CL_HEADER = [
  "# Changelog",
  "*Append-only per-edit ledger. One line per file edit.*",
  "*Field order: `UTC | iter-N/step-M[.K] | commit | path | op | radius | D-NNN-or-dash | reason`. Field shapes are defined once, in `CHANGELOG_SPEC` (scripts/schema.mjs) — read the spec, not a copy.*",
  "*See references/blast-radius.md for radius scoring.*",
];

// One ledger line. Defaults are elidable (LOW tier, `-` dref, non-REVERT).
const clLine = (step, path, { tier = "LOW", score = 0, dref = "-" } = {}) =>
  `2026-05-15T12:00:00Z | ${step} | abc1234 | ${path} | EDIT(+5,-2) | radius:${tier}(${score}) | ${dref} | tweak`;

// A body with two elidable runs of different lengths, a HIGH line and an anchored line as run
// separators, and a trailing elidable run — so the fixture exercises run boundaries, run lengths,
// distinct-file counts and summary placement, not just "does it compress".
//
// `sub` selects the step spelling: "" for plain `iter-1/step-N`, ".1" for the sub-step form.
// (Line comments, not a block comment: a literal `/`+`*` opens a phantom span for the anchor
// scanner — G-19, the reason Step 6's corpus blocks were written this way too.)
function clBody(sub) {
  const step = (n) => `iter-1/step-${n}${sub}`;
  const out = [];
  for (let i = 1; i <= 6; i++) out.push(clLine(step(i), `src/a${i}.mjs`));
  out.push(clLine(step(7), "src/mid.mjs", { tier: "HIGH", score: 8 }));
  for (let i = 8; i <= 14; i++) out.push(clLine(step(i), `src/b${i}.mjs`));
  out.push(clLine(step(15), "src/anchored.mjs", { dref: "D-001" }));
  for (let i = 16; i <= 20; i++) out.push(clLine(step(i), `src/c${i}.mjs`));
  return out;
}

test("the compressor is indifferent to the `.K` widening — sub-steps change only the step strings", async () => {
  const { maybeCompressChangelog } = await import(new URL("./bootstrap.mjs", import.meta.url));
  const root = mkdtempSync(join(tmpdir(), "ip-schema-step-"));
  try {
    const run = (name, sub) => {
      const planDir = join(root, name);
      mkdirSync(planDir, { recursive: true });
      writeFileSync(join(planDir, "changelog.md"), [...CL_HEADER, ...clBody(sub)].join("\n") + "\n");
      const result = maybeCompressChangelog(planDir, { threshold: 20 });
      return { result, text: readFileSync(join(planDir, "changelog.md"), "utf-8") };
    };

    const plain = run("plain", "");
    const subbed = run("subbed", ".1");

    assert.equal(plain.result.compressed, true, `fixture must actually compress, got ${JSON.stringify(plain.result)}`);
    assert.ok(plain.result.elidedCount >= 2, "fixture must produce more than one elided run");

    // The 5-key result shape carries no step string at all, so it must match outright.
    assert.deepEqual(subbed.result, plain.result, "compression metrics must not depend on step spelling");

    // Erase the sub-step suffix and the two files must be byte-identical: same header, same
    // metadata block, same summary lines in the same positions, same surviving lines.
    const erased = subbed.text.replace(/(step-\d+)\.1/g, "$1");
    assert.equal(erased, plain.text, "compressed output differs beyond the step strings themselves");

    // Guard the erasure itself: without it the two really are different, so the assertion above
    // cannot pass vacuously through a normalisation that flattened everything.
    assert.notEqual(subbed.text, plain.text, "fixtures must differ before normalisation");
    assert.match(subbed.text, /- \(compressed: \d+ low-decision-impact edits, iter-1\/step-\d+\.1\.\.iter-1\/step-\d+\.1,/,
      "the run range must echo the sub-step spelling verbatim — proof the field is passed through, not parsed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
