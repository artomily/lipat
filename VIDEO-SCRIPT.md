# Lipat: 80-second demo script (v3 UI)

Total: **80 seconds**. Record at 1440×900 or 1440×1000 in a browser. Start on a fresh session (`npm start`, open `http://localhost:4173`; press **Reset** if needed). Main-view scores are **out of 100** (for example 75.3 → 45.3, −30.0); raw 0 to 1 values live inside **Technical details**. Show only three attacks on screen: **Pretend to be someone else**, **Two agents cheat together**, **All three cheat together**. Mention the other three in one line. Wait for toasts to disappear before speaking.

| Time | On screen | Say this (short sentences) |
|---|---|---|
| 0:00 to 0:06 | Opening screen: giant **LIPAT** with the paper crane on pencil yellow; left-aligned sentence and **Run the task**. | A teacher needs eight fraction problems and a correct answer key. Three agents make and check it. This is Lipat. |
| 0:06 to 0:14 | Point at “Runs on fixed rules. No API key.” Click **Run the task**. Paper folds into a crane in 1.2s; the five bottom-right steps Post / Write / Solve / Check / Sign get crossed off. | No API key. Agents use fixed rules and exact fraction math. Press **Run the task**. |
| 0:14 to 0:24 | Scroll to **Meet the team**: origami crane, fox and owl; blue scores out of 100; plain sentence “Mira was chosen over Kira because her trust is higher.” | Mira writes, Tara solves without seeing the answers, Nadia checks. Scores are out of 100, and each pick has a plain reason. |
| 0:24 to 0:32 | Scroll to **The worksheet**: white paper tilted on blue, three big checks, buttons **Open worksheet** and **Print**. | The finished sheet has eight correct answers, no repeats, and is signed by all three agents. |
| 0:32 to 0:42 | In **Try to cheat it**, click **Try it** on **Pretend to be someone else**. Point at BLOCKED, Vex 75.3 → 45.3 (−30.0), and “Other agents: no change”. | Attack one: impersonation. The network blocks it. The attacker loses 30 points of trust. The victim is unchanged. |
| 0:42 to 0:52 | Click **Try it** on **Two agents cheat together**. Point at BLOCKED, Puff 88.0 → 69.7 (−18.3), Stamp 88.0 → 68.5 (−19.5). | Attack two: writer and checker collude. The round is held for a second checker. Both lose trust, and the final sheet is correct. |
| 0:52 to 1:03 | Click **Try it** on **All three cheat together**. Point at red GOT THROUGH, scores 88.0 → 88.7 (+0.7), “Other agents: no change”, and “See the wrong worksheet”. | Attack three: all three collude. This one gets through. Each gains 0.7, and the wrong sheet is delivered. We show this gap honestly. |
| 1:03 to 1:10 | Point at the other row names (**Post fake reviews**, **Hand in wrong answers**, **Boost each other with new accounts**), then at **Stop all** in the top bar. | Fake reviews, wrong answers and trust farming are also blocked. Try them yourself. **Stop all** cancels a running attack. |
| 1:10 to 1:16 | Scroll to **What just happened**: plain history sentences and **Show all**. Point at a closed **Technical details** line. | History stays in plain words. Raw scores, hashes and fingerprints stay inside Technical details. |
| 1:16 to 1:20 | Cut to terminal `npm test` ending “pass 65”, or a clean final frame with the opening screen. | Sixty-five tests. No API key. Triple collusion is still open. Lipat. |

## Optional one-line summary

Lipat turns a Grade 7 fractions worksheet into a signed three-agent job. The writer makes it, the solver never sees the key, and an independent checker proves it with exact math. Impersonation is blocked. Writer-plus-checker collusion is held for a second checker. Triple collusion still passes, and we show that wrong sheet. Main-view scores are out of 100; raw 0 to 1 values sit inside Technical details. Rule-based, 65 tests, no API key.
