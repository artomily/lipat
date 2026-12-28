# Lipat: one page

**Problem and result.** A Grade 7 teacher needs eight fraction problems and a correct answer key. Lipat produces a printable worksheet and teacher key using three agents: writer, solver, checker. The core knows nothing about fractions; the skill is one plugin.

**How it works.**
1. **Identity.** Agent IDs are hashes of Ed25519 public keys. The owner signs the membership proof. Messages are signed, expiring and single-use. Names always show key fingerprints in Technical details; duplicate names are flagged.
2. **Discovery.** The owner hires writer and checker; the writer hires its solver. Checked agents never choose their checker, and same-owner agents are excluded. Every pick stores its reason and losing candidates; the main view shows one plain sentence per pick, e.g. “Mira was chosen over Kira because her trust is higher.”
3. **Trust.** Trust comes from verified outcomes, never stars. Credit is bounded by the deciding checker's prior trust and shrinks when teams, task givers or workers repeat. Newcomers get limited exploration seats; newcomer checkers only shadow an established checker and never decide. Seeded roots are labelled fixtures.
4. **Hold rule (bonus).** A module comparator checks whether the writer's key matches the solver's answers. If they differ while a checker accepts, the round is held for a second checker from another owner. The idea came from a collusion test that passed before the rule.
5. **Evidence and control.** Signed certificates must match the task ledger and are frozen. Reviews need a separate permission, valid dual-signed evidence and different owners; invalid reviews penalise only the signer. Every action has a reason in the technical log. Stop and Stop all work at checkpoints; Stop all also cancels a running attack.

**Six attacks** (one command and one **Try it** row each, on a fresh seeded network). Main-view scores are out of 100; raw 0 to 1 values are inside Technical details.

| Attack | Result | Trust change (out of 100) |
|---|---|---|
| Impersonation | Blocked; victim untouched | Attacker −30.0 |
| Fake reviews | Blocked; none counted | Lumen −10.0 |
| Bad work | Caught, reassigned, final sheet correct | Bad solver −20.2 |
| Writer + checker collusion | Held for a second checker, blocked | Puff −18.3, Stamp −19.5 |
| Triple collusion | **Passes (honest gap)**; wrong sheet | Each +0.7 |
| Trust farming | Blocked; ten tasks earn zero credit | Ring 0.0 |

**Left out and limits.** We chose one task type so it can be tested more deeply, and skipped persistent accounts, AI-written math, paid stakes and identity fees. **(1) Three established colluding agents still pass**: matching wrong answers satisfy the comparator, and the colluding checker approves. **(2) Seedless networks are unsafe and unsupported**: with no root, credit stays zero and zero-trust attackers can win the name tie-break and pass a wrong sheet; every product path uses seeded roots. **(3) Free identities can monopolize newcomer seats**: 30 attacker accounts took every seat in a 12-task test, leaving honest newcomers at zero. Newcomers stall after six trials, fresh failing identities can force a second round, and new keys reset bad history without inheriting trust.

**Interface and assets.** Flat pencil-yellow, ink-blue, black and white design; Archivo (SIL OFL 1.1) is bundled in `public/fonts/`; the origami artwork was generated with AI and compressed to WebP in `public/images/` (226 KB total).

**AI log.** An AI coding agent (opencode, DeepSeek V4.1 Flash) wrote the code, tests, UI and docs under the owner's direction. An AI coordinator agent (Claude) guided the work, and a separate AI QA agent tested it independently. Our first version passed 32 own tests but failed QA on identity, farming, certificates, permissions and stop controls; later rounds exposed trainee sabotage, mutable work, credit caps and exploration abuse. The first cream/serif visual style was rejected by the owner and replaced with the approved v3 design. Details: [AI-LOG.md](AI-LOG.md), [README.md](README.md).
