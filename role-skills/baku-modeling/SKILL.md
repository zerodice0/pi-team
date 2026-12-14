---
name: baku-modeling
description: "Optional build path for the modeler: build, preview, compare with a reference, measure part projection and occlusion, recover from failed edits and export through the official Baku CLI (`ba`, a warm Blender 5.3 per named session), then run the usual QA and GLB re-import checks on the saved files. Use it only when the brief or the user explicitly chooses Baku; otherwise stay on the Blender MCP path."
---

# Modeling through Baku (`ba`)

Baku keeps one warm Blender 5.3 per named session and is scripted with bpy-style JavaScript.
It is an extra way to build and look at a model, not a new role and not a replacement.
Blender MCP, `blender-core`, `blender-asset-qa`, `model-delivery-checks`, the specialist
procedures (`reference-to-3d`, `character-modeling-process`, `mech-modeling-process`,
`environment-shot-stages`) and `model-visual-review` keep their order, criteria, records and pass
conditions. This skill only says how to carry them out with `ba`.

Baku is GNU GPL v3 software. Call it only as an outside command: do not copy its source, its
`SKILL.md` or its references into a repository or a deliverable.

## 1. When to use it

- Use it only when the brief or the user names Baku or `ba`. Never pick it on your own, and never
  switch to it in the middle of a job that started on Blender MCP.
- If it is chosen and cannot run (no executable, wrong Ally mode, session will not start), stop
  and report what failed. Do not install or update Baku, and do not quietly fall back to Blender
  MCP; the lead decides.

## 2. Find the executable and the official skill

1. Executable: the path the brief gives (a wrapper is fine), else `ba` on `PATH`
   (`command -v ba`). Run `<ba> --version` and report the version and the path you used.
2. Official skill, which holds the command grammar and traps: the path the brief gives, else the
   standard install layout `<install>/skills/baku/SKILL.md` beside the real `bin/ba`
   (`realpath "$(command -v ba)"`, then `../skills/baku/SKILL.md`), else `ba guide`. A wrapper script
   has no such neighbour, so use the brief's path or `ba guide`.
3. Read that whole `SKILL.md` before the first script, and the references it names for the work
   (`references/js.md` for bpy differences, `references/scene.md` to match a target camera,
   `references/animation.md` for keys). It is not in the skill list, so after a context compaction
   read it again; nothing reminds you.
4. Before using a command from this skill, check it with `<ba> describe <command> --full`. If the
   installed version disagrees with this text, follow `describe` and say so in the report.

## 3. Session isolation and cleanup

- Use one session name for the whole task: the one in the brief, else `pt-<task>-<random hex>` that
  does not appear in `<ba> daemon list`. Pass `--session NAME` on every call; never use the default
  session. The runtime root can be shared, and names are not credentials: touch only your own
  session. Never run `daemon stop --all`, `daemon restart` or `session.shutdown` on any other name.
- Write the session name, the runtime root and the executable path into your notes right after the
  first call, so the lead can clean up if you are cancelled.
- A wrapper may change the working directory, so give scripts and every output as absolute
  paths (a script file must also lie under `--root`).
- One command runs at a time per session; use a second uniquely named session for parallel work.
- After `session.open`, `session.reset` or `snapshot.restore`, fetch `C.scene` and `D.*` again.
- End of the task, whether it succeeded, failed or was stopped:
  1. `session.save` (a new `.blend`) and any export you still need; shutdown deletes unsaved edits
     and the session's snapshots.
  2. `<ba> --session NAME session.shutdown`; read `exited`. For a running background job, call
     `job.cancel --job_id ID` first and never kill the client process.
  3. `<ba> daemon list` must no longer show NAME. If it does, report the `pid` and `log_file` from
     that row; end a process yourself only when it is your own session's pid from that row.
  4. Remove only temporary files you created. Delete no other session's files.

## 4. Division of work

- Baku builds, previews, measures and exports from the live scene. Keep the Baku session as the
  only editor of that scene while it is open; do not run a scene-changing bpy script in Blender MCP
  or `blender -b` on a file the session has open.
- QA stays in Blender on the saved file: `session.save` with `copy: true` to a new path, then
  `blender -b` with `qa_check.py` and `audit_asset.py` as `blender-asset-qa` and
  `model-delivery-checks` describe (read-only). Export the asset collection with `asset.export`
  (absolute path, parent folder must exist), then run the audit with `--glb` so the GLB is
  re-imported and compared. Run `scene.validate` before the final save. If the audit Blender
  cannot open the Baku file, say so; do not skip the audit.
- Report the Baku Blender version next to the Blender used for QA.

## 5. Running a round

One round is one script: edit, then inspect or preview. Commands used below were checked against
`describe` for the installed version.

```sh
<ba> --session NAME script /abs/round.js --root /abs/work --timeout_ms 600000 > /abs/work/out.json 2> /abs/work/err.json
```

- A success prints its JSON on stdout. A failure exits non-zero and prints the error JSON on stderr
  (`err.json`). Check the exit code, then the file, before the next step; never pipe the output
  through `head`, which hides the exit code.
  Start a shell sequence of `ba` calls with `set -eo pipefail`. Never render or export after a
  failed edit.
- Operators take one object, `bpy.ops.mesh.primitive_cube_add({size: 1})`.
- Read `warnings` and `problems` (writes that did not hold, what a reopen loses).
- Save to a new file name each round; `post.save` and `post.preview` refuse an existing output.

## 6. Reference comparison

The specialist procedure's views, landmark table, tolerances and records decide pass or fail; this
section only gives the cheaper way to see the difference. Follow `model-visual-review` for the order
of steps and the difference record.

1. Use the same camera, framing and size as the reference. To match a target camera, follow the
   official `references/scene.md` (`camera.fit` from points, then from the reference and a render).
2. Render with the reference: `render.frame` with `path` (new), `reference` (a PNG or JPEG, not the
   output path) and `attach: "full"` for the render, reference and difference panels. In a session
   without a GPU, use the `scene` preset (Cycles); the fast preview presets need a GPU.
3. Read `reference.guide` and `reference.regions` as cues for where to look: offset, rotation,
   exposure, hotspot, local error. Their numbers, and `camera.fit`'s `rms_px`, describe the cue, not
   the model, and are never a pass mark. A sprite with a transparent background may give
   `geometry: "ambiguous"`; then compare by eye and by the landmark table.
4. Take the pixel of each landmark in the reference and compare it with the same part measured in
   section 7. Record each difference as `model-visual-review` says: view, difference, cause
   (measured or inferred), fix, result.
5. Look at the image itself: read each path in `previews` with the image tool. After every fix,
   recheck what already matched.

## 7. Part projection and occlusion

Use it to find a wrong placement before rendering and to catch a regression after a fix:

```js
// round.js: read only, so it changes nothing
return await ba.camera.project({
  objects: ['PartA', 'PartB'],      // parts named in the landmark table
  exact: true,                      // the mesh outline, not the looser bounding box
  occlusion: true,
  occlusion_resolution: 1024,       // raise it for a part only a few pixels wide
  include_children: true,           // a part made of child meshes
});
```

- Each row has `pixels [x0,y0,x1,y1]` (top-left origin, as the reference's pixels), `in_frame`,
  `cropped`, `frame_coverage` and `occlusion.unoccluded_fraction` with the `occluders` that hide it.
- A part the reference shows but with no unoccluded area is hidden by the named occluder: move or
  reshape that occluder or the part; do not tune the surface. A part whose box is off from the
  reference landmark is a placement or proportion error at the base step.
- Run it from each camera in the view table (`camera` param). Occlusion ignores transparency and
  does not trace mirrors.
- `scene.overlaps` with `exact: true` finds parts that cut through each other; with `gap: true` it
  lists nearest distances for parts that should touch.
- These measurements point at defects and guard against regressions. Their values have no limit of
  their own; the pass conditions are the brief's and the specialist procedure's.

## 8. Recovering from a failed edit

`script.run` is atomic by default: a failing script rolls back the scene edits, `fs.write` and
`image.save`. Keep it atomic (never pass `atomic: false`). Saves, renders and exports made during
the run stay.

1. Before a risky round, take a named checkpoint of a state you have confirmed good:
   `<ba> --session NAME snapshot.save --name good-<n>` (or `post.checkpoint` on a round that
   passed). Re-using a name overwrites it, so use a new one per accepted state.
2. A failed script exits non-zero and returns `error` with `details.rolled_back` and `details.files`.
   Confirm `rolled_back: true`, read `message`, `details.line` and `details.fix`, change the cause,
   and retry only when `retryable` is true. Do not rerun the same script unchanged.
3. Confirm the recovery: take the checkpoint right before the round, then after the failure
   `<ba> --session NAME snapshot.diff --name good-<n>` must report `summary.added`, `changed` and
   `removed` as 0. Anything else means the rollback did not hold. Likewise, if `rolled_back` is not
   true, or `post.error` shows an edit that committed and then failed in a later step (the edit
   stands), decide from the diff and restore the checkpoint when it differs.
4. When a successful round moved something that already matched (section 7 or a landmark recheck),
   restore it with `snapshot.restore --name good-<n>`, then fetch `C.scene` and `D.*` again and
   repeat the measurement to confirm the restore. Restore replaces the scene and its file path;
   copies saved during a bad round stay on disk, so do not use them as the good file.
5. Do not `session.save` over the last good `.blend` until the round passes its checks.

## 9. Limits of Baku's output

- `result` is `null` above 32 KiB: read `result_file` (path in the reply) before shutdown. Over
  `max_result_mb` the run fails and `max_output_bytes` cuts logs (`truncated: true`); return names,
  counts and paths, not meshes or pixels.
- Redirect large replies to a file and read the parts you need.
- Render with `attach: "none"` for numeric trials and `"small"` or `"full"` for a view you will
  look at. Frame ranges go through `render.sequence`, outside the script budget; use `--background`
  and `job.wait`, never sleep or poll.
- `timeout_ms` (default ten minutes) counts the run's own work and rolls the run back when it is
  exceeded; give a long build its budget at the start.
- Check `session.info` for `gpu.enabled`; without a GPU use Cycles and the `scene` preset.

## 10. Report

Add to the report: the executable path and version, the official skill path or `ba guide`, the
session name, the rounds that failed and how each was recovered (`rolled_back`, diff or restore),
what was shut down, and the final `daemon list` result. Then give the delivery checks of
`model-delivery-checks` (the AUDIT line included) as usual.
