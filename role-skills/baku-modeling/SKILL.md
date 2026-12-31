---
name: baku-modeling
description: "Read first: how the modeler builds, renders, compares, checks and exports 3D work with the Baku CLI (`ba`)."
---

# Modeling through Baku (`ba`)

## Find ba and the official skill

- Executable: the path the brief gives (a wrapper is fine), else `ba` on `PATH` (`command -v ba`). Run `ba --version`.
- Read the official skill from the brief or the local install (`~/.agents/skills/baku/SKILL.md` or `<install>/skills/baku/SKILL.md`), else `ba guide`. Use `ba guide --list` to find topics and `ba describe <command> --full` for command options. For CLI entry points such as `ba run` that are not in `describe`, use their `--help`.
- Use Baku as an external GPLv3 tool; do not copy its source, official skill or references into the repository. Do not install or update Baku. If it cannot run or cannot meet the brief, stop and tell the lead what failed. Do not fall back to Blender; the only Blender runs are the two inspection programs in "Checks, save and export".

## Session and cleanup

- Keep a uniquely named build session and use another unique name for reviews of saved copies. Pass `--session NAME` on every persistent call. Check `ba daemon list` for collisions; record your session names and executable for cleanup. Give CLI calls absolute input and output paths. Keep script assets within `--root`.
- Save needed files and previews before shutdown. If a background job is active, request `job.cancel --job_id ID` before shutdown. Run `ba --session NAME session.shutdown` for each session you own, check `exited`, and confirm none remains in `ba daemon list`. Never run `daemon stop --all`, `daemon restart` or `session.shutdown` on any other name. If one remains, report its PID and log file. Remove only your own temporary files.

## Building

- Use JS with `ba.shape` (`ba guide shape`). Build named parts at the brief's scale. Use `ba run SCRIPT --root DIR` for a self-contained, stateless build; it can also render or save. For iterative edits use `ba --session NAME script FILE --root DIR`: keep the builder native and use `doc.update`, `doc.replace` or another targeted `doc.*` edit instead of rebuilding the scene.
- Check the exit code before the next call. The native success JSON is on stdout: `engine: "ba-core"`, `result` and automatic `qa`; `ba run` also reports `ok: true`. A script failure exits nonzero and writes error JSON to stderr (`ok: false`, `error.code`, `error.message`). Read `qa` even on exit zero. Don't pipe away the status or continue to render/export a failed edit.
- For native editing of an existing `.blend` or GLB, use `doc.import` in a fresh build session, or `ba run SCRIPT --in FILE`. A GLB can also enter a fresh native session with `asset.import --path FILE`. For inspection of the original `.blend`, use `session.open --path FILE` in a review session, with file scripts left off. Compare `scene.inspect` and `mesh.inspect --object NAME` before and after import and again on saved/exported copies: check names, bounds, triangle counts, materials and any required scene or rig data. Read any warnings and save to a new path. The tested native `.blend` import kept the prop meshes but lost their collection, studio helpers and brass material; don't treat import as a lossless open.
- See `ba guide materials` for surfaces, textures and decals, and `ba guide scene` and `ba guide rig` for animation and skinning. Procedural patterns such as the wood presets reach a GLB as one flat colour; for grain or print in the export, lay out non-overlapping UVs and use image textures. The prop primitive UVs drew overlap warnings in the delivery gate.
- `asset.export` writes a skin, bone motion and shape keys to GLB and FBX from 0.7.6-zd.3. **Motion is included only with `--export_animations true`** (or a frame range); without it the file holds the current pose. `export.glb` and `ba run --out` never write motion and do not warn about it.
- Older versions, and rigs the writer cannot represent, give a mesh in its current pose with a `warnings` entry. Bind each mesh with one Armature modifier and vertex groups; do not use bone envelopes, Preserve Volume or segmented bendy bones for a delivery. Put modifiers that change the mesh before the Armature. Only Subdivision Surface and Solidify may follow it, and then bent areas are approximate. Skinned files cannot use `gltf_compression`. Never deliver a static export in place of a rigged one.

## Comparing with a reference

- Follow `model-visual-review`: register the camera, framing and image size to the reference and use its view and landmark records. For shaded comparisons, use `session.save --path FILE --copy true` in the builder, then `session.open` that copy in the review session. `render.frame` can switch a live native session to the compatibility backend; keep it off the builder.
- For a complete unrigged blockout with orthographic drawings, use `fit_views.py` as described in `model-visual-review`.
- In the review session run `render.frame --path IMAGE --reference TARGET --attach full`. On a CPU-only host use the scene preset with `--engine CYCLES --device CPU`; the tested workbench preset failed without a GPU. Open `preview.path` for the render, reference and difference panels. Read `reference.guide` and `reference.regions` as cues, not pass marks. Check cropping and inspect the landmarks yourself; recheck what already matched after a fix.
- For clay, render a copy or snapshot the builder and apply a neutral material to the named meshes with `doc.update` and use the clay studio from `ba guide materials`; restore afterward. Use `ba run --session NAME SCRIPT --render IMAGE` to render without handing off the builder, or add `--views four_angles` for a contact sheet. For custom viewpoints on a saved copy use `render.contact_sheet --views JSON --path IMAGE`. Open the image, not just its stats.

- For fixed before/after views use the review session: `render.frame --path IMAGE --view '{"location":[0,-3.2,0.6],"target":[0,0,0.6],"lens":50}' --width 480 --height 480 --samples 16 --film_transparent true --attach none` (add `--engine CYCLES --device CPU` on a CPU-only host). The view needs no scene camera. Reuse the same view, size, samples and light every round, and give the pairs to `diagnostic_sheet.py` (see `model-visual-review`). `ba run --render` writes an opaque PNG with a grey background: its alpha channel is not a mask.

### Host Python for image checks

The host's `python3` often lacks OpenCV. Run every host-Python script that needs `cv2`, `numpy`, `PIL` or `skimage` (the diagnostic sheet, the reference validators, the delivery gate) through `uv`, which adds them for that run only:
`uv run --no-project --with opencv-python-headless --with numpy --with pillow --with scikit-image python SCRIPT ARGS`
For `fit_views.py`, use `uv run --no-project --with numpy --with scipy --with pillow --with numba python SCRIPT ARGS`.
Do not install them into the system Python. If `uv` is missing too, use a Python the brief names, else report it.

## Projection and occlusion

- In the native builder use `doc.bounds` for world-space placement and compare rendered landmarks and silhouettes for screen placement and visibility. On 0.7.6-zd.2 native `camera.project` asks for `point` when given objects, but the CLI schema rejects `--point`.
- On the review copy opened with `session.open`, run `camera.project --objects '["Base","Drum"]' --exact true --occlusion true` with your part names. Match the camera and use the returned `resolution` to read `pixels` against the reference at the same framing. Read `in_frame`, `cropped` and `occlusion` (unoccluded fraction and the occluding objects). Transparency is ignored in the occlusion measurement. Use `scene.overlaps --exact true` for intersecting or touching parts; `--gap true` also reports bounding-box gaps. Apply the brief's pass criteria, not these numbers alone.

## Recovering from a failed edit

- Take `snapshot.save --name GOOD` before a risky edit in a known-good state. A thrown native edit rolled back, but the error included no `details.rolled_back` flag. Use `snapshot.diff --name GOOD` after failure: empty `added`, `changed`, `removed` and `info_changed` mean no difference was reported. If it differs, or an edit regresses a previously correct part, use `snapshot.restore --name GOOD` and recheck the diff and the affected views. Fix the cause before retrying. A restore does not remove files already written; keep the last good saves separate.

## Checks, save and export

1. Read native `qa` and run `scene.validate`; address defects and do the visual review. Save a checkpoint copy to a new `.blend`. A native shape group is not an asset collection; the tested native save put meshes, lights, the camera and floor together.
2. After **all** shape edits, open that copy in the review/delivery session. For collection bookkeeping only, use `ba script` with Baku's compatibility API. Link only the deliverable objects into a named collection and unlink those objects from their old collections. Leave the studio helpers outside it. Do not run this in the builder: it switches the script backend and `ba.shape` stops working there. Example for two meshes:

   ```js
   const objects = ['Base', 'Drum'].map(name => D.objects.get(name));
   const asset = D.collections.new('Asset');
   C.scene.collection.children.link(asset);
   for (const object of objects) {
     const prior = Array.from(object.users_collection);
     asset.objects.link(object);
     for (const collection of prior) collection.objects.unlink(object);
   }
   ```

3. Verify membership with `scene.inspect` and check `scene.validate`. Save the delivery `.blend` with `session.save --path FILE --copy true`. Run `asset.export --path FILE.glb --objects JSON` with the same deliverable names; add `--export_animations true` when the asset has motion, and check `objects` and `warnings`. For a rig, name the meshes and the armature in `--objects`, put both in the asset collection, and check the exported file itself for the skin, joints, animation and shape-key targets the brief needs. Export can also switch the native session backend, so keep it in the delivery session. To look at the exported GLB, open a saved copy of the studio with `session.open`, remove the asset there and use `asset.import`: a native session drops the GLB's image textures and shows them white.
4. Run `model-delivery-checks` on the saved files. The GLB delivery gate locks the brief's spec with the actual collection name, then inspects the saved `.blend` and exported GLB. The gate and its audit run their own headless Blender to inspect files only; they do not build the asset. Read the gate report and do not call the GLB delivered unless it passed.

## When a procedure mentions Blender

Carry out the modeling, editing, rendering and export steps with `ba`, even when a procedure or a vendored reconstruction skill names Blender, bpy, Blender MCP or a Blender-specific skill. Keep its step order, criteria and records. Do not run its bpy scripts; use its host-Python image analysis as written. Use the independent file checks above, not Blender as a build fallback.

## Report

Give the executable path and version, official skill path or `ba guide`, session names and shutdown result. Record recovered edits and any unsupported or lost data. Report the reference and QA findings and the final checks required by `model-delivery-checks`, including the gate status, report path and lock hash for GLB.
