---
name: sculta-hard-surface
description: "Optional tool path for mechanical hard-surface parts (gears, keys, axles, bearings, brackets, guards, plates with holes): build them as watertight parts with the Sculta CLI (pinned sculta-3d 0.4.6), check fit with its clearance and contact lint, then finish in Baku. Not for characters, organic or sculpted shapes, rigging or animation."
---

# Hard-surface parts with Sculta, finished in Baku

Sculta is a headless modeling engine with a short pipe language (`box(...) | cut(...) | bevel(...)`).
For mechanical parts it gives exact dimensions, watertight solids and fit checks in a second or two.
Use Baku for assembly, shading, materials, renders, the editable scene and the final export.

Use Sculta when it suits the part and the brief permits outside tools. Keep characters, rounded
organic forms, sculpting, rigging and animation in Baku.

Sculta ([wrong-nebula/sculta](https://github.com/wrong-nebula/sculta), npm `sculta-3d`) is licensed
GPL-3.0-or-later. Our policy is to call it only as an outside command: do not copy its source,
`SKILL.md` or other files into any repository or deliverable. If `sculta` is not installed, `npx`
downloads the pinned package from npm on first use, so that run needs network access once.

## 1. Run the pinned CLI

```sh
# Use the installed command only when it is exactly 0.4.6; otherwise run the pinned package.
if [ "$(sculta --version 2>/dev/null)" = "sculta 0.4.6" ]; then F=sculta; else F="npx -y sculta-3d@0.4.6"; fi
$F spec                          # language reference; read it before the first script
$F spec --topic curves           # or deform | uv | remesh | scene, when needed
$F eval --strict --critique --scene --out parts.glb --render preview.png parts.sculta
$F lint --json parts.sculta       # contact graph between named parts
```

- Keep the version at 0.4.6 so reruns give the same geometry. Use another version only when the
  brief asks, and report it.
- Always pass `--scene`. Without it only the last-modified part is exported.
- Units: start the script with `units("mm")` when you think in millimetres; the `.glb` is written
  in metres. The Sculta and Baku scenes are Z-up.
- Name every final part (`key = ...`). Prefix helpers and cutters with `_` so they stay out of the
  export.

## 2. Write the parts

- Generate the `.sculta` script from a small Python or shell script when outlines or profiles come
  from measurements. The language has no list concatenation, so build point lists outside it.
- Keep each moving part and the part it turns in separate (key and boss, gear and axle/bearing),
  with the turning axis known.
- `loft()` resamples every section to 24 points unless you pass `segs=` (8..128; larger values are
  clamped to 128 with a warning). Pass `segs=` explicitly for round outlines, or curved parts come out
  faceted. The short `spec` reference does not show this option; the package docs do.
- `bevel(outer_rim, w, segs=4)` rounds the rim of a straight-extruded plate or disc, including one
  with a hole made by `cut` first (checked on 0.4.6). Read the `WARN:` line of `eval`: where `segs`
  is not supported (for example a further `bevel` on an already cut and beveled solid) it falls back
  to a one-segment chamfer and clamps the width. Then build the rolled edge as a `loft` over offset
  outlines.
- `revolve()` closes the profile to the axis, so make bores with a separate `cut`. Check that every
  cutter sits where the hole should be: a cutter left at the origin leaves no hole and no error.
- Add `| unwrap()` to parts that need UVs.

## 3. Check the fit in Sculta

- Read the `eval` output: every part `WT=ok NM=0`, sizes as planned.
- Run `lint --json`. Moving pairs must not be `Intersecting`; fixed pairs may be `FlushContact`.
- Use `clearance(a, b)` for each moving pair. It prints the distance in the script's units (metres
  unless you set `units("mm")`); convert it to mm for the report.
- `lint` and `clearance` check the parts in one pose only. For parts that are not round (teeth, a key
  bow), sweep the rotation in Baku with `spatial.clearance` and record the minimum over the sweep.
- Look at the `preview.png` quad render after each larger change; it takes about a second.

## 4. Finish in Baku

1. Import the Sculta GLB with `asset.import` (GLB or glTF), or the `doc.import` API in `ba guide scene`
   (GLB, Blend, OBJ or STL). Verify part names, materials and dimensions after import.
2. GLB can split vertices at UV seams and hard edges. Weld each part before QA: use the
   `merge_vertices` import option for coincident positions or `merge_by_distance` in `mesh.bmesh_ops`
   with a small tolerance for residual seams. Verify closed shells, preserved UVs and no accidental
   joins.
3. Remove boolean sliver faces that QA flags (well under a millimetre). Correct the Sculta source
   when possible so they do not return on rebuild.
4. Use angle-based smoothing from `ba guide shape` (about 30–40°). If imported custom normals
   override the sharp edges, regenerate normals from the welded geometry while preserving UVs and
   material assignments. Inspect broad faces around holes for fan-shaped shading streaks.
5. Set each moving part's pivot on its turning axis and parent the assembly as the brief needs;
   see `ba guide scene`.
6. Finish materials, lighting and renders, then use `baku-modeling` → "Checks, save and export"
   and `model-delivery-checks`.
7. Change shapes in Baku only where Sculta cannot express them, and say which parts and why.

## 5. Keep it rebuildable and report it

- Keep the generator, the `.sculta` script and the Baku scripts in `build_scripts/` with one command
  that rebuilds the module from scratch.
- In the report, list which parts came from Sculta, the version used, the clearances and lint
  result, and anything you refined in Baku.
