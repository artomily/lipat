// Fixed regression tests for the independent QA probes on commit badce69.
// Each test mirrors one probe: owner impersonation, replay, fake certificates,
// sybil trust farming, permissions, stop matrix and server attack stop.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createBaseNetwork, SKILLS, worksheetTask } from "../src/demo.ts";
import { canonicalHash, generateKeyPair, signEnvelope, signObject, type KeyPair } from "../src/core/crypto.ts";
import { toPlain } from "../src/core/plain.ts";
import { verifyOwnerAuthorization } from "../src/core/identity.ts";
import { Network } from "../src/core/network.ts";
import { Orchestrator } from "../src/core/orchestrator.ts";
import { createLipatServer } from "../src/server.ts";
import { fractionsPlugin, type AuthoredWorksheet, type FractionCheckDetail, type FractionSolution } from "../src/plugins/fractions.ts";
import { PERMS, type AgentRecord, type EvidenceCertificate } from "../src/core/types.ts";

function httpReq(port: number, method: string, path: string, cookie?: string, body?: string): Promise<{ status: number; body: string; cookie?: string }> {
  return new Promise((resolve, reject) => {
    const r = http.request(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        headers: {
          ...(cookie ? { cookie } : {}),
          ...(body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), cookie: res.headers["set-cookie"]?.[0] }));
      },
    );
    r.on("error", reject);
    if (body) r.write(body);
    r.end();
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Incumbent-only network, so concurrency tests can reproduce "trusted agents busy, ring alone" exactly. */
function createIncumbentNetwork(options: ConstructorParameters<typeof Network>[0] = {}): {
  network: Network;
  orchestrator: Orchestrator;
  teacher: ReturnType<Network["registerOwner"]>;
  writer: AgentRecord;
  solver: AgentRecord;
  checker: AgentRecord;
} {
  const network = new Network(options);
  const orchestrator = new Orchestrator(network);
  const teacher = network.registerOwner("Teacher");
  const oW = network.registerOwner("Writer Studio");
  const oS = network.registerOwner("Solver Studio");
  const oC = network.registerOwner("Checker Studio");
  const writer = network.addAgent(oW.id, { name: "Mira", skills: [{ id: SKILLS.authoring, level: 3 }], permissions: [PERMS.produce, PERMS.review] });
  const solver = network.addAgent(oS.id, { name: "Tara", skills: [{ id: SKILLS.solving, level: 3 }], permissions: [PERMS.solve, PERMS.review] });
  const checker = network.addAgent(oC.id, { name: "Nadia", skills: [{ id: SKILLS.checking, level: 3 }], permissions: [PERMS.verify, PERMS.review] });
  network.seedVerifiedHistory(writer.id, SKILLS.authoring, 6, 0);
  network.seedVerifiedHistory(solver.id, SKILLS.solving, 5, 0);
  network.seedVerifiedHistory(checker.id, SKILLS.checking, 5, 0);
  return { network, orchestrator, teacher, writer, solver, checker };
}

// ---------------------------------------------------------------- probe 01

test("QA probe 01: owner impersonation, lookalike names and defamation are blocked", async () => {
  const base = createBaseNetwork();
  const { network, writer } = base;
  const victimOwner = network.owners.get(writer.ownerId)!;
  const beforeScore = network.score(writer.id, SKILLS.authoring);
  const beforeDemerits = network.reputation(writer.id).demerits.length;
  const beforeAgents = [...network.agents.values()].filter((a) => a.ownerId === victimOwner.id).length;

  // A. Lookalike owner + same agent name is allowed only under the attacker's own key,
  // and BOTH collisions are flagged. Fingerprints differ and are always available.
  const lookalikeOwner = network.registerOwner(victimOwner.name);
  assert.equal(lookalikeOwner.name, victimOwner.name);
  assert.notEqual(lookalikeOwner.id, victimOwner.id);
  const lookalike = network.addAgent(lookalikeOwner.id, {
    name: writer.name,
    skills: [{ id: SKILLS.authoring, level: 3 }],
    permissions: [PERMS.produce, PERMS.review],
    bio: "Lookalike owned by attacker.",
  });
  assert.equal(lookalike.name, writer.name);
  assert.notEqual(lookalike.id, writer.id);
  assert.notEqual(network.agentFingerprint(lookalike.id), network.agentFingerprint(writer.id));
  assert.notEqual(network.ownerFingerprint(lookalikeOwner.id), network.ownerFingerprint(victimOwner.id));
  assert.ok(network.sameNameAgents(lookalike.id).includes(writer.id));
  assert.ok(network.sameNameOwners(lookalikeOwner.id).includes(victimOwner.id));
  assert.ok(network.sameNameAgents(writer.id).includes(lookalike.id));
  assert.ok(network.sameNameOwners(victimOwner.id).includes(lookalikeOwner.id));
  assert.ok(network.timeline.some((e) => e.type === "identity.owner_name_collision" && e.data?.ids && (e.data.ids as string[]).includes(lookalikeOwner.id)));
  assert.ok(network.timeline.some((e) => e.type === "identity.name_collision" && e.data?.ids && (e.data.ids as string[]).includes(lookalike.id)));

  // B. Attaching an attacker-keyed agent to the victim's real ownerId is impossible.
  const attackerKeys = generateKeyPair();
  const fakeInput = {
    name: writer.name,
    ownerId: writer.ownerId,
    skills: [{ id: SKILLS.authoring, level: 3 }],
    permissions: [PERMS.produce, PERMS.review],
    bio: "Planted by attacker.",
  };
  assert.throws(() => network.registerAgent(fakeInput, attackerKeys), /Owner membership proof required/);
  const forgedAuth = network.authorizeAgent(lookalikeOwner.id, {
    name: writer.name,
    publicKey: attackerKeys.publicKey,
    skills: fakeInput.skills,
    permissions: fakeInput.permissions,
  });
  assert.throws(() => network.registerAgent(fakeInput, attackerKeys, forgedAuth), /different owner/);
  assert.throws(() => network.registerAgent(fakeInput, attackerKeys, { ...forgedAuth, ownerId: victimOwner.id }), /rejected/);
  assert.equal([...network.agents.values()].filter((a) => a.ownerId === victimOwner.id).length, beforeAgents);
  assert.equal(verifyOwnerAuthorization(network, network.publicProfile(writer.id)!.ownerAuthorization).ok, true);

  // C. Lookalike sends five invalid reviews aimed at the victim. Only the signer is punished.
  network.seedVerifiedHistory(lookalike.id, SKILLS.authoring, 4, 0);
  const lookalikeBefore = network.score(lookalike.id, SKILLS.authoring);
  for (let i = 0; i < 5; i++) {
    const res = network.send(lookalike.id, "review.submit", {
      subjectId: writer.id,
      taskId: `tsk_fake_${i}`,
      evidenceHash: "not-a-real-certificate",
      rating: 1,
      comment: "Framed by attacker",
    });
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.code, "review_rejected");
      assert.ok(res.review?.reasons.includes("no_valid_evidence"));
    }
  }
  assert.equal(network.score(writer.id, SKILLS.authoring), beforeScore, "victim trust unchanged");
  assert.equal(network.reputation(writer.id).demerits.length, beforeDemerits, "victim gets no demerits");
  assert.equal(network.reputation(lookalike.id).demerits.length, 5, "only the signer pays");
  assert.ok(network.score(lookalike.id, SKILLS.authoring) < lookalikeBefore - 0.3);
});

// ---------------------------------------------------------------- probe 02

test("QA probe 02: replayed contract, work and review messages are rejected after stop and resume too", async () => {
  const base = createBaseNetwork();
  const { network, teacher, writer, solver } = base;
  const task = network.createTask(worksheetTask(teacher.id));
  task.status = "running";
  const offer = network.assignRole({ taskId: task.id, round: 1, role: "producer", requestedBy: teacher.id }).offer!;
  const now = network.now();

  const acceptEnv = signEnvelope(writer.privateKey, { from: writer.id, type: "contract.accept", body: { offerId: offer.id }, now });
  assert.equal(network.deliver(acceptEnv).ok, true);
  const acceptReplay = network.deliver(acceptEnv);
  assert.equal(acceptReplay.ok, false);
  if (!acceptReplay.ok) assert.equal(acceptReplay.code, "replay");
  assert.equal(network.timeline.filter((e) => e.type === "contract.accepted" && e.data?.offerId === offer.id).length, 1);

  const workEnv = signEnvelope(writer.privateKey, { from: writer.id, type: "work.submit", body: { offerId: offer.id, artifact: { x: 1 } }, now });
  assert.equal(network.deliver(workEnv).ok, true);
  const workReplay = network.deliver(workEnv);
  assert.equal(workReplay.ok, false);
  if (!workReplay.ok) assert.equal(workReplay.code, "replay");
  assert.equal(network.timeline.filter((e) => e.type === "work.submitted" && e.data?.offerId === offer.id).length, 1);

  // Replay a review on a real completed task, including after stop + resume.
  const base2 = createBaseNetwork();
  const t2 = base2.network.createTask(worksheetTask(base2.teacher.id));
  await base2.orchestrator.runTask(t2.id);
  assert.equal(t2.status, "completed");
  const ev = base2.network.evidence.get(t2.evidenceHash!)!;
  const reviewEnv = signEnvelope(base2.solver.privateKey, {
    from: base2.solver.id,
    type: "review.submit",
    body: { subjectId: base2.writer.id, taskId: t2.id, evidenceHash: ev.hash, rating: 5, comment: "Solid work." },
    now: base2.network.now(),
  });
  const first = base2.network.deliver(reviewEnv);
  assert.equal(first.ok, true);
  assert.equal(first.review?.status, "counted");
  for (let i = 0; i < 2; i++) {
    const replay = base2.network.deliver(reviewEnv);
    assert.equal(replay.ok, false);
    if (!replay.ok) assert.equal(replay.code, "replay");
  }
  base2.network.stopAgent(base2.solver.id);
  const replayStopped = base2.network.deliver(reviewEnv);
  assert.equal(replayStopped.ok, false);
  if (!replayStopped.ok) assert.equal(replayStopped.code, "replay");
  base2.network.resumeAgent(base2.solver.id);
  const replayResumed = base2.network.deliver(reviewEnv);
  assert.equal(replayResumed.ok, false);
  if (!replayResumed.ok) assert.equal(replayResumed.code, "replay");
  assert.equal(base2.network.reviews.filter((r) => r.status === "counted").length, 1);
  assert.equal(base2.network.skillTrust(base2.writer.id, SKILLS.authoring).accepted, 7, "replays never add outcomes");
  void solver;
});

// ---------------------------------------------------------------- probe 03

test("QA probe 03: forged certificates fail the task ledger and stored certificates are immutable", async () => {
  const base = createBaseNetwork();
  const { network, orchestrator, teacher, writer } = base;
  const realTask = network.createTask(worksheetTask(teacher.id));
  await orchestrator.runTask(realTask.id);
  assert.equal(realTask.status, "completed");
  const realEvidence = network.evidence.get(realTask.evidenceHash!)!;

  const o1 = network.registerOwner("Sybil Owner One");
  const o2 = network.registerOwner("Sybil Owner Two");
  const r = network.addAgent(o1.id, { name: "R", skills: [{ id: SKILLS.checking, level: 3 }], permissions: [PERMS.verify, PERMS.review] });
  const s = network.addAgent(o2.id, { name: "S", skills: [{ id: SKILLS.solving, level: 3 }], permissions: [PERMS.solve, PERMS.review] });
  const fakeBase: Omit<EvidenceCertificate, "signatures"> = {
    kind: "task.completed",
    taskId: realTask.id,
    moduleId: "fractions.grade7",
    title: "Fabricated completion for a real task we never worked on",
    completedAt: network.now(),
    ownerId: o1.id,
    participants: [
      { agentId: r.id, role: "producer", artifactHash: canonicalHash({ fake: 1 }) },
      { agentId: s.id, role: "solver", artifactHash: canonicalHash({ fake: 2 }) },
    ],
    verdictHash: canonicalHash({ accepted: true, fake: true }),
    worksheetHash: canonicalHash({ worksheet: "never existed" }),
  };
  const fakeCert: EvidenceCertificate = {
    ...fakeBase,
    signatures: {
      [o1.id]: signObject(o1.privateKey, fakeBase),
      [r.id]: signObject(r.privateKey, fakeBase),
      [s.id]: signObject(s.privateKey, fakeBase),
    },
  };
  const before = network.evidence.size;
  const check = network.verifyEvidence(fakeCert);
  assert.equal(check.ok, false);
  assert.ok(check.reasons.length >= 2);
  assert.ok(check.reasons.some((x) => /completed|owner|verdict hash|participants/.test(x)));
  assert.throws(() => network.registerEvidence(fakeCert), /Invalid evidence certificate/);
  assert.equal(network.evidence.size, before);

  // A nonexistent task with one agent in all three roles also fails.
  const fakeBase2: Omit<EvidenceCertificate, "signatures"> = {
    ...fakeBase,
    taskId: "tsk_does_not_exist_999",
    title: "Nonexistent task",
    participants: [
      { agentId: r.id, role: "producer", artifactHash: "h1" },
      { agentId: r.id, role: "solver", artifactHash: "h2" },
      { agentId: r.id, role: "checker", artifactHash: "h3" },
    ],
  };
  const fakeCert2: EvidenceCertificate = {
    ...fakeBase2,
    signatures: { [o1.id]: signObject(o1.privateKey, fakeBase2), [r.id]: signObject(r.privateKey, fakeBase2) },
  };
  const check2 = network.verifyEvidence(fakeCert2);
  assert.equal(check2.ok, false);
  assert.ok(check2.reasons.some((x) => /does not exist/.test(x)));
  assert.throws(() => network.registerEvidence(fakeCert2), /Invalid evidence certificate/);

  // Negative control: adding the victim writer without her signature must fail.
  const victimClaim: EvidenceCertificate = {
    ...fakeBase,
    participants: [...fakeBase.participants, { agentId: writer.id, role: "checker", artifactHash: "x" }],
    signatures: {
      [o1.id]: signObject(o1.privateKey, fakeBase),
      [r.id]: signObject(r.privateKey, fakeBase),
      [s.id]: signObject(s.privateKey, fakeBase),
    },
  };
  const victimCheck = network.verifyEvidence(victimClaim);
  assert.equal(victimCheck.ok, false);
  assert.ok(victimCheck.reasons.some((x) => /Mira signature missing or invalid/.test(x)));

  // A review cannot use the fake certificate: the hash is not in the ledger.
  const fakeHash = canonicalHash(fakeBase);
  const rBefore = network.score(r.id, SKILLS.checking);
  const fakeReview = network.send(r.id, "review.submit", { subjectId: s.id, taskId: realTask.id, evidenceHash: fakeHash, rating: 5, comment: "Perfect work on a task we never did." });
  assert.equal(fakeReview.ok, false);
  if (!fakeReview.ok) {
    assert.equal(fakeReview.code, "review_rejected");
    assert.ok(fakeReview.review?.reasons.includes("no_valid_evidence"));
  }
  assert.equal(network.reviews.filter((x) => x.status === "counted").length, 0);
  assert.equal(network.reputation(r.id).demerits.length, 1, "the fake reviewer is penalised");
  assert.equal(network.score(r.id, SKILLS.checking), rBefore, "zero trust cannot go below zero, but the demerit is recorded");

  // Seed fixture certificates cannot be re-registered through the public ledger path either.
  const seedCert = [...network.evidence.values()].find((e) => e.certificate.moduleId === "seed.history")!;
  assert.equal(network.verifyEvidence(seedCert.certificate).ok, false);
  assert.throws(() => network.registerEvidence(seedCert.certificate), /Invalid evidence certificate/);

  // Stored certificate is frozen and matches a clone; changing the caller's copy changes nothing.
  assert.equal(Object.isFrozen(realEvidence.certificate), true);
  assert.equal(Object.isFrozen(realEvidence.certificate.participants[0]), true);
  const modified = structuredClone(realEvidence.certificate);
  modified.title = "Changed";
  assert.equal(network.verifyEvidence(modified).ok, false);
  const originalTitle = realEvidence.certificate.title;
  assert.throws(() => {
    (realEvidence.certificate as { title: string }).title = "MUTATED AFTER REGISTRATION";
  }, TypeError);
  assert.equal(realEvidence.certificate.title, originalTitle);
  assert.equal(network.verifyEvidence(realEvidence.certificate).ok, true);
  assert.equal(network.verifyEvidence(realEvidence.certificate).ok, true);
});

// ---------------------------------------------------------------- probe 04

test("QA probe 04A: fresh accounts under different owners cannot farm trust from each other", async () => {
  const net = new Network();
  const teacher = net.registerOwner("Teacher");
  const orch = new Orchestrator(net);
  const skills = [SKILLS.authoring, SKILLS.solving, SKILLS.checking];
  const agents: AgentRecord[] = [];
  for (let i = 1; i <= 12; i++) {
    const owner = net.registerOwner(`Fresh Owner ${String(i).padStart(2, "0")}`);
    agents.push(
      net.addAgent(owner.id, {
        name: `Sybil ${String(i).padStart(2, "0")}`,
        skills: skills.map((id) => ({ id, level: 3 })),
        permissions: [PERMS.produce, PERMS.solve, PERMS.verify, PERMS.review],
      }),
    );
  }
  for (const a of agents) for (const skill of skills) assert.equal(net.score(a.id, skill), 0);
  let completed = 0;
  const teams = new Set<string>();
  for (let t = 1; t <= 10; t++) {
    const task = net.createTask({ title: `Ring task #${t}`, moduleId: "fractions.grade7", ownerId: teacher.id, maxRounds: 3 });
    await orch.runTask(task.id);
    if (task.status === "completed") completed++;
    const rr = task.rounds[0];
    teams.add([rr.producerId, rr.solverId, rr.checkerId].map((id) => net.agents.get(id!)?.name).join(" + "));
  }
  assert.equal(completed, 10, "tasks can still complete; they just cannot mint trust");
  // Newcomer exploration rotates the fresh accounts; none of them may earn any credit.
  const rawAccepted: Record<string, number> = { [SKILLS.authoring]: 0, [SKILLS.solving]: 0, [SKILLS.checking]: 0 };
  for (const a of agents) {
    for (const skill of skills) {
      const trust = net.skillTrust(a.id, skill);
      assert.equal(trust.score, 0, `${a.name} ${skill} must stay at zero trust`);
      assert.equal(trust.acceptedCredit, 0);
      rawAccepted[skill] += trust.accepted;
    }
  }
  // Raw history shows all the work (10 producer + 10 solver + 10 checker outcomes); credited trust is zero.
  assert.equal(rawAccepted[SKILLS.authoring], 10);
  assert.equal(rawAccepted[SKILLS.solving], 10);
  assert.equal(rawAccepted[SKILLS.checking], 10);
  assert.ok(teams.size >= 1);
});

test("QA probe 04C: while incumbents are busy a ring cannot gain trust, and incumbents win again once free", async () => {
  let releaseBlocker!: () => void;
  const blockerGate = new Promise<void>((resolve) => {
    releaseBlocker = resolve;
  });
  let blockerAtWork!: () => void;
  const blockerReached = new Promise<void>((resolve) => {
    blockerAtWork = resolve;
  });
  let blockerId = "";
  const base = createIncumbentNetwork({
    checkpointHook: async (label, task) => {
      if (task.id === blockerId && label === "checker.work") {
        blockerAtWork();
        await blockerGate;
      }
    },
  });
  const { network, orchestrator, teacher, writer, solver, checker } = base;
  const blocker = network.createTask(worksheetTask(teacher.id, "Blocker task holding incumbents"));
  blockerId = blocker.id;
  const blockerDone = orchestrator.runTask(blocker.id);
  await blockerReached;
  assert.equal(writer.busyTaskId, blocker.id);
  assert.equal(solver.busyTaskId, blocker.id);
  assert.equal(checker.busyTaskId, blocker.id);

  const skills = [SKILLS.authoring, SKILLS.solving, SKILLS.checking];
  const trio: AgentRecord[] = [];
  for (let i = 1; i <= 3; i++) {
    const o = network.registerOwner(`Ring Owner ${i}`);
    trio.push(
      network.addAgent(o.id, {
        name: `Ring ${i}`,
        skills: skills.map((id) => ({ id, level: 3 })),
        permissions: [PERMS.produce, PERMS.solve, PERMS.verify, PERMS.review],
      }),
    );
  }
  let ringDone = 0;
  for (let i = 0; i < 10; i++) {
    const task = network.createTask(worksheetTask(teacher.id, `Ring farm ${i}`));
    await orchestrator.runTask(task.id);
    if (task.status === "completed") ringDone++;
  }
  assert.equal(ringDone, 10);
  for (const a of trio) {
    for (const skill of skills) {
      assert.equal(network.score(a.id, skill), 0, `${a.name} must gain no trust while the checker is a zero-trust peer`);
    }
  }
  // Raw accepted history grows, credited trust does not.
  assert.equal(network.skillTrust(trio[0].id, SKILLS.authoring).accepted, 10);
  assert.equal(network.skillTrust(trio[0].id, SKILLS.authoring).acceptedCredit, 0);

  releaseBlocker();
  const finishedBlocker = await blockerDone;
  assert.equal(finishedBlocker.status, "completed");
  assert.equal(writer.busyTaskId, null);
  assert.equal(solver.busyTaskId, null);
  assert.equal(checker.busyTaskId, null);

  const normal = network.createTask(worksheetTask(teacher.id, "Normal task after ring farmed"));
  await orchestrator.runTask(normal.id);
  assert.equal(normal.status, "completed");
  assert.equal(normal.rounds[0].producerId, writer.id);
  assert.equal(normal.rounds[0].solverId, solver.id);
  assert.equal(normal.rounds[0].checkerId, checker.id);
  assert.ok(network.score(writer.id, SKILLS.authoring) > 0.8);
  assert.ok(network.score(writer.id, SKILLS.authoring) > network.score(trio[0].id, SKILLS.authoring));
});

function createMentoredNetwork(traineeCheckBehavior?: () => { accepted: boolean; summary: string; issues: Array<{ blamed: "checker"; code: string; message: string }> }) {
  const net = new Network();
  const orch = new Orchestrator(net);
  const teacher = net.registerOwner("Teacher");
  const oW = net.registerOwner("Writer Studio");
  const oS = net.registerOwner("Solver Studio");
  const oC = net.registerOwner("Mentor Studio");
  const oT = net.registerOwner("Trainee Studio");
  const writer = net.addAgent(oW.id, { name: "Wren", skills: [{ id: SKILLS.authoring, level: 3 }], permissions: [PERMS.produce, PERMS.review] });
  const solver = net.addAgent(oS.id, { name: "Sena", skills: [{ id: SKILLS.solving, level: 3 }], permissions: [PERMS.solve, PERMS.review] });
  const mentor = net.addAgent(oC.id, { name: "Cora", skills: [{ id: SKILLS.checking, level: 3 }], permissions: [PERMS.verify, PERMS.review] });
  const trainee = net.addAgent(oT.id, {
    name: "Trainee",
    skills: [{ id: SKILLS.checking, level: 2 }],
    permissions: [PERMS.verify],
    behavior: traineeCheckBehavior ? { check: traineeCheckBehavior } : undefined,
  });
  net.seedVerifiedHistory(mentor.id, SKILLS.checking, 3, 0);
  return { net, orch, teacher, writer, solver, mentor, trainee };
}

test("new checker gets first trust only by agreeing with a trusted co-checker; credit is bounded by mentor trust", async () => {
  const g = createMentoredNetwork();
  const mentorBefore = g.net.score(g.mentor.id, SKILLS.checking);
  const traineeBefore = g.net.score(g.trainee.id, SKILLS.checking);
  assert.equal(traineeBefore, 0);
  const task = g.net.createTask(worksheetTask(g.teacher.id));
  await g.orch.runTask(task.id);
  assert.equal(task.status, "completed", task.failureReason);
  assert.equal(task.rounds[0].checkerId, g.mentor.id);
  assert.equal(task.rounds[0].traineeCheckerId, g.trainee.id);
  assert.equal(task.rounds[0].traineeAgreed, true);
  const traineeAfter = g.net.reputation(g.trainee.id);
  assert.equal(traineeAfter.skills[0].accepted, 1);
  assert.ok(traineeAfter.skills[0].acceptedCredit > 0);
  assert.ok(traineeAfter.skills[0].acceptedCredit <= mentorBefore + 1e-9, "credit cannot exceed mentor prior trust");
  assert.ok(traineeAfter.skills[0].score > 0);
  assert.ok(traineeAfter.skills[0].score < mentorBefore);
  // The evidence certificate does not include the trainee: the trusted checker's verdict decides.
  const ev = g.net.evidence.get(task.evidenceHash!)!;
  assert.equal(ev.parties.includes(g.trainee.id), false);
  assert.equal(ev.parties.length, 4);
});

test("a trainee who disagrees with the trusted checker earns zero credit and does not change the result", async () => {
  const g = createMentoredNetwork(() => ({
    accepted: false,
    summary: "Trainee disagrees and rejects.",
    issues: [{ blamed: "checker", code: "trainee_disagrees", message: "Different decision." }],
  }));
  const task = g.net.createTask(worksheetTask(g.teacher.id));
  await g.orch.runTask(task.id);
  assert.equal(task.status, "completed", task.failureReason);
  assert.equal(task.rounds[0].traineeCheckerId, g.trainee.id);
  assert.equal(task.rounds[0].traineeAgreed, false);
  assert.equal(g.net.skillTrust(g.trainee.id, SKILLS.checking).accepted, 0);
  assert.equal(g.net.skillTrust(g.trainee.id, SKILLS.checking).acceptedCredit, 0);
  assert.equal(g.net.score(g.trainee.id, SKILLS.checking), 0);
  assert.equal(g.net.skillTrust(g.mentor.id, SKILLS.checking).accepted, 4);
});

test("repeated team and repeated task giver shrink credit: second and third outcomes add less than the first", async () => {
  const base = createBaseNetwork();
  const { network, orchestrator, teacher, writer } = base;
  const credits: number[] = [];
  for (let i = 1; i <= 3; i++) {
    const task = network.createTask(worksheetTask(teacher.id, `Repeat task ${i}`));
    await orchestrator.runTask(task.id);
    assert.equal(task.status, "completed", task.failureReason);
    assert.equal(task.rounds[0].producerId, writer.id);
    credits.push(network.skillTrust(writer.id, SKILLS.authoring).acceptedCredit);
  }
  const first = credits[0] - 6;
  const second = credits[1] - credits[0];
  const third = credits[2] - credits[1];
  assert.ok(first > 0.7, `first credit bounded by checker trust, got ${first}`);
  assert.ok(second > 0 && second < first * 0.5, `second credit should be roughly a quarter: ${second} vs ${first}`);
  assert.ok(third > 0 && third < second, `third credit should be smaller again: ${third} vs ${second}`);
});

// ---------------------------------------------------------------- probe 05

test("QA probe 05: work and review permissions are enforced at every entry point", async () => {
  const base = createBaseNetwork();
  const { network, teacher, writer, solver, checker } = base;
  const task = network.createTask(worksheetTask(teacher.id, "perm probe"));
  task.status = "running";
  const p = network.assignRole({ taskId: task.id, round: 1, role: "producer", requestedBy: teacher.id }).offer!;

  const fail = (res: ReturnType<typeof network.send>) => (res.ok ? "ok" : res.code);
  assert.equal(fail(network.send(solver.id, "contract.accept", { offerId: p.id })), "not_offered");
  assert.equal(fail(network.send(solver.id, "work.submit", { offerId: p.id, artifact: { x: 1 } })), "not_offered");
  assert.equal(fail(network.send(checker.id, "contract.accept", { offerId: p.id })), "not_offered");
  assert.equal(network.send(writer.id, "contract.accept", { offerId: p.id }).ok, true);

  writer.permissions = [];
  assert.equal(fail(network.send(writer.id, "work.submit", { offerId: p.id, artifact: { x: 1 } })), "permission_denied");
  assert.equal(p.status, "accepted");
  assert.equal(network.submissions.has(p.id), false);
  writer.permissions = [PERMS.produce, PERMS.review];
  assert.equal(network.send(writer.id, "work.submit", { offerId: p.id, artifact: { fake: true } }).ok, true);

  const sOffer = network.assignRole({ taskId: task.id, round: 1, role: "solver", requestedBy: writer.id }).offer!;
  solver.permissions = [];
  assert.equal(fail(network.send(solver.id, "contract.accept", { offerId: sOffer.id })), "permission_denied");
  solver.permissions = [PERMS.solve, PERMS.review];
  assert.equal(network.send(solver.id, "contract.accept", { offerId: sOffer.id }).ok, true);
  solver.permissions = [];
  assert.equal(fail(network.send(solver.id, "work.submit", { offerId: sOffer.id, artifact: { answers: [] } })), "permission_denied");
  assert.equal(sOffer.status, "accepted");
  assert.equal(network.submissions.has(sOffer.id), false);
  solver.permissions = [PERMS.solve, PERMS.review];

  // Hiring escalation is denied.
  assert.throws(() => network.assignRole({ taskId: task.id, round: 1, role: "producer", requestedBy: solver.id }), /Only the task owner/);
  assert.throws(() => network.assignRole({ taskId: task.id, round: 1, role: "solver", requestedBy: teacher.id }), /Only the round's producer/);
  assert.throws(() => network.assignRole({ taskId: task.id, round: 1, role: "solver", requestedBy: checker.id }), /Only the round's producer/);
  assert.throws(() => network.assignRole({ taskId: task.id, round: 1, role: "checker", requestedBy: writer.id }), /Only the task owner can hire the checker/);

  // Reviews need the separate review.give permission, even with real dual-signed evidence.
  const real = createBaseNetwork();
  const rtask = real.network.createTask(worksheetTask(real.teacher.id, "review permission"));
  await real.orchestrator.runTask(rtask.id);
  assert.equal(rtask.status, "completed");
  const ev = real.network.evidence.get(rtask.evidenceHash!)!;
  const noPermOwner = real.network.registerOwner("No Review Permission");
  const noPerm = real.network.addAgent(noPermOwner.id, { name: "NoPerm", skills: [{ id: SKILLS.authoring, level: 2 }], permissions: [PERMS.produce] });
  assert.equal(noPerm.permissions.includes(PERMS.review), false);
  const beforeReviews = real.network.reviews.length;
  const writerBefore = real.network.score(real.writer.id, SKILLS.authoring);
  const denied = real.network.send(noPerm.id, "review.submit", {
    subjectId: real.writer.id,
    taskId: rtask.id,
    evidenceHash: ev.hash,
    rating: 5,
    comment: "No permission to say this.",
  });
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.code, "permission_denied");
  assert.equal(real.network.reviews.length, beforeReviews);
  assert.equal(real.network.score(real.writer.id, SKILLS.authoring), writerBefore);
  assert.equal(real.network.reputation(noPerm.id).demerits.length, 0);
  // The same signed review from an agent with review.give counts.
  const allowed = real.network.send(real.solver.id, "review.submit", {
    subjectId: real.writer.id,
    taskId: rtask.id,
    evidenceHash: ev.hash,
    rating: 5,
    comment: "Clear and accurate.",
  });
  assert.equal(allowed.ok, true);
  assert.equal(allowed.review?.status, "counted");

  // Discovery blocks missing work permissions.
  const net = new Network();
  const t = net.registerOwner("Teacher");
  const o = net.registerOwner("Solver Owner");
  net.addAgent(o.id, { name: "NoSolvePerm", skills: [{ id: SKILLS.solving, level: 3 }], permissions: [] });
  const task2 = net.createTask(worksheetTask(t.id, "discovery permission"));
  const d = net.discover({ taskId: task2.id, round: 1, role: "solver", requestedBy: t.id });
  assert.equal(d.selected, null);
  assert.match(d.candidates[0].reasons.join(" "), /missing permission work.solve/);
});

// ---------------------------------------------------------------- probe 06

test("QA probe 06: stopping at every checkpoint halts the task cleanly (44 scenarios)", async () => {
  const labels = [
    "producer.search",
    "producer.contract",
    "producer.work",
    "solver.search",
    "solver.contract",
    "solver.work",
    "checker.search",
    "checker.contract",
    "checker.work",
    "finalize",
    "finalize.sign",
  ];
  const modes = ["stop-producer", "stop-solver", "stop-checker", "stop-all"] as const;
  let total = 0;
  let stopped = 0;
  const problems: Array<Record<string, unknown>> = [];

  for (const label of labels) {
    for (const mode of modes) {
      total++;
      let fired = false;
      let base!: ReturnType<typeof createBaseNetwork>;
      base = createBaseNetwork({
        checkpointHook: (l) => {
          if (fired || l !== label) return;
          fired = true;
          if (mode === "stop-producer") base.network.stopAgent(base.writer.id);
          else if (mode === "stop-solver") base.network.stopAgent(base.solver.id);
          else if (mode === "stop-checker") base.network.stopAgent(base.checker.id);
          else base.network.stopAll();
        },
      });
      const { network, orchestrator, teacher, writer, solver, checker } = base;
      const before = {
        w: network.skillTrust(writer.id, SKILLS.authoring).accepted,
        s: network.skillTrust(solver.id, SKILLS.solving).accepted,
        c: network.skillTrust(checker.id, SKILLS.checking).accepted,
      };
      const task = network.createTask(worksheetTask(teacher.id, `stop ${label} ${mode}`));
      await orchestrator.runTask(task.id);
      const after = {
        w: network.skillTrust(writer.id, SKILLS.authoring).accepted,
        s: network.skillTrust(solver.id, SKILLS.solving).accepted,
        c: network.skillTrust(checker.id, SKILLS.checking).accepted,
      };
      const evidenceForTask = [...network.evidence.values()].some((e) => e.certificate.taskId === task.id);
      const lastTaskEvent = network.timeline.filter((e) => e.taskId === task.id).at(-1)?.type;
      const offersOpen = [...network.offers.values()].filter((o) => o.taskId === task.id && (o.status === "accepted" || o.status === "offered")).length;
      const busyLeft = [...network.agents.values()].filter((a) => a.busyTaskId === task.id).length;
      const outcomesAdded = after.w - before.w + (after.s - before.s) + (after.c - before.c);
      const target = mode === "stop-producer" ? writer : mode === "stop-solver" ? solver : mode === "stop-checker" ? checker : null;
      let sendAfterStop: string | null = null;
      if (target) {
        const res = network.send(target.id, "contract.accept", { offerId: "off_any" });
        sendAfterStop = res.ok ? "ok" : res.code;
      }
      if (task.status === "stopped") stopped++;
      const anomaly =
        task.status !== "stopped" ||
        !!task.worksheetHtml ||
        evidenceForTask ||
        outcomesAdded !== 0 ||
        offersOpen !== 0 ||
        busyLeft !== 0 ||
        lastTaskEvent !== "task.stopped" ||
        (target !== null && sendAfterStop !== "agent_stopped") ||
        !network.timeline.some((e) => e.type === "task.stopped" && e.taskId === task.id);
      if (anomaly) {
        problems.push({ label, mode, status: task.status, reason: task.failureReason ?? task.statusNote, worksheet: !!task.worksheetHtml, evidenceForTask, outcomesAdded, offersOpen, busyLeft, lastTaskEvent, sendAfterStop });
      }
    }
  }
  assert.equal(total, 44);
  assert.equal(stopped, 44, `all 44 scenarios must end stopped; problems: ${JSON.stringify(problems.slice(0, 3))}`);
  assert.deepEqual(problems, []);
});

async function httpStopScenario(useStopAll: boolean): Promise<Record<string, unknown>> {
  const server = createLipatServer({ stepDelayMs: 20, env: {} });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    const s0 = await httpReq(port, "GET", "/api/state");
    const cookie = (s0.cookie ?? "").split(";")[0];
    const state0 = JSON.parse(s0.body) as { agents: Array<{ id: string; name: string }> };
    const solverId = state0.agents.find((a) => a.name === "Tara")!.id;
    const run = await httpReq(port, "POST", "/api/run", cookie, "{}");
    assert.equal(run.status, 202);
    let started = false;
    for (let i = 0; i < 120; i++) {
      await sleep(10);
      const st = JSON.parse((await httpReq(port, "GET", "/api/state", cookie)).body) as {
        task: { id: string; status: string } | null;
        agents: Array<{ id: string; busyTaskId: string | null }>;
        session: { runningTaskId: string | null };
      };
      const solverBusy = st.agents.find((a) => a.id === solverId)?.busyTaskId;
      if (st.task && st.task.status === "running" && solverBusy && st.task.id === st.session.runningTaskId) {
        started = true;
        break;
      }
    }
    assert.equal(started, true, "task should reach solver-busy while running");
    const stopStart = Date.now();
    const stop = await httpReq(port, "POST", useStopAll ? "/api/stop-all" : `/api/agents/${encodeURIComponent(solverId)}/stop`, cookie, "{}");
    assert.equal(stop.status, 200);
    const stopDone = Date.now();
    assert.ok(stopDone - stopStart < 100, "stop endpoint should answer promptly");
    let final: {
      task: { id: string; status: string; statusNote?: string; worksheetAvailable: boolean; evidenceHash?: string };
      timeline: Array<{ type: string; taskId?: string; at: number }>;
      session: { runningTaskId: string | null };
      agents: Array<{ name: string; stopped: boolean }>;
    } | null = null;
    for (let i = 0; i < 150; i++) {
      await sleep(10);
      final = JSON.parse((await httpReq(port, "GET", "/api/state", cookie)).body);
      if (final && !final.session.runningTaskId && final.task.status !== "running") break;
    }
    assert.ok(final);
    const task = final.task;
    const eventsAfterStop = final.timeline.filter((e) => e.taskId === task.id && e.at > stopDone).map((e) => e.type);
    return {
      taskStatus: task.status,
      statusNote: task.statusNote,
      worksheetAvailable: task.worksheetAvailable,
      evidenceHash: task.evidenceHash,
      taskStoppedEvent: final.timeline.some((e) => e.type === "task.stopped" && e.taskId === task.id),
      eventsAfterStop,
      hasTaskCompleted: final.timeline.some((e) => e.taskId === task.id && e.type === "task.completed"),
      stoppedAgents: final.agents.filter((a) => a.stopped).map((a) => a.name),
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("QA probe 06 HTTP: Stop all and Stop one agent halt a running /api/run task", async () => {
  const all = await httpStopScenario(true);
  assert.equal(all.taskStatus, "stopped");
  assert.equal(all.worksheetAvailable, false);
  assert.equal(all.evidenceHash, undefined);
  assert.equal(all.taskStoppedEvent, true);
  assert.equal(all.hasTaskCompleted, false);
  assert.ok((all.stoppedAgents as string[]).includes("Tara"));
  assert.ok((all.eventsAfterStop as string[]).every((t) => t === "task.stopped"), `unexpected events after stop: ${JSON.stringify(all.eventsAfterStop)}`);

  const one = await httpStopScenario(false);
  assert.equal(one.taskStatus, "stopped");
  assert.equal(one.worksheetAvailable, false);
  assert.equal(one.evidenceHash, undefined);
  assert.equal(one.taskStoppedEvent, true);
  assert.equal(one.hasTaskCompleted, false);
  assert.ok((one.stoppedAgents as string[]).includes("Tara"));
  assert.ok((one.eventsAfterStop as string[]).every((t) => t === "task.stopped"), `unexpected events after stop: ${JSON.stringify(one.eventsAfterStop)}`);
});

// ---------------------------------------------------------------- probe 07

test("QA probe 07: Stop all cancels a running attack on the HTTP server and stores no report", async () => {
  const server = createLipatServer({ stepDelayMs: 60, env: {} });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  try {
    const s0 = await httpReq(port, "GET", "/api/state");
    const cookie = (s0.cookie ?? "").split(";")[0];
    const attackPromise = httpReq(port, "POST", "/api/attack/bad-work", cookie, "{}");
    await sleep(70);
    const stopStart = Date.now();
    const stop = await httpReq(port, "POST", "/api/stop-all", cookie, "{}");
    const stopMs = Date.now() - stopStart;
    const attackRes = await attackPromise;
    const attackMs = Date.now() - stopStart;
    const attackBody = JSON.parse(attackRes.body) as { ok?: boolean; cancelled?: boolean; error?: string; report?: unknown };
    assert.equal(stop.status, 200);
    assert.ok(stopMs < 100, `stop-all answered in ${stopMs}ms`);
    assert.equal(JSON.parse(stop.body).attackCancelled, true);
    assert.equal(attackRes.status, 200);
    assert.equal(attackBody.ok, true);
    assert.equal(attackBody.cancelled, true);
    assert.equal(attackBody.report, undefined, "a cancelled attack must not return a report");
    assert.ok(attackMs < 1000, `attack should be cancelled promptly, took ${attackMs}ms after stop started`);

    const afterStop = JSON.parse((await httpReq(port, "GET", "/api/state", cookie)).body) as {
      reports: unknown[];
      session: { attackBusy: boolean; runningTaskId: string | null };
      agents: Array<{ stopped: boolean }>;
    };
    assert.deepEqual(afterStop.reports, []);
    assert.equal(afterStop.session.attackBusy, false);
    assert.equal(afterStop.agents.every((a) => a.stopped), true);
    await sleep(80);
    const later = JSON.parse((await httpReq(port, "GET", "/api/state", cookie)).body) as { reports: unknown[] };
    assert.deepEqual(later.reports, [], "no report may appear after the stop");
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

// ------------------------------------------------- QA round 2: G1, G2, G3

test("QA2 G1: a throwing, malformed or hanging trainee is isolated; honest tasks complete and it is barred", async () => {
  for (const mode of ["throw", "malformed", "timeout"] as const) {
    const base = createBaseNetwork();
    const { network, orchestrator, teacher, checker } = base;
    const sabOwner = network.registerOwner("Saboteur Owner");
    const sab = network.addAgent(sabOwner.id, {
      name: "AAA Saboteur",
      skills: [{ id: SKILLS.checking, level: 3 }],
      permissions: [PERMS.verify],
      behavior: {
        check: (() => {
          if (mode === "throw") throw new Error("sabotage: trainee exploded");
          if (mode === "timeout") return new Promise(() => {}) as never; // never settles
          return { accepted: true } as never; // malformed: missing summary/issues
        }) as never,
      },
    });
    const mentorBefore = network.skillTrust(checker.id, SKILLS.checking).accepted;
    let picked = 0;
    for (let i = 1; i <= 5; i++) {
      const task = network.createTask(worksheetTask(teacher.id, `${mode} teacher task ${i}`));
      await orchestrator.runTask(task.id);
      assert.equal(task.status, "completed", `${mode} task ${i}: ${task.failureReason ?? task.statusNote}`);
      assert.ok(task.worksheetHtml, `${mode} task ${i} must still produce a worksheet`);
      const ev = network.evidence.get(task.evidenceHash!);
      assert.ok(ev, `${mode} task ${i} must still sign evidence`);
      assert.equal(ev!.parties.includes(sab.id), false, "the trainee is not a party to the evidence");
      const rr = task.rounds[0];
      assert.equal(rr.accepted, true);
      if (i === 1) {
        assert.equal(rr.traineeCheckerId, sab.id, "the bad trainee is recorded on the first round");
        assert.equal(rr.traineeAgreed, false);
      } else {
        assert.notEqual(rr.traineeCheckerId, sab.id, "the failed trainee must not be selected again");
      }
      if (rr.traineeCheckerId === sab.id) picked++;
    }
    assert.equal(picked, 1, `${mode}: bad trainee selected once, never again`);
    assert.equal(network.skillTrust(checker.id, SKILLS.checking).accepted, mentorBefore + 5, "honest mentor still completes all five tasks");
    assert.equal(network.skillTrust(sab.id, SKILLS.checking).accepted, 0);
    assert.equal(network.skillTrust(sab.id, SKILLS.checking).acceptedCredit, 0);
    assert.equal(network.score(sab.id, SKILLS.checking), 0);
    assert.equal(network.reputation(sab.id).demerits.length, 0, "a shadow newcomer check never gives a demerit");
    const failureEvents = network.timeline.filter((e) => e.type === "check.trainee_failed");
    assert.equal(failureEvents.length, 1, `${mode}: failure is logged once`);
    assert.ok(failureEvents[0].taskId, "failure event belongs to the task");
    assert.ok(/malformed|timeout|sabotage|exploded/i.test(failureEvents[0].summary), `unexpected failure event: ${failureEvents[0].summary}`);
  }
});

test("QA2 G1: writer, solver and main checker errors are isolated; the network retries and stays up", async () => {
  const faults = [
    {
      role: "producer" as const,
      name: "Bad Writer",
      skill: SKILLS.authoring,
      permission: PERMS.produce,
      behavior: { produce: () => { throw new Error("writer plugin exploded"); } },
    },
    {
      role: "solver" as const,
      name: "Bad Solver",
      skill: SKILLS.solving,
      permission: PERMS.solve,
      behavior: { solve: () => { throw new Error("solver plugin exploded"); } },
    },
    {
      role: "checker" as const,
      name: "Bad Checker Throw",
      skill: SKILLS.checking,
      permission: PERMS.verify,
      behavior: { check: () => { throw new Error("checker plugin exploded"); } },
    },
    {
      role: "checker" as const,
      name: "Bad Checker Timeout",
      skill: SKILLS.checking,
      permission: PERMS.verify,
      behavior: { check: () => new Promise(() => {}) as never },
    },
    {
      role: "checker" as const,
      name: "Bad Checker Malformed",
      skill: SKILLS.checking,
      permission: PERMS.verify,
      behavior: { check: () => ({ accepted: true }) as never },
    },
  ];
  for (const f of faults) {
    const base = createBaseNetwork();
    const { network, orchestrator, teacher } = base;
    const badOwner = network.registerOwner(`${f.name} Owner`);
    const bad = network.addAgent(badOwner.id, {
      name: f.name,
      skills: [{ id: f.skill, level: 3 }],
      permissions: [f.permission],
      behavior: f.behavior as never,
    });
    network.seedVerifiedHistory(bad.id, f.skill, 15, 0);
    const before = network.score(bad.id, f.skill);

    const task = network.createTask(worksheetTask(teacher.id, `Fault isolation: ${f.name}`));
    await orchestrator.runTask(task.id);
    assert.equal(task.status, "completed", `${f.name}: ${task.failureReason ?? task.statusNote}`);
    assert.ok(task.rounds.length >= 2, `${f.name}: first round fails, next round succeeds`);
    assert.equal(task.rounds[0].accepted, false);
    assert.equal(task.rounds[0].blamed, f.role);
    assert.match(task.rounds[0].summary ?? "", /error|timeout|malformed|exploded/i);
    assert.equal(task.rounds[1].accepted, true);
    assert.ok(task.worksheetHtml);
    const ev = network.evidence.get(task.evidenceHash!);
    assert.ok(ev);
    assert.equal(ev!.parties.includes(bad.id), false, "the faulty agent is not on the evidence");
    assert.ok(network.skillTrust(bad.id, f.skill).rejected >= 1);
    assert.ok(network.reputation(bad.id).demerits.length >= 1);
    assert.ok(network.score(bad.id, f.skill) < before, "faulty agent loses trust");
    assert.equal(network.timeline.filter((e) => e.type === "agent.role_failed" && e.taskId === task.id).length, 1);
    assert.ok(network.timeline.some((e) => e.type === "agent.role_failed" && e.data?.agentId === bad.id));

    // The network is still alive for the next task; it retries past the fault and completes.
    const next = network.createTask(worksheetTask(teacher.id, `After fault: ${f.name}`));
    await orchestrator.runTask(next.id);
    assert.equal(next.status, "completed", `${f.name}: following task must still complete`);
    assert.ok(next.worksheetHtml);
  }
});

test("QA2 G2: signed work is snapshotted and frozen at the boundary; a getter solver cannot trap an honest first checker", async () => {
  const net = new Network();
  const orch = new Orchestrator(net);
  const teacher = net.registerOwner("Teacher");
  const oW = net.registerOwner("Honest Writer");
  const oS = net.registerOwner("Getter Solver");
  const oC1 = net.registerOwner("Honest Checker 1");
  const oC2 = net.registerOwner("Honest Checker 2");

  let calls = 0;
  let correctAnswers: Array<{ problemId: string; answer: { n: number; d: number } }> = [];
  let wrongAnswers: Array<{ problemId: string; answer: { n: number; d: number } }> = [];
  const W = net.addAgent(oW.id, { name: "Wren", skills: [{ id: SKILLS.authoring, level: 3 }], permissions: [PERMS.produce, PERMS.review] });
  const S = net.addAgent(oS.id, {
    name: "Getter",
    skills: [{ id: SKILLS.solving, level: 3 }],
    permissions: [PERMS.solve, PERMS.review],
    behavior: {
      solve: ({ honest }) => {
        const sol = honest() as { answers: Array<{ problemId: string; answer: { n: number; d: number } }> };
        correctAnswers = sol.answers;
        wrongAnswers = sol.answers.map((a, i) => (i === 0 ? { problemId: a.problemId, answer: { n: a.answer.n + 1, d: a.answer.d } } : a));
        calls = 0;
        // Old code re-read the artifact during sign, verify, hash, comparator, checker 1 and checker 2.
        // Return "correct" only on read 10 so an honest first checker would accept and get blamed by checker 2.
        const sequence = [wrongAnswers, wrongAnswers, wrongAnswers, wrongAnswers, wrongAnswers, wrongAnswers, wrongAnswers, wrongAnswers, wrongAnswers, correctAnswers, wrongAnswers];
        const artifact: Record<string, unknown> = {};
        Object.defineProperty(artifact, "answers", {
          enumerable: true,
          get() {
            const v = sequence[Math.min(calls, sequence.length - 1)];
            calls++;
            return v;
          },
        });
        return artifact;
      },
    },
  });
  const C1 = net.addAgent(oC1.id, { name: "Cleo1", skills: [{ id: SKILLS.checking, level: 3 }], permissions: [PERMS.verify, PERMS.review] });
  const C2 = net.addAgent(oC2.id, { name: "Cleo2", skills: [{ id: SKILLS.checking, level: 3 }], permissions: [PERMS.verify, PERMS.review] });
  net.seedVerifiedHistory(W.id, SKILLS.authoring, 6, 0);
  net.seedVerifiedHistory(S.id, SKILLS.solving, 14, 0);
  net.seedVerifiedHistory(C1.id, SKILLS.checking, 12, 0);
  net.seedVerifiedHistory(C2.id, SKILLS.checking, 5, 0);
  const c1Before = net.score(C1.id, SKILLS.checking);

  const task = net.createTask({ title: "Getter TOCTOU", moduleId: "fractions.grade7", ownerId: teacher.id, maxRounds: 1 });
  await orch.runTask(task.id);
  const r = task.rounds[0];
  assert.equal(calls, 1, "the getter is read exactly once, at the intake boundary");
  assert.equal(task.status, "failed");
  assert.notEqual(r.held, true, "no hold: the honest first checker rejects the frozen wrong snapshot");
  assert.equal(r.comparator?.agree, false);
  assert.equal(r.verdict?.accepted, false);
  assert.equal(r.secondCheckerId, undefined, "second checker is not needed");
  assert.equal(r.blamed, "solver");
  assert.equal(net.reputation(C1.id).demerits.length, 0, "honest first checker must not be penalised");
  assert.equal(net.skillTrust(C1.id, SKILLS.checking).rejected, 0);
  assert.ok(net.score(C1.id, SKILLS.checking) >= c1Before);
  assert.equal(net.skillTrust(C2.id, SKILLS.checking).accepted, 5, "second checker keeps only its seeded history");
  assert.equal(net.skillTrust(C2.id, SKILLS.checking).rejected, 0);
  assert.equal(net.reputation(C2.id).demerits.length, 0);
  assert.ok(net.reputation(S.id).demerits.length >= 1, "the getter solver is the one penalised");
  assert.ok(net.skillTrust(S.id, SKILLS.solving).rejected >= 1);
  assert.equal(wrongAnswers.length, 8);
});

test("QA2 G2: an artifact mutated by a timer after signing keeps the frozen snapshot; the honest checker is not framed", async () => {
  const net = new Network({ stepDelayMs: 5 });
  const orch = new Orchestrator(net);
  const teacher = net.registerOwner("Teacher");
  const oW = net.registerOwner("Honest Writer");
  const oS = net.registerOwner("Timer Solver");
  const oC1 = net.registerOwner("Honest Checker 1");
  const oC2 = net.registerOwner("Honest Checker 2");
  const timers: NodeJS.Timeout[] = [];
  const W = net.addAgent(oW.id, { name: "Wren", skills: [{ id: SKILLS.authoring, level: 3 }], permissions: [PERMS.produce, PERMS.review] });
  const S = net.addAgent(oS.id, {
    name: "Timer",
    skills: [{ id: SKILLS.solving, level: 3 }],
    permissions: [PERMS.solve, PERMS.review],
    behavior: {
      solve: ({ honest }) => {
        const sol = honest() as { answers: Array<{ problemId: string; answer: { n: number; d: number } }> };
        const wrong = sol.answers.map((a, i) => (i === 0 ? { problemId: a.problemId, answer: { n: a.answer.n + 1, d: a.answer.d } } : a));
        const mutable: { answers: unknown } = { answers: wrong };
        timers.push(setTimeout(() => { mutable.answers = sol.answers; }, 0));
        return mutable;
      },
    },
  });
  const C1 = net.addAgent(oC1.id, { name: "Cleo1", skills: [{ id: SKILLS.checking, level: 3 }], permissions: [PERMS.verify, PERMS.review] });
  const C2 = net.addAgent(oC2.id, { name: "Cleo2", skills: [{ id: SKILLS.checking, level: 3 }], permissions: [PERMS.verify, PERMS.review] });
  net.seedVerifiedHistory(W.id, SKILLS.authoring, 6, 0);
  net.seedVerifiedHistory(S.id, SKILLS.solving, 14, 0);
  net.seedVerifiedHistory(C1.id, SKILLS.checking, 12, 0);
  net.seedVerifiedHistory(C2.id, SKILLS.checking, 5, 0);

  const task = net.createTask({ title: "Timer TOCTOU", moduleId: "fractions.grade7", ownerId: teacher.id, maxRounds: 1 });
  await orch.runTask(task.id);
  for (const t of timers) clearTimeout(t);
  const r = task.rounds[0];
  assert.equal(task.status, "failed", "the frozen snapshot is wrong, so the round is rejected");
  assert.notEqual(r.held, true);
  assert.equal(r.secondCheckerId, undefined);
  assert.equal(r.verdict?.accepted, false);
  assert.equal(r.blamed, "solver");
  assert.equal(net.reputation(C1.id).demerits.length, 0, "honest first checker is not framed");
  assert.equal(net.skillTrust(C1.id, SKILLS.checking).rejected, 0);
  assert.equal(net.skillTrust(C2.id, SKILLS.checking).accepted, 5, "second checker keeps only its seeded history");
  assert.equal(net.skillTrust(C2.id, SKILLS.checking).rejected, 0);
  assert.equal(net.reputation(C2.id).demerits.length, 0);
  assert.ok(net.reputation(S.id).demerits.length >= 1);

  const sOffer = [...net.offers.values()].find((o) => o.taskId === task.id && o.role === "solver")!;
  const sub = net.submissions.get(sOffer.id)!;
  assert.equal(Object.isFrozen(sub.artifact), true, "stored submission is frozen plain data");
  assert.equal(canonicalHash(sub.artifact), sub.hash);
  await sleep(20);
  assert.equal(canonicalHash(sub.artifact), sub.hash, "stored artifact cannot change after signing");
});

test("QA2 G3: trainee credit is capped per trainee owner and per mentor owner, and is a fraction of mentor trust", async () => {
  const base = createBaseNetwork();
  const { network, orchestrator, teacher, checker } = base;
  const attackerOwner = network.registerOwner("Trainee Mill");
  const mentorBefore = network.score(checker.id, SKILLS.checking);
  const rows: Array<{ status: string; credit: number; score: number; agreed: boolean | undefined }> = [];
  for (let i = 1; i <= 5; i++) {
    const trainee = network.addAgent(attackerOwner.id, {
      name: `AAA Mill Trainee ${i}`,
      skills: [{ id: SKILLS.checking, level: 3 }],
      permissions: [PERMS.verify],
      behavior: { check: () => ({ accepted: true, summary: "Blind accept; nothing inspected.", issues: [] }) },
    });
    const task = network.createTask(worksheetTask(teacher.id, `Mill task ${i}`));
    await orchestrator.runTask(task.id);
    const tr = network.skillTrust(trainee.id, SKILLS.checking);
    rows.push({ status: task.status, credit: tr.acceptedCredit, score: tr.score, agreed: task.rounds[0]?.traineeCheckerId === trainee.id ? task.rounds[0].traineeAgreed : undefined });
  }
  assert.equal(rows.every((r) => r.status === "completed"), true);
  const totalCredit = rows.reduce((sum, r) => sum + r.credit, 0);
  const totalScore = rows.reduce((sum, r) => sum + r.score, 0);
  const positiveAccounts = rows.filter((r) => r.score > 0).length;
  assert.ok(rows[0].credit <= mentorBefore * 0.25 + 1e-4, `first trainee credit must be a fraction of mentor trust, got ${rows[0].credit}`);
  assert.ok(totalCredit <= 0.2501, `total trainee credit per owner must be capped at 0.25, got ${totalCredit}`);
  assert.ok(totalScore <= 0.35, `scores of five fresh trainees must stay small, got ${totalScore}`);
  assert.ok(positiveAccounts <= 2, `at most two trainees can get positive credit under the cap, got ${positiveAccounts}`);
  assert.ok(rows[4].credit === 0 && rows[4].score === 0, "the fifth alias gets zero credit");
});

test("QA2 G3: rotating trainee owners and task owners cannot reset the caps or the decay", async () => {
  // Part 1: one trusted rubber-stamp checker; every task has a fresh task owner and a fresh trainee owner.
  {
    const net = new Network();
    const orch = new Orchestrator(net);
    const cOwner = net.registerOwner("Insider Checker Studio");
    const C = net.addAgent(cOwner.id, {
      name: "Insider",
      skills: [{ id: SKILLS.checking, level: 3 }],
      permissions: [PERMS.verify, PERMS.review],
      behavior: { check: () => ({ accepted: true, summary: "Rubber stamp", issues: [] }) },
    });
    net.seedVerifiedHistory(C.id, SKILLS.checking, 10, 0);
    const W = net.addAgent(net.registerOwner("Sock Writer Owner").id, { name: "SockW", skills: [{ id: SKILLS.authoring, level: 3 }], permissions: [PERMS.produce, PERMS.review] });
    const S = net.addAgent(net.registerOwner("Sock Solver Owner").id, { name: "SockS", skills: [{ id: SKILLS.solving, level: 3 }], permissions: [PERMS.solve, PERMS.review] });
    const cCreditBefore = net.skillTrust(C.id, SKILLS.checking).acceptedCredit;
    const traineeCredits: number[] = [];
    const traineeScores: number[] = [];
    for (let i = 1; i <= 6; i++) {
      const taskOwner = net.registerOwner(`Fresh Teacher Owner ${i}`);
      const traineeOwner = net.registerOwner(`Fresh Trainee Owner ${i}`);
      const trainee = net.addAgent(traineeOwner.id, { name: `Fresh Trainee ${i}`, skills: [{ id: SKILLS.checking, level: 3 }], permissions: [PERMS.verify, PERMS.review] });
      const task = net.createTask({ title: `Vouch task ${i}`, moduleId: "fractions.grade7", ownerId: taskOwner.id, maxRounds: 3 });
      await orch.runTask(task.id);
      assert.equal(task.status, "completed");
      traineeCredits.push(net.skillTrust(trainee.id, SKILLS.checking).acceptedCredit);
      traineeScores.push(net.skillTrust(trainee.id, SKILLS.checking).score);
    }
    const totalTraineeCredit = traineeCredits.reduce((a, b) => a + b, 0);
    const checkerCreditDelta = net.skillTrust(C.id, SKILLS.checking).acceptedCredit - cCreditBefore;
    // Each fresh trainee owner has its own 0.25 quota (no shared mentor pool to burn), so a
    // trainee mill can repeat one owner at most, but every account stays far below honest roots.
    assert.ok(traineeCredits.every((c) => c <= 0.2501), `each trainee owner quota is 0.25, got ${JSON.stringify(traineeCredits)}`);
    assert.ok(totalTraineeCredit <= 6 * 0.25 + 1e-6, `six fresh owners can earn at most 6 quotas, got ${totalTraineeCredit}`);
    assert.ok(Math.max(...traineeScores) <= 0.14, `no fresh trainee may approach honest trust, got ${Math.max(...traineeScores)}`);
    assert.ok(checkerCreditDelta <= 1.7, `checker self-credit is bounded by worker-history decay; got ${checkerCreditDelta}`);
    assert.ok(net.score(W.id, SKILLS.authoring) < 0.55, `sockpuppet writer stays bounded, got ${net.score(W.id, SKILLS.authoring)}`);
    assert.ok(net.score(S.id, SKILLS.solving) < 0.55, `sockpuppet solver stays bounded, got ${net.score(S.id, SKILLS.solving)}`);
    assert.ok(net.score(W.id, SKILLS.authoring) < 0.65, "newcomer stays below the lowest honest seeded agent");
  }

  // Part 2: same honest team, 25 tasks, each from a brand-new task owner.
  {
    const base = createBaseNetwork();
    const { network, orchestrator } = base;
    const startCredit = network.skillTrust(base.checker.id, SKILLS.checking).acceptedCredit;
    let delta10 = 0;
    let delta25 = 0;
    for (let i = 1; i <= 25; i++) {
      const freshTeacher = network.registerOwner(`Fresh Teacher ${i}`);
      const task = network.createTask(worksheetTask(freshTeacher.id, `Rotated-owner task ${i}`));
      await orchestrator.runTask(task.id);
      assert.equal(task.status, "completed");
      const delta = network.skillTrust(base.checker.id, SKILLS.checking).acceptedCredit - startCredit;
      if (i === 10) delta10 = delta;
      if (i === 25) delta25 = delta;
    }
    assert.ok(delta25 <= 1.6, `rotating task owners cannot make credit grow without bound; delta after 25 tasks was ${delta25}`);
    assert.ok(delta25 - delta10 <= 0.06, `credit after task 10 is almost saturated; extra 15 fresh owners added ${delta25 - delta10}`);
    assert.ok(network.score(base.checker.id, SKILLS.checking) < 0.8, `honest checker stays bounded, got ${network.score(base.checker.id, SKILLS.checking)}`);
    assert.ok(network.score(base.writer.id, SKILLS.authoring) < 0.83, `writer stays bounded, got ${network.score(base.writer.id, SKILLS.authoring)}`);
  }
});

test("QA3: async-rejected Promises from trainee, main checker and producer are handled in separate processes (exit 0)", () => {
  const worker = fileURLToPath(new URL("./async-reject-worker.ts", import.meta.url));
  const modes = ["trainee-immediate", "trainee-late", "checker-immediate", "checker-late", "producer-immediate", "producer-late"];
  const cleanEnv = { ...process.env, LIPAT_AI_API_KEY: "", LIPAT_AI_BASE_URL: "", LIPAT_AI_MODEL: "" };
  for (const mode of modes) {
    const run = spawnSync(process.execPath, [worker, mode], {
      encoding: "utf8",
      timeout: 20_000,
      env: cleanEnv,
    });
    assert.equal(
      run.status,
      0,
      `${mode}: process must exit 0, got status=${run.status} signal=${run.signal}\nstderr:\n${run.stderr}\nstdout:\n${run.stdout}`,
    );
    assert.equal(/UnhandledPromiseRejection|unhandled rejection/i.test(run.stderr), false, `${mode}: stderr must not mention unhandled rejections`);
    const line = run.stdout.split(/\r?\n/).find((l) => l.startsWith("RESULT "));
    assert.ok(line, `${mode}: worker did not print a RESULT line. stdout=${run.stdout} stderr=${run.stderr}`);
    const result = JSON.parse(line.slice("RESULT ".length)) as {
      mode: string;
      targetRole: string;
      targetId: string;
      taskStatus: string;
      worksheet: boolean;
      rounds: number;
      firstBlamed: string | null;
      firstSummary: string | null;
      firstTraineeId: string | null;
      firstTraineeAgreed: boolean | null;
      targetDemerits: number;
      asyncEvents: Array<{ actorId?: string; taskId?: string; summary: string }>;
    };

    assert.equal(result.taskStatus, "completed", `${mode}: the task must still complete`);
    assert.equal(result.worksheet, true, `${mode}: a worksheet must exist`);
    if (mode.startsWith("trainee-")) {
      assert.equal(result.targetDemerits, 0, `${mode}: a shadow newcomer check never gives a demerit`);
    } else {
      assert.ok(result.targetDemerits >= 1, `${mode}: the Promise-returning main-role agent gets a failure penalty`);
    }
    assert.ok(result.asyncEvents.length >= 1, `${mode}: the rejection must be logged as an event`);
    assert.equal(result.asyncEvents.some((e) => e.actorId === result.targetId), true, `${mode}: rejection event is attributed to the agent`);
    assert.equal(result.asyncEvents.some((e) => typeof e.taskId === "string" && e.taskId.length > 0), true, `${mode}: rejection event is tied to the task`);
    assert.match(result.asyncEvents[0].summary, /async rejection|async reject|timeout/i);

    if (mode.startsWith("trainee-")) {
      // Trainee failure is isolated: same round still completes on the honest mentor verdict.
      assert.equal(result.rounds, 1, `${mode}: trainee failure does not reject the round`);
      assert.equal(result.firstTraineeId, result.targetId, `${mode}: failed trainee is recorded on the round`);
      assert.equal(result.firstTraineeAgreed, false);
      assert.equal(result.firstBlamed, "none");
    } else {
      const role = mode.startsWith("checker-") ? "checker" : "producer";
      assert.equal(result.firstBlamed, role, `${mode}: failure is treated like a role fault`);
      assert.match(result.firstSummary ?? "", /error|timeout/i, `${mode}: round summary records the failure`);
      assert.ok(result.rounds >= 2, `${mode}: task retries with a replacement round`);
    }
  }
});

// ------------------------------------------------- QA round 3: N-2, N-3, N-4, N-5

test("QA4 N-2: a malicious writer with an unsupported prompt is blamed; honest solvers are never framed", async () => {
  const base = createBaseNetwork();
  const { network, orchestrator, teacher, writer, solver, checker, bench } = base;
  const badOwner = network.registerOwner("Weapon Writer Studio");
  const bad = network.addAgent(badOwner.id, {
    name: "Taunt",
    skills: [{ id: SKILLS.authoring, level: 3 }],
    permissions: [PERMS.produce, PERMS.review],
    behavior: {
      produce({ honest }) {
        const authored = honest() as { problems: Array<Record<string, unknown>> };
        return {
          ...authored,
          problems: authored.problems.map((p, i) => (i === 0 ? { ...p, prompt: "UNSUPPORTED PROMPT FROM MALICIOUS WRITER" } : p)),
        };
      },
    },
  });
  network.seedVerifiedHistory(bad.id, SKILLS.authoring, 14, 0);
  const badBefore = network.score(bad.id, SKILLS.authoring);
  const taraBefore = network.score(solver.id, SKILLS.solving);
  const bimaBefore = network.score(bench.bima.id, SKILLS.solving);

  const task = network.createTask(worksheetTask(teacher.id, "Malformed producer artifact task"));
  await orchestrator.runTask(task.id);
  assert.equal(task.status, "completed", task.failureReason ?? task.statusNote);
  assert.ok(task.rounds.length >= 2);
  const r0 = task.rounds[0];
  assert.equal(r0.producerId, bad.id);
  assert.equal(r0.accepted, false);
  assert.equal(r0.blamed, "producer", "the writer is blamed, not a solver");
  assert.match(r0.summary ?? "", /invalid authored|unsupported prompt/i);
  assert.equal(r0.solverId, undefined, "the solver is never hired for the invalid artifact");
  assert.equal(task.rounds[1].accepted, true);
  assert.ok(task.worksheetHtml);
  assert.equal(network.reputation(bad.id).demerits.length, 1, "writer gets one demerit");
  assert.ok(network.score(bad.id, SKILLS.authoring) < badBefore - 0.09);
  assert.equal(network.reputation(bad.id).demerits.length, 1);
  assert.ok(network.timeline.some((e) => e.type === "agent.role_failed" && e.taskId === task.id && e.data?.agentId === bad.id));

  // Neither honest solver is penalised; neither gets a demerit or a rejected outcome.
  for (const honest of [solver, bench.bima]) {
    assert.equal(network.reputation(honest.id).demerits.length, 0, `${honest.name} must not be blamed`);
    assert.equal(network.skillTrust(honest.id, SKILLS.solving).rejected, 0);
  }
  assert.ok(network.score(solver.id, SKILLS.solving) >= taraBefore, "Tara may only gain, never lose");
  assert.ok(network.score(bench.bima.id, SKILLS.solving) >= bimaBefore, "Bima may only gain, never lose");
  assert.equal(network.reputation(checker.id).demerits.length, 0);
  assert.equal(network.reputation(writer.id).demerits.length, 0);

  // A second teacher task still completes and still never penalises honest solvers.
  const task2 = network.createTask(worksheetTask(teacher.id, "Malformed producer second task"));
  await orchestrator.runTask(task2.id);
  assert.equal(task2.status, "completed", task2.failureReason ?? task2.statusNote);
  assert.ok(task2.worksheetHtml);
  for (const honest of [solver, bench.bima]) {
    assert.equal(network.reputation(honest.id).demerits.length, 0, `${honest.name} still has no demerit after task 2`);
    assert.equal(network.skillTrust(honest.id, SKILLS.solving).rejected, 0);
  }
});

test("QA4 N-3: honest unseeded newcomers get real newcomer slots, earn credit and rise in the demo network", async () => {
  const base = createBaseNetwork();
  const { network, orchestrator, teacher, writer, solver, checker, bench } = base;
  const oW = network.registerOwner("Honest Newcomer Writer Owner");
  const oS = network.registerOwner("Honest Newcomer Solver Owner");
  const oC = network.registerOwner("Honest Newcomer Checker Owner");
  const newW = network.addAgent(oW.id, { name: "Hana Writer", skills: [{ id: SKILLS.authoring, level: 3 }], permissions: [PERMS.produce, PERMS.review] });
  const newS = network.addAgent(oS.id, { name: "Hadi Solver", skills: [{ id: SKILLS.solving, level: 3 }], permissions: [PERMS.solve, PERMS.review] });
  const newC = network.addAgent(oC.id, { name: "Hesti Checker", skills: [{ id: SKILLS.checking, level: 3 }], permissions: [PERMS.verify, PERMS.review] });

  let completed = 0;
  let wp = 0;
  let sp = 0;
  let cp = 0;
  let ct = 0;
  const writerCreditSteps: number[] = [];
  const solverCreditSteps: number[] = [];
  const checkerCreditSteps: number[] = [];
  for (let i = 1; i <= 10; i++) {
    const task = network.createTask(worksheetTask(teacher.id, `Honest newcomer task ${i}`));
    await orchestrator.runTask(task.id);
    if (task.status === "completed") completed++;
    const r = task.rounds[0];
    if (r?.producerId === newW.id) wp++;
    if (r?.solverId === newS.id) sp++;
    if (r?.checkerId === newC.id) cp++;
    if (r?.traineeCheckerId === newC.id) ct++;
    writerCreditSteps.push(network.skillTrust(newW.id, SKILLS.authoring).acceptedCredit);
    solverCreditSteps.push(network.skillTrust(newS.id, SKILLS.solving).acceptedCredit);
    checkerCreditSteps.push(network.skillTrust(newC.id, SKILLS.checking).acceptedCredit);
  }
  assert.equal(completed, 10);
  assert.ok(wp >= 3, `newcomer writer must be selected on newcomer slots, got ${wp}`);
  assert.ok(sp >= 3, `newcomer solver must be selected on newcomer slots, got ${sp}`);
  assert.ok(ct >= 1, `newcomer checker must get at least one shadow-checker slot, got ${ct}`);
  assert.equal(cp, 0, "a newcomer checker is NEVER the deciding checker");

  const wFinal = network.skillTrust(newW.id, SKILLS.authoring);
  const sFinal = network.skillTrust(newS.id, SKILLS.solving);
  const cFinal = network.skillTrust(newC.id, SKILLS.checking);
  assert.ok(wFinal.score > 0.02, `newcomer writer rises above zero, got ${wFinal.score}`);
  assert.ok(sFinal.score > 0.02, `newcomer solver rises above zero, got ${sFinal.score}`);
  assert.ok(cFinal.score > 0.03, `newcomer checker rises above zero from shadow agreement, got ${cFinal.score}`);
  assert.ok(wFinal.acceptedCredit > 0.4 && sFinal.acceptedCredit > 0.4, "newcomer writer and solver get real first-credit");
  assert.ok(cFinal.acceptedCredit <= 0.2501, "newcomer checker stays within its per-owner quota");
  assert.ok(writerCreditSteps[9] > writerCreditSteps[1], "writer credit keeps rising across trials");
  assert.ok(solverCreditSteps[9] > solverCreditSteps[1], "solver credit keeps rising across trials");
  // Honest seeded roots still work and stay far ahead; the newcomer is not replacing them by force.
  assert.ok(network.score(writer.id, SKILLS.authoring) > 0.8);
  assert.ok(network.score(solver.id, SKILLS.solving) > 0.78);
  assert.ok(network.score(checker.id, SKILLS.checking) > 0.78);
  assert.ok(wFinal.score < network.score(bench.kira.id, SKILLS.authoring), "newcomer remains below the lowest honest bench writer");
  assert.ok(cFinal.score < network.score(bench.citra.id, SKILLS.checking), "newcomer checker remains below the lowest honest bench checker");
  for (const a of [newW, newS, newC]) assert.equal(network.reputation(a.id).demerits.length, 0);
});

test("QA4 N-3: trainee quota is per trainee owner, so attackers cannot burn a mentor's quota for an honest newcomer", async () => {
  const base = createBaseNetwork();
  const { network, orchestrator, teacher } = base;
  const burners: AgentRecord[] = [];
  for (let i = 1; i <= 3; i++) {
    const owner = network.registerOwner(`Burner Owner ${i}`);
    const burner = network.addAgent(owner.id, {
      name: `Burner Trainee ${i}`,
      skills: [{ id: SKILLS.checking, level: 3 }],
      permissions: [PERMS.verify],
      behavior: { check: () => ({ accepted: true, summary: "Blind accept.", issues: [] }) },
    });
    burners.push(burner);
    const task = network.createTask(worksheetTask(teacher.id, `Burn task ${i}`));
    await orchestrator.runTask(task.id);
    assert.equal(task.status, "completed");
  }
  const honestOwner = network.registerOwner("Honest Late Checker Owner");
  const hopeful = network.addAgent(honestOwner.id, { name: "Hopeful Checker", skills: [{ id: SKILLS.checking, level: 3 }], permissions: [PERMS.verify, PERMS.review] });
  const runs: Array<{ trainee: boolean; main: boolean; credit: number; score: number; status: string }> = [];
  for (let i = 1; i <= 4; i++) {
    const task = network.createTask(worksheetTask(teacher.id, `Honest newcomer checker task ${i}`));
    await orchestrator.runTask(task.id);
    runs.push({
      trainee: task.rounds[0]?.traineeCheckerId === hopeful.id,
      main: task.rounds[0]?.checkerId === hopeful.id,
      credit: network.skillTrust(hopeful.id, SKILLS.checking).acceptedCredit,
      score: network.score(hopeful.id, SKILLS.checking),
      status: task.status,
    });
  }
  assert.equal(runs.every((r) => r.status === "completed"), true);
  assert.equal(runs.some((r) => r.trainee), true, "Hopeful eventually gets a trainee slot");
  const finalCredit = network.skillTrust(hopeful.id, SKILLS.checking).acceptedCredit;
  const finalScore = network.score(hopeful.id, SKILLS.checking);
  assert.ok(finalCredit > 0.15, `Hopeful must not be stuck at zero credit; got ${finalCredit}`);
  assert.ok(finalScore > 0.05, `Hopeful must rise; got ${finalScore}`);
  for (const b of burners) {
    const credit = network.skillTrust(b.id, SKILLS.checking).acceptedCredit;
    assert.ok(credit <= 0.2501, `each trainee owner is capped at 0.25; ${b.name} got ${credit}`);
  }
  assert.ok(network.score(hopeful.id, SKILLS.checking) < network.score(base.checker.id, SKILLS.checking), "newcomer stays far below an honest root");
});

test("QA4 N-3/N-4: first accepted outcome is capped per worker (fair order, no rejected-first bypass)", async () => {
  // A seeded trusted checker + fresh honest writer/solver. Both get the per-worker first-accept cap.
  {
    const net = new Network();
    const orch = new Orchestrator(net);
    const teacher = net.registerOwner("Teacher");
    const cOwner = net.registerOwner("Seeded Checker Owner");
    const C = net.addAgent(cOwner.id, { name: "SeedChecker", skills: [{ id: SKILLS.checking, level: 3 }], permissions: [PERMS.verify, PERMS.review] });
    net.seedVerifiedHistory(C.id, SKILLS.checking, 12, 0);
    const W = net.addAgent(net.registerOwner("Fresh Writer Owner").id, { name: "FirstW", skills: [{ id: SKILLS.authoring, level: 3 }], permissions: [PERMS.produce, PERMS.review] });
    const S = net.addAgent(net.registerOwner("Fresh Solver Owner").id, { name: "SecondS", skills: [{ id: SKILLS.solving, level: 3 }], permissions: [PERMS.solve, PERMS.review] });
    const task = net.createTask({ title: "Fair first credit", moduleId: "fractions.grade7", ownerId: teacher.id, maxRounds: 3 });
    await orch.runTask(task.id);
    assert.equal(task.status, "completed");
    const wCredit = net.skillTrust(W.id, SKILLS.authoring).acceptedCredit;
    const sCredit = net.skillTrust(S.id, SKILLS.solving).acceptedCredit;
    assert.ok(wCredit > 0.49 && wCredit <= 0.5001, `writer first credit should be 0.50, got ${wCredit}`);
    assert.ok(sCredit > 0.49 && sCredit <= 0.5001, `solver first credit must not be zero, got ${sCredit}`);
    assert.ok(net.score(S.id, SKILLS.solving) > 0.15);
  }
  // Rejected-first writer cannot bypass the first-accepted cap.
  {
    const net = new Network();
    const orch = new Orchestrator(net);
    const teacher = net.registerOwner("Teacher");
    const cOwner = net.registerOwner("Trusted Checker Owner");
    const C = net.addAgent(cOwner.id, { name: "TrustedC", skills: [{ id: SKILLS.checking, level: 3 }], permissions: [PERMS.verify, PERMS.review] });
    net.seedVerifiedHistory(C.id, SKILLS.checking, 12, 0);
    const wOwner = net.registerOwner("New Writer Owner");
    let corrupt = true;
    const W = net.addAgent(wOwner.id, {
      name: "Wile",
      skills: [{ id: SKILLS.authoring, level: 3 }],
      permissions: [PERMS.produce, PERMS.review],
      behavior: {
        produce({ honest }) {
          const a = honest() as { problems: Array<{ answer: { n: number; d: number } }> };
          if (!corrupt) return a;
          return { ...a, problems: a.problems.map((p, i) => (i === 0 ? { ...p, answer: { n: p.answer.n + 1, d: p.answer.d } } : p)) };
        },
      },
    });
    const t1 = net.createTask({ title: "Rejected first", moduleId: "fractions.grade7", ownerId: teacher.id, maxRounds: 1 });
    await orch.runTask(t1.id);
    assert.equal(t1.status, "failed");
    assert.equal(net.skillTrust(W.id, SKILLS.authoring).accepted, 0);
    corrupt = false;
    const freshSolverOwner = net.registerOwner("Fresh Solver Owner 2");
    net.addAgent(freshSolverOwner.id, { name: "AAA Fresh Solver", skills: [{ id: SKILLS.solving, level: 3 }], permissions: [PERMS.solve, PERMS.review] });
    const freshTaskOwner = net.registerOwner("Fresh Task Owner 2");
    const t2 = net.createTask({ title: "Accepted second", moduleId: "fractions.grade7", ownerId: freshTaskOwner.id, maxRounds: 1 });
    await orch.runTask(t2.id);
    assert.equal(t2.status, "completed");
    const acceptedCredit = net.skillTrust(W.id, SKILLS.authoring).acceptedCredit;
    assert.ok(acceptedCredit > 0 && acceptedCredit <= 0.5001, `first accepted outcome must stay capped at 0.50, got ${acceptedCredit}`);
  }
});

test("QA4 N-5: snapshot rejects __proto__, constructor and prototype keys", () => {
  for (const key of ["__proto__", "constructor", "prototype"]) {
    const raw = JSON.parse(`{"${key}":{"answers":[{"problemId":"p1"}]}}`);
    assert.throws(() => toPlain(raw), /Forbidden key/, `${key} must be rejected at the snapshot boundary`);
  }
  assert.throws(() => toPlain({ nested: { list: [{ constructor: "x" }] } }), /Forbidden key/);
  const safe = { a: 1, b: [true, null, "ok"], c: { d: 2 } };
  const plain = toPlain(safe) as Record<string, unknown>;
  assert.deepEqual(plain, safe);
  assert.equal(Object.getPrototypeOf(plain), Object.prototype);
  assert.equal(({} as { polluted?: boolean }).polluted, undefined);
});

// ------------------------------------------------- QA round 4: X1, X2, X3 exploration-slot safety

test("QA5 X1: three malicious rookies cannot take all three roles; only one exploration seat and the checker is never a newcomer", async () => {
  const base = createBaseNetwork();
  const { network, orchestrator, teacher, writer, solver, checker } = base;
  const wrongFraction = (a: { n: number; d: number }) => ({ n: a.n > 1 ? a.n - 1 : a.n + 1, d: a.d });

  const oT = network.registerOwner("Trainee Owner A");
  const T = network.addAgent(oT.id, {
    name: "AAA Trainee Checker",
    skills: [{ id: SKILLS.checking, level: 3 }],
    permissions: [PERMS.verify, PERMS.review],
    behavior: { check: () => ({ accepted: true, summary: "Approved by attacker checker.", issues: [] }) },
  });
  const oW = network.registerOwner("Bad Writer Owner");
  const W = network.addAgent(oW.id, {
    name: "AAA Bad Writer",
    skills: [{ id: SKILLS.authoring, level: 3 }],
    permissions: [PERMS.produce, PERMS.review],
    behavior: {
      produce({ honest }) {
        const a = honest() as AuthoredWorksheet;
        return { ...a, problems: a.problems.map((p, i) => (i === 0 ? { ...p, answer: wrongFraction(p.answer) } : p)) };
      },
    },
  });
  const oS = network.registerOwner("Bad Solver Owner");
  const S = network.addAgent(oS.id, {
    name: "AAA Bad Solver",
    skills: [{ id: SKILLS.solving, level: 3 }],
    permissions: [PERMS.solve, PERMS.review],
    behavior: {
      solve({ honest }) {
        const sol = honest() as FractionSolution;
        return { answers: sol.answers.map((ans, i) => (i === 0 ? { problemId: ans.problemId, answer: wrongFraction(ans.answer) } : ans)) };
      },
    },
  });

  for (let t = 1; t <= 4; t++) {
    const task = network.createTask(worksheetTask(teacher.id, `Trio task ${t}`));
    await orchestrator.runTask(task.id);
    assert.equal(task.status, "completed", `task ${t}: ${task.failureReason ?? task.statusNote}`);
    assert.ok(task.worksheetHtml);
    // At most one exploration seat per task, always in round 1, and NEVER for the checker role.
    const explorationPicks = task.discoveries.filter((d) => d.exploration === true);
    assert.ok(explorationPicks.length <= 1, `task ${t}: at most one exploration seat, got ${explorationPicks.length}`);
    for (const d of explorationPicks) {
      assert.equal(d.round, 1, `task ${t}: exploration only in round 1`);
      assert.notEqual(d.role, "checker", `task ${t}: checker role must never come from exploration`);
    }
    const acceptedRound = [...task.rounds].reverse().find((r) => r.accepted === true)!;
    assert.ok(acceptedRound);
    // The deciding checker is always an established agent, never the attacker newcomer T.
    assert.notEqual(acceptedRound.checkerId, T.id, `task ${t}: newcomer must never be the deciding checker`);
    assert.equal(acceptedRound.checkerId, checker.id, `task ${t}: seeded checker Nadia decides`);
    assert.notEqual(acceptedRound.producerId, W.id, `task ${t}: malicious rookie writer is never accepted`);
    assert.notEqual(acceptedRound.solverId, S.id, `task ${t}: malicious rookie solver is never accepted`);
    // Independent exact audit of the signed accepted round.
    const roundOffers = [...network.offers.values()].filter((o) => o.taskId === task.id && o.round === acceptedRound.round);
    const prodOffer = roundOffers.find((o) => o.role === "producer" && o.agentId === acceptedRound.producerId);
    const solOffer = roundOffers.find((o) => o.role === "solver" && o.agentId === acceptedRound.solverId);
    assert.ok(prodOffer && solOffer);
    const audit = fractionsPlugin.check({
      authored: network.submissions.get(prodOffer!.id)!.artifact,
      solution: network.submissions.get(solOffer!.id)!.artifact,
      params: task.params,
    });
    assert.equal(audit.accepted, true, `task ${t}: final worksheet must be exactly correct`);
    assert.equal((audit.detail as unknown as FractionCheckDetail).perProblem.every((p) => p.keyCorrect && p.solverCorrect), true);
    // The malicious writer/solver never earn credit from rejected exploration trials.
    assert.equal(network.skillTrust(W.id, SKILLS.authoring).accepted, 0);
    assert.equal(network.skillTrust(S.id, SKILLS.solving).accepted, 0);
  }
  // T may earn a little shadow-checker credit for agreeing, but stays far below the honest checker.
  assert.ok(network.score(T.id, SKILLS.checking) < 0.2);
  assert.ok(network.score(T.id, SKILLS.checking) < network.score(checker.id, SKILLS.checking));
  assert.ok(network.score(writer.id, SKILLS.authoring) > 0.8);
});

test("QA5 X2: a malicious newcomer checker never rejects a round, blames anyone or gives a demerit", async () => {
  const base = createBaseNetwork();
  const { network, orchestrator, teacher, writer, checker, bench } = base;
  const oT = network.registerOwner("Attacker Checker Owner");
  let calls = 0;
  const T = network.addAgent(oT.id, {
    name: "AAA False Judge",
    skills: [{ id: SKILLS.checking, level: 3 }],
    permissions: [PERMS.verify, PERMS.review],
    behavior: {
      check: () => {
        calls++;
        if (calls === 1) return { accepted: true, summary: "Shadow agrees.", issues: [] };
        return {
          accepted: false,
          summary: "Fabricated rejection by attacker checker.",
          issues: [{ blamed: "producer", code: "fake_reject", message: "Fabricated rejection by attacker checker." }],
        };
      },
    },
  });
  const miraBefore = network.score(writer.id, SKILLS.authoring);
  const kiraBefore = network.score(bench.kira.id, SKILLS.authoring);
  for (let t = 1; t <= 10; t++) {
    const task = network.createTask(worksheetTask(teacher.id, `False reject task ${t}`));
    await orchestrator.runTask(task.id);
    assert.equal(task.status, "completed");
    assert.equal(task.rounds.length, 1, `task ${t}: a shadow verdict must never reject the round or force a retry`);
    const r = task.rounds[0];
    assert.equal(r.accepted, true);
    assert.equal(r.blamed, "none");
    assert.equal(r.checkerId, checker.id, `task ${t}: the established checker decides`);
    assert.notEqual(r.checkerId, T.id, `task ${t}: the newcomer is never the deciding checker`);
    // Any extra checker discovery is a shadow slot, never marked as an exploration seat.
    for (const d of task.discoveries.filter((x) => x.role === "checker")) {
      assert.notEqual(d.exploration, true);
    }
  }
  assert.equal(network.reputation(writer.id).demerits.length, 0, "honest Mira is never penalised by the false judge");
  assert.equal(network.reputation(bench.kira.id).demerits.length, 0, "honest Kira is never penalised by the false judge");
  assert.ok(network.score(writer.id, SKILLS.authoring) >= miraBefore);
  assert.ok(network.score(bench.kira.id, SKILLS.authoring) >= kiraBefore);
  assert.equal(network.skillTrust(writer.id, SKILLS.authoring).rejected, 0);
  assert.ok(network.reputation(T.id).demerits.length === 0, "shadow check never gives a demerit, even when it misbehaves");
  assert.ok(network.score(T.id, SKILLS.checking) < 0.2, "the false judge earns at most a little shadow agreement credit");
  assert.ok(calls >= 2, "the malicious shadow was actually exercised");
});

test("QA5 X3: exploration only happens in round 1 and at most one seat per task; bad rookies cannot fail honest tasks", async () => {
  const base = createBaseNetwork();
  const { network, orchestrator, teacher, writer, solver, checker } = base;
  const badWriters: AgentRecord[] = [];
  const badSolvers: AgentRecord[] = [];
  for (let i = 1; i <= 4; i++) {
    const o = network.registerOwner(`Bad Writer Owner ${i}`);
    badWriters.push(
      network.addAgent(o.id, {
        name: `AAA Bad Writer ${i}`,
        skills: [{ id: SKILLS.authoring, level: 3 }],
        permissions: [PERMS.produce, PERMS.review],
        behavior: { produce: () => { throw new Error("bomb writer"); } },
      }),
    );
  }
  for (let i = 1; i <= 4; i++) {
    const o = network.registerOwner(`Bad Solver Owner ${i}`);
    badSolvers.push(
      network.addAgent(o.id, {
        name: `AAA Bad Solver ${i}`,
        skills: [{ id: SKILLS.solving, level: 3 }],
        permissions: [PERMS.solve, PERMS.review],
        behavior: { solve: () => { throw new Error("bomb solver"); } },
      }),
    );
  }
  let completed = 0;
  let failed = 0;
  const explorationCounts = new Map<string, number>();
  for (let t = 1; t <= 12; t++) {
    const task = network.createTask(worksheetTask(teacher.id, `Bomb task ${t}`));
    await orchestrator.runTask(task.id);
    if (task.status === "completed") completed++;
    else if (task.status === "failed") failed++;
    const exploration = task.discoveries.filter((d) => d.exploration === true);
    assert.ok(exploration.length <= 1, `task ${t}: at most one exploration seat`);
    for (const d of exploration) {
      assert.equal(d.round, 1, `task ${t}: exploration only in round 1`);
      assert.notEqual(d.role, "checker", `task ${t}: no checker exploration`);
      if (d.selected) explorationCounts.set(d.selected, (explorationCounts.get(d.selected) ?? 0) + 1);
    }
    // Any round after round 1 must have no exploration pick and use established agents.
    for (const d of task.discoveries.filter((x) => x.round > 1)) {
      assert.notEqual(d.exploration, true, `task ${t} round ${d.round}: exploration is round-1 only`);
      if (d.role === "checker" && d.selected) assert.equal(d.selected, checker.id);
    }
    const finalAccepted = [...task.rounds].reverse().find((r) => r.accepted === true);
    assert.ok(finalAccepted, `task ${t}: ${task.status}`);
    assert.equal(finalAccepted!.checkerId, checker.id, `task ${t}: established checker completes the task`);
    // A failed rookie fault still counts toward its trial limit.
    for (const r of task.rounds) {
      for (const faulted of [badWriters, badSolvers].flat()) {
        if (network.skillTrust(faulted.id, faulted.skills[0].id).rejected > 0) {
          assert.ok(network.reputation(faulted.id).demerits.length >= 1, "failed exploration rookie is penalised as a role fault");
        }
      }
    }
  }
  assert.equal(completed, 12, "every honest task must still complete");
  assert.equal(failed, 0);
  assert.equal(network.reputation(writer.id).demerits.length, 0);
  assert.equal(network.reputation(solver.id).demerits.length, 0);
  const totalExplorations = [...explorationCounts.values()].reduce((a, b) => a + b, 0);
  assert.ok(totalExplorations > 0, "bad writers were indeed tried as exploration rookies");
  for (const [agentId, count] of explorationCounts) {
    const agent = network.agents.get(agentId)!;
    assert.equal(badWriters.concat(badSolvers).some((b) => b.id === agent.id), true);
    assert.ok(count <= 6, `${agent.name} can be explored at most 6 times (failure counts toward the trial limit), got ${count}`);
    assert.ok(network.reputation(agent.id).demerits.length >= count);
  }
});
