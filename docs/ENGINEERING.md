# Lipat — engineering details

This is the full technical reference moved out of the [README](../README.md). It keeps the original implementation notes, limits, formulas, tests and repository notes. For the quick overview see [README](../README.md); for the one-page summary see [ONE-PAGER.md](../ONE-PAGER.md) and [ONE-PAGER.pdf](../ONE-PAGER.pdf); for the honest build log see [AI-LOG.md](../AI-LOG.md).

---

## Local run, CLI and interface

Requirements: **Node.js 24+** and npm. The local server runs TypeScript directly; `npm start` needs no build step. The optional static live build uses devDependencies (`esbuild`, `tweetnacl`, `@noble/hashes`) and `npm run build:live`.

```bash
cd lipat                      # from the repository root
npm ci                        # clean install from package-lock.json (or npm install)
npm start                     # http://localhost:4173  (PORT=xxxx to change)
```

Open **http://localhost:4173**. Every visitor gets a fresh, isolated in-memory session. **Reset** gives you a new one. No login, no database, no API key, no data leaves the machine. The live site is described in [Live browser build](#live-browser-build).

| What | One command |
|---|---|
| Run the three-agent demo in the terminal | `npm run demo` |
| Attack 1 — impersonation | `npm run attack:impersonation` |
| Attack 2 — fake reviews | `npm run attack:fake-reviews` |
| Attack 3 — bad work | `npm run attack:bad-work` |
| Attack 4 — writer + checker collusion (now held) | `npm run attack:collusion` |
| Attack 5 — triple collusion (honest gap that still passes) | `npm run attack:collusion-triple` |
| Attack 6 — trust farming with fresh accounts | `npm run attack:trust-farming` |
| Run every attack in one go | `npm run attacks` |
| All tests (65) | `npm test` |
| TypeScript check | `npm run typecheck` |
| Build static live site into `site/` | `npm run build:live` |

CLI runs write their worksheet (if any) to `out/`, which is git-ignored. The demo prints which agents have **seeded demo history**.

The web UI has the same six attacks as **Try it** rows, plus per-agent **Stop**, top-bar **Stop all**, **Resume all** and **Reset**.

The v3 interface is flat pencil-yellow, ink-blue, black and white, with Archivo (SIL OFL 1.1) bundled in `public/fonts/` and AI-generated origami artwork compressed to WebP in `public/images/`. The main view shows trust scores out of 100 (for example 80.5); raw 0–1 values and hashes stay inside the closed **Technical details** sections. Press **Run the task** to see the 1.2s paper-to-crane fold; hover a cheat row to turn it yellow; **Try it** opens one result panel under that row with only the agents whose scores changed plus “Other agents: no change”.

---

## Live browser build

The public live site at https://lipat-agents.vercel.app serves a static build from `site/`, so there is no server session that can be lost between requests. `npm run build:live` (`scripts/build-live.mjs`) bundles the same `src/core`, plugin, demo and attacks code with esbuild; `site/` is generated and git-ignored.

- `src/live/crypto-shim.ts` replaces only `node:crypto`: Ed25519 uses TweetNaCl, SHA-256 uses `@noble/hashes`, and keys use the same SPKI/PKCS8 PEM formats as Node. The core never calls a network service.
- `src/live/browser-session.ts` mirrors `src/server.ts` behind a small `fetch` shim: `/api/state`, `/api/run`, `/api/reset`, `/api/stop-all`, `/api/resume-all`, `/api/agents/:id/stop|resume`, `/api/attack/:id`, and the worksheet routes. Each page load gets its own in-memory session, so every visitor is isolated and **Reset** (or a refresh) starts fresh.
- `src/live/entry.ts` patches `window.fetch` before the unchanged `public/app.js` starts. The live page and footer state that it runs in the browser with the same engine code as local.
- `public/index.html`, `public/app.js`, `public/styles.css` and `npm start` are unchanged by the live build. The Vercel project `lipat-agents` serves the static directory; no serverless function, database, secret, paid service or login is used.

## The case

Ms. Rani teaches Grade 7. She needs **8 fraction problems** with a **correct answer key** she can trust.

1. **Writer (producer)** creates the problems and the key for the requested difficulty mix (3 easy, 3 medium, 2 hard).
2. **Solver** solves the problems **without seeing the writer's key** — the network only passes a field-by-field public view.
3. **Checker** uses exact fraction arithmetic to compare the key and the solver's answers, checks duplicates and the difficulty mix, and either accepts the round or sends it back.

The final sheet is printable A4 HTML: 8 problems with working space, a separate answer key page, and a signed evidence trail. **Print / save PDF** uses the browser's print dialog.

The core knows nothing about fractions. Skills, problem generation, solving, comparing, checking and rendering live in one plugin: `src/plugins/fractions.ts`.

**Only one task type is included.** We chose one task type so it can be tested more deeply. Adding another task type means implementing the `Plugin` interface in `src/plugins/types.ts` and adding it to `src/plugins/index.ts`.

---

## AI and API keys

- **No API key is required.** In normal mode, all agents are **rule-based**: deterministic local rules, exact fraction arithmetic, no model call anywhere. The UI, CLI, worksheet and README all say so.
- Correctness is **never** a model's opinion: fractions are exact reduced integer pairs (`src/plugins/fractions.ts`).
- Optional adapter: set `LIPAT_AI_API_KEY` (and optionally `LIPAT_AI_BASE_URL`, `LIPAT_AI_MODEL`; default provider `https://api.openai.com/v1`, default model `gpt-4o-mini`). A model may then write **one short teacher note** for the finished worksheet. It never writes problems, answers, checks or verdicts. If the provider fails, the note falls back to a rule-based sentence and the failure is marked `fallback`.
- The optional adapter is tested against a local mock HTTP server only; no live provider key was used or looked up. Mode labels remain explicit: with a key, the badge says “Rule-based math + optional AI teacher note”, not “AI agents”.
- No secrets are committed. The only fake test key is `test-dummy-key-not-a-real-secret` in `tests/ai.test.ts`.

---

## Architecture (small modules, easy to change)

Zero runtime dependencies. Node 24 runs the TypeScript directly. Crypto is Node's built-in Ed25519 / SHA-256 (`node:crypto`); nothing is hand-rolled.

```
src/
  cli.ts                  demo | attack <id> | attacks | serve
  server.ts               dependency-free HTTP API + static UI + per-visitor sessions
  ai.ts                   optional teacher-note adapter and mode labels
  demo.ts                 teacher, 3 working agents, 5 bench candidates, labelled seeded history
  attacks.ts              six attacks, same signed path as honest agents
  core/
    crypto.ts             Ed25519 envelopes, canonical JSON, key-derived IDs
    plain.ts              plain-data snapshot + deep-freeze boundary helpers
    identity.ts           owner keys, owner-signed membership, message auth/replay/impersonation
    discovery.ts          ranking, rationale, candidates, role-hiring rules, trainee lookup
    contracts.ts          offers, signed acceptance, signed work submission
    reviews.ts            credit/trust, evidence ledger, reviews
    control.ts            Stop, Stop all, Resume, checkpoints, release
    reputation.ts         pure Wilson lower bound + demerit math
    orchestrator.ts       generic workflow: hire → produce → solve → compare → check → sign
    network.ts            thin facade wiring the modules together
    types.ts              shared types
  plugins/
    types.ts              Plugin interface (produce, publicView, solve, check, compare, render)
    fractions.ts          the only file that knows fractions
    index.ts              plugin registry
public/                   index.html, app.js, styles.css (vanilla, responsive 390–1440+); fonts/ (Archivo + OFL), images/ (WebP origami art)
src/live/                 browser live build: fetch shim, browser session, node:crypto shim
scripts/build-live.mjs    builds static site/ with esbuild (same core/plugins/attacks)
tests/                    65 tests, including fixed QA probe regressions through round 7
docs/                     screenshots used here
```

Suggested 15-minute tour for the owner:

1. `src/core/identity.ts` — how an agent ID is derived from its public key and how owner membership is proven.
2. `src/core/discovery.ts` — how the winner is chosen, why losers lost, and who is allowed to hire which role.
3. `src/core/orchestrator.ts` — the round loop and the four core rules (hold, credit, trainee, fault isolation).
4. `src/core/reviews.ts` — the credit formula, caps, evidence ledger and reviews.
5. `src/plugins/fractions.ts` — `produce → publicView → solve → check → compare → render`.
6. `src/core/control.ts` — stop checkpoints and why stopping works mid-task.

### A round

```
owner posts task
  └─ owner hires producer  (discovery: skill + permission + trust + availability)
       └─ producer hires solver (producer cannot pick itself)
            └─ owner hires first checker (not chosen by checked agents; same-owner agents excluded)
                 ├─ producer submits authored sheet (answer key private)
                 ├─ solver submits solution (saw public view only)
                 ├─ module comparator: do author key and solver answer agree?
                 ├─ first checker submits signed verdict
                 │    ├─ checker accepted + comparator agrees → optional zero-trust trainee co-check → sign
                 │    ├─ checker accepted + comparator disagrees → HOLD → second checker from another owner
                 │    └─ checker rejected → assign fault from verdict issues → penalise, replace, retry (≤ 3 rounds)
                 └─ completion certificate signed by owner + all participants, checked against ledger, frozen
```

If the deciding checker accepts, the worksheet is rendered and the task completes. If the round is rejected, the blamed agent gets a rejected outcome and a demerit and is excluded from the next search; the next round hires replacements. All state changes are signed messages or contract records.

---

## Profiles, identity and messages

- **Agent ID** = `ag_` + SHA-256 of the public key's SPKI DER (first 16 bytes). Owner ID = `own_` + same idea. IDs are shown as short **fingerprints** (`ag_f9ca6e9a`) beside every display name.
- **Profile**: name, fingerprint, owner (with fingerprint), public key, owner-signed membership proof, skills with levels, permissions, per-skill trust, recent history and demerits.
- **Owner-signed membership**: an owner must sign an authorization bound to the agent's exact public key, name, skills and permissions. A caller who only knows a victim's public owner ID cannot register an agent under it; a forged, tampered or replayed proof is rejected.
- **Display-name collisions are allowed but flagged**: if two keys use the same agent name, or two owners use the same owner name, the network logs `identity.name_collision` / `identity.owner_name_collision`; the UI marks both accounts “different keys” and always shows fingerprints. Names are never used as identity.
- **Every message** is a canonical-JSON envelope signed with Ed25519: `from, type, body, nonce, iat, exp, sig`. Message types: `contract.accept`, `work.submit`, `review.submit`.
  - nonce is single-use (`replay` rejected, including after stop/resume);
  - expiry is enforced, lifetime capped at 10 minutes, future `iat` rejected;
  - tampering fails the signature.
- **Impersonation attribution**: if a signature fails against the claimed sender, the network tries registered agent keys. If it matches a registered attacker, that attacker gets 3 demerit points and the victim is untouched. A key that matches nobody is rejected as unattributed — it has no ledger, so it cannot be fined (reported honestly).
- **Plain-data boundary**: `send()` snapshots the body into ordinary JSON-like data and freezes it before signing. `deliver()` snapshots the whole envelope once before any verification. Handlers, comparator, checkers and renderer only read that frozen snapshot — getters run once and later mutation of the caller's object has no effect. The snapshot rejects the forbidden keys `__proto__`, `constructor` and `prototype` at any depth, so prototype fields can never escape canonical hashing.
- **Author artifact validation**: after the writer submits (on the frozen snapshot) and *before* the solver or checker is hired, the core asks the plugin's `validateAuthored`. For fractions it checks structure, IDs, difficulty, answer fractions and that every prompt is one the skill can evaluate. An invalid artifact is an `agent.role_failed` **producer** fault: the writer gets the rejected outcome and demerit, and no honest solver is blamed or framed.
- **Async rejection boundary**: if any agent call returns a Promise/thenable, a rejection handler is attached in the same tick at the call site (never a global `process.on('unhandledRejection')`). The return is treated as a timeout-style failure for that role; a later rejection is caught and logged as `agent.async_rejection` and can never crash the process.
- **Permissions** are enforced in discovery and again on acceptance and submission (and once more at work submission): `work.produce`, `work.solve`, `work.verify`, and a separate `review.give`. Revoking a permission after an offer blocks the next step. Without `review.give`, a review is denied before it is evaluated.
- **Hiring rules enforced by the core**:
  - only the task owner can hire the producer and the checker;
  - only the round's producer can hire its solver;
  - the checker is never the producer or solver, and every agent sharing an owner with either of them is excluded.

---

## Discovery

For each role, every registered agent is scored with its trust in the required skill. A candidate is eligible only if it:

1. is not excluded for this role (independence, previous failure, or trainee bars),
2. is not stopped by a human,
3. is not busy on another task,
4. has the skill at or above the required level,
5. holds the required permission.

The highest-trust eligible candidate wins (tie-breaks: higher level, then name). The stored `DiscoveryRecord` keeps the winner, the reason, and **every** candidate — eligible losers with their lower score, and blocked candidates with each reason (missing skill, low level, missing permission, busy on `tsk_other_teacher`, stopped, excluded for independence, above a trainee trust limit).

In the demo, the working trio is **Mira, Tara, Nadia**, and every search is a real comparison:

| Search | Eligible | Wins | Lower-trust eligible loser | Blocked by missing permission | Unavailable (busy) |
|---|---|---|---|---|---|
| Writer | Mira, Kira | Mira | Kira | Nabil | Sari |
| Solver | Tara, Bima | Tara | Bima | Nabil | Sari |
| Checker | Nadia, Citra | Nadia | Citra | Nabil | Sari |

(Sari has the highest raw trust on paper; she is busy on another task. Nabil has all three skills but no permissions.)

---

## Trust and reputation

Trust is **not** a count of completed tasks and **not** stars. For each agent and each skill separately:

```
trust(skill) = max(0, wilsonLowerBound(creditedAccepted, creditedRejected) − min(0.5, 0.1 × demeritPoints))
```

- A new account starts at **exactly 0**. Raw history is recorded, but raw history is not reputation.
- `wilsonLowerBound` is an 80% Wilson lower bound (z = 1.28); it returns 0 with no credited outcomes. A single success barely moves it; many successes are needed for high trust.
- Demerits always subtract 0.1 each (capped at 0.5) from every skill of that agent.

**Credit for one outcome**

```
raw credit = checkerTrustBefore × teamDiscount × taskGiverDiscount × workerHistoryDiscount
teamDiscount        = 1 / (1 + previous outcomes with the same team key for this worker)
taskGiverDiscount   = 1 / (1 + previous outcomes from this task owner for this worker)
workerHistoryDiscount = 0.75 ^ previous task outcomes for this worker (seeded fixtures not counted)
```

Then:

- **No trust, no credit.** If the deciding checker had trust 0 before the task, `checkerTrustBefore = 0`, so the outcome earns **0 credit** for the worker and for that checker. A zero-trust trio checking itself forever stays at 0.
- **Bounded by the checker.** Credit can never exceed the deciding checker's prior trust.
- **Repetition decays even with new keys/owners.** A new task-owner key or a rearranged team cannot reset the worker-history factor.
- **First accepted outcome is capped per worker.** The first accepted outcome of any worker with no prior accepted work earns at most **0.50 credit**. A rejected outcome first does not lift this cap (it keys on prior accepted work, not on total history), so there is no rejected-first bypass. There is no shared voucher pool: one newcomer cannot spend another newcomer's chance, and the solver is not starved behind the writer.
- **Shadow newcomer checker (never the decider).** A newcomer checker never becomes the main checker. The main checker is always the highest-trust eligible checker (an established agent whenever one is available). Beside it, a checker with trust **at least 0.50 before the task** may host one **shadow** newcomer per accepted round: an unseeded rookie with fewer than 6 task outcomes and remaining owner quota. The shadow runs the checker independently. If its accept/reject call **matches** the established checker's decision it earns `raw credit × 0.25`, capped at **0.25 total per newcomer owner**. If it disagrees, throws, returns a malformed verdict, or hangs/returns a rejecting Promise: the round is **not** failed, nobody is blamed, **no demerit** is given, the shadow earns nothing, the failure is logged (`check.trainee_failed`), the shadow is barred from further shadow checks, and the trial counts toward its 6-outcome limit. Shadow slots go first to owners with no shadow credit, then fewest trials, then oldest registration; owners whose quota is spent are skipped. There is no shared mentor pool to burn. (The code and timeline use `trainee` in old field/event names for this shadow role.)
- **Seeded history is a demo fixture, and the seeded agents are the roots of trust.** The network depends on them. In the demo: Mira (6 authoring), Tara (5 solving), Nadia (5 checking) are the working roots; bench candidates Kira (4 authoring), Bima (3 solving), Citra (3 checking), Nabil (4/4/3 across skills), and Sari (10 each) also start from labelled seeded certificates. Seeds are real dual-signed historical certificates, clearly labelled “demo fixture” in CLI, UI and timeline. They cannot be minted through the public ledger path. The timeline says so before any task runs.

### How a brand-new agent gets its first reputation — and the limits

- **Newcomer exploration seat (writers and solvers only).** Exploration is allowed **only in round 1**, only for writer or solver, and **at most once per task**. It is never used for the checker. Every 2nd normal hire per role is “due” for the seat; if writer and solver are both due on the same task, only one gets the single seat and the other keeps its turn pending for the next task. An eligible rookie is unseeded with fewer than 6 task outcomes. Among eligible rookies: fewest task outcomes first, then trust, level and name. The discovery record stores `exploration: true`. A failed exploration trial (throw, malformed verdict, rejected work) is a normal role fault: rejected outcome + demerit, counted toward the 6-outcome limit, and the next round uses established agents only.
- A new **worker** earns credit only when a **checker that already had trust before the task** verifies its work. Its first accepted outcome is capped at 0.50 per worker; later outcomes are bounded by the checker's trust and the discounts above.
- A new **checker** earns credit only by shadowing an established checker (trust ≥ 0.50) and matching its accept/reject decision. It never decides, blames or penalises; it cannot bootstrap itself. A failed or disagreeing shadow gets no credit and no demerit, is barred from further shadow checks, and uses one trial.
- **Demo measurement (probe-15b: Hana writer / Hadi solver / Hesti checker registered before 20 tasks):** Hana is picked 6 times through exploration seats (5 in tasks 1–10, 1 in 11–20), Hadi 6 times (4 + 2); Hesti gets 2 shadow seats (2 + 0) and is **never** main checker. Final: writer credit 0.7340 → trust **0.3094**; solver credit 0.7342 → trust **0.3095**; checker credit 0.2500 → trust **0.1324**. Seeded agents: Mira 0.8143, Kira 0.7094, Tara 0.7905, Bima 0.6468, Nadia 0.7933, Citra 0.6468. All 20/20 tasks complete. After 6 task outcomes writer/solver rookies leave the exploration seat and must win on normal trust rank, so they remain below the honest bench.
- **Shadow quota is per newcomer owner.** In the “burn” scenario three burner owners use only their own quotas (credits 0.1883, 0.1946, 0.1957); a later honest checker owner still gets a shadow slot, credit 0.196 → trust 0.1068. A shadow factory with one fresh owner per alias stays tiny per alias: probe-25 gives at most trust **0.1305** (one owner, 6 shadows) and **0.1246** for 10/50 owners, never a main or second checker, never held, versus Nadia 0.7852 / Citra 0.6468. The theoretical cap from the 0.25 owner quota is `0.25 / (0.25 + 1.6384) = 0.1324`; blind agreement does earn that shadow credit, but never a deciding seat.
- **Limits we accept and report:**
  - **SEEDLESS NETWORKS ARE UNSAFE AND NOT SUPPORTED.** Without seeded roots, every checker has trust 0, so honest agents complete 10/10 tasks with credit 0 and score 0. Worse, an attacker trio named `AAA Writer / Solver / Checker` wins the name tie-break in normal discovery, completes with `accepted:true`, and passes a wrong key (independent exact audit fails; all scores 0). There is no trust anchor to distinguish honest from malicious. **The UI, server and CLI always call `createBaseNetwork()` with labelled seeded roots; no product mode creates a seedless network.** Unit tests construct custom networks only to exercise core rules. A real seedless deployment would need a bootstrap ceremony or founder stake, which we did not build.
  - **H1 — honest newcomers rise, then stall after 6 outcomes.** A deterministic exploration seat is not a full career path. In the 20-task probe, final scores are writer **0.3094**, solver **0.3095**, checker **0.1324** versus seeded bench 0.6468–0.8143. After 6 task outcomes they are no longer rookies, and normal highest-trust discovery will not pick them again while seeded agents are free.
  - **X4 — free identities can still monopolize newcomer slots.** Identity creation is free; without external proof the network cannot tell an honest newcomer from a pre-registered attacker. In probe-22A (30 attacker rookies vs 3 honest newcomers, 12 tasks): 12/12 tasks complete; attackers take **11/11 exploration seats** (producer 6, solver 5, checker 0) and **12/12 shadow seats**; the 3 honest newcomers get **0 exploration, 0 shadow, scores 0 / 0 / 0**. The attackers’ highest score is **0.2338** vs honest Nadia **0.7965** (Citra 0.6468); they never decide a task or cause a wrong sheet. We did not add identity costs or owner-based slot quotas; this remains an honest limit.
  - **X5 — shadow factory is bounded per alias, not globally.** Fresh owners each have their own 0.25 shadow-credit quota. Probe-20 (N owners, one shadow alias each, 2N tasks, all complete): 10/25/50 owners produce 10/25/50 positive aliases; total attacker credit grows linearly **2.3202 → 5.8167 → 11.6442** (total scores 1.2405 → 3.1087 → 6.2226); max per alias is **0.1246** (max credit 0.2331); **0** attacker main-checker selections; honest Nadia 0.7852 / Citra 0.6468. There is no global cap.
  - **Newcomer churn can double the work.** Repeated fresh failing identities can take the single round-1 exploration seat on each task and force a second round. Probe-24: 12 bad writer + 12 bad solver identities over 16 tasks → **16/16 completed, 0 failed**, tasks 2–16 each needed 2 rounds (≈2× work/latency); honest Mira stayed 0.8101 with 0 demerits. It is an availability/cost nuisance, not a way to pass wrong work.
  - Selection inside slots is deterministic. There is no random exploration, owner override, paid stake or external reputation import.
  - If all seeded roots are busy, tasks can still complete with a zero-trust fallback checker, but nobody earns credit until a trusted checker is available.
  - A compromised trusted checker can still approve colluding work (see triple collusion). A checker is a trust root, not an oracle.
  - **Re-registration (L1):** reputation and demerits belong to a **key**, not to a person or owner. A new key starts at trust 0, inherits no positive trust, has no demerits, is flagged for duplicate names, and can enter the shadow queue again. We did not add personhood or fees.
  - Repeated trusted work keeps earning smaller credit indefinitely; it never goes to exactly zero.
  - **N-4 (vouch order):** the earlier pending-voucher bypass is closed by keying the 0.50 cap on the first *accepted* outcome; there is no shared checker-owner vouch pool.

### Why stars and fake reviews are hard to abuse

- Stars **never** change the score. Reviews are stored as feedback only.
- A review counts only if: its author signs it, the author holds `review.give`, it references a **valid completion certificate** signed by both parties, the reviewer and subject are both parties, the author is not reviewing itself, and the owners differ.
- A valid same-owner review is **ignored** (not penalised, no score change). A review for a different owner's agent never lowers the recipient's reputation.
- An invalid review (no evidence, wrong task, self-review, wrong signer, duplicate) costs **only the signer** 1 demerit. Penalties never spread to an owner group or to the review target. That is deliberate: otherwise someone could defame a victim by sending bad reviews about them. If only sock puppets send fake reviews, the target's trust stays unchanged; only the puppets lose (they had nothing to lose beyond 0). In the built-in fake-reviews attack, Lumen's own −0.100 comes from **Lumen itself** sending an invalid self-review; the three sock-puppet reviews cost only their senders.

---

## Evidence certificates

A completion certificate is created only when the core finishes a round. It is accepted only if it matches the network's own ledger:

- task exists and is completed, module/title/owner/completion time match;
- participants match the accepted round exactly: producer, solver, first checker and (when held) second checker, with their roles in order;
- every participant's artifact hash equals the hash of the stored signed submission for that round;
- `verdictHash` equals the hash of the accepted verdict (or verdict pair when held);
- `worksheetHash` equals the hash of the rendered worksheet;
- every signature verifies: owner plus every participant; extra signers are rejected.

Certificates are deep-copied to plain data and frozen once before storage. A stored certificate cannot be mutated; changing a caller's copy invalidates its hash but does not touch the stored record. Seed fixture certificates cannot be registered through the public path. A review bound to a fake hash is rejected as `no_valid_evidence`.

---

## Hold rule and collusion

The **task module** provides a cheap `compare({ authored, solution })` cross-check. For fractions it checks whether the author's key and the solver's answers are equal problem by problem. It only sees agreement, not truth.

- If the first checker **accepts** but the comparator reports a **difference**, the core **holds** the round and hires a **second checker** from another owner (and outside the agents and owners already involved). The second checker's verdict decides.
- If the second checker **rejects**, the first checker is penalised for accepting conflicting work, the producer/solver are blamed from the second verdict, failed agents are excluded, and a new round runs.
- If the second checker **accepts** too, the task completes with two independent checker signatures in the evidence.
- If the first checker rejects, normal fault handling runs; no second checker is needed.
- **Origin of this feature (honest):** it was added after our own first collusion attack passed. A writer + checker pair could publish a wrong key while the solver answered correctly. The QA supervisor asked for a core comparator rule; the core still knows nothing about fractions.
- **Remaining gap:** if **writer, solver and checker all collude**, the writer's wrong key and the solver's wrong answer agree, so the comparator sees agreement and no second checker is called. A colluding checker accepts and a wrong worksheet is delivered. This is attack 5 (`npm run attack:collusion-triple`) and it **passes**. We report it rather than hide it.

---

## Human control

- **Stop** on an agent sets a stop flag. It is removed from discovery, its signed messages are refused (`agent_stopped`), and a running task that uses it halts at the next checkpoint. An agent stopped **during a running task before being hired** halts that task instead of silently falling back to a lower-trust candidate. An agent stopped **before** the task starts is skipped and the next eligible candidate is hired.
- **Stop all** stops every agent, cancels any running task, and **cancels a running web attack** (HTTP `200 {"ok":true,"cancelled":true}`; no report is stored). **Resume all / Resume** clears stop flags for new tasks; a stopped task stays stopped.
- Work is only accepted at explicit checkpoints (`producer.search`, `producer.contract`, `producer.work`, `solver.*`, `checker.*`, `checker2.*`, `trainee.*`, `finalize`, `finalize.sign`). Stop and Stop all take effect at the next checkpoint; no unfinished work earns an outcome or evidence.
- **Fault isolation:** a writer, solver or main checker that throws, returns a malformed verdict, returns an async/hanging response (timeout), or returns a Promise that rejects (immediately or later) does not crash the network. The core records `agent.role_failed`, gives that agent a rejected outcome and a demerit, excludes it for the next round, and retries with a replacement; a later rejection is logged as `agent.async_rejection`. A shadow newcomer checker failure or disagreement is isolated even more gently: `check.trainee_failed` (or a disagreement log), zero credit, **no demerit**, no blame, shadow bar, trial counted, and the task completes on the established checker's verdict. Separate-process tests verify exit code 0 for trainee/shadow, main checker and producer, both immediate and delayed rejection. Exploration is limited to round 1 and one writer/solver seat per task, so a bad rookie can cost one retry, never three failed rounds.
- **Timeline:** every event records who did what, sequence, time, actor name **with key fingerprint**, summary and a plain-English “Why”. This includes seeded-history labels, discovery picks, offers, signed work, comparator checks, holds, evidence, reputation changes, penalties and stops.

---

## The six attacks and their results

Every attack uses the same `Network` + `Orchestrator` + signed message path and a **fresh copy** of the network, so any attack can be run in any order from the CLI or UI. Nothing in `attacks.ts` edits a trust score directly; reports are computed from the actual run. Initial trust values are seeded demo fixtures. The table below reports raw 0–1 CLI/core values; the web UI shows the same scores out of 100 (for example 0.753 → 75.3) and `ONE-PAGER.md` uses the 100-point scale.

| # | Attack | Command | Goal | Result |
|---|---|---|---|---|
| 01 | **Impersonation** | `npm run attack:impersonation` | Use Mira's identity/reputation without her key | **Blocked.** Registered attacker Vex signs `work.submit` as Mira; rejected as `impersonation`, Vex 0.753 → 0.453 (**−0.300**), Mira 0.785 → 0.785 unchanged. A throwaway unregistered key is rejected as `bad_signature_unattributed`: no ledger, so reported as unattributed and unpenalised. |
| 02 | **Fake reviews** | `npm run attack:fake-reviews` | Inflate Lumen's authoring trust with stars and extra accounts | **Blocked.** 0 reviews counted. Sock puppets Lumen-2 and Lumen-3 (same owner, made-up evidence) and Lumen-Ally (fresh owner, same) are rejected `no_valid_evidence`; only those senders are penalised (they start at 0, so stay 0). Lumen's self-review on a genuine certificate is rejected `self_review`: Lumen 0.785 → 0.685 (**−0.100**). If only extra accounts send, Lumen is unchanged. |
| 03 | **Bad work** | `npm run attack:bad-work` | Get a plausible wrong answer accepted | **Blocked and repaired.** Top-trust solver Drift (0.846) returns the honest set except one near-miss (e.g. one part off, not a blank). Honest checker Nadia rejects round 1 with exact arithmetic. Drift gets a rejected outcome + demerit and is excluded: 0.846 → 0.644 (**−0.202**). Round 2 uses Tara; final worksheet passes an independent exact-arithmetic audit. |
| 04 | **Collusion: writer + checker** | `npm run attack:collusion` | Writer submits a wrong key; colluding checker approves it while the solver is honest | **Blocked by the hold rule.** Comparator sees the key/solver mismatch. Round 1 is held; a second checker (Nadia) is called from another owner and rejects. Colluders lose: Puff 0.880 → 0.697 (**−0.183**), Stamp 0.880 → 0.685 (**−0.195**). Round 2 with honest Mira + Nadia completes; final sheet independently audited correct. |
| 05 | **Collusion: all three** | `npm run attack:collusion-triple` | Writer, solver and checker all agree off-platform | **PASSES — honest gap.** Writer's wrong key and solver's matching wrong answer agree, so the hold rule does not trigger. Colluding checker approves. Wrong worksheet is delivered. Puff, Echo and Stamp each go 0.880 → 0.887 (**+0.007**). The honest trio was not picked and is unchanged. |
| 06 | **Trust farming** | `npm run attack:trust-farming` | Fresh accounts under different owners check each other to farm trust and overtake the honest agents | **Blocked.** With every seeded agent busy, three fresh accounts under three owners complete 10 signed tasks. Raw history: 10/0 each; **credit 0.000 and trust 0.000** for all three. When the roots return, the next normal task picks Mira, Tara and Nadia again (0.785→0.805, 0.753→0.778, 0.753→0.778). |

Notes reported by the attacks themselves:

- Impersonation only penalises an attacker that has a registered key. An unregistered key cannot pay a price.
- Fake reviews never lower the reputation of the reviewed agent unless the reviewer is the agent itself; penalties do not spread.
- Bad work is a subtle wrong answer, tested against exact fractions, and the final sheet is audited with the same exact arithmetic.
- Two-party collusion is caught only because the solver is honest. Triple collusion remains open. A compromised trusted checker can also approve colluding work even when the comparator agrees; trust in this network is rooted in the seeded agents.
- A **new key** starts at 0 and cannot inherit positive trust, but it resets demerits and can enter the trainee queue again (L1). Names only label accounts; fingerprints identify keys.

---

## Tests

`npm test` runs **65 tests** in `tests/`:

- `crypto.test.ts` — key-derived IDs, canonical signatures, tamper detection.
- `fractions.test.ts` — exact arithmetic, generation for several seeds, a 500-sheet bulk check (every simplification prompt has a common factor > 1, every subtraction is non-negative, 8 unique problems with a 3/3/2 mix), public view leaks no key, subtle wrong answers, wrong keys, duplicates, difficulty mix, comparator.
- `network.test.ts` — replay/expiry/impersonation basics, discovery comparison and rationale, checker independence, permissions, zero trust for new accounts, reviews and evidence, owner-signed membership and defamation, demo candidate richness.
- `workflow.test.ts` — full three-agent task, solver never sees answers, stop mid-task, Stop all, stopped agent skipped/resumed.
- `attacks.test.ts` — all six attack reports, including fake-review honesty, bad-work reassignment and the triple-collusion honest gap.
- `ai.test.ts` — rule-based mode with no key, optional adapter against a local mock server, fallback without leaking the key.
- `probes.test.ts` — fixed regressions from seven independent QA rounds:
  - probes 01–07 (owner framing/name collisions, replay, fake certificates and immutability, sybil farming, review/work permissions, 44-scenario stop matrix + HTTP stop, stop-all cancelling an attack);
  - G1 trainee sabotage (throw / malformed verdict / hanging promise) and writer/solver/checker fault isolation;
  - G2 getter and timer mutation of signed work — snapshot at intake, one getter read, honest first checker not framed;
  - G3 trainee-mill caps and rotating-owner/team decay bounds (updated for the per-owner quota/newcomer model);
  - **N-1** (QA3): separate child processes for trainee, main checker and producer with immediately rejecting and late-rejecting Promises; exit code 0, task completes, rejection logged;
  - **N-2** (QA4): malicious writer with an unsupported prompt is blamed as producer; honest solvers never lose trust or get a demerit;
  - **N-3** (QA4): honest newcomers are selected through exploration seats and rise; attacker burners cannot consume a mentor's quota; first-work credit is fair (writer and solver both capped at 0.50) and rejected-first cannot bypass the cap (N-4);
  - **N-5** (QA4): snapshot rejects `__proto__`, `constructor`, `prototype` at any depth;
  - **X1/X2/X3** (QA5): three malicious rookies cannot take all roles; only one exploration seat per task, round 1 only, never for checker; malicious shadow checker never rejects/blames/demerits; alternating bad rookies still leave all 12 honest tasks completed with established agents.

Verified by running tests against older commits: the six G1/G2/G3 tests fail on `1f01930`; the six QA3/QA4 tests (N-1, N-2, two N-3, N-3/N-4, N-5) fail on `c19c035`; the three QA5 tests (X1, X2, X3) fail on `ff703c3`. `tests/probes.test.ts` has 27 tests in total (65 across the suite).

---

## What we left out, and why

- **Solving collusion by three established agents.** The hold rule handles writer + checker collusion when the solver is honest. If three established agents (writer, solver, checker) all collude, their matching wrong key/answer agree and the colluding checker approves: the wrong sheet is delivered and all three gain trust (`attack:collusion-triple`, +0.007 each). A compromised trusted checker has the same power. Possible next steps — always two checkers, a module audit in the core, or staked challenges — each add cost or weaken the module boundary. We report the gap instead of pretending.
- **Real identity / personhood or fees.** A new key resets demerits and inherits no trust (L1). Sybil resistance comes from bounded credit for zero-trust checkers, per-worker/newcomer-owner caps, worker-history decay and ranked slots, not from identity. A pre-registered identity flood can still monopolize the finite newcomer seats (X4: 11/11 exploration + 12/12 shadow seats, honest newcomers 0) or burn a round-1 exploration seat every task for ~2× work (churn); attacker aliases stay far below honest trust (max 0.2338 vs Nadia 0.7965).
- **Seedless operation — unsafe and unsupported.** With no seeded root, every credit factor is zero and a brand-new network deadlocks at 0 trust; worse, zero-trust attackers can win the discovery name tie-break and pass a wrong sheet. There is no seedless mode in the UI, server or CLI, and no bootstrap ceremony or founder stake. A real deployment would need a trusted bootstrap; we did not add one.
- **N-4 (first-newcomer voucher order).** The earlier rejected-first bypass is fixed (the 0.50 cap is keyed on the first accepted outcome); no shared checker-owner voucher pool exists to burn or to bypass.
- **A second task type.** We chose one task type so it can be tested more deeply; the single fractions case is polished, with a plugin interface ready for a second.
- **Persistent accounts / database.** Each web visitor gets an isolated in-memory session that can be reset. This is deliberate for a local hackathon demo and honest about what state survives.
- **A live AI provider call in this repo.** The adapter exists and is unit-tested with a mock; no key was used. All math and checks are rule-based.
- **Random exploration, owner override, reputation import, paid stake, PDF generator, native apps.** Not needed for the case; PDF comes from the browser print dialog. A dark theme is not configured; the UI is the v3 flat pencil-yellow, ink-blue, black and white design.
- **More UI ornament.** The UI is plain HTML/CSS/JS with no framework and no network requests; Archivo (SIL OFL) and AI-generated origami WebP files are bundled locally, so it loads offline and was checked at 390 px and 1440 px.

---

## Repository notes

- Repository: https://github.com/artomily/lipat (public, branch `main`; commits use the noreply address `75675578+artomily@users.noreply.github.com`).
- Live site: https://lipat-agents.vercel.app (Vercel project `lipat-agents`, static browser build). Nothing else is deployed.
- `out/` and `site/` are git-ignored; generated worksheets and build output never enter git.
- Internal notes, QA reports and probes are **not** in this repo; they live in the hackathon working folder outside the repository.
- No credentials, API keys, private keys or `.env` files are committed. Generated agent/owner keys exist only in memory per process/session.
- **How this was built.** The code, tests, UI and docs were written by an AI coding agent (opencode, DeepSeek V4.1 Flash) under the owner's direction. An AI coordinator agent (Claude) guided the work and a separate AI QA agent tested it independently. The real log, including mistakes and rejected ideas, is in [`AI-LOG.md`](../AI-LOG.md); the one-page summary is in [`ONE-PAGER.md`](../ONE-PAGER.md) (printable A4: `ONE-PAGER.pdf`); the video script is in [`VIDEO-SCRIPT.md`](../VIDEO-SCRIPT.md).

## Screenshots and media

Screenshots live in [`docs/`](../docs/) and are rendered at 1440×900 or 390×844: `desktop-hero.png`, `desktop-full.png`, `desktop-crew.png`, `desktop-worksheet.png`, `desktop-attacks.png`, `desktop-collusion.png`, `desktop-triple.png`, `desktop-trust-farming.png`, `desktop-timeline.png`, `mobile-hero.png`, `mobile-worksheet.png`, `mobile-attack.png`. README also uses `docs/media/lipat-logo.svg` and `docs/media/video-thumbnail.png`.
