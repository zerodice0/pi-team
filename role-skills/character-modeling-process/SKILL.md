---
name: character-modeling-process
description: Use when modeling a 3D character or mascot from drawings or a written character sheet, including likeness checks, rigging, and loop animation.
---

# Character modeling process

Make the character recognizable from every direction before making it move. For a character-like
mecha, use this process for the silhouette, proportions, and identity; follow
`mech-modeling-process` (the sibling `../mech-modeling-process/SKILL.md`) for mechanical sub-parts
and their fit and motion.

## 1. Resolve the references before modeling
- List every drawing and its view direction. Estimate the camera elevation separately for each
  direction: a hand-drawn sprite may look down on the front but show the side nearly level.
  Record the projection, elevation, scale, and baseline used for each comparison. Keep a level
  camera set as well; do not reshape the character to correct a foreshortening effect.
- List all features that disagree between views. For each, write a table row with the feature,
  what each view shows, which view governs which dimension or shape, and why. For example, keep
  front width and side depth when a muzzle reads differently across those views. Use the brief's
  priority table if one exists; ask the lead how to resolve conflicts it does not cover.
- Write a checklist of identity features, including counts, profiles, and placement. For a written
  sheet without drawings, turn its requirements into a view-by-view checklist and ask the lead
  about unresolved identity decisions. Mark inferred or unseen details instead of claiming a match.
- **Plan each part's solid structure before modeling.** Required for a new or changed character
  whenever a drawing or coloured sheet of it exists. For every part whose reading depends on its form (toes, crest, face and
  eyes, feet and ground contact, outline), write a row: the part and the view that governs it; its
  solid structure and how it joins its neighbours (for example "three toes as lobes of one foot
  block, joined to the ankle, soles on one plane"); the object that will be measured; and how it
  will be verified (mask and crop, lobe count, `visible_parts`, a manual check). Choose the object
  so the check can measure it: give a part its own mesh when it must be measured alone (an eye's
  visible size); when splitting would break the form (toes that are part of one foot surface), name
  the whole mesh: its full-mesh mask is what gets locked, the protrusion count along the outer
  contour (`lobes`) is measured, and the internal boundary of the part is a manual review. Do not
  split a mesh only to have a name, and do not claim an object check isolates a part that is
  painted onto another mesh. Without a drawing, do not make up a part plan from imagined detail:
  work from the written sheet and mark what is inferred. A one-line change to an accepted character needs only the rows
  it touches.

## 2. Set up repeatable comparisons
- Segment each supplied drawing into part masks, including the face marks, appendages, and outline
  where applicable. Measure named landmarks on the drawing and registered render, such as eye
  centers, cheek bounds, muzzle root and tip, crest tips, appendage tips, and foot contacts.
- Record view, feature, source and render coordinates, their difference, and the tolerance in
  pixels at the comparison size (or as a fraction of character height). Use the brief's tolerance
  if given; otherwise state the tolerance and its basis before comparing. Flag occluded landmarks
  and use the agreed priority view for conflicts, without hiding the errors in other views.
- **Register one mask and crop per planned part.** Make a white-on-black mask of the same pixel size
  as the coloured drawing for each part in the plan, and choose the crop that frames it, before
  modeling. These become `detail_review` regions in the delivery spec and are locked with it; the
  field, its example and its outputs are described only in `model-delivery-checks` (step 7, "Detail
  review"). Do not change a locked mask or crop to fit the model.
- A projected center may be inside the head. For GLB reconstruction, use the registered part masks
  to set `visible_parts` in the delivery spec before modeling. Check each eye separately in oblique
  views, the beak or muzzle's vertical extent in front and horizontal extent in profile, and both
  feet wherever the drawing shows them. Measure only visible pixels of each named mesh. Do not
  count a separate outline as part of the fill. If a feature is painted onto another mesh, check
  the actual color render instead and state that the object check does not isolate that feature.

## 3. Build and correct the bare body first
- Block out the bare body and identity features. Keep separate parts editable. Follow
  `baku-modeling` → "Building" and "Comparing with a reference" to render alongside the reference
  at each estimated camera elevation, then inspect the level views. Check all identity features
  from every direction where they should be visible, including three-quarter views; record
  unexpected visibility or occlusion. Silhouette IoU is diagnostic, not a pass mark.
- After each correction round, compare each planned part at the enlarged crop in three renders: the
  coloured drawing, the exported GLB with its colours, and the same GLB as plain clay with the
  outline shells removed (the shape without outline or paint). Follow `model-visual-review` for the
  zoomed comparison, the extra viewpoints and the winner choice. A form that only looks right under
  the outline or colour is not accepted.
- Repair the measured landmarks to the stated tolerance in their governing views. Adjust one part
  per correction round. Save before/after renders and numbers; show unchanged parts did not move
  using equivalent landmarks, bounds or evaluated geometry and transforms.
- Do not impose a triangle budget unless the brief sets one. Use enough geometry for clean curves,
  silhouettes, and outlines, and report evaluated and exported triangle counts.

## 4. Add the look and costume to the accepted body
- Get the bare body accepted first. Add one costume piece or accessory per round, then verify the
  underlying body and identity measurements are unchanged. Keep a clean copy of each accepted stage.
- Make colors, eyes, cheek marks, drawn shadow shapes, and outlines real exportable asset data.
  Use mesh, vertex colors, baked textures, and glTF-supported materials as appropriate. Do not rely
  on renderer-only shader nodes, line effects or post-processing for any required look. Reopen the
  export and confirm the look in a plain web GLB viewer, not just in Baku.

## 5. Rig and animate after static acceptance
- Rig only after the lead accepts the static model or, when the brief covers both stages, after
  verifying that the model meets the brief's static acceptance criteria. Use `ba guide rig` for
  bones, skinning and poses, and `ba guide scene` for the timeline and keys. Lock rigid pieces to
  their controls, skin only the bending regions called for, and make outlines follow the same
  deformation as their surfaces. Check pose extremes for gaps, clipping, and broken outlines.
- Make the first and last evaluated frames of each loop match, including bone transforms and any
  shape keys. The native rigging guide does not document authoring arbitrary shape-key animation;
  report that to the lead if the brief requires it and the native workflow cannot supply it.
  Inspect the seam and neighboring frames at playback speed for pops or hitches. Check the motion
  and silhouette in several directions; do not let non-human appendages read as human arms when
  the design calls for fins, wings, or another distinct form.

## 6. Deliver evidence with the asset
- Follow `model-delivery-checks` for export and audit. Report the view-priority table, camera
  settings, landmark deltas, known differences, and export counts with the comparison renders. For
  a character with a drawing, add the part plan, the `detail` comparison and sheet files, and your
  manual verdict for each part (see `model-delivery-checks`). For
  loops, include pose and frame sheets, normal-speed clips, and seam measurements. Say which checks
  were not run, including any viewer or motion checks that could not be verified.
