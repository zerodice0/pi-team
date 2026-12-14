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

## Record each difference
For every difference you act on, add one row to the specialist record when there is one;
otherwise add it to your existing work notes or report. Keep:
view or step; what differs; the likely cause (measured or inferred, and say which); the change
you will make; the result after the change, from the same view.

If a later step reveals a base problem, return to the step that caused it and redo the steps after
it. Do not paint over it.

## When the brief chose Baku
Only when the brief or the user chose Baku (`baku-modeling`): make the same comparison with its
tools. `render.frame` with a `reference` shows the render, the reference and their difference, and
`camera.project` with `exact` and `occlusion` gives each named part's pixel bounds and what hides
it, for the same views. Their numbers are diagnostics: they say where to look and catch a
regression, and the pass conditions stay the ones above. Nothing else in this skill changes.

## Recheck after a fix
- Re-render the same view and compare again with the reference.
- Recheck what already matched: earlier landmarks, bounds, stage renders and the other views the
  part appears in. State whether anything that matched moved, and fix any regression.
- Use evaluated geometry and transforms, or measurements, as well as the image when a change
  could shift unrelated parts.

## Reporting
- Keep every pass condition and threshold that the brief or a specialist procedure states (for
  example the manifest thresholds of `reference-to-3d`); this skill never relaxes them. Only a
  measure that has no stated pass condition, such as silhouette overlap, is a diagnostic and not a
  pass mark. Do not invent a score or a retry count; state the criterion and its basis in words.
- If a difference stays, report what it is, the suspected cause and what you tried. Name the
  views, steps or checks you did not run.
- Delivery export checks still follow `model-delivery-checks`.
