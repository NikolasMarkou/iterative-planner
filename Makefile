# Makefile for Iterative Planner Claude Skill
# Packages the repository into a distributable Claude skill format

SKILL_NAME := iterative-planner
VERSION := $(shell cat VERSION)
BUILD_DIR := build
DIST_DIR := dist

# Local install destinations for the opt-in sync-skill target (writes to $HOME)
SKILL_INSTALL_DIR := $(HOME)/.claude/skills/$(SKILL_NAME)
AGENTS_INSTALL_DIR := $(HOME)/.claude/agents
COMMANDS_INSTALL_DIR := $(HOME)/.claude/commands

# In-place sed differs by implementation: GNU and BusyBox take a bare `sed -i`, BSD/macOS needs
# `sed -i ''` (a bare `-i` there eats the script as the backup suffix). Probe by behaviour, not
# by `--version` (BusyBox has none): try the bare form on a scratch file, and fall back to the BSD
# form only when it does not rewrite the file. stdin is /dev/null so BSD cannot wait on it.
SED_I := $(shell t=$$(mktemp) && printf a > $$t && if sed -i 's/a/b/' $$t </dev/null >/dev/null 2>&1 && [ "$$(cat $$t)" = b ]; then echo "sed -i"; else echo "sed -i ''"; fi; rm -f $$t)

# Frontmatter / diagram scoping for the validate greps. A bare `grep "^name:" file` matches anywhere
# in the file, so a body line starting with `name:` satisfied it. FM_AWK prints only the lines
# between the first two `---` lines (nothing at all unless line 1 is `---`); MERMAID_AWK prints only
# the inside of ```mermaid fences. Keep in lockstep with build.ps1's Invoke-Validate.
FM_AWK := awk 'NR==1{if($$0!="---")exit} NR>1&&$$0=="---"{exit} NR>1'
MERMAID_AWK := awk '/^```mermaid/{f=1;next} /^```/{f=0} f'

# Files to include in the skill package
SKILL_FILE := src/SKILL.md
REFERENCE_FILES := $(sort $(wildcard src/references/*.md))
SCRIPT_FILES := $(filter-out %.test.mjs,$(wildcard src/scripts/*.mjs)) $(wildcard src/scripts/*.json)
MODULE_FILES := $(sort $(wildcard src/scripts/modules/*.md))
AGENT_FILES := $(sort $(wildcard src/agents/*.md))
COMMAND_FILES := $(sort $(wildcard src/commands/*.md))
# VERSION ships INSIDE the package: bootstrap.mjs resolves the skill version at runtime by
# probing <pkg>/VERSION (installed layout) / <repo>/VERSION (dev layout). If VERSION is not
# copied here, the installed skill has no VERSION file and every new plan is stamped
# "unknown". Keep it in DOC_FILES, in sync-skill's copy set, AND in sync-skill's diff list.
DOC_FILES := README.md LICENSE CHANGELOG.md VERSION

# Default target
.PHONY: all
all: package

# Build the skill package structure
.PHONY: build
build:
	@echo "Building skill package: $(SKILL_NAME)"
	@# Prune first: cp never removes a file deleted from the source, so a stale build dir would ship orphans.
	rm -rf $(BUILD_DIR)/$(SKILL_NAME)
	mkdir -p $(BUILD_DIR)/$(SKILL_NAME)
	mkdir -p $(BUILD_DIR)/$(SKILL_NAME)/references
	mkdir -p $(BUILD_DIR)/$(SKILL_NAME)/scripts
	mkdir -p $(BUILD_DIR)/$(SKILL_NAME)/scripts/modules
	@# Copy main skill file
	cp $(SKILL_FILE) $(BUILD_DIR)/$(SKILL_NAME)/
	$(SED_I) "s/__SKILL_VERSION__/$(VERSION)/g" $(BUILD_DIR)/$(SKILL_NAME)/SKILL.md
	$(SED_I) "s/__SKILL_DATE__/$$(date -u +%Y-%m-%d)/g" $(BUILD_DIR)/$(SKILL_NAME)/SKILL.md
	$(SED_I) "s/__SKILL_COMMIT__/$$(git rev-parse --short HEAD 2>/dev/null || echo unknown)/g" $(BUILD_DIR)/$(SKILL_NAME)/SKILL.md
	@# Copy reference files
	cp $(REFERENCE_FILES) $(BUILD_DIR)/$(SKILL_NAME)/references/
	@# Copy scripts
	cp $(SCRIPT_FILES) $(BUILD_DIR)/$(SKILL_NAME)/scripts/
	@# Copy per-state rule modules (emitted on demand by emit-state.mjs)
	cp $(MODULE_FILES) $(BUILD_DIR)/$(SKILL_NAME)/scripts/modules/
	@# Copy agent definitions (if any)
	@if [ -n "$(AGENT_FILES)" ]; then \
		mkdir -p $(BUILD_DIR)/$(SKILL_NAME)/agents; \
		cp $(AGENT_FILES) $(BUILD_DIR)/$(SKILL_NAME)/agents/; \
	fi
	@# Copy slash-command definitions (if any)
	@if [ -n "$(COMMAND_FILES)" ]; then \
		mkdir -p $(BUILD_DIR)/$(SKILL_NAME)/commands; \
		cp $(COMMAND_FILES) $(BUILD_DIR)/$(SKILL_NAME)/commands/; \
	fi
	@# Copy documentation
	cp $(DOC_FILES) $(BUILD_DIR)/$(SKILL_NAME)/
	@echo "Build complete: $(BUILD_DIR)/$(SKILL_NAME)"

# Create a combined single-file skill (SKILL.md with references inlined)
.PHONY: build-combined
build-combined:
	@echo "Building combined single-file skill..."
	mkdir -p $(BUILD_DIR)
	cp $(SKILL_FILE) $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@echo "" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@echo "---" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@echo "" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@echo "# Bundled References" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@for ref in $(REFERENCE_FILES); do \
		echo "" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md; \
		echo "---" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md; \
		echo "" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md; \
		cat $$ref >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md; \
	done
	@# Re-inline the per-state rule modules so the single-file channel is self-contained
	@# (emit-state.mjs is not runnable in a paste context — the bodies must be baked in).
	@echo "" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@echo "---" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@echo "" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@echo "# Bundled State Modules" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@for mod in $(MODULE_FILES); do \
		state=$$(basename $$mod .md | sed 's/^state-//'); \
		echo "" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md; \
		echo "---" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md; \
		echo "" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md; \
		echo "## State Module: $$state" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md; \
		echo "" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md; \
		cat $$mod >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md; \
	done
	@echo "" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@echo "---" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@echo "" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@# The single honest disclosure. Rewriting all ~22 surviving script pointers was
	@# rejected: they are protocol prose, and none is runnable here anyway. It sits at the
	@# END because SKILL.md's YAML frontmatter must remain the file's first bytes.
	@# Keep byte-identical to build.ps1's note — check-doc-parity.test.mjs pins the pair.
	@echo "> **Note**: This combined file is a PASTE-INTO-CONTEXT artifact, not an installed skill." >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@echo "> **No \`node <skill-path>/scripts/...\` invocation in this file is runnable as written** —" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@echo "> the file ships no scripts at all. Every such line names a command that requires the full" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@echo "> zip/tarball package; read them as pointers, not as instructions to run. \`emit-state\` and" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@echo "> \`emit-template\` pointers are the exception: their output is inlined above, so they are" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@echo "> rewritten in place. This file also omits the sub-agent definitions (\`src/agents/*.md\`)," >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@echo "> so it runs in SKILL.md's single-thread monolithic-fallback mode, and plan directories" >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@echo "> must be created with the full package or by hand." >> $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@# Rewrite references/ cross-references to anchor links (content is inlined above)
	@$(SED_I) 's|`references/blast-radius\.md`|the Blast Radius Reference section of this file|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`references/code-hygiene\.md`|the Code Hygiene Reference section of this file|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`references/complexity-control\.md`|the Complexity Control Reference section of this file|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`references/convergence-metrics\.md`|the Convergence Metrics Reference section of this file|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`references/decision-anchoring\.md`|the Decision Anchoring Reference section of this file|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`references/file-formats\.md`|the File Formats Reference section of this file|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`references/planning-rigor\.md`|the Planning Rigor Reference section of this file|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`references/root-cause-analysis\.md`|the Root Cause Analysis Methods Reference section of this file|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`references/python-software\.md`|the Software-Engineering Caveat section of this file|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`src/references/blast-radius\.md`|the Blast Radius Reference section of this file|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`src/references/code-hygiene\.md`|the Code Hygiene Reference section of this file|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`src/references/complexity-control\.md`|the Complexity Control Reference section of this file|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`src/references/convergence-metrics\.md`|the Convergence Metrics Reference section of this file|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`src/references/decision-anchoring\.md`|the Decision Anchoring Reference section of this file|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`src/references/file-formats\.md`|the File Formats Reference section of this file|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`src/references/planning-rigor\.md`|the Planning Rigor Reference section of this file|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`src/references/root-cause-analysis\.md`|the Root Cause Analysis Methods Reference section of this file|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`src/references/python-software\.md`|the Software-Engineering Caveat section of this file|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@# Rewrite the emit-state.mjs / emit-template.mjs invocations: neither router is runnable in a
	@# paste context, and the module bodies they would emit are inlined above as "## State Module: <s>"
	@# sections. Keep this map in lockstep with build.ps1 $pointerMap — check-doc-parity.test.mjs
	@# asserts both channels declare the same key/value pairs.
	@$(SED_I) 's|`node <skill-path>/scripts/emit-state\.mjs --state explore` (module: `scripts/modules/state-explore\.md`)|the "State Module: explore" section below (inlined verbatim from `scripts/modules/state-explore.md`)|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`node <skill-path>/scripts/emit-state\.mjs --state plan` (module: `scripts/modules/state-plan\.md`)|the "State Module: plan" section below (inlined verbatim from `scripts/modules/state-plan.md`)|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`node <skill-path>/scripts/emit-state\.mjs --state execute` (module: `scripts/modules/state-execute\.md`)|the "State Module: execute" section below (inlined verbatim from `scripts/modules/state-execute.md`)|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`node <skill-path>/scripts/emit-state\.mjs --state reflect` (module: `scripts/modules/state-reflect\.md`)|the "State Module: reflect" section below (inlined verbatim from `scripts/modules/state-reflect.md`)|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|`node <skill-path>/scripts/emit-state\.mjs --state pivot` (module: `scripts/modules/state-pivot\.md`)|the "State Module: pivot" section below (inlined verbatim from `scripts/modules/state-pivot.md`)|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|emitted on demand by the router `scripts/emit-state\.mjs`, not inlined here\. On \*\*entering\*\* a state, run `node <skill-path>/scripts/emit-state\.mjs --state <state>` and follow its stdout as the authoritative per-state rules\.|inlined verbatim below as the "State Module: <state>" sections. On **entering** a state, read the section for that state and follow it as the authoritative per-state rules.|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|the per-state operative rules come from the `emit-state` router (see below), NOT from inline bodies (the Per-State Rules section is summaries + pointers only)|the per-state operative rules come from the inlined "State Module: <state>" sections below, NOT from the Per-State Rules section (which is summaries + pointers only)|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|In this mode you also run `node <skill-path>/scripts/emit-state\.mjs --state <state>` on entering each of EXPLORE/PLAN/EXECUTE/REFLECT/PIVOT and follow its output as the operative per-state rules (the Per-State Rules section here is now a summary + pointer; the scripts ship with the skill bundle, so the router resolves even without agent definitions installed)\.|In this mode you also read the "State Module: <state>" section below on entering each of EXPLORE/PLAN/EXECUTE/REFLECT/PIVOT and follow it as the operative per-state rules (the Per-State Rules section here is now a summary + pointer; the module bodies are inlined verbatim in this file, so they resolve without any script).|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|(or run `node <skill-path>/scripts/emit-template\.mjs --name changelog` to get just this template — file-formats\.md is the canonical fallback)|(the changelog template is inlined there)|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's| — or run `node <skill-path>/scripts/emit-template\.mjs --name plan` to get just this template (file-formats\.md is the canonical fallback)| (the plan template is inlined there)|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's| — or run `node <skill-path>/scripts/emit-template\.mjs --name verification` to get just this template (file-formats\.md is the canonical fallback)| (the verification template is inlined there)|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@$(SED_I) 's|Full text: `node <skill-path>/scripts/emit-template\.mjs --name presentation-contracts`\.|Full text: the Presentation Contracts section of the file-formats reference, inlined above.|g' $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	$(SED_I) "s/__SKILL_VERSION__/$(VERSION)/g" $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	$(SED_I) "s/__SKILL_DATE__/$$(date -u +%Y-%m-%d)/g" $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	$(SED_I) "s/__SKILL_COMMIT__/$$(git rev-parse --short HEAD 2>/dev/null || echo unknown)/g" $(BUILD_DIR)/$(SKILL_NAME)-combined.md
	@echo "Combined skill created: $(BUILD_DIR)/$(SKILL_NAME)-combined.md"

# Package as zip for distribution
.PHONY: package
package: validate build
	@echo "Packaging skill as zip..."
	mkdir -p $(DIST_DIR)
	rm -f $(DIST_DIR)/$(SKILL_NAME)-v$(VERSION).zip
	cd $(BUILD_DIR) && zip -r $(abspath $(DIST_DIR))/$(SKILL_NAME)-v$(VERSION).zip $(SKILL_NAME)
	@echo "Package created: $(DIST_DIR)/$(SKILL_NAME)-v$(VERSION).zip"

# Package combined single-file version
.PHONY: package-combined
package-combined: validate build-combined
	mkdir -p $(DIST_DIR)
	cp $(BUILD_DIR)/$(SKILL_NAME)-combined.md $(DIST_DIR)/
	@echo "Combined skill copied to: $(DIST_DIR)/$(SKILL_NAME)-combined.md"

# Create tarball
.PHONY: package-tar
package-tar: validate build
	@echo "Packaging skill as tarball..."
	mkdir -p $(DIST_DIR)
	rm -f $(DIST_DIR)/$(SKILL_NAME)-v$(VERSION).tar.gz
	cd $(BUILD_DIR) && tar -czvf $(abspath $(DIST_DIR))/$(SKILL_NAME)-v$(VERSION).tar.gz $(SKILL_NAME)
	@echo "Package created: $(DIST_DIR)/$(SKILL_NAME)-v$(VERSION).tar.gz"

# Validate skill structure
.PHONY: validate
validate:
	@echo "Validating skill structure..."
	@test -f $(SKILL_FILE) || (echo "ERROR: $(SKILL_FILE) not found" && exit 1)
	@$(FM_AWK) $(SKILL_FILE) | grep -q "^name:" || (echo "ERROR: SKILL.md missing 'name' in frontmatter" && exit 1)
	@$(FM_AWK) $(SKILL_FILE) | grep -q "^description:" || (echo "ERROR: SKILL.md missing 'description' in frontmatter" && exit 1)
	@test -d src/references || (echo "ERROR: src/references/ directory not found" && exit 1)
	@test -d src/scripts || (echo "ERROR: src/scripts/ directory not found" && exit 1)
	@# Verify all references/ cross-references in SKILL.md resolve to actual files
	@echo "Checking cross-references..."
	@# LOOP FAILURE SHAPE - read this before editing any `for` loop in this target.
	@# Inside a loop, write `|| { echo "ERROR: ..." && exit 1; }`. Never `|| (echo ... && exit 1)`:
	@# `exit 1` in a `( )` subshell ends only that subshell, and a shell `for` loop's exit status
	@# is its LAST iteration's - so a failure in any earlier iteration printed ERROR and the recipe
	@# still returned 0, and `make validate` went on to print "Validation passed!". All six loops
	@# below shipped that way, enforcing only whichever entry was listed last. A `{ }` brace group
	@# runs in the recipe shell, so `exit 1` ends the recipe and make fails. Single-line uses
	@# OUTSIDE a loop (where the subshell is the whole recipe line) are correct - do not churn them.
	@for ref in $$(grep -oE 'references/[a-z0-9_-]+\.md' $(SKILL_FILE) | sort -u); do \
		test -f "src/$$ref" || { echo "ERROR: $(SKILL_FILE) references src/$$ref but file not found" && exit 1; }; \
	done
	@# Verify bootstrap.mjs creates expected plan directory files
	@echo "Checking bootstrap file list..."
	@for f in state.md plan.md decisions.md findings.md progress.md verification.md changelog.md; do \
		grep -qF -- "$$f" src/scripts/bootstrap.mjs || \
		{ echo "ERROR: bootstrap.mjs does not create $$f" && exit 1; }; \
	done
	@# Verify bootstrap.mjs creates expected subdirectories
	@echo "Checking bootstrap directory creation..."
	@for d in checkpoints findings; do \
		grep -qF -- "$$d" src/scripts/bootstrap.mjs || \
		{ echo "ERROR: bootstrap.mjs does not create $$d/ directory" && exit 1; }; \
	done
	@# Verify bootstrap.mjs references consolidated files
	@echo "Checking consolidated file references..."
	@grep -q "FINDINGS.md" src/scripts/bootstrap.mjs || \
		(echo "ERROR: bootstrap.mjs does not reference FINDINGS.md" && exit 1)
	@grep -q "DECISIONS.md" src/scripts/bootstrap.mjs || \
		(echo "ERROR: bootstrap.mjs does not reference DECISIONS.md" && exit 1)
	@grep -q "LESSONS.md" src/scripts/bootstrap.mjs || \
		(echo "ERROR: bootstrap.mjs does not reference LESSONS.md" && exit 1)
	@grep -q "INDEX.md" src/scripts/bootstrap.mjs || \
		(echo "ERROR: bootstrap.mjs does not reference INDEX.md" && exit 1)
	@grep -qF 'join(plansDir, "SYSTEM.md")' src/scripts/bootstrap.mjs || \
		(echo "ERROR: bootstrap.mjs does not create SYSTEM.md" && exit 1)
	@grep -qF 'join(plansDir, "ANCHORS.md")' src/scripts/bootstrap.mjs || \
		(echo "ERROR: bootstrap.mjs does not create ANCHORS.md" && exit 1)
	@# Verify agent definitions have required frontmatter
	@echo "Checking agent definitions..."
	@if [ -d src/agents ]; then \
		for agent in src/agents/*.md; do \
			$(FM_AWK) "$$agent" | grep -q "^name:" || { echo "ERROR: $$agent missing 'name' in frontmatter" && exit 1; }; \
			$(FM_AWK) "$$agent" | grep -q "^description:" || { echo "ERROR: $$agent missing 'description' in frontmatter" && exit 1; }; \
			$(FM_AWK) "$$agent" | grep -q "^tools:" || { echo "ERROR: $$agent missing 'tools' in frontmatter" && exit 1; }; \
		done; \
	fi
	@# Verify every protocol transition appears as a literal Mermaid edge in SKILL.md's state diagram.
	@# NOT a loose "FROM.*TO" grep: that matched any line naming the two states in order, so
	@# "PLAN.*PLAN" could not fail on any document mentioning PLAN twice on one line. Match the
	@# indented `FROM --> TO` edge itself. Keep in lockstep with build.ps1 $$mermaidEdges.
	@echo "Checking state machine consistency..."
	@for edge in "EXPLORE --> PLAN" "PLAN --> EXPLORE" "PLAN --> PLAN" "PLAN --> EXECUTE" \
		"EXECUTE --> REFLECT" "REFLECT --> CLOSE" "REFLECT --> PIVOT" "REFLECT --> EXPLORE" \
		"REFLECT --> EXECUTE" "PIVOT --> PLAN"; do \
		$(MERMAID_AWK) $(SKILL_FILE) | grep -qE "^[[:space:]]+$$edge([[:space:]]|$$)" || \
		{ echo "ERROR: Mermaid edge '$$edge' missing from SKILL.md state diagram" && exit 1; }; \
	done
	@# Verify validate-plan.mjs VALID_TRANSITIONS covers all SKILL.md transitions
	@echo "Checking validator transition coverage..."
	@for pair in "EXPLORE→PLAN" "PLAN→EXPLORE" "PLAN→PLAN" "PLAN→EXECUTE" "EXECUTE→REFLECT" \
		"REFLECT→CLOSE" "REFLECT→PIVOT" "REFLECT→EXPLORE" "REFLECT→EXECUTE" \
		"PIVOT→PLAN"; do \
		grep -qF "\"$$pair\"" src/scripts/validate-plan.mjs || \
		{ echo "ERROR: validate-plan.mjs VALID_TRANSITIONS missing $$pair" && exit 1; }; \
	done
	@# Verify README <-> SKILL.md File Ownership table parity
	@echo "Checking doc parity (README <-> SKILL.md File Ownership)..."
	@node src/scripts/check-doc-parity.mjs || exit 1
	@# Verify README version badge and test-count badge match VERSION and TEST_COUNT files
	@echo "Checking README badge parity (version + test count)..."
	@node src/scripts/check-readme-parity.mjs || exit 1
	@# Verify CHANGELOG.md's first "## [X.Y.Z]" entry matches the VERSION file
	@echo "Checking CHANGELOG parity (top entry <-> VERSION)..."
	@node src/scripts/check-changelog-parity.mjs || exit 1
	@# Verify agent/module prose wiring: script paths, reference citations, section pointers, skill-path resolution
	@# --emit-edges is opt-in at the call sites (this line +
	@# build.ps1 Invoke-Validate — a 2-place lockstep fact; edit both together). Do NOT make emission default-on
	@# in check-agent-wiring.mjs: no-flag runs must stay read-only (first-of-kind writer among check-* gates).
	@# No explicit path — the default src/references/kg-edges.jsonl applies. See decisions.md D-003.
	@echo "Checking agent wiring (script paths, references, section pointers)..."
	@node src/scripts/check-agent-wiring.mjs --emit-edges || exit 1
	@# Verify bootstrap's PLAN_TEMPLATES byte-match file-formats.md's <!-- SKELETON:* --> regions
	@echo "Checking template parity (bootstrap PLAN_TEMPLATES <-> file-formats.md skeletons)..."
	@node src/scripts/check-template-parity.mjs || exit 1
	@# Verify register density (jargon-marker ratchet) against committed per-file ceilings
	@echo "Checking register density (jargon-marker ratchet)..."
	@node src/scripts/check-register.mjs || exit 1
	@echo "Validation passed!"

# Check script syntax
.PHONY: lint
lint:
	@# NOTE: unused-import detection is intentionally NOT performed here. The repo is dependency-free
	@# (all imports are Node builtins or ./shared.mjs); a real import linter would require an npm
	@# dependency, violating the dependency-free invariant. Syntax-only by design — do NOT add an
	@# import-linter or any npm tooling.
	@echo "Checking script syntax..."
	node --check src/scripts/bootstrap.mjs
	node --check src/scripts/validate-plan.mjs
	node --check src/scripts/blast-radius.mjs
	node --check src/scripts/scar-scan.mjs
	node --check src/scripts/shared.mjs
	node --check src/scripts/check-doc-parity.mjs
	node --check src/scripts/check-readme-parity.mjs
	node --check src/scripts/check-changelog-parity.mjs
	node --check src/scripts/check-test-count.mjs
	node --check src/scripts/check-agent-wiring.mjs
	node --check src/scripts/check-template-parity.mjs
	node --check src/scripts/check-register.mjs
	node --check src/scripts/emit-state.mjs
	node --check src/scripts/emit-template.mjs
	node --check src/scripts/schema.mjs
	node --check src/scripts/dashboard.mjs
	node --check src/scripts/session-title.mjs
	node --check src/scripts/squash-plan.mjs
	@echo "Syntax check passed!"

# Run tests
# NOTE: check-test-count.mjs is the ONE suite runner. It enumerates every src/scripts/*.test.mjs, runs
# the suite once, fails on any failing test, compares TEST_COUNT against the live pass count (plus skipped on win32 only; a skip elsewhere fails, and any todo test fails;
# defect #7: README<->TEST_COUNT parity passes when BOTH are stale) and prints an excerpt of any failure.
# This target used to run `node --test <list>` first, which paid for the ~90s suite twice.
# It is NOT in `validate`, which must stay fast and suite-free.
# Keep this target in lockstep with build.ps1's Invoke-Test.
.PHONY: test
test: lint
	@echo "Running all test suites and checking TEST_COUNT against the live result..."
	node src/scripts/check-test-count.mjs
	@echo "Tests passed!"

# Clean build artifacts
.PHONY: clean
clean:
	@echo "Cleaning build artifacts..."
	rm -rf $(BUILD_DIR)
	rm -rf $(DIST_DIR)
	rm -f src/references/kg-edges.jsonl
	@echo "Clean complete"

# Show package contents
.PHONY: list
list: build
	@echo "Package contents:"
	@find $(BUILD_DIR)/$(SKILL_NAME) -type f | sort

# Opt-in: deploy repo source to the local installed skill (writes to $HOME). Not a prereq of build/package.
.PHONY: sync-skill
sync-skill:
# The guards are the FIRST recipe lines: nothing below (mkdir, rm, cp) may run before they pass.
# An empty HOME would turn every path into `/.claude/...`; a symlinked install dir would let the
# prune below delete whatever the link points at (a developer who links the install's scripts/ to
# src/scripts/ would lose the repo sources). Detect and refuse; never follow, never delete.
	@test -n "$(HOME)" || { echo "ERROR: HOME is empty; refusing to sync" && exit 1; }
	@bad=0; for d in "$(SKILL_INSTALL_DIR)" "$(SKILL_INSTALL_DIR)/scripts" "$(SKILL_INSTALL_DIR)/scripts/modules" "$(SKILL_INSTALL_DIR)/references" "$(SKILL_INSTALL_DIR)/agents"; do \
		if [ -L "$$d" ]; then echo "ERROR: $$d is a symlink; refusing to prune through it"; bad=1; fi; \
	done; test "$$bad" = 0 || { echo "ERROR: install path is a symlink (nothing was changed)" && exit 1; }
	@echo "Syncing repo source to local installed skill: $(SKILL_INSTALL_DIR)"
	mkdir -p "$(SKILL_INSTALL_DIR)/references"
	mkdir -p "$(SKILL_INSTALL_DIR)/scripts"
	mkdir -p "$(SKILL_INSTALL_DIR)/scripts/modules"
	mkdir -p "$(SKILL_INSTALL_DIR)/agents"
	mkdir -p "$(AGENTS_INSTALL_DIR)"
	mkdir -p "$(COMMANDS_INSTALL_DIR)"
# Prune before copy: `cp` alone cannot remove a file that was DELETED from the repo, so a
# copy-only sync leaves orphans behind forever (v2.35.0 removed xml.mjs/changelog.mjs; a
# copy-only sync would have left both live in the install). Prune by glob, per directory.
# The four dirs below are wholly owned by this skill, so a glob prune is safe there.
# Every install path is double-quoted (a HOME with a space must not split an `rm -rf`); the glob
# stays OUTSIDE the quotes so it still expands.
	rm -f "$(SKILL_INSTALL_DIR)"/scripts/*.mjs
	rm -f "$(SKILL_INSTALL_DIR)"/scripts/*.json
	rm -f "$(SKILL_INSTALL_DIR)"/scripts/modules/*.md
	rm -f "$(SKILL_INSTALL_DIR)"/references/*.md
	rm -f "$(SKILL_INSTALL_DIR)"/agents/*.md
# Pre-restructure litter in the install ROOT (D-005): exactly these four named paths, never a
# glob. The HOME guard at the top keeps an empty HOME from turning the target into `rm -rf /.claude/...`.
# If the install is a git checkout (<install>/.git exists, D-009) the prune AND the allowlist
# check are skipped: those top-level files are the user's checked-out tree, not our litter, and
# a prune there can destroy uncommitted work. The copy and the diff verify still run.
	@if [ -e "$(SKILL_INSTALL_DIR)/.git" ]; then echo "WARNING: $(SKILL_INSTALL_DIR) is a git checkout. sync-skill overwrites files there and leaves the rest alone; for a plain install, delete that folder and run sync-skill again."; else rm -rf "$(SKILL_INSTALL_DIR)/src" "$(SKILL_INSTALL_DIR)/CLAUDE.md" "$(SKILL_INSTALL_DIR)/Makefile" "$(SKILL_INSTALL_DIR)/build.ps1"; fi
# $(AGENTS_INSTALL_DIR) is SHARED with every other installed skill. Prune ONLY our own
# ip-*.md agents here — a glob prune would delete other skills' agent definitions.
	rm -f "$(AGENTS_INSTALL_DIR)"/ip-*.md
# $(COMMANDS_INSTALL_DIR) is SHARED too (the user's own slash commands live there). Prune ONLY
# our own ip-dashboard.md, by exact name — never a glob.
	rm -f "$(COMMANDS_INSTALL_DIR)/ip-dashboard.md"
	cp src/SKILL.md "$(SKILL_INSTALL_DIR)/SKILL.md"
# Copy scripts via $(SCRIPT_FILES), which already excludes %.test.mjs and includes the .json
# gate-data files. The raw `cp src/scripts/*.mjs` glob shipped all *.test.mjs into the live
# install (D-008 regression, re-fixed here); do NOT revert to it. See decisions.md D-002.
	cp $(SCRIPT_FILES) "$(SKILL_INSTALL_DIR)/scripts/"
	cp src/scripts/modules/*.md "$(SKILL_INSTALL_DIR)/scripts/modules/"
	cp src/references/*.md "$(SKILL_INSTALL_DIR)/references/"
	cp README.md LICENSE CHANGELOG.md VERSION "$(SKILL_INSTALL_DIR)/"
	cp src/agents/*.md "$(SKILL_INSTALL_DIR)/agents/"
	cp src/agents/*.md "$(AGENTS_INSTALL_DIR)/"
	cp src/commands/ip-dashboard.md "$(COMMANDS_INSTALL_DIR)/ip-dashboard.md"
# Allowlist check (D-005): every top-level entry of a PLAIN install must be one sync-skill (or the
# build package) writes, or .claude. Detect only, NEVER delete. Skipped for a git checkout (D-009).
# The flag is accumulated and tested after the loop so a bad entry fails the target from ANY
# iteration, not just the last (a subshell exit would not). It runs before the success line.
	@if [ ! -e "$(SKILL_INSTALL_DIR)/.git" ]; then bad=0; for p in "$(SKILL_INSTALL_DIR)"/* "$(SKILL_INSTALL_DIR)"/.[!.]* "$(SKILL_INSTALL_DIR)"/..?*; do \
		[ -e "$$p" ] || [ -L "$$p" ] || continue; e=$$(basename "$$p"); \
		case "$$e" in SKILL.md|README.md|LICENSE|CHANGELOG.md|VERSION|scripts|references|agents|commands|.claude) ;; \
		*) echo "ERROR: unexpected entry in install: $$e"; bad=1;; esac; \
	done; test "$$bad" = 0 || { echo "ERROR: install holds entries sync-skill does not own (not deleted)" && exit 1; }; fi
# Verify ALL synced trees, not just agents+modules. The old check diffed only those two, so a
# stale script or reference could survive a "Sync verified." with no complaint.
# kg-edges.jsonl is generated-only (gitignored, regenerated
# by every `make validate`, removed by `clean`). It must NOT be committed, synced, or shipped — do NOT drop
# this exclusion or widen any src/references/*.md copy glob to include it. Gitignore does not hide files
# from `diff -rq`, hence the explicit exclude here. See decisions.md D-002.
# Exclude *.test.mjs from the scripts diff — the copy above deliberately ships no test files, so
# an unfiltered diff would false-fail on every src-side test file as "only in src/scripts".
# The guard below then asserts, non-vacuously, that ZERO test files leaked into the install
# (restoring D-008's verification shape — the old whole-dir diff passed vacuously). See D-002.
	@test -z "$$(ls "$(SKILL_INSTALL_DIR)"/scripts/*.test.mjs 2>/dev/null)" || { echo "ERROR: sync-skill shipped *.test.mjs into the install (D-008 regression)" && exit 1; }
	@diff -rq --exclude='.claude' --exclude='*.test.mjs' src/scripts "$(SKILL_INSTALL_DIR)/scripts" \
	  && diff -rq --exclude='.claude' --exclude='kg-edges.jsonl' src/references "$(SKILL_INSTALL_DIR)/references" \
	  && diff -rq --exclude='.claude' src/agents "$(SKILL_INSTALL_DIR)/agents" \
	  && diff -rq --exclude='.claude' src/scripts/modules "$(SKILL_INSTALL_DIR)/scripts/modules" \
	  && diff -q src/SKILL.md "$(SKILL_INSTALL_DIR)/SKILL.md" \
	  && diff -q VERSION "$(SKILL_INSTALL_DIR)/VERSION" \
	  && diff -q README.md "$(SKILL_INSTALL_DIR)/README.md" \
	  && diff -q LICENSE "$(SKILL_INSTALL_DIR)/LICENSE" \
	  && diff -q CHANGELOG.md "$(SKILL_INSTALL_DIR)/CHANGELOG.md" \
	  && diff -q src/commands/ip-dashboard.md "$(COMMANDS_INSTALL_DIR)/ip-dashboard.md" \
	  && echo "Sync verified (scripts, references, agents, modules, SKILL.md, VERSION, README/LICENSE/CHANGELOG, commands)." \
	  || (echo "ERROR: sync diff mismatch" && exit 1)
# Help
.PHONY: help
help:
	@echo "Iterative Planner Skill - Makefile targets:"
	@echo ""
	@echo "  make build           - Build skill package structure"
	@echo "  make build-combined  - Build single-file skill with inlined references"
	@echo "  make package         - Create zip package (default)"
	@echo "  make package-combined - Create single-file skill package"
	@echo "  make package-tar     - Create tarball package"
	@echo "  make validate        - Validate skill structure"
	@echo "  make lint            - Check script syntax"
	@echo "  make test            - Run tests"
	@echo "  make clean           - Remove build artifacts"
	@echo "  make list            - Show package contents"
	@echo "  make sync-skill      - Opt-in: deploy repo source to local installed skill (writes to \$$HOME)"
	@echo "  make help            - Show this help"
	@echo ""
	@echo "Skill: $(SKILL_NAME) v$(VERSION)"
