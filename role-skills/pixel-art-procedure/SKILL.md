---
name: pixel-art-procedure
description: Use only when the user explicitly requests pixel art. Specify the pixel grid and playback before drawing, then verify the assets at their actual display size in the existing pipeline.
---

# Pixel art procedure

## Fill in a one-page spec before drawing

Base the spec on the brief and the project as it runs today. Mark fields that do not apply (such as timing for a still image).

| Field | Record |
|---|---|
| Cell | Width and height in source pixels. |
| Placement | Pivot coordinates within the cell and the foot baseline for grounded sprites, using the project's coordinate convention. |
| Alpha | Which areas are transparent and whether the existing pipeline expects any partial alpha. |
| Playback | Frame order, each frame's hold time with units, and whether playback loops. |
| Display | Actual on-screen dimensions and scale; use integer upscaling where the pixel art is enlarged. |
| Palette | Record a palette constraint only if the user set one. |
| Engine and handoff | The project's engine and version, plus its existing import format, atlas and metadata conventions (for example, Phaser atlas frame names and pivot metadata). |

## Keep the pipeline and make comparisons reproducible

Use the project's current engine, atlas, and metadata pipeline. Do not switch engines for this work. For before-and-after evidence, capture the same scene with the same camera position, zoom, and viewport at fixed playback times or frame indices. Record those settings with the captures so the reviewer can repeat them.

## Check the delivery

- Show the asset at its real display size on the intended background and at a nearest-neighbour enlargement. Check for mixed grids, unintended smoothing, and irregular alpha edges, including halos or holes.
- For directional sprites, compare the foot baseline across directions using aligned cells. For loops, watch at the intended speed and check the last-to-first transition as well as the holds in the spec.
- Keep the original PNGs. If delivering a 4:2:0 video, compare its decoded frames with the PNGs to check whether colour bleeds around single-pixel details. Report checks that could not be made as not checked.

## Keep the rules local to pixel art

Do not set `image-rendering: pixelated` globally or impose pixel-art sampling or grid rules on illustrated sprites. Check the existing renderer settings first (for example, a Phaser project may use `pixelArt: false` for illustrated assets). Do not add arbitrary time budgets or pixel-count pass marks. Do not use paid generation or upload assets without the user's approval.

For impact and input feedback, see `game-feel`; for HUD value changes, see [`game-hud-feedback`](../game-hud-feedback/SKILL.md); for naming and designing motion, see [`motion-vocabulary`](../motion-vocabulary/SKILL.md). For OpenToonz scene work and delivery, follow [`opentoonz-native-animation`](../opentoonz-native-animation/SKILL.md).
