---
name: mech-modeling-process
description: Use when modeling jointed hard-surface machines or mecha from references, from blocking out assemblies to checking mechanical fit, clearance, and travel.
---

# Hard-surface mech modeling process

Check the machine both against the references and as an assembly whose parts must fit and move.
For a character-like mecha, use `character-modeling-process` (the sibling
`../character-modeling-process/SKILL.md`) for silhouette, landmarks, and identity checks. Take
proportion targets for both the blockout and the full-body pass from its view-priority table. Use
this process for mechanical sub-parts and their fit and motion.

## 1. Read the references before any geometry
- List every reference view and close-up. For each, write down the camera (front, three-quarter,
  close-up) and roughly how high it sits, so later renders can match it.
- Name the major assemblies (for example head, torso or cabin, pelvis, arms, legs, feet, back
  module) and, for each, the features that identify it in the picture: bolt counts, lens counts,
  panel splits, asymmetries between left and right.
- Mark what the references do not show (the back, the inside). Anything you build there is your
  design interpretation; say so in the report.

## 2. Blockout with real pivots
- Block every assembly with simple shapes at real-world scale (metres), with the floor at Z = 0.
  Follow `baku-modeling` → "Building".
- Put each moving part's pivot on its joint axis and parent the parts in a chain (pelvis > thigh >
  shin > foot, and so on). Hydraulic barrels and rods follow the two links they connect. Use
  `ba guide scene` for pivot groups and motion keys, and `ba guide rig` for rigid bindings, joint
  limits and poses when the assembly needs a rig.
- Render the blockout from the reference cameras and fix proportions now: this is the cheapest point.
- Keep the blockout file. Later steps must not move the pivots without saying so.

## 3. Finish one hero part as the standard
- Pick the part with the best close-up (often a shoulder or the head). Choose three to five
  landmarks from that close-up and match them exactly: counts, edge shapes, how parts overlap.
- Give shells real thickness, model rolled edges, and build the joint underneath (housing, bearing,
  link, actuator) as separate objects.
- Render it in clay beside the close-up from the same angle. Use it to set the level of detail,
  bevel size, and part separation for the other assemblies. If a later reference comparison or
  proportion pass finds a mismatch in the hero part, fix it and record the change.

## 4. Refine the assemblies separately, then integrate
- Refine one assembly at a time, each starting from the blockout pivots and matching the hero
  part's level of detail. Keep each assembly in its own named group and build script so it can be
  rebuilt alone; the native scene guide documents groups, not collection authoring. If the brief
  requires actual collections, report the difference rather than treating a group as a collection.
- Use `sculta-hard-surface` for gears, keys, axles, bearings, guards, or holed plates when it suits
  the part and the brief allows outside tools. Finish and check the imported parts in Baku.
- Integrate the assemblies into one scene. Compare object counts, transforms, and vertex positions
  against the saved assemblies to catch unintended changes, including changes to the hero part.

## 5. Full-body proportion pass
- Detail can make parts look too small or too large next to each other. Render the whole machine
  from the reference cameras and compare part sizes (feet against shins, head against torso,
  canopy against body). Fix proportions by scaling around the pivots and record the before and
  after sizes in metres.

## 6. Materials
- Use the project's look. For a painted, worn metal look: base paint, exposed metal, and rust or
  dirt as separate layers driven by editable masks, wear concentrated on edges and contact areas,
  machining marks along polished rods. Generated images may serve as material sources; say which.
- Keep UVs non-overlapping with padding per `model-delivery-checks`. Use UDIM tiles only when the
  target format supports them. For GLB and other formats without UDIM support, use a texture atlas
  or several materials.

## 7. Mechanical checks, saved as JSON
Write a script that checks and saves the results (for example `validation.json`), and re-run it
after every change:
- Rest pose: feet or wheels touching the floor, no part below Z = 0.
- Sweep each joint across its intended range, including endpoints and intermediate poses. Use
  `ba guide scene` for sampled motion and `ba guide rig` for rig pose keys. For a static, unrigged
  asset, you may limit the sweep to joints the brief cares about; name the joints and motions
  skipped. Always check the rest pose.
- Use `spatial.clearance` for exact gaps across sampled poses and `scene.overlaps` in exact mode
  for mesh intersections and containment. Classify touching or overlapping part pairs at rest and
  in each tested pose. Count designed contacts (mounts, bearing interfaces, meshing teeth)
  separately from forbidden intersections. Record why each designed contact is expected and check
  for excess penetration past the intended interface. Report both counts and minimum clearance
  in mm for parts that must stay separated.
- In the tested poses, check actuator alignment and minimum rod engagement in mm. Follow
  `baku-modeling` → "Projection and occlusion" and inspect the reference-camera renders to verify
  that parts meant to be seen through glass or openings stay visible.
Report the measured values and the tested range. List unverified conditions such as combined poses,
loads, or physics; a partial sweep does not establish clearance across all motion.

## 8. Compare and report
- Save final comparison renders from every reference camera, including a clay pass from each.
  List the remaining differences and link to the mechanical check results.
- Follow `model-delivery-checks` for export and audit. Use the brief's triangle budget if given;
  otherwise use what the shape needs. Report the count.
