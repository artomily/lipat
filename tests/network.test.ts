import { test } from "node:test";
import assert from "node:assert/strict";
import { createBaseNetwork, SKILLS, worksheetTask } from "../src/demo.ts";
import { canonicalHash, generateKeyPair, signEnvelope } from "../src/core/crypto.ts";
import { verifyOwnerAuthorization } from "../src/core/identity.ts";
import { Network } from "../src/core/network.ts";
import { Orchestrator } from "../src/core/orchestrator.ts";
import { PERMS, type EvidenceCertificate } from "../src/core/types.ts";

test("signed messages reject replay, expiry, future issue and long lifetimes", () => {
  const base = createBaseNetwork();
  const { network, teacher, writer } = base;
  const task = network.createTask(worksheetTask(teacher.id));
  task.status = "running";
  const p = network.assignRole({ taskId: task.id, round: 1, role: "producer", requestedBy: teacher.id });
  const offer = p.offer!;
  const now = network.now();

  const expired = signEnvelope(writer.privateKey, {
    from: writer.id,
    type: "contract.accept",
    body: { offerId: offer.id },
    now: now - 120_000,
    ttlMs: 60_000,
  });
  const expiredRes = network.deliver(expired);
  assert.equal(expiredRes.ok, false);
  if (!expiredRes.ok) assert.equal(expiredRes.code, "expired");
  assert.equal(network.offers.get(offer.id)?.status, "offered");

  const future = signEnvelope(writer.privateKey, { from: writer.id, type: "contract.accept", body: { offerId: offer.id }, now: now + 90_000, ttlMs: 60_000 });
  const futureRes = network.deliver(future);
  assert.equal(futureRes.ok, false);
  if (!futureRes.ok) assert.equal(futureRes.code, "not_yet_valid");

  const longLived = signEnvelope(writer.privateKey, { from: writer.id, type: "contract.accept", body: { offerId: offer.id }, now, ttlMs: 30 * 60_000 });
  const longRes = network.deliver(longLived);
  assert.equal(longRes.ok, false);
  if (!longRes.ok) assert.equal(longRes.code, "too_long_lived");

  // A valid envelope works once and is rejected when replayed with the same nonce.
  const valid = signEnvelope(writer.privateKey, { from: writer.id, type: "contract.accept", body: { offerId: offer.id }, now });
  const first = network.deliver(valid);
  assert.equal(first.ok, true);
  const replay = network.deliver(valid);
  assert.equal(replay.ok, false);
  if (!replay.ok) assert.equal(replay.code, "replay");
  assert.equal(network.timeline.filter((e) => e.type === "contract.accepted" && e.data?.offerId === offer.id).length, 1);
  assert.ok(network.security.some((e) => e.kind === "replay"));
  assert.ok(network.security.some((e) => e.kind === "expired"));
});

test("tampering with a signed body is rejected and cannot consume an offer", () => {
  const base = createBaseNetwork();
  const { network, teacher, writer } = base;
  const task = network.createTask(worksheetTask(teacher.id));
  task.status = "running";
  const p = network.assignRole({ taskId: task.id, round: 1, role: "producer", requestedBy: teacher.id });
  const offer = p.offer!;
  const good = signEnvelope(writer.privateKey, { from: writer.id, type: "contract.accept", body: { offerId: offer.id }, now: network.now() });
  const tampered = { ...good, body: { offerId: "off_someone_else" } };
  const res = network.deliver(tampered);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.equal(res.code, "bad_signature_unattributed");
    assert.equal(res.attributed, false);
  }
  assert.equal(network.offers.get(offer.id)?.status, "offered");
  assert.equal(network.deliver(good).ok, true);
});

test("discovery compares skill, permission, trust and availability and keeps losers and reasons", () => {
  const base = createBaseNetwork();
  const { network, teacher, writer, solver, checker } = base;

  const nopeOwner = network.registerOwner("No Permission Lab");
  const nope = network.addAgent(nopeOwner.id, { name: "Nope", skills: [{ id: SKILLS.solving, level: 3 }], permissions: [], bio: "High trust but no work.solve permission." });
  network.seedVerifiedHistory(nope.id, SKILLS.solving, 10, 0);

  const busyOwner = network.registerOwner("Busy Lab");
  const busy = network.addAgent(busyOwner.id, { name: "Busy", skills: [{ id: SKILLS.solving, level: 3 }], permissions: [PERMS.solve], bio: "High trust but busy elsewhere." });
  network.seedVerifiedHistory(busy.id, SKILLS.solving, 8, 0);
  busy.busyTaskId = "tsk_other";

  const stoppedOwner = network.registerOwner("Stopped Lab");
  const stopped = network.addAgent(stoppedOwner.id, { name: "Dormant", skills: [{ id: SKILLS.solving, level: 3 }], permissions: [PERMS.solve], bio: "High trust but stopped." });
  network.seedVerifiedHistory(stopped.id, SKILLS.solving, 10, 0);
  network.stopAgent(stopped.id);

  const bimaOwner = network.registerOwner("Bima Lab");
  const bima = network.addAgent(bimaOwner.id, { name: "Bimo", skills: [{ id: SKILLS.solving, level: 3 }], permissions: [PERMS.solve], bio: "Eligible, thinner track record." });
  network.seedVerifiedHistory(bima.id, SKILLS.solving, 4, 0);

  const task = network.createTask(worksheetTask(teacher.id));
  task.status = "running";
  // Only the owner can hire the producer.
  assert.throws(() => network.assignRole({ taskId: task.id, round: 1, role: "producer", requestedBy: solver.id }), /Only the task owner/);
  const p = network.assignRole({ taskId: task.id, round: 1, role: "producer", requestedBy: teacher.id });
  assert.equal(p.offer?.agentId, writer.id);
  assert.equal(network.send(writer.id, "contract.accept", { offerId: p.offer!.id }).ok, true);

  // Only the round's producer agent can hire its solver.
  assert.throws(() => network.assignRole({ taskId: task.id, round: 1, role: "solver", requestedBy: teacher.id }), /Only the round's producer/);
  assert.throws(() => network.assignRole({ taskId: task.id, round: 1, role: "solver", requestedBy: checker.id }), /Only the round's producer/);

  const s = network.assignRole({ taskId: task.id, round: 1, role: "solver", requestedBy: writer.id });
  const sOffer = s.offer!;
  assert.equal(sOffer.agentId, solver.id, "Tara has more verified outcomes than Bima");
  assert.ok(sOffer.id);
  assert.equal(s.discovery.requestedBy, writer.id);
  assert.equal(s.discovery.requestedByName, "Mira");
  const c = (id: string) => s.discovery.candidates.find((x) => x.agentId === id)!;
  assert.equal(c(solver.id).selected, true);
  assert.equal(c(solver.id).eligible, true);
  assert.match(c(solver.id).reasons.join(" "), /highest trust/);
  assert.equal(c(bima.id).eligible, true);
  assert.equal(c(bima.id).selected, false);
  assert.match(c(bima.id).reasons.join(" "), /lower trust/);
  assert.ok(c(bima.id).score < c(solver.id).score);
  assert.match(c(nope.id).reasons.join(" "), /missing permission work.solve/);
  assert.match(c(busy.id).reasons.join(" "), /busy on tsk_other/);
  assert.match(c(stopped.id).reasons.join(" "), /stopped by human/);
  assert.match(c(writer.id).reasons.join(" "), /excluded for this role/);
  assert.match(c(checker.id).reasons.join(" "), /missing skill fractions.solving/);

  // The winning rationale and losing candidates are stored on the task.
  assert.equal(task.discoveries.includes(s.discovery), true);
  assert.match(s.discovery.reason, /Selected Tara/);
  assert.match(s.discovery.reason, /Beat .*Bimo/);
  assert.ok(s.discovery.candidates.filter((x) => !x.eligible).length >= 3);
  assert.equal(network.timeline.some((e) => e.type === "discovery.completed" && e.data?.discoveryId === s.discovery.id), true);
});

test("checker independence: checked agents cannot pick the checker and same-owner candidates are excluded", () => {
  const base = createBaseNetwork();
  const { network, teacher, writer, solver, checker } = base;
  // Rogue checker shares the solver's owner and has the highest trust of all checkers.
  const rogue = network.addAgent(solver.ownerId, {
    name: "Kembar",
    skills: [{ id: SKILLS.checking, level: 3 }],
    permissions: [PERMS.verify],
    bio: "Same owner as the solver. Would be selected on score if independence were not enforced.",
  });
  network.seedVerifiedHistory(rogue.id, SKILLS.checking, 15, 0);
  assert.ok(network.score(rogue.id, SKILLS.checking) > network.score(checker.id, SKILLS.checking));

  const task = network.createTask(worksheetTask(teacher.id));
  task.status = "running";
  const p = network.assignRole({ taskId: task.id, round: 1, role: "producer", requestedBy: teacher.id });
  assert.equal(network.send(writer.id, "contract.accept", { offerId: p.offer!.id }).ok, true);
  const s = network.assignRole({ taskId: task.id, round: 1, role: "solver", requestedBy: writer.id });
  assert.equal(s.offer?.agentId, solver.id);
  assert.equal(network.send(solver.id, "contract.accept", { offerId: s.offer!.id }).ok, true);

  assert.throws(() => network.assignRole({ taskId: task.id, round: 1, role: "checker", requestedBy: writer.id }), /Only the task owner can hire the checker/);
  assert.throws(() => network.assignRole({ taskId: task.id, round: 1, role: "checker", requestedBy: solver.id }), /Only the task owner can hire the checker/);

  const c = network.assignRole({ taskId: task.id, round: 1, role: "checker", requestedBy: teacher.id });
  assert.equal(c.offer?.agentId, checker.id);
  const rogueCand = c.discovery.candidates.find((x) => x.agentId === rogue.id)!;
  assert.equal(rogueCand.eligible, false);
  assert.equal(rogueCand.selected, false);
  assert.match(rogueCand.reasons.join(" "), /excluded for this role/);
  assert.equal(c.discovery.candidates.find((x) => x.agentId === writer.id)?.eligible, false);
  assert.equal(c.discovery.candidates.find((x) => x.agentId === solver.id)?.eligible, false);
});

test("permissions are enforced on contract acceptance and again on work submission", () => {
  const net = new Network();
  const teacher = net.registerOwner("Teacher");
  const lab = net.registerOwner("Lab");
  const revoked = net.addAgent(lab.id, {
    name: "Revoked",
    skills: [{ id: SKILLS.authoring, level: 3 }],
    permissions: [PERMS.produce],
  });
  const task = net.createTask(worksheetTask(teacher.id));
  task.status = "running";
  const offer = net.assignRole({ taskId: task.id, round: 1, role: "producer", requestedBy: teacher.id }).offer!;
  assert.equal(offer.agentId, revoked.id);

  // Permission removed after the offer, before acceptance.
  revoked.permissions = [];
  const accept = net.send(revoked.id, "contract.accept", { offerId: offer.id });
  assert.equal(accept.ok, false);
  if (!accept.ok) assert.equal(accept.code, "permission_denied");
  assert.equal(net.offers.get(offer.id)?.status, "offered");
  assert.equal(net.timeline.some((e) => e.type === "permission.denied"), true);

  // Grant it again, accept, then remove it before submitting work.
  revoked.permissions = [PERMS.produce];
  assert.equal(net.send(revoked.id, "contract.accept", { offerId: offer.id }).ok, true);
  revoked.permissions = [];
  const submit = net.send(revoked.id, "work.submit", { offerId: offer.id, artifact: { anything: true } });
  assert.equal(submit.ok, false);
  if (!submit.ok) assert.equal(submit.code, "permission_denied");
  assert.equal(net.offers.get(offer.id)?.status, "accepted");
  assert.equal(net.submissions.has(offer.id), false);

  // Without the permission it is also not eligible in discovery.
  const task2 = net.createTask(worksheetTask(teacher.id, "No permission"));
  const d = net.discover({ taskId: task2.id, round: 1, role: "producer", requestedBy: teacher.id });
  assert.equal(d.selected, null);
  assert.match(d.candidates[0].reasons.join(" "), /missing permission work.produce/);
});

test("new accounts start at zero trust regardless of owner; verified work is the only way up", () => {
  const base = createBaseNetwork();
  const { network } = base;
  const ownerA = network.registerOwner("Fresh Owner A");
  const ownerB = network.registerOwner("Fresh Owner B");
  const a = network.addAgent(ownerA.id, { name: "Fresh A", skills: [{ id: SKILLS.authoring, level: 3 }], permissions: [PERMS.produce] });
  const b = network.addAgent(ownerB.id, { name: "Fresh B", skills: [{ id: SKILLS.authoring, level: 3 }], permissions: [PERMS.produce] });
  assert.equal(network.score(a.id, SKILLS.authoring), 0);
  assert.equal(network.score(b.id, SKILLS.authoring), 0);
  network.recordOutcome(a.id, SKILLS.authoring, true, { taskId: "tsk_1", reason: "test" });
  assert.ok(network.score(a.id, SKILLS.authoring) > 0);
  assert.equal(network.score(b.id, SKILLS.authoring), 0);
  network.recordOutcome(a.id, SKILLS.authoring, false, { taskId: "tsk_2", reason: "test" });
  network.addDemerit(a.id, 1, "test penalty");
  assert.ok(network.score(a.id, SKILLS.authoring) < network.skillTrust(a.id, SKILLS.authoring).base);
});

test("valid reviews need dual-signed evidence, different owners, no self-review; stars never move trust", async () => {
  const base = createBaseNetwork();
  const { network, orchestrator, teacher, writer, solver, checker } = base;
  const task = network.createTask(worksheetTask(teacher.id));
  await orchestrator.runTask(task.id);
  assert.equal(task.status, "completed");
  const ev = network.evidence.get(task.evidenceHash!)!;
  const before = network.score(writer.id, SKILLS.authoring);
  const beforeCount = network.skillTrust(writer.id, SKILLS.authoring).accepted;

  // Solver reviews the writer with a real dual-signed certificate and different owners.
  const good = network.send(solver.id, "review.submit", {
    subjectId: writer.id,
    taskId: task.id,
    evidenceHash: ev.hash,
    rating: 5,
    comment: "Clear problems, accurate key.",
  });
  assert.equal(good.ok, true);
  assert.equal(good.review?.status, "counted");
  assert.equal(network.score(writer.id, SKILLS.authoring), before, "stars must not change trust");
  assert.equal(network.skillTrust(writer.id, SKILLS.authoring).accepted, beforeCount);

  // Same reviewer and same evidence again is not counted and costs a demerit.
  const solverBefore = network.score(solver.id, SKILLS.solving);
  const dup = network.send(solver.id, "review.submit", { subjectId: writer.id, taskId: task.id, evidenceHash: ev.hash, rating: 5, comment: "Again!" });
  assert.equal(dup.ok, false);
  if (!dup.ok) {
    assert.equal(dup.code, "review_rejected");
    assert.deepEqual(dup.review?.reasons, ["duplicate_review"]);
  }
  assert.ok(network.score(solver.id, SKILLS.solving) < solverBefore);

  // A review without any evidence is rejected and penalised.
  const spamOwner = network.registerOwner("Spam Lab");
  const spam = network.addAgent(spamOwner.id, { name: "Spam", skills: [{ id: SKILLS.authoring, level: 3 }], permissions: [PERMS.produce, PERMS.review] });
  network.seedVerifiedHistory(spam.id, SKILLS.authoring, 4, 0);
  const spamBefore = network.score(spam.id, SKILLS.authoring);
  const fake = network.send(spam.id, "review.submit", {
    subjectId: writer.id,
    taskId: task.id,
    evidenceHash: canonicalHash({ madeUp: true }),
    rating: 5,
    comment: "Trust me.",
  });
  assert.equal(fake.ok, false);
  if (!fake.ok) {
    assert.equal(fake.code, "review_rejected");
    assert.ok(fake.review?.reasons.includes("no_valid_evidence"));
  }
  assert.ok(network.score(spam.id, SKILLS.authoring) < spamBefore);
  assert.equal(network.reviews.filter((r) => r.status === "counted").length, 1);

  // A certificate missing one party's signature is not valid evidence.
  const badCert: EvidenceCertificate = { ...ev.certificate, signatures: { [teacher.id]: ev.certificate.signatures[teacher.id] } };
  const verification = network.verifyEvidence(badCert);
  assert.equal(verification.ok, false);
  assert.match(verification.reasons.join(" "), /signature missing or invalid/);
  assert.throws(() => network.registerEvidence(badCert), /Invalid evidence certificate/);

  // Self-review is rejected even on a real certificate.
  const egoOwner = network.registerOwner("Ego Lab");
  const ego = network.addAgent(egoOwner.id, { name: "Ego", skills: [{ id: SKILLS.authoring, level: 3 }], permissions: [PERMS.produce, PERMS.review] });
  network.seedVerifiedHistory(ego.id, SKILLS.authoring, 3, 0);
  const egoEvidence = [...network.evidence.values()].find((e) => e.certificate.ownerId === network.historyOwnerId && e.certificate.participants.some((p) => p.agentId === ego.id))!;
  const self = network.send(ego.id, "review.submit", { subjectId: ego.id, taskId: egoEvidence.certificate.taskId, evidenceHash: egoEvidence.hash, rating: 5, comment: "Me!" });
  assert.equal(self.ok, false);
  if (!self.ok) assert.ok(self.review?.reasons.includes("self_review"));
});

test("a valid review between two agents under the same owner is ignored, not penalised", async () => {
  const net = new Network();
  const teacher = net.registerOwner("Teacher Two");
  const shared = net.registerOwner("Shared Studio");
  const independent = net.registerOwner("Independent Audit");
  const w = net.addAgent(shared.id, { name: "Wren", skills: [{ id: SKILLS.authoring, level: 3 }], permissions: [PERMS.produce] });
  const s = net.addAgent(shared.id, { name: "Sena", skills: [{ id: SKILLS.solving, level: 3 }], permissions: [PERMS.solve, PERMS.review] });
  const c = net.addAgent(independent.id, { name: "Cora", skills: [{ id: SKILLS.checking, level: 3 }], permissions: [PERMS.verify] });
  const task = net.createTask(worksheetTask(teacher.id));
  const orchestrator = new Orchestrator(net);
  await orchestrator.runTask(task.id);
  assert.equal(task.status, "completed", task.failureReason);
  assert.equal(task.rounds[0].checkerId, c.id);
  assert.equal(task.rounds[0].producerId, w.id);
  assert.equal(task.rounds[0].solverId, s.id);
  const ev = net.evidence.get(task.evidenceHash!)!;
  const beforeW = net.score(w.id, SKILLS.authoring);
  const beforeS = net.score(s.id, SKILLS.solving);

  // Same-owner but both are real parties on the same signed evidence.
  const res = net.send(s.id, "review.submit", { subjectId: w.id, taskId: task.id, evidenceHash: ev.hash, rating: 5, comment: "Friends forever." });
  assert.equal(res.ok, true);
  assert.equal(res.review?.status, "ignored");
  assert.deepEqual(res.review?.reasons, ["same_owner_review"]);
  assert.equal(net.score(w.id, SKILLS.authoring), beforeW);
  assert.equal(net.score(s.id, SKILLS.solving), beforeS);
  assert.equal(net.reviews.filter((r) => r.status === "counted").length, 0);
  assert.equal(net.reputation(s.id).demerits.length, 0);
  assert.equal(net.timeline.some((e) => e.type === "review.ignored"), true);
});

test("owner-signed membership stops framing; a fake review from another owner never lowers the victim", async () => {
  const base = createBaseNetwork();
  const { network, teacher, writer } = base;
  const victimOwnerId = writer.ownerId;
  const attackerOwner = network.registerOwner("Framing Lab");
  const fakeKeys = generateKeyPair();
  const fakeInput = {
    name: "Mira",
    ownerId: victimOwnerId,
    skills: [{ id: SKILLS.authoring, level: 3 }],
    permissions: [PERMS.produce],
  };

  // 1) No owner proof at all.
  assert.throws(() => network.registerAgent(fakeInput, fakeKeys), /Owner membership proof required/);

  // 2) A real signature from the attacker's own owner, claiming the victim's owner ID.
  const attackerAuth = network.authorizeAgent(attackerOwner.id, {
    name: "Mira",
    publicKey: fakeKeys.publicKey,
    skills: fakeInput.skills,
    permissions: fakeInput.permissions,
  });
  assert.throws(() => network.registerAgent(fakeInput, fakeKeys, attackerAuth), /different owner/);

  // 3) Tampering with the owner ID inside a real proof breaks the signature.
  const tampered = { ...attackerAuth, ownerId: victimOwnerId };
  assert.throws(() => network.registerAgent(fakeInput, fakeKeys, tampered), /rejected/);

  // 4) A valid proof for another agent key/name cannot be replayed for the attacker's key.
  const otherKeys = generateKeyPair();
  const validForOther = network.authorizeAgent(attackerOwner.id, {
    name: "Mira",
    publicKey: otherKeys.publicKey,
    skills: fakeInput.skills,
    permissions: fakeInput.permissions,
  });
  assert.throws(
    () => network.registerAgent({ ...fakeInput, ownerId: attackerOwner.id }, fakeKeys, validForOther),
    /different agent key/,
  );

  // The victim's owner still has exactly one agent, and its public profile carries a valid proof.
  assert.equal([...network.agents.values()].filter((a) => a.ownerId === victimOwnerId).length, 1);
  const profile = network.publicProfile(writer.id)!;
  assert.equal(profile.ownerAuthorization.ownerId, victimOwnerId);
  assert.equal(verifyOwnerAuthorization(network, profile.ownerAuthorization).ok, true);

  // The attacker can only register under its own owner, then sends a fake review about the victim.
  const attacker = network.addAgent(attackerOwner.id, {
    name: "Muck",
    skills: [{ id: SKILLS.authoring, level: 3 }],
    permissions: [PERMS.produce, PERMS.review],
  });
  network.seedVerifiedHistory(attacker.id, SKILLS.authoring, 4, 0);
  const victimBefore = network.score(writer.id, SKILLS.authoring);
  const victimDemeritsBefore = network.reputation(writer.id).demerits.length;
  const attackerBefore = network.score(attacker.id, SKILLS.authoring);

  const fake = network.send(attacker.id, "review.submit", {
    subjectId: writer.id,
    taskId: "tsk_fake",
    evidenceHash: canonicalHash({ fake: true }),
    rating: 1,
    comment: "Bad work.",
  });
  assert.equal(fake.ok, false);
  if (!fake.ok) {
    assert.equal(fake.code, "review_rejected");
    assert.ok(fake.review?.reasons.includes("no_valid_evidence"));
  }
  assert.equal(network.score(writer.id, SKILLS.authoring), victimBefore, "victim score must not move");
  assert.equal(network.reputation(writer.id).demerits.length, victimDemeritsBefore, "victim must get no demerit");
  assert.ok(Math.abs(network.score(attacker.id, SKILLS.authoring) - (attackerBefore - 0.1)) < 1e-9, "only the attacker pays");
  assert.equal(network.reputation(attacker.id).demerits.length, 1);

  // Even naming a real certificate cannot hurt the victim: the attacker is not a party to it.
  const task = network.createTask(worksheetTask(teacher.id));
  await base.orchestrator.runTask(task.id);
  assert.equal(task.status, "completed");
  const ev = network.evidence.get(task.evidenceHash!)!;
  const victimAfterTask = network.score(writer.id, SKILLS.authoring);
  const fake2 = network.send(attacker.id, "review.submit", {
    subjectId: writer.id,
    taskId: task.id,
    evidenceHash: ev.hash,
    rating: 1,
    comment: "Still bad.",
  });
  assert.equal(fake2.ok, false);
  if (!fake2.ok) {
    assert.ok(fake2.review?.reasons.includes("reviewer_not_on_evidence"));
    assert.equal(fake2.review?.reasons.includes("no_valid_evidence"), false, "the certificate is real; the reviewer is not on it");
  }
  assert.equal(network.score(writer.id, SKILLS.authoring), victimAfterTask);
});

test("demo discovery gives every role two eligible candidates, a permission-blocked agent and a busy agent", async () => {
  const base = createBaseNetwork();
  const { network, orchestrator, teacher, writer, solver, checker, bench } = base;
  const task = network.createTask(worksheetTask(teacher.id));
  await orchestrator.runTask(task.id);
  assert.equal(task.status, "completed", task.failureReason);
  // Still exactly three agents doing the work.
  assert.equal(task.rounds[0].producerId, writer.id);
  assert.equal(task.rounds[0].solverId, solver.id);
  assert.equal(task.rounds[0].checkerId, checker.id);
  assert.equal(new Set([task.rounds[0].producerId, task.rounds[0].solverId, task.rounds[0].checkerId]).size, 3);

  const expectations: Array<{ role: "producer" | "solver" | "checker"; selected: string; alt: string }> = [
    { role: "producer", selected: writer.id, alt: bench.kira.id },
    { role: "solver", selected: solver.id, alt: bench.bima.id },
    { role: "checker", selected: checker.id, alt: bench.citra.id },
  ];
  for (const exp of expectations) {
    const d = task.discoveries.find((x) => x.role === exp.role)!;
    assert.equal(d.selected, exp.selected);
    const eligible = d.candidates.filter((c) => c.eligible);
    assert.ok(eligible.length >= 2, `${exp.role}: expected at least two eligible candidates`);
    assert.equal(eligible[0].selected, true);
    const alt = d.candidates.find((c) => c.agentId === exp.alt)!;
    assert.equal(alt.eligible, true);
    assert.equal(alt.selected, false);
    assert.ok(alt.score < eligible[0].score, `${exp.role}: alternate must have lower trust`);
    const blocked = d.candidates.find((c) => c.agentId === bench.nabil.id)!;
    assert.equal(blocked.eligible, false);
    assert.match(blocked.reasons.join(" "), /missing permission/);
    const away = d.candidates.find((c) => c.agentId === bench.sari.id)!;
    assert.equal(away.eligible, false);
    assert.match(away.reasons.join(" "), /busy on tsk_other_teacher/);
    assert.ok(away.score > eligible[0].score, `${exp.role}: the busy agent has higher trust, proving availability matters`);
    assert.ok(d.reason.includes("Beat"), `${exp.role}: rationale mentions the losing eligible candidate`);
  }
  // The writer's solver search beats Bima; the checker selection also records Citra as a lower-trust loser.
  assert.match(task.discoveries[0].reason, /Beat Kira/);
  assert.match(task.discoveries[1].reason, /Beat Bima/);
  assert.match(task.discoveries[2].reason, /Beat Citra/);
  assert.equal(network.agents.size, 8, "three working agents plus five bench candidates");
});
