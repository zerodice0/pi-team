---
name: cinematic-camera-move
description: "Plan, animate, preview and deliver cinematic camera moves. Use when a shot needs a reveal, tracking move, parallax or push-in, or when camera motion must match across a cut."
---

# Cinematic camera move

Use camera motion to reveal a subject, follow it, or show depth through parallax. Fix the start
and end compositions before choosing controls, then judge the move at edit speed and across cuts.

## 0. Block the shot
- Set the shot timeline with `ba guide scene` and record the exact edit rate (for example `24/1` or
  `24000/1001`). Keep fractional rates in the edit rather than rounding playback to an integer.
  Give each shot an ID, a purpose and a frame range. Frames 1–49 at 24 fps give two seconds of
  travel between the endpoint poses.
- Set the output aspect ratio and compose both endpoints before animating. Record the subject's
  screen position and size, headroom and horizon. For a reveal, place the occluder in the first
  frame and clear the subject in the last; for tracking, leave room in the direction of travel;
  for parallax, include a near edge and a distant landmark; for a push-in, decide the final crop.

## 1. Choose controls
Use the camera pose keys in `ba guide scene` and follow `baku-modeling` → "Building".

| Need | Setup in Baku |
|---|---|
| A straight dolly or a simple pan | Key the camera's endpoint position and rotation. Check intermediate orientation before adding keys. |
| A curved dolly | Sample the needed section of a curve from `ba guide shape` and key the sampled positions. Derive orientation separately when the camera should not follow the curve's tangent. |
| Keep a subject framed | Calculate and key the camera's look rotation from each travel position toward a world-space aim point that follows the subject when needed. Offset the aim point for off-centre framing. Check roll near vertical views and keep adjacent rotations continuous. |
| Separate travel from local framing | Keep travel poses and local offsets separate in the shot script. Compose them without changing the starting world pose; adjust the aim point rather than keying against the computed aim. |

The native camera guide documents pose keys, not camera path or tracking constraints. Calculate
travel first, then aim from the resulting position, and store the resulting camera keys.

## 2. Shape the speed
- For a move that starts and ends at rest, use `inOut` on the camera keys. Check near both endpoints
  for a gradual start and stop, and check for overshoot or an unintended mid-move pause. The pose
  key API does not expose editable curve handles; if the built-in easing is unsuitable, sample
  a speed curve with zero endpoint slope in the shot script and key the resulting poses.
- For constant speed on a straight segment, use `linear` position keys. On a curve, accumulate
  world-space distances along the sampled path and key equally spaced distances at equally spaced
  frames. Interpolate linearly between them and check frame-to-frame distances using evaluated
  camera positions from `scene.object_inspect`.

## 3. Set lens and focus
- A dolly moves the camera at a fixed focal length, changing perspective; a zoom changes focal
  length without moving the camera, changing framing but not viewpoint. Set the lens with
  `ba guide materials`. Native pose keys do not key the lens. For a rendered zoom, sample the lens
  per frame with the custom view in `render.frame`, keeping the pose fixed for a pure zoom. For a
  combined move, sample lens and travel independently. Check subject size between the endpoints.
  A rendered zoom is not an editable lens track; report that limitation when the brief requires one.
- Use the depth-of-field controls in `ba guide materials` to focus on the feature that must stay
  sharp. A rack focus changes focus distance along the camera's viewing axis, not camera position.
  The native guide does not document a keyed focus-distance track. Report a required rack focus
  if unavailable; fixed focus is not a substitute. Check focus at both endpoints and mid-move.

## 4. Check the cut
- Use one camera per shot. Render separate shot ranges with the shot's camera active; if a supplied
  scene shares a timeline with camera-bound markers, check each camera switch is at the shot's
  first frame. Native pose keys do not author camera-cut markers. Compare the outgoing last two
  frames and the incoming first two. Keep screen direction, subject position and apparent speed
  consistent when matching action. Follow `baku-modeling` → "Projection and occlusion" to compare
  normalized subject position and displacement per frame.

## Preview and delivery
- Use `render.sequence` at the edit aspect ratio to render every frame of each shot to a separate
  preview directory. Start at 25% resolution and eight Cycles samples, with a frame step of one.
  Play the numbered PNGs at the exact edit rate (see `ba guide edit`).
- Check for jitter or roll flips, abrupt stops, near/far clipping or geometry crossing the lens,
  and missed focus. Check the fastest section again with the intended motion blur if the scene
  already has it configured. The documented native render controls do not set the shutter; report
  when the blur check cannot be run. Make sure the subject still reads near cuts.
- Render the final quality and range to a separate folder. Use `render.sequence` for numbered PNGs,
  or render each numbered frame with `render.frame` and `file_format` set to `OPEN_EXR` when EXR is
  required. Give `video-editor` the per-shot sequence paths, shot order, exact edit rate, frame
  ranges (and any handles), resolution and colour settings, plus the preview for cut and timing.
