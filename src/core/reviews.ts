// Reputation, evidence certificates and reviews.
// Trust comes from credited, independently verified outcomes. Stars never move the score.
import { canonicalHash, signObject, verifyObject, type SignedEnvelope } from "./crypto.ts";
import { PolicyError } from "./errors.ts";
import { DEMERIT_POINTS, MAX_PENALTY, penaltyFromDemerits, trustScore, wilsonLowerBound } from "./reputation.ts";
import { deepFreeze, toPlain } from "./plain.ts";
import type { Network } from "./network.ts";
import type {
  AgentRecord,
  DeliveryResult,
  Demerit,
  EvidenceCertificate,
  EvidenceRecord,
  EvidenceVerification,
  OutcomeCount,
  ReputationSummary,
  ReviewRecord,
  RoundRecord,
  SeededRecord,
  SkillTrust,
  TaskRecord,
} from "./types.ts";
import { PERMS } from "./types.ts";

function counts(net: Network, agentId: string, skillId: string): OutcomeCount {
  return net.outcomes.get(agentId)?.get(skillId) ?? { accepted: 0, rejected: 0, acceptedCredit: 0, rejectedCredit: 0 };
}

function demeritList(net: Network, agentId: string): Demerit[] {
  return net.demerits.get(agentId) ?? [];
}

export function skillTrust(net: Network, agentId: string, skillId: string): SkillTrust {
  const agent = net.agents.get(agentId);
  const level = agent?.skills.find((s) => s.id === skillId)?.level ?? 0;
  const c = counts(net, agentId, skillId);
  const demeritPoints = demeritList(net, agentId).reduce((sum, d) => sum + d.points, 0);
  const base = wilsonLowerBound(c.acceptedCredit, c.rejectedCredit);
  return {
    skillId,
    level,
    accepted: c.accepted,
    rejected: c.rejected,
    acceptedCredit: c.acceptedCredit,
    rejectedCredit: c.rejectedCredit,
    base,
    demeritPoints,
    penalty: penaltyFromDemerits(demeritPoints),
    score: trustScore(c.acceptedCredit, c.rejectedCredit, demeritPoints),
  };
}

export function score(net: Network, agentId: string, skillId: string): number {
  return skillTrust(net, agentId, skillId).score;
}

export function reputation(net: Network, agentId: string): ReputationSummary {
  const agent = net.agents.get(agentId);
  if (!agent) throw new PolicyError(`Unknown agent ${agentId}`);
  return {
    agentId,
    skills: agent.skills.map((s) => skillTrust(net, agentId, s.id)),
    demerits: [...demeritList(net, agentId)],
  };
}

export const WORKER_HISTORY_DECAY = 0.75;
export const TRAINEE_CREDIT_FACTOR = 0.25;
export const TRAINEE_OWNER_CREDIT_CAP = 0.25;
/** Cap on the first accepted outcome of any worker with no prior accepted work. */
export const NEWCOMER_WORKER_CREDIT_CAP = 0.5;

export interface CreditDecision {
  /** Raw credit before newcomer/trainee caps: checker trust × team × task-giver × worker-history discounts. */
  credit: number;
  checkerFactor: number;
  teamFactor: number;
  ownerFactor: number;
  historyFactor: number;
  /** Prior task outcomes for this worker (seeded fixtures are not counted). */
  priorOutcomes: number;
  teamKey: string;
  ownerKey: string;
}

function teamSignature(team: string[]): string {
  return [...new Set(team)].sort().join("+");
}

/**
 * How much raw credit would this outcome earn?
 *   - A checker with no prior trust gives 0 credit ("no trust, no credit").
 *   - Credit is bounded by the checker's trust BEFORE the task.
 *   - Repeating the same participant group, the same task giver, or simply
 *     doing more work all discount it. The worker-history factor means new
 *     team keys or new task-owner keys cannot reset the decay.
 *   - Newcomer/trainee vouch caps are applied by the orchestrator on top.
 */
export function previewCredit(net: Network, input: { workerId: string; checkerTrustBefore: number; team: string[]; taskOwnerId: string }): CreditDecision {
  const teamKey = `${input.workerId}|team:${teamSignature([...input.team, input.workerId])}`;
  const ownerKey = `${input.workerId}|owner:${input.taskOwnerId}`;
  const teamRepeat = net.teamCounts.get(teamKey) ?? 0;
  const ownerRepeat = net.ownerCounts.get(ownerKey) ?? 0;
  const priorOutcomes = net.workerOutcomeCounts.get(input.workerId) ?? 0;
  const checkerFactor = Math.max(0, Math.min(1, input.checkerTrustBefore));
  const teamFactor = 1 / (1 + teamRepeat);
  const ownerFactor = 1 / (1 + ownerRepeat);
  const historyFactor = WORKER_HISTORY_DECAY ** priorOutcomes;
  return {
    credit: checkerFactor * teamFactor * ownerFactor * historyFactor,
    checkerFactor,
    teamFactor,
    ownerFactor,
    historyFactor,
    priorOutcomes,
    teamKey,
    ownerKey,
  };
}

/** Remember that this worker was credited (or judged) with this team / task giver. Call once per outcome. */
export function commitCreditUse(net: Network, decision: CreditDecision): void {
  net.teamCounts.set(decision.teamKey, (net.teamCounts.get(decision.teamKey) ?? 0) + 1);
  net.ownerCounts.set(decision.ownerKey, (net.ownerCounts.get(decision.ownerKey) ?? 0) + 1);
}

export function creditFactor(decision: CreditDecision): number {
  return Math.round(decision.credit * 10000) / 10000;
}

export function recordOutcome(
  net: Network,
  agentId: string,
  skillId: string,
  accepted: boolean,
  meta: { taskId: string; reason: string; silent?: boolean; credit?: number; creditNote?: string; eventSummary?: string; countsForRepeat?: boolean },
): SkillTrust {
  const agent = net.agents.get(agentId);
  if (!agent) throw new PolicyError(`Unknown agent ${agentId}`);
  if (!net.outcomes.has(agentId)) net.outcomes.set(agentId, new Map());
  const map = net.outcomes.get(agentId)!;
  const c = map.get(skillId) ?? { accepted: 0, rejected: 0, acceptedCredit: 0, rejectedCredit: 0 };
  const credit = Math.max(0, Math.min(1, meta.credit ?? 1));
  if (accepted) {
    c.accepted += 1;
    c.acceptedCredit += credit;
  } else {
    c.rejected += 1;
    c.rejectedCredit += credit;
  }
  map.set(skillId, c);
  if (meta.countsForRepeat !== false) {
    net.workerOutcomeCounts.set(agentId, (net.workerOutcomeCounts.get(agentId) ?? 0) + 1);
  }
  const trust = skillTrust(net, agentId, skillId);
  if (!meta.silent) {
    net.log(
      "reputation.outcome",
      { id: agentId, name: agent.name },
      meta.eventSummary ??
        `Verified ${meta.reason}: ${accepted ? "accepted" : "rejected"} · ${skillId} trust ${(trust.score * 100).toFixed(1)}% · credit ${credit.toFixed(3)}`,
      meta.creditNote ??
        `An independent check marked this work ${accepted ? "correct" : "wrong"}. Trust uses the Wilson lower bound of credited outcomes; no stars are involved. Credit is bounded by the checker's prior trust and shrinks when the same team, task giver, or worker repeats.`,
      meta.taskId,
      { agentId, skillId, accepted, credit, acceptedCount: c.accepted, rejectedCount: c.rejected, acceptedCredit: c.acceptedCredit, rejectedCredit: c.rejectedCredit, score: trust.score },
    );
  }
  return trust;
}

export function addDemerit(net: Network, agentId: string, points: number, reason: string, taskId?: string, silent = false): void {
  const agent = net.agents.get(agentId);
  if (!agent) return;
  const list = net.demerits.get(agentId) ?? [];
  list.push({ at: net.now(), points, reason, taskId });
  net.demerits.set(agentId, list);
  net.security.push({ at: net.now(), kind: "demerit", actorId: agentId, detail: reason });
  if (!silent) {
    const total = list.reduce((a, d) => a + d.points, 0);
    net.log(
      "reputation.penalty",
      { id: agentId, name: agent.name },
      `Penalty −${(points * DEMERIT_POINTS).toFixed(1)} trust for ${agent.name}: ${reason}`,
      `Policy violation. Every −${DEMERIT_POINTS.toFixed(1)} of demerit points subtracts ${DEMERIT_POINTS.toFixed(1)} from each skill score (capped at ${MAX_PENALTY.toFixed(1)}). Total demerits: ${total}.`,
      taskId,
      { agentId, points, reason, totalDemeritPoints: total },
    );
  }
}

// ------------------------------------------------------------------ evidence

function evidenceBase(c: Omit<EvidenceCertificate, "signatures"> | EvidenceCertificate): Omit<EvidenceCertificate, "signatures"> {
  return {
    kind: "task.completed",
    taskId: c.taskId,
    moduleId: c.moduleId,
    title: c.title,
    completedAt: c.completedAt,
    ownerId: c.ownerId,
    participants: c.participants.map((p) => ({ agentId: p.agentId, role: p.role, artifactHash: p.artifactHash })),
    verdictHash: c.verdictHash,
    worksheetHash: c.worksheetHash,
  };
}

function checkSignatures(net: Network, cert: EvidenceCertificate): { reasons: string[]; parties: string[]; hash: string } {
  const reasons: string[] = [];
  const base = evidenceBase(cert);
  const hash = canonicalHash(base);
  if (cert.kind !== "task.completed") reasons.push("not a completion certificate");
  if (!Array.isArray(cert.participants) || cert.participants.length === 0) reasons.push("no participants");
  const owner = net.owners.get(cert.ownerId);
  if (!owner) reasons.push("unknown owner");
  const parties = [cert.ownerId, ...(cert.participants ?? []).map((p) => p.agentId)];
  const sigKeys = Object.keys(cert.signatures ?? {});
  for (const key of sigKeys) {
    if (!parties.includes(key)) reasons.push(`unexpected signature from ${key}`);
  }
  if (owner) {
    const sig = cert.signatures?.[owner.id];
    if (!sig || !verifyObject(owner.publicKey, base, sig)) reasons.push("owner signature missing or invalid");
  }
  for (const p of cert.participants ?? []) {
    const agent = net.agents.get(p.agentId);
    if (!agent) {
      reasons.push(`unknown participant ${p.agentId}`);
      continue;
    }
    const sig = cert.signatures?.[agent.id];
    if (!sig || !verifyObject(agent.publicKey, base, sig)) reasons.push(`participant ${agent.name} signature missing or invalid`);
  }
  return { reasons, parties, hash };
}

function acceptedRound(task: TaskRecord): RoundRecord | undefined {
  return [...task.rounds].reverse().find((r) => r.accepted === true && !!r.verdict);
}

/**
 * Check the certificate against the network's own ledger: the task must be
 * completed, and every field (owner, module, title, time, participants, roles,
 * artifact hashes, verdict hash, worksheet hash) must match the recorded round.
 * This stops anyone from minting evidence for a task they never did.
 */
function ledgerReasons(net: Network, cert: EvidenceCertificate): string[] {
  const reasons: string[] = [];
  if (cert.moduleId === "seed.history") {
    reasons.push("seed.history certificates are demo fixtures and cannot be registered through the ledger");
    return reasons;
  }
  const task = net.tasks.get(cert.taskId);
  if (!task) {
    reasons.push("task does not exist in the ledger");
    return reasons;
  }
  if (task.status !== "completed") reasons.push("task is not completed");
  if (cert.moduleId !== task.moduleId) reasons.push("module does not match the task");
  if (cert.title !== task.title) reasons.push("title does not match the task");
  if (cert.ownerId !== task.ownerId) reasons.push("owner does not match the task owner");
  if (task.finishedAt === undefined || cert.completedAt !== task.finishedAt) reasons.push("completion time does not match the finished task");
  if (!task.worksheetHash || cert.worksheetHash !== task.worksheetHash) reasons.push("worksheet hash does not match the finished task");

  const round = acceptedRound(task);
  if (!round) {
    reasons.push("task has no accepted round");
    return reasons;
  }
  const checkers: Array<{ agentId: string; verdict: NonNullable<RoundRecord["verdict"]> }> = [];
  if (round.checkerId && round.verdict) checkers.push({ agentId: round.checkerId, verdict: round.verdict });
  if (round.secondCheckerId && round.secondVerdict) checkers.push({ agentId: round.secondCheckerId, verdict: round.secondVerdict });
  const verdicts = checkers.map((c) => c.verdict);
  const expectedVerdictHash = canonicalHash(verdicts.length === 1 ? verdicts[0] : verdicts);
  if (cert.verdictHash !== expectedVerdictHash) reasons.push("verdict hash does not match the accepted round");

  const expected: Array<{ agentId: string; role: string; artifactHash: string }> = [];
  const offerFor = (role: "producer" | "solver" | "checker", agentId: string) =>
    [...net.offers.values()].find((o) => o.taskId === task.id && o.round === round.round && o.role === role && o.agentId === agentId);
  const addExpected = (role: "producer" | "solver" | "checker", agentId: string | undefined, label: string) => {
    if (!agentId) {
      reasons.push(`missing ${label} on the accepted round`);
      return;
    }
    const offer = offerFor(role, agentId);
    const sub = offer ? net.submissions.get(offer.id) : undefined;
    if (!offer || !sub) {
      reasons.push(`no signed ${label} submission for ${agentId} on the accepted round`);
      return;
    }
    expected.push({ agentId, role, artifactHash: sub.hash });
  };
  addExpected("producer", round.producerId, "producer");
  addExpected("solver", round.solverId, "solver");
  addExpected("checker", checkers[0]?.agentId, "checker");
  if (checkers[1]) addExpected("checker", checkers[1].agentId, "second checker");

  const actual = cert.participants.map((p) => ({ agentId: p.agentId, role: p.role as string, artifactHash: p.artifactHash }));
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    reasons.push("participants, roles or artifact hashes do not match the accepted round");
  }
  return reasons;
}

function verifyEvidencePlain(net: Network, plainCert: EvidenceCertificate): EvidenceVerification {
  const sig = checkSignatures(net, plainCert);
  const reasons = [...sig.reasons, ...ledgerReasons(net, plainCert)];
  return { ok: reasons.length === 0, reasons, hash: sig.hash, parties: sig.parties };
}

/** Public check: snapshot the certificate once (getters run at most once), then verify the plain copy. */
export function verifyEvidence(net: Network, cert: EvidenceCertificate): EvidenceVerification {
  let plain: EvidenceCertificate;
  try {
    plain = toPlain(cert) as EvidenceCertificate;
  } catch (error) {
    return { ok: false, reasons: [`certificate is not plain data: ${error instanceof Error ? error.message : "invalid value"}`], hash: "", parties: [] };
  }
  return verifyEvidencePlain(net, plain);
}

function storeEvidence(net: Network, sealed: EvidenceCertificate, silent: boolean): EvidenceRecord {
  const { reasons, parties, hash } = checkSignatures(net, sealed);
  if (reasons.length) throw new PolicyError(`Invalid evidence signatures: ${reasons.join("; ")}`);
  const existing = net.evidence.get(hash);
  if (existing) return existing;
  const frozenParties = Object.freeze([...parties]) as unknown as string[];
  const record: EvidenceRecord = Object.freeze({ hash, certificate: sealed, parties: frozenParties });
  net.evidence.set(hash, record);
  const cert = sealed;
  if (!silent) {
    const checkerCount = cert.participants.filter((p) => p.role === "checker").length;
    net.log(
      "evidence.signed",
      { name: "Network" },
      `Completion evidence signed by owner and ${cert.participants.length} agents (${checkerCount} checker${checkerCount === 1 ? "" : "s"}) · ${hash.slice(0, 12)}`,
      "All parties signed the same completion certificate, and every field matches the completed task in the ledger. The stored certificate is frozen.",
      cert.taskId,
      { evidenceHash: hash, taskId: cert.taskId, signers: parties },
    );
  }
  return record;
}

/** Public registration: snapshot once, verify the plain frozen copy, then store that same copy. */
export function registerEvidence(net: Network, cert: EvidenceCertificate, silent = false): EvidenceRecord {
  let sealed: EvidenceCertificate;
  try {
    sealed = deepFreeze(toPlain(cert)) as EvidenceCertificate;
  } catch (error) {
    throw new PolicyError(`Invalid evidence certificate: not plain data (${error instanceof Error ? error.message : "invalid value"})`);
  }
  const check = verifyEvidencePlain(net, sealed);
  if (!check.ok) throw new PolicyError(`Invalid evidence certificate: ${check.reasons.join("; ")}`);
  return storeEvidence(net, sealed, silent);
}

/** Demo-fixture only: seed certificates are signed by the history owner and the agent. */
function registerSeedEvidence(net: Network, cert: EvidenceCertificate): EvidenceRecord {
  return storeEvidence(net, deepFreeze(toPlain(cert)) as EvidenceCertificate, true);
}

/** Demo fixture: past verified outcomes with real signed historical certificates. New agents start at 0. */
export function seedVerifiedHistory(net: Network, agentId: string, skillId: string, accepted: number, rejected = 0): SkillTrust {
  const agent = net.agents.get(agentId);
  if (!agent) throw new PolicyError(`Unknown agent ${agentId}`);
  if (!agent.skills.some((s) => s.id === skillId)) throw new PolicyError(`${agent.name} has no skill ${skillId}`);
  const histOwner = net.owners.get(net.historyOwnerId)!;
  for (let i = 0; i < accepted; i++) {
    const base: Omit<EvidenceCertificate, "signatures"> = {
      kind: "task.completed",
      taskId: `seed:${agentId}:${skillId}:${i + 1}`,
      moduleId: "seed.history",
      title: "Seeded verified history (demo fixture)",
      completedAt: net.now() - (accepted - i) * 60_000,
      ownerId: histOwner.id,
      participants: [{ agentId, role: "producer", artifactHash: canonicalHash({ seed: true, agentId, skillId, i }) }],
      verdictHash: canonicalHash({ seed: true, accepted: true, i }),
      worksheetHash: canonicalHash({ seed: true, worksheet: true, i }),
    };
    const cert: EvidenceCertificate = {
      ...base,
      signatures: {
        [histOwner.id]: signObject(histOwner.privateKey, evidenceBase(base)),
        [agentId]: signObject(agent.privateKey, evidenceBase(base)),
      },
    };
    registerSeedEvidence(net, cert);
    recordOutcome(net, agentId, skillId, true, { taskId: base.taskId, reason: "past work (seeded history)", silent: true, credit: 1, countsForRepeat: false });
  }
  for (let i = 0; i < rejected; i++) {
    recordOutcome(net, agentId, skillId, false, { taskId: `seed-reject:${agentId}:${i + 1}`, reason: "past work (seeded history)", silent: true, credit: 1, countsForRepeat: false });
  }
  agent.seededOutcomes = (agent.seededOutcomes ?? 0) + accepted + rejected;
  const trust = skillTrust(net, agentId, skillId);
  net.log(
    "history.seeded",
    { name: "Demo setup" },
    `Seeded history (demo fixture) for ${agent.name}: ${accepted} accepted, ${rejected} rejected in ${skillId} → trust ${(trust.score * 100).toFixed(1)}%`,
    "Demo fixture: established agents are the roots of trust and need a starting record so discovery has something to compare. Seeded outcomes have signed historical certificates. New agents start at 0.",
    undefined,
    { agentId, skillId, accepted, rejected, score: trust.score },
  );
  const record: SeededRecord = { agentId, agentName: agent.name, skillId, accepted, rejected, score: trust.score, at: net.now() };
  net.seeds.push(record);
  return trust;
}

// ------------------------------------------------------------------ reviews

export function reviewList(net: Network): ReviewRecord[] {
  return net.reviews.map((r) => ({ ...r, envelope: { ...r.envelope, sig: r.envelope.sig.slice(0, 12) + "…" } }));
}

function reviewRejected(
  net: Network,
  envelope: SignedEnvelope,
  reviewer: AgentRecord,
  subject: AgentRecord | null,
  body: Record<string, unknown>,
  reasons: string[],
): DeliveryResult {
  const rating = Number(body.rating ?? 0);
  const review: ReviewRecord = {
    id: `rev_${String(++net.reviewSeq).padStart(3, "0")}`,
    at: net.now(),
    reviewerId: reviewer.id,
    reviewerName: reviewer.name,
    reviewerOwner: reviewer.ownerId,
    subjectId: subject?.id ?? String(body.subjectId ?? "unknown"),
    subjectName: subject?.name ?? "Unknown agent",
    subjectOwner: subject?.ownerId ?? "unknown",
    taskId: String(body.taskId ?? ""),
    evidenceHash: String(body.evidenceHash ?? ""),
    rating: Number.isFinite(rating) ? rating : 0,
    comment: typeof body.comment === "string" ? body.comment.slice(0, 400) : "",
    status: "rejected",
    reasons,
    envelope,
  };
  net.reviews.push(review);
  net.log(
    "review.rejected",
    { id: reviewer.id, name: reviewer.name },
    `Review from ${reviewer.name} for ${review.subjectName} rejected: ${reasons.join(", ")}`,
    "A review only counts when its author signed it and it is bound to a completed task certificate signed by both parties, with different owners. Invalid reviews add no trust and cost ONLY the signer demerit points; nobody else's reputation is touched.",
    undefined,
    { reviewId: review.id, reviewerId: reviewer.id, subjectId: subject?.id, reasons },
  );
  net.security.push({ at: net.now(), kind: "invalid_review", actorId: reviewer.id, targetId: subject?.id, detail: `review rejected: ${reasons.join(", ")}` });
  addDemerit(net, reviewer.id, 1, `Invalid review attempt (${reasons.join(", ")})`);
  return { ok: false, code: "review_rejected", error: `Review rejected: ${reasons.join(", ")}`, review };
}

export function submitReviewMessage(net: Network, agent: AgentRecord, envelope: SignedEnvelope, hash: string): DeliveryResult {
  if (!agent.permissions.includes(PERMS.review)) {
    net.log(
      "permission.denied",
      { id: agent.id, name: agent.name },
      `Permission denied: ${agent.name} cannot give a review`,
      `Reviews are a separate permission (${PERMS.review}). The review is refused before it is evaluated.`,
      undefined,
      { agentId: agent.id, missing: PERMS.review },
    );
    return { ok: false, code: "permission_denied", error: `Missing permission ${PERMS.review}.` };
  }

  const raw = envelope.body;
  const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
  if (!body) return { ok: false, code: "malformed", error: "review.submit needs an object body." };
  const subject = typeof body.subjectId === "string" ? net.agents.get(body.subjectId) ?? null : null;
  const rating = body.rating;
  const evidenceHash = typeof body.evidenceHash === "string" ? body.evidenceHash : "";
  const taskId = typeof body.taskId === "string" ? body.taskId : "";
  const evidence = net.evidence.get(evidenceHash);
  const isSeedEvidence = evidence?.certificate.moduleId === "seed.history";

  const invalid: string[] = [];
  if (!subject) invalid.push("unknown_subject");
  if (!Number.isInteger(rating) || (rating as number) < 1 || (rating as number) > 5) invalid.push("invalid_rating");
  if (subject && subject.id === agent.id) invalid.push("self_review");
  if (!evidence) invalid.push("no_valid_evidence");
  if (evidence) {
    if (evidence.certificate.taskId !== taskId) invalid.push("evidence_task_mismatch");
    if (!evidence.parties.includes(agent.id)) invalid.push("reviewer_not_on_evidence");
    if (subject && !evidence.parties.includes(subject.id)) invalid.push("subject_not_on_evidence");
  }
  if (invalid.length) return reviewRejected(net, envelope, agent, subject, body, invalid);

  // Reviews between two agents of the SAME owner are ignored, whether the evidence is
  // a real task or a seeded fixture. No penalty spreads, no score changes.
  if (subject!.ownerId === agent.ownerId) {
    const review: ReviewRecord = {
      id: `rev_${String(++net.reviewSeq).padStart(3, "0")}`,
      at: net.now(),
      reviewerId: agent.id,
      reviewerName: agent.name,
      reviewerOwner: agent.ownerId,
      subjectId: subject!.id,
      subjectName: subject!.name,
      subjectOwner: subject!.ownerId,
      taskId,
      evidenceHash,
      rating: rating as number,
      comment: typeof body.comment === "string" ? body.comment.slice(0, 400) : "",
      status: "ignored",
      reasons: ["same_owner_review"],
      envelope,
    };
    net.reviews.push(review);
    net.log(
      "review.ignored",
      { id: agent.id, name: agent.name },
      `Review from ${agent.name} for ${subject!.name} ignored: same owner`,
      "Agents under the same owner cannot boost each other. The review is stored as ignored and changes no score.",
      isSeedEvidence ? undefined : taskId,
      { reviewId: review.id, reviewerId: agent.id, subjectId: subject!.id, reasons: review.reasons },
    );
    return { ok: true, envelope, hash, review };
  }

  if (net.reviews.some((r) => r.reviewerId === agent.id && r.evidenceHash === evidenceHash && r.status === "counted")) {
    return reviewRejected(net, envelope, agent, subject, body, ["duplicate_review"]);
  }

  const review: ReviewRecord = {
    id: `rev_${String(++net.reviewSeq).padStart(3, "0")}`,
    at: net.now(),
    reviewerId: agent.id,
    reviewerName: agent.name,
    reviewerOwner: agent.ownerId,
    subjectId: subject!.id,
    subjectName: subject!.name,
    subjectOwner: subject!.ownerId,
    taskId,
    evidenceHash,
    rating: rating as number,
    comment: typeof body.comment === "string" ? body.comment.slice(0, 400) : "",
    status: "counted",
    reasons: [],
    envelope,
  };
  net.reviews.push(review);
  net.log(
    "review.counted",
    { id: agent.id, name: agent.name },
    `Review counted: ${agent.name} rated ${subject!.name} ${rating}/5 for signed task evidence`,
    "Review is signed by its author, the author holds review.give, and the review is bound to a valid certificate signed by both parties; owners differ. Stars are feedback only and do not change the trust score.",
    isSeedEvidence ? undefined : taskId,
    { reviewId: review.id, reviewerId: agent.id, subjectId: subject!.id, evidenceHash, rating },
  );
  return { ok: true, envelope, hash, review };
}
