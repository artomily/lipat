# Lipat — 90-second demo script

Target length: **88 seconds** (1:28). Record at 1440×900 or 1440×1000 in a browser, plus one terminal shot. No API key, no login. Start on a fresh session (`npm start`, open `http://localhost:4173`, press Reset session). Wait for toasts to clear before speaking over a still.

| Time | Picture (what to do on screen) | Voiceover (say this) |
|---|---|---|
| 0:00–0:06 | Hero: “A worksheet worth trusting.” Cursor lingers on the paper sheet. | “A teacher needs eight fraction problems and a correct answer key. Three agents have to make it and earn trust.” |
| 0:06–0:10 | Point at the mode card: **Rule-based agents · no API key**. | “No API key, no model: rule-based agents and exact arithmetic.” |
| 0:10–0:19 | Click **Run the task**. The hero sheet steps through Post → Write → Solve → Check → Sign. Pause briefly on the signed state. | “The teacher posts the task. Discovery rates skill, permission, trust and availability; the winner and every loser are kept on record.” |
| 0:19–0:28 | Scroll to **The crew**. Show Mira 80.5, Tara 77.8, Nadia 77.8, then the bench: Kira/Bima/Citra eligible, Nabil missing permission, Sari busy. Briefly show the roots banner. | “Three agents do the work, each name with a key fingerprint. Seeded history is clearly marked as a demo fixture — the roots of trust, not live work.” |
| 0:28–0:37 | Scroll to **The worksheet**. Show the printable preview and meta: checker, evidence, hashes, “Rule-based note · no model called”. | “The solver never sees the key. The independent checker verifies every answer exactly, checks duplicates and difficulty, and signs the evidence.” |
| 0:37–0:44 | Scroll to **Red team**. Click **Run attack** on Impersonation. Point at Vex −0.300, Mira unchanged. | “Impersonation: Vex signs as Mira and loses 0.300 trust. Mira is untouched.” |
| 0:44–0:51 | Click **Run attack** on Fake reviews. Point at “0 fake reviews counted” and Lumen −0.100. | “Fake reviews: none count. Sock puppets cost only their senders. Lumen loses 0.100 only from its own invalid self-review.” |
| 0:51–0:59 | Click **Run attack** on Bad work. Point at Drift −0.202 and “final worksheet correct”. | “Bad work: the top-trust solver returns one subtle near-miss. The checker catches it, cuts Drift's trust, and the reassigned sheet passes an exact audit.” |
| 0:59–1:10 | Click **Run attack** on **Writer + checker**. Point at the hold line and second checker Nadia. Then click **Triple collusion**. Point at the orange “Attack passed — honest failure” banner and +0.007 rows. | “Writer-plus-checker collusion is held for a second checker and blocked. When all three agree on the same wrong answer, it passes — a wrong sheet is delivered. We report that gap.” |
| 1:10–1:17 | Click **Run attack** on **Trust farming**. Wait for the report: 10/10 ring tasks, credit 0.000, honest roots gain. | “Trust farming: fresh accounts checking each other finish ten tasks and earn zero credit. Caps and checker-bounded trust stop the ring.” |
| 1:17–1:22 | Scroll to **Timeline**, show fingerprint-labelled actors and “Why” lines. Move cursor to the always-visible **Stop all** button. | “Every move and its reason is on the timeline. Stop works mid-task, and Stop all cancels a running attack.” |
| 1:22–1:28 | Cut: terminal `npm test` ending “pass 64”, or a clean final frame of the one-pager. | “Sixty-four tests, no API key. Triple collusion remains an honest limit. Lipat.” |

## One-line fallback (text-only, 90-second pitch)

“Lipat turns a teacher's fractions worksheet into a signed three-agent job: a writer makes it, a solver never sees the key, an independent checker proves it exactly. Impersonation, fake reviews and bad work are blocked; writer-plus-checker collusion is caught by a second-checker hold rule; trust farming is stopped by checker-bounded credit and caps. All three colluding still passes, and we show that wrong worksheet instead of hiding it. Rule-based, 64 tests, no API key.”
