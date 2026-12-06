---
name: game-randomness
description: Use when adding or changing game randomness such as critical hits, drops, decks, or pity. Choose a distribution for the intended player experience and verify the rate and streaks with a seeded simulation.
---

# Game randomness

A request like “25% crit” sets a rate, not a streak pattern. Decide whether it means a fixed chance on each try or a long-run rate. Players can overestimate their chance of winning and remember droughts more than ordinary rolls. Describe what should feel fair or frustrating as design intent, not as a measured effect. Confirm with the user before treating player and enemy rolls differently, such as protecting the player from dry spells while limiting enemy crit streaks. Use `game-feel` for feedback that sells the outcome, not for choosing the odds.

| Method | When to use it and what players should expect |
| --- | --- |
| Independent roll | Use a fixed chance on every try when the last outcome should not matter. It is simple to explain, but long droughts and back-to-back hits are both possible and can feel unfair. |
| Pseudo-random distribution (PRD) | Use for frequent procs or crits when you want fewer droughts and fewer back-to-back hits than independent rolls. Each miss increases the next chance; a hit resets it to a low starting chance. The long-run rate is not the chance on the next try. |
| Shuffle bag / deck | Shuffle a fixed mix, draw without replacement, then refill and reshuffle when empty. Use for variety and predictable counts per bag, not a fixed order. Players may infer the last draws, and streaks can cross the refill boundary. |
| Pity / bad-luck protection | Use for rare rewards when repeated misses should not waste all progress. Soft pity raises the chance after a threshold; hard pity guarantees a hit at a stated limit. Specify the starting chance, thresholds, and when progress resets or carries over. Recheck the resulting long-run rate. |
| Streak caps | Force a miss after a maximum hit streak or a hit after a maximum miss streak. Use to limit frustrating bursts such as enemy crits. A cap changes the effective rate and makes the capped outcome predictable; calibrate and test it. |
| Fixed cycle | A repeating schedule gives exact counts but lets players count or time the next outcome, for example by spending misses on weak targets before a guaranteed crit. Avoid it for hidden chance; use it only when a visible, predictable rhythm is the intent. |

## Calibrate PRD

After `m` consecutive misses, roll with probability `min(1, (m + 1) × C)`. Start at `C`, add `C` per miss, and reset `m` to zero on a hit. With `C` expressed as a probability, `N = ceil(1/C)` is the latest guaranteed hit, so at most `N − 1` misses can occur in a row.

| Nominal rate | C (probability, rounded) | Guaranteed hit by try |
| ---: | ---: | ---: |
| 5% | 0.003801658 | 264 |
| 10% | 0.014745845 | 68 |
| 15% | 0.032220914 | 32 |
| 20% | 0.055704043 | 18 |
| 25% | 0.084744092 | 12 |
| 30% | 0.118949193 | 9 |
| 40% | 0.201547414 | 5 |
| 50% | 0.302103025 | 4 |

For any target rate strictly between 0 and 1, find `C` by bisection between 0 and 1. For each candidate, let `S₀ = 1` and compute `Sₖ = Sₖ₋₁ × (1 − min(1, k × C))`, the probability of missing the first `k` tries. The expected tries per hit is `S₀ + S₁ + … + Sₙ₋₁` for `n = ceil(1/C)`. The long-run hit rate is the reciprocal of that sum. Raise `C` if the rate is too low and lower it if too high. Verify the stored precision and guarantee; use always-miss or always-hit for the 0% or 100% cases.

## Implement and test

- Use one seeded RNG source per system so test runs replay. Keep PRD, bag, pity, and cap state separate per entity and per roll type.
- Save counters, bag order and draw position, and RNG continuation state with the game state. If players can reload after seeing an outcome, persist the outcome and updated state before showing it. Test that save/reload does not reroll. In networked games the server owns the rolls and their state.
- Never change displayed odds silently. Label a fixed per-try chance, a current conditional chance, and a long-run rate so players do not confuse them.
- **Required:** Run a seeded Monte Carlo test on the implementation and an independent-roll baseline at the same nominal rate. Use at least 100,000 eligible rolls per method unless the brief specifies otherwise, and increase the sample for rare outcomes until the mean is stable. Report the seed and sample size, measured hit fraction against the nominal rate, longest miss streak, longest hit streak, and the distribution of completed miss streaks by length (include zero misses between consecutive hits). Include unfinished runs in the observed maxima, but not in the completed-streak distribution. Verify any promised bounds separately.

## Paid random items in South Korea

If a change touches anything bought with real money, including indirectly through paid currency, stop and ask the user before proceeding. For covered paid random items, South Korea's [Game Industry Promotion Act, Article 33(2)](https://www.law.go.kr/법령/게임산업진흥에관한법률/제33조) requires disclosure of item types and their supply probabilities. [Enforcement Decree Article 19-2](https://www.law.go.kr/법령/게임산업진흥에관한법률시행령/제19조의2) and [Annex 3-2, items 1(e)–(f)](https://www.law.go.kr/LSW/flDownload.do?gubun=&flSeq=162430869&bylClsCd=110201) cover changes in odds and guaranteed acquisition conditions. Disclose changing per-try odds, such as PRD or soft pity, and hard-pity guarantees accurately; a long-run average alone does not describe them. Recheck the current official rules before work proceeds. This is not legal advice.

## Report randomness changes

Give the simulation and baseline results above. End the report with one row per added or changed item, using the odds players actually see (or `Not displayed`). Use notes for the intended player experience and any distinction between the nominal and per-try rate.

| Item | Displayed rate | Method and parameters | Measured mean | Longest miss streak | Counter persistence | Notes |
| --- | --- | --- | --- | --- | --- | --- |
