---
name: sculta-hard-surface
description: "Optional tool path for mechanical hard-surface parts (gears, keys, axles, bearings, brackets, guards, plates with holes): build them as watertight parts with the Sculta CLI (pinned sculta-3d 0.4.6), check fit with its clearance and contact lint, then import into Blender for welding, shading, materials, renders and export. Not for characters, organic or sculpted shapes, rigging or animation."
---

# Hard-surface parts with Sculta, finished in Blender

Sculta is a headless modeling engine with a short pipe language (`box(...) | cut(...) | bevel(...)`).
For mechanical parts it gives exact dimensions, watertight solids and fit checks in a second or two.
Blender stays the place for assembly, shading, materials, renders, the `.blend` and the final export.

Use this path for mechanical parts unless the brief rules out outside tools. Keep characters,
rounded organic forms, sculpting, rigging and animation in Blender.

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
  in metres. Sculta is Z-up, like Blender.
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
  bow), sweep the rotation in Blender as well and record the minimum over the sweep.
- Look at the `preview.png` quad render after each larger change; it takes about a second.

## 4. Finish in Blender

1. Import with `bpy.ops.import_scene.gltf`. Part names and materials come through.
2. The GLB splits vertices at UV seams and hard edges. Weld every part (merge by distance at a
   small threshold; 20 µm worked) before QA, or `blender-asset-qa` reports open shells and
   z-fighting.
3. Remove boolean sliver faces that QA flags (well under a millimetre).
4. Set shading: clear the imported custom split normals first (they override sharp edges), then use
   smooth shading with sharp edges by angle (about 30–40°). Without this, broad faces around holes
   can show fan-shaped shading streaks; a blind review flagged them on the key and gear faces.
5. Set each moving part's origin on its turning axis and parent the assembly as the brief needs.
6. Materials, lights, renders, `blender-asset-qa`, then export and `model-delivery-checks`, as for
   any other model.
7. Change shapes in Blender only where Sculta cannot express them, and say which parts and why.

## 5. Keep it rebuildable and report it

- Keep the generator, the `.sculta` script and the Blender scripts in `build_scripts/` with one
  command that rebuilds the module from scratch.
- In the report, list which parts came from Sculta, the version used, the clearances and lint
  result, and anything you refined in Blender.
