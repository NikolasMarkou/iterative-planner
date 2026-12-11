#Requires -Version 7
# build.ps1 - PowerShell build script for Iterative Planner Claude Skill
# Usage: .\build.ps1 [command]
# Commands: build, build-combined, package, package-combined, package-tar, validate, lint, test, clean, list, sync-skill, help
#
# PowerShell 7+ is REQUIRED, and every Get-Content/Set-Content below names -Encoding utf8
# explicitly. Under Windows PowerShell 5.1 both default to the ANSI codepage, so the
# read-modify-write of SKILL.md (Invoke-Build) and the combined single-file build
# (Invoke-BuildCombined) would corrupt every non-ASCII glyph — and SKILL.md is dense with
# em dashes, arrows, section signs and check marks. The Makefile channel is byte-clean
# (cp + sed), so this is the one channel that needs the guard. Do NOT drop -Encoding.

param(
    [Parameter(Position=0)]
    [string]$Command = "package"
)

$SkillName = "iterative-planner"
$Version = (Get-Content "$PSScriptRoot/VERSION" -Raw -Encoding utf8).Trim()
$BuildDir = "build"
$DistDir = "dist"

function Show-Help {
    Write-Host "Iterative Planner Skill - Build Script" -ForegroundColor Cyan
    Write-Host ""
    Write-Host "Usage: .\build.ps1 [command]"
    Write-Host ""
    Write-Host "Commands:"
    Write-Host "  build            - Build skill package structure"
    Write-Host "  build-combined   - Build single-file skill with inlined references"
    Write-Host "  package          - Create zip package"
    Write-Host "  package-combined - Create single-file skill in dist/"
    Write-Host "  package-tar      - Create tarball package"
    Write-Host "  validate         - Validate skill structure"
    Write-Host "  lint             - Check script syntax"
    Write-Host "  test             - Run tests"
    Write-Host "  clean            - Remove build artifacts"
    Write-Host "  list             - Show package contents"
    Write-Host "  sync-skill       - Opt-in: deploy repo source to local installed skill (writes to `$HOME)"
    Write-Host "  help             - Show this help"
    Write-Host ""
    Write-Host "Skill: $SkillName v$Version" -ForegroundColor Green
}

function Invoke-Build {
    Write-Host "Building skill package: $SkillName" -ForegroundColor Yellow

    # Create directories
    $skillDir = Join-Path $BuildDir $SkillName
    # Prune first: Copy-Item never removes a file deleted from the source (matches the Makefile rm -rf).
    if (Test-Path $skillDir) { Remove-Item -Recurse -Force $skillDir }
    New-Item -ItemType Directory -Force -Path $skillDir | Out-Null
    New-Item -ItemType Directory -Force -Path "$skillDir/references" | Out-Null
    New-Item -ItemType Directory -Force -Path "$skillDir/scripts" | Out-Null
    New-Item -ItemType Directory -Force -Path "$skillDir/scripts/modules" | Out-Null

    # Copy main skill file
    Copy-Item "src/SKILL.md" $skillDir
    $skillMdPath = Join-Path $skillDir "SKILL.md"
    $skillMdContent = Get-Content $skillMdPath -Raw -Encoding utf8
    $skillMdContent = $skillMdContent -replace '__SKILL_VERSION__', $Version
    $skillMdContent = $skillMdContent -replace '__SKILL_DATE__', ([DateTime]::UtcNow.ToString('yyyy-MM-dd'))
    $skillMdContent = $skillMdContent -replace '__SKILL_COMMIT__', $(try { $c = git rev-parse --short HEAD 2>$null; if ($LASTEXITCODE -eq 0 -and $c) { $c } else { 'unknown' } } catch { 'unknown' })
    Set-Content -Path $skillMdPath -Value $skillMdContent -Encoding utf8

    # Copy reference files
    Copy-Item "src/references/*.md" "$skillDir/references/"

    # Copy scripts
    Get-ChildItem "src/scripts/*.mjs" -Exclude "*.test.mjs" | Copy-Item -Destination "$skillDir/scripts/"
    # Gate data files (e.g. register-baseline.json — check-register.mjs's committed ceilings) ship with the scripts
    Copy-Item "src/scripts/*.json" "$skillDir/scripts/"

    # Copy per-state rule modules (emitted on demand by emit-state.mjs)
    Copy-Item "src/scripts/modules/*.md" "$skillDir/scripts/modules/"

    # Copy agent definitions (if any)
    if (Test-Path "src/agents") {
        New-Item -ItemType Directory -Force -Path "$skillDir/agents" | Out-Null
        Copy-Item "src/agents/*.md" "$skillDir/agents/"
    }

    # Copy slash-command definitions (if any)
    if (Test-Path "src/commands") {
        New-Item -ItemType Directory -Force -Path "$skillDir/commands" | Out-Null
        Copy-Item "src/commands/*.md" "$skillDir/commands/"
    }

    # Copy documentation. VERSION ships INSIDE the package: bootstrap.mjs resolves the skill
    # version at runtime by probing <pkg>/VERSION (installed) / <repo>/VERSION (dev). Without
    # it the installed skill stamps every new plan "unknown". 1:1 with the Makefile DOC_FILES.
    @("README.md", "LICENSE", "CHANGELOG.md", "VERSION") | ForEach-Object {
        Copy-Item $_ $skillDir -ErrorAction Stop
    }

    Write-Host "Build complete: $skillDir" -ForegroundColor Green
}

function Invoke-BuildCombined {
    Write-Host "Building combined single-file skill..." -ForegroundColor Yellow

    New-Item -ItemType Directory -Force -Path $BuildDir | Out-Null

    $outputFile = Join-Path $BuildDir "$SkillName-combined.md"

    # Start with SKILL.md
    $content = Get-Content "src/SKILL.md" -Raw -Encoding utf8
    $content += "`n`n---`n`n# Bundled References`n"

    # Append each reference file
    Get-ChildItem "src/references/*.md" | Sort-Object Name | ForEach-Object {
        $content += "`n---`n`n"
        $content += Get-Content $_.FullName -Raw -Encoding utf8
    }

    # Re-inline the per-state rule modules so the single-file channel is self-contained
    # (emit-state.mjs is not runnable in a paste context — the bodies must be baked in).
    $content += "`n`n---`n`n# Bundled State Modules`n"
    Get-ChildItem "src/scripts/modules/*.md" | Sort-Object Name | ForEach-Object {
        $state = $_.BaseName -replace '^state-', ''
        $content += "`n---`n`n"
        $content += "## State Module: $state`n`n"
        $content += Get-Content $_.FullName -Raw -Encoding utf8
    }

    $content += "`n---`n`n"
    # The single honest disclosure. Rewriting all ~22 surviving script pointers was
    # rejected: they are protocol prose, and none is runnable here anyway. It sits at the
    # END because SKILL.md's YAML frontmatter must remain the file's first bytes.
    # Keep byte-identical to the Makefile note — check-doc-parity.test.mjs pins the pair.
    $content += "> **Note**: This combined file is a PASTE-INTO-CONTEXT artifact, not an installed skill.`n"
    $content += "> **No ``node <skill-path>/scripts/...`` invocation in this file is runnable as written** —`n"
    $content += "> the file ships no scripts at all. Every such line names a command that requires the full`n"
    $content += "> zip/tarball package; read them as pointers, not as instructions to run. ``emit-state`` and`n"
    $content += "> ``emit-template`` pointers are the exception: their output is inlined above, so they are`n"
    $content += "> rewritten in place. This file also omits the sub-agent definitions (``src/agents/*.md``),`n"
    $content += "> so it runs in SKILL.md's single-thread monolithic-fallback mode, and plan directories`n"
    $content += "> must be created with the full package or by hand.`n"

    # Rewrite references/ cross-references to anchor links (content is inlined above).
    # Keys are SINGLE-quoted, so backticks are literal — they must use SINGLE
    # backticks to match SKILL.md's single-backtick code spans (`references/x.md`).
    # Double backticks here matched nothing, leaving dangling links on Windows (L7).
    $refMap = @{
        '`references/blast-radius.md`' = 'the Blast Radius Reference section of this file'
        '`references/code-hygiene.md`' = 'the Code Hygiene Reference section of this file'
        '`references/complexity-control.md`' = 'the Complexity Control Reference section of this file'
        '`references/convergence-metrics.md`' = 'the Convergence Metrics Reference section of this file'
        '`references/decision-anchoring.md`' = 'the Decision Anchoring Reference section of this file'
        '`references/file-formats.md`' = 'the File Formats Reference section of this file'
        '`references/planning-rigor.md`' = 'the Planning Rigor Reference section of this file'
        '`references/root-cause-analysis.md`' = 'the Root Cause Analysis Methods Reference section of this file'
        '`references/python-software.md`' = 'the Software-Engineering Caveat section of this file'
        '`src/references/blast-radius.md`' = 'the Blast Radius Reference section of this file'
        '`src/references/code-hygiene.md`' = 'the Code Hygiene Reference section of this file'
        '`src/references/complexity-control.md`' = 'the Complexity Control Reference section of this file'
        '`src/references/convergence-metrics.md`' = 'the Convergence Metrics Reference section of this file'
        '`src/references/decision-anchoring.md`' = 'the Decision Anchoring Reference section of this file'
        '`src/references/file-formats.md`' = 'the File Formats Reference section of this file'
        '`src/references/planning-rigor.md`' = 'the Planning Rigor Reference section of this file'
        '`src/references/root-cause-analysis.md`' = 'the Root Cause Analysis Methods Reference section of this file'
        '`src/references/python-software.md`' = 'the Software-Engineering Caveat section of this file'
    }
    foreach ($key in $refMap.Keys) {
        $content = $content.Replace($key, $refMap[$key])
    }

    # Rewrite the emit-state.mjs / emit-template.mjs invocations: neither router is runnable in a
    # paste context, and the module bodies they would emit are inlined above as "## State Module: <s>"
    # sections. Keep this map in lockstep with the Makefile build-combined sed block —
    # check-doc-parity.test.mjs asserts both channels declare the same key/value pairs.
    $pointerMap = @{
        '`node <skill-path>/scripts/emit-state.mjs --state explore` (module: `scripts/modules/state-explore.md`)' = 'the "State Module: explore" section below (inlined verbatim from `scripts/modules/state-explore.md`)'
        '`node <skill-path>/scripts/emit-state.mjs --state plan` (module: `scripts/modules/state-plan.md`)' = 'the "State Module: plan" section below (inlined verbatim from `scripts/modules/state-plan.md`)'
        '`node <skill-path>/scripts/emit-state.mjs --state execute` (module: `scripts/modules/state-execute.md`)' = 'the "State Module: execute" section below (inlined verbatim from `scripts/modules/state-execute.md`)'
        '`node <skill-path>/scripts/emit-state.mjs --state reflect` (module: `scripts/modules/state-reflect.md`)' = 'the "State Module: reflect" section below (inlined verbatim from `scripts/modules/state-reflect.md`)'
        '`node <skill-path>/scripts/emit-state.mjs --state pivot` (module: `scripts/modules/state-pivot.md`)' = 'the "State Module: pivot" section below (inlined verbatim from `scripts/modules/state-pivot.md`)'
        'emitted on demand by the router `scripts/emit-state.mjs`, not inlined here. On **entering** a state, run `node <skill-path>/scripts/emit-state.mjs --state <state>` and follow its stdout as the authoritative per-state rules.' = 'inlined verbatim below as the "State Module: <state>" sections. On **entering** a state, read the section for that state and follow it as the authoritative per-state rules.'
        'the per-state operative rules come from the `emit-state` router (see below), NOT from inline bodies (the Per-State Rules section is summaries + pointers only)' = 'the per-state operative rules come from the inlined "State Module: <state>" sections below, NOT from the Per-State Rules section (which is summaries + pointers only)'
        'In this mode you also run `node <skill-path>/scripts/emit-state.mjs --state <state>` on entering each of EXPLORE/PLAN/EXECUTE/REFLECT/PIVOT and follow its output as the operative per-state rules (the Per-State Rules section here is now a summary + pointer; the scripts ship with the skill bundle, so the router resolves even without agent definitions installed).' = 'In this mode you also read the "State Module: <state>" section below on entering each of EXPLORE/PLAN/EXECUTE/REFLECT/PIVOT and follow it as the operative per-state rules (the Per-State Rules section here is now a summary + pointer; the module bodies are inlined verbatim in this file, so they resolve without any script).'
        '(or run `node <skill-path>/scripts/emit-template.mjs --name changelog` to get just this template — file-formats.md is the canonical fallback)' = '(the changelog template is inlined there)'
        ' — or run `node <skill-path>/scripts/emit-template.mjs --name plan` to get just this template (file-formats.md is the canonical fallback)' = ' (the plan template is inlined there)'
        ' — or run `node <skill-path>/scripts/emit-template.mjs --name verification` to get just this template (file-formats.md is the canonical fallback)' = ' (the verification template is inlined there)'
        'Full text: `node <skill-path>/scripts/emit-template.mjs --name presentation-contracts`.' = 'Full text: the Presentation Contracts section of the file-formats reference, inlined above.'
    }
    foreach ($key in $pointerMap.Keys) {
        $content = $content.Replace($key, $pointerMap[$key])
    }

    $content = $content -replace '__SKILL_VERSION__', $Version
    $content = $content -replace '__SKILL_DATE__', ([DateTime]::UtcNow.ToString('yyyy-MM-dd'))
    $content = $content -replace '__SKILL_COMMIT__', $(try { $c = git rev-parse --short HEAD 2>$null; if ($LASTEXITCODE -eq 0 -and $c) { $c } else { 'unknown' } } catch { 'unknown' })

    Set-Content -Path $outputFile -Value $content -Encoding utf8

    Write-Host "Combined skill created: $outputFile" -ForegroundColor Green
}

function Invoke-Package {
    Invoke-Validate
    Invoke-Build

    Write-Host "Packaging skill as zip..." -ForegroundColor Yellow

    New-Item -ItemType Directory -Force -Path $DistDir | Out-Null

    $zipFile = Join-Path (Resolve-Path $DistDir) "$SkillName-v$Version.zip"
    $sourcePath = Resolve-Path (Join-Path $BuildDir $SkillName)

    # Remove existing zip if present
    if (Test-Path $zipFile) {
        Remove-Item $zipFile
    }

    # Use .NET ZipFile for cross-platform compatibility
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $zip = [System.IO.Compression.ZipFile]::Open($zipFile, 'Create')

    try {
        Get-ChildItem -Path $sourcePath -Recurse -File | ForEach-Object {
            $relativePath = $_.FullName.Substring($sourcePath.Path.Length + 1)
            # Convert backslashes to forward slashes for cross-platform compatibility
            $entryName = "$SkillName/" + ($relativePath -replace '\\', '/')
            [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $entryName) | Out-Null
        }
    }
    finally {
        $zip.Dispose()
    }

    Write-Host "Package created: $zipFile" -ForegroundColor Green
}

function Invoke-PackageCombined {
    Invoke-Validate
    Invoke-BuildCombined

    New-Item -ItemType Directory -Force -Path $DistDir | Out-Null

    $source = Join-Path $BuildDir "$SkillName-combined.md"
    $dest = Join-Path $DistDir "$SkillName-combined.md"

    Copy-Item $source $dest

    Write-Host "Combined skill copied to: $dest" -ForegroundColor Green
}

function Invoke-Validate {
    Write-Host "Validating skill structure..." -ForegroundColor Yellow

    $errors = @()

    # Check SKILL.md exists
    if (-not (Test-Path "src/SKILL.md")) {
        $errors += "ERROR: src/SKILL.md not found"
    } else {
        $content = Get-Content "src/SKILL.md" -Raw -Encoding utf8
        # Frontmatter fields are checked INSIDE the first --- ... --- block only (the Makefile's FM_AWK);
        # a body line starting with "name:" must not satisfy them.
        $skillFm = if ($content -match '(?s)\A---\r?\n(.*?)\r?\n---') { $Matches[1] } else { "" }
        if ($skillFm -notmatch "(?m)^name:") {
            $errors += "ERROR: SKILL.md missing 'name' in frontmatter"
        }
        if ($skillFm -notmatch "(?m)^description:") {
            $errors += "ERROR: SKILL.md missing 'description' in frontmatter"
        }

        # Verify all references/ cross-references resolve to actual files
        Write-Host "Checking cross-references..."
        $refs = [regex]::Matches($content, 'references/[a-z0-9_-]+\.md') | ForEach-Object { $_.Value } | Sort-Object -Unique
        foreach ($ref in $refs) {
            if (-not (Test-Path "src/$ref")) {
                $errors += "ERROR: SKILL.md references src/$ref but file not found"
            }
        }

        # Verify every protocol transition appears as a literal Mermaid edge in the state diagram.
        # NOT a loose "FROM.*TO" match: that matched any line naming the two states in order, so
        # "PLAN.*PLAN" could not fail on any document mentioning PLAN twice on one line. Match the
        # indented `FROM --> TO` edge itself. Keep in lockstep with the Makefile validate target.
        Write-Host "Checking state machine consistency..."
        $mermaidEdges = @(
            "EXPLORE --> PLAN", "PLAN --> EXPLORE", "PLAN --> PLAN",
            "PLAN --> EXECUTE", "EXECUTE --> REFLECT", "REFLECT --> CLOSE",
            "REFLECT --> PIVOT", "REFLECT --> EXPLORE", "REFLECT --> EXECUTE",
            "PIVOT --> PLAN"
        )
        # Scoped to the inside of the mermaid fence (the Makefile's MERMAID_AWK), not anywhere in the file.
        $mermaidBlock = if ($content -match '(?s)```mermaid\r?\n(.*?)\r?\n```') { $Matches[1] } else { "" }
        foreach ($edge in $mermaidEdges) {
            $pattern = '(?m)^\s+' + [regex]::Escape($edge) + '(\s|$)'
            if ($mermaidBlock -notmatch $pattern) {
                $errors += "ERROR: Mermaid edge '$edge' missing from SKILL.md state diagram"
            }
        }
    }

    # Check directories
    if (-not (Test-Path "src/references")) {
        $errors += "ERROR: src/references/ directory not found"
    }
    if (-not (Test-Path "src/scripts")) {
        $errors += "ERROR: src/scripts/ directory not found"
    }

    # Verify bootstrap.mjs creates expected plan directory files.
    # A MISSING script is a hard FAIL, not a skip: the Makefile channel greps the file directly and
    # dies when it is gone, so wrapping this in a plain `if (Test-Path ...)` made a deleted script
    # pass validation SILENTLY on Windows only — the exact drift this lockstep invariant exists to
    # prevent. Same shape for every mandatory script and gate below.
    if (-not (Test-Path "src/scripts/bootstrap.mjs")) {
        $errors += "ERROR: src/scripts/bootstrap.mjs not found"
    } else {
        Write-Host "Checking bootstrap file list..."
        $bsContent = Get-Content "src/scripts/bootstrap.mjs" -Raw -Encoding utf8
        foreach ($f in @("state.md", "plan.md", "decisions.md", "findings.md", "progress.md", "verification.md", "changelog.md")) {
            if ($bsContent -notmatch [regex]::Escape($f)) {
                $errors += "ERROR: bootstrap.mjs does not create $f"
            }
        }
        # Verify bootstrap.mjs creates expected subdirectories
        Write-Host "Checking bootstrap directory creation..."
        foreach ($d in @("checkpoints", "findings")) {
            if ($bsContent -notmatch [regex]::Escape($d)) {
                $errors += "ERROR: bootstrap.mjs does not create $d/ directory"
            }
        }
        # Verify bootstrap.mjs references consolidated files
        Write-Host "Checking consolidated file references..."
        if ($bsContent -notmatch "FINDINGS\.md") {
            $errors += "ERROR: bootstrap.mjs does not reference FINDINGS.md"
        }
        if ($bsContent -notmatch "DECISIONS\.md") {
            $errors += "ERROR: bootstrap.mjs does not reference DECISIONS.md"
        }
        if ($bsContent -notmatch "LESSONS\.md") {
            $errors += "ERROR: bootstrap.mjs does not reference LESSONS.md"
        }
        if ($bsContent -notmatch "INDEX\.md") {
            $errors += "ERROR: bootstrap.mjs does not reference INDEX.md"
        }
        if ($bsContent -notmatch [regex]::Escape('join(plansDir, "SYSTEM.md")')) {
            $errors += "ERROR: bootstrap.mjs does not create SYSTEM.md"
        }
        if ($bsContent -notmatch [regex]::Escape('join(plansDir, "ANCHORS.md")')) {
            $errors += "ERROR: bootstrap.mjs does not create ANCHORS.md"
        }
    }

    # Verify agent definitions have required frontmatter
    if (Test-Path "src/agents") {
        Write-Host "Checking agent definitions..."
        Get-ChildItem "src/agents/*.md" | ForEach-Object {
            $agentContent = Get-Content $_.FullName -Raw -Encoding utf8
            $agentFm = if ($agentContent -match '(?s)\A---\r?\n(.*?)\r?\n---') { $Matches[1] } else { "" }
            if ($agentFm -notmatch "(?m)^name:") {
                $errors += "ERROR: $($_.Name) missing 'name' in frontmatter"
            }
            if ($agentFm -notmatch "(?m)^description:") {
                $errors += "ERROR: $($_.Name) missing 'description' in frontmatter"
            }
            if ($agentFm -notmatch "(?m)^tools:") {
                $errors += "ERROR: $($_.Name) missing 'tools' in frontmatter"
            }
        }
    }

    # Verify validate-plan.mjs VALID_TRANSITIONS covers all SKILL.md transitions
    if (-not (Test-Path "src/scripts/validate-plan.mjs")) {
        $errors += "ERROR: src/scripts/validate-plan.mjs not found"
    } else {
        Write-Host "Checking validator transition coverage..."
        $vpContent = Get-Content "src/scripts/validate-plan.mjs" -Raw -Encoding utf8
        $requiredTransitions = @(
            "EXPLORE→PLAN", "PLAN→EXPLORE", "PLAN→PLAN",
            "PLAN→EXECUTE", "EXECUTE→REFLECT", "REFLECT→CLOSE",
            "REFLECT→PIVOT", "REFLECT→EXPLORE", "REFLECT→EXECUTE",
            "PIVOT→PLAN"
        )
        foreach ($t in $requiredTransitions) {
            if (-not $vpContent.Contains("`"$t`"")) {
                $errors += "ERROR: validate-plan.mjs VALID_TRANSITIONS missing $t"
            }
        }
    }

    # Verify README <-> SKILL.md File Ownership table parity
    Write-Host "Checking doc parity (README <-> SKILL.md File Ownership)..."
    node src/scripts/check-doc-parity.mjs
    if ($LASTEXITCODE -ne 0) {
        $errors += "ERROR: README File Ownership table out of parity with SKILL.md (see check-doc-parity.mjs)"
    }

    # Verify README version badge and test-count badge match VERSION and TEST_COUNT files
    Write-Host "Checking README badge parity (version + test count)..."
    node src/scripts/check-readme-parity.mjs
    if ($LASTEXITCODE -ne 0) {
        $errors += "ERROR: README badges out of parity with VERSION/TEST_COUNT (see check-readme-parity.mjs)"
    }

    # Verify CHANGELOG.md's first "## [X.Y.Z]" entry matches the VERSION file
    Write-Host "Checking CHANGELOG parity (top entry <-> VERSION)..."
    node src/scripts/check-changelog-parity.mjs
    if ($LASTEXITCODE -ne 0) {
        $errors += "ERROR: CHANGELOG.md top entry out of parity with VERSION (see check-changelog-parity.mjs)"
    }

    # Verify agent/module prose wiring: script paths, reference citations, section pointers, skill-path resolution
    # --emit-edges kept in lockstep with the Makefile validate call site (2-place fact; edit both together) — see plan decisions.md D-003
    Write-Host "Checking agent wiring (script paths, references, section pointers)..."
    node src/scripts/check-agent-wiring.mjs --emit-edges
    if ($LASTEXITCODE -ne 0) {
        $errors += "ERROR: agent/module prose wiring is broken (see check-agent-wiring.mjs)"
    }

    # Verify bootstrap's PLAN_TEMPLATES byte-match file-formats.md's <!-- SKELETON:* --> regions
    Write-Host "Checking template parity (bootstrap PLAN_TEMPLATES <-> file-formats.md skeletons)..."
    node src/scripts/check-template-parity.mjs
    if ($LASTEXITCODE -ne 0) {
        $errors += "ERROR: bootstrap PLAN_TEMPLATES out of parity with file-formats.md SKELETON regions (see check-template-parity.mjs)"
    }

    # Verify register density (jargon-marker ratchet) against committed per-file ceilings
    Write-Host "Checking register density..."
    node src/scripts/check-register.mjs
    if ($LASTEXITCODE -ne 0) {
        $errors += "ERROR: register density exceeds committed ceiling or anti-vacuity floor tripped (see check-register.mjs)"
    }

    if ($errors.Count -gt 0) {
        $errors | ForEach-Object { Write-Host $_ -ForegroundColor Red }
        exit 1
    }

    Write-Host "Validation passed!" -ForegroundColor Green
}

function Invoke-Lint {
    Write-Host "Checking script syntax..." -ForegroundColor Yellow
    foreach ($script in @("bootstrap.mjs", "validate-plan.mjs", "blast-radius.mjs", "scar-scan.mjs", "shared.mjs", "check-doc-parity.mjs", "check-readme-parity.mjs", "check-changelog-parity.mjs", "check-test-count.mjs", "check-agent-wiring.mjs", "check-template-parity.mjs", "check-register.mjs", "emit-state.mjs", "emit-template.mjs", "schema.mjs", "dashboard.mjs", "session-title.mjs", "squash-plan.mjs")) {
        node --check "src/scripts/$script"
        if ($LASTEXITCODE -ne 0) {
            Write-Host "Syntax check failed: $script" -ForegroundColor Red
            exit 1
        }
    }
    Write-Host "Syntax check passed!" -ForegroundColor Green
}

function Invoke-PackageTar {
    Invoke-Validate
    Invoke-Build

    Write-Host "Packaging skill as tarball..." -ForegroundColor Yellow

    New-Item -ItemType Directory -Force -Path $DistDir | Out-Null

    $tarFile = Join-Path (Resolve-Path $DistDir) "$SkillName-v$Version.tar.gz"

    # Remove existing tarball if present (matches the Makefile rm -f)
    if (Test-Path $tarFile) { Remove-Item -Force $tarFile }

    tar -czvf $tarFile -C $BuildDir $SkillName
    if ($LASTEXITCODE -ne 0) {
        Write-Host "Tarball creation failed!" -ForegroundColor Red
        exit 1
    }

    Write-Host "Package created: $tarFile" -ForegroundColor Green
}

# NOTE: check-test-count.mjs is wired here and NOT into Invoke-Validate — it re-runs the
# suite (defect #7: nothing compared TEST_COUNT against reality; README<->TEST_COUNT
# parity passes when BOTH are stale). Validate must stay fast and suite-free.
# Keep this function in lockstep with the Makefile's `test` target.
function Invoke-Test {
    Invoke-Lint

    # check-test-count.mjs is the ONE suite runner (it enumerates every src/scripts/*.test.mjs, runs the
    # suite once, fails on any failing test and on a mismatch between TEST_COUNT and the live pass count, plus skipped on win32 only; a skip elsewhere fails, and any todo test fails). Do not add a separate
    # `node --test` here: that paid for the whole suite twice. 1:1 with the Makefile test target.
    Write-Host "Running all test suites and checking TEST_COUNT against the live result..." -ForegroundColor Yellow

    node src/scripts/check-test-count.mjs
    if ($LASTEXITCODE -ne 0) {
        Write-Host "Tests failed or TEST_COUNT is out of sync with the live suite result!" -ForegroundColor Red
        exit 1
    }

    Write-Host "Tests passed!" -ForegroundColor Green
}

function Invoke-Clean {
    Write-Host "Cleaning build artifacts..." -ForegroundColor Yellow

    if (Test-Path $BuildDir) {
        Remove-Item -Recurse -Force $BuildDir
    }
    if (Test-Path $DistDir) {
        Remove-Item -Recurse -Force $DistDir
    }
    # Generated by check-agent-wiring.mjs --emit-edges during validate (gitignored, never committed)
    if (Test-Path "src/references/kg-edges.jsonl") {
        Remove-Item -Force "src/references/kg-edges.jsonl"
    }

    Write-Host "Clean complete" -ForegroundColor Green
}

function Invoke-List {
    Invoke-Build

    Write-Host "Package contents:" -ForegroundColor Cyan
    Get-ChildItem -Recurse (Join-Path $BuildDir $SkillName) |
        Where-Object { -not $_.PSIsContainer } |
        ForEach-Object { $_.FullName.Replace((Get-Location).Path + [IO.Path]::DirectorySeparatorChar, "") }
}

# Opt-in: deploy repo source to the local installed skill (writes to $HOME). Not a prereq of build/package.
function Invoke-SyncSkill {
    # The guards come FIRST: nothing below (no directory creation, deletion or copy) may run before they pass.
    # An empty HOME would resolve every path to a root path; a symlinked install dir would let the
    # prune below delete whatever the link points at. Detect and refuse; never follow, never delete.
    if ([string]::IsNullOrEmpty($HOME)) {
        Write-Host "ERROR: HOME is empty; refusing to sync" -ForegroundColor Red
        exit 1
    }
    $skillInstallDir = Join-Path $HOME ".claude/skills/$SkillName"
    $agentsInstallDir = Join-Path $HOME ".claude/agents"
    $commandsInstallDir = Join-Path $HOME ".claude/commands"

    $linked = $false
    foreach ($d in @($skillInstallDir, "$skillInstallDir/scripts", "$skillInstallDir/scripts/modules", "$skillInstallDir/references", "$skillInstallDir/agents")) {
        $item = Get-Item -LiteralPath $d -Force -ErrorAction SilentlyContinue
        if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            Write-Host "ERROR: $d is a symlink; refusing to prune through it" -ForegroundColor Red
            $linked = $true
        }
    }
    if ($linked) {
        Write-Host "ERROR: install path is a symlink (nothing was changed)" -ForegroundColor Red
        exit 1
    }

    Write-Host "Syncing repo source to local installed skill: $skillInstallDir" -ForegroundColor Yellow

    New-Item -ItemType Directory -Force -Path "$skillInstallDir/references" | Out-Null
    New-Item -ItemType Directory -Force -Path "$skillInstallDir/scripts" | Out-Null
    New-Item -ItemType Directory -Force -Path "$skillInstallDir/scripts/modules" | Out-Null
    New-Item -ItemType Directory -Force -Path "$skillInstallDir/agents" | Out-Null
    New-Item -ItemType Directory -Force -Path $agentsInstallDir | Out-Null
    New-Item -ItemType Directory -Force -Path $commandsInstallDir | Out-Null

    # Prune before copy: Copy-Item alone cannot remove a file that was DELETED from the repo, so a
    # copy-only sync leaves orphans behind forever (v2.35.0 removed xml.mjs/changelog.mjs; a
    # copy-only sync would have left both live in the install). Prune by glob, per directory.
    # The four dirs below are wholly owned by this skill, so a glob prune is safe there.
    Remove-Item "$skillInstallDir/scripts/*.mjs" -Force -ErrorAction SilentlyContinue
    Remove-Item "$skillInstallDir/scripts/*.json" -Force -ErrorAction SilentlyContinue
    Remove-Item "$skillInstallDir/scripts/modules/*.md" -Force -ErrorAction SilentlyContinue
    Remove-Item "$skillInstallDir/references/*.md" -Force -ErrorAction SilentlyContinue
    Remove-Item "$skillInstallDir/agents/*.md" -Force -ErrorAction SilentlyContinue
    # Pre-restructure litter in the install ROOT (D-005): exactly these four named paths, never a
    # glob. The HOME guard at the top keeps an empty HOME from resolving the install dir to a root path.
    # If the install is a git checkout (<install>/.git exists, D-009) the prune AND the allowlist
    # check are skipped: those top-level files are the user's checked-out tree, not our litter.
    $isClone = Test-Path -LiteralPath (Join-Path $skillInstallDir ".git")
    if ($isClone) {
        Write-Host "WARNING: $skillInstallDir is a git checkout. sync-skill overwrites files there and leaves the rest alone; for a plain install, delete that folder and run sync-skill again." -ForegroundColor Yellow
    } else {
        foreach ($litter in @("src", "CLAUDE.md", "Makefile", "build.ps1")) {
            Remove-Item (Join-Path $skillInstallDir $litter) -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    # $agentsInstallDir is SHARED with every other installed skill. Prune ONLY our own ip-*.md
    # agents here — a glob prune would delete other skills' agent definitions.
    Remove-Item (Join-Path $agentsInstallDir "ip-*.md") -Force -ErrorAction SilentlyContinue
    # $commandsInstallDir is SHARED too (the user's own slash commands live there). Prune ONLY our
    # own ip-dashboard.md, by exact name — never a glob.
    Remove-Item (Join-Path $commandsInstallDir "ip-dashboard.md") -Force -ErrorAction SilentlyContinue

    Copy-Item "src/SKILL.md" "$skillInstallDir/SKILL.md"
    # Exclude *.test.mjs from the copy (mirrors Invoke-Build line ~60 and the Makefile
    # $(SCRIPT_FILES) var). The raw `Copy-Item src/scripts/*.mjs` shipped all *.test.mjs into
    # the live install (D-008 regression, re-fixed here); do NOT revert to it. See decisions.md D-002.
    Get-ChildItem "src/scripts/*.mjs" -Exclude "*.test.mjs" | Copy-Item -Destination "$skillInstallDir/scripts/"
    Copy-Item "src/scripts/*.json" "$skillInstallDir/scripts/"
    Copy-Item "src/scripts/modules/*.md" "$skillInstallDir/scripts/modules/"
    Copy-Item "src/references/*.md" "$skillInstallDir/references/"
    @("README.md", "LICENSE", "CHANGELOG.md", "VERSION") | ForEach-Object {
        Copy-Item $_ $skillInstallDir -ErrorAction Stop
    }
    Copy-Item "src/agents/*.md" "$skillInstallDir/agents/"
    Copy-Item "src/agents/*.md" $agentsInstallDir
    Copy-Item "src/commands/ip-dashboard.md" (Join-Path $commandsInstallDir "ip-dashboard.md")

    # Verify every synced tree. The Makefile checked only agents+modules and build.ps1 checked
    # nothing at all, so a stale script or reference could survive a clean-looking sync.
    # Channel divergence: this compares the names and the SHA256 contents of *.mjs, *.json and *.md files only, while
    # `make sync-skill` runs diff -rq over whole trees; a stray file of another extension or a
    # subdirectory in the install is not flagged here. Kept as is: no PowerShell is available to test a change.
    $pairs = @(
        @{ Src = "src/scripts";         Dst = "$skillInstallDir/scripts";         Filter = "*.mjs" },
        @{ Src = "src/scripts";         Dst = "$skillInstallDir/scripts";         Filter = "*.json" },
        @{ Src = "src/scripts/modules"; Dst = "$skillInstallDir/scripts/modules"; Filter = "*.md"  },
        @{ Src = "src/references";      Dst = "$skillInstallDir/references";       Filter = "*.md"  },
        @{ Src = "src/agents";          Dst = "$skillInstallDir/agents";           Filter = "*.md"  }
    )
    $mismatch = $false
    foreach ($p in $pairs) {
        # Exclude *.test.mjs from BOTH sides: the copy above deliberately ships no test files, so
        # without this filter Compare-Object would report every src-side test file as "missing from
        # install" (false-fail). The dedicated assertion below then checks, non-vacuously, that zero
        # test files leaked into the install (restoring D-008's verification shape). See decisions.md D-002.
        $srcNames = @(Get-ChildItem -Path $p.Src -Filter $p.Filter -File | Where-Object { $_.Name -notlike '*.test.mjs' } | Select-Object -ExpandProperty Name | Sort-Object)
        $dstNames = @(Get-ChildItem -Path $p.Dst -Filter $p.Filter -File | Where-Object { $_.Name -notlike '*.test.mjs' } | Select-Object -ExpandProperty Name | Sort-Object)
        $delta = Compare-Object -ReferenceObject $srcNames -DifferenceObject $dstNames
        if ($delta) {
            Write-Host "ERROR: sync mismatch in $($p.Dst)" -ForegroundColor Red
            $delta | ForEach-Object {
                $side = if ($_.SideIndicator -eq '<=') { "missing from install" } else { "orphan in install" }
                Write-Host "  $($_.InputObject) — $side" -ForegroundColor Red
            }
            $mismatch = $true
            continue
        }
        foreach ($n in $srcNames) {
            $a = (Get-FileHash (Join-Path $p.Src $n) -Algorithm SHA256).Hash
            $b = (Get-FileHash (Join-Path $p.Dst $n) -Algorithm SHA256).Hash
            if ($a -ne $b) {
                Write-Host "ERROR: content differs: $n in $($p.Dst)" -ForegroundColor Red
                $mismatch = $true
            }
        }
    }
    $skillSrcHash = (Get-FileHash "src/SKILL.md" -Algorithm SHA256).Hash
    $skillDstHash = (Get-FileHash "$skillInstallDir/SKILL.md" -Algorithm SHA256).Hash
    if ($skillSrcHash -ne $skillDstHash) {
        Write-Host "ERROR: content differs: SKILL.md" -ForegroundColor Red
        $mismatch = $true
    }
    # VERSION is copied, so VERSION is verified — an unverified copy is how the pre-v2.35.0
    # orphan bug survived. 1:1 with the Makefile's `diff -q VERSION` line.
    $versionDst = Join-Path $skillInstallDir "VERSION"
    if (-not (Test-Path $versionDst)) {
        Write-Host "ERROR: missing from install: VERSION" -ForegroundColor Red
        $mismatch = $true
    } elseif ((Get-FileHash "VERSION" -Algorithm SHA256).Hash -ne (Get-FileHash $versionDst -Algorithm SHA256).Hash) {
        Write-Host "ERROR: content differs: VERSION" -ForegroundColor Red
        $mismatch = $true
    }
    # README, LICENSE and CHANGELOG are copied too, so they are verified too (1:1 with the Makefile).
    foreach ($docName in @("README.md", "LICENSE", "CHANGELOG.md")) {
        $docDst = Join-Path $skillInstallDir $docName
        if (-not (Test-Path $docDst)) {
            Write-Host "ERROR: missing from install: $docName" -ForegroundColor Red
            $mismatch = $true
        } elseif ((Get-FileHash $docName -Algorithm SHA256).Hash -ne (Get-FileHash $docDst -Algorithm SHA256).Hash) {
            Write-Host "ERROR: content differs: $docName" -ForegroundColor Red
            $mismatch = $true
        }
    }
    # The slash command is installed outside the skill folder, so it is verified on its own.
    $cmdDst = Join-Path $commandsInstallDir "ip-dashboard.md"
    if (-not (Test-Path $cmdDst)) {
        Write-Host "ERROR: missing from install: commands/ip-dashboard.md" -ForegroundColor Red
        $mismatch = $true
    } elseif ((Get-FileHash "src/commands/ip-dashboard.md" -Algorithm SHA256).Hash -ne (Get-FileHash $cmdDst -Algorithm SHA256).Hash) {
        Write-Host "ERROR: content differs: commands/ip-dashboard.md" -ForegroundColor Red
        $mismatch = $true
    }
    # Non-vacuous assertion: zero *.test.mjs may leak into the install scripts dir (D-008). The
    # Compare-Object above excludes test files from both sides, so this is what actually guards
    # the invariant — mirrors the Makefile `test -z "$(ls .../scripts/*.test.mjs)"` guard.
    $leakedTests = @(Get-ChildItem "$skillInstallDir/scripts/*.test.mjs" -File -ErrorAction SilentlyContinue)
    if ($leakedTests.Count -gt 0) {
        Write-Host "ERROR: sync-skill shipped *.test.mjs into the install (D-008 regression)" -ForegroundColor Red
        $mismatch = $true
    }
    # Allowlist check (D-005): every top-level entry of a PLAIN install must be one sync-skill (or the
    # build package) writes, or .claude. Detect only, NEVER delete. Skipped for a git checkout (D-009).
    # Failures accumulate in $mismatch (no early exit).
    $allowed = @("SKILL.md", "README.md", "LICENSE", "CHANGELOG.md", "VERSION", "scripts", "references", "agents", "commands", ".claude")
    if (-not $isClone) {
        foreach ($entry in @(Get-ChildItem -LiteralPath $skillInstallDir -Force)) {
            if ($allowed -cnotcontains $entry.Name) {
                Write-Host "ERROR: unexpected entry in install: $($entry.Name) (not deleted)" -ForegroundColor Red
                $mismatch = $true
            }
        }
    }
    if ($mismatch) { exit 1 }

    Write-Host "Sync verified (scripts, references, agents, modules, SKILL.md, VERSION, README/LICENSE/CHANGELOG, commands)." -ForegroundColor Green
}

# Execute command
switch ($Command.ToLower()) {
    "build"            { Invoke-Build }
    "build-combined"   { Invoke-BuildCombined }
    "package"          { Invoke-Package }
    "package-combined" { Invoke-PackageCombined }
    "package-tar"      { Invoke-PackageTar }
    "validate"         { Invoke-Validate }
    "lint"             { Invoke-Lint }
    "test"             { Invoke-Test }
    "clean"            { Invoke-Clean }
    "list"             { Invoke-List }
    "sync-skill"       { Invoke-SyncSkill }
    "help"             { Show-Help }
    default            {
        Show-Help
        exit 1
    }
}
