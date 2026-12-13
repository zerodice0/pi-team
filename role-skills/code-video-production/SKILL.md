---
name: code-video-production
description: Use when a shot of a video is to be made by code (ffmpeg filters or frame-by-frame scripts) without a paid or generative video service, with frame-accurate checks against a VIDEO.md shot sheet or a written spec.
---

# Making shots by code

Work from a shot spec: a row in VIDEO.md (see `video-brief`) or the same fields written from the brief (frames, size, frame rate, content, motion ranges). Nothing here calls a paid or generative video or image service, and no tool is installed for it; if a shot cannot be made with code or the other roles' tools, mark it that way and tell the lead.

## Who makes what
- `video-editor`, by code: solid or gradient backgrounds, zoom, crops, transitions, overlays, text, and frames drawn by a script.
- 3D renders go to `modeler`, OpenToonz 2D to `animator`, UI motion to `motion-designer`. Name the shot ID and report to the lead; do not do their work in code.
- After the shots are made, assemble them with `video-edit-process` sections 4-10 (loudness, captions, delivery checks, rights, report). Remotion only through `shorts`, after its licence check.

## Procedure
1. For each shot write down frame count, frame rate as a fraction (`30000/1001`, not 29.97), size and the spec. Time is `t = n / fps` from the frame number `n`; never record the screen or depend on the wall clock.
2. Render deterministically: fixed random seeds, local font files, no network while rendering. Write each shot to its own new folder as numbered PNGs (`SH010/frame_000000.png`) and never write into a folder that holds earlier frames.
3. Encode with `-framerate <fraction>` and check the result: `ffprobe -count_frames -select_streams v:0 -show_entries stream=nb_read_frames` equals the spec.
4. Check the first, middle and last frame, and a strip of the frames where the spec says something moves, against the same frame positions of the reference (`video-brief` `strip`). Write differences in the Status column. For "done", prepare the strip of every frame and a clip at normal speed for the reviewer.
5. Heavy renders follow the global heavy-job rule.

## Example
`scripts/example_shot.py` is a verifiable shot: a square moves from x=20 to x=140 over 24 frames with an ease-out curve, drawn in pure Python, written as PNGs into a new folder and encoded at 30000/1001 fps. It decodes the result and checks the frame count and the square's position in chosen frames.
Run it from the project's working directory; `<skill dir>` is the folder of this SKILL.md.
```sh
python3 <skill dir>/scripts/example_shot.py artifacts/code-video/example-SH010
```
Read it for the shape of a deterministic renderer: position comes from the frame number only, and the check decodes the video instead of trusting the code.
