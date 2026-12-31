---
name: model-visual-review
description: Use while building or fixing a 3D model or scene to compare renders with a reference or the brief step by step (composition, base shape, detail, material, lighting) and to record each difference, its likely cause, the fix and a recheck of what already matched.
---

# Compare renders step by step

Compare in the order the picture is built, so a base-shape problem is fixed at the base and not
covered by detail. This complements the specialist procedures and does not replace them.

## When to use it
- Use it when a reference exists, or when the request states a look, proportions or a scene
  that you can compare against. With no reference, compare against the request and review only
  the steps that apply to the task.
- Do not use it for work unrelated to building or changing a model's look. For a small visual
  fix, briefly check only the view and the steps the change touches and note the result in one
  line; do not run every step.

## Use the specialist records first
- If `reference-to-3d`, `character-modeling-process`, `mech-modeling-process` or
  `environment-shot-stages` applies, use its views, landmarks, tolerances, stage renders and
  records. Add only the missing comparison or the missing field below to that record.
- Do not make the same render twice. The eight per-stage renders of
  `environment-shot-stages` are the comparison for the matching steps; the side-by-side renders and
  landmark tables of the character and mech procedures are the comparison for theirs.

## Steps to compare
Use the same camera, framing and scale for the model and the reference or earlier render.
1. **Composition and camera:** framing, focal length, viewing height, scale, position.
2. **Base shape:** silhouette, proportions, counts, placement of the main masses. Settle this
   before moving on; do not hand a base-shape difference to detail or materials.
3. **Detail:** edges, panels, separate parts, small features.
4. **Material and colour:** base colour, roughness, texture, wear.
5. **Lighting and atmosphere:** light direction, colour, shadows, reflections, fog, post-processing.
Skip steps the task does not have, and say so.

## Part detail with a drawing (characters and mascots)
Only when a coloured drawing exists and the character has a part plan or `detail_review` regions
(`model-delivery-checks` step 7 defines the field, `character-modeling-process` the part plan).
Without a drawing, do not make up detail to compare; use the other steps.
1. **Zoomed comparison.** For each part, crop the same region from three renders of the same view
   and put them side by side at the same scale: the coloured drawing, the exported GLB with its
   colours, and the same GLB as plain clay (one neutral material, the outline shells removed, no
   paint). Add the difference picture. Judge the clay picture first: a shape that only reads right
   with the outline or the colour on is not accepted. Use the pictures the delivery gate wrote
   under `attempt-NNN/detail/` when they exist; otherwise make them from the exported GLB, not from
   the working scene.
2. **Manual review of what numbers miss.** Look at ground contact, the outline (continuity,
   thickness, gaps), toes and similar counted parts (count, separation, how they join), the crest and
   the face. Record the verdict per part with the image file.
3. **Extra viewpoints.** Beyond the main eight directions, look at the eight midpoints between
   neighbouring directions, and at 45 degrees above and 45 degrees below. The gate's sheet and
   `inspection.detail.extra` cover part of this; render the directions it lacks from the same
   exported GLB with the same framing, and say which you did. Check that no part collapses, floats,
   crosses another or loses the form it had in the main views.
4. **Choose the winner and keep the veto.** When there are several candidates (your alternatives,
   or an automatic repair result), compare them part by part from the same views and keep the one
   that is better where the drawing says it matters. A candidate that makes any part worse is
   rejected even if the total or another part improves; ties and unclear cases stay with the
   earlier accepted one. The visual review overrides the numbers: a candidate whose numbers pass
   but whose picture shows a broken part is rejected. State which candidate won and why, per part.
5. **Rechecks never hide a regression.** A manual re-run keeps your files as they are; if a part
   got worse, say so, do not report it as passed, and restore the last good pair or fix the part
   (see `model-delivery-checks`).

## Fit the shape to orthographic drawings

Use `fit_views.py` when front/left/back/right drawings and a complete blockout exist. Solve for a smooth
deformation instead of moving vertices by eye. Do not fit perspective or three-quarter views, a rigged
mesh, or a blockout with missing parts. Block out every part, give it base colours close to the drawing,
fit, add detail, then fit once more if needed. Each fit counts as a correction round.

Export only the model in an uncompressed GLB, facing glTF +Z. Put the drawings in one folder as
`front.png`, `left.png`, `back.png`, `right.png`; `left` shows the character's left, nose pointing left.
Use the fitting command from “Host Python for image checks” in `baku-modeling`:
`… python <skill folder>/scripts/fit_views.py --model work.glb --ref drawings --out fit-01`
- `--group 'Hair*,Ahoge'`: fit matching objects together on a separate lattice; repeat for other groups.
- `--lock 'Eye*,Buckle*'`: keep matching objects fixed. `--ignore left:930,520,1130,720`: omit a rectangle (source pixels) from fitting, not from measurement.
- `--stiff`: raise bending resistance if faces flip. `--check`: write measurements and an overlay without moving vertices.

Open `overlay.png` and read `report.json` for overlap, colour areas and movement. Treat flipped faces,
a move over 5% of the model height, or a missing `fitted.glb` as a reason to inspect the fit before
using it. Recheck the blockout, grouping or stiffness before retrying. To apply an accepted field, use
the source Baku scene with the same object names: `ba --session NAME script /abs/fit-01/apply_field.js --root /abs/fit-01`.
Apply mirror modifiers before exporting the source GLB. Apply each field only once and re-export to check the result.

The fit cannot add missing parts, separate clumped hair, close a hole at the crown or fix texture
blotches. Higher overlap does not mean a better model: zoom in from a rear three-quarter view and
from above. This fit does not replace the `reference-to-3d` criteria or the delivery gate.

## Diagnostic sheet for each correction round
Let a script find where pixels moved, and look at one picture instead of every render.
1. Keep the renders from before the edit. Fix the front, 45-degree, side and back views, plus the view
   that governs the part, and render the same views after the edit (`baku-modeling` has the command).
   For a small fix, use only the views that show the part.
2. Build the sheet with the Python command from "Host Python for image checks" in `baku-modeling`:
   `… python <skill folder>/scripts/diagnostic_sheet.py --view front before/front.png after/front.png --view side before/side.png after/side.png --out round-03.png --report round-03.json`
   Run the script without reading its source; `--help` lists the options.
   Each row is one view: before, after, heat map, and the changed area enlarged from both.
3. Open the sheet. Check that the intended part changed as planned and that no other view changed
   where it should not have. A view can be damaged while the front stays identical.
4. Read the numbers as pointers, not pass marks. The silhouette misses anything that moves inside the
   outline, such as an eye; `changed_px` and the crops show those. A null `silhouette_iou` means it was
   not measured.
The sheet compares two renders of the model. Against a drawing, use silhouettes, landmarks, and the
zoomed comparison above instead of a shaded pixel diff. Use the fitter above for orthographic shape
corrections. Keep the registered camera, crop, light and thresholds fixed when judging the result.

## Check views and the round limit
- **Check views.** For a new or reshaped model, take the two or three check views the brief names. If it
  names none, choose directions between the work views, with one under a different light, and write
  them down before the first correction. Do not render or open them while correcting. Render them once
  when the work views are finished, before delivery; if a comparison helps, render the version from before
  the edit then too. They catch a model that only looks right from the views it was tuned on.
- If a check view shows a fault, record it and fix it. That view is then a work view: name a new
  one for the next final look. The report says which check views were used and what they showed.
- Check views never replace a view, landmark or gate that a specialist procedure requires, and those
  required views are not check views.
- **Round limit.** Use the number of correction rounds the brief sets. At the limit, stop and report the
  remaining differences with the last sheet; reaching it does not make the model accepted. If the brief
  sets none, say so in the report and stop when a round leaves the same difference as the one before:
  change the approach or ask the lead.

## Record each difference
For every difference you act on, add one row to the specialist record when there is one;
otherwise add it to your existing work notes or report. Keep:
view or step; what differs; the likely cause (measured or inferred, and say which); the change
you will make; the result after the change, from the same view.

If a later step reveals a base problem, return to the step that caused it and redo the steps after
it. Do not paint over it.

## Working in Baku
Follow `baku-modeling`. For a supplied image, use `render.frame` with `reference` and `attach` set
to `full` to see the render, the reference and their difference. Match the camera and framing
before judging the difference. If you need to render the delivered GLB, use `asset.import` in a
separate review session so the renders show the export, not the working scene.

For the same views and named parts, `camera.project` with `exact` and `occlusion` can report pixel
bounds and what hides each part. See “Projection and occlusion” in `baku-modeling` for what to do
when the session does not support these options. The numbers point to differences and regressions;
they do not replace the visual review or change any pass condition.

## Recheck after a fix
- Re-render the same view and compare again with the reference.
- Recheck what already matched: earlier landmarks, bounds, stage renders and the other views the
  part appears in. State whether anything that matched moved, and fix any regression.
- When a change could shift unrelated parts, use Baku's evaluated geometry or measurements
  as well as the render.

## Reporting
- Keep every pass condition and threshold that the brief or a specialist procedure states (for
  example the manifest thresholds of `reference-to-3d`); this skill never relaxes them. Only a
  measure that has no stated pass condition, such as silhouette overlap, is a diagnostic and not a
  pass mark. Do not invent a score or a retry count; state the criterion and its basis in words.
- If a difference stays, report what it is, the suspected cause and what you tried. Name the
  views, steps or checks you did not run.
- Delivery export checks still follow `model-delivery-checks`.
