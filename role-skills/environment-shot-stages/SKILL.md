---
name: environment-shot-stages
description: "Build order for a mood environment shot (alley, street, room, ruin; night, rain, fog) in eight stages: forms in clay, flat base colour, texture, shading, lighting, fog, weather, post-processing, with one locked-camera render kept per stage as a breakdown. Use when a brief asks for an environment scene or shot rather than a single prop or character."
---

# Environment shot in stages

An environment shot is judged as one picture, but it is built in layers. Each layer below changes one
thing, so you can see what each step adds and go back to the step that broke. Lock the camera first
and render the same frame after every stage.

## 0. Before geometry
- Fix the camera (focal length, height, framing) from the brief or reference. A low camera makes the
  ground and its reflections the subject; a high one shows layout. Do not move it after this point.
- List the set: shell (walls, ground, sky or ceiling), structure (windows, doors, pipes, cables,
  stairs, fire escapes), props (bins, bags, pallets, boxes, debris) and light sources that exist in
  the world (lamps, windows, signs). Every light in stage 5 should come from one of these.
- Choose real-world scale in metres and keep the floor at Z = 0.

## The eight stages
| # | Stage | What changes | Where it comes from |
|---|---|---|---|
| 1 | Forms | Real shapes in clay: brick courses or panel relief, trims, pipes, sagging cables, props and ground scatter. Vary repeated elements (spacing, sag, rotation, wear) so nothing reads as copied. | modeling, `blender-geometry-nodes`, `blender-environment-kits` (`scatter.py`, `kit_check.py` for modular pieces) |
| 2 | Base colour | One flat colour per material, no texture. Checks that values and hues read before detail hides them. | materials |
| 3 | Texture | Dirt, cracks, stains, edge wear, cavity grime, decals. | `blender-texturing` (`smart_material.py`, `decal.py`) |
| 4 | Shading | Wet, glossy or dull: roughness, coat, puddles. | `blender-pbr-materials`, `blender-weather-fx` (`surface_weather.py --wetness --puddles`) |
| 5 | Lighting | Time of day and practical lights: one warm and one cool source give depth. Lights sit where the set says they are. | `blender-time-of-day` (`scene_mood.py`), `blender-lighting-lookdev` |
| 6 | Atmosphere | Fog or haze so light becomes visible; check it does not flatten the far plane. | `blender-time-of-day` (`--fog-visibility`, `--fog-height`) |
| 7 | Weather | Rain, snow or dust with ground hits, splashes and ripples. | `blender-weather-fx` (`precipitation.py`, `surface_weather.py --ripples --streaks`) |
| 8 | Post-processing | Glare/bloom, contrast grade, film grain, in the compositor. | `blender-rendering` (compositor), `blender-time-of-day` (grade) |

Read the named skill before using its scripts. For a rainy night, `blender-weather-fx` gives the
order night mood, then rain, then wetness and puddles; wet surfaces only sell when practical lights
reflect in them, so check reflections after stage 5 and again after stage 7.

## Breakdown renders
- After each stage, render the locked camera to `stage-<n>-<name>.png` (Workbench or a fast preview
  for stages 1–2 is fine; from stage 4 use the final engine). Keep them; they are the evidence of what
  each stage did and make a review or a before/after comparison cheap.
- Put them side by side in one sheet with the stage names. If the brief asks for a breakdown video,
  wipe from one stage to the next on the same frame.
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
