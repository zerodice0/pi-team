---
name: motion-vocabulary
description: Use when designing, adding, or changing motion in web, mobile, Flutter, or game UI. Name each motion, select a starting curve and timing, and explain what users should feel and expect.
---

# Motion vocabulary

Translate requests like “make it bouncy” into a named behavior. A **spring** describes a physical model, **bounce** describes rebounds from contact, and **elastic** describes repeated crossings of a target. Say what actually moves rather than relying on the adjective alone.

Start with the project's existing motion tokens and accessibility rules. If no token fits, use the examples below as starting points, not standards. The CSS and Flutter columns match by behavior unless the numbers are explicitly the same. When a curve leaves the 0–1 range, use it for a property that can overshoot, such as position, rather than opacity.

## Terms and starting values

| Term (한국어 / English) | What it does | Starting values and duration | Where it fits, intended feel and expectation, and where to avoid it |
| --- | --- | --- | --- |
| 선형 / linear | Changes the value at a constant rate. | CSS `linear`; Flutter `Curves.linear`; 700–1200 ms per spinner turn. | A busy spinner reassures users that work is still running without suggesting a completion time. Avoid for large objects that should visibly start and stop. |
| 가속 / ease-in | Starts slowly and speeds up. | CSS `cubic-bezier(.42, 0, 1, 1)`; Flutter `Curves.easeIn`; 100–180 ms. | For a short exit that leaves the screen, it suggests the dismissed item is moving away. Avoid on entry or as the first feedback to a press: the slow start can read as a missed input. |
| 감속 / ease-out | Moves quickly at first, then settles. | CSS `cubic-bezier(0, 0, .58, 1)`; Flutter `Curves.easeOut`; 140–240 ms. | For a menu appearing after a press, aim for an immediate response and a sense of control: the menu arrives where the user expects it. Avoid for a seamless constant-speed loop. |
| 가속 후 감속 / ease-in-out | Accelerates, then brakes before the end. | CSS `cubic-bezier(.42, 0, .58, 1)`; Flutter `Curves.easeInOut`; 180–300 ms. | An indicator sliding between tabs should read as the same selection marker moving to a new target. Avoid slow starts on frequent press feedback. |
| 지수형 감속 / expo (ease-out-expo) | Covers most of the distance early and eases through a long tail. | CSS `cubic-bezier(.19, 1, .22, 1)`; Flutter `Curves.easeOutExpo`; 180–300 ms. Both use a cubic approximation, not a literal exponential. | An occasional panel reveal should feel decisive up front and settle gently. Avoid when a long tail makes fine movement or a frequent action feel unresolved. |
| 스프링 / spring | Simulates a return toward the target with inertia and damping; it can overshoot but need not. | Motion/Framer `{ type: "spring", mass: 1, stiffness: 300, damping: 30 }`; Flutter `SpringSimulation` with `SpringDescription(mass: 1, stiffness: 300, damping: 30)`. Aim for a visible settle in 250–450 ms; actual settling depends on the simulation and release. | A released drag should feel like it carries the gesture's momentum and settles into a snap point. Avoid if the motion must hit a fixed cue or extra movement gets in the way of precise control. |
| 바운스(반동) / bounce | Reaches a contact point, then rebounds with diminishing travel. | CSS `linear(0, 1 45%, .82 63%, 1 79%, .96 89%, 1)`; Flutter `Curves.bounceOut`; 280–450 ms. | A one-off badge bounce says “something new, look here.” Repetition can be tiring or read as playful in the wrong context; avoid it on routine notifications. |
| 오버슈트(백) / overshoot (back) | Passes the target once and returns. | CSS `cubic-bezier(.175, .885, .32, 1.275)`; Flutter `Curves.easeOutBack`; 160–280 ms. | An occasional snap into place can feel lively while still making the final position clear. Avoid on precision controls or when crossing the target would misstate a value. |
| 예비 동작 / anticipation | Moves slightly the other way before the main action. | CSS `cubic-bezier(.6, -.28, .735, .045)`; Flutter `Curves.easeInBack`; 180–300 ms total. | A character or prop pulling back before a launch should tell players what is about to happen. Avoid for routine input feedback: a wind-up can make an action look delayed or reversed. |
| 탄성 진동 / elastic | Crosses back and forth around the target with shrinking amplitude. | CSS `linear(0, 1.18 33%, .92 54%, 1.04 70%, .99 84%, 1)`; Flutter `Curves.elasticOut`; 350–550 ms. | A rare playful reveal can feel like a flexible object coming to rest. Avoid on reading surfaces, alerts that repeat, or large foreground surfaces that could cause discomfort. |
| 계단형 / steps | Holds values, then jumps at discrete boundaries. | CSS `steps(6, end)`; Flutter has no direct `Curves` equivalent, so use discrete frames or a custom curve; 240–480 ms per cycle. | Pixel-art poses or notched indicators should read as distinct states, not a glide. Avoid for continuous progress or smooth spatial transitions. |
| 압축과 늘이기 / squash and stretch | Changes shape across axes to show force and recovery. | CSS `scale(.94, 1.06)` → `scale(1.06, .94)` → `scale(1)`; Flutter `Curves.easeInOut` per segment between those scales; 140–240 ms total. | A game prop can look soft and make contact legible before it regains its shape. Avoid distorting text, icons with exact geometry, or the input target. |
| 시차 시작 / stagger | Offsets when each item starts; each item has its own easing. | CSS `animation-delay` at 25 ms increments with `ease-out`; Flutter staggered `Interval`s with `Curves.easeOut`; 160–220 ms per item, with at most 100 ms of delay for the last item. | A short group reveal should guide the eye in reading order. Don't delay access to frequent actions, long lists, or controls needed immediately. |

The feel and expectation in each row are design intent, not measured effects. [Material motion](https://m1.material.io/motion/duration-easing.html) distinguishes entering, leaving, and moving in place. [Apple HIG Motion](https://developer.apple.com/design/human-interface-guidelines/motion) emphasizes brief, purposeful feedback that follows users' actions. [Walt Disney Animation Studios](https://www.disneyanimation.com/process/animation/) describes anticipation and squash and stretch as ways to make character movement legible. Value references: [CSS Easing Functions](https://www.w3.org/TR/css-easing-2/), [Flutter Curves](https://api.flutter.dev/flutter/animation/Curves-class.html), [Flutter SpringSimulation](https://api.flutter.dev/flutter/physics/SpringSimulation-class.html), and [Motion transitions](https://motion.dev/docs/react-transitions).

## Choose and adapt

- **Enter:** start with ease-out. **Leave:** use a brief ease-in when the object travels off screen, or ease-out for a small dismissal that needs an immediate fade. **Move within a screen:** start with ease-in-out, or use a spring when the motion should carry a gesture's velocity.
- **Loop:** use linear when steady movement conveys an ongoing state, stop when that state ends, and avoid decorative loops. **Draw attention:** prefer a static cue or one small, purposeful accent. Don't repeat a flourish on frequent actions or make users wait for it to finish; excessive motion distracts and large or oscillating motion can cause motion sickness.
- **Plan a reduced-motion version of every motion.** On the web use [`prefers-reduced-motion: reduce`](https://www.w3.org/TR/mediaqueries-5/#prefers-reduced-motion); in Flutter use [`MediaQuery.disableAnimationsOf(context)`](https://api.flutter.dev/flutter/widgets/MediaQuery/disableAnimationsOf.html); for native apps or games honor the platform setting and the project's in-app control if present. Remove nonessential travel, scale changes, rebounds, offsets between items, and loops; use instant changes, a brief fade if useful, or a static status. Keep feedback, focus, and access to controls intact in both modes.
- For deeper interaction craft, see `emil-design-eng` if available.

## Report motion changes

End the report with one row per added or changed motion. Use the user's language and give the standard term along with a plain-language explanation of how it moves. Record the actual token, curve, or parameters and duration (or the spring's target or observed settling time, labeled as such), not just the defaults above. The lead passes the table to the user as is.

| Element | Trigger (press, enter, leave, scroll, state change) | Term | Values | Duration | Intended feel and user expectation | Reduced-motion behavior |
| --- | --- | --- | --- | --- | --- | --- |
| Filter menu | Press → enter | Ease-out: starts fast, then slows at the destination | `cubic-bezier(0, 0, .58, 1)`, 6 px travel | 180 ms | The menu should open as soon as I press, and I know where to look for the filters. | Show at the final position without travel. |

If the user needs to choose between motions, suggest that the lead use a `team_decide` decision page. Put one short clip per candidate directly above the options, with the standard term and intended feel in each clip's caption.
