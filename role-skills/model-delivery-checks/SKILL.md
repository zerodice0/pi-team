---
name: model-delivery-checks
description: "Delivery checks for game assets after geometry QA: triangle budget, missing image files, and GLB re-import, dimensions, triangle count and required extensions; plus the external delivery gate that every GLB delivery runs. Use before reporting a 3D export as done."
---

# Delivery checks for 3D game assets

A render that looks right is not a delivered asset: the file can still carry flipped faces, a wrong
size, a missing texture or a format the game cannot load. Run these checks before you report a
model, prop or scene export as done. Project rules and a repository's own 3D skills outrank the
numbers here.

1. **Know the target first.** Take the triangle budget, texture size, file format and the runtime
   that loads the file from the project rules or the brief. When the texture size, format or
   runtime is missing, ask the lead or state the value you assumed in your report. When no
   triangle budget is given, do not invent one and never borrow one from another project: build
   with as many triangles as the shape and its outline need to look clean, run the audit without
   `--budget`, and report the count.
2. **Run geometry QA first.** Use `ba`: run `scene.validate` and check the asset meshes with
   `scene.lint`, `mesh.inspect` and `scene.overlaps` (see `baku-modeling`, “Checks, save and export”).
   Check for coplanar faces, detached parts and problems with normals, topology, scale or UVs.
   Fix errors, re-run the checks until they pass, and do the visual check.
3. **Export and audit the delivery.** Put the exportable objects in one asset collection. Put render
   helpers (floor, cameras, lights) in a separate collection and keep them out of the GLB. In `ba`,
   save the `.blend` with `session.save` and pass only the asset collection's object names as
   `objects` to `asset.export`. Pass the collection name as `--collection` to the audit, so it
   compares with the export rather than the whole scene. A separate WARN lists meshes left outside it.
   `scripts/audit_asset.py` checks evaluated triangle count against the budget and looks for missing
   image files. It reads the GLB counts and extensions, re-imports the file and compares its dimensions
   (within 1 mm) and triangle count with the asset collection.
   The audit shell command and `scripts/delivery_gate.py` each start their own headless Blender to
   inspect the saved files. Run the inspections and read their reports; build and fix the asset only in `ba`.
   - Shell (headless inspection): `blender -b --disable-autoexec "<scene.blend>" --python "<skill folder>/scripts/audit_asset.py" -- --budget <n> --collection "<asset collection>" --glb "<file.glb>"`
   Fix every FAIL and run the audit again. Explain the remaining WARNs. Name `extensionsRequired`
   in your report; extensions such as Meshopt, Draco and KTX2 need a decoder in the target runtime.
   For a GLB that is the final delivery, step 7 runs this audit and `qa_check.py` again from outside; do not
   repeat the same GLB audit after it. Use this script while working, and as the final check for other formats.
4. **A generated mesh (image-to-3D) is raw material.** Record what arrived: triangles, holes,
   scale, orientation and where its pivot is. Give it its real size and a pivot on the floor,
   reduce it to the budget, split the parts that must move on their own, then compare its
   silhouette with the source picture from the game camera after the reduction, not before.
5. **UV and baked textures.** No overlapping UV islands unless mirrored on purpose. Padding between
   islands of at least the texture size divided by 128 (16 px at 2K). Colour maps in sRGB, data
   maps (normal, roughness, metallic) as non-colour. After a bake, render the low-poly model with
   its baked maps beside the source and compare them.
6. **PBR materials only.** Metallic is 0 or 1 except where two materials meet; base colour is
   neither pure black nor pure white. Skip this for hand-painted or unlit looks.
7. **Delivery gate: every GLB delivery.** Before you report a GLB as delivered, run
   `scripts/delivery_gate.py` on the saved BLEND and the exported GLB. It runs outside your Baku session,
   re-measures the real files in its own fresh headless Blender and trusts none of your renders or
   numbers. Its inspection already includes geometry QA and the GLB audit of step 3. Other formats (FBX,
   OBJ, USD and so on) are not covered; check them with steps 2 and 3. An ordinary GLB needs only
   `{"collection": "<asset collection>"}` in its spec (plus `budget` when the brief gives one): the gate
   never demands reference pictures, a rig, poses or a triangle limit the brief does not give.
   - **Spec** (JSON, written once from the brief): `collection` (required), and only what the brief
     asks for, with a reference picture to match, motion to check, or an independent check requested: `views` (`name`, `azimuth_deg`, `elevation_deg`, `center`, `ortho_scale`, `reference` = a
     white-silhouette-on-black PNG relative to the spec, `landmarks` [{`name`, `object`, `anchor`
     center|left|right, `xy`, `tolerance_px`}]; at least one landmark over all views, a view may
     list none; an optional `min_iou` floor only when the user asked for one), `poses` (see the docstring of
     `scripts/pose_checks.py`), `budget`, `open_parts`, `outline_parts` (closed outline shells whose inverted
     normals are intended), `required_objects`, `detail_review` (the part-by-part check below). Omit what
     does not apply; an explicit empty value is rejected.
   - **Visibility** is separate from placement. For a reference where visible size matters, add
     `visible_parts` to the relevant view, e.g. `[{"object":"FarEye","area_px":[120,360],"height_px":[16,32]}]`.
     Set the inclusive integer ranges for `area_px` (pixel count), `width_px` or `height_px` (visible
     bounding box) from the registered drawing before comparing. Give at least one range per object.
     A fully hidden mesh measures zero; an absent mesh is an error, even if zero was acceptable.
     Use one entry per mesh, not one for both eyes or both feet. The ID render uses depth and face
     culling, not the final shader. It cannot isolate a painted feature and refuses unsupported
     transparency in the visible surface. Check the shaded export in the target viewer as well.
   - **Detail review (`detail_review`).** A part-by-part check of the places a whole-view silhouette
     cannot judge: toes, crest, face, feet, outline. This is the one place that defines the field; the
     other modeler skills point here.
     - **When.** A new or changed character or mascot with a supplied coloured drawing needs it: write
       the regions before modeling, from the part plan (`model-production-planning`,
       `character-modeling-process` section 1) and lock them with the rest of the spec. Ordinary props
       and work with no drawing do not use it: omit it, and never invent a drawing, mask, crop or
       structure note to fill it.
     - **Spec**, one region per part (names and numbers are an example; take yours from the drawing):
       ```json
       {"detail_review": {"regions": [{
         "name": "toes", "view": "front",
         "structure": "three toes as lobes of one foot block, joined to the ankle; soles on one ground plane",
         "objects": ["FootMinus"],
         "image": "front-color.png", "mask": "left-foot.png", "crop": [120, 640, 180, 120],
         "lobes": {"edge": "bottom", "count": 3, "min_depth_px": 2}
       }]}}
       ```
       `name`: unique over all regions and a safe file name. `view`: a name from `views`; all
       coordinates are in that view's pixels. `structure`: the solid structure and connection plan
       you wrote before modeling; the manual review judges the model against it. `objects`: real mesh
       names in the exported GLB, unique within a region, never an outline shell. Reuse the same
       objects in other views with a distinct region name and a mask for that view. `image`: the
       registered coloured drawing (PNG). `mask`: a PNG of the same pixel size as `image`, white for
       exactly the silhouette of the listed `objects` and black elsewhere, prepared before modeling,
       one per region. The gate compares the mask with whole real meshes; it cannot compare a
       partial mask with part of a larger single mesh. When the part is not its own mesh, list the
       whole mesh and lock the mask of that whole mesh: its internal boundaries (where a toe meets
       the foot) are then a manual review, and only the outer-contour protrusion count can be
       measured, through `lobes`. `crop`:
       `[x, y, w, h]` integers from the top-left corner. Optional `lobes`: how many protrusions the
       outer contour has along one `edge` (`top`, `bottom`, `left`, `right`) and the least depth
       `min_depth_px`; use it only for a feature that is countable on the outer contour. Optional
       `min_iou` per region: add it only when the user gave a floor. Lock once; never edit the
       regions, masks or crops afterwards to make a run pass.
     - **What the gate measures.** From the exported GLB (not your Baku scene) it removes the
       outline shells and the colours, renders plain clay from each region's camera, and compares the
       clay region with its mask: boundary error, plus the lobe count and `min_iou` when you set them.
       It writes an enlarged comparison (reference, clay, difference) and a sheet of extra viewpoints.
       Read `report.reference.detail.regions[<name>].comparison` and `report.reference.detail.sheet`
       for them, and `inspection.detail.extra` for each extra view; the files are under
       `<gate dir>/attempt-NNN/detail/`. The gate's `errors` name what failed; the numbers and
       pictures show where to look and do not replace the manual review below.
       The extra sheet uses the first camera's framing, with eight horizontal views at 22.5° plus
       multiples of 45° relative to its azimuth, and two views from that azimuth at +45° and −45°.
       Put the front view first. These are inspection angles, not invented reference drawings.
     - **Manual final review is required** even when every number passes. Open the comparison images,
       the sheet and the extra views, and judge each region that applies: ground contact (nothing
       floats or sinks), the outline (continuous, one thickness, no gaps, not hiding wrong geometry),
       toes and similar parts (count, separation, how they join the body), crest, and the face.
       Judge the coloured GLB render and the clay render beside the drawing at the enlarged crop.
       Record one verdict per region with the file it comes from. A part that reads wrong in the
       images is a failure; fix it and measure again. A part you did not look at is reported as not
       reviewed, not as passed. If the sheet lacks a direction you need, render it from the exported
       GLB with the same camera set-up and keep it with the report (see `model-visual-review`).
   - **Lock** once: `python3 <skill folder>/scripts/delivery_gate.py lock --spec spec.json --lock gate.lock.json`.
     It checks every view and landmark field, records the spec, the references and their SHA-256, prints the
     lock's SHA-256 and never overwrites; a changed spec file or reference makes it and every later run
     fail. Give the printed hash to the lead or the user and pass it as `--lock-sha256` on every run. A
     `--out` directory belongs to one lock: attempts recorded under another lock stop the run. Never edit the spec, lock or references
     to make a run pass; ask the owner to re-lock.
   - **Run** with a Python that has `cv2`, `numpy` and `PIL` when views exist (the `uv run` command under
     "Host Python for image checks" in `baku-modeling` provides them):
     `python3 <skill folder>/scripts/delivery_gate.py run --lock gate.lock.json --lock-sha256 <hash> --blend <scene.blend> --glb <file.glb> --out <gate dir>`.
     Read `<gate dir>/report.json`: `status`, `reason`, `errors`, then `reference` (per-view silhouette and
     landmark deltas, `visible_parts`) and `inspection` for the selected files. `attempts` retains the
     measurements from both accepted and rejected corrections. Check the reason and per-part changes;
     fewer error messages alone do not establish improvement. Exit 0 = `passed`; 1 = measured, not passed;
     2 = not measured or not trusted (`tool_error`, `lock_error`, `repair_error`, bad input).
   - **Fix and measure again (no callback).** Save the BLEND and export again, then run the same command with the same `--out`.
     Attempts accumulate and the gate stops on unchanged files and on the same failures as an earlier attempt:
     then change the approach and do not re-run. Fix the cause the report names; never the measurement.
     This manual re-run never restores your files and never passes a regression: compare each
     `detail` region of the new attempt with the earlier one (its comparison images, not only the
     error count). When a region that was right got worse, do not report it as passed even if the
     total improved: restore your last good BLEND and GLB from your own copies, or fix the region, and
     run again. Only the automatic repair modes below restore files themselves.
   - **Automatic rework (only when the lead or the user chose it).** Work on copies and set
     `--max-repairs N` (1..10). Pick one repair method per run:
     - `--repair-mesh` unwraps missing UV maps and removes isolated vertices on static meshes.
       It leaves existing maps alone and refuses unsafe edits such as changes to skinned or shared
       meshes, shape keys or absent UVs needed by a texture. Inspect islands and padding before
       baking. Fix unsupported defects yourself; never drop checks or mark them exempt.
     - `--repair /absolute/path/exe` calls `exe failure.json <blend> <glb>` without a shell. The
       executable must update the named files, not the references, the lock or the measurements.
     The gate keeps the input and output under `attempt-NNN/candidate/` and `repaired/`.
     A newly failed check, worse mesh QA, a landmark error increase over one pixel or a
     worse `detail` region can reject the correction even if another view improves. Still look at
     the images of the kept candidate: a numeric win that breaks a part in the pictures is rejected
     by your visual veto (see `model-visual-review`). See `selection.policy` and
     `selection.rejected` for the comparison with the starting and last accepted files.
     `regressed` means the earlier pair was restored; `unrepairable` means failures remain
     outside the built-in repair's scope. Verify `selection.selected_attempt` and `selection.in_sync`
     before continuing. On a restore or sync error, recover from the preserved files and recheck.
     If a repair changed the saved `.blend`, reopen the selected `.blend` in `ba` with `session.open`
     before further editing.
   - The GLB is delivered only when `status` is `passed`. For any other status report the status, the
     reason and the failing errors; never call it done, and never delete a report to hide a failure.

In your report give, for a GLB, the gate's `status`, report path and lock SHA-256 (they replace the
separate AUDIT line); for other formats the AUDIT line. Then the budget against what you measured, the extensions the file
requires, the reason for each WARN, and the checks you did not run. With `detail_review`, add one line
per region: its verdict from your manual review, the attempt and `detail` file you judged, and any
region you did not review.
