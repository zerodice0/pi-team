---
name: quality-refinement-autoloop
description: Diagnose rejected or repeatedly failing Blender results before the next repair. Preserve the baseline, classify evidence, use existing reconstruction skills when they cover the failure, and report any gaps separately.
---


## MCP backend

Use when: Subpar output, user rejects quality, repeated Blender failure, or a gap in the reconstruction workflow needs diagnosis.

Before the first Blender call, read the [pi-team Blender backend guide](../../references/mcp-backends.md). Use your role’s private headless Blender and resolve script paths relative to this skill’s `SKILL.md`.

# Quality Refinement Autoloop

Use this when the user says the result is wrong, ugly, not aligned, not textured, not animated, not exportable, or otherwise below expectation. The goal is not to keep tweaking blindly. The goal is to identify a supported repair or report the missing technique before trying again.

## Autoloop phases

### 0. Freeze and preserve

- Stop making product changes immediately.
- Preserve the last accepted baseline and the failed artifact.
- Name the failed branch/version honestly; do not overwrite accepted outputs.

### 1. Evidence capture

Collect the smallest evidence set that proves the failure:

- user feedback quote or summary;
- source/reference files used;
- current output path/version;
- relevant render/contact sheet/overlay/audit report;
- scene/material/object inventory if the failure is inside Blender.

### 2. Diagnose failure dimension

Classify the primary gap:

- geometry / silhouette / landmarks;
- multiview/depth consistency;
- UV / atlas / texture fit;
- closed surface coverage (front/back/side);
- look/material/lighting calibration;
- animation/motion/export truth;
- orchestration/handoff between skills;
- missing validator or missing deterministic helper script.

### 3. Skill-gap decision

Ask: does the current skill stack already contain a generic method for this failure?

- If yes: run the existing skill and repair the artifact.
- If no: report the missing method, its evidence and the proposed check. Do not edit the installed skills, change versioning, or publish from an asset task.
- If repeated failures come from skill interplay, use `blender-skill-harmonizer` to review the handoff and identify the blocker.

### 4. Validate the repair

Repair from the accepted baseline within the brief and repeat the failing gate.
Record what changed and whether the gate passed. Do not reuse rejected outputs
unless explicitly marked as source evidence. If there is no supported repair,
stop and report the blocker.

## Hard rules

- Do not bake task-specific examples into public skills.
- Do not call overlay curves/planes “texture coverage” unless the real mesh surface also passes coverage gates.
- Do not tune lighting/materials to hide geometry or UV failures.
- Do not claim export support if the effect exists only in Blender Python or a render sequence.
- Keep any proposed reusable lesson separate from project/client data or copyrighted source assets.

## Recommended artifacts

Save these near the project output when running the loop:

- `RALPH_OR_QUALITY_LOOP_REPORT.md`
- `failure_evidence/` or references to existing renders/reports
- `skill_gap_decision.json`
- `validation_report.json`

## Scripts

- `scripts/ralph_autoloop_plan.py` creates a generic failure-classification and loop plan from feedback/artifact hints.
- `scripts/sanitize_skill_contributions.py` and `scripts/release_readiness_check.py` are preserved upstream maintenance helpers. The release checker requires a full upstream checkout; neither is needed for a pi-team asset job.
