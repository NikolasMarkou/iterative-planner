#!/usr/bin/env node
// Requires Node.js 18+
// dashboard.mjs — a read-only, live-updating HTML view of the plans directory.
//
// It reads plans/ (in the repo and in every git worktree of it) and, optionally, Claude Code's
// session logs, and writes a small static site:
//   dashboard.html                  the plan that is running now (pointer, else most recent activity)
//   dashboard/index.html            every plan, newest first, including closed plans whose directory
//                                   is gone (their INDEX.md row + consolidated-ledger sections)
//   dashboard/p/<plan>.html         one page per plan: phase rail, steps, decisions, timeline, checks,
//                                   activity, documents, and token usage
//   dashboard/p/<plan>/<doc>.html   every markdown file of the plan, rendered
//   dashboard/ledger/<FILE>.html    plans/SYSTEM.md, LESSONS.md, LESSONS-archive.md (when present), FINDINGS.md, DECISIONS.md, ANCHORS.md, INDEX.md
//   dashboard/assets/*              shared css/js, search index, live manifest, data.json, usage cache
//
// OPEN PLANS AND WAITING ON YOU: a chip strip under the top bar names every plan that is not closed (the
// plan .current_plan names is marked), and the page says when the protocol is waiting on you: PLAN for
// your approval, an owner-run step that is next in EXECUTE or REFLECT, Confirm Close in REFLECT when the
// newest review is not asking for work, or your decision in REFLECT when it is and no agent step is left.
// waitingOnYou() is the one rule behind the attention list, the headline and the step tags.
//
//   node <skill-path>/scripts/dashboard.mjs                 write once and print the path
//   node <skill-path>/scripts/dashboard.mjs --watch         keep it current; open pages update themselves
//   node <skill-path>/scripts/dashboard.mjs --open          also open it in the default browser
//   Options: --out <file.html>  --plan <plan-id>  --no-usage  --interval <seconds>  --help
//   (--out must name a .html or .htm file; anything else is rejected before a write. An explicit
//   --out is used as given, with no privacy check. Its site folder, the name without the suffix, must
//   be new or one an earlier dashboard run wrote.)
//
// WHAT IT NEVER DOES: write anything under the repo (output goes to a private per-user folder in the
// OS temp dir, refused if other users can reach it, unless --out says otherwise), make a network
// request (system fonts; no remote assets), or run when imported (the CLI is behind the isEntryPoint
// guard, so the test suite imports the pure functions).
//
// TOKEN USAGE comes from Claude Code's own session logs, <config>/projects/<repo-slug>/*.jsonl and
// <session>/subagents/agent-*.jsonl, where <config> is $CLAUDE_CONFIG_DIR or ~/.claude. Every
// assistant line carries message.model and message.usage. Two facts about those logs decide the
// arithmetic, and both are pinned by tests:
//   1. A streamed reply is logged once per content block under the same message id, so records are
//      de-duplicated by id, keeping the largest value of each field (output grows across the copies).
//   2. A forked sub-agent's log starts with a copy of the parent's launching message (same id,
//      truncated output). Each message is counted once, and the main-session copy wins.
// Only sessions that ran this skill count (an iterative-planner Skill call, or an ip-* sub-agent).
// They are split across plans by time window: a plan owns [start, close]; a sub-agent run is kept
// whole and goes to the plan whose window holds its first message. Planner usage outside every
// window, and usage from sessions that never ran the planner, are reported separately, never mixed in.
// The log format is Claude Code's and is not a published interface; if it is absent or changes,
// the usage section says it found nothing rather than failing the page.
//
// COST: one pass per tick over the plan directories found (O(plan dirs)), plus the bytes appended to
// the session logs since the last tick (the logs are append-only, so they are read incrementally and
// the position is cached). git runs once per tick for the live plan; commit history is re-read only
// when that worktree's HEAD moves. Documents whose source did not change are not re-rendered, and
// output that did not change is not rewritten. With --watch the interval backs off to 60 s while
// nothing changes. Under the default output folder each write costs one extra mkdir and lstat, to
// re-check that the folder is still private.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import {
  ANY_PLAN_ID_RE,
  DECISION_ID_NUM_PATTERN,
  parsePlanCommitTag,
  planDateFromId,
  splitChangelogFields,
  splitTableRow,
  stripHtmlComments,
  isMain,
} from "./shared.mjs";

// ---------- small helpers ----------
// Plan files are untrusted and plans/ may come from a hostile worktree: only a regular file is read. A symlink
// (findings/x.md -> ~/.ssh/id_rsa) would be rendered into the page, and a FIFO would block the single-threaded
// generator forever. lstat does not follow the final component.
const read = (p) => { try { if (!fs.lstatSync(p).isFile()) return ""; return fs.readFileSync(p, "utf8"); } catch { return ""; } };
const mtime = (p) => { try { return fs.statSync(p).mtimeMs; } catch { return 0; } };
const git = (cwd, ...a) => {
  try { return execFileSync("git", ["-C", cwd, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 32 << 20 }); }
  catch { return ""; }
};
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
// Clip without leaving a dangling backtick — an unclosed code span renders literally.
const clipCode = (s, n) => { let c = clip(s.trim(), n); if ((c.match(/`/g) || []).length % 2) c = c.replace(/`([^`]*)$/, "$1"); return c; };
const oneLine = (s) => String(s || "").replace(/\s*\n+\s*/g, " ").trim();
// One line for summaries: list markers dropped, list items joined with a middle dot.
const flat = (s) => String(s || "").split("\n").map((l) => l.trim()).filter(Boolean).reduce((acc, l, i) => {
  const bullet = /^([-*+]|\d+\.)\s+/.test(l);
  l = l.replace(/^([-*+]|\d+\.)\s+/, "");
  return i === 0 ? l : acc + (bullet ? " · " : " ") + l;
}, "");
const sha = (s) => crypto.createHash("sha1").update(s).digest("hex").slice(0, 12);
const stamp = (ms) => new Date(ms).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
const day = (ms) => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
// Relative times are filled in by the page script, so a page stays byte-identical until its data changes.
const t = (ms) => (ms ? `<time data-ms="${Math.round(ms)}">${stamp(ms)}</time>` : "—");
const section = (text, heading) => {
  const re = new RegExp(`^## ${heading}[^\\n]*\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m");
  return (text.match(re) || [])[1] || "";
};
// Keys like `3R`, `2..5` or `6.1+7.1+8.1` (real commit tags) compare by their leading numbers, then as text.
const cmpStep = (a, b) => {
  const x = a.split(".").map((v) => parseInt(v, 10) || 0), y = b.split(".").map((v) => parseInt(v, 10) || 0);
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] ?? -1) - (y[i] ?? -1); if (d) return d; }
  return a < b ? -1 : a > b ? 1 : 0;
};
/** Start time of a plan from its id: the new grammar carries a UTC time, the legacy one only a date. */
export const planStart = (id) => {
  const m = /^plan-(\d{4}-\d{2}-\d{2})T(\d{2})(\d{2})(\d{2})-/.exec(id);
  if (m) return Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`);
  const d = planDateFromId(id);
  return d ? Date.parse(`${d}T00:00:00Z`) : 0;
};
export const fmtN = (n) => {
  const f = (v, d) => v.toFixed(d).replace(/\.0+$/, "");
  if (n >= 1e9) return f(n / 1e9, n >= 1e10 ? 1 : 2) + "B";
  if (n >= 1e6) return f(n / 1e6, n >= 1e8 ? 0 : 1) + "M";
  if (n >= 1e3) return f(n / 1e3, n >= 1e5 ? 0 : 1) + "K";
  return String(Math.round(n));
};
const fmtDur = (ms) => {
  if (!ms || ms < 0) return "—";
  const m = ms / 60000;
  if (m < 60) return `${Math.max(1, Math.round(m))} min`;
  if (m < 48 * 60) return `${(m / 60).toFixed(m < 600 ? 1 : 0)} h`;
  return `${(m / 1440).toFixed(1)} d`;
};
const pct = (a, b) => (b ? (a / b) * 100 : 0);
const pctLabel = (a, b) => { const p = pct(a, b); return p === 0 ? "0%" : p < 0.1 ? "<0.1%" : p < 10 ? `${p.toFixed(1)}%` : `${Math.round(p)}%`; };

// ---------- icons ----------
const I = {
  mark: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="10.14 4" transform="rotate(-87 12 12)"/><circle cx="12" cy="12" r="3" fill="currentColor"/></svg>',
  search: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="m16 16 4 4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  dots: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5.5" cy="12" r="1.6" fill="currentColor"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><circle cx="18.5" cy="12" r="1.6" fill="currentColor"/></svg>',
  chev: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 10 5 5 5-5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6.5 12.5 3.5 3.5 7.5-8" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  cross: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7.5 7.5 9 9m0-9-9 9" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"/></svg>',
  file: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 3.5h6.5L18 8v12.5H7z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M13 3.5V8.5h5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>',
  arrow: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h13m-5-5 5 5-5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H6m5-5-5 5 5 5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
};

// ---------- markdown ----------
// Plan files are written by agents, so every byte of them is untrusted: all text is escaped first and
// only a fixed set of constructs is turned into markup. Raw HTML in a plan file renders as text, and
// only http(s) links become anchors.
export function inline(s) {
  const codes = [], links = [];
  s = String(s ?? "").replace(/[\u0000\u0001]/g, "").replace(/`([^`]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
  const emph = (t) => t
    .replace(/\*\*([^*]+?)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[\s(])\*(?!\s)([^*\n]+?)\*(?=[\s).,;:!?]|$)/g, "$1<em>$2</em>");
  // Links are lifted out FIRST (as placeholders) so code/emphasis markup can never reach a URL: a code span
  // inside a URL used to put <code> into the href. Only the link TEXT gets emphasis; the URL gets the raw
  // backtick text back, already escaped.
  s = esc(s).replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, txt, url) => {
    url = url.replace(/\u0000(\d+)\u0000/g, (_m, n) => `\`${esc(codes[n])}\``);
    return `\u0001${links.push({ txt, url }) - 1}\u0001`;
  });
  s = emph(s).replace(/\u0001(\d+)\u0001/g, (_, n) => {
    const { txt, url } = links[n];
    return /^https?:\/\//.test(url) ? `<a href="${url}" target="_blank" rel="noopener noreferrer">${emph(txt)}</a>` : `<span class="lnk" title="${url}">${emph(txt)}</span>`;
  });
  return s.replace(/\u0000(\d+)\u0000/g, (_, n) => `<code>${esc(codes[n])}</code>`);
}

// Hard-wrapped prose rejoins into one paragraph; short or metadata-style lines keep their line breaks.
const joinLines = (lines) => lines.map(inline).reduce((acc, cur, i) => {
  if (!i) return cur;
  const prev = lines[i - 1], next = lines[i];
  const br = / {2}$/.test(prev) || prev.trim().length < 55 || /^\s*(\*|_|\(?[A-Z][\w ]{0,24}\)?:)/.test(next);
  return acc + (br ? "<br>" : " ") + cur;
}, "");

export function mdToHtml(src) {
  // Comments go through the shared code-span-aware stripper: a bare regex let a backticked `<!--` swallow a decision (D4).
  src = stripHtmlComments(String(src)).replace(/\r/g, "");
  const L = src.split("\n");
  const out = [], toc = [], used = new Set();
  const slug = (txt) => {
    const m = txt.match(/^(D-\d+|F-\d+)\b/);
    const s = m ? m[1] : (txt.toLowerCase().replace(/[^\w]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "h");
    let k = s, n = 2; while (used.has(k)) k = `${s}-${n++}`; used.add(k); return k;
  };
  const isList = (l) => /^\s*([-*+]|\d+\.)\s+/.test(l);
  const isSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
  const isHr = (l) => /^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(l);
  const startsBlock = (l, next) => /^\s*```/.test(l) || /^#{1,6}\s/.test(l) || /^>/.test(l) || isList(l) || isHr(l) || (/^\s*\|/.test(l) && isSep(next || ""));
  const cells = (r) => splitTableRow(r.trim().replace(/^\||\|$/g, "")).map((c) => c.trim());
  let i = 0, m;
  while (i < L.length) {
    const l = L[i];
    if (!l.trim()) { i++; continue; }
    if (/^\s*```/.test(l)) {
      const buf = []; i++;
      while (i < L.length && !/^\s*```/.test(L[i])) buf.push(L[i++]);
      i++; out.push(`<pre><code>${esc(buf.join("\n"))}</code></pre>`); continue;
    }
    if ((m = l.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/))) {
      const lvl = m[1].length, id = slug(m[2]);
      if (lvl === 2 || lvl === 3) toc.push({ lvl, id, txt: m[2] });
      out.push(`<h${lvl} id="${id}">${inline(m[2])}</h${lvl}>`); i++; continue;
    }
    if (isHr(l)) { out.push("<hr>"); i++; continue; }
    if (/^\s*\|/.test(l) && isSep(L[i + 1] || "")) {
      const head = cells(l); i += 2; const rows = [];
      while (i < L.length && /^\s*\|/.test(L[i])) rows.push(cells(L[i++]));
      out.push(`<div class="tbl"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`);
      continue;
    }
    if (/^>/.test(l)) {
      const buf = []; while (i < L.length && /^>/.test(L[i])) buf.push(L[i++].replace(/^>\s?/, ""));
      out.push(`<blockquote>${mdToHtml(buf.join("\n")).html}</blockquote>`); continue;
    }
    if (isList(l)) {
      const items = [];
      while (i < L.length) {
        const cur = L[i];
        if ((m = cur.match(/^(\s*)([-*+]|\d+)\.?\s+(.*)$/)) && isList(cur)) {
          let text = m[3], checked = null;
          const cb = text.match(/^\[( |x|X)\]\s*(.*)$/); if (cb) { checked = cb[1] !== " "; text = cb[2]; }
          items.push({ indent: m[1].replace(/\t/g, "    ").length, ordered: /\d/.test(m[2]), start: Number(m[2]) || 1, text: [text], checked });
          i++;
        } else if (cur.trim() && /^\s+/.test(cur) && !/^\s*```/.test(cur)) { items.at(-1).text.push(cur.trim()); i++; }
        else if (!cur.trim()) {
          let j = i; while (j < L.length && !L[j].trim()) j++;
          if (j < L.length && (isList(L[j]) || /^\s+\S/.test(L[j]))) i = j; else break;
        } else break;
      }
      let html = ""; const stack = [];
      for (const it of items) {
        while (stack.length && it.indent < stack.at(-1).indent) html += `</li></${stack.pop().tag}>`;
        // A switch between bullets and numbers at the same depth ends one list and starts the other.
        if (stack.length && it.indent === stack.at(-1).indent && it.ordered !== (stack.at(-1).tag === "ol")) html += `</li></${stack.pop().tag}>`;
        if (!stack.length || it.indent > stack.at(-1).indent) {
          const tag = it.ordered ? "ol" : "ul";
          stack.push({ indent: it.indent, tag });
          html += `<${tag}${it.ordered && it.start !== 1 ? ` start="${it.start}"` : ""}${it.checked !== null ? ' class="tasks"' : ""}>`;
        } else html += "</li>";
        const box = it.checked === null ? "" : `<span class="cb${it.checked ? " on" : ""}">${it.checked ? I.check : ""}</span>`;
        html += `<li>${box}${joinLines(it.text)}`;
      }
      while (stack.length) html += `</li></${stack.pop().tag}>`;
      out.push(html); continue;
    }
    const buf = [];
    while (i < L.length && L[i].trim() && !(buf.length && startsBlock(L[i], L[i + 1]))) buf.push(L[i++]);
    out.push(`<p>${joinLines(buf)}</p>`);
  }
  return { html: out.join("\n"), toc };
}

// ---------- plan-file parsing (pure; every function takes file text) ----------
const PHASES = ["EXPLORE", "PLAN", "EXECUTE", "REFLECT", "PIVOT", "CLOSE"];
const ISO_RE = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/;
// A timeline entry's time with its own parentheses, or with the comma or space before it; the first match only.
const TIMELINE_TIME_RE = new RegExp(`\\s*\\(${ISO_RE.source}\\)|,?\\s*${ISO_RE.source}`);

/** state.md → phase, iteration, current step, transition history, and how often each phase was entered. */
export function parseState(text) {
  const g = (re) => (text.match(re) || [])[1]?.trim() || "";
  const hist = [];
  // Comments are blanked (not cut at the first `<!--`): `close` appends below the template's trailing comment, and a
  // backticked `<!--` in a reason is text (D1). The section ends at the next `## ` heading.
  const block = stripHtmlComments(text.split(/^## Transition History:\s*$/m)[1] || "").split(/^## /m)[0];
  let owner = null; // sub-lines belong to the last real entry, never to a SPAWN line between
  for (const line of block.split("\n")) {
    if (/^- /.test(line)) { const e = { text: line.slice(2), sub: [] }; hist.push(e); if (!/^SPAWN /.test(e.text)) owner = e; }
    else if (/^\s+- /.test(line) && owner) owner.sub.push(line.trim().slice(2));
  }
  const visits = Object.fromEntries(PHASES.map((p) => [p, 0]));
  for (const h of hist) { if (/^SPAWN /.test(h.text)) continue; const m = h.text.match(/→\s*(EXPLORE|PLAN|EXECUTE|REFLECT|PIVOT|CLOSE)\b/); if (m) visits[m[1]]++; }
  const last = g(/^## Last Transition:\s*(.+)$/m);
  const lastTs = Date.parse((last.match(ISO_RE) || [])[0] || "") || 0;
  const lastDetail = ((last.match(/\((.*)\)\s*$/) || [])[1] || "").replace(ISO_RE, "").replace(/[,;\s]+$/, "").trim();
  return { phase: g(/^# Current State:\s*(\S+)/m), iteration: g(/^## Iteration:\s*(.+)$/m), step: g(/^## Current Plan Step:\s*(.+)$/m), hist, visits, lastTs, lastDetail };
}

/** plan.md → title, goal, and the numbered steps with their [RISK]/[IRREVERSIBLE]/← CURRENT annotations. */
export function parsePlan(text) {
  const title = (text.match(/^# (.+)$/m) || [])[1] || "";
  const goal = section(text, "Goal").trim();
  const steps = [];
  for (const line of section(text, "Steps").split("\n")) {
    const m = line.match(/^(\d+(?:\.\d+)*)\.\s+\[( |x|X)\]\s+(.*)$/);
    if (!m) continue;
    const rest = m[3];
    const plain = rest.replace(/\s*\[(?:RISK|deps|IRREVERSIBLE)[^\]]*\]/gi, "").replace(/\s*←\s*CURRENT\b/, "").replace(/\s*—\s*DONE\b.*$/, "");
    steps.push({
      key: m[1], done: m[2] !== " ", source: "plan",
      title: (rest.match(/\*\*(.+?)\*\*/) || [])[1] || clipCode(plain, 120),
      commit: (rest.match(/DONE\s+([0-9a-f]{7,})/) || [])[1] || "",
      risk: (rest.match(/\[RISK:\s*(\w+)/i) || [])[1] || "",
      irreversible: /\[IRREVERSIBLE\]/.test(rest),
      current: /←\s*CURRENT\b/.test(rest),
    });
  }
  return { title, goal, steps };
}

// The template's empty-section line ("- (none yet)", "- [ ] (none)") is the whole item; "(none" inside real text is not.
const PLACEHOLDER_ITEM = /^- (?:\[[ xX]\] )?\(none\b/i;
export function parseProgress(text) {
  const raw = (h) => section(text, h).split("\n").filter((l) => /^- /.test(l) && !PLACEHOLDER_ITEM.test(l));
  const items = (h) => raw(h).map((l) => l.replace(/^- (\[[ xX]\] )?/, "").trim()).filter(Boolean);
  const remaining = raw("Remaining").map((l) => ({ done: /^- \[[xX]\]/.test(l), text: l.replace(/^- (\[[ xX]\] )?/, "").trim() })).filter((i) => i.text);
  return { inProgress: items("In Progress"), remaining, blocked: items("Blocked"), flags: items("Hand-off flags") };
}

// Every verdict word the agents write (ip-reviewer.md: READY_TO_CLOSE / NEEDS_WORK / NEEDS_INVESTIGATION;
// ip-boyscout.md: CLEAN / REMEDIATE / REPORT_ONLY / SCAN_UNTRUSTWORTHY) and the tone the dashboard shows for it.
// A word that is missing here reads as neutral grey, never green.
const VERDICT_TONES = {
  READY_TO_CLOSE: "ok", READY: "ok", CLEAN: "ok", PASS: "ok", OK: "ok",
  NEEDS_WORK: "bad", NEEDS_INVESTIGATION: "bad", REMEDIATE: "bad", SCAN_UNTRUSTWORTHY: "bad",
  REPORT_ONLY: "na",
};
// Spaces and hyphens read like underscores. READY_TO_CLOSE stays ahead of READY: the alternation takes the first word that fits.
const verdictWords = (words) => words.map((w) => w.replace(/_/g, "[_ -]")).join("|");
const WEAK_WORDS = ["READY", "CLEAN", "PASS", "OK"];
const STRONG = verdictWords(Object.keys(VERDICT_TONES).filter((w) => !WEAK_WORDS.includes(w)));
const VERDICT_WORDS = verdictWords(Object.keys(VERDICT_TONES));
// A strong word leads the line as the verdict, unless a question mark follows ("Ready to close? No"). A common word
// (READY, CLEAN, PASS, OK) does so only when the line ends there or a colon, bracket or spaced dash follows:
// "Pass 2: NEEDS_WORK" and "Clean-up still needed" are prose.
const VERDICT_LEAD = new RegExp(`^(?:(${STRONG})\\b(?!\\s*\\?)|(${verdictWords(WEAK_WORDS)})(?=[\\s*\`_.!]*$|\\s*[:(]|\\s+[-\u2013\u2014](?:\\s|$)))`, "i");
// Inside a sentence only a word that is not a pass counts: "Would be READY_TO_CLOSE except..." is not a verdict.
const VERDICT_INLINE = new RegExp(`\\b(${verdictWords(Object.keys(VERDICT_TONES).filter((w) => VERDICT_TONES[w] !== "ok"))})\\b`, "i");
// The unfilled template line is nothing but the choices ("READY_TO_CLOSE / NEEDS_WORK / ..."); a real verdict that quotes some is kept.
const VERDICT_CHOICES = new RegExp(`^(?:${VERDICT_WORDS})(?:\\s*/\\s*(?:${VERDICT_WORDS}))+$`, "i");
const FENCE = /^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\1[ \t]*$/gm;

/** Verdict from findings/review-*.md or findings/hygiene-*.md: the whole `## Verdict` block is read (a `###` heading, a verdict on the heading line, and fenced examples, ``` or ~~~, anywhere in the file are handled). */
export function parseVerdict(src) {
  src = src.replace(FENCE, "");
  const at = /^(#{2,4})[ \t]*Verdict[ \t]*(?::[ \t]*(.*?))?[ \t]*$/im.exec(src);
  const below = at ? src.slice(at.index + at[0].length).split(new RegExp(`^#{1,${at[1].length}}\\s`, "m"))[0] : "";
  const strip = (l) => l.replace(/^[\s>-]+|[*`]/g, "").trim();
  const lines = `${at?.[2] || ""}\n${below}`.split("\n").map((l) => l.trim()).filter((l) => l && !VERDICT_CHOICES.test(strip(l)));
  if (!lines.length) return { label: "", tone: "na" };
  const joined = lines.join(" ");
  for (const l of lines) {
    const m = l.replace(/^[\s>*`_-]+/, "").match(VERDICT_LEAD);
    if (m) return verdictOf(m[1] || m[2], l);
  }
  // "Not ready" contains the word READY; it must never read as a pass. READY is followed by "_", "-" or a space here too.
  if (/\bnot\s+(?:yet\s+)?ready(?![a-z])|\bunready\b/i.test(joined)) return { label: verdictLine(lines[0]), tone: "bad" };
  const inline = joined.match(VERDICT_INLINE)?.[1];
  if (inline) return verdictOf(inline, lines[0]);
  return { label: verdictLine(lines[0]), tone: /\bcritical\b/i.test(joined) ? "bad" : "na" };
}

const verdictLine = (l) => clip(l.replace(/\*\*/g, ""), 52);

function verdictOf(word, line) {
  const key = word.toUpperCase().replace(/[\s-]+/g, "_");
  const tone = VERDICT_TONES[key];
  // A neutral word keeps the line as written (it usually carries the reason); the others show the bare word.
  return { label: tone === "na" ? verdictLine(line) : key.replace(/_/g, " "), tone };
}

function remainingStillOpen(text, stepList) {
  const m = String(text).match(/^Steps?\s+(\d+)(?:\s*[–-]\s*(\d+))?/i);
  if (!m || !stepList?.length) return true;
  const a = +m[1], b = +(m[2] || m[1]);
  const hit = stepList.filter((s) => {
    const n = parseInt(s.key, 10);
    return Number.isFinite(n) && n >= a && n <= b && !String(s.key).includes(".");
  });
  return !(hit.length && hit.every((s) => s.done));
}

function passKey(name) {
  return String(name || "").replace(/^(review|hygiene)-/i, "");
}

export function pairReviews(reviews) {
  const map = new Map();
  for (const r of reviews) {
    const id = passKey(r.name);
    const g = map.get(id) || { id, review: null, hygiene: null, ms: 0 };
    if (r.kind === "Hygiene") g.hygiene = r;
    else g.review = r;
    g.ms = Math.max(g.ms, r.ms);
    map.set(id, g);
  }
  return [...map.values()].sort((a, b) => newestFirst({ ms: a.ms, name: a.id }, { ms: b.ms, name: b.id }));
}

export function hygieneSkipOf(state) {
  return (state.hist || []).find((h) => /HYGIENE SKIP/i.test(h.text)) || null;
}

/**
 * Newest first. Later mtime wins; equal mtimes fall back to the file name, compared with numbers as numbers, so
 * review-iter-2 beats review-iter-1-pass2 beats review-iter-1 and pass10 beats pass2. Same input, same order.
 */
export function newestFirst(a, b) {
  return (b.ms - a.ms) || String(b.name).localeCompare(String(a.name), undefined, { numeric: true });
}

/**
 * The newest entry of one kind ("Review" or "Hygiene") in `reviews`, or null. Does not depend on the input order.
 * Only this pass is the current verdict: an older pass that needed work was answered by the pass after it.
 */
export function latestOfKind(reviews, kind) {
  let best = null;
  for (const r of reviews) if (r.kind === kind && (!best || newestFirst(r, best) < 0)) best = r;
  return best;
}

/** The newest pass of `kind`, only when it still has a problem; otherwise null. */
const newestBad = (reviews, kind) => {
  const r = latestOfKind(reviews, kind);
  return r && r.tone === "bad" ? r : null;
};

const OWNER_STEP_RE = /\bowner\b|IRREVERSIBLE/i;
const OWNER_REMAINING_RE = /\bowner\b|IRREVERSIBLE|\bhand-?off\b/i;
const WAIT_PHASES = ["PLAN", "EXECUTE", "REFLECT"];
const ownerish = (s) => !!(s && (s.irreversible || OWNER_STEP_RE.test(s.title || "")));

/**
 * The one answer to "is the protocol waiting on the owner?", shared by attention(), the hero line and the step tags.
 * Returns null, or { kind: "approve" | "owner-step" | "confirm-close" | "decide-review", steps, detail }.
 * Only PLAN, EXECUTE and REFLECT can wait. In EXECUTE and REFLECT the owner owes the LEADING run of owner-run pending
 * steps: the first agent step ends it, because from there the agents go first. Confirm Close is never offered over a
 * newest review that needs work. When nothing is left for the agents either, REFLECT still ends with the owner's
 * choice, so that plan is waiting on a decision: fix it, or close anyway. Hygiene and failed checks do not change this.
 */
export function waitingOnYou(m) {
  const { state, stepList, reviews = [] } = m;
  if (!WAIT_PHASES.includes(state.phase)) return null;
  if (state.phase === "PLAN") return { kind: "approve", steps: [], detail: "Execute starts only after you say so." };
  const pending = (stepList || []).filter((s) => !s.done);
  const steps = [];
  for (const s of pending) {
    if (!ownerish(s)) break;
    steps.push(s);
  }
  if (steps.length) return { kind: "owner-step", steps, detail: steps[0].title };
  if (state.phase === "REFLECT" && !pending.some(ownerish)) {
    if (!newestBad(reviews, "Review")) return { kind: "confirm-close", steps: [], detail: "Reflect is in. Protocol waits for you before CLOSE." };
    if (!pending.length) return { kind: "decide-review", steps: [], detail: "Fix it, or confirm close anyway." };
  }
  return null;
}

/** What the protocol is waiting on. Empty in CLOSE. Future owner-run remaining is not "waiting" while EXECUTE still has agent work. */
export function attention(m) {
  const { state, progress, verification, stepList, reviews = [] } = m;
  if (state.phase === "CLOSE") return [];
  const pending = (stepList || []).filter((s) => !s.done);
  const agentPending = pending.filter((s) => !ownerish(s));
  const out = [];
  const seen = new Set();
  const add = (who, title, detail) => {
    const k = `${who}|${title}|${clip(String(detail || ""), 80)}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ who, title, detail: String(detail || "").trim() });
  };
  const wait = waitingOnYou(m);
  if (state.phase === "PLAN") {
    add("you", "Approve the plan", wait.detail);
    for (const b of progress.blocked || []) add("blocked", "Blocked", b);
    return out;
  }
  const reviewBad = newestBad(reviews, "Review");
  if (wait?.kind === "decide-review") add("you", "Decide: the review needs work", wait.detail);
  else if ((state.phase === "REFLECT" || state.phase === "EXECUTE") && reviewBad) add("agents", "Review needs work", [reviewBad.label, reviewBad.name].filter(Boolean).join(" · "));
  if (wait?.kind === "confirm-close") add("you", "Confirm Close", wait.detail);
  const addedSteps = new Set();
  for (const s of wait?.steps || []) {
    add("you", `Step ${s.key}`, s.title);
    addedSteps.add(s.key);
  }
  const phaseCanWait = WAIT_PHASES.includes(state.phase);
  const skipFutureRemaining = state.phase === "EXECUTE" && agentPending.length;
  if (phaseCanWait && !skipFutureRemaining) {
    for (const r of (progress.remaining || []).filter((x) => !x.done && remainingStillOpen(x.text, stepList))) {
      const sm = r.text.match(/^Steps?\s+(\d+)/i);
      if (sm && addedSteps.has(sm[1])) continue;
      if (OWNER_REMAINING_RE.test(r.text)) add("you", "Owner remaining", r.text);
    }
  }
  for (const b of progress.blocked || []) add("blocked", "Blocked", b);
  if (phaseCanWait) for (const f of progress.flags || []) add("you", "Hand-off", f);
  const pendingChecks = verification.filter((v) => checkVerdict(v.result) === "PENDING");
  const failChecks = verification.filter((v) => checkVerdict(v.result) === "FAIL");
  if (failChecks.length) add("agents", "Checks failed", `${failChecks.length} FAIL`);
  if (state.phase === "REFLECT" && verification.length && pendingChecks.length === verification.length) {
    add("agents", "Checks still the PLAN template", `${pendingChecks.length} rows still PENDING`);
  }
  const skip = hygieneSkipOf(state);
  if (state.phase === "REFLECT" && skip && !reviews.some((r) => r.kind === "Hygiene")) {
    add("note", "Hygiene sweep skipped", skip.text.replace(/^-?\s*HYGIENE SKIP[^:]*:\s*/i, ""));
  }
  const hyBad = newestBad(reviews, "Hygiene");
  if (hyBad) add("agents", "Hygiene wants a fix", hyBad.label);
  return out;
}

const DECISION_HEAD_RE = new RegExp(`^#{2,3} (D-${DECISION_ID_NUM_PATTERN}) \\| (.+?) \\| (.+)$`, "m");
/** decisions.md → entries, newest first. HTML comments (the schema example) are blanked first; a repeated id keeps its last entry. */
export function parseDecisions(text) {
  text = stripHtmlComments(text);
  const byId = new Map();
  for (const p of text.split(new RegExp(`^(?=#{2,3} D-${DECISION_ID_NUM_PATTERN} \\|)`, "m")).slice(1)) {
    const head = p.match(DECISION_HEAD_RE);
    if (!head) continue;
    const field = (name) => ((p.match(new RegExp(`\\*\\*${name}\\*\\*:\\s*([\\s\\S]*?)(?=\\n\\*\\*[A-Z][\\w -]+\\*\\*:|\\n#{2,3} |$)`)) || [])[1] || "").trim();
    byId.set(head[1], { id: head[1], phase: head[2], date: head[3].trim(), decision: field("Decision"), context: field("Context"), tradeoff: field("Trade-off"), reasoning: field("Reasoning"), body: p });
  }
  return [...byId.values()].sort((a, b) => Number(b.id.slice(2)) - Number(a.id.slice(2)));
}

/** changelog.md → one entry per data line, split by the shared 8-field splitter (the reason may contain " | "). */
export function parseChangelog(text) {
  return text.split("\n").filter((l) => /^\d{4}-\d\d-\d\dT/.test(l)).map((l) => {
    const [utc, step, commit, file, op, radius, dref, why] = splitChangelogFields(l);
    return { utc, step: step || "", commit, file, op, radius, dref, why: why || "" };
  });
}

/**
 * A check's verdict: the leading PASS, FAIL or PENDING word of its Result cell, upper-cased, else "". Every pass/fail
 * decision compares this with ===. Substring tests counted `FAIL (was PASS in iter 1)` and `BYPASSED` as passes (D3);
 * a note after the word (`PASS (note, D-012)`) is kept by the real files and still reads as that word.
 */
export const checkVerdict = (result) => (/^\s*(PASS|FAIL|PENDING)\b/i.exec(result || "") || [])[1]?.toUpperCase() || "";

export function parseVerification(text) {
  const rows = [];
  for (const line of section(text, "Criteria Verification").split("\n")) {
    if (!/^\|\s*\d+\s*\|/.test(line)) continue;
    const c = splitTableRow(line).slice(1).map((s) => s.trim());
    rows.push({ n: c[0], criterion: c[1], result: c[4] || "", evidence: c[5] || "" });
  }
  return rows;
}

export function parseSummary(text) {
  return {
    title: ((text.match(/^# (.+)$/m) || [])[1] || "").replace(/^Summary:\s*/, ""),
    bottomLine: oneLine((text.match(/\*\*Bottom line\*\*:\s*([\s\S]*?)(?=\n\s*\n|\n#)/) || [])[1]),
    outcome: section(text, "Outcome").trim(),
  };
}

/** "Phase 2 — Regroup (web)" → { kicker: "Phase 2", title: "Regroup", note: "web" }. Labels without that shape pass through. */
export const splitLabel = (label) => {
  const raw = String(label || "").replace(/^Plan v[\d.]+:\s*/i, "");
  const m = raw.match(/^(Phase \d+[A-Za-z]?)\s*[—–:-]\s*(.+)$/);
  let title = m ? m[2] : raw, note = "";
  const n = title.match(/^(.*?)\s*\(([^()]+)\)\s*$/);
  if (n && n[1].length > 8) { title = n[1]; note = n[2]; }
  return { kicker: m ? m[1] : "", title, note };
};
export const phaseCode = (label) => (splitLabel(label).kicker.match(/(\d+[A-Za-z]?)$/) || [])[1] || "";

// ---------- token usage ----------
const ROLE = { orchestrator: "Orchestrator", "ip-executor": "Executor", "ip-explorer": "Explorer", "ip-reviewer": "Reviewer", "ip-verifier": "Verifier", "ip-boyscout": "Hygiene sweep", "ip-archivist": "Archivist", "ip-plan-writer": "Plan writer", fork: "Fork" };
export const roleName = (type) => ROLE[type] || String(type).replace(/^ip-/, "").replace(/^./, (c) => c.toUpperCase());
/** "claude-opus-4-1-20250805" → "Opus 4.1". */
export const modelName = (id) => {
  const m = String(id).replace(/^claude-/, "").replace(/-\d{8}$/, "").split("-");
  const fam = m.filter((x) => /^[a-z]/i.test(x)).map((x) => x[0].toUpperCase() + x.slice(1)).join(" ");
  const ver = m.filter((x) => /^\d+$/.test(x)).join(".");
  return `${fam}${ver ? " " + ver : ""}`;
};
/** Step keys an executor run names in its task description: "Execute step 6", "fixes 6.1 + 10.6". */
export const stepsOf = (desc) => {
  const m = String(desc).match(/\b(?:steps?|fix(?:es)?)\s+(\d+(?:\.\d+)*(?:\s*(?:\+|,|&|and)\s*\d+(?:\.\d+)*)*)/i);
  return m ? m[1].split(/\s*(?:\+|,|&|and)\s*/).filter(Boolean) : [];
};
/** Claude Code's per-project log directory name: every non-alphanumeric character of the path becomes "-". */
export const projectSlug = (root) => root.replace(/[^a-zA-Z0-9]/g, "-");

/** Fold one log line into a file's cache entry. Records are [ts, model, input, output, cacheRead, cacheWrite]. */
export function ingestLine(c, line) {
  if (!c.planner && line.includes('"skill":"iterative-planner"')) c.planner = true;
  if (!line.includes('"type":"assistant"') || !line.includes('"usage"')) return false;
  let l; try { l = JSON.parse(line); } catch { return false; }
  const model = l.message?.model, u = l.message?.usage;
  if (l.type !== "assistant" || !u || !model || model === "<synthetic>") return false;
  const ts = Date.parse(l.timestamp) || 0;
  const id = l.message.id || l.requestId || l.uuid;
  const rec = [ts, model, u.input_tokens || 0, u.output_tokens || 0, u.cache_read_input_tokens || 0, u.cache_creation_input_tokens || 0];
  const prev = c.msgs[id];
  c.msgs[id] = prev ? [prev[0], model, Math.max(prev[2], rec[2]), Math.max(prev[3], rec[3]), Math.max(prev[4], rec[4]), Math.max(prev[5], rec[5])] : rec;
  if (!c.first || ts < c.first) c.first = ts;
  if (ts > c.last) c.last = ts;
  return true;
}

/** List session logs for these roots. Returns [{file, kind: main|sub, sid, metaFile?}]. */
export function transcriptFiles(projectsDir, roots) {
  const out = [];
  if (!projectsDir) return out;
  for (const r of roots) {
    const dir = path.join(projectsDir, projectSlug(r));
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (e.isFile() && e.name.endsWith(".jsonl")) out.push({ file: path.join(dir, e.name), kind: "main", sid: e.name.slice(0, -6) });
      else if (e.isDirectory()) {
        const sub = path.join(dir, e.name, "subagents");
        let subs = [];
        try { subs = fs.readdirSync(sub); } catch { continue; }
        for (const f of subs) if (f.endsWith(".jsonl")) out.push({ file: path.join(sub, f), kind: "sub", sid: e.name, metaFile: path.join(sub, f.replace(/\.jsonl$/, ".meta.json")) });
      }
    }
  }
  return out;
}

/** Read the bytes appended to a log since the last scan. Never consumes a half-written last line. Returns true if anything was read. */
export function scanFile(cache, t) {
  let size; try { size = fs.statSync(t.file).size; } catch { return false; }
  let c = cache.files[t.file];
  if (c && size < c.offset) c = null; // rewritten or truncated → rescan from the start
  let grew = false;
  if (!c) {
    c = cache.files[t.file] = { kind: t.kind, sid: t.sid, agent: t.kind === "sub" ? path.basename(t.file, ".jsonl").replace(/^agent-/, "") : "", offset: 0, planner: false, first: 0, last: 0, msgs: {} };
    grew = true;
  }
  if (t.kind === "sub" && !c.meta) {
    try { const m = JSON.parse(read(t.metaFile)); c.meta = { type: m.agentType || "agent", desc: m.description || "" }; }
    catch { c.meta = { type: "agent", desc: "" }; }
  }
  if (size > c.offset) {
    const fd = fs.openSync(t.file, "r");
    try {
      const buf = Buffer.alloc(size - c.offset);
      fs.readSync(fd, buf, 0, buf.length, c.offset);
      const lastNl = buf.lastIndexOf(10);
      if (lastNl >= 0) {
        for (const line of buf.toString("utf8", 0, lastNl).split("\n")) if (line) ingestLine(c, line);
        c.offset += lastNl + 1;
        grew = true;
      }
    } finally { fs.closeSync(fd); }
  }
  return grew;
}

/** Group cached log files into sessions; a session is a planner session if any of its files shows the skill or an ip-* agent. */
export function sessionsOf(cache, files) {
  const sessions = new Map();
  for (const t of files) {
    const c = cache.files[t.file];
    if (!c) continue;
    const s = sessions.get(t.sid) || { sid: t.sid, planner: false, main: null, subs: [] };
    if (t.kind === "main") s.main = c; else s.subs.push(c);
    if (c.planner || /^ip-/.test(c.meta?.type || "")) s.planner = true;
    sessions.set(t.sid, s);
  }
  return [...sessions.values()];
}

export const newAgg = () => ({ inp: 0, out: 0, cr: 0, cw: 0, msgs: 0, byRole: {}, byModel: {}, byHour: {}, bySteps: {}, runs: [], sessions: new Set(), first: 0, last: 0 });
const tokOf = (r) => r[2] + r[3] + r[4] + r[5];
export const total = (a) => (a ? a.inp + a.out + a.cr + a.cw : 0);
function addMsg(a, r, role) {
  const tok = tokOf(r);
  a.inp += r[2]; a.out += r[3]; a.cr += r[4]; a.cw += r[5]; a.msgs++;
  const ro = (a.byRole[role] ||= { tok: 0, out: 0, runs: 0, msgs: 0 }); ro.tok += tok; ro.out += r[3]; ro.msgs++;
  const mo = (a.byModel[r[1]] ||= { tok: 0, out: 0, msgs: 0 }); mo.tok += tok; mo.out += r[3]; mo.msgs++;
  const h = Math.floor(r[0] / 3.6e6) * 3.6e6; a.byHour[h] = (a.byHour[h] || 0) + tok;
  if (!a.first || r[0] < a.first) a.first = r[0];
  if (r[0] > a.last) a.last = r[0];
}
function mergeAgg(into, a) {
  for (const k of ["inp", "out", "cr", "cw", "msgs"]) into[k] += a[k];
  for (const [r, v] of Object.entries(a.byRole)) { const x = (into.byRole[r] ||= { tok: 0, out: 0, runs: 0, msgs: 0 }); for (const k in v) x[k] += v[k]; }
  for (const [m, v] of Object.entries(a.byModel)) { const x = (into.byModel[m] ||= { tok: 0, out: 0, msgs: 0 }); for (const k in v) x[k] += v[k]; }
  for (const [h, v] of Object.entries(a.byHour)) into.byHour[h] = (into.byHour[h] || 0) + v;
  into.runs.push(...a.runs);
  for (const s of a.sessions) into.sessions.add(s);
}

/**
 * Split usage across plans. `windows` = [{name, start, end}] sorted by start.
 * Returns { byPlan: Map(name → agg), between: agg (planner usage outside every window), outside: agg (non-planner sessions) }.
 */
export function attribute(sessions, windows) {
  const find = (ts) => { let w = null; for (const x of windows) { if (x.start <= ts) w = x; else break; } return w && ts <= w.end ? w.name : null; };
  const byPlan = new Map(), between = newAgg(), outside = newAgg();
  const agg = (name) => (name ? (byPlan.get(name) || byPlan.set(name, newAgg()).get(name)) : between);
  const seen = new Set(); // every message counted once; main-session copies first, since they carry the full output
  for (const s of sessions) if (s.main) for (const id of Object.keys(s.main.msgs)) seen.add(id);
  for (const s of sessions) {
    if (s.main) for (const r of Object.values(s.main.msgs)) {
      const a = s.planner ? agg(find(r[0])) : outside;
      addMsg(a, r, "orchestrator"); a.sessions.add(s.sid);
    }
    for (const c of s.subs) {
      const recs = Object.entries(c.msgs).filter(([id]) => !seen.has(id) && seen.add(id)).map(([, r]) => r);
      if (!recs.length) continue;
      const a = s.planner ? agg(find(c.first)) : outside;
      const role = c.meta?.type || "agent";
      const run = { id: c.agent, role, desc: c.meta?.desc || "", models: {}, tok: 0, out: 0, first: c.first, last: c.last, lastCall: 0, steps: role === "ip-executor" ? stepsOf(c.meta?.desc) : [] };
      let lastTs = -1;
      for (const r of recs) {
        addMsg(a, r, role); run.tok += tokOf(r); run.out += r[3]; run.models[r[1]] = (run.models[r[1]] || 0) + 1;
        if (r[0] >= lastTs) { lastTs = r[0]; run.lastCall = tokOf(r); }
      }
      a.byRole[role].runs++;
      a.runs.push(run);
      for (const k of run.steps) { const st = (a.bySteps[k] ||= { tok: 0, runs: 0 }); st.tok += run.tok / run.steps.length; st.runs++; }
      a.sessions.add(s.sid);
    }
  }
  for (const a of [...byPlan.values(), between, outside]) a.runs.sort((x, y) => y.first - x.first);
  return { byPlan, between, outside };
}

/** Bucket hourly totals so a chart never has more than 96 columns; empty buckets stay, so gaps in activity read as gaps. */
export function timeSeries(byHour) {
  const hours = Object.entries(byHour).map(([h, v]) => [Number(h), v]).sort((x, y) => x[0] - y[0]);
  if (!hours.length) return { series: [], size: 1 };
  const span = hours.at(-1)[0] - hours[0][0];
  const size = [1, 2, 3, 6, 12, 24].find((h) => span / (h * 3.6e6) < 96) || 24;
  const B = size * 3.6e6, sums = new Map();
  for (const [h, v] of hours) { const k = Math.floor(h / B) * B; sums.set(k, (sums.get(k) || 0) + v); }
  const series = [];
  for (let k = Math.floor(hours[0][0] / B) * B; k <= hours.at(-1)[0]; k += B) series.push([k, sums.get(k) || 0]);
  return { series, size };
}

// ---------- discovery ----------
function listFiles(dir, depth = 2) {
  const out = [];
  const walk = (d, lvl) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (lvl < depth) walk(p, lvl + 1); continue; }
      let st; try { st = fs.lstatSync(p); } catch { continue; }
      if (!st.isFile()) continue; // symlinks, FIFOs, sockets, devices: never listed, never read
      out.push({ path: p, rel: path.relative(dir, p), ms: st.mtimeMs, size: st.size });
    }
  };
  walk(dir, 0);
  return out.sort((a, b) => b.ms - a.ms);
}

// DECISION plan-2026-12-11T082537-e4f148a0/D-006 — a squash is a single-parent commit with column-0 rows of this
// plan. Do NOT go back to "any commit whose body repeats a step subject" (a merge then relabelled every commit as
// squashed), and do NOT give `into` to a commit the squash body does not list (a later step then read as squashed).
/**
 * One plan's commits from `git log --format=%x1e%h%x1f%P%x1f%cI%x1f%s%x1f%b` output, newest first, plus its newest
 * squash commit, if any.
 * - A plan commit is a commit whose SUBJECT carries this plan's tag (shared parsePlanCommitTag, matched on the 8-hex
 *   hash only, decisions.md D-005). An `iter-N/step-K` path is a step commit (K may read `3R`, `6.1+7.1+8.1`,
 *   `2..5`); any other path (`close`, `iter-2/close`, `completion-fix`, `final-sync`) is a plan commit with no step.
 * - A squash is a single-parent commit, never a merge, whose column-0 body lines `- [tag/path] subject` or
 *   `* [tag/path] subject` list this plan's commits: what squash-plan.mjs writes (with a `Plan: <plan-id>` trailer),
 *   and what a GitHub "squash and merge" is remembered to write (unverified). A commit whose own subject is a step
 *   tag, or whose `Plan:` trailer names other plans only, is never this plan's squash.
 * - A plan commit gets `into` (the squash's hash) only when a squash row covers it: by its `(was <hash>)` prefix, or
 *   by the same tag path and title. A row that no listed commit covers is added with its hash as written (the squash
 *   hash when it has no `(was ...)`) and its own squash's `into`; a row a newer squash also lists is kept once.
 * Contract: (raw: string, planId: string) -> { planCommits: [{ hash, ms, path, iter, step, title, into? }],
 *   squash: { hash, ms, title, count } | null }, where `count` is the newest squash's own row count. Pure; never throws.
 */
export function readPlanCommits(raw, planId) {
  const hash = (/([0-9a-f]{8})$/.exec(String(planId)) || [])[1];
  if (!hash) return { planCommits: [], squash: null };
  const commit = (tag, h, ms, title) => {
    const s = /^iter-(\d+)\/step-([\w.+]+)$/.exec(tag.path);
    return { hash: h, ms, path: tag.path, iter: s ? s[1] : "", step: s ? s[2] : "", title: title.trim() };
  };
  const real = [], squashes = [];
  for (const rec of String(raw).split("\x1e")) {
    const [h, parents = "", iso = "", subject, body = ""] = rec.replace(/^\n/, "").split("\x1f");
    if (!h || subject === undefined) continue;
    const ms = Date.parse(iso) || 0, tag = parsePlanCommitTag(subject);
    if (tag?.path) { if (tag.hash === hash) real.push(commit(tag, h, ms, tag.rest)); continue; }
    if (parents.trim().split(/\s+/).filter(Boolean).length !== 1) continue; // a root or a merge is never a squash
    const named = [...body.matchAll(/^Plan:[^\S\n]*(\S+)[^\S\r\n]*\r?$/gm)].map((m) => m[1]);
    if (named.length && !named.includes(planId)) continue;
    const rows = [];
    for (const line of body.split("\n")) {
      const t = /^[-*] /.test(line) ? parsePlanCommitTag(line.slice(2).trimEnd()) : null;
      if (!t?.path || t.hash !== hash) continue;
      const was = /\s+\(was ([0-9a-f]{4,40})\)$/.exec(t.rest);
      rows.push({ ...commit(t, was ? was[1] : h, ms, was ? t.rest.slice(0, was.index) : t.rest), into: h });
    }
    if (rows.length) squashes.push({ hash: h, ms, title: tag ? tag.rest : subject, rows: rows.reverse() }); // body is oldest first
  }
  squashes.sort((a, b) => b.ms - a.ms);
  const key = (c) => `${c.path}\n${c.title}`;
  const covers = (r, c) => (r.hash !== r.into && (c.hash.startsWith(r.hash) || r.hash.startsWith(c.hash))) || key(r) === key(c);
  const extra = [];
  for (const sq of squashes) for (const r of sq.rows) {
    const hit = real.filter((c) => covers(r, c));
    for (const c of hit) c.into ??= r.into; // newest covering squash wins
    if (!hit.length && !extra.some((e) => key(e) === key(r))) extra.push(r);
  }
  const top = squashes[0];
  return {
    planCommits: [...real, ...extra].sort((a, b) => b.ms - a.ms),
    squash: top ? { hash: top.hash, ms: top.ms, title: top.title, count: top.rows.length } : null,
  };
}

/**
 * The branch and the changed paths from `git status --porcelain=v1 -z -b` output, in git's order.
 * With -z git never quotes or escapes a path, so a name with a space or a non-ASCII letter comes through as written,
 * and a rename or copy entry (R or C in either status column) is followed by one more field, its source path, which
 * is skipped. The `## ` header is the first field: `branch...upstream [ahead 1]`, `No commits yet on <branch>`, or
 * `HEAD (no branch)`.
 * Contract: (raw: string) -> { branch: string, entries: [{ code, file }] }. Pure; never throws; "" gives no entries.
 */
export function parseStatus(raw) {
  const fields = String(raw ?? "").split("\0");
  let branch = "";
  if (fields[0]?.startsWith("## ")) branch = fields.shift().slice(3).split("...")[0].replace(/^No commits yet on /, "");
  const entries = [];
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    if (f.length < 4) continue; // the empty field after the last NUL
    entries.push({ code: f.slice(0, 2).trim(), file: f.slice(3) });
    if (/[RC]/.test(f.slice(0, 2))) i++; // the next field is the source path, not an entry
  }
  return { branch, entries };
}

/** A plans/.current_plan pointer is trusted only when it names a plan id (either grammar) that exists — same rule as bootstrap. */
export function readPointer(plansDir) {
  try {
    const name = fs.readFileSync(path.join(plansDir, ".current_plan"), "utf8").trim();
    return name && ANY_PLAN_ID_RE.test(name) && fs.existsSync(path.join(plansDir, name)) ? name : null;
  } catch { return null; }
}

/** Plan directories and cross-plan ledgers across the given roots, plus closed plans known only from INDEX.md / ledger sections. */
export function discover(roots) {
  const dirs = new Map(), ledgers = new Map(), pointers = new Set();
  for (const root of roots) {
    const pdir = path.join(root, "plans");
    let names = [];
    try { names = fs.readdirSync(pdir); } catch { continue; }
    const ptr = readPointer(pdir);
    if (ptr) pointers.add(ptr);
    for (const n of names) {
      const p = path.join(pdir, n);
      if (/^[A-Z]+\.md$/.test(n) || n === "LESSONS-archive.md") { const ms = mtime(p); if (!ledgers.has(n) || ledgers.get(n).ms < ms) ledgers.set(n, { file: n, path: p, ms }); continue; }
      if (!ANY_PLAN_ID_RE.test(n) || !fs.existsSync(path.join(p, "state.md"))) continue;
      const active = listFiles(p)[0]?.ms || 0;
      // A plan copied into several worktrees shows up more than once — keep the freshest copy.
      if (!dirs.has(n) || dirs.get(n).active < active) dirs.set(n, { name: n, dir: p, root, active });
    }
  }
  const live = [...dirs.values()].sort((a, b) => b.active - a.active);
  const index = new Map();
  for (const line of read(ledgers.get("INDEX.md")?.path).split("\n")) {
    const c = line.split("|").map((s) => s.trim());
    if (ANY_PLAN_ID_RE.test(c[1] || "")) index.set(c[1], { date: c[2], goal: c[3], topics: c[4] });
  }
  const sectionNames = new Set();
  for (const f of ["FINDINGS.md", "DECISIONS.md"]) for (const m of read(ledgers.get(f)?.path).matchAll(/^## (plan[-_]\S+)\s*$/gm)) if (ANY_PLAN_ID_RE.test(m[1])) sectionNames.add(m[1]);
  const archived = [...new Set([...index.keys(), ...sectionNames])].filter((n) => !dirs.has(n))
    .map((n) => ({ name: n, index: index.get(n), start: planStart(n) }));
  return { live, archived, ledgers: [...ledgers.values()], pointers };
}

// ---------- the site ----------
const LEDGER_ORDER = ["SYSTEM.md", "LESSONS.md", "LESSONS-archive.md", "FINDINGS.md", "DECISIONS.md", "ANCHORS.md", "INDEX.md"];
const LEDGER_TITLES = { "SYSTEM.md": "System atlas", "LESSONS.md": "Lessons", "LESSONS-archive.md": "Lessons archive", "FINDINGS.md": "All findings", "DECISIONS.md": "All decisions", "ANCHORS.md": "Decision anchors", "INDEX.md": "Plan index" };
const PHASE_LABEL = { EXPLORE: "Explore", PLAN: "Plan", EXECUTE: "Execute", REFLECT: "Reflect", PIVOT: "Pivot", CLOSE: "Closed" };
const PHASE_VERB = { EXPLORE: "Exploring", PLAN: "Planning", EXECUTE: "Executing", REFLECT: "Reflecting", PIVOT: "Pivoting", CLOSE: "Closed" };
const cap = (p) => (p ? p[0] + p.slice(1).toLowerCase() : "");
const LIVE_WINDOW = 30 * 60 * 1000;

// The temp folder name carries the user id where there is one (POSIX), so each user gets their own;
// Windows has none, and its %TEMP% is already per-user.
export function defaultOut(repo) {
  const owner = typeof process.getuid === "function" ? `-${process.getuid()}` : "";
  return path.join(os.tmpdir(), `iterative-planner-dashboard${owner}`, `${path.basename(repo)}-${sha(repo).slice(0, 8)}`, "dashboard.html");
}
// The one rule for --out, used by parseArgs (exit 2) and createDashboard (throws). The site folder is
// the entry path minus its suffix, so --out must name a .html or .htm file (any case) with a name
// before the suffix; anything else made the entry and the site folder the same path (EISDIR). That name
// cannot be only dots or spaces: "." and ".." make the site folder the current folder or its parent, and
// Windows strips trailing dots and spaces, so there "...", ". " and the like can do the same. A site
// folder that already exists must be one a dashboard run wrote (it holds assets/live.js, the last file a
// run writes), or --out docs.html would replace a project's own docs/index.html. A broken symlink there
// is refused too, since the first write through it would fail with ENOENT.
// Takes the raw value; returns an error message naming it, or null. Never throws, never writes.
// DECISION plan-2026-10-06T182322-ea385857/D-003: reject a bad --out, never normalise it (no appended
// .html, no folder-means-folder/dashboard.html): a guess surprises, and a rejection can be relaxed later.
export function validateOut(raw) {
  const want = `--out must be a .html or .htm file path, such as out/dashboard.html (got "${raw}"`;
  if (/[\\/]$/.test(raw)) return `${want}, which ends in a folder separator)`;
  if (!/[^\\/]\.html?$/i.test(raw)) return `${want})`;
  if (/(^|[\\/])[. ]+\.html?$/i.test(raw)) return `${want}, whose name before the suffix is only dots or spaces)`;
  const entry = path.resolve(raw); // as createDashboard resolves it: "a/../docs.html" is docs.html even if a/ is missing
  try { if (fs.statSync(entry).isDirectory()) return `${want}, which is an existing folder)`; } catch { /* a missing path is fine */ }
  const site = entry.replace(/\.html?$/i, "");
  let st = null; try { st = fs.statSync(site); } catch { /* no site folder yet, or a broken symlink */ }
  if (!st) { try { fs.lstatSync(site); return `${want}, whose site folder "${site}" is a broken symlink)`; } catch { /* nothing there */ } }
  if (st && !st.isDirectory()) return `${want}, whose site folder "${site}" is an existing file)`;
  if (st && !fs.existsSync(path.join(site, "assets", "live.js"))) return `${want}, whose site folder "${site}" already exists and holds no finished dashboard run (no assets/live.js); if an interrupted run left it, remove it, otherwise pick another name)`;
  return null;
}
export function defaultProjectsDir() {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), "projects");
}

/**
 * Create a dashboard writer. Options: repo (default cwd), out (entry .html or .htm), projectsDir (null disables usage),
 * pinned (plan id to treat as live; one naming no plan makes the first generate() throw EDASHBOARD with badArg),
 * now (clock, for tests), worktrees (default true).
 * Returns { generate(): boolean changed, flush(), entry, site }.
 */
export function createDashboard(opts = {}) {
  const bad = opts.out ? validateOut(opts.out) : null;
  if (bad) throw Object.assign(new Error(bad), { code: "EDASHBOARD" });
  const repo = path.resolve(opts.repo || process.cwd());
  const entry = path.resolve(opts.out || defaultOut(repo));
  const base = path.dirname(entry);
  const site = entry.replace(/\.html?$/i, "");
  // With no --out, the folder defaultOut names (two levels above the entry) must stay private to this user.
  const privateRoot = opts.out ? null : path.dirname(path.dirname(entry));
  const now = opts.now || Date.now;
  const projectsDir = opts.projectsDir === undefined ? defaultProjectsDir() : opts.projectsDir;
  const watch = !!opts.watch;
  const OUT = {
    all: path.join(site, "index.html"),
    plan: (name) => path.join(site, "p", `${name}.html`),
    doc: (name, rel) => path.join(site, "p", name, rel.replace(/\.md$/, ".html")),
    archived: (name) => path.join(site, "archived", `${name}.html`),
    ledger: (file) => path.join(site, "ledger", file.replace(/\.md$/, ".html")),
    asset: (name) => path.join(site, "assets", name),
  };
  const href = (from, to) => path.relative(path.dirname(from), to).split(path.sep).join("/") || ".";
  const keyOf = (file) => path.relative(base, file).split(path.sep).join("/");
  const ctx = { repo, entry, base, OUT, href, now, sitemap: { plans: [], ledgers: [], activeName: "" } };

  // Lookups that spawn processes but rarely change: valid for `ttl` ms while `stamp` is unchanged.
  const MEMO = new Map();
  const cached = (key, ttl, stampVal, fn) => {
    const c = MEMO.get(key);
    if (c && c.stamp === stampVal && now() - c.at < ttl) return c.val;
    const val = fn(); MEMO.set(key, { at: now(), stamp: stampVal, val }); return val;
  };
  const roots = () => cached("roots", 60e3, "", () => {
    const out = new Set([repo]);
    if (opts.worktrees !== false) for (const line of git(repo, "worktree", "list", "--porcelain").split("\n")) if (line.startsWith("worktree ")) out.add(path.resolve(line.slice(9).trim()));
    return [...out];
  });
  // The worktree's HEAD reflog changes on every commit or checkout there — a free "did git move?" signal.
  const headStamp = (root) => {
    const dir = cached(`gitdir|${root}`, Infinity, "", () => git(root, "rev-parse", "--absolute-git-dir").trim());
    return dir ? String(mtime(path.join(dir, "logs", "HEAD"))) : "";
  };
  function gitInfo(root, planId, live) {
    const hash = (planId.match(/([0-9a-f]{8})$/) || [])[1] || "";
    // Closed plans: commits do not move, re-check every 5 min. Live plan: when HEAD moves (2 min backstop).
    // `<hash>/` finds every tagged subject and every squash body row; readPlanCommits keeps only this plan's.
    const { planCommits, squash } = cached(`log|${root}|${planId}`, live ? 120e3 : 300e3, live ? headStamp(root) : "", () =>
      readPlanCommits(hash ? git(root, "log", "--all", "-F", `--grep=${hash}/`, "--format=%x1e%h%x1f%P%x1f%cI%x1f%s%x1f%b") : "", planId));
    if (!live) return { branch: "", planCommits, squash, dirty: [] };
    // One process: branch + changes. --no-optional-locks: a refresh never takes the index lock or rewrites the index.
    const { branch, entries } = parseStatus(git(root, "--no-optional-locks", "status", "--porcelain=v1", "-z", "-b"));
    const dirty = entries.filter((d) => !d.file.startsWith("plans/"))
      .map((d) => ({ ...d, ms: mtime(path.join(root, d.file)) }))
      .sort((a, b) => b.ms - a.ms);
    return { branch, planCommits, squash, dirty };
  }

  function build(pick, isActive) {
    const f = (n) => read(path.join(pick.dir, n));
    const state = parseState(f("state.md"));
    const plan = parsePlan(f("plan.md"));
    const summary = parseSummary(f("summary.md"));
    const files = listFiles(pick.dir);
    const latestFile = files[0]?.ms || 0;
    const live = isActive && (state.phase !== "CLOSE" || now() - latestFile < LIVE_WINDOW);
    const g = gitInfo(pick.root, pick.name, live);
    const decisions = parseDecisions(f("decisions.md"));
    const changelog = parseChangelog(f("changelog.md"));
    // Steps: plan.md's list + completion-fix sub-steps (N.K) seen in commits, decisions or the changelog.
    const iter = (state.iteration.match(/\d+/) || ["1"])[0];
    const steps = new Map(plan.steps.map((s) => [s.key, { ...s }]));
    for (const c of g.planCommits) {
      if (c.iter !== iter) continue; // close, completion-fix, final-sync have no iter: in the feed, never a step
      const s = steps.get(c.step) || { key: c.step, title: c.title, source: "fix" };
      s.done = true; s.commit ||= c.hash;
      steps.set(c.step, s);
    }
    for (const d of [...decisions].reverse()) {
      for (const m of d.body.matchAll(new RegExp(`iter-${iter}/step-(\\d+(?:\\.\\d+)*)\`?:?\\s*([^\\n]*)`, "g"))) {
        if (steps.has(m[1]) || !m[1].includes(".")) continue;
        const desc = m[2].replace(/^[.,;)]+\s*/, "").split(/(?<=[a-z)])\.\s/)[0].replace(/\*\*/g, "");
        steps.set(m[1], { key: m[1], title: clip(desc || `Completion fix (${d.id})`, 110), source: "fix", from: d.id, done: false });
      }
    }
    for (const c of changelog) {
      // A changelog line means the edit happened, even for bookkeeping-only steps with no commit.
      const k = (c.step.match(new RegExp(`iter-${iter}/step-(\\d+(?:\\.\\d+)*)`)) || [])[1];
      if (!k) continue;
      const s = steps.get(k);
      if (!s) steps.set(k, { key: k, title: c.why, source: "fix", done: true, commit: /^[0-9a-f]{7}/.test(c.commit) ? c.commit : "" });
      else if (s.source === "fix") s.done = true;
    }
    const reviews = files.filter((x) => {
      const rel = x.rel.split(path.sep).join("/");
      return /^findings\/(review|hygiene)-/.test(rel) && rel.endsWith(".md");
    }).map((x) => {
      const name = path.basename(x.rel, ".md");
      return { rel: x.rel, name, kind: /^hygiene-/i.test(name) ? "Hygiene" : "Review", ms: x.ms, ...parseVerdict(read(x.path)) };
    }).sort(newestFirst);
    // A step whose commit a squash covers shows the squash; its own hash moves to the tooltip. Only a covered commit
    // (one with `into`) is remapped: a step committed after the squash keeps its own hash.
    const squashed = (s) => {
      const c = s.commit && g.planCommits.find((x) => x.into && x.hash !== x.into && (x.hash.startsWith(s.commit) || s.commit.startsWith(x.hash)));
      if (c) { s.was = s.commit; s.commit = c.into; }
      return s;
    };
    return {
      pick, live, state, plan, summary, files, g, decisions, changelog, reviews,
      label: summary.title || plan.title.replace(/^Plan v\d+:\s*/, "") || pick.name,
      started: planStart(pick.name),
      latestMs: Math.max(latestFile, g.dirty[0]?.ms || 0, g.planCommits[0]?.ms || 0, g.squash?.ms || 0),
      closed: state.phase === "CLOSE" ? (state.lastTs || latestFile) : 0,
      progress: parseProgress(f("progress.md")),
      verification: parseVerification(f("verification.md")),
      stepList: [...steps.values()].map(squashed).sort((a, b) => cmpStep(a.key, b.key)),
      stateMs: mtime(path.join(pick.dir, "state.md")),
    };
  }

  // ---- writing: unchanged output is neither re-read nor rewritten; unchanged documents are not re-rendered
  const VERSIONS = {}, LAST = new Map(), RENDERED = new Map();
  // Throws EDASHBOARD unless the private root is a folder owned by this user and closed to others. It runs at
  // the top of generate(), before anything under the root is read (a FIFO planted there would hang the read),
  // and again before every write (a temp cleaner can delete the root during --watch and someone else re-create it).
  const checkRoot = () => {
    if (!privateRoot) return;
    try { fs.mkdirSync(privateRoot, { mode: 0o700 }); } catch (e) { if (e.code !== "EEXIST") throw e; }
    const st = fs.lstatSync(privateRoot), uid = typeof process.getuid === "function" ? process.getuid() : null;
    // DECISION plan-2026-10-06T182322-ea385857/D-002: refuse a loose or foreign folder, never chmod it.
    // chmod follows symlinks, and a folder that was ever open to others may already hold planted entries.
    const why = st.isSymbolicLink() ? "it is a symlink"
      : !st.isDirectory() ? "it is not a folder"
      : uid !== null && st.uid !== uid ? `it belongs to another user (uid ${st.uid})`
      : uid !== null && (st.mode & 0o077) !== 0 ? `other users have access to it (mode ${(st.mode & 0o777).toString(8)})`
      : "";
    if (why) throw Object.assign(new Error(`refusing to use ${privateRoot}: ${why}. Remove it, or pass --out <file.html> to write somewhere else`), { code: "EDASHBOARD" });
  };
  // The only writer. Every write, --out included, goes to a per-process temp name opened exclusively, so a
  // symlink planted there is never followed.
  const writeAtomic = (file, text) => {
    checkRoot();
    fs.mkdirSync(path.dirname(file), privateRoot ? { recursive: true, mode: 0o700 } : { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`, wopts = privateRoot ? { flag: "wx", mode: 0o600 } : { flag: "wx" };
    try { fs.writeFileSync(tmp, text, wopts); } catch (e) {
      if (e.code !== "EEXIST") throw e;
      fs.unlinkSync(tmp); // left by a crashed run whose pid was reused, or planted: never written through
      fs.writeFileSync(tmp, text, wopts);
    }
    try { fs.renameSync(tmp, file); } catch (e) { try { fs.unlinkSync(tmp); } catch { /* already gone */ } throw e; }
  };
  function put(file, html) {
    // Usage figures move on every model call; they sit in <!--v--> fences so pages can reload for them at a slower pace.
    const hash = sha(html), shash = sha(html.replace(/<!--v-->[\s\S]*?<!--\/v-->/g, ""));
    VERSIONS[keyOf(file)] = [hash, shash];
    if (LAST.get(file) === hash) return;
    html = html.replace("__PD_HASH__", hash).replace("__PD_SHASH__", shash);
    if (LAST.has(file) || read(file) !== html) writeAtomic(file, html);
    LAST.set(file, hash);
  }
  function putRaw(file, text) {
    const hash = sha(text);
    if (LAST.get(file) === hash) return;
    if (LAST.has(file) || read(file) !== text) writeAtomic(file, text);
    LAST.set(file, hash);
  }
  function putMemo(file, sig, render) {
    const r = RENDERED.get(file);
    if (r && r.sig === sig) { VERSIONS[keyOf(file)] = r.v; return; }
    put(file, render());
    RENDERED.set(file, { sig, v: VERSIONS[keyOf(file)] });
  }

  // ---- usage cache: only saves re-reading the logs on the next start, so in watch mode it is written at most once a minute
  const CACHE_FILE = OUT.asset("usage-cache.json");
  let usageCache = null, cacheDirty = false, lastPersist = 0, lastSig = "";
  function persistCache() {
    if (!cacheDirty || !usageCache) return;
    writeAtomic(CACHE_FILE, JSON.stringify(usageCache));
    cacheDirty = false; lastPersist = now();
  }
  function collectSessions(rootList) {
    if (!projectsDir) return [];
    if (!usageCache) { try { const j = JSON.parse(read(CACHE_FILE)); if (j.v === 3) usageCache = j; } catch { /* rebuilt below */ } }
    usageCache ||= { v: 3, files: {} };
    const files = transcriptFiles(projectsDir, rootList);
    for (const tf of files) if (scanFile(usageCache, tf)) cacheDirty = true;
    if (cacheDirty && now() - lastPersist > (watch ? 60e3 : 0)) persistCache();
    return sessionsOf(usageCache, files);
  }

  let generatedOnce = false;
  function generate() {
    checkRoot();
    const rootList = roots();
    const { live, archived, ledgers, pointers } = discover(rootList);
    const pinned = opts.pinned && live.find((p) => p.name === opts.pinned);
    // A --plan naming no plan is a bad argument, not a silent switch to another plan. Checked on the first run only:
    // a pinned plan removed later during --watch falls back like an unpinned run instead of stopping the watch.
    if (opts.pinned && !pinned && !generatedOnce) throw Object.assign(new Error(`--plan ${opts.pinned} names no plan with a state.md under plans/ here or in a git worktree`), { code: "EDASHBOARD", badArg: true });
    generatedOnce = true;
    // The live plan: a pinned id, else a plan some worktree's pointer names (freshest first), else the most recent activity.
    const active = pinned || live.find((p) => pointers.has(p.name)) || live[0];
    const models = live.map((p) => build(p, p === active));

    // A plan owns [start, close]; an unclosed older plan runs until the next one starts.
    const windows = [
      ...models.map((m) => ({ name: m.pick.name, start: m.started, end: m.closed || (m.live ? Infinity : 0) })),
      ...archived.map((p) => ({ name: p.name, start: p.start, end: 0 })),
    ].sort((a, b) => a.start - b.start);
    windows.forEach((w, i) => { if (!w.end) w.end = windows[i + 1] ? windows[i + 1].start - 1 : Infinity; });
    const att = attribute(collectSessions(rootList), windows);
    for (const m of models) m.usage = att.byPlan.get(m.pick.name) || newAgg();
    for (const p of archived) p.usage = att.byPlan.get(p.name) || newAgg();
    ctx.usageEnabled = !!projectsDir;

    ctx.sitemap = {
      activeName: active?.name || "",
      pointer: [...pointers][0] || "",
      open: models.filter((m) => m.state.phase !== "CLOSE").sort((a, b) => b.latestMs - a.latestMs).map((m) => {
        const L = splitLabel(m.label);
        return { name: m.pick.name, phase: m.state.phase, out: OUT.plan(m.pick.name), short: L.kicker || clip(L.title, 32), kicker: L.kicker, code: phaseCode(m.label) };
      }),
      owed: models.filter((m) => m.state.phase !== "CLOSE").map((m) => {
        const w = attention(m).find((x) => x.who === "you");
        if (!w) return null;
        const L = splitLabel(m.label);
        return { name: m.pick.name, short: L.kicker || phaseCode(m.label) || clip(L.title, 24), title: w.title, out: OUT.plan(m.pick.name) };
      }).filter(Boolean),
      ledgers: LEDGER_ORDER.map((f) => ledgers.find((l) => l.file === f)).filter(Boolean),
      plans: [
        ...models.map((m) => { const L = splitLabel(m.label); return { name: m.pick.name, ms: m.started, out: OUT.plan(m.pick.name), short: `${L.kicker ? L.kicker + " — " : ""}${clip(L.title, 44)}` }; }),
        ...archived.map((p) => ({ name: p.name, ms: p.start, out: OUT.archived(p.name), short: `${planDateFromId(p.name) || ""} — ${clip(archivedLabel(p), 44)}` })),
      ].sort((a, b) => b.ms - a.ms),
    };

    const search = [];
    const add = (file, title, sub, kind) => search.push({ t: title, s: sub, k: kind, u: keyOf(file) });
    for (const m of models) {
      const L = splitLabel(m.label);
      add(OUT.plan(m.pick.name), `${L.kicker ? L.kicker + " — " : ""}${L.title}`, `${PHASE_LABEL[m.state.phase] || m.state.phase} · ${m.pick.name}`, "Plan");
      for (const f of m.files.filter((x) => x.rel.endsWith(".md"))) add(OUT.doc(m.pick.name, f.rel), f.rel.split(path.sep).join("/"), L.kicker || L.title, "Doc");
      for (const d of m.decisions) search.push({ t: `${d.id} — ${clip(flat(d.decision).replace(/\*\*|`/g, ""), 90)}`, s: L.kicker || L.title, k: "Decision", u: `${keyOf(OUT.doc(m.pick.name, "decisions.md"))}#${d.id}` });
    }
    for (const p of archived) add(OUT.archived(p.name), archivedLabel(p), `Archived · ${p.name}`, "Plan");
    for (const l of ctx.sitemap.ledgers) add(OUT.ledger(l.file), LEDGER_TITLES[l.file] || l.file, l.file, "Ledger");
    add(OUT.all, "All plans", "Overview", "Page");

    const siteSig = sha(JSON.stringify(ctx.sitemap));
    for (const m of models) {
      put(OUT.plan(m.pick.name), renderPlan(ctx, m, OUT.plan(m.pick.name)));
      const L = splitLabel(m.label);
      for (const f of m.files.filter((x) => x.rel.endsWith(".md"))) {
        const out = OUT.doc(m.pick.name, f.rel);
        putMemo(out, `${siteSig}|${f.ms}|${f.size}|${m.label}`, () => renderDoc(ctx, { here: out, current: m.pick.name, title: f.rel.split(path.sep).join("/"), crumbs: `<span>${esc(L.kicker || clip(L.title, 40))}</span><span class="dot-sep"></span><code>${esc(m.pick.name)}</code>`, src: read(f.path), ms: f.ms, source: path.relative(m.pick.root, f.path).split(path.sep).join("/"), back: { href: href(out, OUT.plan(m.pick.name)), label: L.kicker || "Plan" } }));
      }
    }
    const ledgerSig = ledgers.map((l) => l.ms).join(",");
    for (const p of archived) putMemo(OUT.archived(p.name), `${siteSig}|${ledgerSig}|${total(p.usage)}`, () => renderArchived(ctx, p, ledgers, OUT.archived(p.name)));
    for (const l of ctx.sitemap.ledgers) putMemo(OUT.ledger(l.file), `${siteSig}|${l.ms}`, () => renderDoc(ctx, { here: OUT.ledger(l.file), current: "", title: LEDGER_TITLES[l.file] || l.file, crumbs: `<span>Cross-plan ledger</span><span class="dot-sep"></span><code>${esc(l.file)}</code>`, src: read(l.path), ms: l.ms, source: `plans/${l.file}`, back: { href: href(OUT.ledger(l.file), OUT.all), label: "All plans" } }));
    put(OUT.all, renderAll(ctx, models, archived, att, OUT.all));
    const am = models.find((m) => m.pick === active);
    put(entry, am ? renderPlan(ctx, am, entry) : shell(ctx, { title: "Planner", here: entry, current: "", body: `<main id="main" class="wrap"><p class="empty">No plan directories under ${esc(path.join(repo, "plans"))} or its worktrees. Create one with bootstrap.mjs new.</p></main>` }));

    putRaw(OUT.asset("site.css"), CSS);
    putRaw(OUT.asset("site.js"), JS);
    putRaw(OUT.asset("search.js"), `window.__pdSearch=${JSON.stringify(search)};`);
    const aggOut = (a) => ({ inp: a.inp, out: a.out, cr: a.cr, cw: a.cw, msgs: a.msgs, byModel: a.byModel, byRole: a.byRole,
      runs: a.runs.map((r) => ({ id: r.id, role: r.role, desc: r.desc, tok: r.tok, out: r.out, lastCall: r.lastCall, first: r.first, last: r.last })) });
    putRaw(OUT.asset("data.json"), JSON.stringify({
      windows: windows.map((w) => ({ ...w, end: Number.isFinite(w.end) ? w.end : null })),
      plans: models.map((m) => ({ name: m.pick.name, label: m.label, phase: m.state.phase, live: m.live, started: m.started, closed: m.closed,
        steps: { done: m.stepList.filter((s) => s.done).length, total: m.stepList.length }, decisions: m.decisions.length, commits: m.g.planCommits.map((c) => c.hash),
        squash: m.g.squash ? { hash: m.g.squash.hash, from: m.g.squash.count } : null,
        checks: { pass: m.verification.filter((v) => checkVerdict(v.result) === "PASS").length, total: m.verification.length }, usage: aggOut(m.usage) })),
      archived: archived.map((p) => ({ name: p.name, usage: aggOut(p.usage) })),
      between: aggOut(att.between), outside: aggOut(att.outside),
    }, null, 1));
    // Heartbeat + per-page content hashes; open pages poll this and reload only when their own hash changes.
    writeAtomic(OUT.asset("live.js"), `window.__pd={gen:${now()},v:${JSON.stringify(VERSIONS)}};`);
    const sig = JSON.stringify(VERSIONS), changed = sig !== lastSig;
    lastSig = sig;
    return changed;
  }

  return { generate, flush: persistCache, entry, site };
}

// ---------- rendering ----------
const phasePill = (p, live) => `<span class="pill${live ? " is-live" : ""}"><i></i>${esc(PHASE_LABEL[p] || cap(p) || "?")}</span>`;
const tip = (s) => ` data-tip="${esc(s)}"`;
const vol = (s) => `<!--v-->${s}<!--/v-->`;
/** The Commits figure, alike on the plan page, the dock and the overview card. Contract: (g) -> { n, tail }:
 *  tail is "" with no squash, " → 1" when the newest squash lists all n commits, else " (k → 1)" with its own count k. */
const commitFigure = (g) => {
  const n = g.planCommits.length, k = g.squash?.count;
  return { n, tail: !g.squash ? "" : k === n ? " → 1" : ` (${k} → 1)` };
};
const archivedLabel = (p) => { const g = p.index?.goal; return g ? (g.length >= 58 ? g.replace(/\s+\S*$/, "") + "…" : g) : p.name; };
const sectionHead = (id, title, extra = "", link = "") => `<div class="sh" id="${id}"><h2>${title}</h2>${extra ? `<span class="sh-x">${extra}</span>` : ""}${link}</div>`;
const moreLink = (url, label) => `<a class="sh-more" href="${esc(url)}">${esc(label)}${I.arrow}</a>`;
// "D-001 | EXPLORE → PLAN | 2026-10-03" → "D-001 · Explore → Plan"
const tocLabel = (txt) => txt.replace(/\s*\|\s*\d{4}-\d\d-\d\d\s*$/, "").replace(/\s*\|\s*/g, " · ").replace(/\b(EXPLORE|PLAN|EXECUTE|REFLECT|PIVOT|CLOSE)\b/g, (p) => cap(p));

function topbar(ctx, here, current) {
  const { OUT, href, entry, sitemap } = ctx;
  const opts = sitemap.plans.map((p) => `<option value="${esc(href(here, p.out))}"${p.name === current ? " selected" : ""}>${esc(p.short)}${p.name === sitemap.activeName ? "  ● live" : ""}</option>`).join("");
  return `<header class="bar"><div class="bar-in">
    <a class="brand" href="${esc(href(here, entry))}" aria-label="Planner — live plan">${I.mark}<span>Planner</span></a>
    <label class="switch"><span class="vh">Switch plan</span><select onchange="if(this.value)location.href=this.value">${current ? "" : '<option value="" selected>Jump to a plan…</option>'}${opts}</select>${I.chev}</label>
    <nav class="bar-r" aria-label="Site">
      <a class="live-pill" id="live-pill" href="${esc(href(here, entry))}" title="Live updates"><i></i><span>Live</span></a>
      <a class="bar-link hide-sm${here === OUT.all ? " cur" : ""}" href="${esc(href(here, OUT.all))}">All plans</a>
      <button class="icon-btn" type="button" data-open-search aria-label="Search" title="Search">${I.search}</button>
      <details class="menu"><summary class="icon-btn" aria-label="More">${I.dots}</summary>
        <div class="menu-pop">
          <a href="${esc(href(here, OUT.all))}">All plans</a>
          <div class="menu-h">Cross-plan ledgers</div>
          ${sitemap.ledgers.map((l) => `<a href="${esc(href(here, OUT.ledger(l.file)))}">${esc(LEDGER_TITLES[l.file] || l.file)}</a>`).join("")}
          <div class="menu-h">Appearance</div>
          <div class="seg" role="group" aria-label="Theme"><button type="button" data-theme-set="auto">Auto</button><button type="button" data-theme-set="light">Light</button><button type="button" data-theme-set="dark">Dark</button></div>
          <div class="menu-h">Live updates</div>
          <div class="seg" role="group" aria-label="Live updates"><button type="button" data-live-set="on">On</button><button type="button" data-live-set="off">Paused</button></div>
        </div>
      </details>
    </nav>
  </div></header>`;
}

function openBar(ctx, here, current) {
  const open = [...(ctx.sitemap.open || [])].sort((a, b) => {
    const n = (p) => { const m = String(p.code || "").match(/(\d+)([A-Za-z])?/); return m ? +m[1] * 100 + (m[2] ? m[2].toLowerCase().charCodeAt(0) - 96 : 0) : 9999; };
    return n(a) - n(b);
  });
  const ptr = ctx.sitemap.pointer;
  if (!open.length) return "";
  const chips = open.map((p) => {
    const on = p.name === current;
    const proto = p.name === ptr;
    const tip = [p.kicker || p.short, PHASE_LABEL[p.phase] || p.phase, proto ? "protocol pointer (.current_plan)" : ""].filter(Boolean).join(" · ");
    return `<a class="open-chip ph-${esc(String(p.phase).toLowerCase())}${on ? " on" : ""}${proto ? " proto" : ""}" href="${esc(ctx.href(here, p.out))}" title="${esc(tip)}"><b>${esc(p.code || p.short)}</b><em>${esc(PHASE_LABEL[p.phase] || p.phase)}</em>${proto ? '<span class="open-ptr">ptr</span>' : ""}</a>`;
  }).join("");
  return `<div class="openbar"><div class="wrap openbar-in"><span class="openbar-k">Open</span><div class="open-chips">${chips}</div></div></div>`;
}

function shell(ctx, { title, here, current, body, live = false, dock = "" }) {
  const a = (n) => esc(ctx.href(here, ctx.OUT.asset(n)));
  const baseHref = ctx.href(here, path.join(ctx.base, "x")).replace(/x$/, "");
  const bar = openBar(ctx, here, current);
  const hasOpen = bar !== "";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<title>${esc(title)}</title>
<script>try{var t=localStorage.getItem('pd-theme');if(t==='light'||t==='dark')document.documentElement.dataset.theme=t}catch(e){}</script>
<link rel="stylesheet" href="${a("site.css")}">
</head>
<body data-key="${esc(ctx.href(path.join(ctx.base, "x"), here))}" data-hash="__PD_HASH__" data-shash="__PD_SHASH__" data-base="${esc(baseHref)}" data-livejs="${a("live.js")}" data-live="${live ? 1 : 0}"${hasOpen ? ' class="has-open"' : ""}>
<a class="skip" href="#main">Skip to content</a>
${topbar(ctx, here, current)}
${bar}
${dock}
${body}
<div class="tip" id="tip" role="tooltip" hidden></div>
<div class="palette" id="palette" hidden><div class="pal-box" role="dialog" aria-label="Search">
  <div class="pal-in">${I.search}<input id="pal-q" type="search" placeholder="Search plans, documents, decisions…" autocomplete="off" spellcheck="false"></div>
  <ul id="pal-list" role="listbox"></ul>
</div></div>
<script src="${a("search.js")}" defer></script>
<script src="${a("site.js")}" defer></script>
</body></html>`;
}

function phaseRail(state, live, compact = false) {
  const order = ["EXPLORE", "PLAN", "EXECUTE", "REFLECT", ...(state.visits.PIVOT ? ["PIVOT"] : []), "CLOSE"];
  const curIdx = order.indexOf(state.phase);
  if (compact) {
    return `<ol class="dock-rail" aria-hidden="true">${order.map((p, i) => {
      const n = state.visits[p] || (p === "EXPLORE" && curIdx >= 0 ? 1 : 0);
      const cls = p === state.phase ? "cur" : n || i < curIdx ? "done" : "todo";
      return `<li class="${cls}"><i></i></li>`;
    }).join("")}</ol>`;
  }
  return `<ol class="rail${live ? " is-live" : ""}" aria-label="Phases">${order.map((p, i) => {
    const n = state.visits[p] || (p === "EXPLORE" && curIdx >= 0 ? 1 : 0);
    const cls = p === state.phase ? "cur" : n || i < curIdx ? "done" : "todo";
    return `<li class="${cls}"${p === state.phase ? ' aria-current="step"' : ""}><span class="node"></span><span class="rl">${cap(p)}</span><span class="rc">${n > 1 ? `×${n}` : ""}</span></li>`;
  }).join("")}</ol>`;
}

const TOKEN_TYPES = [
  { key: "cr", label: "Cache reads", note: "context re-read from the prompt cache", cls: "s1" },
  { key: "fresh", label: "Fresh input", note: "uncached input + cache writes", cls: "s2" },
  { key: "out", label: "Output", note: "tokens the models wrote", cls: "s3" },
];
const typeVal = (a, k) => (k === "fresh" ? a.inp + a.cw : a[k]);

function usageBlock(ctx, a, { scope = "plan" } = {}) {
  const tot = total(a);
  if (!ctx.usageEnabled) return '<p class="empty">Usage is turned off (--no-usage).</p>';
  if (!tot) return `<p class="empty">No Claude Code session logs found for this ${scope === "plan" ? "plan" : "repo"}. Usage is read from <code>&lt;config&gt;/projects</code> (<code>$CLAUDE_CONFIG_DIR</code> or <code>~/.claude</code>).</p>`;
  const roles = Object.entries(a.byRole).sort((x, y) => y[1].tok - x[1].tok);
  const models = Object.entries(a.byModel).sort((x, y) => y[1].tok - x[1].tok);
  const maxRole = roles[0]?.[1].tok || 1;
  const { series, size } = timeSeries(a.byHour);
  const maxH = Math.max(...series.map((x) => x[1]), 1);
  const multiDay = series.length && series.at(-1)[0] - series[0][0] > 20 * 3.6e6;
  const fmtBucket = (h) => new Date(h).toLocaleString("en-GB", size >= 24 ? { day: "numeric", month: "short" } : { weekday: "short", hour: "2-digit", minute: "2-digit" }) + (size > 1 && size < 24 ? `–${new Date(h + size * 3.6e6).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}` : "");
  const fmtTick = (h) => new Date(h).toLocaleString("en-GB", size >= 24 ? { day: "numeric", month: "short" } : multiDay ? { weekday: "short", hour: "2-digit", minute: "2-digit" } : { hour: "2-digit", minute: "2-digit" });
  const ticks = series.length > 2 ? [series[0][0], series[Math.floor((series.length - 1) / 2)][0], series.at(-1)[0]] : series.map((x) => x[0]);
  const per = size === 1 ? "per hour" : size === 24 ? "per day" : `per ${size} hours`;
  return `
  <div class="usage">
    <div class="u-hero">
      <div class="u-total"><span class="u-n">${fmtN(tot)}</span><span class="u-l">tokens · ${a.msgs.toLocaleString("en-GB")} model calls${a.runs.length ? ` · ${a.runs.length} agent runs` : ""}</span></div>
      <div class="u-models" aria-label="Models">${models.map(([m, v]) => `<span class="chip"${tip(`${modelName(m)}\n${fmtN(v.tok)} tokens · ${fmtN(v.out)} output\n${v.msgs.toLocaleString("en-GB")} calls · ${pctLabel(v.tok, tot)} of usage`)}>${esc(modelName(m))}<b>${esc(pctLabel(v.tok, tot))}</b></span>`).join("")}</div>
    </div>
    <div class="stack" role="img" aria-label="${esc(`Token mix: ${TOKEN_TYPES.map((ty) => `${ty.label} ${pctLabel(typeVal(a, ty.key), tot)}`).join(", ")}`)}">${TOKEN_TYPES.map((ty) => { const v = typeVal(a, ty.key); return v ? `<span class="mix ${ty.cls}" style="flex-grow:${v}"${tip(`${ty.label} — ${fmtN(v)} (${pctLabel(v, tot)})\n${ty.note}`)}></span>` : ""; }).join("")}</div>
    <ul class="legend">${TOKEN_TYPES.map((ty) => { const v = typeVal(a, ty.key); return `<li${tip(ty.note)}><i class="sw ${ty.cls}"></i><span>${ty.label}</span><b>${fmtN(v)}</b><em>${esc(pctLabel(v, tot))}</em></li>`; }).join("")}</ul>
    <div class="u-grid">
      <div>
        <div class="u-h">By agent</div>
        <ul class="hbars">${roles.map(([r, v]) => `<li${tip(`${roleName(r)}\n${fmtN(v.tok)} tokens · ${fmtN(v.out)} output\n${v.runs ? `${v.runs} run${v.runs > 1 ? "s" : ""} · ` : ""}${v.msgs.toLocaleString("en-GB")} calls`)}><span class="hb-l">${esc(roleName(r))}${v.runs ? `<em>${v.runs}×</em>` : ""}</span><span class="hb-t"><span style="width:${Math.max(0.6, pct(v.tok, maxRole)).toFixed(2)}%"></span></span><span class="hb-v">${fmtN(v.tok)}</span></li>`).join("")}</ul>
      </div>
      <div>
        <div class="u-h">Over time <span>tokens ${per}</span></div>
        <div class="cols" role="img" aria-label="Tokens ${per}">${series.map(([h, v]) => `<span class="col"${tip(`${fmtBucket(h)}\n${v ? fmtN(v) + " tokens" : "no activity"}`)}><span style="height:${v ? Math.max(2, pct(v, maxH)).toFixed(1) : 0}%"></span></span>`).join("")}</div>
        <div class="cols-x" aria-hidden="true">${series.map(([h], i) => `<span>${ticks.includes(h) ? `<b class="${i === 0 ? "first" : i === series.length - 1 ? "last" : "mid"}">${esc(fmtTick(h))}</b>` : ""}</span>`).join("")}</div>
        <details class="tview"><summary>Show as table</summary><div class="tbl"><table><thead><tr><th>${size >= 24 ? "Day" : "Time"}</th><th class="num">Tokens</th></tr></thead><tbody>${series.filter((x) => x[1]).map(([h, v]) => `<tr><td>${esc(fmtBucket(h))}</td><td class="num">${fmtN(v)}</td></tr>`).join("")}</tbody></table></div></details>
      </div>
    </div>
    ${a.runs.length ? `
    <details class="runs" data-id="runs-${scope}">
      <summary><span>Agent runs</span><em>${a.runs.length}</em>${I.chev}</summary>
      <ul>${a.runs.map((r) => `<li><span class="r-role">${esc(roleName(r.role))}</span><span class="r-desc">${esc(r.desc || "—")}</span><span class="r-meta">${Object.keys(r.models).map((m) => esc(modelName(m))).join(", ")} · ${fmtDur(r.last - r.first)} · ${t(r.first)}</span><span class="r-tok">${fmtN(r.tok)}</span></li>`).join("")}</ul>
    </details>` : ""}
    <p class="foot">From Claude Code's session logs. ${scope === "plan" ? "Only planner sessions count, assigned to this plan by time window; each sub-agent run stays whole. “Orchestrator” is the main session thread." : "Only planner sessions count, assigned to plans by time window."}</p>
  </div>`;
}

function renderPlan(ctx, m, here) {
  const { OUT, href } = ctx;
  const { pick, state, plan, progress, decisions, changelog, verification, g, files, stepList, summary, usage, reviews = [] } = m;
  const docHref = (rel) => esc(href(here, OUT.doc(pick.name, rel)));
  const docUrl = (rel) => href(here, OUT.doc(pick.name, rel));
  const done = stepList.filter((s) => s.done).length;
  const pending = stepList.filter((s) => !s.done);
  const lastEdit = changelog.at(-1);
  const lastCommit = g.planCommits[0];
  const cf = commitFigure(g);
  const latestDecision = decisions[0];
  const L = splitLabel(m.label);
  const verb = state.phase === "CLOSE" && m.live ? "Closing" : PHASE_VERB[state.phase] || cap(state.phase);
  const executing = state.phase === "EXECUTE" && pending.length;
  const nextStep = executing ? (pending.find((s) => s.current) || pending[0]) : null;
  const waits = attention(m);
  const wait = waitingOnYou(m);
  const reviewBad = newestBad(reviews, "Review");
  const head = wait?.kind === "approve" ? { verb: "Waiting for you", detail: "Approve this plan to start Execute." }
    : wait?.kind === "owner-step" ? { verb: "Waiting for you", detail: wait.detail }
    : wait?.kind === "decide-review" ? { verb: "Review needs work", detail: `Waiting on you. ${wait.detail}` }
    : state.phase === "REFLECT" && reviewBad ? { verb: "Review needs work", detail: reviewBad.label }
    : wait?.kind === "confirm-close" ? { verb: "Waiting for you", detail: "Confirm Close, or send it back for fixes." }
    : nextStep ? { verb: `${verb} step ${nextStep.key}`, detail: nextStep.title }
    : { verb, detail: state.lastDetail || state.step };
  const waitKeys = new Set((wait?.steps || []).map((s) => s.key));
  const passCount = verification.filter((v) => checkVerdict(v.result) === "PASS").length;
  const pendingCount = verification.filter((v) => checkVerdict(v.result) === "PENDING").length;
  const failCount = verification.filter((v) => checkVerdict(v.result) === "FAIL").length;
  const checksTemplate = verification.length > 0 && pendingCount === verification.length;
  const tokens = total(usage);
  const models = Object.entries(usage.byModel).sort((x, y) => y[1].tok - x[1].tok).map(([k]) => modelName(k));
  const end = m.closed || m.latestMs;
  const showNow = m.live || !summary.bottomLine;
  const youN = waits.filter((w) => w.who === "you").length;
  const skip = hygieneSkipOf(state);
  const pairs = pairReviews(reviews);
  const latestReview = reviews[0];

  const header = `
  <section class="hero wrap" id="overview">
    <div class="eyebrow">${L.kicker ? `<span>${esc(L.kicker)}</span><span class="dot-sep"></span>` : ""}<code>${esc(pick.name)}</code></div>
    <h1>${inline(L.title)}</h1>
    ${L.note ? `<p class="h1-note">${esc(L.note)}</p>` : ""}
    <div class="meta">${phasePill(state.phase, m.live)}<span>Started ${t(m.started)}</span>${m.closed ? `<span>Closed after ${fmtDur(m.closed - m.started)}</span>` : m.live ? `<span>Running for <span data-since="${m.started}">${fmtDur(m.latestMs - m.started)}</span></span>` : ""}<span>Last activity ${t(m.latestMs)}</span>${models.length ? vol(`<span class="hide-sm">${esc(models.join(" · "))}</span>`) : ""}</div>
    ${phaseRail(state, m.live)}
    <dl class="kpis">
      <div><dt>Steps</dt><dd>${done}<small>/${stepList.length}</small></dd><div class="mini" aria-hidden="true">${stepList.map((s) => `<i class="${s.done ? "on" : ""}"></i>`).join("")}</div></div>
      <div><dt>Decisions</dt><dd>${decisions.length}</dd></div>
      <div><dt>Commits</dt><dd>${cf.n}${cf.tail ? `<small>${esc(cf.tail)}</small>` : ""}</dd></div>
      <div><dt>Checks</dt><dd>${verification.length ? `${passCount}<small>/${verification.length}</small>` : "—"}</dd></div>
      <div><dt>Tokens</dt><dd>${vol(tokens ? fmtN(tokens) : "—")}</dd></div>
      <div><dt>${m.closed ? "Duration" : "Elapsed"}</dt><dd>${fmtDur(end - m.started)}</dd></div>
    </dl>
  </section>`;

  const tabs = `<nav class="tabs" aria-label="Sections"><div class="wrap tabs-in">
    ${waits.length || (pick.name === ctx.sitemap.activeName && (ctx.sitemap.owed || []).some((o) => o.name !== pick.name)) ? `<a href="#waiting">${youN ? "Waiting on you" : "Needs attention"}</a>` : ""}<a href="#now">${showNow ? "Now" : "Outcome"}</a><a href="#steps">Steps</a><a href="#usage">Usage</a><a href="#decisions">Decisions</a><a href="#timeline">Timeline</a>${reviews.length || skip ? '<a href="#reviews">Review + hygiene</a>' : ""}<a href="#documents">Documents</a>${verification.length ? '<a href="#checks">Checks</a>' : ""}<a href="#activity">Activity</a>
  </div></nav>`;

  const signals = [
    latestReview && `<li><span class="sg-k">Latest ${latestReview.kind.toLowerCase()}</span><div><a href="${docHref(latestReview.rel)}">${esc(latestReview.name)}</a>${latestReview.label ? ` <span class="tag rv-${latestReview.tone}"><i></i>${esc(latestReview.label)}</span>` : ""} <span class="muted">${t(latestReview.ms)}</span></div></li>`,
    latestDecision && `<li><span class="sg-k">Latest decision</span><div><a href="${docHref("decisions.md")}#${esc(latestDecision.id)}" class="mono">${esc(latestDecision.id)}</a> <span class="muted">${esc(latestDecision.phase)}</span><p>${inline(clip(flat(latestDecision.decision), 260))}</p></div></li>`,
    g.squash && `<li><span class="sg-k">Squashed into</span><div><code>${esc(g.squash.hash)}</code> <span class="muted">${g.squash.count} commit${g.squash.count === 1 ? "" : "s"} · ${t(g.squash.ms)}</span><p>${inline(g.squash.title)}</p></div></li>`,
    lastCommit && !lastCommit.into && `<li><span class="sg-k">Last commit</span><div><code>${esc(lastCommit.hash)}</code> <span class="muted">${lastCommit.step ? `step ${esc(lastCommit.step)}` : esc(lastCommit.path)} · ${t(lastCommit.ms)}</span><p>${inline(lastCommit.title)}</p></div></li>`,
    lastEdit && `<li><span class="sg-k">Last edit</span><div><code>${esc(lastEdit.file)}</code> <span class="muted">${esc(lastEdit.step.replace(/^iter-\d+\//, ""))} · ${t(Date.parse(lastEdit.utc))}</span><p>${inline(clip(lastEdit.why, 200))}</p></div></li>`,
  ].filter(Boolean).join("");
  const upNext = pending.filter((s) => s !== nextStep).slice(0, 2);
  const whoLabel = { you: "You", agents: "Agents", blocked: "Blocked", note: "Note" };
  const others = (pick.name === ctx.sitemap.activeName ? (ctx.sitemap.owed || []).filter((o) => o.name !== pick.name) : []);
  const waitSec = (waits.length || others.length) ? `
  <section class="wait" id="waiting">
    ${waits.length ? `<div class="sh"><h2>${youN ? "Waiting on you" : "Needs attention"}</h2>${youN ? `<span class="sh-x">${youN} need you</span>` : ""}</div>
    <ul class="wait-list">${waits.map((w) => `<li class="who-${esc(w.who)}"><span class="wait-who">${esc(whoLabel[w.who] || w.who)}</span><div><b>${esc(w.title)}</b>${w.detail ? `<p>${inline(clip(w.detail, 240))}</p>` : ""}</div></li>`).join("")}</ul>` : ""}
    ${others.length ? `<div class="sh across-h"><h2>Other open plans</h2><span class="sh-x">${others.length} still need you</span></div>
    <ul class="wait-list">${others.map((o) => `<li class="who-you"><span class="wait-who">${esc(o.short)}</span><div><b><a href="${esc(href(here, o.out))}">${esc(o.title)}</a></b></div></li>`).join("")}</ul>` : ""}
  </section>` : "";
  const now = showNow ? `
  <section class="now${m.live ? " is-live" : ""}">
    <div class="sh" id="now"><h2>${m.live ? '<span class="pulse"></span>Right now' : "Where it stopped"}</h2></div>
    <p class="now-h"><span>${esc(head.verb)}</span>${head.detail ? ` — ${inline(clip(head.detail, 160))}` : ""}</p>
    ${upNext.length ? `<p class="now-next"><span class="muted">Up next</span> ${upNext.map((s) => `<span class="mono">${esc(s.key)}</span> ${inline(clip(s.title, 80))}`).join(" · ")}</p>` : ""}
    ${g.dirty.length ? `<div class="inflight"><div class="sg-k">Uncommitted in ${esc(path.basename(pick.root))} — work in flight</div><ul>${g.dirty.slice(0, 6).map((d) => `<li><code>${esc(d.code)}</code><span>${esc(d.file)}</span>${t(d.ms)}</li>`).join("")}</ul></div>` : ""}
    ${progress.blocked.length ? `<div class="blocked"><div class="sg-k">Blocked</div><ul>${progress.blocked.map((i) => `<li>${inline(i)}</li>`).join("")}</ul></div>` : ""}
    <ul class="signals">${signals}</ul>
    ${m.live && m.latestMs - m.stateMs > 5 * 60 * 1000 ? `<p class="foot">state.md was last written ${t(m.stateMs)}; there is newer activity, so the phase line may lag.</p>` : ""}
  </section>` : "";
  const outcome = summary.bottomLine ? `
  <section class="outcome">
    ${sectionHead(showNow ? "outcome" : "now", "Outcome", "", moreLink(docUrl("summary.md"), "Full summary"))}
    <p class="lede">${inline(summary.bottomLine)}</p>
    ${summary.outcome ? `<details class="disclose" data-id="outcome-${esc(pick.name)}"><summary>Read the outcome section${I.chev}</summary><div class="md">${mdToHtml(summary.outcome).html}</div></details>` : ""}
  </section>` : "";

  const goalItems = plan.goal.split("\n").filter((l) => /^\d+\.\s/.test(l)).map((l) => l.replace(/^\d+\.\s/, ""));
  const goal = plan.goal ? `
  <section>
    ${sectionHead("goal", "Goal", "", moreLink(docUrl("plan.md"), "plan.md"))}
    ${goalItems.length ? `<ol class="goal">${goalItems.map((x) => `<li>${inline(x)}</li>`).join("")}</ol>` : `<div class="md clamp">${mdToHtml(clip(plan.goal, 1400)).html}</div>`}
  </section>` : "";

  const nextKey = m.live && nextStep ? nextStep.key : null;
  const steps = `
  <section>
    ${sectionHead("steps", "Steps", `${done} of ${stepList.length} done`, moreLink(docUrl("plan.md"), "plan.md"))}
    <ol class="steps">${stepList.map((s) => {
      const u = usage.bySteps[s.key];
      const owed = waitKeys.has(s.key) && !s.done;
      const tags = [
        s.risk && `<span class="tag risk-${esc(s.risk.toLowerCase())}"><i></i>${esc(s.risk.toLowerCase())} risk</span>`,
        (owed || s.irreversible) && `<span class="tag">${owed ? "waiting on you" : "irreversible"}</span>`,
        s.source === "fix" && `<span class="tag">completion fix${s.from ? ` · <a href="${docHref("decisions.md")}#${esc(s.from)}">${esc(s.from)}</a>` : ""}</span>`,
      ].filter(Boolean).join("");
      return `<li class="${s.done ? "done" : "todo"}${s.source === "fix" ? " fix" : ""}${s.key === nextKey ? " next" : ""}">
        <span class="st">${s.done ? I.check : ""}</span><span class="k">${esc(s.key)}</span>
        <div class="sb"><div class="stt">${inline(s.title)}</div>${tags ? `<div class="tags">${tags}</div>` : ""}</div>
        <div class="sr">${s.commit ? `<code${s.was ? tip(`Squashed after close. This step was commit ${s.was}`) : ""}>${esc(s.commit)}</code>` : ""}${u ? vol(`<span class="tk"${tip(`Executor tokens for step ${s.key}${u.runs > 1 ? ` (${u.runs} runs)` : ""}`)}>${fmtN(u.tok)}</span>`) : ""}</div>
      </li>`;
    }).join("")}</ol>
  </section>`;

  const usageSec = `<section>${vol(sectionHead("usage", "Usage", tokens ? `${fmtN(tokens)} tokens` : "") + usageBlock(ctx, usage, { scope: "plan" }))}</section>`;

  const decs = `
  <section>
    ${sectionHead("decisions", "Decisions", String(decisions.length), moreLink(docUrl("decisions.md"), "decisions.md"))}
    <div class="acc">${decisions.map((d, i) => `
      <details data-id="dec-${esc(pick.name)}-${esc(d.id)}"${i === 0 && m.live ? " open" : ""}>
        <summary><span class="mono">${esc(d.id)}</span><span class="acc-t">${inline(clip(flat(d.decision), 150))}</span><span class="acc-m">${esc(d.phase.replace(/\s*\(.*$/, ""))}</span>${I.chev}</summary>
        <div class="acc-b">${["context", "decision", "tradeoff", "reasoning"].filter((k) => d[k]).map((k) => `<div class="field"><div class="fl">${{ context: "Context", decision: "Decision", tradeoff: "Trade-off", reasoning: "Reasoning" }[k]}</div><div class="md">${mdToHtml(d[k]).html}</div></div>`).join("")}
        <a class="sh-more" href="${docHref("decisions.md")}#${esc(d.id)}">Open in decisions.md${I.arrow}</a></div>
      </details>`).join("")}</div>
  </section>`;

  const timeline = `
  <section>
    ${sectionHead("timeline", "Timeline", `${state.hist.length} entries · newest first`, moreLink(docUrl("state.md"), "state.md"))}
    <ol class="tl">${[...state.hist].reverse().map((h) => {
      const tr = h.text.match(/^([A-Z]+\s*→\s*[A-Z]+)\s*(.*)$/);
      const ts = Date.parse((h.text.match(ISO_RE) || [])[0] || "") || 0;
      // The time goes first, with its own parentheses when it has them (`HYGIENE SKIP (<time>): x`, `awaiting user (<time>)`),
      // then the outer parentheses: stripping the `)` first left `awaiting user (` behind (D5).
      const rest = (tr ? tr[2] : h.text).replace(TIMELINE_TIME_RE, "").replace(/^\(|\)$/g, "").replace(/[,\s]+$/, "").replace(/^[:,\s]+/, "");
      // A note line (SPAWN, HYGIENE SKIP, SQUASH) keeps its time too: for a SPAWN line the start time is the whole point.
      return `<li class="${tr ? "tr" : "note"}"><span class="tl-n"></span><div>${tr ? `<span class="tl-h">${esc(tr[1].replace(/\s*→\s*/, " → "))}</span>${ts ? ` <span class="muted">${t(ts)}</span>` : ""}` : ""}<p>${inline(rest)}${!tr && ts ? ` <span class="muted">${t(ts)}</span>` : ""}</p>${h.sub.length ? `<p class="tl-sub">${h.sub.map(inline).join("<br>")}</p>` : ""}</div></li>`;
    }).join("")}</ol>
  </section>`;

  const order = ["summary.md", "plan.md", "progress.md", "state.md", "verification.md", "decisions.md", "changelog.md", "findings.md"];
  const mdFiles = files.filter((f) => f.rel.endsWith(".md"));
  const groups = [
    ["Plan files", mdFiles.filter((f) => !f.rel.includes(path.sep)).sort((a, b) => ((order.indexOf(a.rel) + 1) || 99) - ((order.indexOf(b.rel) + 1) || 99) || a.rel.localeCompare(b.rel))],
    ["Findings & reviews", mdFiles.filter((f) => f.rel.startsWith(`findings${path.sep}`)).sort((a, b) => a.ms - b.ms)],
    ["Checkpoints", mdFiles.filter((f) => f.rel.startsWith(`checkpoints${path.sep}`)).sort((a, b) => a.rel.localeCompare(b.rel))],
  ];
  const docs = `
  <section>
    ${sectionHead("documents", "Documents", String(mdFiles.length))}
    ${groups.filter(([, list]) => list.length).map(([name, list]) => `
      <div class="grp">${name}</div>
      <ul class="docs">${list.map((f) => `<li><a href="${docHref(f.rel)}">${I.file}<span>${esc(f.rel.replace(/^(findings|checkpoints)[\\/]/, "").replace(/\.md$/, ""))}</span><em>${Math.max(1, Math.round(f.size / 1024))} KB · ${t(f.ms)}</em></a></li>`).join("")}</ul>`).join("")}
  </section>`;

  const vTag = (r) => r?.label ? `<span class="tag rv-${r.tone}"><i></i>${esc(r.label)}</span>` : '<span class="muted">no verdict</span>';
  const reviewsSec = (reviews.length || skip) ? `
  <section>
    ${sectionHead("reviews", "Review + hygiene", pairs.length ? `${pairs.length} pass${pairs.length > 1 ? "es" : ""}` : "")}
    <ul class="rv pair">${pairs.map((g) => `
      <li>
        <span class="rv-k">${esc(g.id)}</span>
        <div class="pair-cols">
          <div><span class="muted">Review</span>${g.review ? `<a href="${docHref(g.review.rel)}">${esc(g.review.name)}</a>${vTag(g.review)}${t(g.review.ms)}` : '<span class="muted">none this pass</span>'}</div>
          <div><span class="muted">Hygiene</span>${g.hygiene ? `<a href="${docHref(g.hygiene.rel)}">${esc(g.hygiene.name)}</a>${vTag(g.hygiene)}${t(g.hygiene.ms)}` : '<span class="muted">no sweep</span>'}</div>
        </div>
      </li>`).join("")}
      ${skip && !reviews.some((r) => r.kind === "Hygiene") ? `<li><span class="rv-k">Hygiene</span><div class="pair-cols"><div><span class="muted">This reflect</span><span class="tag rv-na"><i></i>Skipped</span><p class="muted">${inline(clip(skip.text.replace(/^-?\s*HYGIENE SKIP[^:]*:\s*/i, ""), 220))}</p></div></div></li>` : ""}
    </ul>
  </section>` : "";

  const checkExtra = checksTemplate
    ? (["REFLECT", "CLOSE"].includes(state.phase) ? `${pendingCount} still PENDING — PLAN template`
      : state.phase === "PLAN" ? "PLAN template"
      : `${pendingCount} pending`)
    : `${passCount} of ${verification.length} pass${failCount ? ` · ${failCount} fail` : ""}${pendingCount ? ` · ${pendingCount} pending` : ""}`;
  const checks = verification.length ? `
  <section>
    ${sectionHead("checks", "Checks", checkExtra, moreLink(docUrl("verification.md"), "verification.md"))}
    <ul class="checks">${verification.map((v) => { const w = checkVerdict(v.result), ok = w === "PASS", bad = w === "FAIL", pend = w === "PENDING"; return `<li${tip(v.evidence)}><span class="res ${ok ? "ok" : bad ? "bad" : pend ? "pend" : "na"}">${ok ? I.check : bad ? I.cross : ""}<b>${esc(ok ? "Pass" : bad ? "Fail" : pend ? "Pending" : v.result || "—")}</b></span><span>${inline(clip(v.criterion, 130))}</span></li>`; }).join("")}</ul>
    <p class="foot">${checksTemplate && ["REFLECT", "CLOSE"].includes(state.phase) ? "These rows are still the PLAN template. The verifier has not filled them in. " : ""}verification.md written ${t(mtime(path.join(pick.dir, "verification.md")))}${m.live && !checksTemplate ? " — it may predate the latest fixes" : ""}.</p>
  </section>` : "";

  const activity = `
  <section>
    ${sectionHead("activity", "Activity")}
    ${g.planCommits.length ? `<div class="grp">Commits${g.squash ? ` <span class="muted">· ${g.squash.count} squashed into</span> <code>${esc(g.squash.hash)}</code>` : ""}</div><ul class="feed">${g.planCommits.slice(0, 24).map((c) => `<li><code>${esc(c.hash)}</code><div><span class="mono k">${esc(c.step || c.path)}</span> ${inline(clip(c.title, 110))}</div>${t(c.ms)}</li>`).join("")}</ul>` : ""}
    ${changelog.length ? `<div class="grp">Ledger edits <span class="muted">· ${changelog.length} total</span> <a class="grp-more" href="${docHref("changelog.md")}">changelog.md</a></div><ul class="feed">${changelog.slice(-8).reverse().map((c) => `<li><code>${esc(c.step.replace(/^iter-\d+\/step-/, ""))}</code><div><span class="path">${esc(c.file)}</span> <span class="muted">${esc(c.op)}</span><p>${inline(clip(c.why, 160))}</p></div>${t(Date.parse(c.utc))}</li>`).join("")}</ul>` : ""}
    ${progress.flags.length ? `<details class="disclose" data-id="flags-${esc(pick.name)}"><summary>Hand-off flags · ${progress.flags.length}${I.chev}</summary><ul class="flags">${progress.flags.map((f) => `<li>${inline(f)}</li>`).join("")}</ul></details>` : ""}
  </section>`;

  const body = `
  ${header}
  ${tabs}
  <main id="main" class="wrap layout">
    <div class="main-col">${waitSec}${m.live ? now + outcome : outcome + now}${goal}${steps}${usageSec}${decs}${timeline}</div>
    <aside class="side-col">${reviewsSec}${docs}${checks}${activity}</aside>
  </main>`;
  const code = phaseCode(m.label) || (L.kicker.match(/(\d+[A-Za-z]?)$/) || [])[1] || "·";
  const dock = `<div class="dock" id="dock">
    <div class="wrap dock-in">
      <a class="dock-id" href="#overview"><b>${esc(code)}</b><span>${inline(clip(L.title, 48))}</span></a>
      ${phasePill(state.phase, m.live)}
      ${phaseRail(state, m.live, true)}
      <dl class="dock-k">
        <div><dt>Steps</dt><dd>${done}/${stepList.length}</dd></div>
        <div><dt>Decisions</dt><dd>${decisions.length}</dd></div>
        <div><dt>Commits</dt><dd>${cf.n}${esc(cf.tail)}</dd></div>
        <div class="hide-sm"><dt>Checks</dt><dd>${verification.length ? `${passCount}/${verification.length}` : "—"}</dd></div>
        <div class="hide-sm"><dt>Tokens</dt><dd>${vol(tokens ? fmtN(tokens) : "—")}</dd></div>
        <div><dt>${m.closed ? "Duration" : "Elapsed"}</dt><dd>${fmtDur(end - m.started)}</dd></div>
      </dl>
      <button class="icon-btn dock-search" type="button" data-open-search aria-label="Search">${I.search}</button>
    </div>
  </div>`;
  return shell(ctx, { title: `${m.live ? "● " : ""}${L.kicker || clip(L.title, 32)} · Planner`, here, current: pick.name, body, live: m.live, dock });
}

function renderDoc(ctx, { here, current, title, crumbs, src, ms, source, back }) {
  const { html, toc } = mdToHtml(src);
  const body = `
  <main id="main" class="wrap docwrap">
    <header class="doc-h">
      ${back ? `<a class="back" href="${esc(back.href)}">${I.back}${esc(back.label)}</a>` : ""}
      <div class="eyebrow">${crumbs}</div>
      <h1 class="doc-t">${esc(title)}</h1>
      <div class="meta">${ms ? `<span>Updated ${t(ms)}</span>` : ""}<span class="path hide-sm">${esc(source)}</span></div>
    </header>
    <div class="docgrid${toc.length > 2 ? "" : " no-toc"}">
      ${toc.length > 2 ? `<nav class="toc" aria-label="Contents"><details open data-id="toc"><summary>Contents${I.chev}</summary><ul>${toc.map((h) => `<li class="l${h.lvl}"><a href="#${h.id}">${inline(clip(tocLabel(h.txt), 80))}</a></li>`).join("")}</ul></details></nav>` : ""}
      <article class="md doc">${html || '<p class="muted">(empty)</p>'}</article>
    </div>
  </main>`;
  return shell(ctx, { title: `${title} · Planner`, here, current, body });
}

function renderArchived(ctx, p, ledgers, here) {
  const sec = (file) => {
    const txt = read(ledgers.find((l) => l.file === file)?.path);
    const m = txt.match(new RegExp(`^## ${p.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m"));
    return m ? m[1].trim() : "";
  };
  const parts = [];
  if (p.index) parts.push(`**Goal (from INDEX.md):** ${p.index.goal}${p.index.topics ? `\n\n**Topics:** ${p.index.topics}` : ""}`);
  parts.push("> This plan's directory is gone. What survives is its INDEX.md row and its sections in the consolidated ledgers, shown below.");
  if (total(p.usage)) parts.push(`**Usage:** ${fmtN(total(p.usage))} tokens (${fmtN(p.usage.out)} output) in planner sessions during this plan's time window — ${Object.keys(p.usage.byModel).map(modelName).join(", ")}.`);
  const f = sec("FINDINGS.md"), d = sec("DECISIONS.md");
  if (f) parts.push(`## Findings\n\n${f}`);
  if (d) parts.push(`## Decisions\n\n${d}`);
  if (!f && !d) parts.push("*No ledger sections found for this plan.*");
  return renderDoc(ctx, { here, current: p.name, title: archivedLabel(p), crumbs: `<span>Archived plan</span><span class="dot-sep"></span><code>${esc(p.name)}</code>`, src: parts.join("\n\n"), ms: 0, source: "plans/INDEX.md + plans/FINDINGS.md + plans/DECISIONS.md", back: { href: ctx.href(here, ctx.OUT.all), label: "All plans" } });
}

function renderAll(ctx, models, archived, att, here) {
  const { OUT, href, sitemap } = ctx;
  const all = newAgg();
  for (const a of att.byPlan.values()) mergeAgg(all, a);
  all.runs.sort((x, y) => y.first - x.first);
  const totalAll = total(all);
  const sorted = [...models].sort((a, b) => b.started - a.started);
  const tokRows = [
    ...sorted.map((m) => ({ label: splitLabel(m.label), tok: total(m.usage) })),
    ...[...archived].sort((a, b) => b.start - a.start).map((p) => ({ label: { kicker: "", title: archivedLabel(p) }, tok: total(p.usage) })),
  ].filter((r) => r.tok);
  const maxTok = Math.max(...tokRows.map((r) => r.tok), 1);
  const card = (m, i) => {
    const L = splitLabel(m.label);
    const done = m.stepList.filter((s) => s.done).length;
    const blurb = m.summary.bottomLine || oneLine(m.plan.goal.split("\n").find((l) => l.trim()) || "");
    const tok = total(m.usage);
    const cf = commitFigure(m.g);
    return `
    <a class="pcard${m.live ? " is-live" : ""}" href="${esc(href(here, OUT.plan(m.pick.name)))}" style="--i:${i}">
      <div class="pc-top">${phasePill(m.state.phase, m.live)}<span class="muted">${esc(day(m.started))}</span><span class="muted hide-sm">· ${m.closed ? `closed after ${fmtDur(m.closed - m.started)}` : `last activity ${t(m.latestMs)}`}</span></div>
      <div class="pc-k">${esc(L.kicker || "Plan")}</div>
      <h3>${inline(L.title)}</h3>
      <p>${inline(clip(blurb.replace(/^\d+\.\s*/, ""), 300))}</p>
      <dl class="pc-s"><div><dt>Steps</dt><dd>${done}/${m.stepList.length}</dd></div><div><dt>Decisions</dt><dd>${m.decisions.length}</dd></div><div><dt>Commits</dt><dd>${cf.n}${esc(cf.tail)}</dd></div>${tok ? `<div><dt>Tokens</dt><dd>${vol(fmtN(tok))}</dd></div>` : ""}</dl>
      <span class="pc-go" aria-hidden="true">${I.arrow}</span>
    </a>`;
  };
  const byModel = Object.entries(all.byModel).sort((x, y) => y[1].tok - x[1].tok).map(([k]) => modelName(k)).join(", ");
  const body = `
  <main id="main" class="wrap">
    <section class="hero hero-all">
      <div class="eyebrow"><span>Iterative planner</span><span class="dot-sep"></span><span>${esc(path.basename(ctx.repo))}</span></div>
      <h1>Every plan, in one place.</h1>
      <p class="lede">${models.length} plan${models.length === 1 ? "" : "s"} with full history${archived.length ? `, ${archived.length} archived` : ""}${totalAll ? vol(` · ${fmtN(totalAll)} tokens on ${byModel}`) : ""}.</p>
    </section>
    <div class="pcards">${sorted.map(card).join("") || '<p class="empty">No plan directories yet.</p>'}</div>
    ${totalAll ? vol(`
    <section class="all-usage">
      ${sectionHead("usage", "Usage", `${fmtN(totalAll)} tokens in planner sessions`)}
      <div class="u-grid u-grid-top">
        <div><div class="u-h">By plan</div><ul class="hbars">${tokRows.map((r) => `<li${tip(`${r.label.kicker ? r.label.kicker + " — " : ""}${r.label.title}\n${fmtN(r.tok)} tokens`)}><span class="hb-l">${esc(r.label.kicker || clip(r.label.title, 26))}</span><span class="hb-t"><span style="width:${Math.max(0.6, pct(r.tok, maxTok)).toFixed(2)}%"></span></span><span class="hb-v">${fmtN(r.tok)}</span></li>`).join("")}</ul></div>
        <div class="u-aside">
          ${total(att.between) ? `<p><b>${fmtN(total(att.between))}</b> tokens in planner sessions between plans — after one closed, before the next started. Not counted above.</p>` : ""}
          ${total(att.outside) ? `<p><b>${fmtN(total(att.outside))}</b> tokens in ${att.outside.sessions.size} other Claude Code session${att.outside.sessions.size > 1 ? "s" : ""} in this repo that never ran the planner. Not counted above.</p>` : ""}
        </div>
      </div>
      ${usageBlock(ctx, all, { scope: "all" })}
    </section>`) : ""}
    ${archived.length ? `
    <section>
      ${sectionHead("archived", "Archived plans", String(archived.length))}
      <ul class="arch">${[...archived].sort((a, b) => b.start - a.start).map((p) => `<li><a href="${esc(href(here, OUT.archived(p.name)))}"><span class="muted mono">${esc(p.index?.date || planDateFromId(p.name) || "")}</span><span>${esc(archivedLabel(p))}</span>${I.arrow}</a></li>`).join("")}</ul>
    </section>` : ""}
    ${sitemap.ledgers.length ? `
    <section>
      ${sectionHead("ledgers", "Cross-plan ledgers")}
      <div class="ledgers">${sitemap.ledgers.map((l) => `<a href="${esc(href(here, OUT.ledger(l.file)))}"><b>${esc(LEDGER_TITLES[l.file] || l.file)}</b><span>${esc(l.file)} · ${t(l.ms)}</span></a>`).join("")}</div>
    </section>` : ""}
  </main>`;
  return shell(ctx, { title: "All plans · Planner", here, current: "", body });
}

// ---------- assets ----------
// Colors: one monochrome ink scale for the interface; color is reserved for data. The three token-type
// colors are a colorblind-checked categorical set (light and dark steps of the same hues), and status
// colors always ship with an icon and a label. Fonts are local system faces only — no network.
const CSS = String.raw`
:root{
  color-scheme:light;
  --page:#f6f5f1;--surface:#fcfcfb;--sunk:#efeee9;--ink:#0b0b0b;--ink-2:#52514e;--ink-3:#898781;
  --line:#e4e2db;--line-2:#d3d1c8;--hover:rgba(11,11,11,.035);--bar:#2c2b29;
  --good:#0ca30c;--good-ink:#006300;--warning:#fab219;--serious:#ec835a;--critical:#d03b3b;
  --s1:#2a78d6;--s2:#eb6834;--s3:#1baf7a;
  --shadow:0 1px 0 rgba(11,11,11,.04),0 12px 32px -18px rgba(11,11,11,.18);
  --ping:rgba(12,163,12,.5);
  --sans:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
  --serif:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;
  --mono:ui-monospace,"Cascadia Mono",Consolas,SFMono-Regular,Menlo,"Liberation Mono",monospace;
  --gut:16px;--bar-h:56px;--open-h:0px;--dock-h:0px;
}
@media (prefers-color-scheme:dark){:root:where(:not([data-theme="light"])){
  color-scheme:dark;
  --page:#0d0d0c;--surface:#1a1a19;--sunk:#141413;--ink:#f4f3ee;--ink-2:#c3c2b7;--ink-3:#898781;
  --line:#2a2a28;--line-2:#383835;--hover:rgba(255,255,255,.045);--bar:#dedcd3;
  --good-ink:#2fbf2f;--s1:#3987e5;--s2:#d95926;--s3:#199e70;
  --shadow:0 1px 0 rgba(255,255,255,.03),0 16px 40px -20px rgba(0,0,0,.7);
}}
:root[data-theme="dark"]{
  color-scheme:dark;
  --page:#0d0d0c;--surface:#1a1a19;--sunk:#141413;--ink:#f4f3ee;--ink-2:#c3c2b7;--ink-3:#898781;
  --line:#2a2a28;--line-2:#383835;--hover:rgba(255,255,255,.045);--bar:#dedcd3;
  --good-ink:#2fbf2f;--s1:#3987e5;--s2:#d95926;--s3:#199e70;
  --shadow:0 1px 0 rgba(255,255,255,.03),0 16px 40px -20px rgba(0,0,0,.7);
}
@media (min-width:760px){:root{--gut:32px}}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;scroll-padding-top:calc(var(--bar-h) + var(--open-h) + var(--dock-h) + 64px)}
body{margin:0;background:var(--page);color:var(--ink);font:400 15px/1.6 var(--sans);-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility;min-height:100vh;overflow-x:hidden}
body::before{content:"";position:fixed;inset:0;pointer-events:none;z-index:-1;background:radial-gradient(1100px 520px at 12% -12%,var(--surface),transparent 70%)}
a{color:inherit;text-decoration-color:var(--line-2);text-underline-offset:3px}
a:hover{text-decoration-color:currentColor}
code,.mono{font-family:var(--mono);font-size:.86em;letter-spacing:-.01em}
code{background:var(--sunk);border-radius:5px;padding:.08em .38em;overflow-wrap:anywhere}
svg{width:1em;height:1em;flex:none}
.wrap{max-width:1240px;margin:0 auto;padding-left:max(var(--gut),env(safe-area-inset-left));padding-right:max(var(--gut),env(safe-area-inset-right))}
.muted{color:var(--ink-3)}
.vh{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0)}
.skip{position:absolute;left:-999px;top:8px;z-index:50;background:var(--ink);color:var(--page);padding:8px 12px;border-radius:8px}
.skip:focus{left:8px}
:focus-visible{outline:2px solid var(--ink);outline-offset:2px;border-radius:4px}
.dot-sep{display:inline-block;width:3px;height:3px;border-radius:50%;background:var(--ink-3);vertical-align:middle;margin:0 9px}
.empty{color:var(--ink-3);padding:8px 0}
.hide-sm{display:none}
@media (min-width:760px){.hide-sm{display:revert}}
.bar{position:sticky;top:0;z-index:20;background:color-mix(in srgb,var(--page) 82%,transparent);backdrop-filter:saturate(1.4) blur(14px);-webkit-backdrop-filter:saturate(1.4) blur(14px);border-bottom:1px solid var(--line)}
.bar-in{max-width:1240px;margin:0 auto;height:var(--bar-h);display:flex;align-items:center;gap:10px;padding:0 max(var(--gut),env(safe-area-inset-left))}
.brand{display:flex;align-items:center;gap:8px;text-decoration:none;font-weight:600;letter-spacing:-.01em;flex:none}
.brand svg{width:22px;height:22px}
.brand span{display:none}
@media (min-width:560px){.brand span{display:inline}}
.switch{position:relative;flex:1;min-width:0;max-width:420px;display:flex;align-items:center}
.switch select{appearance:none;-webkit-appearance:none;width:100%;font:500 14px/1 var(--sans);color:var(--ink);background:var(--surface);border:1px solid var(--line);border-radius:999px;height:36px;padding:0 34px 0 14px;text-overflow:ellipsis;cursor:pointer}
@media (max-width:759px){.switch select{font-size:16px}}
.switch select:hover{border-color:var(--line-2)}
.switch svg{position:absolute;right:12px;pointer-events:none;color:var(--ink-3)}
body.has-open{--open-h:48px}
.openbar{position:sticky;top:var(--bar-h);height:var(--open-h);z-index:19;background:#161614;color:#f4f3ee;border-bottom:1px solid rgba(255,255,255,.08)}
.openbar-in{display:flex;align-items:center;gap:12px 16px;height:100%}
.openbar-k{flex:none;font-size:10px;font-weight:700;letter-spacing:.14em;text-transform:uppercase;color:#8e8c84}
/* One row on purpose: the bar height is the --open-h constant that .dock, .tabs and .toc offset by, so wrapped chips would grow it past that constant and slide those under it. The row scrolls sideways instead. */
.open-chips{display:flex;flex-wrap:nowrap;gap:4px;min-width:0;flex:1;overflow-x:auto;overscroll-behavior-x:contain;-ms-overflow-style:auto;scrollbar-width:thin;scrollbar-color:#5c5b56 transparent}
.open-chips::-webkit-scrollbar{height:8px}
.open-chips::-webkit-scrollbar-track{background:transparent}
.open-chips::-webkit-scrollbar-thumb{background:#5c5b56;border-radius:4px}
.open-chip{flex:none;display:inline-flex;align-items:baseline;gap:6px;text-decoration:none;color:#d4d2c9;background:transparent;border:0;border-radius:8px;padding:7px 10px 7px 12px;box-shadow:inset 3px 0 0 #6e6d67}
.open-chip.ph-execute{box-shadow:inset 3px 0 0 #3987e5}
.open-chip.ph-reflect{box-shadow:inset 3px 0 0 #ec835a}
.open-chip.ph-plan{box-shadow:inset 3px 0 0 #fab219}
.open-chip.ph-explore{box-shadow:inset 3px 0 0 #1baf7a}
.open-chip b{font:600 15px/1 var(--sans);letter-spacing:-.03em;font-variant-numeric:tabular-nums;color:#f4f3ee}
.open-chip em{font:500 11px/1 var(--sans);font-style:normal;letter-spacing:.04em;text-transform:uppercase;color:#9a988f}
.open-chip.on,.open-chip:hover{background:#f4f3ee;color:#111}
.open-chip.on b,.open-chip:hover b{color:#111}
.open-chip.on em,.open-chip:hover em{color:#52514e}
.open-ptr{font:700 9px/1 var(--sans);letter-spacing:.08em;text-transform:uppercase;color:#c9a227;margin-left:2px}
.open-chip.on .open-ptr,.open-chip:hover .open-ptr{color:#8a5a00}
.dock{position:sticky;top:calc(var(--bar-h) + var(--open-h));z-index:18;max-height:0;opacity:0;overflow:hidden;pointer-events:none;background:color-mix(in srgb,var(--page) 90%,transparent);backdrop-filter:saturate(1.3) blur(14px);-webkit-backdrop-filter:saturate(1.3) blur(14px);border-bottom:1px solid transparent;transition:max-height .22s ease,opacity .18s ease,border-color .18s}
body.is-compact .dock{max-height:56px;opacity:1;pointer-events:auto;border-bottom-color:var(--line)}
body.is-compact{--dock-h:48px;--bar-h:0px}
body.is-compact.has-open{--open-h:36px}
body.is-compact .bar{max-height:0;overflow:hidden;border:0;pointer-events:none;visibility:hidden}
body.is-compact .openbar{top:0}
body.is-compact .dock{top:var(--open-h)}
body.is-compact .open-chip{padding:5px 8px 5px 10px}
body.is-compact .open-chip b{font-size:13px}
body.is-compact .open-chip em{display:none}
body.is-compact .dock-search{display:flex}
/* 47px plus the 1px bottom border of .dock is the 48px of --dock-h, which .tabs offsets by. */
.dock-in{display:flex;align-items:center;gap:10px 14px;height:47px;overflow-x:auto;overscroll-behavior-x:contain;scrollbar-width:thin;scrollbar-color:#c4c2b8 transparent}
.dock-in::-webkit-scrollbar{height:8px}
.dock-in::-webkit-scrollbar-thumb{background:#c4c2b8;border-radius:4px}
.dock-id{display:flex;align-items:baseline;gap:8px;text-decoration:none;min-width:0;flex:1 1 160px}
.dock-id b{font:600 16px/1 var(--sans);letter-spacing:-.03em;font-variant-numeric:tabular-nums;flex:none}
.dock-id span{font:500 14px/1.2 var(--sans);letter-spacing:-.02em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.dock .pill{flex:none}
.dock-rail{list-style:none;display:flex;align-items:center;gap:5px;margin:0;padding:0;flex:none}
.dock-rail li i{display:block;width:8px;height:8px;border-radius:50%;background:var(--line-2)}
.dock-rail li.done i{background:var(--ink)}
.dock-rail li.cur i{box-shadow:0 0 0 3px color-mix(in srgb,var(--ink) 18%,transparent);background:var(--ink)}
.dock-k{display:flex;gap:12px 16px;margin:0 0 0 auto;flex:none}
.dock-k>div{display:flex;flex-direction:column;gap:1px}
.dock-k dt{font-size:9.5px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--ink-3)}
.dock-k dd{margin:0;font:600 13px/1.1 var(--sans);font-variant-numeric:tabular-nums}
.dock-search{display:none;flex:none;margin-left:4px}
.bar-r{margin-left:auto;display:flex;align-items:center;gap:4px;flex:none}
.bar-link{text-decoration:none;font-weight:500;font-size:14px;padding:8px 12px;border-radius:999px;color:var(--ink-2)}
.bar-link:hover,.bar-link.cur{color:var(--ink);background:var(--hover)}
.live-pill{display:inline-flex;align-items:center;gap:7px;height:32px;padding:0 12px;border-radius:999px;text-decoration:none;font-size:13px;font-weight:500;color:var(--ink-2);border:1px solid var(--line);background:var(--surface)}
.live-pill i{width:7px;height:7px;border-radius:50%;background:var(--ink-3)}
.live-pill.on i{background:var(--good);animation:ping 2.4s infinite}
.live-pill.stale i{background:var(--warning)}
@media (max-width:440px){.live-pill span{display:none}.live-pill{padding:0 11px}}
.icon-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-width:40px;height:40px;padding:0 8px;border-radius:999px;border:0;background:none;color:var(--ink-2);cursor:pointer;font:inherit;list-style:none}
.icon-btn:hover{background:var(--hover);color:var(--ink)}
.icon-btn svg{width:19px;height:19px}
.menu{position:relative}
.menu-pop{position:absolute;right:0;top:calc(100% + 8px);width:244px;background:var(--surface);border:1px solid var(--line);border-radius:14px;box-shadow:var(--shadow);padding:8px;display:flex;flex-direction:column;animation:pop .14s ease-out}
.menu-pop a{text-decoration:none;padding:9px 10px;border-radius:8px;font-size:14px}
.menu-pop a:hover{background:var(--hover)}
.menu-h{font-size:11px;font-weight:600;letter-spacing:.07em;text-transform:uppercase;color:var(--ink-3);padding:12px 10px 6px}
.seg{display:flex;gap:2px;background:var(--sunk);border-radius:10px;padding:3px;margin:0 6px 6px}
.seg button{flex:1;border:0;background:none;font:500 13px var(--sans);color:var(--ink-2);padding:7px 0;border-radius:7px;cursor:pointer}
.seg button.on{background:var(--surface);color:var(--ink);box-shadow:0 1px 2px rgba(0,0,0,.1)}
.hero{padding-top:36px}
@media (min-width:760px){.hero{padding-top:60px}}
.eyebrow{display:flex;align-items:center;flex-wrap:wrap;font-size:13px;color:var(--ink-3);font-weight:500}
.eyebrow code{background:none;padding:0;color:var(--ink-3)}
h1{font:400 clamp(34px,6.4vw,60px)/1.05 var(--serif);letter-spacing:-.022em;margin:14px 0 14px;max-width:20ch;text-wrap:balance}
.h1-note{font:italic 400 clamp(17px,2vw,20px)/1.4 var(--serif);color:var(--ink-3);margin:-4px 0 16px;max-width:60ch}
.meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px 18px;font-size:13.5px;color:var(--ink-2)}
.pill{display:inline-flex;align-items:center;gap:7px;height:26px;padding:0 11px;border-radius:999px;font-size:12.5px;font-weight:600;letter-spacing:.01em;background:var(--ink);color:var(--page)}
.pill i{width:6px;height:6px;border-radius:50%;background:currentColor;opacity:.45}
.pill.is-live i{background:var(--good);opacity:1;animation:ping 2.4s infinite}
.rail{list-style:none;margin:40px 0 0;padding:0;display:grid;grid-auto-flow:column;grid-auto-columns:minmax(62px,1fr);overflow-x:auto;scrollbar-width:none}
.rail::-webkit-scrollbar{display:none}
.rail li{position:relative;display:flex;flex-direction:column;gap:9px;padding-right:8px}
.rail li::before{content:"";position:absolute;left:0;right:0;top:6px;height:1px;background:var(--line-2)}
.rail li.done::before{background:var(--ink)}
.rail li.cur::before{background:linear-gradient(90deg,var(--ink) 0 13px,var(--line-2) 13px)}
.rail li:last-child::before{right:auto;width:13px}
.rail .node{position:relative;z-index:1;width:13px;height:13px;border-radius:50%;background:var(--page);border:1.5px solid var(--line-2)}
.rail li.done .node{background:var(--ink);border-color:var(--ink)}
.rail li.cur .node{background:var(--page);border:4px solid var(--ink)}
.rail.is-live li.cur .node{--ping:color-mix(in srgb,var(--ink) 35%,transparent);animation:ping 2.4s infinite}
.rail .rl{font-size:11.5px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--ink-3)}
.rail li.done .rl,.rail li.cur .rl{color:var(--ink)}
.rail .rc{font:500 12px var(--mono);color:var(--ink-3);min-height:1.2em;margin-top:-7px}
.kpis{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));margin:30px 0 0;border-top:1px solid var(--line)}
.kpis>div{padding:16px 0 18px;border-bottom:1px solid var(--line);min-width:0}
.kpis>div:nth-child(odd){padding-right:16px;border-right:1px solid var(--line)}
.kpis>div:nth-child(even){padding-left:16px}
@media (min-width:760px){.kpis{grid-template-columns:repeat(6,minmax(0,1fr));border-bottom:1px solid var(--line)}.kpis>div,.kpis>div:nth-child(n){border-bottom:0;padding:18px 18px 20px;border-right:1px solid var(--line)}.kpis>div:first-child{padding-left:0}.kpis>div:last-child{border-right:0}}
.kpis dt{font-size:12.5px;color:var(--ink-3);font-weight:500}
.kpis dd{margin:4px 0 0;font:500 28px/1.1 var(--sans);letter-spacing:-.025em}
.kpis dd small{font-size:.55em;color:var(--ink-3);letter-spacing:0;margin-left:2px}
.mini{display:flex;gap:2px;margin-top:10px}
.mini i{flex:1;height:4px;border-radius:2px;background:var(--line-2)}
.mini i.on{background:var(--ink)}
.tabs{position:sticky;top:calc(var(--bar-h) + var(--open-h) + var(--dock-h));z-index:15;background:color-mix(in srgb,var(--page) 88%,transparent);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);border-bottom:1px solid var(--line);margin-top:28px}
.tabs-in{display:flex;gap:2px;overflow-x:auto;scrollbar-width:none;height:50px;align-items:center}
.tabs-in::-webkit-scrollbar{display:none}
.tabs a{flex:none;text-decoration:none;font-size:14px;font-weight:500;color:var(--ink-3);padding:7px 12px;border-radius:999px;transition:color .15s,background .15s}
.tabs a:first-child{margin-left:-12px}
.tabs a:hover{color:var(--ink)}
.tabs a.on{color:var(--ink);background:var(--hover)}
.layout{display:grid;grid-template-columns:minmax(0,1fr);gap:0 72px;padding-bottom:96px}
@media (min-width:1080px){.layout{grid-template-columns:minmax(0,1fr) 340px}}
.main-col,.side-col{min-width:0}
:where(.main-col,.side-col,main.wrap)>section{padding-top:48px}
.sh{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 12px;padding-bottom:14px;margin-bottom:18px;border-bottom:1px solid var(--line)}
.sh h2{font:400 27px/1.15 var(--serif);letter-spacing:-.015em;margin:0;display:flex;align-items:center;gap:10px}
.sh-x{font-size:13.5px;color:var(--ink-3)}
.sh-more{margin-left:auto;display:inline-flex;align-items:center;gap:5px;font-size:13px;color:var(--ink-2);text-decoration:none;white-space:nowrap}
.sh-more:hover{color:var(--ink)}
.sh-more svg{transition:transform .15s}
.sh-more:hover svg{transform:translateX(2px)}
.foot{font-size:12.5px;color:var(--ink-3);margin:14px 0 0}
.grp{font-size:11.5px;font-weight:600;letter-spacing:.07em;text-transform:uppercase;color:var(--ink-3);margin:24px 0 6px;display:flex;gap:6px;align-items:baseline}
.sh+.grp{margin-top:0}
.grp-more{margin-left:auto;text-transform:none;letter-spacing:0;font-weight:500;font-size:12.5px;color:var(--ink-2);text-decoration:none}
.now{margin-top:44px;padding:22px 20px;background:var(--surface);border:1px solid var(--line);border-radius:20px;box-shadow:var(--shadow)}
@media (min-width:760px){.now{padding:30px 34px}}
.now .sh{border:0;padding:0;margin:0 0 12px}
.now .sh h2{font:600 12px/1 var(--sans);letter-spacing:.09em;text-transform:uppercase;color:var(--ink-2)}
.pulse{width:8px;height:8px;border-radius:50%;background:var(--good);animation:ping 2.4s infinite}
.now-h{font:400 clamp(23px,3.4vw,32px)/1.22 var(--serif);letter-spacing:-.014em;margin:0 0 6px;text-wrap:pretty}
.now-h span{font-style:italic}
.now-next{margin:10px 0 0;font-size:14px;color:var(--ink-2)}
.inflight,.blocked{margin-top:18px;border-radius:12px;padding:12px 14px;background:color-mix(in srgb,var(--warning) 14%,var(--surface))}
.blocked{background:color-mix(in srgb,var(--critical) 12%,var(--surface))}
.inflight ul,.blocked ul{list-style:none;margin:6px 0 0;padding:0;font-size:13.5px}
.inflight li{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:10px;align-items:baseline;padding:2px 0}
.inflight li span{overflow-wrap:anywhere}
.inflight time{color:var(--ink-3);font-size:12.5px}
.sg-k{font-size:11.5px;font-weight:600;letter-spacing:.07em;text-transform:uppercase;color:var(--ink-3)}
.signals{list-style:none;margin:22px 0 0;padding:0}
.signals li{display:grid;grid-template-columns:minmax(0,1fr);gap:4px;padding:14px 0 0;margin-top:14px;border-top:1px solid var(--line);font-size:14px}
@media (min-width:760px){.signals li{grid-template-columns:136px minmax(0,1fr);gap:18px}}
.signals p{margin:4px 0 0;color:var(--ink-2)}
.signals a.mono{font-weight:500}
.lede{font:400 clamp(19px,2.4vw,23px)/1.45 var(--serif);letter-spacing:-.006em;margin:0;color:var(--ink);text-wrap:pretty}
.hero-all .lede{color:var(--ink-2);max-width:62ch}
details>summary{list-style:none;cursor:pointer}
details>summary::-webkit-details-marker{display:none}
.disclose{margin-top:14px}
.disclose>summary{display:inline-flex;align-items:center;gap:6px;font-size:13.5px;font-weight:500;color:var(--ink-2)}
details>summary>svg{transition:transform .2s;color:var(--ink-3)}
details[open]>summary>svg{transform:rotate(180deg)}
.goal{margin:0;padding:0;list-style:none;counter-reset:g;display:grid;gap:12px}
.goal li{counter-increment:g;display:grid;grid-template-columns:30px minmax(0,1fr);font-size:15px}
.goal li::before{content:counter(g,decimal-leading-zero);font:500 12px/2 var(--mono);color:var(--ink-3)}
.clamp p{margin:0 0 10px}
.steps{list-style:none;margin:0;padding:0}
.steps>li{display:grid;grid-template-columns:22px 34px minmax(0,1fr);gap:4px 10px;align-items:start;padding:13px 0;border-bottom:1px solid var(--line);position:relative}
@media (min-width:640px){.steps>li{grid-template-columns:22px 38px minmax(0,1fr) auto}}
.steps>li.fix{padding-left:24px}
.steps>li.fix::before{content:"";position:absolute;left:10px;top:-1px;height:25px;width:12px;border-left:1px solid var(--line-2);border-bottom:1px solid var(--line-2);border-bottom-left-radius:8px}
.st{width:20px;height:20px;border-radius:50%;border:1.5px solid var(--line-2);display:grid;place-items:center;margin-top:1px}
.st svg{width:13px;height:13px}
.done .st{background:var(--ink);border-color:var(--ink);color:var(--page)}
.next .st{border:2px solid var(--ink);--ping:color-mix(in srgb,var(--ink) 30%,transparent);animation:ping 2.4s infinite}
.k{font:500 13px/22px var(--mono);color:var(--ink-3)}
.sb{min-width:0}
.stt{font-size:15px;line-height:1.45}
.todo .stt{font-weight:500}
.tags{display:flex;flex-wrap:wrap;gap:6px;margin-top:7px}
.tag{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--ink-2);border:1px solid var(--line);border-radius:999px;padding:1px 9px;white-space:nowrap}
.tag a{color:inherit}
.tag i{width:6px;height:6px;border-radius:50%;background:var(--ink-3)}
.risk-high i{background:var(--critical)}.risk-medium i{background:var(--serious)}.risk-low i{background:var(--good)}
.sr{grid-column:3;display:flex;gap:10px;align-items:center;font-size:12.5px}
.sr:empty{display:none}
@media (min-width:640px){.sr{grid-column:auto;justify-content:flex-end;padding-top:2px}}
.tk{font:500 12.5px var(--mono);color:var(--ink-3);cursor:default}
.usage{font-size:14px}
.u-hero{display:flex;flex-wrap:wrap;align-items:flex-end;justify-content:space-between;gap:14px 24px;margin-bottom:20px}
.u-total{display:flex;flex-direction:column}
.u-n{font:500 clamp(46px,7vw,64px)/1 var(--sans);letter-spacing:-.045em}
.u-l{color:var(--ink-3);font-size:13.5px;margin-top:8px}
.u-models{display:flex;flex-wrap:wrap;gap:6px}
.chip{display:inline-flex;align-items:center;gap:8px;font-size:13px;font-weight:500;border:1px solid var(--line);background:var(--surface);border-radius:999px;padding:5px 12px;cursor:default}
.chip b{font:500 12px var(--mono);color:var(--ink-3)}
.stack{display:flex;gap:2px;height:12px;border-radius:6px;overflow:hidden}
.stack .mix{min-width:3px;transition:opacity .15s;cursor:default}
.stack:hover .mix{opacity:.5}.stack .mix:hover{opacity:1}
.s1{background:var(--s1)}.s2{background:var(--s2)}.s3{background:var(--s3)}
.legend{list-style:none;margin:12px 0 0;padding:0;display:flex;flex-wrap:wrap;gap:8px 24px;font-size:13.5px;color:var(--ink-2)}
.legend li{display:flex;align-items:center;gap:7px;cursor:default}
.legend b{font-weight:500;color:var(--ink)}
.legend em{font:normal 12px var(--mono);color:var(--ink-3)}
.sw{width:10px;height:10px;border-radius:3px;display:inline-block}
.u-grid{display:grid;grid-template-columns:minmax(0,1fr);gap:32px;margin-top:34px}
@media (min-width:860px){.u-grid{grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:48px}}
.u-grid-top{margin:0 0 40px}
.u-h{font-size:11.5px;font-weight:600;letter-spacing:.07em;text-transform:uppercase;color:var(--ink-3);margin-bottom:12px}
.u-h span{text-transform:none;letter-spacing:0;font-weight:400;margin-left:6px}
.u-aside{padding-top:28px}
.u-aside p{margin:0 0 14px;color:var(--ink-2);font-size:14px;max-width:46ch}
.u-aside b{font-weight:600;color:var(--ink)}
.hbars{list-style:none;margin:0;padding:0;display:grid;gap:2px}
.hbars li{display:grid;grid-template-columns:minmax(84px,124px) minmax(0,1fr) 52px;align-items:center;gap:12px;padding:5px 6px;margin:0 -6px;border-radius:8px;cursor:default}
.hbars li:hover{background:var(--hover)}
.hb-l{font-size:13.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.hb-l em{font:normal 11.5px var(--mono);color:var(--ink-3);margin-left:6px}
.hb-t{height:8px}
.hb-t span{display:block;height:100%;background:var(--bar);border-radius:0 4px 4px 0}
.hb-v{font:500 12.5px var(--mono);text-align:right;font-variant-numeric:tabular-nums}
.cols{display:flex;align-items:flex-end;gap:2px;height:132px;border-bottom:1px solid var(--line-2)}
.col{flex:1;max-width:24px;height:100%;display:flex;align-items:flex-end;cursor:default}
.col span{display:block;width:100%;background:var(--bar);border-radius:4px 4px 0 0;transition:opacity .15s}
.cols:hover .col span{opacity:.4}.cols .col:hover span{opacity:1}
.cols-x{display:flex;gap:2px;font:12px var(--mono);color:var(--ink-3);margin-top:7px;height:16px}
.cols-x>span{flex:1;max-width:24px;position:relative}
.cols-x b{position:absolute;top:0;font-weight:400;white-space:nowrap}
.cols-x b.first{left:0}.cols-x b.mid{left:50%;transform:translateX(-50%)}.cols-x b.last{right:0}
.tview{margin-top:10px}
.tview summary{color:var(--ink-3);font-size:12.5px;display:inline-block}
.tview .tbl{margin-top:8px}
.runs{margin-top:30px;border-top:1px solid var(--line)}
.runs>summary{display:flex;align-items:center;gap:8px;padding:14px 0;font-weight:500}
.runs>summary em{font:normal 12px var(--mono);color:var(--ink-3)}
.runs>summary svg{margin-left:auto}
.runs ul{list-style:none;margin:0;padding:0;max-height:520px;overflow:auto}
.runs li{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px 16px;padding:10px 0;border-top:1px solid var(--line);font-size:13.5px}
@media (min-width:760px){.runs li{grid-template-columns:112px minmax(0,1fr) auto 60px}}
.r-role{font-weight:500}
.r-desc{color:var(--ink-2);grid-column:1/-1;grid-row:2}
.r-meta{color:var(--ink-3);font-size:12.5px;grid-column:1/-1;grid-row:3}
@media (min-width:760px){.r-desc,.r-meta{grid-column:auto;grid-row:auto}}
.r-tok{font:500 12.5px var(--mono);text-align:right;grid-row:1;grid-column:2}
@media (min-width:760px){.r-tok{grid-column:auto}}
.acc details{border-bottom:1px solid var(--line)}
.acc summary{display:grid;grid-template-columns:52px minmax(0,1fr);gap:4px 12px;align-items:baseline;padding:14px 0}
.acc summary:hover .acc-t{color:var(--ink)}
.acc summary .mono{font-weight:500;color:var(--ink)}
.acc-t{color:var(--ink-2);font-size:14.5px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.acc details[open] .acc-t{color:var(--ink);-webkit-line-clamp:unset;display:block}
.acc-m,.acc summary>svg{display:none}
@media (min-width:760px){.acc summary{grid-template-columns:56px minmax(0,1fr) auto 16px}.acc-m{display:block;font-size:12.5px;color:var(--ink-3);white-space:nowrap}.acc summary>svg{display:block;align-self:center}}
.acc-b{padding:0 0 22px}
@media (min-width:760px){.acc-b{padding-left:68px}}
.field{margin:0 0 14px}
.fl{font-size:11.5px;font-weight:600;letter-spacing:.07em;text-transform:uppercase;color:var(--ink-3);margin-bottom:4px}
.field .md p{margin:0 0 8px}
.tl{list-style:none;margin:0;padding:0 6px 0 0;max-height:640px;overflow:auto;scrollbar-width:thin;-webkit-mask-image:linear-gradient(180deg,#000 calc(100% - 48px),transparent);mask-image:linear-gradient(180deg,#000 calc(100% - 48px),transparent)}
.tl li{display:grid;grid-template-columns:20px minmax(0,1fr);gap:10px;padding:0 0 18px;position:relative}
.tl li::before{content:"";position:absolute;left:5px;top:16px;bottom:0;width:1px;background:var(--line)}
.tl-n{width:11px;height:11px;border-radius:50%;border:1.5px solid var(--line-2);background:var(--page);margin-top:6px;position:relative;z-index:1}
.tl li.tr .tl-n{background:var(--ink);border-color:var(--ink)}
.tl-h{font:500 13px var(--mono);letter-spacing:.01em}
.tl p{margin:2px 0 0;font-size:14px;color:var(--ink-2)}
.tl li.note p{color:var(--ink-3)}
.tl .tl-sub{font-size:13px;color:var(--ink-3)}
.docs{list-style:none;margin:0;padding:0}
.docs a{display:grid;grid-template-columns:18px minmax(0,1fr) auto;gap:10px;align-items:center;text-decoration:none;padding:7px 8px;margin:0 -8px;border-radius:8px;font-size:14px;min-height:40px}
.docs a:hover{background:var(--hover)}
.docs svg{width:16px;height:16px;color:var(--ink-3)}
.docs span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.docs em{font:normal 12px var(--sans);color:var(--ink-3);white-space:nowrap}
.checks{list-style:none;margin:0;padding:0}
.checks li{display:grid;grid-template-columns:62px minmax(0,1fr);gap:10px;padding:9px 0;border-bottom:1px solid var(--line);font-size:13.5px;color:var(--ink-2);cursor:default}
.res{display:inline-flex;align-items:center;gap:5px;font-size:12px;height:22px}
.res b{font-weight:500;color:var(--ink-2)}
.res svg{width:15px;height:15px}
.res.ok svg{color:var(--good-ink)}.res.bad svg{color:var(--critical)}.res.pend b{color:var(--ink-3)}
.wait{padding:22px 20px;background:color-mix(in srgb,var(--warning) 16%,var(--surface));border:1px solid color-mix(in srgb,var(--warning) 40%,var(--line));border-radius:20px;margin:0 0 22px}
.wait .sh{border:0;padding:0;margin:0 0 14px}
.wait .sh h2{font:600 12px/1 var(--sans);letter-spacing:.09em;text-transform:uppercase;color:var(--ink-2)}
.wait-list{list-style:none;margin:0;padding:0;display:grid;gap:0}
.wait-list li{display:grid;grid-template-columns:72px minmax(0,1fr);gap:12px;align-items:start;padding:12px 0 0;margin-top:12px;border-top:1px solid color-mix(in srgb,var(--ink) 8%,transparent)}
.wait-list li:first-child{border:0;padding-top:0;margin-top:0}
.wait-who{font-size:11px;font-weight:700;letter-spacing:.08em;text-transform:uppercase;color:var(--ink-3);padding-top:4px}
.wait-list b{font-size:15px;font-weight:600}
.wait-list p{margin:3px 0 0;font-size:13.5px;color:var(--ink-2)}
.wait-list a{text-decoration:none}
.wait-list a:hover{text-decoration:underline}
.wait .across-h{margin-top:18px;padding-top:16px;border-top:1px solid color-mix(in srgb,var(--ink) 10%,transparent)}
.rv.pair{list-style:none;margin:0;padding:0}
.rv.pair>li{padding:12px 0;border-bottom:1px solid var(--line)}
.rv-k{font-size:11.5px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--ink-3)}
.tag.rv-ok i{background:var(--good)}.tag.rv-bad i{background:var(--critical)}.tag.rv-na i{background:var(--ink-3)}
.pair-cols{display:grid;gap:12px;margin-top:6px}
@media (min-width:640px){.pair-cols{grid-template-columns:1fr 1fr;gap:18px}}
.pair-cols .muted{display:block;font-size:11px;letter-spacing:.06em;text-transform:uppercase;margin-bottom:4px}
.pair-cols a{display:inline;margin-right:8px}
.pair-cols p{margin:6px 0 0;font-size:13px;color:var(--ink-2)}
.feed{list-style:none;margin:0 0 8px;padding:0}
.feed li{display:grid;grid-template-columns:auto minmax(0,1fr);gap:2px 10px;padding:10px 0;border-bottom:1px solid var(--line);font-size:13.5px}
.feed li>time{grid-column:2;color:var(--ink-3);font-size:12px}
.feed .k{color:var(--ink-3);margin-right:2px}
.feed p{margin:2px 0 0;color:var(--ink-2)}
.path{font-family:var(--mono);font-size:12.5px;overflow-wrap:anywhere}
.flags{margin:10px 0 0;padding-left:18px;font-size:13.5px;color:var(--ink-2)}
.flags li{margin:0 0 10px}
.hero-all{padding-bottom:36px}
.hero-all h1{max-width:14ch}
.pcards{display:grid;gap:14px;grid-template-columns:minmax(0,1fr)}
@media (min-width:900px){.pcards{grid-template-columns:repeat(2,minmax(0,1fr))}.pcards .pcard.is-live{grid-column:1/-1}}
.pcard{position:relative;display:block;text-decoration:none;background:var(--surface);border:1px solid var(--line);border-radius:20px;padding:22px 22px 20px;transition:border-color .2s,transform .2s,box-shadow .2s}
.pcard:hover{border-color:var(--line-2);box-shadow:var(--shadow);transform:translateY(-1px)}
@media (min-width:760px){.pcard{padding:26px 28px 24px}.pcard.is-live{padding:32px 34px 28px}}
.pc-top{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:13px;padding-right:44px}
.pc-k{margin-top:22px;font-size:12px;font-weight:600;letter-spacing:.08em;text-transform:uppercase;color:var(--ink-3)}
.pcard h3{font:400 clamp(25px,3vw,34px)/1.1 var(--serif);letter-spacing:-.016em;margin:4px 0 10px;max-width:24ch;text-wrap:balance}
.pcard p{margin:0;color:var(--ink-2);font-size:14.5px;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;max-width:80ch}
.pc-s{display:flex;flex-wrap:wrap;gap:8px 28px;margin:22px 0 0}
.pc-s dt{font-size:12px;color:var(--ink-3)}
.pc-s dd{margin:0;font:500 18px var(--sans);letter-spacing:-.015em}
.pc-go{position:absolute;right:20px;top:20px;width:36px;height:36px;border-radius:50%;display:grid;place-items:center;border:1px solid var(--line);color:var(--ink-2);transition:all .2s}
.pcard:hover .pc-go{background:var(--ink);color:var(--page);border-color:var(--ink)}
.arch{list-style:none;margin:0;padding:0}
.arch a{display:grid;grid-template-columns:96px minmax(0,1fr) 18px;gap:12px;align-items:center;text-decoration:none;padding:13px 0;border-bottom:1px solid var(--line);font-size:14.5px;min-height:48px}
.arch a svg{color:var(--ink-3);transition:transform .15s}
.arch a:hover svg{transform:translateX(3px);color:var(--ink)}
.arch .mono{font-size:12.5px}
.ledgers{display:grid;grid-template-columns:repeat(auto-fill,minmax(190px,1fr));gap:10px;padding-bottom:64px}
.ledgers a{display:flex;flex-direction:column;gap:4px;text-decoration:none;padding:16px;border:1px solid var(--line);border-radius:14px;background:var(--surface);transition:border-color .2s}
.ledgers a:hover{border-color:var(--line-2)}
.ledgers b{font-weight:500}
.ledgers span{font-size:12.5px;color:var(--ink-3)}
.docwrap{padding-bottom:96px}
.doc-h{padding:28px 0 8px;max-width:860px}
@media (min-width:760px){.doc-h{padding-top:44px}}
.back{display:inline-flex;align-items:center;gap:6px;font-size:13.5px;color:var(--ink-2);text-decoration:none;margin-bottom:20px;min-height:32px}
.back:hover{color:var(--ink)}
.doc-t{font-size:clamp(28px,4.6vw,44px);max-width:none;word-break:break-word}
.docgrid{display:grid;grid-template-columns:minmax(0,1fr);gap:20px;margin-top:22px}
@media (min-width:1080px){.docgrid{grid-template-columns:220px minmax(0,1fr);gap:32px}.docgrid.no-toc{grid-template-columns:minmax(0,1fr)}}
.toc{font-size:13.5px;min-width:0}
@media (min-width:1080px){.toc{position:sticky;top:calc(var(--bar-h) + var(--open-h) + 24px);max-height:calc(100vh - var(--bar-h) - var(--open-h) - 48px);overflow:auto;scrollbar-width:thin}}
.toc summary{display:flex;align-items:center;justify-content:space-between;font-size:11.5px;font-weight:600;letter-spacing:.07em;text-transform:uppercase;color:var(--ink-3);padding:12px 0}
.toc ul{list-style:none;margin:0;padding:0;border-left:1px solid var(--line)}
.toc li a{display:block;text-decoration:none;color:var(--ink-3);padding:4px 0 4px 14px;margin-left:-1px;border-left:1px solid transparent;line-height:1.4}
.toc li.l3 a{padding-left:26px;font-size:13px}
.toc li a:hover{color:var(--ink)}
.toc li a.on{color:var(--ink);border-left-color:var(--ink)}
@media (max-width:1079px){.toc{background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:2px 16px}.toc ul{border:0;margin-bottom:12px;max-height:50vh;overflow:auto}.toc li a{padding:7px 0;border:0}.toc li.l3 a{padding-left:14px}}
.doc{background:var(--surface);border:1px solid var(--line);border-radius:20px;padding:22px 18px;font-size:15.5px;line-height:1.7;min-width:0}
@media (min-width:760px){.doc{padding:44px 56px}}
.doc>*{max-width:76ch}
.doc>.tbl,.doc>pre{max-width:none}
.md h1{font:400 32px/1.15 var(--serif);margin:0 0 20px;letter-spacing:-.018em;max-width:none}
.md h2{font:400 25px/1.2 var(--serif);letter-spacing:-.012em;margin:44px 0 14px}
.md h3{font:600 16.5px/1.35 var(--sans);letter-spacing:-.01em;margin:30px 0 8px}
.md h4{font:600 14.5px var(--sans);margin:22px 0 6px}
.md>:first-child{margin-top:0}
.md p{margin:0 0 14px}
.md ul,.md ol{padding-left:22px;margin:0 0 14px}
.md li{margin:5px 0}
.md li::marker{color:var(--ink-3)}
.md ul.tasks{list-style:none;padding-left:2px}
.cb{display:inline-grid;place-items:center;width:16px;height:16px;border:1.5px solid var(--line-2);border-radius:5px;margin-right:8px;vertical-align:-3px}
.cb svg{width:11px;height:11px}
.cb.on{background:var(--ink);border-color:var(--ink);color:var(--page)}
.md strong{font-weight:600}
.md pre{background:var(--sunk);border-radius:12px;padding:16px;overflow:auto;font-size:12.5px;line-height:1.55;margin:0 0 16px}
.md pre code{background:none;padding:0;font-size:inherit}
.md blockquote{margin:0 0 16px;padding:2px 0 2px 18px;border-left:2px solid var(--ink);color:var(--ink-2);font:italic 400 17.5px/1.55 var(--serif)}
.md blockquote p{margin:0}
.md hr{border:0;border-top:1px solid var(--line);margin:32px 0}
.tbl{overflow-x:auto;margin:0 0 18px;border:1px solid var(--line);border-radius:12px;-webkit-overflow-scrolling:touch}
.tbl table{border-collapse:collapse;font-size:13.5px;line-height:1.5;min-width:100%}
.tbl th,.tbl td{padding:9px 12px;text-align:left;vertical-align:top;border-bottom:1px solid var(--line)}
.tbl tr:last-child td{border-bottom:0}
.tbl th{font-weight:600;font-size:12px;letter-spacing:.03em;color:var(--ink-2);background:var(--sunk);white-space:nowrap}
.tbl .num{text-align:right;font-family:var(--mono);font-variant-numeric:tabular-nums}
.lnk{text-decoration:underline;text-decoration-color:var(--line-2);text-underline-offset:3px}
.tip{position:fixed;z-index:60;pointer-events:none;max-width:300px;background:var(--ink);color:var(--page);font-size:12.5px;line-height:1.45;padding:8px 11px;border-radius:10px;white-space:pre-line;box-shadow:0 10px 30px rgba(0,0,0,.2)}
.palette{position:fixed;inset:0;z-index:70;background:color-mix(in srgb,var(--page) 55%,transparent);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);display:flex;justify-content:center;align-items:flex-start;padding:max(10vh,12px) 12px 12px}
.palette[hidden]{display:none}
.pal-box{width:min(640px,100%);background:var(--surface);border:1px solid var(--line);border-radius:18px;box-shadow:0 30px 80px -20px rgba(0,0,0,.35);overflow:hidden;animation:pop .14s ease-out}
.pal-in{display:flex;align-items:center;gap:10px;padding:0 16px;border-bottom:1px solid var(--line)}
.pal-in svg{width:18px;height:18px;color:var(--ink-3)}
.pal-in input{flex:1;min-width:0;height:56px;border:0;background:none;font:400 17px var(--sans);color:var(--ink);outline:none}
.pal-in input::-webkit-search-cancel-button{display:none}
#pal-list{list-style:none;margin:0;padding:6px;max-height:min(60vh,480px);overflow:auto}
#pal-list li a{display:grid;grid-template-columns:72px minmax(0,1fr);gap:2px 12px;padding:10px 12px;border-radius:10px;text-decoration:none}
#pal-list li a b{font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#pal-list li a em{grid-column:2;font-style:normal;font-size:12.5px;color:var(--ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#pal-list li a span{grid-row:span 2;font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--ink-3);padding-top:3px}
#pal-list li.on a,#pal-list li a:hover{background:var(--hover)}
#pal-list .none{padding:18px 12px;color:var(--ink-3);font-size:14px}
@keyframes ping{0%{box-shadow:0 0 0 0 var(--ping)}70%,100%{box-shadow:0 0 0 7px transparent}}
@keyframes pop{from{opacity:0;transform:translateY(-4px) scale(.985)}to{opacity:1;transform:none}}
@keyframes rise{from{opacity:0;transform:translateY(12px)}to{opacity:1;transform:none}}
.intro .hero>*,.intro .now,.intro .main-col>section,.intro .side-col>section,.intro .pcard,.intro .doc-h,.intro .docgrid{animation:rise .6s cubic-bezier(.2,.7,.2,1) both}
.intro .hero>:nth-child(2){animation-delay:.05s}.intro .hero>:nth-child(3){animation-delay:.1s}.intro .hero>:nth-child(4){animation-delay:.15s}.intro .hero>:nth-child(5){animation-delay:.2s}.intro .hero>:nth-child(6){animation-delay:.25s}
.intro .main-col>:nth-child(1){animation-delay:.28s}.intro .main-col>:nth-child(2){animation-delay:.34s}.intro .side-col>:nth-child(1){animation-delay:.36s}
.intro .pcard{animation-delay:calc(.1s + var(--i,0) * .07s)}
.intro .docgrid{animation-delay:.08s}
@media (prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}
@media print{.bar,.openbar,.dock,.tabs,.palette,.tip{display:none}.now,.doc,.pcard{box-shadow:none}}
`;

// The page script: relative times, theme, remembered <details>, live updates, tooltips, scroll-spy, search.
// Live updates poll assets/live.js by script tag (file:// pages cannot fetch). A page reloads only when its
// own content hash changed: at once for a structural change, at most every 2 min for a usage-only one, and
// never twice for the same version (if a reload did not bring it, the manifest and the file disagree).
const JS = String.raw`
(function () {
  var B = document.body, KEY = B.dataset.key, BASE = B.dataset.base || '';
  var ls = { get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } }, set: function (k, v) { try { localStorage.setItem(k, v); } catch (e) {} } };
  var ss = { get: function (k) { try { return sessionStorage.getItem(k); } catch (e) { return null; } }, set: function (k, v) { try { sessionStorage.setItem(k, v); } catch (e) {} } };
  var loadedAt = Date.now();
  if (!ss.get('pd-seen:' + KEY)) { document.documentElement.classList.add('intro'); ss.set('pd-seen:' + KEY, '1'); }
  var saved = ss.get('pd-scroll:' + KEY);
  if (saved) { ss.set('pd-scroll:' + KEY, ''); requestAnimationFrame(function () { window.scrollTo(0, +saved); }); }

  function ago(ms) { var s = Math.max(0, (Date.now() - ms) / 1000);
    return s < 45 ? 'just now' : s < 3600 ? Math.round(s / 60) + ' min ago' : s < 86400 ? (s / 3600).toFixed(s < 36000 ? 1 : 0) + ' h ago' : (s / 86400).toFixed(1) + ' d ago'; }
  function dur(ms) { var m = ms / 60000; return m < 60 ? Math.max(1, Math.round(m)) + ' min' : m < 2880 ? (m / 60).toFixed(m < 600 ? 1 : 0) + ' h' : (m / 1440).toFixed(1) + ' d'; }
  function stampAll() {
    document.querySelectorAll('time[data-ms]').forEach(function (el) { if (!el.title) el.title = el.textContent; el.textContent = ago(+el.dataset.ms); });
    document.querySelectorAll('[data-since]').forEach(function (el) { el.textContent = dur(Date.now() - +el.dataset.since); });
  }
  stampAll(); setInterval(stampAll, 30000);

  function applyTheme(v) {
    if (v === 'light' || v === 'dark') document.documentElement.dataset.theme = v; else delete document.documentElement.dataset.theme;
    document.querySelectorAll('[data-theme-set]').forEach(function (b) { b.classList.toggle('on', b.dataset.themeSet === (v || 'auto')); });
  }
  applyTheme(ls.get('pd-theme'));

  var open = {}; try { open = JSON.parse(ss.get('pd-open') || '{}'); } catch (e) {}
  document.querySelectorAll('details[data-id]').forEach(function (d) {
    if (d.dataset.id in open) d.open = open[d.dataset.id];
    d.addEventListener('toggle', function () { open[d.dataset.id] = d.open; ss.set('pd-open', JSON.stringify(open)); });
  });

  var pill = document.getElementById('live-pill');
  var paused = ls.get('pd-live') === 'off';
  function setLiveButtons() { document.querySelectorAll('[data-live-set]').forEach(function (b) { b.classList.toggle('on', (b.dataset.liveSet === 'off') === paused); }); }
  function setPill(state, label, title) { if (!pill) return; pill.className = 'live-pill ' + state; pill.querySelector('span').textContent = label; pill.title = title; }
  function poll() {
    if (document.hidden) return;
    var s = document.createElement('script');
    s.src = B.dataset.livejs + '?' + Date.now();
    s.onload = function () {
      s.remove(); var pd = window.__pd; if (!pd) return;
      if (paused) setPill('', 'Paused', 'Live updates are paused');
      else if (Date.now() - pd.gen > 150000) setPill('stale', 'Offline', 'The dashboard is not being regenerated (run it with --watch)');
      else setPill('on', 'Live', 'Live — this page updates itself when its content changes');
      var v = pd.v && pd.v[KEY];
      if (!paused && v && v[0] !== B.dataset.hash && v[0] !== ss.get('pd-want:' + KEY) && !String(window.getSelection())) {
        if (v[1] !== B.dataset.shash || Date.now() - loadedAt > 120000) { ss.set('pd-want:' + KEY, v[0]); ss.set('pd-scroll:' + KEY, String(window.scrollY)); location.reload(); }
      }
    };
    s.onerror = function () { s.remove(); setPill('stale', 'Offline', 'Live manifest not found'); };
    document.head.appendChild(s);
  }
  setLiveButtons(); poll(); setInterval(poll, 5000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) poll(); });

  document.addEventListener('click', function (e) {
    var b = e.target.closest('[data-theme-set]'); if (b) { ls.set('pd-theme', b.dataset.themeSet); applyTheme(b.dataset.themeSet); }
    var l = e.target.closest('[data-live-set]'); if (l) { paused = l.dataset.liveSet === 'off'; ls.set('pd-live', paused ? 'off' : 'on'); setLiveButtons(); poll(); }
    document.querySelectorAll('details.menu[open]').forEach(function (m) { if (!m.contains(e.target)) m.open = false; });
  });

  var tipEl = document.getElementById('tip'), tipFor = null;
  function place(x, y) { var w = tipEl.offsetWidth, h = tipEl.offsetHeight, px = Math.min(Math.max(8, x + 14), innerWidth - w - 8), py = y - h - 12; if (py < 8) py = y + 20; tipEl.style.left = px + 'px'; tipEl.style.top = py + 'px'; }
  function showTip(el, x, y) { tipFor = el; tipEl.textContent = el.dataset.tip; tipEl.hidden = false; place(x, y); }
  function hideTip() { tipFor = null; tipEl.hidden = true; }
  document.addEventListener('pointerover', function (e) { var el = e.target.closest('[data-tip]'); if (el && e.pointerType === 'mouse' && el.dataset.tip) showTip(el, e.clientX, e.clientY); });
  document.addEventListener('pointermove', function (e) { if (tipFor && e.pointerType === 'mouse') { if (!tipFor.contains(e.target)) hideTip(); else place(e.clientX, e.clientY); } });
  document.addEventListener('pointerdown', function (e) {
    var el = e.target.closest('[data-tip]');
    if (e.pointerType !== 'mouse' && el && el.dataset.tip) { var r = el.getBoundingClientRect(); if (tipFor === el) hideTip(); else showTip(el, r.left + r.width / 2 - 14, r.top); }
    else if (!el) hideTip();
  });
  addEventListener('scroll', function () { if (tipFor) hideTip(); }, { passive: true });

  function spy(links, margin, onActive) {
    if (!links.length || !('IntersectionObserver' in window)) return;
    var map = {}; links.forEach(function (a) { var id = decodeURIComponent(a.hash.slice(1)); if (document.getElementById(id)) map[id] = a; });
    var io = new IntersectionObserver(function (es) { es.forEach(function (en) { if (en.isIntersecting && map[en.target.id]) { links.forEach(function (a) { a.classList.remove('on'); }); map[en.target.id].classList.add('on'); if (onActive) onActive(map[en.target.id]); } }); }, { rootMargin: margin });
    Object.keys(map).forEach(function (id) { io.observe(document.getElementById(id)); });
  }
  spy([].slice.call(document.querySelectorAll('.tabs a')), '-130px 0px -60% 0px', function (a) { var bar = a.parentNode; bar.scrollTo({ left: a.offsetLeft - bar.clientWidth / 2 + a.clientWidth / 2, behavior: 'smooth' }); });
  spy([].slice.call(document.querySelectorAll('.toc a')), '-90px 0px -75% 0px');
  var overview = document.getElementById('overview');
  if (overview && 'IntersectionObserver' in window) {
    new IntersectionObserver(function (es) {
      document.body.classList.toggle('is-compact', es[0] && !es[0].isIntersecting);
    }, { threshold: 0 }).observe(overview);
  }

  // Search: opened from the search button; Esc closes, arrows + Enter pick a result.
  var pal = document.getElementById('palette'), q = document.getElementById('pal-q'), list = document.getElementById('pal-list'), sel = 0, results = [];
  var RANK = { Plan: 0, Page: 1, Ledger: 2, Doc: 3, Decision: 4 };
  function render() {
    var words = q.value.toLowerCase().split(/\s+/).filter(Boolean), idx = window.__pdSearch || [], phrase = words.join(' ');
    results = idx.filter(function (it) { var h = (it.t + ' ' + it.s + ' ' + it.k).toLowerCase(); return words.every(function (w) { return h.indexOf(w) >= 0; }); })
      .filter(function (it) { return words.length || it.k !== 'Decision'; })
      .sort(function (a, b) { return (b.t.toLowerCase().indexOf(phrase) >= 0) - (a.t.toLowerCase().indexOf(phrase) >= 0) || RANK[a.k] - RANK[b.k]; })
      .slice(0, 60);
    sel = 0; list.innerHTML = '';
    if (!results.length) { list.innerHTML = '<li class="none">Nothing matches.</li>'; return; }
    results.forEach(function (it, i) {
      var li = document.createElement('li'), a = document.createElement('a'), k = document.createElement('span'), b = document.createElement('b'), em = document.createElement('em');
      if (i === 0) li.className = 'on';
      a.href = BASE + it.u; k.textContent = it.k; b.textContent = it.t; em.textContent = it.s;
      a.appendChild(k); a.appendChild(b); a.appendChild(em); li.appendChild(a); list.appendChild(li);
    });
  }
  function move(d) { var items = list.querySelectorAll('li'); if (!results.length) return; items[sel].classList.remove('on'); sel = (sel + d + results.length) % results.length; items[sel].classList.add('on'); items[sel].scrollIntoView({ block: 'nearest' }); }
  function openPal() { pal.hidden = false; q.value = ''; render(); setTimeout(function () { q.focus(); }, 0); }
  function closePal() { pal.hidden = true; }
  document.addEventListener('click', function (e) { if (e.target.closest('[data-open-search]')) { e.preventDefault(); openPal(); } else if (e.target === pal) closePal(); });
  q.addEventListener('input', render);
  document.addEventListener('keydown', function (e) {
    if (pal.hidden) { if (e.key === 'Escape') hideTip(); return; }
    if (e.key === 'Escape') closePal();
    else if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    else if (e.key === 'Enter' && results[sel]) { e.preventDefault(); location.href = BASE + results[sel].u; }
  });
})();
`;

// ---------- CLI ----------
const USAGE = `Usage: node dashboard.mjs [--watch] [--open] [--out <file.html>] [--plan <plan-id>] [--no-usage] [--interval <seconds>]

Writes a read-only HTML view of plans/ (this repo and its git worktrees) and prints where it is.
  --watch            keep regenerating; open pages update themselves (backs off to 60 s while idle)
  --interval <s>     watch interval in seconds (default 10)
  --open             open the dashboard in the default browser
  --out <file.html>  where to write it, a .html or .htm file (default: a private per-user folder in the OS temp dir)
                     an explicit --out is used as given, with no privacy check; it also writes a
                     folder <name>/ beside it, which must be new or an earlier dashboard's
  --plan <plan-id>   treat this plan as the live one (default: plans/.current_plan, else the most recent)
  --no-usage         skip token usage (read from Claude Code's session logs under $CLAUDE_CONFIG_DIR or ~/.claude)`;

export function parseArgs(argv) {
  const o = { watch: false, open: false, usage: true, interval: 10, out: null, plan: null, help: false, error: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i], val = () => { const v = argv[i + 1]; if (v === undefined || v.startsWith("--")) { o.error = `${a} needs a value`; return null; } i++; return v; };
    if (a === "--watch") o.watch = true;
    else if (a === "--open") o.open = true;
    else if (a === "--no-usage") o.usage = false;
    else if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--out") { o.out = val(); if (o.out !== null) o.error ||= validateOut(o.out); }
    else if (a === "--plan") o.plan = val();
    else if (a === "--interval") { const n = Number(val()); if (!(n >= 1)) o.error ||= "--interval needs a number of seconds (>= 1)"; else o.interval = n; }
    else o.error ||= `unknown option: ${a}`;
  }
  return o;
}

// The opener for a platform, as [command, args], with the file as exactly one argument and no shell.
// Exported so the Windows branch can be tested on a host that is not Windows.
// DECISION plan-2026-10-06T182322-ea385857/D-004: on Windows use explorer.exe, never `cmd /c start`:
// cmd re-parses & ^ | % in the path (a folder named a&b splits the command); explorer takes it as one argument.
export function openCommand(platform, file) {
  if (platform === "win32") return ["explorer.exe", [file]];
  if (platform === "darwin") return ["open", [file]];
  return ["xdg-open", [file]];
}

function openInBrowser(file) {
  const [cmd, args] = openCommand(process.platform, file);
  // A missing opener is reported as an async "error" event, not a throw; with no listener it would crash
  // the run after the page was written. The path is printed either way.
  try { spawn(cmd, args, { detached: true, stdio: "ignore" }).on("error", () => {}).unref(); } catch { /* the path is printed either way */ }
}

/**
 * Seconds until the next --watch poll. A change resets to the requested interval; an idle tick backs off
 * x1.5 toward a ceiling of 60s, but never below the interval the user asked for (a 120s interval used to
 * back off DOWN to 60s). Pure: (currentWait, changed, interval) -> seconds.
 */
export function nextWait(wait, changed, interval) {
  return changed ? interval : Math.min(Math.round(wait * 1.5), Math.max(60, interval));
}

const isEntryPoint = isMain(import.meta.url);

if (isEntryPoint) {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) { console.log(USAGE); process.exit(0); }
  if (o.error) { console.error(`dashboard: ${o.error}\n\n${USAGE}`); process.exit(2); }
  const dash = createDashboard({ repo: process.cwd(), out: o.out, pinned: o.plan, projectsDir: o.usage ? undefined : null, watch: o.watch });
  // A refusal (EDASHBOARD) is one line; anything else keeps its stack.
  // A bad argument found only once plans are read (--plan with an unknown id) is reported like one from parseArgs.
  const fail = (e) => {
    if (e.badArg) { console.error(`dashboard: ${e.message}\n\n${USAGE}`); process.exit(2); }
    console.error(e.code === "EDASHBOARD" ? `dashboard: ${e.message}` : e.stack || e.message); process.exit(1);
  };
  try { dash.generate(); dash.flush(); } catch (e) { fail(e); }
  console.log(`Dashboard: ${dash.entry}`);
  if (o.open) openInBrowser(dash.entry);
  if (o.watch) {
    console.log(`Watching every ${o.interval}s (backing off while nothing changes, never faster than the interval). Ctrl-C to stop.`);
    let wait = o.interval;
    const tick = () => {
      let changed = true;
      // A refused folder stays refused, so stop; any other error may pass (a file mid-save), so keep watching.
      try { changed = dash.generate(); } catch (e) { if (e.code === "EDASHBOARD") fail(e); console.error(e.stack || e.message); }
      wait = nextWait(wait, changed, o.interval);
      setTimeout(tick, wait * 1000);
    };
    setTimeout(tick, o.interval * 1000);
    for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { try { dash.flush(); } catch (e) { fail(e); } process.exit(0); });
  }
}
