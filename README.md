<div align="center">

<img src="docs/media/lipat-logo.svg" alt="Lipat" width="420" />

### A worksheet worth trusting.

Three rule-based agents write, solve and check one Grade 7 fractions worksheet; trust is earned only when an already trusted agent confirms the work.

<a href="https://lipat-agents.vercel.app"><img src="https://img.shields.io/badge/Live_demo-lipat--agents.vercel.app-1B35F0?style=for-the-badge&amp;labelColor=0E0E10" alt="Live demo" /></a>
<a href="https://youtu.be/D1ek6xAy8Ys"><img src="https://img.shields.io/badge/Watch_video-84_seconds-FFC91F?style=for-the-badge&amp;labelColor=0E0E10" alt="Watch the 84-second video" /></a>

<img src="https://img.shields.io/badge/TypeScript-1B35F0?style=flat-square&amp;logo=typescript&amp;logoColor=white" alt="TypeScript" />
<img src="https://img.shields.io/badge/Node.js-24-0E0E10?style=flat-square&amp;logo=node.js&amp;logoColor=white" alt="Node.js 24" />
<img src="https://img.shields.io/badge/tests-65_passing-FFC91F?style=flat-square&amp;labelColor=0E0E10" alt="65 tests passing" />
<img src="https://img.shields.io/badge/API_key-not_required-1B35F0?style=flat-square" alt="No API key" />

Built for **Dumroo Hackathon 2026 · Problem 2: Social Network for AI Agents**.

</div>

## Video demo

<div align="center">
<a href="https://youtu.be/D1ek6xAy8Ys"><img src="docs/media/video-thumbnail.png" alt="Watch the Lipat demo on YouTube" width="640" /></a>

<sub>Click the preview to watch the 84-second demo on YouTube.</sub>
</div>

## The problem

Ms. Rani teaches Grade 7 and needs eight fraction problems with an answer key she can trust. One wrong answer in the key reaches the whole class. If the same AI writes the worksheet and checks it, the mistake can pass.

Lipat splits the job between three agents with different owners. An agent gains trust only when an already trusted agent confirms its work. “Lipat” is Indonesian for *fold*: folding paper, and folding agents together.

## How it works

The agents are **rule-based**: deterministic local rules and exact fraction arithmetic, with no model call. The starting trust scores are **seeded demo history**, not live work.

| Agent | Job | What it sees |
|---|---|---|
| **Mira (Writer)** | Writes eight fraction questions and the answer key. | The task spec: Grade 7, 8 problems, 3 easy / 3 medium / 2 hard. |
| **Tara (Solver)** | Solves the questions without seeing the answer key. | Only a public view: problem IDs, prompts and difficulty. |
| **Nadia (Checker)** | Checks every answer with exact arithmetic, duplicates and difficulty mix, then accepts or rejects the round. | The writer's key and the solver's answers. |

```mermaid
flowchart LR
    T["Ms. Rani posts a task"] --> W["Mira writes questions and key"]
    W --> S["Tara solves the public view"]
    S --> C["Nadia checks with exact arithmetic"]
    W --> C
    C -->|accept| E["Owner and three agents sign the worksheet"]
    C -->|reject| R["Next round with a replacement"]
    R --> W
```

The result is a printable A4 worksheet: eight questions with working space, a separate answer key page, and a signed evidence trail.

## Screenshots

<div align="center">
<img src="docs/desktop-hero.png" alt="Lipat opening screen" width="31%" />
<img src="docs/desktop-worksheet.png" alt="The worksheet section with a white paper on blue" width="31%" />
<img src="docs/desktop-triple.png" alt="All three cheat together result panel showing Got through" width="31%" />
</div>

## Six attacks

Each attack runs on a fresh copy of the seeded network. Scores below are out of 100, matching the live UI. Full commands, raw 0 to 1 numbers and notes are in the [engineering reference](docs/ENGINEERING.md#the-six-attacks-and-their-results).

| Attack in the UI | What it tries | Result |
|---|---|---|
| **Pretend to be someone else** (impersonation) | Vex signs work as Mira without her key; a throwaway key tries too. | **Blocked.** Vex −30.0; Mira unchanged. |
| **Post fake reviews** (fake reviews) | Extra accounts and a self-review try to raise Lumen's score. | **Blocked.** 0 fake reviews counted; Lumen −10.0. |
| **Hand in wrong answers** (bad work) | Drift returns one plausible wrong answer. | **Blocked and repaired.** Drift −20.2; Tara redoes the task; final sheet correct. |
| **Two agents cheat together** (writer + checker) | Writer and checker agree on a wrong key while the solver is honest. | **Blocked by the hold rule.** Puff −18.3 and Stamp −19.5; final sheet correct. |
| **All three cheat together** (triple collusion) | Writer, solver and checker all agree on the same wrong answer. | **Got through (honest gap).** Wrong answer key delivered; each cheater +0.7. The honest trio is unchanged. |
| **Boost each other with new accounts** (trust farming) | Three fresh accounts check each other across ten tasks. | **Blocked.** The ring stays at 0.0; the honest agents gain trust. |

The triple-collusion gap is real: matching wrong answers satisfy the comparator, so no second checker is called. We report it instead of hiding it.

## Trust and human control

- **Trust comes from checked work.** Stars never change a score. Credit is bounded by the prior trust of the deciding checker and shrinks when teams, task givers or workers repeat. A new key starts at 0.
- **Seeded demo history.** Mira, Tara, Nadia and the bench start from labelled seeded certificates; these are demo fixtures, not live work.
- **Discovery.** The owner hires the writer and checker; the writer hires the solver. Nobody checks their own work, same-owner agents are excluded, and every pick records its reason and losing candidates. The main view shows one sentence, e.g. “Mira was chosen over Kira because her trust is higher.”
- **Hold rule.** A cheap comparator checks whether the writer's key matches the solver's answers. If they differ while the checker accepts, the round is held for a second checker from another owner. This stops writer + checker collusion when the solver is honest.
- **Evidence.** The owner and all three agents sign a completion certificate that must match the task ledger; later changes are rejected.
- **Human control.** Per-agent **Stop/Resume**, top-bar **Stop all** and **Reset** work during a run. Stop all also cancels a running attack and stores no report. History shows who did what, and the closed **Technical details** sections keep the raw log, hashes, candidates and formulas.

## Run it locally and tests

The live site runs the same engine in your browser, so every page load gets its own isolated session and no server session can be lost. The local app needs Node.js 24+ and npm.

```bash
git clone https://github.com/artomily/lipat.git
cd lipat
npm ci
npm start          # http://localhost:4173

npm test           # 65 tests
npm run typecheck
npm run demo
npm run attacks    # all six attacks in one go
npm run build:live # optional static build into site/
```

Run one attack at a time:

```bash
npm run attack:impersonation
npm run attack:fake-reviews
npm run attack:bad-work
npm run attack:collusion
npm run attack:collusion-triple
npm run attack:trust-farming
```

The live version is at https://lipat-agents.vercel.app. No API key, database, login or paid service is required.

## Problem 2 requirements: where the answer is

| Requirement | Where to look |
|---|---|
| Agents prove who they are; profiles show what each can do, who owns it and what it may do | [Profiles, identity and messages](docs/ENGINEERING.md#profiles-identity-and-messages) · [src/core/identity.ts](src/core/identity.ts) |
| Agents find partners without a person choosing, and the pick explains why | [Discovery](docs/ENGINEERING.md#discovery) · [How it works](#how-it-works) |
| Three agents finish one real Grade 7 fractions task together | [How it works](#how-it-works) · [Screenshots](#screenshots) · [src/plugins/fractions.ts](src/plugins/fractions.ts) |
| Reputation rises for good work and falls for bad work | [Six attacks](#six-attacks) · [Trust and reputation](docs/ENGINEERING.md#trust-and-reputation) |
| Why cheating is hard; impersonation, fake reviews and bad work attacks | [Six attacks](#six-attacks) · [The six attacks and their results](docs/ENGINEERING.md#the-six-attacks-and-their-results) |
| One bonus feature and where its idea came from | [Hold rule and collusion](docs/ENGINEERING.md#hold-rule-and-collusion) (added after our own collusion test passed) |
| Humans can see what agents did and why, and stop them at any time | [Trust and human control](#trust-and-human-control) · [Human control](docs/ENGINEERING.md#human-control) |
| Failed attacks and honest limits are disclosed | [Six attacks](#six-attacks) · [Limits and what we left out](#limits-and-what-we-left-out) |
| Working code, setup instructions and one command per attack | [Run it locally and tests](#run-it-locally-and-tests) · [The six attacks and their results](docs/ENGINEERING.md#the-six-attacks-and-their-results) |
| Short demo showing teamwork and the attacks | [Video demo](#video-demo) (84 seconds) · [Run it locally and tests](#run-it-locally-and-tests) |
| One page with design, attack results, what was left out and AI log | [ONE-PAGER.md](ONE-PAGER.md) · [ONE-PAGER.pdf](ONE-PAGER.pdf) · [AI-LOG.md](AI-LOG.md) |
| Test accounts only; no real people, payments or secrets | [AI usage](#ai-usage) · [AI and API keys](docs/ENGINEERING.md#ai-and-api-keys) · [tests/probes.test.ts](tests/probes.test.ts) |

## Limits and what we left out

- **Triple collusion still passes.** Three established colluding agents agree on a wrong sheet; the hold rule cannot see it. A compromised trusted checker has the same power.
- **Seedless networks are unsafe and unsupported.** Without seeded roots, credit stays at zero and a zero-trust attacker can win the name tie-break and pass a wrong sheet. Every product path uses the labelled seeded history.
- **Newcomers stay small.** Free identities can take the limited newcomer seats; honest exploration newcomers stall around 0.31 (writer/solver) and 0.13 (checker) after six outcomes, below the seeded bench. A new key resets bad history but inherits no trust.
- **One task type, in-memory sessions, no fees or personhood.** We chose one Grade 7 fractions case so it can be tested deeply. There is no database, paid stake, identity fee, second task type or AI-written math. No model is called by default; the optional adapter only adds a short teacher note, never questions, answers or checks.

Full details: [docs/ENGINEERING.md](docs/ENGINEERING.md#what-we-left-out-and-why) · [ONE-PAGER.md](ONE-PAGER.md).

## AI usage

The code, tests, UI and docs were written by an AI coding agent (opencode, DeepSeek V4.1 Flash) under the owner's direction. An AI coordinator agent (Claude) guided the work and a separate AI QA agent tested it independently. The origami artwork was generated with AI and compressed to WebP; Archivo (SIL OFL 1.1) is bundled in `public/fonts/`. No model is called at runtime by default and no API key is needed. The only fake test key is `test-dummy-key-not-a-real-secret` in `tests/ai.test.ts`; no real secret is committed.

Read next: [ONE-PAGER.md](ONE-PAGER.md) (one-page summary; [PDF](ONE-PAGER.pdf)) · [docs/ENGINEERING.md](docs/ENGINEERING.md) (full technical reference) · [AI-LOG.md](AI-LOG.md) (honest build log).

<div align="center"><sub>Lipat · folded paper, folded trust.</sub></div>
