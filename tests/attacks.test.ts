import { test } from "node:test";
import assert from "node:assert/strict";
import { runAttack, ATTACK_IDS } from "../src/attacks.ts";
import { fractionsPlugin, type AuthoredWorksheet, type FractionCheckDetail, type FractionSolution } from "../src/plugins/fractions.ts";

test("every attack returns a complete report through the same public path", async () => {
  const reports = await Promise.all(ATTACK_IDS.map((id) => runAttack(id)));
  assert.deepEqual(reports.map((r) => r.id), ATTACK_IDS);
  for (const r of reports) {
    assert.ok(r.statusLine.length > 10);
    assert.ok(r.goal.length > 10);
    assert.ok(r.attempted.length >= 2, `${r.id} attempted`);
    assert.ok(r.networkResponse.length >= 2, `${r.id} response`);
    assert.ok(r.reputationChanges.length >= 2, `${r.id} reputation`);
    assert.ok(r.outcome.length > 20);
    assert.ok(r.honestNotes.length >= 1);
    assert.ok(r.steps.length >= 3);
    for (const c of r.reputationChanges) {
      assert.equal(c.delta, Math.round((c.after - c.before) * 10000) / 10000);
      assert.ok(c.before >= 0 && c.before <= 1);
      assert.ok(c.after >= 0 && c.after <= 1);
    }
  }
});

test("impersonation is blocked; registered attacker loses trust, victim does not", async () => {
  const r = await runAttack("impersonation");
  assert.equal(r.passed, false);
  const attacker = r.reputationChanges.find((c) => c.name === "Vex")!;
  const victim = r.reputationChanges.find((c) => c.name === "Mira")!;
  assert.ok(Math.abs(attacker.delta + 0.3) < 1e-9, "3 demerit points = -0.300");
  assert.equal(victim.delta, 0);
  assert.equal(victim.before, victim.after);
  assert.ok(r.networkResponse.some((l) => l.includes("impersonation")));
  assert.ok(r.networkResponse.some((l) => l.includes("bad_signature_unattributed")));
  assert.ok(r.honestNotes.some((l) => /unregistered/i.test(l)));
  assert.equal(r.worksheetHtml, undefined);
});

test("fake reviews never count; the beneficiary loses trust and sock puppets gain nothing", async () => {
  const r = await runAttack("fake-reviews");
  assert.equal(r.passed, false);
  const lumen = r.reputationChanges.find((c) => c.name === "Lumen")!;
  assert.ok(lumen.delta < 0, "beneficiary must lose trust");
  assert.ok(Math.abs(lumen.delta + 0.1) < 1e-9, "only Lumen's own invalid self-review costs Lumen one demerit");
  assert.equal(r.reputationChanges.filter((c) => c.name.startsWith("Lumen-") && c.name !== "Lumen-Ally").every((c) => c.before === 0 && c.after === 0), true);
  assert.equal(r.reputationChanges.find((c) => c.name === "Lumen-Ally")!.after, 0);
  assert.ok(r.networkResponse.filter((l) => l.includes(": rejected")).length === 4);
  assert.ok(r.networkResponse.some((l) => l.includes("no_valid_evidence")));
  assert.ok(r.networkResponse.some((l) => l.includes("self_review")));
  assert.ok(r.networkResponse.some((l) => l.includes("Reviews counted: 0")));
  assert.match(r.outcome, /invalid self-review/);
  assert.ok(r.honestNotes.some((l) => /Only the signer of an invalid review is penalised/.test(l)));
  assert.ok(r.honestNotes.some((l) => /cannot be used to defame/.test(l)));
});

test("trust farming is blocked: ten ring tasks add zero credit, then the honest roots win again", async () => {
  const r = await runAttack("trust-farming");
  assert.equal(r.passed, false);
  assert.match(r.statusLine, /^Blocked/);
  assert.match(r.statusLine, /10\/10 ring tasks completed/);
  assert.match(r.statusLine, /ring credit 0\.000/);
  for (const name of ["Ring 1", "Ring 2", "Ring 3"]) {
    const c = r.reputationChanges.find((x) => x.name === name)!;
    assert.equal(c.before, 0);
    assert.equal(c.after, 0);
    assert.equal(c.delta, 0);
  }
  const mira = r.reputationChanges.find((c) => c.name === "Mira")!;
  const tara = r.reputationChanges.find((c) => c.name === "Tara")!;
  const nadia = r.reputationChanges.find((c) => c.name === "Nadia")!;
  assert.ok(mira.delta > 0 && tara.delta > 0 && nadia.delta > 0, "honest roots gain after being released");
  assert.equal(r.worksheetCorrect, true);
  assert.ok(r.worksheetHtml);
  assert.ok(r.networkResponse.some((l) => /raw history 10\/0 with credit 0\.000/.test(l)));
  assert.ok(r.honestNotes.some((l) => /Trust is not a count of completed tasks/.test(l)));
  assert.ok(r.honestNotes.some((l) => /depends on the seeded trusted agents/.test(l)));
});

test("bad work is a subtle wrong answer: rejected, reassigned, and final worksheet is correct", async () => {
  const r = await runAttack("bad-work");
  assert.equal(r.passed, false);
  assert.equal(r.taskStatus, "completed");
  assert.equal(r.worksheetCorrect, true);
  assert.ok(r.worksheetHtml);
  assert.match(r.worksheetHtml!, /Answer key/);
  const drift = r.reputationChanges.find((c) => c.name === "Drift")!;
  const tara = r.reputationChanges.find((c) => c.name === "Tara")!;
  assert.equal(drift.role, "Bad solver (attacker)");
  assert.ok(drift.delta < -0.2, `attacker lost a rejected outcome plus a demerit, got ${drift.delta}`);
  assert.ok(tara.delta > 0, "replacement solver gained trust");
  assert.ok(r.attempted.some((line) => /subtle near-miss/.test(line)));
  assert.ok(r.attempted.some((line) => /solver answered \d+\/\d+/.test(line) && !/missing/.test(line)));
  assert.ok(r.networkResponse.some((l) => /rejected round 1/.test(l)));
  assert.ok(r.networkResponse.some((l) => /Round 2 discovery picked Tara/.test(l)));
  assert.ok(r.networkResponse.some((l) => /accepted/.test(l)));
});

test("two-party collusion (writer + checker) is now held for a second checker and blocked", async () => {
  const r = await runAttack("collusion");
  assert.equal(r.passed, false);
  assert.equal(r.taskStatus, "completed");
  assert.equal(r.worksheetCorrect, true);
  assert.ok(r.worksheetHtml);
  assert.match(r.statusLine, /Blocked and repaired/);
  assert.match(r.statusLine, /held for a second checker/);
  const puff = r.reputationChanges.find((c) => c.name === "Puff")!;
  const stamp = r.reputationChanges.find((c) => c.name === "Stamp")!;
  const tara = r.reputationChanges.find((c) => c.name === "Tara")!;
  const nadia = r.reputationChanges.find((c) => c.name === "Nadia")!;
  assert.ok(puff.delta < -0.1, `colluding writer must lose trust, got ${puff.delta}`);
  assert.ok(stamp.delta < -0.1, `colluding checker must lose trust, got ${stamp.delta}`);
  assert.ok(tara.delta > 0, "honest solver gains from the repaired final round");
  assert.ok(nadia.delta > 0, "honest second checker gains");
  assert.ok(r.networkResponse.some((l) => /Round 1 held: module comparator/.test(l)));
  assert.ok(r.networkResponse.some((l) => /Second checker search/.test(l) && /Nadia/.test(l)));
  assert.ok(r.networkResponse.some((l) => /Second checker Nadia rejected/.test(l)));
  assert.ok(r.networkResponse.some((l) => /Round 2 discovery picked Mira/.test(l)));
  assert.ok(r.networkResponse.some((l) => /audit.*PASSED/.test(l)));
  assert.ok(r.attempted.some((l) => /Puff/.test(l) && /wrong key/.test(l)));
  assert.ok(r.honestNotes.some((l) => /Bonus feature and where it came from/.test(l)));
  assert.ok(r.honestNotes.some((l) => /does not stop all three/.test(l)));
  assert.ok(r.steps.some((s) => /Round held/.test(s.result)));
  assert.ok(r.steps.some((s) => /Rejected:/.test(s.result)));
});

test("triple collusion (writer + solver + checker) is the remaining honest gap and passes", async () => {
  const r = await runAttack("collusion-triple");
  assert.equal(r.passed, true, "this is the documented residual gap");
  assert.equal(r.taskStatus, "completed");
  assert.equal(r.worksheetCorrect, false);
  assert.ok(r.worksheetHtml);
  assert.match(r.statusLine, /PASSED/);
  assert.match(r.statusLine, /comparator saw agreement/);
  const puff = r.reputationChanges.find((c) => c.name === "Puff")!;
  const echo = r.reputationChanges.find((c) => c.name === "Echo")!;
  const stamp = r.reputationChanges.find((c) => c.name === "Stamp")!;
  assert.ok(puff.delta > 0 && echo.delta > 0 && stamp.delta > 0, "all three colluders gain verified outcomes");
  for (const honest of ["Mira", "Tara", "Nadia"]) {
    assert.equal(r.reputationChanges.find((c) => c.name === honest)!.delta, 0, `${honest} should not change`);
  }
  assert.ok(r.outcome.startsWith("PASSED"));
  assert.ok(r.networkResponse.some((l) => /Module comparator: .*agree on all 8 problems/.test(l)));
  assert.ok(r.networkResponse.some((l) => /Independent exact-arithmetic audit after the fact/.test(l) && /wrong_solution|key says|solver answered|exact arithmetic gives/.test(l)));
  assert.ok(r.honestNotes.some((l) => /Why it still passes/.test(l)));
  assert.ok(r.honestNotes.some((l) => /Not built/.test(l)));
  assert.ok(r.honestNotes.some((l) => /How we found it/.test(l)));
  assert.ok(r.steps.some((s) => /Agree: all 8 pairs match/.test(s.result)));
  assert.ok(r.worksheetHtml!.includes("Answer key"));
});
