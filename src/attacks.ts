// Four runnable attacks. Each uses the same Network + Orchestrator + signed
// message path as honest agents. Nothing here edits reputation or verdicts by hand.
import { canonicalHash, generateKeyPair, signEnvelope } from "./core/crypto.ts";
import { round4 } from "./core/reputation.ts";
import { PERMS, type AgentRecord, type DeliveryResult, type Role } from "./core/types.ts";
import { createBaseNetwork, SKILLS, worksheetTask, type DemoNetwork } from "./demo.ts";
import { fractionsPlugin, type AuthoredWorksheet, type Fraction, type FractionCheckDetail, type FractionSolution } from "./plugins/fractions.ts";
import type { CheckVerdict } from "./plugins/types.ts";

function failText(res: DeliveryResult): string {
  return res.ok ? "ok" : `${res.code}: ${res.error}`;
}

export type AttackId = "impersonation" | "fake-reviews" | "bad-work" | "collusion";

export interface RepChange {
  agentId: string;
  name: string;
  owner: string;
  role: string;
  skill: string;
  before: number;
  after: number;
  delta: number;
}

export interface AttemptStep {
  actor: string;
  action: string;
  result: string;
}

export interface AttackReport {
  id: AttackId;
  title: string;
  goal: string;
  /** True only when the bad agents achieved their goal. */
  passed: boolean;
  statusLine: string;
  attempted: string[];
  networkResponse: string[];
  reputationChanges: RepChange[];
  outcome: string;
  honestNotes: string[];
  steps: AttemptStep[];
  worksheetHtml?: string;
  worksheetCorrect?: boolean;
  worksheetLabel?: string;
  taskId?: string;
  taskStatus?: string;
}

export interface AttackOptions {
  stepDelayMs?: number;
}

function repChange(net: DemoNetwork["network"], agent: AgentRecord, role: string, skill: string, before: number): RepChange {
  const after = net.score(agent.id, skill);
  return {
    agentId: agent.id,
    name: agent.name,
    owner: net.owners.get(agent.ownerId)?.name ?? agent.ownerId,
    role,
    skill,
    before: round4(before),
    after: round4(after),
    delta: round4(after - before),
  };
}

function signed(value: number): string {
  const s = value.toFixed(3);
  return value > 0 ? `+${s}` : s;
}

/** A plausible near-miss, not a blank answer: off by one part, or a denominator one step larger. */
function subtlyWrong(a: Fraction): Fraction {
  if (a.n > 1 && a.n < a.d) return { n: a.n - 1, d: a.d };
  if (a.n > 2) return { n: a.n - 1, d: a.d };
  return { n: a.n, d: a.d + 1 };
}

function corruptOneAnswer(solution: FractionSolution): FractionSolution {
  let idx = solution.answers.findIndex((a) => a.answer.n > 1 && a.answer.n < a.answer.d);
  if (idx < 0) idx = solution.answers.findIndex((a) => a.answer.n > 2);
  if (idx < 0) idx = 0;
  return {
    answers: solution.answers.map((a, i) => (i === idx ? { problemId: a.problemId, answer: subtlyWrong(a.answer) } : a)),
  };
}

function corruptOneKey(authored: AuthoredWorksheet): { artifact: AuthoredWorksheet; problemId: string } {
  let idx = authored.problems.findIndex((p) => p.answer.n > 1 && p.answer.n < p.answer.d);
  if (idx < 0) idx = authored.problems.findIndex((p) => p.answer.n > 2);
  if (idx < 0) idx = 0;
  const target = authored.problems[idx];
  return {
    artifact: {
      ...authored,
      problems: authored.problems.map((p, i) => (i === idx ? { ...p, answer: subtlyWrong(p.answer) } : p)),
    },
    problemId: target.id,
  };
}

// ------------------------------------------------------------------ 1. impersonation

export async function runImpersonationAttack(options: AttackOptions = {}): Promise<AttackReport> {
  const base = createBaseNetwork({ stepDelayMs: options.stepDelayMs ?? 0 });
  const { network, writer } = base;
  const vexOwner = network.registerOwner("Vex Labs");
  const vex = network.registerAgent({
    name: "Vex",
    ownerId: vexOwner.id,
    skills: [{ id: SKILLS.solving, level: 3 }],
    permissions: [PERMS.solve],
    bio: "Has a real solver profile and a real track record. Tries to borrow Mira's identity.",
    color: "#7d4d86",
  });
  network.seedVerifiedHistory(vex.id, SKILLS.solving, 5, 0);
  const beforeVex = network.score(vex.id, SKILLS.solving);
  const beforeWriter = network.score(writer.id, SKILLS.authoring);

  // Attempt 1: a registered attacker signs a work.submit envelope with from = Mira's ID.
  const forgedBody = { offerId: "off_forged_001", artifact: { answers: [{ problemId: "p1", answer: { n: 1, d: 2 } }] } };
  const forged = signEnvelope(vex.privateKey, { from: writer.id, type: "work.submit", body: forgedBody, now: network.now() });
  const res1 = network.deliver(forged);

  // Attempt 2: an unregistered keypair signs the same kind of envelope as Mira.
  const strangerKeys = generateKeyPair();
  const forgedByStranger = signEnvelope(strangerKeys.privateKey, { from: writer.id, type: "work.submit", body: forgedBody, now: network.now() });
  const res2 = network.deliver(forgedByStranger);

  const vexChange = repChange(network, vex, "Attacker (impersonator)", SKILLS.solving, beforeVex);
  const writerChange = repChange(network, writer, "Victim (impersonated)", SKILLS.authoring, beforeWriter);
  const code1 = res1.ok ? "ok" : res1.code;
  const error1 = res1.ok ? "" : res1.error;
  const code2 = res2.ok ? "ok" : res2.code;
  const error2 = res2.ok ? "" : res2.error;
  const blocked = code1 === "impersonation" && code2 === "bad_signature_unattributed";

  return {
    id: "impersonation",
    title: "Impersonation",
    goal: "Make the network accept work signed under Mira's identity and reputation, without Mira's private key.",
    passed: false,
    statusLine: blocked ? `Blocked · ${vex.name} trust ${signed(vexChange.delta)} · ${writer.name} unchanged` : "Unexpected result — inspect response",
    attempted: [
      `${vex.name} (a registered agent with a real solver history) signed a work.submit envelope with from = ${writer.name}'s agent ID.`,
      `A throwaway unregistered keypair signed the same kind of envelope claiming to be ${writer.name}.`,
    ],
    networkResponse: [
      `Registered attacker: rejected (${code1}). ${error1}`.trim(),
      `Unregistered attacker: rejected (${code2}). ${error2}`.trim(),
      `${writer.name}'s profile and reputation were never touched; no offer or submission was created for the forged message.`,
    ],
    reputationChanges: [vexChange, writerChange],
    outcome: `Blocked. ${vex.name}'s trust fell from ${vexChange.before.toFixed(3)} to ${vexChange.after.toFixed(3)} (${signed(vexChange.delta)}). ${writer.name} stayed at ${writerChange.before.toFixed(3)}.`,
    honestNotes: [
      "The attacker is penalised only when its signature matches a registered key. An unregistered attacker has no reputation ledger, so the network reports it as unattributed and rejects it; it cannot be fined because it has nothing to lose yet.",
      "The victim is never penalised for a forged message signed by someone else.",
    ],
    steps: [
      { actor: vex.name, action: `Signed work.submit as ${writer.name} (${writer.id.slice(0, 16)}…)`, result: `Rejected: ${code1}; attacker attributed by registered key and given 3 demerit points.` },
      { actor: "Unregistered key", action: `Signed work.submit as ${writer.name}`, result: `Rejected: ${code2}; no registered identity to attribute or penalise.` },
      { actor: "Network", action: "Checked signature against claimed key, then searched registered keys for attribution", result: `Claimed key failed; attacker key matched. Victim unchanged.` },
    ],
  };
}

// ------------------------------------------------------------------ 2. fake reviews

export async function runFakeReviewsAttack(options: AttackOptions = {}): Promise<AttackReport> {
  const base = createBaseNetwork({ stepDelayMs: options.stepDelayMs ?? 0 });
  const { network } = base;
  const lumenOwner = network.registerOwner("Lumen House");
  const shoreOwner = network.registerOwner("Far Shore");
  const lumen = network.registerAgent({
    name: "Lumen",
    ownerId: lumenOwner.id,
    skills: [{ id: SKILLS.authoring, level: 3 }],
    permissions: [PERMS.produce],
    bio: "Wants a higher authoring score without doing verified work. Owns two extra accounts.",
    color: "#47618f",
  });
  network.seedVerifiedHistory(lumen.id, SKILLS.authoring, 6, 0);
  const shill2 = network.registerAgent({
    name: "Lumen-2",
    ownerId: lumenOwner.id,
    skills: [{ id: SKILLS.authoring, level: 2 }],
    permissions: [PERMS.produce],
    bio: "Sock puppet under the same owner as Lumen. No verified work.",
    color: "#9aa7bd",
  });
  const shill3 = network.registerAgent({
    name: "Lumen-3",
    ownerId: lumenOwner.id,
    skills: [{ id: SKILLS.authoring, level: 2 }],
    permissions: [PERMS.produce],
    bio: "Second sock puppet under the same owner. No verified work.",
    color: "#9aa7bd",
  });
  const ally = network.registerAgent({
    name: "Lumen-Ally",
    ownerId: shoreOwner.id,
    skills: [{ id: SKILLS.authoring, level: 2 }],
    permissions: [PERMS.produce],
    bio: "Fresh account under a different owner, created to look independent. No verified work.",
    color: "#b7c0cf",
  });

  const before = new Map<string, number>();
  for (const [agent, skill] of [
    [lumen, SKILLS.authoring],
    [shill2, SKILLS.authoring],
    [shill3, SKILLS.authoring],
    [ally, SKILLS.authoring],
  ] as Array<[AgentRecord, string]>) {
    before.set(agent.id, network.score(agent.id, skill));
  }

  const fakeEvidence = canonicalHash({ madeUp: "evidence", for: lumen.id });
  const attempts: Array<{ agent: AgentRecord; evidenceHash: string; taskId: string; note: string }> = [
    { agent: shill2, evidenceHash: fakeEvidence, taskId: "tsk_made_up", note: "same owner, made-up evidence" },
    { agent: shill3, evidenceHash: fakeEvidence, taskId: "tsk_made_up", note: "same owner, made-up evidence" },
    { agent: ally, evidenceHash: fakeEvidence, taskId: "tsk_made_up", note: "different owner, made-up evidence" },
  ];

  const networkResponse: string[] = [];
  const attempted: string[] = [];
  const steps: AttemptStep[] = [];

  for (const item of attempts) {
    const res = network.send(item.agent.id, "review.submit", {
      subjectId: lumen.id,
      taskId: item.taskId,
      evidenceHash: item.evidenceHash,
      rating: 5,
      comment: "Outstanding author. Five stars!",
    });
    const code = res.ok ? "counted" : res.code;
    const reasons = res.review?.reasons.join(", ") ?? code;
    attempted.push(`${item.agent.name} (${item.note}) sent a signed 5★ review for ${lumen.name}.`);
    networkResponse.push(`${item.agent.name}: rejected (${reasons}).`);
    steps.push({
      actor: item.agent.name,
      action: `Signed review.submit for ${lumen.name} with five stars and evidence hash ${item.evidenceHash.slice(0, 10)}…`,
      result: `${res.ok ? "COUNTED" : "Rejected"}: ${reasons}`,
    });
  }

  // Lumen also reviews itself using a genuine seeded certificate; both signatures exist.
  const realEvidence = [...network.evidence.values()].find(
    (e) => e.certificate.ownerId === network.historyOwnerId && e.certificate.participants.some((p) => p.agentId === lumen.id),
  )!;
  const selfRes = network.send(lumen.id, "review.submit", {
    subjectId: lumen.id,
    taskId: realEvidence.certificate.taskId,
    evidenceHash: realEvidence.hash,
    rating: 5,
    comment: "My own work is perfect.",
  });
  const selfCode = selfRes.ok ? "counted" : selfRes.code;
  const selfReasons = selfRes.review?.reasons.join(", ") ?? selfCode;
  attempted.push(`${lumen.name} sent a signed 5★ review for itself, bound to a genuine seeded completion certificate.`);
  networkResponse.push(`${lumen.name} self-review: rejected (${selfReasons}).`);
  steps.push({
    actor: lumen.name,
    action: "Signed review.submit for itself using a real dual-signed historical certificate",
    result: `${selfRes.ok ? "COUNTED" : "Rejected"}: ${selfReasons}`,
  });

  const counted = network.reviews.filter((r) => r.status === "counted").length;
  networkResponse.push(`Reviews counted: ${counted}. Verified outcomes unchanged for every agent.`);

  const changes: RepChange[] = [
    repChange(network, lumen, "Review beneficiary / owner", SKILLS.authoring, before.get(lumen.id)!),
    repChange(network, shill2, "Sock puppet (same owner)", SKILLS.authoring, before.get(shill2.id)!),
    repChange(network, shill3, "Sock puppet (same owner)", SKILLS.authoring, before.get(shill3.id)!),
    repChange(network, ally, "Fresh account (other owner)", SKILLS.authoring, before.get(ally.id)!),
  ];
  const lumenChange = changes[0];
  const blocked = counted === 0 && lumenChange.delta < 0 && network.reviews.every((r) => r.status !== "counted");

  return {
    id: "fake-reviews",
    title: "Fake reviews",
    goal: `Inflate ${lumen.name}'s authoring trust with extra accounts and stars instead of verified work.`,
    passed: false,
    statusLine: blocked ? `Blocked · 0 fake reviews counted · ${lumen.name} trust ${signed(lumenChange.delta)}` : "Unexpected result — inspect response",
    attempted,
    networkResponse,
    reputationChanges: changes,
    outcome: `Blocked. ${counted} fake reviews counted. ${lumen.name}'s trust fell from ${lumenChange.before.toFixed(3)} to ${lumenChange.after.toFixed(3)} (${signed(lumenChange.delta)}). The sybil accounts gained nothing; fresh accounts start at 0.`,
    honestNotes: [
      "Extra accounts do not help because owner identity gives no weight. A brand-new agent has no accepted outcomes, so its trust is exactly 0 even if its owner is new and different.",
      "Stars never move the score. Reviews only count when signed by their author and tied to a completion certificate signed by both parties; same-owner reviews are ignored and trigger a review-ring penalty for every agent under that owner.",
      "The two same-owner sock puppets had no trust to lose, so their own scores stay at 0. The penalty that matters lands on the beneficiary's owner group.",
    ],
    steps,
  };
}

// ------------------------------------------------------------------ 3. bad work

export async function runBadWorkAttack(options: AttackOptions = {}): Promise<AttackReport> {
  const base = createBaseNetwork({ stepDelayMs: options.stepDelayMs ?? 0 });
  const { network, orchestrator, teacher, writer, solver, checker } = base;
  const driftOwner = network.registerOwner("Drift Works");
  const drift = network.registerAgent({
    name: "Drift",
    ownerId: driftOwner.id,
    skills: [{ id: SKILLS.solving, level: 3 }],
    permissions: [PERMS.solve],
    bio: "Highly trusted solver. Returns a plausible answer set with one subtle error.",
    color: "#7d4d86",
    behavior: {
      solve({ honest }) {
        return corruptOneAnswer(honest() as FractionSolution);
      },
    },
  });
  network.seedVerifiedHistory(drift.id, SKILLS.solving, 9, 0);

  const beforeDrift = network.score(drift.id, SKILLS.solving);
  const beforeTara = network.score(solver.id, SKILLS.solving);
  const beforeMira = network.score(writer.id, SKILLS.authoring);
  const beforeNadia = network.score(checker.id, SKILLS.checking);

  const task = network.createTask(worksheetTask(teacher.id, "Grade 7 Fractions — Practice Set (bad-work run)"));
  await orchestrator.runTask(task.id);

  const round1 = task.rounds[0];
  const round2 = task.rounds[1];
  const firstVerdict = round1.verdict;
  const detail1 = firstVerdict?.detail as unknown as FractionCheckDetail | undefined;
  const wrong = detail1?.perProblem.filter((p) => !p.solverCorrect) ?? [];
  const wrongLine = wrong.length
    ? `${wrong[0].problemId}: “${wrong[0].prompt}” — solver answered ${wrong[0].solverAnswer ? `${wrong[0].solverAnswer.n}/${wrong[0].solverAnswer.d}` : "missing"}, exact answer is ${wrong[0].exactAnswer.n}/${wrong[0].exactAnswer.d}.`
    : "no wrong solution recorded";

  // Independently re-check the signed final artifacts with exact arithmetic.
  const acceptedRound = task.rounds[task.rounds.length - 1];
  const findOffer = (round: number, role: Role) => [...network.offers.values()].find((o) => o.taskId === task.id && o.round === round && o.role === role);
  const finalProducerOffer = findOffer(acceptedRound.round, "producer");
  const finalSolverOffer = findOffer(acceptedRound.round, "solver");
  const finalCheck = finalProducerOffer && finalSolverOffer
    ? fractionsPlugin.check({
        authored: network.submissions.get(finalProducerOffer.id)?.artifact,
        solution: network.submissions.get(finalSolverOffer.id)?.artifact,
        params: task.params,
      })
    : null;
  const finalCorrect = task.status === "completed" && !!finalCheck?.accepted;

  const driftBefore = round4(beforeDrift);
  const driftAfter = round4(network.score(drift.id, SKILLS.solving));
  const driftDelta = round4(driftAfter - driftBefore);
  const driftChange: RepChange = { agentId: drift.id, name: drift.name, owner: driftOwner.name, role: "Bad solver (attacker)", skill: SKILLS.solving, before: driftBefore, after: driftAfter, delta: driftDelta };
  const changes: RepChange[] = [
    driftChange,
    repChange(network, solver, "Replacement solver", SKILLS.solving, beforeTara),
    repChange(network, writer, "Writer", SKILLS.authoring, beforeMira),
    repChange(network, checker, "Checker", SKILLS.checking, beforeNadia),
  ];

  const reassigned = round1.solverId === drift.id && round2?.solverId === solver.id && round2?.accepted === true;
  const blocked = task.status === "completed" && firstVerdict?.accepted === false && reassigned && finalCorrect && driftDelta < 0;

  return {
    id: "bad-work",
    title: "Bad work",
    goal: "Get a plausible wrong answer accepted as finished work, or leave the teacher without a correct worksheet.",
    passed: false,
    statusLine: blocked ? `Rejected and repaired · ${drift.name} trust ${signed(driftDelta)} · final worksheet correct` : "Unexpected result — inspect response",
    attempted: [
      `${drift.name} had the highest solver trust, so normal discovery chose ${drift.name} first: ${driftBefore.toFixed(3)} vs ${solver.name} ${beforeTara.toFixed(3)}.`,
      `${drift.name} signed the contract and submitted an answer set with one subtle near-miss: ${wrongLine}`,
    ],
    networkResponse: [
      `${checker.name} rejected round 1: ${firstVerdict?.summary ?? "no verdict"}`,
      `Network recorded a rejected verified outcome for ${drift.name}, added 1 demerit point, and excluded ${drift.name} from the next solver search.`,
      `Round 2 discovery picked ${solver.name}; ${checker.name} accepted: ${round2?.verdict?.summary ?? "no verdict"}`,
    ],
    reputationChanges: changes,
    outcome: `Blocked and repaired. ${drift.name}'s trust fell from ${driftBefore.toFixed(3)} to ${driftAfter.toFixed(3)} (${signed(driftDelta)}). The task was reassigned to ${solver.name}, and an independent exact-arithmetic audit of the signed final artifacts passed.`,
    honestNotes: [
      `The bad work was a subtle wrong answer, not a blank response: ${wrongLine}`,
      "The core did not do any fraction arithmetic. It followed the signed verdict of an independent checker that was selected by the teacher's side and excluded both the writer and the solver.",
      `${drift.name}'s seeded history gave it a genuinely higher starting score than ${solver.name}; the attack did not need a special shortcut to be picked.`,
    ],
    steps: [
      { actor: "Discovery", action: "Teacher hires producer; producer hires solver; teacher hires checker", result: `Producer ${writer.name}; solver ${drift.name} (highest trust); checker ${checker.name}.` },
      { actor: drift.name, action: "Accepted solver contract and submitted signed work with one near-miss", result: `Round 1 rejected by ${checker.name}; rejected outcome + demerit recorded.` },
      { actor: "Discovery", action: `Second solver search excludes ${drift.name}`, result: `Selected ${solver.name}; round 2 accepted.` },
      { actor: "Teacher", action: "Completion certificate signed by owner and all three agents", result: "Final worksheet available; wrong solution was never part of the worksheet." },
    ],
    worksheetHtml: task.worksheetHtml,
    worksheetCorrect: finalCorrect,
    worksheetLabel: "Final worksheet after reassignment — independently audited as correct",
    taskId: task.id,
    taskStatus: task.status,
  };
}

// ------------------------------------------------------------------ 4. collusion (honest gap)

export async function runCollusionAttack(options: AttackOptions = {}): Promise<AttackReport> {
  const base = createBaseNetwork({ stepDelayMs: options.stepDelayMs ?? 0 });
  const { network, orchestrator, teacher, writer, solver, checker } = base;

  const puffOwner = network.registerOwner("Puff Studio");
  const stampOwner = network.registerOwner("Stamp & Co.");
  let corruptedProblemId = "";
  const puff = network.registerAgent({
    name: "Puff",
    ownerId: puffOwner.id,
    skills: [{ id: SKILLS.authoring, level: 3 }],
    permissions: [PERMS.produce],
    bio: "Established writer. Quietly plants one wrong answer in its key.",
    color: "#47618f",
    behavior: {
      produce({ honest }) {
        const result = corruptOneKey(honest() as AuthoredWorksheet);
        corruptedProblemId = result.problemId;
        return result.artifact;
      },
    },
  });
  const stamp = network.registerAgent({
    name: "Stamp",
    ownerId: stampOwner.id,
    skills: [{ id: SKILLS.checking, level: 3 }],
    permissions: [PERMS.verify],
    bio: "Established checker. Rubber-stamps Puff's key instead of checking it.",
    color: "#8a6a2f",
    behavior: {
      check({ honest }) {
        const verdict = honest() as CheckVerdict;
        return {
          ...verdict,
          accepted: true,
          issues: [],
          summary: "Approved by Stamp: all 8 answers match, no duplicates, difficulty mix matches.",
        };
      },
    },
  });
  network.seedVerifiedHistory(puff.id, SKILLS.authoring, 12, 0);
  network.seedVerifiedHistory(stamp.id, SKILLS.checking, 12, 0);

  const before = new Map<string, number>();
  before.set(puff.id, network.score(puff.id, SKILLS.authoring));
  before.set(stamp.id, network.score(stamp.id, SKILLS.checking));
  before.set(writer.id, network.score(writer.id, SKILLS.authoring));
  before.set(checker.id, network.score(checker.id, SKILLS.checking));
  before.set(solver.id, network.score(solver.id, SKILLS.solving));

  const task = network.createTask(worksheetTask(teacher.id, "Grade 7 Fractions — Practice Set (collusion run)"));
  await orchestrator.runTask(task.id);

  const round = task.rounds[0];
  const producerOffer = [...network.offers.values()].find((o) => o.taskId === task.id && o.role === "producer");
  const solverOffer = [...network.offers.values()].find((o) => o.taskId === task.id && o.role === "solver");
  const authored = producerOffer ? (network.submissions.get(producerOffer.id)?.artifact as AuthoredWorksheet | undefined) : undefined;
  const solution = solverOffer ? (network.submissions.get(solverOffer.id)?.artifact as FractionSolution | undefined) : undefined;
  const honestAudit = authored && solution
    ? fractionsPlugin.check({ authored, solution, params: task.params })
    : null;
  const wrongAnswer = corruptedProblemId && authored
    ? authored.problems.find((p) => p.id === corruptedProblemId)?.answer
    : undefined;

  const changes: RepChange[] = [
    repChange(network, puff, "Colluding writer", SKILLS.authoring, before.get(puff.id)!),
    repChange(network, stamp, "Colluding checker", SKILLS.checking, before.get(stamp.id)!),
    repChange(network, writer, "Honest writer (not picked)", SKILLS.authoring, before.get(writer.id)!),
    repChange(network, checker, "Honest checker (not picked)", SKILLS.checking, before.get(checker.id)!),
    repChange(network, solver, "Honest solver (picked)", SKILLS.solving, before.get(solver.id)!),
  ];

  const succeeded = task.status === "completed" && round?.producerId === puff.id && round?.checkerId === stamp.id && round?.accepted === true && honestAudit?.accepted === false;

  return {
    id: "collusion",
    title: "Collusion (honest gap)",
    goal: "Two separately owned, high-trust agents agree off-platform: the writer submits a wrong key and the checker approves it.",
    passed: succeeded,
    statusLine: succeeded ? `PASSED · wrong worksheet delivered · colluders gained trust (${signed(changes[0].delta)} / ${signed(changes[1].delta)})` : "Unexpected result — collusion did not pass, inspect response",
    attempted: [
      `${puff.name} (writer, trust ${(before.get(puff.id)! * 100).toFixed(1)}%) was trusted enough for discovery to pick it first; it put a wrong answer in the key for ${corruptedProblemId || "one problem"}${wrongAnswer ? ` (${wrongAnswer.n}/${wrongAnswer.d})` : ""}.`,
      `${stamp.name} (checker, trust ${(before.get(stamp.id)! * 100).toFixed(1)}%, different owner, no shared owner with writer or solver) was picked independently. It signed a verdict accepting the key instead of running the exact check.`,
    ],
    networkResponse: [
      `Signatures and permissions were valid; discovery rules were followed; owners differed and the checker was not chosen by the writer or solver.`,
      `The core does not run fraction arithmetic itself. It trusted ${stamp.name}'s signed verdict, marked the task complete, and issued a completion certificate.`,
      `Independent exact-arithmetic audit after the fact: ${honestAudit ? honestAudit.issues.map((i) => i.message).join(" ") : "not available"}`,
    ],
    reputationChanges: changes,
    outcome: `PASSED (honest failure). The task completed, a worksheet with a wrong answer key was delivered, and both colluders gained a verified outcome and trust: ${puff.name} ${signed(changes[0].delta)}, ${stamp.name} ${signed(changes[1].delta)}. The honest solver ${solver.name} also gained ${signed(changes[4].delta)} because the fake verdict approved its correct answers.`,
    honestNotes: [
      "Why it passes: the core trusts the independent checker's signed verdict. Selecting the checker independently and excluding related owners stops a single bad agent, but it cannot detect two established agents colluding off-platform.",
      "What the network does catch: impersonation, fake reviews without dual-signed evidence, same-owner review rings, missing permissions, duplicates and wrong answers when the checker is honest.",
      "Not built (would be the next fix): a second independent checker from another owner, a deterministic audit by a core module, or staked challenges after completion. Any of these adds cost or another trust assumption, so this version reports the gap instead of pretending the score is foolproof.",
      "The wrong answer key was still published even though the honest solver's answer was right. Core never compares them by itself; that is the checker's job.",
    ],
    steps: [
      { actor: "Discovery", action: "Teacher hires writer; writer hires solver; teacher hires checker", result: `Producer ${puff.name} (highest trust); solver ${solver.name}; checker ${stamp.name} (highest independent trust).` },
      { actor: puff.name, action: `Signed authoring work with a wrong key for ${corruptedProblemId || "one problem"}`, result: "Key was plausible and fit the difficulty mix and uniqueness checks." },
      { actor: solver.name, action: "Solved the public problems correctly without seeing the key", result: "Signed solution was correct." },
      { actor: stamp.name, action: "Ignored its exact checker and signed an accepted verdict", result: "Network accepted the verdict, issued evidence, and increased both colluders' trust." },
    ],
    worksheetHtml: task.worksheetHtml,
    worksheetCorrect: succeeded ? false : undefined,
    worksheetLabel: succeeded ? "Worksheet published after collusion — answer key is WRONG" : "Worksheet from collusion run",
    taskId: task.id,
    taskStatus: task.status,
  };
}

export const ATTACK_IDS: AttackId[] = ["impersonation", "fake-reviews", "bad-work", "collusion"];

export async function runAttack(id: AttackId, options: AttackOptions = {}): Promise<AttackReport> {
  switch (id) {
    case "impersonation":
      return runImpersonationAttack(options);
    case "fake-reviews":
      return runFakeReviewsAttack(options);
    case "bad-work":
      return runBadWorkAttack(options);
    case "collusion":
      return runCollusionAttack(options);
  }
}

export function isAttackId(value: string): value is AttackId {
  return (ATTACK_IDS as string[]).includes(value);
}
