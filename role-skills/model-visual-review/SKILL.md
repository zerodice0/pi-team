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
