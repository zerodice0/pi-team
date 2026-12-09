---
name: cinematic-camera-move
description: "Plan, animate, preview and deliver cinematic camera moves in Blender. Use when a shot needs a reveal, tracking move, parallax or push-in, or when camera motion must match across a cut."
---

# Cinematic camera move

Use camera motion to reveal a subject, follow it, or show depth through parallax. Fix the start
and end compositions before choosing controls, then judge the move at edit speed and across cuts.

## 0. Block the shot
- Set the edit frame rate with `scene.render.fps` and `scene.render.fps_base`: the rate is `fps / fps_base`
  (24 and 1.0 for 24 fps, or 24 and 1.001 for 23.976 fps). Give each shot an ID, a purpose and a
  frame range. For example, frames 1–49 at 24 fps give two seconds of travel between the endpoint poses.
- Set the output aspect ratio and compose both endpoints before animating. Record the subject's
  screen position and size, headroom and horizon. For a reveal, place the occluder in the first
  frame and clear the subject in the last; for tracking, leave room in the direction of travel;
  for parallax, include a near edge and a distant landmark; for a push-in, decide the final crop.

## 1. Choose controls
| Need | Setup in `bpy` |
|---|---|
| A straight dolly or a simple pan | Set the camera's endpoint poses and key `location` and `rotation_euler` with `cam.keyframe_insert(data_path=..., frame=f)` for an Euler camera. Check intermediate orientation rather than adding keys at every frame. |
| A curved dolly | Enable the curve's `data.use_path`. Add `constraints.new('FOLLOW_PATH')` to the camera or rig, zero its location unless an offset is intended, set `target` to the curve and `use_fixed_location = True`, then key the constraint's `offset_factor` from 0.0 to 1.0 (or just the section needed). Leave `use_curve_follow` off when aiming separately. |
| Keep a subject framed | Add `TRACK_TO` with `track_axis = 'TRACK_NEGATIVE_Z'` and `up_axis = 'UP_Y'`, or `DAMPED_TRACK` with `track_axis = 'TRACK_NEGATIVE_Z'`. Set `target` to an Empty at the intended aim point; parent it to the subject if it should follow. Offset the aim point for off-centre framing. Check roll, especially when the view approaches vertical. |
| Separate travel from local framing | Parent the camera to an Empty rig, preserving `cam.matrix_world` when parenting. Animate the rig for travel and the camera for local offsets. If a tracking constraint controls the aim, adjust its target rather than keying against it. |

When Follow Path and Track To or Damped Track are on the same object, put Follow Path above the
tracking constraint in the stack so Blender aims from the position on the path.

## 2. Shape the speed
- For a move that starts and ends at rest, set the move keys to `BEZIER` with `AUTO_CLAMPED`
  handles. Check for overshoot or an unintended mid-move pause. If the endpoint tangents are not
  flat, set the first right and last left handle types to `FREE` and match their Y to the key's Y.
  Get an animated owner's curves via `bpy_extras.anim_utils.action_get_channelbag_for_slot(ad.action,
  ad.action_slot).fcurves`, where `ad` is its `animation_data`. Edit `keyframe_points` and call
  `fc.update()` on each edited curve.
- For constant speed on a straight segment, use `LINEAR` for the location keys. On a curve, linear
  `offset_factor` alone does not guarantee equal distances. Sample the evaluated camera positions
  along the path and accumulate world-space distances. At evenly spaced frames, key the factors
  that give evenly spaced distances. Use linear interpolation between those keys and check per-frame
  distances with `scene.frame_set(f)` and the evaluated camera's `matrix_world.translation`.

## 3. Set lens and focus
- A dolly moves the camera at a fixed `cam.data.lens` (e.g. 35 mm), changing perspective; a zoom
  keys `lens` on the camera data (e.g. 35 to 50 mm) without moving the camera, changing framing but
  not viewpoint. If the brief calls for both, key them separately and check the subject's size
  between the endpoints.
- With `cam.data.dof.use_dof = True`, set `focus_object` to an Empty on the feature that must stay
  sharp. For a rack focus, clear `focus_object` and key `dof.focus_distance` on `cam.data` using
  depth along the camera's viewing axis in scene units. Check focus at endpoints and mid-move.

## 4. Check the cut
- Use one camera per shot and bind camera markers at each first frame if sharing a timeline
  (`scene.timeline_markers.new(shot_id, frame=first).camera = cam`). Compare the outgoing last two
  frames and the incoming first two. Keep screen direction, subject position and apparent speed
  consistent when matching action. Use `bpy_extras.object_utils.world_to_camera_view` with the
  evaluated camera and subject point to compare normalized position and displacement per frame.

## Preview and delivery
- Render every frame of the shot to a separate preview folder at the edit aspect ratio. Keep
  `scene.render.fps` and `scene.render.fps_base` at the edit settings from shot blocking. Start
  with `scene.render.resolution_percentage = 25`, `scene.cycles.samples = 8` in Cycles, and
  `scene.frame_step = 1`. Set the active camera (or its marker), the shot's frame range, PNG
  output and a path such as `//preview/SH010/frame_####`, then call
  `bpy.ops.render.render(animation=True)`.
- Play the sequence at edit fps. Check for jitter or roll flips, abrupt stops, near/far clipping or
  geometry crossing the lens, and missed focus. Check the fastest section again with the intended
  motion blur (`scene.render.use_motion_blur = True`; start with `motion_blur_shutter = 0.5` frames).
  Make sure the subject still reads near cuts.
- Restore the final resolution and samples, then follow `blender-rendering` for final PNG/EXR
  sequences. Give `video-editor` the per-shot sequence paths, shot order, fps, frame ranges (and
  any handles), resolution and colour settings, plus the preview for cut and timing reference.
