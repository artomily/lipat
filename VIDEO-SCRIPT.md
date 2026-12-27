# Lipat — 80-second demo script

Total: **80 seconds**. Narration: **about 160 words**. Record at 1440×900 or 1440×1000 in a browser. Start on a fresh session (`npm start`, open `http://localhost:4173`, press Reset session). Show only three attacks on screen: Impersonation, Writer + checker, Triple collusion. Mention the others in one line. Wait for pop-up messages to disappear before speaking.

| Time | On screen | Say this (short sentences) |
|---|---|---|
| 0:00–0:07 | Hero: “A worksheet worth trusting.” | A teacher needs eight fraction problems and a correct answer key. Three agents make and check it. This is Lipat. |
| 0:07–0:15 | Point at the mode card. Click **Run the task**. Step bar moves to signed. | No API key. Agents use fixed rules and exact fraction math. Press Run the task. |
| 0:15–0:25 | Scroll to **Crew** briefly (show fingerprints), then **Discovery** (winner and losers). | Writer, solver and checker sign contracts. Discovery shows who was picked and why. The solver never sees the key. |
| 0:25–0:33 | In **Attacks**, click **Run attack** on Impersonation. Point at Vex −0.300 and Mira unchanged. | Attack one: impersonation. The network rejects it. The attacker loses 0.300 trust. The victim is safe. |
| 0:33–0:43 | Click **Run attack** on **Writer + checker**. Point at “held for a second checker”, Puff and Stamp losses. | Attack two: writer and checker collude. The core holds the round for a second checker. Both lose trust. The final sheet is correct. |
| 0:43–0:52 | Click **Run attack** on **Triple collusion**. Point at the red “Attack passed — honest failure” banner and +0.007 rows. | Attack three: all three collude. This one passes. A wrong sheet is delivered. We report this gap. |
| 0:52–0:59 | Scroll the other attack cards. Point at the **Stop all** button at the top. | Fake reviews, bad work and trust farming are also blocked. Stop all cancels a running attack. |
| 0:59–1:07 | Scroll to **Timeline**. Point at actor fingerprint and “Why” lines. | Trust comes only from verified work. Every action has a reason on the timeline. |
| 1:07–1:14 | Quick shot of the roots banner on **Crew**. | Seedless networks are unsafe, so we always use seeded roots. Newcomers stay below honest agents. |
| 1:14–1:20 | Cut to terminal `npm test` ending “pass 65”, or a clean final frame. | Sixty-five tests. No API key. Triple collusion is still open. Lipat. |

## Optional one-line summary

Lipat turns a Grade 7 fractions worksheet into a signed three-agent job. The writer makes it, the solver never sees the key, and an independent checker proves it with exact math. Impersonation is blocked. Writer-plus-checker collusion is held for a second checker. Triple collusion still passes, and we show that wrong sheet. Rule-based, 65 tests, no API key.
