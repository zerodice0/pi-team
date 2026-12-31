# CC Blender reconstruction skills provenance

Source: [RobLe3/cc-blender-skill](https://github.com/RobLe3/cc-blender-skill.git),
commit [`a2634b588e80265e796aa53f8ab178d75105c2af`](https://github.com/RobLe3/cc-blender-skill/commit/a2634b588e80265e796aa53f8ab178d75105c2af)
(2026-10-12). The upstream [MIT License](LICENSE), © 2026 RobLe3, permits
redistribution and modification with the copyright and permission notices intact.

## Included skills

Each directory in `skills/` comes from the upstream `plugin/skills/` tree,
including its scripts, references, and eval data. The first group was used in
recorded pi-team modeler runs; the second closes routes used by those skills.

| Skill | Reason |
|---|---|
| `reference-to-3d` | Entry point for reconstruction locked to source images. |
| `reference-analysis-validator` | Source manifest, part counts, masks and overlay checks. |
| `landmark-fit-repair` | Named landmark comparisons and targeted repairs. |
| `orthographic-registration` | Shared view coordinates and scale. |
| `contour-to-mesh` | Geometry recipes derived from source contours. |
| `source-part-segmentation` | Separate structural and decorative masks. |
| `multiview-constraint-solver` | Determine whether one model can satisfy the source views. |
| `multiview-fit-loop` | Render, compare, and repair the fit across views. |
| `atlas-uv-fitting` | Detect and map per-part regions of a source atlas. |
| `blender-uv-texturing` | Reference-locked projection and atlas/alpha fitting, distinct from generic unwrap and texture creation. |
| `closed-surface-uv-coverage` | Verify texture coverage on front, back, and side faces. |
| `wireframe-to-3d` | Wireframe trace and analysis routed by `reference-to-3d`. |
| `mascot-logo-reconstruction` | Full brand/mascot rebuild routed by `reference-to-3d` and `reference-analysis-validator`. |
| `fit-repair-optimizer` | Schedule repairs after `multiview-constraint-solver` and failed fit checks. |
| `blender-skill-harmonizer` | Set pipeline order and handoff policy for `mascot-logo-reconstruction`. |
| `quality-refinement-autoloop` | Diagnose repeated failures in the repair and harmonizer workflows. |
| `texture-driven-mesh-fitting` | Harmonizer route for fitting mesh boundaries to source texture. |
| `reference-look-calibration` | Harmonizer route for measuring look after geometry and UVs match. |
| `texture-state-animation` | Harmonizer route for reference-derived texture transitions. |
| `orbital-hud-motion` | Harmonizer route for source-aligned HUD and aura motion. |
| `animation-quality-gate` | Harmonizer route for preview and motion checks after static acceptance. |

## Local changes

General-purpose skills already covered by `../blender-skills/skills/` were not
copied. The copied guidance uses these routes instead:

| Upstream route | pi-team route |
|---|---|
| `text-to-blender`, `blender-pro-workflow` | `blender-workflow-recipes` for generic production; reconstruction keeps its own validation order. |
| `blender-modeling` | `blender-hardsurface-modeling` for the generic geometry steps. |
| `blender-materials` | `blender-pbr-materials`. |
| `blender-lighting`, `blender-cameras` | `blender-lighting-lookdev`; reference comparison adds `reference-look-calibration`. |
| `blender-export` | `blender-export-pipelines`; reconstruction gates must pass before export. |
| `blender-animation`, `blender-rendering` | Same names, using the existing pi-team copies. |

`blender-geometry-nodes` also remains listed once from the existing bundle. The
original Claude-specific `allowed-tools` lists were removed. All skill backend
links point to the shared [backend guide](references/mcp-backends.md), adapted
for pi-team's private Blender. The upstream guide, its agent-host and version
references, and the two wireframe example images were copied from the otherwise
excluded `text-to-blender` directory. The wireframe examples now point to the
local images; the shell examples use the actual skill directory instead of a
Claude-specific variable. The wireframe guide uses the actual analyzer CLI and
assumes no triangle or file-size cap unless the brief sets one.

The harmonizer's graph audit can read the bundled directories without the
upstream plugin manifest. The quality and repair guidance diagnoses and reports
skill gaps rather than patching or publishing the installed bundle during model
work. The autoloop planner emits the mapped pi-team skill names and uses the
same report-and-validate workflow. The release checker and sanitizer are
retained as upstream maintenance helpers, not part of a pi-team model run.

The compatibility notes distinguish upstream validation from pi-team support and
no longer cite recipe numbers from excluded skills. The standalone installation
notes are labelled as not applicable to pi-team. `blender-uv-texturing` now
advertises source-locked texture fitting, not general unwrap, baking or setup.

`multiview_fit_report.py` and `landmark_fit_report.py` were tightened so a model cannot pass by omission.
The fit report applies the 3% front and 5% other size limits and the 1.5% centre limit with integer arithmetic,
fails empty masks and size mismatches (upstream resized the render), treats a missing template or render as a
missing view, adds `--require-views`, and moves its comparison into `measure()`; its schema is `v2` with
`pass_bbox_center` and `pass_bbox_size`, and `fit-repair-optimizer`'s queue reads the new `pass`. The landmark
report rejects an empty source, duplicates and non-finite values, and its comparison is a reusable `compare()`.
`model-delivery-checks/scripts/reference_checks.py` calls both.

`render_overlay_validator.py`, `silhouette_validator.py`, `reference_manifest_compiler.py` and
`atlas_region_detector.py` used any alpha channel as the mask, so two opaque RGBA renders always scored IoU 1.0.
They now use alpha only when part of the image is transparent. The two validators exit 2 when a mask is empty or
covers the frame edge, and `multiview_fit_report.py` fails such a view.
`tests/test_diagnostic_images.py` covers this.

To update, compare the new upstream revision to these paths before replacing
files. Keep the MIT notice, reapply the local routing changes, and update the
`modeler` skill list and its tests if the dependency set changes.
