---
name: environment-shot-stages
description: "Build order for a mood environment shot (alley, street, room, ruin; night, rain, fog) in eight stages: forms in clay, flat base colour, texture, shading, lighting, fog, weather, post-processing, with one locked-camera render kept per stage as a breakdown. Use when a brief asks for an environment scene or shot rather than a single prop or character."
---

# Environment shot in stages

An environment shot is judged as one picture, but it is built in layers. Each layer below changes one
thing, so you can see what each step adds and go back to the step that broke. Lock the camera first
and render the same frame after every stage.

## 0. Before geometry
- Fix the camera (focal length, height, framing) from the brief or reference. See `ba guide materials`
  and `baku-modeling` → "Comparing with a reference". A low camera makes the ground and its
  reflections the subject; a high one shows layout. Do not move it after this point.
- List the set: shell (walls, ground, sky or ceiling), structure (windows, doors, pipes, cables,
  stairs, fire escapes), props (bins, bags, pallets, boxes, debris) and light sources that exist in
  the world (lamps, windows, signs). Every light in stage 5 should come from one of these.
- Choose real-world scale in metres and keep the floor at Z = 0.

## The eight stages
| # | Stage | What changes | Where it comes from |
|---|---|---|---|
| 1 | Forms | Real shapes in clay: brick courses or panel relief, trims, pipes, sagging cables, props and ground scatter. Vary repeated elements (spacing, sag, rotation, wear) so nothing reads as copied. | `ba guide shape` for the ground mesh and set pieces; `ba guide scene` for scripted instancing in place of a node-based scatter graph. Check modular joins and unintended gaps with `ba guide qa`. |
| 2 | Base colour | One flat colour per material, no texture. Checks that values and hues read before detail hides them. | `ba guide materials` for plain base colours. |
| 3 | Texture | Dirt, cracks, stains, edge wear, cavity grime, decals. | `ba guide materials` for image maps, decals and dirt/wear; `ba guide shaders` for procedural texture and bump. |
| 4 | Shading | Wet, glossy or dull: roughness, coat, puddles. | `ba guide materials` for roughness, coat and water; model static puddles as separate surfaces that follow the ground. |
| 5 | Lighting | Time of day and practical lights: one warm and one cool source give depth. Lights sit where the set says they are. | `ba guide materials` for sky, world and practical lights. |
| 6 | Atmosphere | Fog or haze so light becomes visible; check it does not flatten the far plane. | `ba guide shaders` for a volume material on bounded geometry. Adjust the volume's height and density rather than assuming a visibility-distance preset. |
| 7 | Weather | Rain, snow or dust with ground hits, splashes and ripples. | `ba describe fluid.solve --full` for rain streaks, impacts and puddle waves. For snow and dust, instance simple meshes and key their motion and contacts with `ba guide scene`; report any behaviour the manually animated pass cannot reproduce. |
| 8 | Post-processing | Glare/bloom, contrast grade, film grain; keep a separate post-processed version. | `ba describe render.frame --full` for bloom and glare. `ba guide edit` covers grading a video; the native still-render controls do not document a contrast grade or film grain. Report those effects as unavailable if required in the still. |

Follow `baku-modeling` → "Building" for the stage edits. Set the night mood before tuning the rain;
recheck wetness and puddles under practical lights after stage 5 and again after stage 7.
If a required effect is unavailable, record the missing effect in its stage and report it to the lead.

## Breakdown renders
- After each stage, use `render.frame` to render the locked camera to `stage-<n>-<name>.png`
  (a fast preview for stages 1–2 is fine; from stage 4 use the final engine). Keep them as evidence
  of what each stage did and for before/after comparison.
- Use `render.contact_sheet` to put the saved frames side by side with the stage names. If the
  brief asks for a breakdown video, hand the locked frames to `video-editor` for stage-to-stage
  wipes on the same frame.
- If a later stage hides earlier work (bloom swallowing props, fog flattening the back wall, rain
  streaks too uniform), fix it in the stage that causes it, not by repainting in post.

## Common flaws to look for
- Brick courses, windows or props spaced too regularly; break them with small offsets and missing or
  damaged pieces.
- Ripples or splashes that are too large or too perfectly circular near the camera; scale them to the
  camera distance and randomise.
- Rain all at one angle and speed; add slight variation and wind.
- Strong glare hiding the details you built; lower the threshold or strength.

## Delivery
Follow `model-delivery-checks`. Report the stage renders and sheet, what each stage changed, the
light sources used, render engine and samples, and what still looks procedural.
