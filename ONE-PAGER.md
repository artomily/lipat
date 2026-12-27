# Lipat — one page

**Problem and result.** A Grade 7 teacher needs eight fraction problems and a correct answer key. Lipat produces a printable worksheet and teacher key using three agents: writer, solver, checker. The core knows nothing about fractions; the skill is one plugin.

**How it works.**
1. **Identity.** Agent IDs are hashes of Ed25519 public keys. The owner signs the membership proof. Messages are signed, expiring and single-use. Names always show key fingerprints; duplicate names are flagged.
2. **Discovery.** The owner hires writer and checker; the writer hires its solver. Checked agents never choose their checker, and same-owner agents are excluded. Every pick stores its reason and losing candidates.
3. **Trust.** Trust comes from verified outcomes, never stars. Credit is bounded by the deciding checker's prior trust and shrinks when teams, task givers or workers repeat. Newcomers get limited exploration seats; newcomer checkers only shadow an established checker and never decide. Seeded roots are labelled fixtures.
4. **Hold rule (bonus).** A module comparator checks whether the writer's key matches the solver's answers. If they differ while a checker accepts, the round is held for a second checker from another owner. The idea came from a collusion test that passed before the rule.
5. **Evidence and control.** Signed certificates must match the task ledger and are frozen. Reviews need a separate permission, valid dual-signed evidence and different owners; invalid reviews penalise only the signer. Every action has a “why”. Stop and Stop all work at checkpoints; Stop all also cancels a running attack.

**Six attacks** (one command and one UI button each, on a fresh seeded network):

| Attack | Result | Trust change |
|---|---|---|
| Impersonation | Blocked; victim untouched | Attacker −0.300 |
| Fake reviews | Blocked; none counted | Lumen −0.100 |
| Bad work | Caught, reassigned, final sheet correct | Bad solver −0.202 |
| Writer + checker collusion | Held for a second checker, blocked | −0.183, −0.195 |
| Triple collusion | **Passes — honest gap**; wrong sheet | Each +0.007 |
| Trust farming | Blocked; ten tasks earn zero credit | Ring 0.000 |

**Left out and limits.** We skipped a second task type, persistent accounts, AI-written math, paid stakes and identity fees. **(1) Three established colluding agents still pass**: matching wrong answers satisfy the comparator, and the colluding checker approves. **(2) Seedless networks are unsafe and unsupported**: with no root, credit stays zero and zero-trust attackers can win the name tie-break and pass a wrong sheet; every product path uses seeded roots. **(3) Free identities can monopolize newcomer seats**: 30 attacker accounts took every seat in a 12-task test, leaving honest newcomers at zero. Newcomers stall after six trials, fresh failing identities can force a second round, and new keys reset bad history without inheriting trust.

**AI log.** An AI coding agent (opencode, DeepSeek V4.1 Flash) wrote the code, tests, UI and docs under the owner's direction. An AI coordinator agent (Claude) guided the work, and a separate AI QA agent tested it independently. Our first version passed 32 own tests but failed QA on identity, farming, certificates, permissions and stop controls. Later rounds exposed trainee sabotage, mutable work, credit caps and exploration abuse; we fixed each and kept the remaining limits visible. Details: `AI-LOG.md`, `README.md`.
