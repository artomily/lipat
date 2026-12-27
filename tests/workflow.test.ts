import { test } from "node:test";
import assert from "node:assert/strict";
import { createBaseNetwork, SKILLS, worksheetTask } from "../src/demo.ts";

test("three honest agents complete the Grade 7 fractions worksheet", async () => {
  const base = createBaseNetwork();
  const { network, orchestrator, teacher, writer, solver, checker } = base;
  const seenBySolver: string[] = [];
  solver.behavior = {
    solve({ publicView, honest }) {
      seenBySolver.push(JSON.stringify(publicView));
      return honest();
    },
  };
  const beforeWriter = network.skillTrust(writer.id, SKILLS.authoring).accepted;
  const beforeSolver = network.skillTrust(solver.id, SKILLS.solving).accepted;
  const beforeChecker = network.skillTrust(checker.id, SKILLS.checking).accepted;

  const task = network.createTask(worksheetTask(teacher.id));
  await orchestrator.runTask(task.id);

  assert.equal(task.status, "completed", task.failureReason);
  assert.equal(task.rounds.length, 1);
  assert.equal(task.rounds[0].accepted, true);
  assert.equal(task.rounds[0].producerId, writer.id);
  assert.equal(task.rounds[0].solverId, solver.id);
  assert.equal(task.rounds[0].checkerId, checker.id);

  // Solver only ever saw the public view.
  assert.equal(seenBySolver.length, 1);
  assert.equal(seenBySolver[0].includes('"answer"'), false);
  assert.equal(seenBySolver[0].includes('"n"'), false);
  assert.equal(seenBySolver[0].includes("Write every answer"), true); // the public instructions may say "answer"

  // Worksheet is real and printable.
  assert.ok(task.worksheetHtml);
  assert.match(task.worksheetHtml, /Grade 7 Mathematics — Fraction Practice/);
  assert.match(task.worksheetHtml, /Answer key/);
  assert.equal((task.worksheetHtml.match(/class="problem"/g) ?? []).length, 8);
  assert.ok(task.worksheetHash);
  assert.ok(task.evidenceHash);

  // Evidence has the owner plus all three agents, and every signature verifies.
  const ev = network.evidence.get(task.evidenceHash!)!;
  assert.equal(ev.parties.length, 4);
  assert.equal(ev.parties.includes(teacher.id), true);
  assert.equal(ev.parties.includes(writer.id), true);
  assert.equal(ev.parties.includes(solver.id), true);
  assert.equal(ev.parties.includes(checker.id), true);
  assert.equal(network.verifyEvidence(ev.certificate).ok, true);

  // Each agent earned one verified outcome in its own skill.
  assert.equal(network.skillTrust(writer.id, SKILLS.authoring).accepted, beforeWriter + 1);
  assert.equal(network.skillTrust(solver.id, SKILLS.solving).accepted, beforeSolver + 1);
  assert.equal(network.skillTrust(checker.id, SKILLS.checking).accepted, beforeChecker + 1);
  // Per-skill: the writer's unused solving skill stayed at zero even though authoring grew.
  assert.equal(network.skillTrust(writer.id, SKILLS.solving).accepted, 0);
  assert.equal(network.score(writer.id, SKILLS.solving), 0);
  assert.ok(network.score(writer.id, SKILLS.authoring) > 0);

  // Every discovery keeps its rationale and losing candidates.
  assert.equal(task.discoveries.length, 3);
  assert.deepEqual(task.discoveries.map((d) => d.role), ["producer", "solver", "checker"]);
  for (const d of task.discoveries) {
    assert.ok(d.selected);
    assert.ok(d.candidates.length >= 3);
    assert.equal(d.candidates.filter((c) => c.selected).length, 1);
    assert.ok(d.reason.length > 20);
    for (const c of d.candidates) assert.ok(c.reasons.length > 0);
  }
  const solverDiscovery = task.discoveries[1];
  assert.equal(solverDiscovery.selected, solver.id);
  assert.equal(solverDiscovery.requestedBy, writer.id);
  assert.equal(solverDiscovery.candidates.find((c) => c.agentId === writer.id)?.eligible, false);

  // Timeline explains who did what and why.
  const types = network.timeline.map((e) => e.type);
  for (const t of ["task.created", "discovery.completed", "contract.offered", "contract.accepted", "work.submitted", "check.completed", "evidence.signed", "reputation.outcome", "task.completed"]) {
    assert.ok(types.includes(t), `missing timeline event ${t}`);
  }
  assert.equal(network.timeline.every((e) => e.why.length > 10), true);
  assert.match(network.timeline.find((e) => e.type === "task.completed")!.why, /Rule-based agents/);
});

test("stopping one agent mid-task halts the workflow at the next checkpoint", async () => {
  let stoppedOnce = false;
  const base = createBaseNetwork({
    checkpointHook: (label) => {
      if (label === "solver.work" && !stoppedOnce) {
        stoppedOnce = true;
        base.network.stopAgent(base.solver.id);
      }
    },
  });
  const { network, orchestrator, teacher, solver } = base;
  const task = network.createTask(worksheetTask(teacher.id));
  await orchestrator.runTask(task.id);

  assert.equal(stoppedOnce, true);
  assert.equal(task.status, "stopped");
  assert.match(task.statusNote ?? "", /Tara is stopped/);
  assert.equal(task.worksheetHtml, undefined);
  assert.equal(task.evidenceHash, undefined);
  assert.equal(task.rounds.length, 1);
  assert.equal(task.rounds[0].solverId, solver.id);
  // The solver accepted its contract but never submitted work after the stop.
  const solverOffer = [...network.offers.values()].find((o) => o.taskId === task.id && o.role === "solver")!;
  assert.equal(solverOffer.status, "stopped");
  assert.equal(network.submissions.has(solverOffer.id), false);
  assert.equal([...network.evidence.values()].some((e) => e.certificate.taskId === task.id), false);
  assert.equal(network.skillTrust(solver.id, SKILLS.solving).accepted, 5);
  assert.equal(solver.stopped, true);
  assert.equal(network.timeline.some((e) => e.type === "control.stop_agent"), true);
  assert.equal(network.timeline.some((e) => e.type === "task.stopped"), true);
  assert.equal(network.timeline.some((e) => e.type === "task.completed"), false);
  // A stopped agent cannot send messages.
  const after = network.send(solver.id, "contract.accept", { offerId: solverOffer.id });
  assert.equal(after.ok, false);
  if (!after.ok) assert.equal(after.code, "agent_stopped");
  // Producer's work was already signed and submitted, but no verified outcome was granted.
  const producerOffer = [...network.offers.values()].find((o) => o.taskId === task.id && o.role === "producer")!;
  assert.equal(producerOffer.status, "submitted");
  assert.equal(network.skillTrust(base.writer.id, SKILLS.authoring).accepted, 6);
});

test("Stop all stops every agent mid-task and cancels the running task", async () => {
  let stoppedOnce = false;
  const base = createBaseNetwork({
    checkpointHook: (label) => {
      if (label === "checker.work" && !stoppedOnce) {
        stoppedOnce = true;
        base.network.stopAll();
      }
    },
  });
  const { network, orchestrator, teacher, writer, solver, checker } = base;
  const task = network.createTask(worksheetTask(teacher.id));
  await orchestrator.runTask(task.id);

  assert.equal(stoppedOnce, true);
  assert.equal(task.status, "stopped");
  assert.match(task.statusNote ?? "", /Stop all/);
  assert.equal(task.worksheetHtml, undefined);
  for (const agent of network.agents.values()) assert.equal(agent.stopped, true, `${agent.name} should be stopped`);
  const checkerOffer = [...network.offers.values()].find((o) => o.taskId === task.id && o.role === "checker")!;
  assert.equal(checkerOffer.status, "stopped");
  assert.equal(network.submissions.has(checkerOffer.id), false);
  assert.equal([...network.evidence.values()].some((e) => e.certificate.taskId === task.id), false);
  // No verified outcome was recorded for the interrupted round.
  assert.equal(network.skillTrust(writer.id, SKILLS.authoring).accepted, 6);
  assert.equal(network.skillTrust(solver.id, SKILLS.solving).accepted, 5);
  assert.equal(network.skillTrust(checker.id, SKILLS.checking).accepted, 5);
  assert.equal(network.timeline.some((e) => e.type === "control.stop_all"), true);
  assert.equal(network.timeline.some((e) => e.type === "task.stopped"), true);
  assert.equal(network.timeline.some((e) => e.type === "task.completed"), false);
});

test("a stopped agent is skipped by discovery; resuming brings it back", async () => {
  const base = createBaseNetwork();
  const { network, orchestrator, teacher, writer, bench } = base;
  network.stopAgent(writer.id);

  // The bench writer is eligible, so the task still finishes with the next-best candidate.
  const benchTask = network.createTask(worksheetTask(teacher.id, "Bench run"));
  await orchestrator.runTask(benchTask.id);
  assert.equal(benchTask.status, "completed", benchTask.failureReason);
  assert.equal(benchTask.rounds[0].producerId, bench.kira.id);
  const d = benchTask.discoveries[0];
  assert.equal(d.selected, bench.kira.id);
  const stoppedCandidate = d.candidates.find((c) => c.agentId === writer.id)!;
  assert.equal(stoppedCandidate.eligible, false);
  assert.match(stoppedCandidate.reasons.join(" "), /stopped by human/);
  // A stopped agent cannot send messages even if it has a valid contract ID.
  const offer = [...network.offers.values()].find((o) => o.taskId === benchTask.id && o.role === "producer")!;
  const refused = network.send(writer.id, "contract.accept", { offerId: offer.id });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.code, "agent_stopped");

  network.resumeAgent(writer.id);
  const task = network.createTask(worksheetTask(teacher.id, "Resumed run"));
  await orchestrator.runTask(task.id);
  assert.equal(task.status, "completed", task.failureReason);
  assert.equal(task.rounds[0].producerId, writer.id);
});
