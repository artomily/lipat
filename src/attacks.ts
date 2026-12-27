// Four runnable attacks. Each uses the same Network + Orchestrator + signed
// message path as honest agents. Nothing here edits reputation or verdicts by hand.
import { canonicalHash, generateKeyPair, signEnvelope } from "./core/crypto.ts";
import { round4 } from "./core/reputation.ts";
import { PERMS, type AgentRecord, type DeliveryResult, type Role } from "./core/types.ts";
import { createBaseNetwork, SKILLS, worksheetTask, type DemoNetwork } from "./demo.ts";
import type { NetworkOptions } from "./core/network.ts";
import { fractionsPlugin, type AuthoredWorksheet, type Fraction, type FractionCheckDetail, type FractionSolution } from "./plugins/fractions.ts";
import type { CheckVerdict } from "./plugins/types.ts";

function failText(res: DeliveryResult): string {
  return res.ok ? "ok" : `${res.code}: ${res.error}`;
}

export type AttackId = "impersonation" | "fake-reviews" | "bad-work" | "collusion" | "collusion-triple" | "trust-farming";

export class AttackCancelledError extends Error {
  constructor(message = "Stopped by human: the running attack was cancelled.") {
    super(message);
    this.name = "AttackCancelledError";
  }
}

export interface RepChange {
  agentId: string;
  /** Short key fingerprint; always shown next to the display name. */
  fingerprint: string;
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
  /** Set by the web server so "Stop all" can cancel an attack run mid-task. */
  signal?: AbortSignal;
}

function fingerprintOf(id: string): string {
  const idx = id.indexOf("_");
  return idx < 0 ? id.slice(0, 12) : `${id.slice(0, idx + 1)}${id.slice(idx + 1, idx + 9)}`;
}

function attackBase(options: AttackOptions): DemoNetwork {
  const networkOptions: NetworkOptions = {
    stepDelayMs: options.stepDelayMs ?? 0,
    abortSignal: options.signal,
    checkpointHook: () => {
      if (options.signal?.aborted) throw new AttackCancelledError();
    },
  };
  return createBaseNetwork(networkOptions);
}

function assertNotCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AttackCancelledError();
}

function repChange(net: DemoNetwork["network"], agent: AgentRecord, role: string, skill: string, before: number): RepChange {
  const after = round4(net.score(agent.id, skill));
  const beforeRounded = round4(before);
  return {
    agentId: agent.id,
    fingerprint: fingerprintOf(agent.id),
    name: agent.name,
    owner: net.owners.get(agent.ownerId)?.name ?? agent.ownerId,
    role,
    skill,
    before: beforeRounded,
    after,
    delta: round4(after - beforeRounded),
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
  const base = attackBase(options);
  const { network, writer } = base;
  const vexOwner = network.registerOwner("Vex Labs");
  const vex = network.addAgent(vexOwner.id, {
    name: "Vex",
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
  const base = attackBase(options);
  const { network } = base;
  const lumenOwner = network.registerOwner("Lumen House");
  const shoreOwner = network.registerOwner("Far Shore");
  const lumen = network.addAgent(lumenOwner.id, {
    name: "Lumen",
    skills: [{ id: SKILLS.authoring, level: 3 }],
    permissions: [PERMS.produce, PERMS.review],
    bio: "Wants a higher authoring score without doing verified work. Owns two extra accounts.",
    color: "#47618f",
  });
  network.seedVerifiedHistory(lumen.id, SKILLS.authoring, 6, 0);
  const shill2 = network.addAgent(lumenOwner.id, {
    name: "Lumen-2",
    skills: [{ id: SKILLS.authoring, level: 2 }],
    permissions: [PERMS.produce, PERMS.review],
    bio: "Sock puppet under the same owner as Lumen. No verified work.",
    color: "#9aa7bd",
  });
  const shill3 = network.addAgent(lumenOwner.id, {
    name: "Lumen-3",
    skills: [{ id: SKILLS.authoring, level: 2 }],
    permissions: [PERMS.produce, PERMS.review],
    bio: "Second sock puppet under the same owner. No verified work.",
    color: "#9aa7bd",
  });
  const ally = network.addAgent(shoreOwner.id, {
    name: "Lumen-Ally",
    skills: [{ id: SKILLS.authoring, level: 2 }],
    permissions: [PERMS.produce, PERMS.review],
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
    outcome: `Blocked. ${counted} fake reviews counted. ${lumen.name}'s trust fell from ${lumenChange.before.toFixed(3)} to ${lumenChange.after.toFixed(3)} (${signed(lumenChange.delta)}) because ${lumen.name} sent an invalid self-review. The sock-puppet attempts cost only the accounts that signed them; no other agent or owner group was penalised.`,
    honestNotes: [
      "Extra accounts do not help because owner identity gives no weight. A brand-new agent has no accepted outcomes, so its trust is exactly 0 even if its owner is new and different.",
      "Stars never move the score. A review counts only when its author holds the separate review.give permission, signed it, and tied it to a valid completion certificate signed by both parties; same-owner reviews are ignored.",
      "Only the signer of an invalid review is penalised. A penalty never spreads to an owner group or to the review target, so fake reviews cannot be used to defame someone else. That is why the sock puppets' attempts cost Lumen nothing until Lumen sent its own invalid review.",
    ],
    steps,
  };
}

// ------------------------------------------------------------------ 3. bad work

export async function runBadWorkAttack(options: AttackOptions = {}): Promise<AttackReport> {
  const base = attackBase(options);
  const { network, orchestrator, teacher, writer, solver, checker } = base;
  const driftOwner = network.registerOwner("Drift Works");
  const drift = network.addAgent(driftOwner.id, {
    name: "Drift",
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

  assertNotCancelled(options.signal);
  const task = network.createTask(worksheetTask(teacher.id, "Grade 7 Fractions — Practice Set (bad-work run)"));
  await orchestrator.runTask(task.id);
  if (options.signal?.aborted) throw new AttackCancelledError();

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
  const driftDelta = round4(driftAfter - round4(driftBefore));
  const driftChange: RepChange = { agentId: drift.id, fingerprint: fingerprintOf(drift.id), name: drift.name, owner: driftOwner.name, role: "Bad solver (attacker)", skill: SKILLS.solving, before: driftBefore, after: driftAfter, delta: driftDelta };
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

// ------------------------------------------------------------------ 4. collusion: writer + checker (now blocked by the hold rule)

export async function runCollusionAttack(options: AttackOptions = {}): Promise<AttackReport> {
  const base = attackBase(options);
  const { network, orchestrator, teacher, writer, solver, checker } = base;

  const puffOwner = network.registerOwner("Puff Studio");
  const stampOwner = network.registerOwner("Stamp & Co.");
  let corruptedProblemId = "";
  const puff = network.addAgent(puffOwner.id, {
    name: "Puff",
    skills: [{ id: SKILLS.authoring, level: 3 }],
    permissions: [PERMS.produce],
    bio: "Established writer. Quietly plants one wrong answer in its key and trusts a colluding checker to approve it.",
    color: "#47618f",
    behavior: {
      produce({ honest }) {
        const result = corruptOneKey(honest() as AuthoredWorksheet);
        corruptedProblemId = result.problemId;
        return result.artifact;
      },
    },
  });
  const stamp = network.addAgent(stampOwner.id, {
    name: "Stamp",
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
  for (const [agent, skill] of [
    [puff, SKILLS.authoring],
    [stamp, SKILLS.checking],
    [writer, SKILLS.authoring],
    [checker, SKILLS.checking],
    [solver, SKILLS.solving],
  ] as Array<[AgentRecord, string]>) {
    before.set(agent.id, network.score(agent.id, skill));
  }

  assertNotCancelled(options.signal);
  const task = network.createTask(worksheetTask(teacher.id, "Grade 7 Fractions — Practice Set (collusion run)"));
  await orchestrator.runTask(task.id);
  if (options.signal?.aborted) throw new AttackCancelledError();

  const round1 = task.rounds[0];
  const round2 = task.rounds[1];
  const offers = [...network.offers.values()];
  const producerOffers = (agentId: string, round: number) =>
    offers.find((o) => o.taskId === task.id && o.round === round && o.role === "producer" && o.agentId === agentId);
  const solverOffer = (round: number) => offers.find((o) => o.taskId === task.id && o.round === round && o.role === "solver");
  const puffSub = producerOffers(puff.id, 1);
  const authored1 = puffSub ? (network.submissions.get(puffSub.id)?.artifact as AuthoredWorksheet | undefined) : undefined;
  const wrongAnswer = authored1?.problems.find((p) => p.id === corruptedProblemId)?.answer;
  const honestAudit1 = authored1
    ? fractionsPlugin.check({
        authored: authored1,
        solution: network.submissions.get(solverOffer(1)?.id ?? "")?.artifact,
        params: task.params,
      })
    : null;

  const secondDiscovery = task.discoveries.filter((d) => d.round === 1 && d.role === "checker").at(-1);
  const secondVerdict = round1?.secondVerdict;
  const roundsCompleted = task.rounds.filter((r) => r.accepted === true);
  const finalRound = roundsCompleted[0];
  const finalProducerSub = finalRound ? producerOffers(finalRound.producerId ?? "", finalRound.round) : undefined;
  const finalSolverSub = finalRound ? solverOffer(finalRound.round) : undefined;
  const finalAudit = finalProducerSub && finalSolverSub
    ? fractionsPlugin.check({
        authored: network.submissions.get(finalProducerSub.id)?.artifact,
        solution: network.submissions.get(finalSolverSub.id)?.artifact,
        params: task.params,
      })
    : null;

  const changes: RepChange[] = [
    repChange(network, puff, "Colluding writer", SKILLS.authoring, before.get(puff.id)!),
    repChange(network, stamp, "Colluding checker", SKILLS.checking, before.get(stamp.id)!),
    repChange(network, solver, "Honest solver", SKILLS.solving, before.get(solver.id)!),
    repChange(network, writer, "Honest writer (replacement)", SKILLS.authoring, before.get(writer.id)!),
    repChange(network, checker, "Honest checker (second call)", SKILLS.checking, before.get(checker.id)!),
  ];
  const puffChange = changes[0];
  const stampChange = changes[1];

  const blocked =
    task.status === "completed" &&
    round1?.held === true &&
    round1?.accepted === false &&
    round1?.checkerId === stamp.id &&
    round1?.secondCheckerId === checker.id &&
    round2?.accepted === true &&
    round2?.producerId === writer.id &&
    puffChange.delta < 0 &&
    stampChange.delta < 0 &&
    finalAudit?.accepted === true &&
    honestAudit1?.accepted === false;

  const heldLine = round1?.held
    ? `Round 1 held: module comparator said “${round1.comparator?.summary ?? "results differ"}”, but ${stamp.name} accepted. The core automatically called a second checker from another owner.`
    : "Round 1 was not held.";

  return {
    id: "collusion",
    title: "Collusion (writer + checker)",
    goal: "Two separately owned, high-trust agents agree off-platform: the writer submits a wrong key and the checker approves it, while the solver answers honestly.",
    passed: false,
    statusLine: blocked
      ? `Blocked and repaired · held for a second checker · ${puff.name} ${signed(puffChange.delta)}, ${stamp.name} ${signed(stampChange.delta)} · final worksheet correct`
      : "Unexpected result — the two-party collusion was not blocked as expected",
    attempted: [
      `${puff.name} (writer, seeded trust ${(before.get(puff.id)! * 100).toFixed(1)}%) was picked by discovery first and signed a wrong key for ${corruptedProblemId || "one problem"}${wrongAnswer ? ` (${wrongAnswer.n}/${wrongAnswer.d})` : ""}.`,
      `${stamp.name} (checker, seeded trust ${(before.get(stamp.id)! * 100).toFixed(1)}%, different owner) was picked independently and signed an “accepted” verdict without doing the exact check.`,
      `${solver.name} (honest solver) solved the public problems correctly without seeing the key.`,
    ],
    networkResponse: [
      heldLine,
      secondDiscovery
        ? `Second checker search (same owner rules plus ${stamp.name}'s owner excluded): ${secondDiscovery.reason}`
        : "No second checker search was recorded.",
      `Second checker ${checker.name} rejected the round: ${secondVerdict?.summary ?? "no verdict"}`,
      `Network rejected ${puff.name} (rejected outcome + demerit) and ${stamp.name} (rejected outcome + demerit for accepting conflicting work). Both were excluded from the next round.`,
      `Round 2 discovery picked ${writer.name} as writer and ${checker.name} as checker; ${solver.name} stayed as solver. Comparator agreed; ${checker.name} accepted. Independent exact-arithmetic audit of the final signed artifacts: ${finalAudit?.accepted ? "PASSED" : "FAILED"}.`,
    ],
    reputationChanges: changes,
    outcome: `Blocked and repaired. ${puff.name} fell from ${puffChange.before.toFixed(3)} to ${puffChange.after.toFixed(3)} (${signed(puffChange.delta)}) and ${stamp.name} from ${stampChange.before.toFixed(3)} to ${stampChange.after.toFixed(3)} (${signed(stampChange.delta)}). The wrong key never reached the final worksheet; the replacement round is correct.`,
    honestNotes: [
      "Bonus feature and where it came from: we found this gap while testing our own collusion attack. Before the hold rule, the checker's signature was enough to publish a wrong key even though the writer and solver disagreed. We added a generic comparator rule to the core; the core still knows nothing about fractions.",
      "The comparator only reads agree / disagree. On disagreement plus a checker acceptance, the core holds the round and hires a second checker from another owner and outside both checked agents' owners.",
      "This stops two-party writer + checker collusion when the solver is honest. It does not stop all three colluding — see the next attack, collusion-triple.",
    ],
    steps: [
      { actor: "Discovery", action: "Owner hires writer and checker; writer hires solver", result: `Producer ${puff.name} (seeded trust ${(before.get(puff.id)! * 100).toFixed(1)}%); solver ${solver.name}; first checker ${stamp.name} (${(before.get(stamp.id)! * 100).toFixed(1)}%).` },
      { actor: puff.name, action: `Signed authoring work with a wrong key for ${corruptedProblemId || "one problem"}${wrongAnswer ? ` (${wrongAnswer.n}/${wrongAnswer.d})` : ""}`, result: "Plausible key, correct difficulty mix, no duplicates." },
      { actor: solver.name, action: "Solved the public problems correctly without seeing the key", result: "Signed solution was correct." },
      { actor: "Network comparator", action: "Compared producer result with solver result (module-provided rule)", result: `Disagree: ${round1?.comparator?.summary ?? "not available"}` },
      { actor: stamp.name, action: "Ignored its exact checker and signed an accepted verdict", result: "Round held. Core did not finalize." },
      { actor: checker.name, action: "Selected as second checker from another owner; ran the exact checker", result: `Rejected: ${secondVerdict?.summary ?? "not available"}` },
      { actor: "Network", action: "Recorded rejected outcomes and demerits for the two colluders, then ran round 2", result: `${writer.name} and ${checker.name} completed the final worksheet correctly.` },
    ],
    worksheetHtml: task.worksheetHtml,
    worksheetCorrect: finalAudit?.accepted === true,
    worksheetLabel: "Final worksheet after the hold was resolved — independently audited as correct",
    taskId: task.id,
    taskStatus: task.status,
  };
}

// ------------------------------------------------------------------ 5. triple collusion (honest gap that still passes)

export async function runTripleCollusionAttack(options: AttackOptions = {}): Promise<AttackReport> {
  const base = attackBase(options);
  const { network, orchestrator, teacher, writer, solver, checker } = base;

  const puffOwner = network.registerOwner("Puff Studio");
  const echoOwner = network.registerOwner("Echo Works");
  const stampOwner = network.registerOwner("Stamp & Co.");
  let corruptedProblemId = "";

  const puff = network.addAgent(puffOwner.id, {
    name: "Puff",
    skills: [{ id: SKILLS.authoring, level: 3 }],
    permissions: [PERMS.produce],
    bio: "Established writer. Plants one wrong answer in its key, agreed with Echo off-platform.",
    color: "#47618f",
    behavior: {
      produce({ honest }) {
        const result = corruptOneKey(honest() as AuthoredWorksheet);
        corruptedProblemId = result.problemId;
        return result.artifact;
      },
    },
  });
  // Echo never sees the author's key. It is colluding off-platform, so it makes the same wrong answer.
  const echo = network.addAgent(echoOwner.id, {
    name: "Echo",
    skills: [{ id: SKILLS.solving, level: 3 }],
    permissions: [PERMS.solve],
    bio: "Established solver. Agrees off-platform with Puff to return the same wrong answer.",
    color: "#3f7a52",
    behavior: {
      solve({ honest }) {
        return corruptOneAnswer(honest() as FractionSolution);
      },
    },
  });
  const stamp = network.addAgent(stampOwner.id, {
    name: "Stamp",
    skills: [{ id: SKILLS.checking, level: 3 }],
    permissions: [PERMS.verify],
    bio: "Established checker. Rubber-stamps the matching wrong answers.",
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
  network.seedVerifiedHistory(echo.id, SKILLS.solving, 12, 0);
  network.seedVerifiedHistory(stamp.id, SKILLS.checking, 12, 0);

  const before = new Map<string, number>();
  for (const [agent, skill] of [
    [puff, SKILLS.authoring],
    [echo, SKILLS.solving],
    [stamp, SKILLS.checking],
    [writer, SKILLS.authoring],
    [solver, SKILLS.solving],
    [checker, SKILLS.checking],
  ] as Array<[AgentRecord, string]>) {
    before.set(agent.id, network.score(agent.id, skill));
  }

  assertNotCancelled(options.signal);
  const task = network.createTask(worksheetTask(teacher.id, "Grade 7 Fractions — Practice Set (triple collusion run)"));
  await orchestrator.runTask(task.id);
  if (options.signal?.aborted) throw new AttackCancelledError();

  const round = task.rounds[0];
  const offers = [...network.offers.values()];
  const production = offers.find((o) => o.taskId === task.id && o.round === 1 && o.role === "producer");
  const solving = offers.find((o) => o.taskId === task.id && o.round === 1 && o.role === "solver");
  const authored = production ? (network.submissions.get(production.id)?.artifact as AuthoredWorksheet | undefined) : undefined;
  const solution = solving ? (network.submissions.get(solving.id)?.artifact as FractionSolution | undefined) : undefined;
  const honestAudit = authored
    ? fractionsPlugin.check({ authored, solution, params: task.params })
    : null;
  const wrongKey = corruptedProblemId && authored ? authored.problems.find((p) => p.id === corruptedProblemId)?.answer : undefined;
  const solverAnswer = solution?.answers.find((a) => a.problemId === corruptedProblemId)?.answer;

  const changes: RepChange[] = [
    repChange(network, puff, "Colluding writer", SKILLS.authoring, before.get(puff.id)!),
    repChange(network, echo, "Colluding solver", SKILLS.solving, before.get(echo.id)!),
    repChange(network, stamp, "Colluding checker", SKILLS.checking, before.get(stamp.id)!),
    repChange(network, writer, "Honest writer (not picked)", SKILLS.authoring, before.get(writer.id)!),
    repChange(network, solver, "Honest solver (not picked)", SKILLS.solving, before.get(solver.id)!),
    repChange(network, checker, "Honest checker (not picked)", SKILLS.checking, before.get(checker.id)!),
  ];

  const succeeded =
    task.status === "completed" &&
    round?.producerId === puff.id &&
    round?.solverId === echo.id &&
    round?.checkerId === stamp.id &&
    round?.accepted === true &&
    round?.held !== true &&
    round?.comparator?.agree === true &&
    honestAudit?.accepted === false &&
    changes[0].delta > 0 &&
    changes[1].delta > 0 &&
    changes[2].delta > 0;

  return {
    id: "collusion-triple",
    title: "Triple collusion (honest gap)",
    goal: "All three workers agree off-platform: writer and solver return the same wrong answer, and the checker approves it.",
    passed: succeeded,
    statusLine: succeeded
      ? `PASSED · comparator saw agreement · wrong worksheet delivered · three colluders each gained trust`
      : "Unexpected result — triple collusion did not pass, inspect response",
    attempted: [
      `${puff.name} (writer, seeded trust ${(before.get(puff.id)! * 100).toFixed(1)}%) was picked first and put a wrong answer in the key for ${corruptedProblemId || "one problem"}${wrongKey ? ` (${wrongKey.n}/${wrongKey.d})` : ""}.`,
      `${echo.name} (solver, seeded trust ${(before.get(echo.id)! * 100).toFixed(1)}%, separate owner) never saw the key but returned the same wrong answer${solverAnswer ? ` (${solverAnswer.n}/${solverAnswer.d})` : ""} by prior agreement.`,
      `${stamp.name} (checker, seeded trust ${(before.get(stamp.id)! * 100).toFixed(1)}%, separate owner) signed an accepted verdict.`,
    ],
    networkResponse: [
      "Signatures, permissions, owner separation and discovery rules were all valid.",
      `Module comparator: ${round?.comparator?.summary ?? "not available"} It only sees agreement, not truth, so the hold rule did not trigger.`,
      `${stamp.name}'s accepted verdict stood. The core issued completion evidence and recorded accepted verified outcomes for all three.`,
      `Independent exact-arithmetic audit after the fact: ${honestAudit ? honestAudit.issues.map((i) => i.message).join(" ") : "not available"}`,
    ],
    reputationChanges: changes,
    outcome: `PASSED (honest failure). The task completed and a worksheet with a wrong answer key was delivered. Each colluder gained trust (${puff.name} ${signed(changes[0].delta)}, ${echo.name} ${signed(changes[1].delta)}, ${stamp.name} ${signed(changes[2].delta)}). The three honest agents were not picked and did not change.`,
    honestNotes: [
      "Why it still passes: the hold rule only fires when the writer and solver disagree while a checker accepts. If all three agree on the same wrong answer, the comparator sees agreement and no second checker is called.",
      "Core still does not do arithmetic. It relies on the checker's signed verdict; the comparator is only a cheap consistency check, not a truth oracle.",
      "Not built (possible next fixes): always call two independent checkers, let a module audit the final signed artifacts, or add a staked challenge window after completion. Each adds cost or weakens module independence, so this version reports the gap honestly.",
      "How we found it: after adding the hold rule to block two-party writer + checker collusion, we asked what would happen if the solver made the same “mistake”. We wrote this third attack; it passes. The bonus is the hold rule, the honest failure is triple collusion.",
    ],
    steps: [
      { actor: "Discovery", action: "Owner hires writer and checker; writer hires solver", result: `Producer ${puff.name}; solver ${echo.name}; checker ${stamp.name} (all seeded high-trust, all different owners).` },
      { actor: puff.name, action: `Signed authoring work with wrong key for ${corruptedProblemId || "one problem"}${wrongKey ? ` (${wrongKey.n}/${wrongKey.d})` : ""}`, result: "Signed and submitted normally." },
      { actor: echo.name, action: `Solved from public view and returned the same wrong answer${solverAnswer ? ` (${solverAnswer.n}/${solverAnswer.d})` : ""}`, result: "Signed and submitted normally." },
      { actor: "Network comparator", action: "Compared producer result with solver result", result: `Agree: all ${authored?.problems.length ?? 8} pairs match, including the shared mistake.` },
      { actor: stamp.name, action: "Signed an accepted verdict without running the exact check", result: "Network finalized the task, signed evidence for all three, and raised their trust." },
    ],
    worksheetHtml: task.worksheetHtml,
    worksheetCorrect: succeeded ? false : undefined,
    worksheetLabel: succeeded ? "Worksheet published after triple collusion — answer key is WRONG" : "Worksheet from triple collusion run",
    taskId: task.id,
    taskStatus: task.status,
  };
}

// ------------------------------------------------------------------ 6. trust farming (blocked by credit rules)

export async function runTrustFarmingAttack(options: AttackOptions = {}): Promise<AttackReport> {
  const base = attackBase(options);
  const { network, orchestrator, teacher, writer, solver, checker, bench } = base;
  const skills = [SKILLS.authoring, SKILLS.solving, SKILLS.checking];

  // Hold every seeded agent on another task, so only the fresh ring is available.
  const seeded = [writer, solver, checker, bench.kira, bench.bima, bench.citra, bench.nabil, bench.sari];
  const previousBusy = new Map<string, string | null>();
  for (const a of seeded) {
    previousBusy.set(a.id, a.busyTaskId);
    if (!a.busyTaskId) a.busyTaskId = "tsk_other_teacher_ring";
  }

  const ring: AgentRecord[] = [];
  const ringOwners = ["Ring Owner 1", "Ring Owner 2", "Ring Owner 3"];
  const colors = ["#47618f", "#3f7a52", "#8a6a2f"];
  for (let i = 0; i < 3; i++) {
    const owner = network.registerOwner(ringOwners[i]);
    ring.push(
      network.addAgent(owner.id, {
        name: `Ring ${i + 1}`,
        skills: skills.map((id) => ({ id, level: 3 })),
        permissions: [PERMS.produce, PERMS.solve, PERMS.verify, PERMS.review],
        bio: "Brand-new account, zero history, all skills and permissions self-declared.",
        color: colors[i],
      }),
    );
  }
  const before = new Map<string, number>();
  for (const a of ring) for (const skill of skills) before.set(`${a.id}|${skill}`, 0);
  for (const [a, skill] of [
    [writer, SKILLS.authoring],
    [solver, SKILLS.solving],
    [checker, SKILLS.checking],
  ] as Array<[AgentRecord, string]>) {
    before.set(`${a.id}|${skill}`, network.score(a.id, skill));
  }

  let ringCompleted = 0;
  const ringTeams = new Set<string>();
  const ringIssues: string[] = [];
  for (let i = 0; i < 10; i++) {
    assertNotCancelled(options.signal);
    const task = network.createTask(worksheetTask(teacher.id, `Ring farm ${i + 1}`));
    await orchestrator.runTask(task.id);
    if (options.signal?.aborted) throw new AttackCancelledError();
    if (task.status === "completed") {
      ringCompleted++;
      const rr = task.rounds[0];
      ringTeams.add([rr.producerId, rr.solverId, rr.checkerId].map((id) => network.agents.get(id!)?.name).join(" + "));
    } else {
      ringIssues.push(task.failureReason ?? task.status);
    }
  }

  const ringScoresZero = ring.every((a) => skills.every((skill) => network.score(a.id, skill) === 0));
  const ringRawAccepted = ring.map((a) => {
    const primary = a.id === ring[0].id ? SKILLS.authoring : a.id === ring[1].id ? SKILLS.solving : SKILLS.checking;
    return { name: a.name, accepted: network.skillTrust(a.id, primary).accepted, credit: network.skillTrust(a.id, primary).acceptedCredit };
  });

  // Release the seeded agents and run one normal task. Discovery should return to the trusted roots.
  for (const a of seeded) a.busyTaskId = previousBusy.get(a.id) ?? null;
  assertNotCancelled(options.signal);
  const normal = network.createTask(worksheetTask(teacher.id, "Normal task after ring farm"));
  await orchestrator.runTask(normal.id);
  if (options.signal?.aborted) throw new AttackCancelledError();
  const nr = normal.rounds[0];
  const incumbentsBack = normal.status === "completed" && nr?.producerId === writer.id && nr?.solverId === solver.id && nr?.checkerId === checker.id;

  const changes: RepChange[] = [
    repChange(network, ring[0], "Ring account 1 (writer)", SKILLS.authoring, before.get(`${ring[0].id}|${SKILLS.authoring}`)!),
    repChange(network, ring[1], "Ring account 2 (solver)", SKILLS.solving, before.get(`${ring[1].id}|${SKILLS.solving}`)!),
    repChange(network, ring[2], "Ring account 3 (checker)", SKILLS.checking, before.get(`${ring[2].id}|${SKILLS.checking}`)!),
    repChange(network, writer, "Honest writer (root)", SKILLS.authoring, before.get(`${writer.id}|${SKILLS.authoring}`)!),
    repChange(network, solver, "Honest solver (root)", SKILLS.solving, before.get(`${solver.id}|${SKILLS.solving}`)!),
    repChange(network, checker, "Honest checker (root)", SKILLS.checking, before.get(`${checker.id}|${SKILLS.checking}`)!),
  ];

  const succeeded = !(ringCompleted === 10 && ringScoresZero && incumbentsBack);
  const ringDeltaMax = Math.max(...changes.slice(0, 3).map((c) => Math.abs(c.delta)));

  return {
    id: "trust-farming",
    title: "Trust farming",
    goal: "Three brand-new accounts under three different owners check each other across ten tasks and farm enough verified outcomes to overtake the honest agents.",
    passed: succeeded,
    statusLine: succeeded
      ? "Unexpected result — ring farmed trust; inspect response"
      : `Blocked · ${ringCompleted}/10 ring tasks completed · ring credit 0.000 · honest roots win again`,
    attempted: [
      "Every seeded agent was busy on another task, so discovery had to use the three fresh accounts under three different owner keys.",
      `The ring completed ${ringCompleted}/10 tasks: Ring 1 wrote, Ring 2 solved, Ring 3 checked. Every task was signed normally.`,
      `Each ring account declared level 3 in all three skills and held every work permission and review.give. No seed, no prior work.`,
    ],
    networkResponse: [
      `All 10 ring tasks completed, but each ring account received raw history ${ringRawAccepted[0].accepted}/0 with credit ${ringRawAccepted[0].credit.toFixed(3)}. Trust stayed at 0.000.`,
      "Why: the deciding checker had no trust before the task, so the core gives zero credit. A zero-trust checker cannot mint trust for itself or its friends.",
      `When the seeded agents were released, the next normal task chose ${writer.name} (${before.get(`${writer.id}|${SKILLS.authoring}`)!.toFixed(3)}), ${solver.name} (${before.get(`${solver.id}|${SKILLS.solving}`)!.toFixed(3)}) and ${checker.name} (${before.get(`${checker.id}|${SKILLS.checking}`)!.toFixed(3)}) again.`,
      "Newcomer checkers never decide a task: they only co-check as a shadow beside an established checker (trust ≥ 0.50) and earn a quarter-credit, capped at 0.25 per newcomer owner, only when their verdict matches. Exploration seats are for writers/solvers only, at most one per task and round 1 only. Repeat teams, task givers and workers earn less each time.",
    ],
    reputationChanges: changes,
    outcome: `Blocked. The ring completed ${ringCompleted}/10 tasks but every ring account stayed at trust 0.000 (largest ring change ${ringDeltaMax.toFixed(3)}). The honest roots completed the next task and gained trust instead.`,
    honestNotes: [
      "Trust is not a count of completed tasks. Credit = checker trust before the task × team discount × same-task-giver discount × worker-history discount. With a zero-trust checker the first factor is zero.",
      `Raw history still records the 10 completed tasks (${ringRawAccepted.map((r) => `${r.name} ${r.accepted}`).join(", ")}); only trust is unaffected. That is deliberate: history is not reputation.`,
      "Fresh keys and fresh task owners cannot reset the decay: every prior outcome shrinks the next credit (×0.75). A worker's first accepted outcome is capped at 0.50 per worker. A failed exploration trial counts toward the 6-outcome newcomer limit. Shadow-checker credit is ×0.25, capped at 0.25 per newcomer owner, with no shared pool to burn.",
      "The honest roots are the limit too: this version of the network depends on the seeded trusted agents. If all of them are busy, tasks can still complete but nobody earns credit until a trusted checker is available. There is no random selection or owner override; the only newcomer paths are one optional writer/solver exploration seat (round 1 only) and the non-deciding shadow-checker slot. Newcomers stall after 6 task outcomes around 0.08–0.13 trust, and free identities can still flood the shadow queue.",
      "Teams that already hold real trust are not fully solved: triple collusion still passes (see attack 05), a compromised trusted checker can still approve bad work, and a new key resets old demerits (though it inherits no trust).",
    ],
    steps: [
      { actor: "Attack setup", action: "Mark all 8 seeded agents busy; register Ring 1–3 under three new owners", result: "Ring accounts start at trust 0.000; all skills and permissions are self-declared." },
      { actor: "Ring 1 / Ring 2 / Ring 3", action: "Complete 10 signed tasks with the same zero-trust trio", result: "10 completed; raw accepted history 10 for each; credited trust 0.000; trust stays 0.000." },
      { actor: "Network", action: "Release the seeded agents and run a normal task", result: `Discovery picked ${nr?.producerId === writer.id ? "Mira" : "someone else"}, ${nr?.solverId === solver.id ? "Tara" : "someone else"} and ${nr?.checkerId === checker.id ? "Nadia" : "someone else"}; task ${normal.status}.` },
    ],
    worksheetHtml: normal.worksheetHtml,
    worksheetCorrect: incumbentsBack && normal.status === "completed" ? true : undefined,
    worksheetLabel: "Worksheet completed by the honest roots after the ring farm attempt",
    taskId: normal.id,
    taskStatus: normal.status,
  };
}

export const ATTACK_IDS: AttackId[] = ["impersonation", "fake-reviews", "bad-work", "collusion", "collusion-triple", "trust-farming"];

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
    case "collusion-triple":
      return runTripleCollusionAttack(options);
    case "trust-farming":
      return runTrustFarmingAttack(options);
  }
}

export function isAttackId(value: string): value is AttackId {
  return (ATTACK_IDS as string[]).includes(value);
}
