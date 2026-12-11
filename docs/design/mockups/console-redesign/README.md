# Console redesign — mockups

**Canvas (Claude Design):** https://claude.ai/artifact/XyvYdizTLKqurJMFuh2fnN
**Plan it implements:** `docs/console-redesign-decisions.md` (§11 step 2), grounded in `docs/SPEC.md` §4.4 / §9 / §12 and `apps/web/DESIGN.md`.

The `project/` folder is the canvas's source, one `.dc.html` per artboard, so the mockups are versioned with the code. Edit the canvas, or edit these files and republish; either way keep the two in step.

| Artboard | Shows | Decisions doc |
|---|---|---|
| `Main.dc.html` | The whole Console at 1360 px, interactive: floor + tolerance sliders drive the track and re-run a seeded mini-simulation; pause, guardrails popover, feed filters and row expansion work | §3, §4, §5, §6, §7 |
| `Instrument.dc.html` | The control instrument alone, numbered callouts | §5 |
| `RehearsalA.dc.html` | Ghost chat **beside** the traces | §6.1 option A |
| `RehearsalB.dc.html` | Ghost chat **replaces the queue** while a ghost is selected | §6.1 option B |
| `FeedRows.dc.html` | Status-chip vocabulary, collapsed and expanded conversation rows, filters | §7 |
| `States.dc.html` | Zero deals · empty feed · paused · firmest · flagged product · negative kept | §8 |
| `ProductMap.dc.html` | The five parts, one shopper turn, money zones and invariants — where the Console sits | PRODUCT.md §4, SPEC §5.1 |

Every dollar figure is illustrative and follows SPEC §6's worked arithmetic for Trail Runner 2 (list $149 · cost $78 · floor $98 at 25 %). Replace with the seed-42 Gym output before anything is screenshotted (DEMO.md's standing rule).

Assets: the Trailhead mark (`docs/design/brand/trailhead-mark-bone.svg`) and Satoshi (`apps/web/public/fonts/satoshi-variable.woff2`) are uploaded to the canvas; Fredoka loads from Google Fonts.
