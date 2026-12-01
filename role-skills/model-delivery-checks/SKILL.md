---
name: model-delivery-checks
description: "Delivery checks for game assets after Blender geometry QA: triangle budget, missing image files, and GLB re-import, dimensions, triangle count and required extensions. Use before reporting a 3D export as done."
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
2. **Run geometry QA first.** Follow `blender-asset-qa`: run `qa_check.py` on the asset meshes
   together, fix the errors, re-run until it passes, and do the visual check. Use that skill for
   mesh defects, including coplanar faces, detached parts, normals, topology, scale and UVs.
3. **Export and audit the delivery.** Put the exportable objects in one asset collection. Put render
   helpers (floor, cameras, lights) in a separate collection and keep them out of the GLB. Export
   only the asset collection and pass its name as `--collection`, so the audit compares with
   the export rather than the whole view layer. A separate WARN lists meshes left outside it.
   `scripts/audit_asset.py` checks evaluated triangle count against the budget and looks for missing
   image files. It reads the GLB counts and extensions, re-imports the file and compares its dimensions
   (within 1 mm) and triangle count with the asset collection.
   - Shell: `blender -b "<scene.blend>" --python "<skill folder>/scripts/audit_asset.py" -- --budget <n> --collection "<asset collection>" --glb "<file.glb>"`
   - Inside a running Blender: `import runpy; report = runpy.run_path("<skill folder>/scripts/audit_asset.py")["audit"](glb="<file.glb>", budget=<n>, collection="<asset collection>")`
   Fix every FAIL and run the audit again. Explain the remaining WARNs. Name `extensionsRequired`
   in your report; extensions such as Meshopt, Draco and KTX2 need a decoder in the target runtime.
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

In your report give the AUDIT line, the budget against what you measured, the extensions the file
requires, the reason for each WARN, and the checks you did not run.
