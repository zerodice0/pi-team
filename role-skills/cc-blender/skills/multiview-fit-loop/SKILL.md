---
name: multiview-fit-loop
description: Closed-loop compare-adjust-repeat workflow for fitting Blender models to supplied front/side/back/top templates and originals. Use when the user asks to compare the product to templates/originals and adjust until it fits across all dimensions, or when all views must pass measurable bbox/centroid/silhouette/edge validation before export.
---


## MCP backend

Use when: Multi-view validation and iterative fitting against reference templates, all-dimension mascot/object reconstruction, front/side/back/top overlay reports, fit deltas, automated adjustment loops.

Before the first Blender call, read the [pi-team Blender backend guide](../../references/mcp-backends.md). Use your role’s private headless Blender and resolve script paths relative to this skill’s `SKILL.md`.

# Multiview Fit Loop

This skill closes the missing loop: **render → compare → adjust → render again**. It is mandatory when a user says the model still does not fit the templates/originals.

## Required loop

1. Render flat, material-independent silhouettes for every available template view: front, side, back, top.
2. Extract the template object mask, excluding labels, cyan guides, and background.
3. Compare template vs render per view:
   - bbox center and size
   - centroid drift
   - silhouette coverage/IoU where modality is valid
   - visual overlay
4. Convert measured deltas into model/camera/recipe adjustments.
5. Rebuild or transform the model.
6. Repeat until all hard gates pass or document the remaining conflict.

## Constraint inconsistency gate

Before forcing adjustments, check whether the supplied orthographic templates are mutually consistent. A single rigid 3D model cannot simultaneously satisfy contradictory physical ratios, for example if side view says total depth is 0.39 of height but top view says depth is 0.98 of width. When this occurs, stop claiming final fit, write a conflict report, and create separate variants or ask which view is canonical.

## Hard gates

- all required views have validation reports and overlays;
- bbox center drift <= 1.5% of the image width (x) and height (y);
- bbox size drift <= 3% for the `front` view, <= 5% for every other view;
- a view with an empty mask, a mask that covers the frame edge, a size mismatch or a missing template/render fails; the required view set passes only when every required view passes;
- structural part count exact;
- texture UV regions still valid after geometry changes.

## View mask rule

For annotated wireframes, choose a template mask mode that isolates the intended construction/object lines and excludes guide colors, labels, captions, and background annotations. For Blender validation renders, use a flat white silhouette on black, not beauty renders with glow/context elements.

## Scripts

- `scripts/multiview_fit_report.py` compares view pairs and writes JSON + overlays. Each view reports its own `pass` with signed (render minus reference) bbox edge deltas, IoU and pixel deltas as diagnostics; `summary` judges the required set. Required views default to every view given a template or render; use `--require-views front,side,back,top` to demand more. Report schema `v2` renames `pass_bbox_size_5pct` to `pass_bbox_size`, `pass_bbox_center_1p5pct` to `pass_bbox_center` and the summary flags likewise. The exit code stays 0 when a view fails, so read `summary`.
- `model-delivery-checks/scripts/reference_checks.py` runs the same comparison, plus landmarks, for every view of a source lock.

## Adjustment rule

Prefer changing recipe parameters or source geometry over camera scale tricks. Camera scale may be used only after model dimensions are correct.
