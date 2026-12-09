---
name: web-game-playtest
description: Read for web game tests, gameplay handoffs to QA, or code-generated pixel effects.
---

# Web game playtest

## Check that play can advance

1. Start from a known game state. Record the build, starting scene or checkpoint, and seed if the game exposes one.
2. Send a player input that should advance play. Compare the game frames, player position, and progress towards the objective before and after the input. Use state the development build already exposes; do not set state in place of playing.
3. Perform the core action, play through to an objective or a failure, and try again through the game's own controls. Check that the retry lets the player act and make progress again.

If play stalls, distinguish a frozen display (game frames stop updating) from a progression block (frames still update, but inputs that should advance play do not). Don't use a moving HUD or animation alone as evidence that play works.

If the build exposes no state values, report what you could see on screen and which checks you could not verify. Don't infer internal state from a screenshot.

## Check Phaser changes in the running build

Apply this section only when the change touches Phaser rendering, scenes, or physics. Take expectations from the project's pinned Phaser version and settings.

- Identify the renderer actually in use and the active scenes at the relevant point in play. Capture the canvas and check that it shows the playfield and HUD as expected.
- For physics changes, check ground contact, the number of physics bodies before and after object reuse, and whether collision areas overlap where expected.

## Hand off from game-dev to qa-tester

Use one entry per changed behaviour:

| Record | Include |
| --- | --- |
| Change and reproduction | What changed, where to start, and which inputs to send in order. |
| Expected state | What the player should see or what the game state should be after the steps. |
| Observed result and evidence | What happened, with before-and-after observations and supporting logs, captures, or errors. |
| Not checked | What was not verified and why. |

Keep any judgment about fun separate from the functional results.

## Check code-generated pixel effects

- Generate the effect twice with the same seed and settings. Compare the output frames to check that they match.
- Try several different seeds. Compare the effect's bounds before clipping with the canvas bounds throughout playback.
- Play a one-shot effect through to completion and check that no pixels from the effect remain after it ends.
