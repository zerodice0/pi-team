---
name: model-production-planning
description: Use before starting a 3D model, character, machine or scene that needs several build steps, with or without a reference image, to write down its key features, build order, skills to read, per-step checks and open questions. Skip it for a small edit to an existing asset.
---

# Plan the model before building it

A short plan keeps the base shape and the checks in front of you before detail work starts. It
complements the specialist procedures and does not replace them.

## When to use it
- Use it when the work has several build steps or must match a reference or a stated look.
- Do not use it for work unrelated to building or changing a model. For a small, clearly bounded
  edit (move a part, change one material, fix one defect), write one line naming what you will
  change and how you will check it, then do the work; do not write the full plan.

## Specialist procedures come first
- If a specialist procedure applies, its order, criteria and records win: `reference-to-3d` for
  work that must match a supplied reference, `character-modeling-process` for characters and
  mascots, `mech-modeling-process` for jointed machines, `environment-shot-stages` for
  environment scenes. Read it and reuse its manifest, checklist, view table and stage list as the
  plan's source. Do not copy them into a second file.
- Add only what the specialist procedure leaves out. When none applies, use the plan below as is.

## The plan
Keep it short and in the place where you keep your notes or report. Cover:
1. **Key features.** What must be recognizable or must hold: silhouette, proportions, counts,
   placement, colours, mood, camera. Take them from the brief and the reference; with no
   reference, take them from the request. Mark what you inferred or cannot see.
2. **Build order.** From camera and scale, then base form and proportions, then separate parts and
   detail, then materials and textures, then lighting and render. Follow the specialist order
   where one exists. Name where an existing step already produces a render or record that you
   will reuse instead of making another.
3. **Skills to read.** List `baku-modeling` and the specialist and delivery skills this job needs,
   in order of use.
4. **Checks per step.** For each step, what you compare, from which view or camera, and against
   what (the reference, the brief or the previous step). Use `baku-modeling` for the Baku checks
   and `model-visual-review` for the comparisons, its difference record and the diagnostic sheet of
   each correction round. Write down the check views and the round limit from the brief. Plan the delivery
   checks from `model-delivery-checks`.
5. **Open questions.** Decisions that change the identity or acceptance of the result: ask the
   lead before building on a guess. Record smaller assumptions in the plan and proceed.

## A character or mascot with a drawing
Only for a new or changed character whose drawing or coloured sheet exists; for props, scenes and
work with no drawing, skip this section and do not invent the material it asks for. Before the
first build step, add a part plan to the plan: for each part whose reading depends on its form
(toes, crest, face, feet and ground contact, outline), its governing view, its solid structure and
how it joins its neighbours, the mesh that will be measured, and how it will be checked. The part
rows and the choice between its own mesh and a host mesh are in `character-modeling-process`
(section 1). Then prepare the white part masks and crops and write the `detail_review` regions of
the delivery spec, so they are locked together with the rest of it; the field is defined once, in
`model-delivery-checks` (step 7, "Detail review"). Plan, under "Checks per step", the zoomed
comparison, the extra viewpoints and the winner choice from `model-visual-review`, and a manual
final review of every region.

## Working in Baku
Use `baku-modeling` for the "Skills to read" and "Checks per step" items. Choose the session name
and plan its cleanup. Name the `snapshot.save` checkpoint you will take before each risky step.

## Keep the plan honest
- Do not invent a triangle budget, a score threshold or a number of attempts. Use the ones the
  brief or the project sets; otherwise state the criterion in words and its basis.
- Update the plan when the brief, a finding or the specialist procedure changes it. Say in the
  report what changed and why.
- In the report, point to the plan and say which steps were skipped as irrelevant.
