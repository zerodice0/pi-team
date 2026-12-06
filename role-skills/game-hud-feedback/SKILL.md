---
name: game-hud-feedback
description: Use when adding or changing game HUD feedback that shows how much just changed, such as a delayed damage trail on health, shield, stamina, or boss bars. Verify that feedback stays readable during rapid changes without hiding the current value.
---

# Game HUD feedback

Use these patterns when the HUD must communicate both what is true now and what just happened. For broader impact feedback, see `game-feel`; for HUD layout, scaling, focus, and baseline accessibility, see `game-ui-ux`.

## Delayed (ghost) gauge

### Why use it

A bar that drops instantly shows the right value but can hide how much a fast combo removed. A bar that drops slowly puts the wrong value on screen: the target might already be dead while the bar still appears to show health. Use two fills for health, shield, stamina, boss health, or any gauge where the last change matters:

- **Front (true fill):** Show the authoritative value as soon as the event arrives. Never tween this fill or its numeric readout.
- **Back (ghost fill):** Leave the prior width briefly in place when the value falls, then bring it down to the front. The exposed gap shows recent loss; as it closes, it shows the portion of that loss not yet cleared from the view.

The design intent is that a player can see how much their hit did, understand a loss they took (and judge it as fair), and anticipate the next phase of a boss fight from the real amount remaining. A long hold or tail can read as lag. Too many overlapping layers can obscure both the loss and the true value.

### Damage, healing, and death

- **Damage burst:** The first loss starts a hold. Later hits during the hold or catch-up immediately lower the front without restarting the timer or easing from scratch. The ghost follows the latest front value from its current position: the bigger the gap, the faster it moves. The burst ends when the ghost reaches the front. Healing also ends the burst; the next loss can start a new one.
- **Healing:** Raise the true fill immediately and briefly mark just the new segment with an outline. Cancel any damage trail first so it cannot be mistaken for incoming healing. Use the same convention on each comparable bar. Show shielding and overheal as separately labeled layers or indicators, not as past damage or ordinary health.
- **Death:** The front and readout go to zero and the defeated state appears on the lethal event. The patterned ghost may finish on its existing schedule as a loss cue, never as remaining health. Use the game's defeated event or flag; an empty stamina or shield bar does not imply death. Clear pending feedback when the view is rebound or reset for a respawn.

### Timing and accessibility

Use the project's motion tokens first. If none fit, try a **150 ms** hold followed by **ease-out** (감속 in [motion-vocabulary](../motion-vocabulary/SKILL.md)): a larger gap starts faster and movement slows near the front without overshooting. With the starting formula below, a gap of 25–70% of a full bar settles in about **210–310 ms** after the hold, assuming no further hits. Try a **160 ms** heal outline with no travel. These are starting values, not rules; check against the game's actual hit cadence and health ranges.

Use contrast and a distinguishing shape or texture: for example, a solid front and a hatched ghost. Explain the distinction without relying on color. Offer current/max numbers and, where helpful, a signed change such as `−24` or `+15`. With reduced motion, snap both fills to the true value; omit the trail, tweening, and flashing. Keep feedback with a static signed change or labeled cue that replaces the previous one, and show the same defeat state immediately. Apply the setting even if it changes mid-burst.

### View implementation

Subscribe to authoritative damage/heal (or gauge-changed) events carrying the resulting value. Initialize from a snapshot and resync on target, max-value, or lifecycle changes without playing a false hit. The view owns the ghost, deadline, and healing marker; none affects game rules. Use a monotonic UI clock (independent of gameplay slowdowns if the HUD should keep moving). Update only the view while feedback is active; do not poll unrelated simulation state each frame.

```text
# Values are normalized to 0..1; times are in seconds on one UI clock.
reset(value, isDefeated, now):
    defeated = isDefeated
    front = ghost = defeated ? 0 : clamp01(value)
    holdUntil = null
    healMark = null
    last = now
    render(front, ghost, healMark, defeated)

advance(now):
    if holdUntil != null and now > holdUntil:
        dt = now - max(last, holdUntil)
        gap = ghost - front
        # Speed = 9 * gap + 0.40 full bars/second. The constant term
        # lets the ghost reach the front in finite time.
        bias = 0.40 / 9
        ghost = front + max(0, (gap + bias) * exp(-9 * dt) - bias)
        if ghost <= front:
            holdUntil = null
    if healMark != null and now >= healMark.expires:
        healMark = null
    last = now

onGaugeChanged(value, isDefeated, now):
    advance(now)  # Progress and possibly end the old burst before retargeting.
    before = front
    defeated = isDefeated
    front = defeated ? 0 : clamp01(value)
    if reducedMotion:
        ghost = front
        holdUntil = healMark = null
        showStaticChangeIfNonzero(front - before)
    else if front < before:
        healMark = null
        if holdUntil == null:
            holdUntil = now + 0.150
    else if front > before:
        holdUntil = null
        ghost = front
        healMark = { from: before, to: front, expires: now + 0.160 }
    render(front, ghost, healMark, defeated)
    requestFramesWhileFeedbackIsActive()

onUiFrame(now):
    advance(now)
    render(front, ghost, healMark, defeated)
    requestFramesWhileFeedbackIsActive()
```

Schedule at most one frame callback while `holdUntil` or `healMark` is set, and stop on settle or disposal. When reduced motion is enabled mid-burst, set `ghost = front`, clear the hold and heal marker, cancel the frame callback, and redraw without animation. Reset on target switches and unsubscribe from the old target. For exact readouts or signed numbers, retain the original units rather than rounding the rendered widths.

- **DOM/Canvas:** Stack aligned DOM fills and set their widths independently, or draw track, hatch, solid front, then the heal outline on Canvas with a shared clip. Run the catch-up from `requestAnimationFrame`; don't apply a CSS width transition to the front. Expose only the true value to assistive technology (for example, a labeled meter or accessible DOM text for Canvas); make visual layers decorative. Honor `prefers-reduced-motion`.
- **Phaser:** Subscribe to value events from the game model. Draw the layers in a HUD scene with rectangles or `Graphics` and advance the view in the scene update while active. Remove listeners on scene shutdown.
- **Godot:** Connect gameplay signals to a `Control` with stacked fills or custom `_draw()`. Advance with a monotonic UI clock in `_process()` while active; call `queue_redraw()` for custom drawing and turn processing off when idle.

### Required evidence and report

Capture a labeled frame strip and a **normal-speed clip** from the implementation for all four cases:

1. **Fast combo:** Include a later hit inside the first hold and a hit during catch-up. Show loss going straight to the front and catch-up already in progress before the last hit.
2. **Single big hit:** Show the immediate drop, hold, closing gap, and settled state so the tail length is visible.
3. **Heal:** Show the instant gain and the outline, then the unmarked true fill. If a damage trail is active, show it being cleared.
4. **Death:** Show the first lethal frame with zero true fill and a defeated indication, plus the final cleared ghost.

Include frames before the change, at the event, during any hold or movement, and after settling as applicable. A still cannot reveal a stuck trail, a restarted hold, or a delayed settle. Check reduced motion separately and report what replaces the trail. The [annotated frame strip](examples/ghost-gauge-strip.png) and [normal-speed clip](examples/ghost-gauge.mp4) illustrate the starting defaults in a synthetic health gauge; capture the actual HUD when applying this pattern.

Report one row per changed gauge using the implementation's actual values and rules:

| Bar | Layers | Hold | Catch-up rule | Heal behavior | Death behavior | Reduced-motion behavior |
| --- | --- | --- | --- | --- | --- | --- |
| Example: health | Solid true fill; hatched loss; heal outline | 150 ms from first loss, no restart | Ease-out at `9 × gap + 0.40` full bars/s, clamped at true fill | Immediate gain; clear trail; outline new segment for 160 ms | Zero and defeated immediately; ghost clears on schedule | No trail or outline; instant true fill and static signed change |
