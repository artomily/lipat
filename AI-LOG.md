# AI log: Lipat

This log records what AI was actually used for while building Lipat, where it was wrong, and what changed or was rejected. The code, tests, UI and docs were written by an AI coding agent (**opencode / DeepSeek V4.1 Flash**) working under the owner's direction. An AI coordinator agent (Claude) coordinated the work, and a separate AI QA agent tested it independently. Only events that happened are listed. Entries were kept as work progressed; this file was finalised from the working notes and commit history.

## Timeline of real events

### 1. Start: 27 Dec 2026, 23:57 WIB

- Read the official Dumroo problem PDF. The PDF reader tool could not render the file, so `pdftotext` was used. The brief matched the official problem (profiles, discovery, teamwork, trust, human control, three attacks, bonus, one-pager + AI log).
- Chose the case (Grade 7 fractions worksheet, 8 problems) and the name **Lipat**. Decided on TypeScript, Node 24's direct TypeScript support, built-in `node:crypto` Ed25519, `node:http`, vanilla HTML/CSS/JS, with **no web framework and no runtime dependencies**, because the disk was nearly full and the owner must be able to explain the code in 15 minutes. Rejected Next.js/Tailwind/framer-motion despite the frontend skill defaults: they would add dependencies and build steps to a small offline UI.
- AI wrote the first core, plugin, CLI and tests. Before the first commit, actual issues fixed:
  - TypeScript union-narrowing errors on `DeliveryResult` after adding `DeliveryOutcome`; fixed by narrowing once and using small helpers.
  - A fraction-generator subtraction branch had an awkward swap that could produce negative or repeated prompts; rewritten to swap normalized fractions and avoid equal values.
  - The first orchestrator draft called the honest `plugin.check` a second time for the checker, ignoring a malicious checker hook; fixed to submit the behaviour's verdict once before the first commit.
  - A test asserted the solver's input contained no substring `answer`; it failed because the public instruction says “Write every answer…”. The public view was correct; the test was changed to check for JSON fields (`"answer"`, `"n"`) instead.
  - A test expected no trailing summary line in fake-review responses; adjusted the assertion rather than changing the response.

### 2. First working core: commit `badce69`, 28 Dec 00:09 WIB

- 32/32 of our own tests passed; typecheck clean; `npm run demo` and four attack commands ran (three attacks plus the then-passing writer + checker collusion variant).
- This was reported to an AI coordinator agent (Claude). **Our test suite was too weak**: the first version had serious gaps that only independent QA found.

### 3. Independent QA round 1 on `badce69`: 28 Dec 00:18 WIB

QA reproduced five findings against our passing build:

- **F1 (critical):** `registerAgent` accepted any existing `ownerId` without an owner signature; an attacker could plant an agent under a victim's owner, send invalid reviews, and the old review-ring penalty subtracted trust from the victim (0.785 → 0.285). Same-name lookalikes were not flagged.
- **F2 (critical):** three fresh accounts under three owners could check each other over 10 tasks and reach 0.859 trust, overtaking honest seeded agents.
- **F3 (high):** completion certificates were only signature-checked; fabricated certificates for real/nonexistent tasks, missing roles or the same agent in all roles passed, and stored certificates were live mutable references.
- **F4:** reviews required no permission.
- **F5:** Stop all did not cancel a running web attack; stopping an agent before it was hired ended as `failed` instead of `stopped`.

What changed in **`1f01930`** (00:29 WIB, 48 tests):

- Owner-signed membership proof bound to the exact agent key, name, skills and permissions; owner registration is required.
- Removed the spreading review-ring penalty. Only the signer of an invalid review is penalised; a different owner's fake review cannot lower the recipient's trust. (This changed fake-reviews: Lumen now loses 0.100 only from its own invalid self-review; sock puppets cost only themselves.)
- Added fingerprint display, name-collision flags (`identity.name_collision`, `identity.owner_name_collision`) and always show names with fingerprints in UI/CLI.
- Trust-bounded credit: checker prior trust factor, team and task-giver discounts, zero credit for zero-trust checkers, co-check apprenticeship (trainee agrees with trusted checker), classified seeds as demo-fixture roots of trust, documented cold-start limits.
- Certificates validated against the completed task ledger (owner, time, participants, roles, artifact hashes, verdict hash, worksheet hash), deep-frozen; seed certificates cannot use the public registration path.
- `review.give` permission enforced before review evaluation.
- Stop during task: stopped before hire → task `stopped` (no fallback to a lower-trust candidate); Stop all aborts a running attack via an AbortSignal.
- Hold rule: module comparator; if producer and solver disagree while a checker accepts, hold the round and call a second checker from another owner. Old writer + checker collusion became blocked; **triple collusion** was added as the honest gap that still passes.
- `network.ts` was split into `identity.ts`, `discovery.ts`, `contracts.ts`, `reviews.ts`, `control.ts`, and a thin `network.ts` facade.
- Demo got five bench candidates so every role has a real contest (2 eligible, missing permission, busy).
- Added fixed tests for QA probes 01 to 07 in `tests/probes.test.ts`, and checked that all 12 original QA behaviours passed. **All 48 of our tests passed again, but they still did not test the next three gaps.**

### 4. Independent QA round 2 on `1f01930`: 28 Dec 00:41 WIB

QA confirmed F1 to F5 fixed and found:

- **G1 (critical):** a zero-trust trainee that threw or returned a malformed verdict made every teacher task fail forever; the trainee stayed zero-trust, unpenalised and reselected. Main-role plugin errors also failed the whole task.
- **G2 (high):** work submissions were stored live. A solver object with a getter or a timer could change after signing, making the comparator and first honest checker see “correct” while the second honest checker saw “wrong”; the honest first checker was then penalised by the hold rule.
- **G3 (medium to high):** repetition discounts reset with fresh trainee keys or fresh task-owner keys. One mentor could mint unlimited trainees (~0.32 to 0.35 each); a trusted malicious checker plus fresh owners gained self-credit; 25 fresh task owners with the same honest team made trust grow harmonically.
- **L1 (honest limit, no feature needed):** a new key resets old demerits and can re-enter the trainee queue, though it inherits no positive trust; name collision is flagged.

What changed in **`c19c035`** (01:07 WIB, 55 tests):

- **G1:** trainee failures (throw, malformed verdict, async/hanging response treated as timeout) are caught inside `coCheckTrainee`, logged as `check.trainee_failed`, give zero credit, one demerit and a permanent trainee bar; `round.traineeCheckerId` is recorded before the check starts so the failed trainee is visible. The task completes on the mentor's verdict. Writer, solver and main checker errors are converted to `RoleFault`: logged as `agent.role_failed`, rejected outcome with credit 0, one demerit, excluded for the next round, and the task retries with a replacement; the next task still runs. Plugin error is isolated; the network never goes down.
- **G2:** `toPlain`/`deepFreeze` snapshot is taken once for message bodies in `send()` before signing and once for incoming envelopes in `deliver()`. The orchestrator now uses only the stored signed snapshots (`pSub.artifact`, `sSub.artifact`) for public view, comparator, first and second checkers, trainee and rendering. Evidence registration also snapshots once. Getter read count dropped from repeated reads to **1**; the honest first checker receives no demerit and is not framed in either the getter or timer test.
- **G3:** added a worker-history factor `0.75 ^ prior outcomes` (seeds not counted); first-time workers are capped by a 0.50 total vouch budget per checker owner; trainees get `× 0.25` credit, capped at 0.25 per trainee owner and 0.50 per mentor owner (separate from the worker vouch budget). Results: five alias trainees under one owner now get total credit 0.25 and score sum 0.14 (was ~3.9 and 1.61); six fresh trainees with fresh owners get total credit 0.50, max score 0.117 (was ~0.349); checker self-credit delta 1.53 (was 2.13); 25 fresh task owners give credit delta 1.42 and saturate (+0.013 from task 10 to 25), was 3.02 and +0.39.
- Added six fixed tests to `tests/probes.test.ts` for G1/G2/G3 and **ran them against `1f01930`**: all six fail there while the 12 older probe tests still pass. This was verified with a separate temporary clone.
- Own testing mistake admitted: our earlier “trainee credit bounded by mentor trust” test only checked one trainee's credit against mentor trust and passed while unlimited fresh trainees could each claim the same full credit. The new tests check totals across owners/mentors instead.
- Added `attack:trust-farming` as a CLI command, UI button and test. Fake-reviews wording was made explicit: Lumen loses trust only from its own invalid self-review; fake reviews sent by others cost only their signers and do not lower the target, deliberately preventing defamation.

### 5. UI, docs and screenshots

- UI written as plain HTML/CSS/JS with no external fonts/assets: warm paper/ink look, not a dark dashboard; sections in judge order (teacher task + run, crew + bench, discovery, worksheet, six attacks, timeline). Always-visible Stop all (and Resume all when relevant), reset, per-agent Stop/Resume. Responsive at 390 and 1440.
- Checked with headless Chromium via Playwright: no console/page errors; desktop 1440 and mobile 390 have no horizontal overflow; full flow (run → completed sheet → all six attacks → mobile run/attack) and interactions (stop mid-task, Stop all cancels trust-farming attack, reset) were exercised.
- Real tooling issues during UI verification: the globally installed Playwright package expected Chromium build 1228 while the cache had build 1255; used the cached headless-shell executable directly rather than downloading another browser. CSS smooth scrolling made an early screenshot script capture mid-scroll frames (looked like a sticky-header offset); the product uses `scroll-behavior: smooth` intentionally, but screenshot scripts now use instant scroll. A final screenshot script that scrolled to `<main>` clipped the hero eyebrow under the sticky header; fixed to scroll to document top for hero shots.
- Docs were missing when the demo first told readers to “see README”, reported honestly by an AI coordinator agent (Claude); README, ONE-PAGER.md, AI-LOG.md and VIDEO-SCRIPT.md were added afterwards. Internal notes/QA reports/probes stayed outside the repo.
- `out/` was already git-ignored and is not committed.

### 6. QA round 3 on `c19c035` (N-1, N-2, N-3, N-4, N-5) and round 4 on `ff703c3` (X1, X2, X3, X4, H1, D1)

Independent QA kept testing after our own suite went green. Real findings and fixes:

- **N-1 (critical):** a behavior returning an async-rejected Promise (trainee, main checker or producer) let Node exit 1 from an unhandled rejection after the task completed. Fix `bccc3d7`: `observeThenable` attaches a rejection handler in the same tick at every agent call site; no global `process.on('unhandledRejection')`. Separate-process tests verify exit 0 for direct and delayed rejections (fails on `c19c035`).
- **N-2 (high):** a malicious writer's unsupported prompt made an honest solver throw, and fault isolation blamed the solver. `ff703c3`: `plugin.validateAuthored` runs in the core on the frozen snapshot before solver/checker are hired; the writer is the producer fault. Probe-16 then showed writer 0.8952→0.7952, solver demerits 0, tasks complete.
- **N-3 (high design gap):** after the earlier caps, honest newcomers had no way in, and a global mentor voucher pool could be burned. First fix in `ff703c3`: removed shared pools; first accepted outcome capped at 0.50 per worker; trainee credit ×0.25 with a 0.25 cap per trainee owner; fair owner/trial ordering; deterministic newcomer exploration for unseeded rookies. QA round 4 then found the exploration slot itself was unsafe (X1 to X3), and the final `913d10e` restricts it to **one writer/solver seat in round 1** and demotes newcomer checkers to non-deciding shadows (no blame/demerit; credit only on matching the established checker). Current 20-task probe: honest newcomer writer/solver reach about 0.309, checker 0.132, never main checker; rooted agents stay 0.79 to 0.81.
- **N-4 (low):** rejected-first could bypass the old voucher cap. `ff703c3` keys the 0.50 cap on the first accepted outcome; test fails on `c19c035`.
- **N-5 (low hardening):** `toPlain` accepted `__proto__`. `ff703c3` rejects `__proto__`, `constructor`, `prototype` at any depth; test fails on `c19c035`.
- **QA round 4 findings on `ff703c3`:**
  - **X1 (critical):** three attacker rookies used exploration seats to fill writer, solver and checker together and pass a wrong key. `913d10e`: max one exploration seat per task, writer/solver only, round 1 only; checker role is never explored; any newcomer checker is a non-deciding shadow. Probe-21 on the fixed code: 4/4 tasks completed with correct audited sheets; bad writer's rounds are rejected and repaired.
  - **X2 (high):** a newcomer checker could falsely reject honest work and demote Mira/Kira. `913d10e`: shadow disagreement/error never rejects, blames or gives demerits; only matching the established checker earns quarter-credit. Probe-22B: Mira rises 0.8048→0.8101 with 0 demerits; 10/10 tasks one round.
  - **X3 (high):** alternating bad writer/solver rookies on rounds 1 to 3 failed 6/12 tasks. `913d10e`: exploration only round 1, one seat; failed rookie counted toward the 6-outcome trial limit; rounds 2/3 use established agents. Probe-22C: 12/12 completed, 0 failed.
  - **X4 (known limit, no new mechanism):** free identities can pre-register 30 rookies and take all 11 exploration seats (probe-22A), leaving 3 honest newcomers at 0; max attacker 0.2338 vs Nadia 0.7965. Documented in README and ONE-PAGER.
  - **H1 (known limit):** honest exploration newcomers rise then stall after 6 outcomes (~0.31 writer/solver, ~0.13 checker vs bench 0.65 to 0.71); a no-seed network still deadlocks at 0 credit. Documented.
  - **D1:** stale trust-farming report text was updated to the final rules (one round-1 writer/solver exploration seat, shadow checker never deciding, per-worker 0.50 first-accepted cap, 0.25 per newcomer owner, no shared pool).
- Tests in `tests/probes.test.ts` grew to 27 (64 total). Verified by running against old clones: six G1/G2/G3 tests fail on `1f01930`; six QA3/QA4 tests (N-1, N-2, N-3, N-4, N-5) fail on `c19c035`; three QA5 tests (X1/X2/X3) fail on `ff703c3`.
- Own testing mistakes that matter: the first trainee-credit test only compared one trainee to mentor trust and missed unlimited aliases; the first exploration rule incremented parity per role and let one seat be abused in later rounds; QA caught both. The fixes were validated by re-running QA probes 21 and 22 against the new code.

### 7. QA round 5 on `913d10e`: accepted; documentation-only limits

QA's final retest accepted the seeded core (`913d10e`) with no further mandatory core changes. What remained was documentation honesty, which we applied in the UI/README/ONE-PAGER/script commit (no core code changed after `913d10e`):

- **Seedless networks are unsafe and unsupported.** Probe-26: honest team completes 10/10 with all scores 0; with attacker agents named `AAA Writer/Solver/Checker`, zero-trust tie-break selects them and they pass a wrong sheet. The UI, server and CLI always use `createBaseNetwork()` with seeded roots; no seedless product mode exists. README and ONE-PAGER state this explicitly; unit tests build custom networks only for core rules.
- **Final numbers used everywhere:** X4 (30 attacker rookies vs 3 honest newcomers, 12 tasks): 11/11 exploration seats (producer 6, solver 5, checker 0) and 12/12 shadow seats taken by attackers; honest newcomers 0 seats, scores 0/0/0; attacker max 0.2338 vs Nadia 0.7965. H1 (20 tasks): writer 0.3094, solver 0.3095, checker 0.1324 vs seeded bench 0.6468 to 0.8143. Shadow factory (10/25/50 owners, 2N tasks): total credit 2.3202/5.8167/11.6442, max per alias 0.1246, zero main-checker picks, Nadia 0.7852. Blind-agree shadow probe max 0.1305, mathematical ceiling 0.1324.
- Added honest limit from probe-24: fresh failing identities can force a second round on each task (16/16 tasks still complete, 15 of them take 2 rounds ≈ 2× work); no wrong result and no honest demerit. Triple collusion by three established agents still passes.
- UI roots banner and credit explainer now carry the seedless warning and final limits; screenshots regenerated at 1440 and 390. Old provisional numbers (0.078/0.13, 5/5 main-checker newcomer, global vouch pools) were removed from README, ONE-PAGER, UI and video script.
- All tests (64 at that point; 65 after the generator test below), typecheck, demo and six attack commands were rerun on the final core; nothing was pushed or deployed.

### 8. Final polish: one-page, PDF, generator bug, short video script

- **One-page and PDF.** ONE-PAGER.md was cut to the requested one-page structure; finding codes, commit hashes and number series moved here and to README. ONE-PAGER.pdf was rendered as A4 from the same text with Chromium print-to-PDF and checked with `pdfinfo` (1 page, A4) and a page image; the smallest type is 9.5 to 10 pt.
- **Internal role names.** References to internal coordinator/QA names were replaced in README, ONE-PAGER and AI-LOG with “an AI coordinator agent (Claude)” and “a separate AI QA agent”. The code is still plainly credited to an AI coding agent under the owner's direction.
- **Generator defect found in a mobile screenshot.** The screenshot showed “Write 2/3 in lowest terms”, which was already simplest. Cause: the easy-prompt fallback when `p >= q` returned the constant `2/3`. Fixed only `src/plugins/fractions.ts` (`8f99900`): simplification is now always built as `(p*k)/(q*k)` with `p < q` and `k ∈ {2,3}`. Added a bulk test over 500 generated sheets checking every simplification prompt has a common factor > 1, every subtraction is non-negative, no duplicate prompt within a sheet, and mix 3/3/2 (65 tests total). No other core code was changed after `913d10e`.
- **Video script.** Rewritten to 80 seconds with short sentences for a non-native speaker, showing only impersonation, writer + checker collusion and triple collusion; the other attacks are mentioned briefly.
- **CODE-WALKTHROUGH.md** (Indonesian, max 2 pages) was added only to the external hackathon folder, not the repo.

### 9. UI v2 -> v3: design replacement, Archivo licence and AI-generated origami

- **v2 structural simplification (`1608022`).** The 11,445 px page was rebuilt around five sections (opening, team, worksheet, six attacks, history) with plain-language sentences and default-closed **Technical details**; scores moved to a 100-point main-view scale and attack panels showed only changed agents plus “Other agents: no change”. The owner approved the information architecture but rejected the visual style: the cream background, serif headings and brick-red accent looked AI-generated.
- **v3 visual direction (`834f667`, polished in `80a9f79`, merged locally to `main`).** A new `ui-v3` branch was started from `1608022`. The look was replaced by flat pencil yellow (`#FFC91F`), ink blue (`#1B35F0`), black (`#0E0E10`), white and pen red (`#FF3B1F`, only for “Got through” and wrong work): no cream, serif, gradients, soft shadows, glass, pills, rounded card rows, status dots, circled check icons, arrows on buttons or two-colour italic titles. The opening follows the `pembuka.png` composition: giant **LIPAT** aligned with the left copy line, a paper crane overlapping only the lower part of the letters, the five steps at bottom right, and the sentence “Three agents write, solve and check one worksheet. Trust has to be earned.” On **Run the task**, a 1.2 s paper -> half-folded sheet -> crane animation plays (skipped under `prefers-reduced-motion`). The worksheet section is full-bleed blue with a white A4 sheet tilted on it and three large checks; Try to cheat it is a black table-of-contents list whose row turns yellow on hover/focus; history is a plain white list.
- **Only `public/` changed.** `src/core` and all server/plugin code stayed untouched. Both Archivo and the artwork are embedded in `public/styles.css` and `public/app.js` so the existing server needs no new routes.
- **Archivo licence.** Archivo is the only typeface. The variable WOFF2 (width 62% to 125%, weight 100 to 900) is stored at `public/fonts/archivo-latin.woff2` with the SIL Open Font License 1.1 text at `public/fonts/OFL.txt`; the same font is used for headings, body, numbers and the printable HTML worksheet.
- **Origami artwork is AI-generated.** The five PNGs supplied for v3 (`bangau.png`, `rubah.png`, `hantu.png`, `kertas-setengah.png`, `pembuka.png`) were generated with AI. The four used in the UI (crane for Mira, fox for Tara, owl for Nadia, half-folded paper for the fold animation; `pembuka.png` served as the opening composition reference) were compressed with Chromium-compatible WebP to `public/images/*.webp`: 5 files, **226,072 bytes total** (< 900 KB), with a slight brightness lift so the paper reads white while keeping lines and folds. The print worksheet was restyled to black-and-white Archivo via `public/app.js` for preview, Open worksheet and Print; printing uses the same A4 layout and saves ink.
- **Five owner polish fixes.** (1) Crane lowered/shrunk and brightened so LIPAT stays readable at 1440 and 390; (2) L optically aligned with the copy/button left line (ink starts at 28 px desktop, 16 px mobile); (3) gray frame removed behind the tilted worksheet paper; (4) “Meet the team”, “The worksheet”, “Try to cheat it” and “What just happened” fit one line at 1440; (5) the black Run notification that covered CHECK/SIGN was removed and toasts moved to bottom centre. Contrast checks passed 4.5:1, primary controls and technical-details links are at least 44 px, keyboard focus is visible (black outline on yellow rows), Stop all is always visible, and there is no horizontal overflow at 1440 or 390.
- **Verification artifacts and docs.** Screenshots and a short Run capture are in the external `screenshots-v3/` folder; docs were updated afterwards without touching core: README screenshots and UI notes, `VIDEO-SCRIPT.md` button names and 100-point score wording, the second-task and `npm ci` README corrections, and a one-page v3-styled `ONE-PAGER.pdf` with the attack table on the 100-point scale. No push or deploy was done.
- **Final docs verification.** `npm test` 65/65 passed, `npm run typecheck` was clean, `npm run demo` completed, all six attack commands exited 0 with the unchanged reported outcomes, `ONE-PAGER.pdf` is one A4 page, and every README screenshot reference resolves. The local server stayed on port 4174.
- **Docs restructure.** The quick overview is in [README.md](README.md); the old engineering sections moved intact to [docs/ENGINEERING.md](docs/ENGINEERING.md); [ONE-PAGER.md](ONE-PAGER.md) and [VIDEO-SCRIPT.md](VIDEO-SCRIPT.md) remain linked there.
- **QA round 7 follow-up.** The last QA pass found four non-core items: cancelling an attack returned HTTP 409 (which Chromium logged as a console error), keyboard focus fell to BODY after Enter/Space on a Try it button, the video script claimed three untried attacks showed BLOCKED, and a few doc numbers/touch-target claims were out of step. Fixed by returning HTTP 200 with `{ ok: true, cancelled: true }` from the attack route when Stop all aborts (QA probe 07 updated), preserving `pendingFocusKey` so focus returns to the Try it button after the report renders, rewriting the video line to “Fake reviews, wrong answers and trust farming are also blocked. Try them yourself.”, removing brittle word-count and QA-round-count claims, and making the inline Attack worksheet link in Technical details 44 px tall. QA round 7 is the seventh independent QA round; README wording now matches.

## What AI was used for, and what was rejected

- **Used for:** architecture proposals, all source code and tests, attack fixtures, CLI, server, UI, docs, test runs, Playwright verification, screenshot generation, and the AI-generated origami artwork supplied for the approved v3 design.
- **Not used for:** correctness decisions (exact integer fraction arithmetic), live model calls (no API key was used, looked up, or committed), cryptographic primitives (Node's OpenSSL Ed25519/SHA-256 only).
- **Rejected during work:** a framework-heavy UI; the first cream/serif/brick-red visual style (rejected by the owner as looking AI-generated and replaced by the approved flat pencil/ink v3 design); storing stars in the trust score; spreading review penalties across an owner group; adding a second task type instead of choosing one type and testing it more deeply; treating seeded history as earned in-session trust; claiming triple collusion is solved; calling the optional AI note “AI agents” in the mode label.

## Remaining honest limits

- Triple collusion by three established agents still passes; a compromised trusted checker can approve colluding work.
- Seedless networks are unsafe and unsupported: no root means zero credit and zero-trust attackers can pass a wrong sheet via name tie-break. The demo always uses seeded roots.
- Free identities can monopolize finite newcomer seats (X4: 11/11 exploration + 12/12 shadow seats, honest newcomers 0), and fresh-owner shadow factories are bounded per alias (~0.1246 trust) rather than globally (X5: total credit 2.32/5.82/11.64 for 10/25/50 owners).
- Honest exploration newcomers stall after six outcomes at 0.3094 (writer), 0.3095 (solver), 0.1324 (checker) vs seeded bench 0.6468 to 0.8143 (H1).
- Fresh failing identities can force a second round on each task (~2× work); tasks still complete and honest agents are not penalised.
- A new key resets demerits/history without inheriting positive trust (L1); duplicate names are flagged with fingerprints but not prevented.
- No random selection (only deterministic newcomer seats), owner override, paid stake, personhood, persistent database, bootstrap ceremony or second task type.
- Optional AI adapter: teacher note only; tested with a local mock server, not against a live provider.
