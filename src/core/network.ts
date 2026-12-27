// Lipat network core. It knows about identities, permissions, discovery,
// contracts, evidence, reviews, reputation, timelines and stop controls.
// It knows nothing about fractions: every task-specific step goes through a Plugin.
import {
  agentIdFromPublicKey,
  canonical,
  canonicalHash,
  generateKeyPair,
  ownerIdFromPublicKey,
  signEnvelope,
  signObject,
  verifyEnvelopeSignature,
  verifyObject,
  verifyText,
  type KeyPair,
  type SignedEnvelope,
} from "./crypto.ts";
import { getPlugin } from "../plugins/index.ts";
import type { Plugin } from "../plugins/types.ts";
import {
  DEMERIT_POINTS,
  MAX_PENALTY,
  penaltyFromDemerits,
  trustScore,
  wilsonLowerBound,
} from "./reputation.ts";
import type {
  AgentBehavior,
  AgentKind,
  AgentProfile,
  AgentRecord,
  AssignmentRecord,
  DeliveryResult,
  Demerit,
  DiscoveryCandidate,
  DiscoveryRecord,
  EvidenceCertificate,
  EvidenceRecord,
  OfferRecord,
  OutcomeCount,
  OwnerRecord,
  ReputationSummary,
  ReviewRecord,
  Role,
  RoundRecord,
  SecurityEvent,
  Skill,
  SkillTrust,
  SubmissionRecord,
  TaskRecord,
  TimelineEvent,
} from "./types.ts";

export class StopError extends Error {
  kind: "agent" | "all";
  constructor(message: string, kind: "agent" | "all") {
    super(message);
    this.name = "StopError";
    this.kind = kind;
  }
}

export class PolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PolicyError";
  }
}

export class TaskFailure extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskFailure";
  }
}

export interface NetworkOptions {
  now?: () => number;
  stepDelayMs?: number;
  checkpointHook?: (label: string, task: TaskRecord) => void | Promise<void>;
  env?: NodeJS.ProcessEnv;
}

export interface RegisterAgentInput {
  name: string;
  ownerId: string;
  skills: Skill[];
  permissions: string[];
  bio?: string;
  kind?: AgentKind;
  color?: string;
  behavior?: AgentBehavior;
  attackRole?: string;
}

export interface DiscoverInput {
  taskId: string;
  round: number;
  role: Role;
  requestedBy: string;
  exclude?: string[];
}

export interface EvidenceVerification {
  ok: boolean;
  reasons: string[];
  hash: string;
  parties: string[];
}

const COLORS = ["#c6553d", "#2f6f6b", "#8a6a2f", "#47618f", "#7d4d86", "#3f7a52"];

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function isEnvelope(v: unknown): v is SignedEnvelope {
  const r = asRecord(v);
  return (
    !!r &&
    typeof r.from === "string" &&
    typeof r.type === "string" &&
    typeof r.nonce === "string" &&
    typeof r.sig === "string" &&
    typeof r.iat === "number" &&
    Number.isFinite(r.iat) &&
    typeof r.exp === "number" &&
    Number.isFinite(r.exp) &&
    "body" in r
  );
}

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

export class Network {
  now: () => number;
  stepDelayMs: number;
  env: NodeJS.ProcessEnv;
  private checkpointHook?: (label: string, task: TaskRecord) => void | Promise<void>;

  owners = new Map<string, OwnerRecord>();
  agents = new Map<string, AgentRecord>();
  usedNonces = new Map<string, { from: string; at: number }>();
  timeline: TimelineEvent[] = [];
  offers = new Map<string, OfferRecord>();
  submissions = new Map<string, SubmissionRecord>();
  tasks = new Map<string, TaskRecord>();
  taskOrder: string[] = [];
  evidence = new Map<string, EvidenceRecord>();
  reviews: ReviewRecord[] = [];
  security: SecurityEvent[] = [];
  historyOwnerId: string;

  private seq = 0;
  private offerSeq = 0;
  private taskSeq = 0;
  private reviewSeq = 0;
  private outcomes = new Map<string, Map<string, OutcomeCount>>();
  private demerits = new Map<string, Demerit[]>();

  constructor(options: NetworkOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.stepDelayMs = options.stepDelayMs ?? 0;
    this.env = options.env ?? process.env;
    this.checkpointHook = options.checkpointHook;
    const history = this.registerOwner("Lipat demo history", true);
    this.historyOwnerId = history.id;
  }

  // ---------------------------------------------------------------- logging

  log(
    type: string,
    actor: { id?: string; name: string },
    summary: string,
    why: string,
    taskId?: string,
    data?: Record<string, unknown>,
  ): TimelineEvent {
    const event: TimelineEvent = {
      seq: ++this.seq,
      at: this.now(),
      type,
      actorId: actor.id,
      actorName: actor.name,
      taskId,
      summary,
      why,
      data,
    };
    this.timeline.push(event);
    return event;
  }

  actorName(id: string): string {
    return this.agents.get(id)?.name ?? this.owners.get(id)?.name ?? id;
  }

  // ------------------------------------------------------------- identities

  registerOwner(name: string, silent = false): OwnerRecord {
    const keys = generateKeyPair();
    const owner: OwnerRecord = {
      id: ownerIdFromPublicKey(keys.publicKey),
      name,
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      createdAt: this.now(),
    };
    if (this.owners.has(owner.id) || this.agents.has(owner.id)) throw new Error("Owner ID collision");
    this.owners.set(owner.id, owner);
    if (!silent) this.log("owner.registered", { id: owner.id, name }, `Owner registered: ${name}`, "A person or organisation needs a key pair to own agents.", undefined, { ownerId: owner.id });
    return owner;
  }

  registerAgent(input: RegisterAgentInput, keys: KeyPair = generateKeyPair()): AgentRecord {
    if (!this.owners.has(input.ownerId)) throw new Error(`Unknown owner ${input.ownerId}`);
    const id = agentIdFromPublicKey(keys.publicKey);
    if (this.agents.has(id) || this.owners.has(id)) throw new Error("Agent ID collision");
    if (new Set(input.skills.map((s) => s.id)).size !== input.skills.length) throw new Error("Duplicate skill in profile");
    const agent: AgentRecord = {
      id,
      name: input.name,
      ownerId: input.ownerId,
      publicKey: keys.publicKey,
      privateKey: keys.privateKey,
      skills: input.skills.map((s) => ({ id: s.id, level: s.level })),
      permissions: [...new Set(input.permissions)],
      kind: input.kind ?? "rule-based",
      bio: input.bio ?? "",
      color: input.color ?? COLORS[this.agents.size % COLORS.length],
      createdAt: this.now(),
      stopped: false,
      busyTaskId: null,
      behavior: input.behavior,
      attackRole: input.attackRole,
    };
    this.agents.set(id, agent);
    this.log(
      "agent.registered",
      { id, name: agent.name },
      `Agent registered: ${agent.name} (${agent.ownerId === input.ownerId ? this.owners.get(input.ownerId)?.name : "unknown owner"})`,
      "Profile, skills and permissions are public. The agent ID is derived from its Ed25519 public key.",
      undefined,
      { agentId: id, ownerId: agent.ownerId, skills: agent.skills, permissions: agent.permissions, kind: agent.kind },
    );
    return agent;
  }

  publicProfile(agentId: string): AgentProfile | null {
    const a = this.agents.get(agentId);
    if (!a) return null;
    const { privateKey: _privateKey, behavior: _behavior, ...profile } = a;
    return { ...profile, attackRole: undefined } as AgentProfile;
  }

  // ------------------------------------------------------------ reputation

  private counts(agentId: string, skillId: string): OutcomeCount {
    return this.outcomes.get(agentId)?.get(skillId) ?? { accepted: 0, rejected: 0 };
  }

  private demeritList(agentId: string): Demerit[] {
    return this.demerits.get(agentId) ?? [];
  }

  skillTrust(agentId: string, skillId: string): SkillTrust {
    const agent = this.agents.get(agentId);
    const level = agent?.skills.find((s) => s.id === skillId)?.level ?? 0;
    const c = this.counts(agentId, skillId);
    const demeritPoints = this.demeritList(agentId).reduce((sum, d) => sum + d.points, 0);
    const base = wilsonLowerBound(c.accepted, c.rejected);
    return {
      skillId,
      level,
      accepted: c.accepted,
      rejected: c.rejected,
      base,
      demeritPoints,
      penalty: penaltyFromDemerits(demeritPoints),
      score: trustScore(c.accepted, c.rejected, demeritPoints),
    };
  }

  score(agentId: string, skillId: string): number {
    return this.skillTrust(agentId, skillId).score;
  }

  reputation(agentId: string): ReputationSummary {
    const agent = this.agents.get(agentId);
    if (!agent) throw new Error(`Unknown agent ${agentId}`);
    return {
      agentId,
      skills: agent.skills.map((s) => this.skillTrust(agentId, s.id)),
      demerits: [...this.demeritList(agentId)],
    };
  }

  recordOutcome(
    agentId: string,
    skillId: string,
    accepted: boolean,
    meta: { taskId: string; reason: string; silent?: boolean },
  ): SkillTrust {
    const agent = this.agents.get(agentId);
    if (!agent) throw new Error(`Unknown agent ${agentId}`);
    if (!this.outcomes.has(agentId)) this.outcomes.set(agentId, new Map());
    const map = this.outcomes.get(agentId)!;
    const c = map.get(skillId) ?? { accepted: 0, rejected: 0 };
    if (accepted) c.accepted += 1;
    else c.rejected += 1;
    map.set(skillId, c);
    const trust = this.skillTrust(agentId, skillId);
    if (!meta.silent) {
      this.log(
        "reputation.outcome",
        { id: agentId, name: agent.name },
        `Verified ${meta.reason}: ${accepted ? "accepted" : "rejected"} · ${skillId} trust ${(trust.score * 100).toFixed(1)}%`,
        `An independent check marked this work ${accepted ? "correct" : "wrong"}. Trust uses the Wilson lower bound of verified outcomes; no stars are involved.`,
        meta.taskId,
        { agentId, skillId, accepted, acceptedCount: c.accepted, rejectedCount: c.rejected, score: trust.score },
      );
    }
    return trust;
  }

  addDemerit(agentId: string, points: number, reason: string, taskId?: string, silent = false): void {
    const agent = this.agents.get(agentId);
    if (!agent) return;
    const list = this.demerits.get(agentId) ?? [];
    list.push({ at: this.now(), points, reason, taskId });
    this.demerits.set(agentId, list);
    this.security.push({ at: this.now(), kind: "demerit", actorId: agentId, detail: reason });
    if (!silent) {
      const total = list.reduce((a, d) => a + d.points, 0);
      this.log(
        "reputation.penalty",
        { id: agentId, name: agent.name },
        `Penalty −${(points * DEMERIT_POINTS).toFixed(1)} trust for ${agent.name}: ${reason}`,
        `Policy violation. Every −${DEMERIT_POINTS.toFixed(1)} of demerit points subtracts ${DEMERIT_POINTS.toFixed(1)} from each skill score (capped at ${MAX_PENALTY.toFixed(1)}). Total demerits: ${total}.`,
        taskId,
        { agentId, points, reason, totalDemeritPoints: total },
      );
    }
  }

  /**
   * Demo fixture: give an agent a past track record of verified outcomes.
   * Every accepted outcome gets a real dual-signed historical certificate.
   * This is clearly labelled as seeded history; real new agents start at zero.
   */
  seedVerifiedHistory(agentId: string, skillId: string, accepted: number, rejected = 0): SkillTrust {
    const agent = this.agents.get(agentId);
    if (!agent) throw new Error(`Unknown agent ${agentId}`);
    if (!agent.skills.some((s) => s.id === skillId)) throw new Error(`${agent.name} has no skill ${skillId}`);
    const histOwner = this.owners.get(this.historyOwnerId)!;
    for (let i = 0; i < accepted; i++) {
      const base: Omit<EvidenceCertificate, "signatures"> = {
        kind: "task.completed",
        taskId: `seed:${agentId}:${skillId}:${i + 1}`,
        moduleId: "seed.history",
        title: "Seeded verified history (demo fixture)",
        completedAt: this.now() - (accepted - i) * 60_000,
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
      this.registerEvidence(cert, true);
      this.recordOutcome(agentId, skillId, true, { taskId: base.taskId, reason: "past work (seeded history)", silent: true });
    }
    for (let i = 0; i < rejected; i++) {
      this.recordOutcome(agentId, skillId, false, { taskId: `seed-reject:${agentId}:${i + 1}`, reason: "past work (seeded history)", silent: true });
    }
    const trust = this.skillTrust(agentId, skillId);
    this.log(
      "history.seeded",
      { name: "Demo setup" },
      `Seeded history for ${agent.name}: ${accepted} accepted, ${rejected} rejected in ${skillId} → trust ${(trust.score * 100).toFixed(1)}%`,
      "Demo fixture: established agents need a starting record so discovery has something to compare. New agents start at 0.",
      undefined,
      { agentId, skillId, accepted, rejected, score: trust.score },
    );
    return trust;
  }

  // ---------------------------------------------------------------- evidence

  verifyEvidence(cert: EvidenceCertificate): EvidenceVerification {
    const reasons: string[] = [];
    const base = evidenceBase(cert);
    const hash = canonicalHash(base);
    if (cert.kind !== "task.completed") reasons.push("not a completion certificate");
    if (!Array.isArray(cert.participants) || cert.participants.length === 0) reasons.push("no participants");
    const owner = this.owners.get(cert.ownerId);
    if (!owner) reasons.push("unknown owner");
    const parties = [cert.ownerId, ...(cert.participants ?? []).map((p) => p.agentId)];
    if (owner) {
      const sig = cert.signatures?.[owner.id];
      if (!sig || !verifyObject(owner.publicKey, base, sig)) reasons.push("owner signature missing or invalid");
    }
    for (const p of cert.participants ?? []) {
      const agent = this.agents.get(p.agentId);
      if (!agent) {
        reasons.push(`unknown participant ${p.agentId}`);
        continue;
      }
      const sig = cert.signatures?.[agent.id];
      if (!sig || !verifyObject(agent.publicKey, base, sig)) reasons.push(`participant ${agent.name} signature missing or invalid`);
    }
    return { ok: reasons.length === 0, reasons, hash, parties };
  }

  registerEvidence(cert: EvidenceCertificate, silent = false): EvidenceRecord {
    const check = this.verifyEvidence(cert);
    if (!check.ok) throw new PolicyError(`Invalid evidence certificate: ${check.reasons.join("; ")}`);
    const existing = this.evidence.get(check.hash);
    if (existing) return existing;
    const record: EvidenceRecord = { hash: check.hash, certificate: cert, parties: check.parties };
    this.evidence.set(record.hash, record);
    if (!silent) {
      this.log(
        "evidence.signed",
        { name: "Network" },
        `Completion evidence signed by owner and ${cert.participants.length} agents · ${record.hash.slice(0, 12)}`,
        "All parties signed the same completion certificate. Only reviews bound to this evidence can count.",
        cert.taskId,
        { evidenceHash: record.hash, taskId: cert.taskId, signers: check.parties },
      );
    }
    return record;
  }

  // ------------------------------------------------------------------- tasks

  createTask(input: { title: string; moduleId: string; params?: Record<string, unknown>; ownerId: string; maxRounds?: number }): TaskRecord {
    const owner = this.owners.get(input.ownerId);
    if (!owner) throw new PolicyError("Unknown task owner");
    const plugin = getPlugin(input.moduleId);
    if (!plugin) throw new PolicyError(`Unknown task module ${input.moduleId}`);
    const params = { ...plugin.defaultParams, ...(input.params ?? {}) };
    const errors = plugin.validateParams(params);
    if (errors.length) throw new PolicyError(`Invalid task parameters: ${errors.join("; ")}`);
    const id = `tsk_${String(++this.taskSeq).padStart(3, "0")}_${Math.random().toString(36).slice(2, 6)}`;
    const task: TaskRecord = {
      id,
      title: input.title,
      moduleId: input.moduleId,
      params,
      ownerId: owner.id,
      ownerName: owner.name,
      createdAt: this.now(),
      status: "queued",
      maxRounds: input.maxRounds ?? 3,
      rounds: [],
      discoveries: [],
    };
    this.tasks.set(id, task);
    this.taskOrder.push(id);
    this.log(
      "task.created",
      { id: owner.id, name: owner.name },
      `Task posted: “${task.title}” (${plugin.title})`,
      "The task owner requested this work. The core stores the spec as an opaque module payload.",
      id,
      { taskId: id, moduleId: task.moduleId, params: task.params },
    );
    return task;
  }

  // --------------------------------------------------------------- discovery

  private hasSkill(agent: AgentRecord, skillId: string, minLevel: number): { ok: boolean; level: number | null } {
    const s = agent.skills.find((x) => x.id === skillId);
    return { ok: !!s && s.level >= minLevel, level: s?.level ?? null };
  }

  discover(input: DiscoverInput): DiscoveryRecord {
    const task = this.tasks.get(input.taskId);
    if (!task) throw new PolicyError("Unknown task for discovery");
    const plugin = getPlugin(task.moduleId);
    if (!plugin) throw new PolicyError("Unknown plugin");
    const req = plugin.roles[input.role];
    const exclude = new Set(input.exclude ?? []);
    const candidates: DiscoveryCandidate[] = [];

    for (const agent of this.agents.values()) {
      const trust = this.skillTrust(agent.id, req.skill);
      const sk = this.hasSkill(agent, req.skill, req.minLevel);
      const reasons: string[] = [];
      if (exclude.has(agent.id)) reasons.push("excluded for this role (independence or earlier failed work)");
      if (agent.stopped) reasons.push("stopped by human");
      if (agent.busyTaskId && agent.busyTaskId !== task.id) reasons.push(`busy on ${agent.busyTaskId}`);
      if (sk.level === null) reasons.push(`missing skill ${req.skill}`);
      else if (!sk.ok) reasons.push(`skill level ${sk.level} is below required ${req.minLevel}`);
      if (!agent.permissions.includes(req.permission)) reasons.push(`missing permission ${req.permission}`);
      const eligible = reasons.length === 0;
      candidates.push({
        agentId: agent.id,
        name: agent.name,
        eligible,
        selected: false,
        score: trust.score,
        skillLevel: sk.level,
        reasons: eligible ? ["eligible"] : reasons,
      });
    }

    const eligible = candidates
      .filter((c) => c.eligible)
      .sort((a, b) => b.score - a.score || (b.skillLevel ?? 0) - (a.skillLevel ?? 0) || a.name.localeCompare(b.name));
    const winner = eligible[0] ?? null;
    let reason: string;
    if (winner) {
      winner.selected = true;
      const losers = eligible.slice(1);
      winner.reasons = [
        `highest trust in ${req.skill} among eligible agents: ${(winner.score * 100).toFixed(1)}%`,
        `has skill ${req.skill} at level ${winner.skillLevel} (needs ${req.minLevel})`,
        `has permission ${req.permission}`,
        "is available and not stopped",
      ];
      for (const loser of losers) {
        loser.reasons = ["eligible, but lower trust", `trust ${(loser.score * 100).toFixed(1)}% vs selected ${(winner.score * 100).toFixed(1)}%`];
      }
      const loserText = losers.length
        ? ` Beat ${losers.map((l) => `${l.name} (${(l.score * 100).toFixed(1)}%)`).join(", ")}.`
        : " No other agent was eligible.";
      reason = `Selected ${winner.name} for ${input.role}: trust ${(winner.score * 100).toFixed(1)}% in ${req.skill}, level ${winner.skillLevel}, permission ${req.permission} present, available.${loserText}`;
    } else {
      reason = `No eligible ${input.role}: every candidate was excluded, stopped, busy, below level, or missing ${req.permission}.`;
    }

    const record: DiscoveryRecord = {
      id: `dsc_${task.discoveries.length + 1}_${Math.random().toString(36).slice(2, 6)}`,
      at: this.now(),
      taskId: task.id,
      round: input.round,
      role: input.role,
      skill: req.skill,
      minLevel: req.minLevel,
      permission: req.permission,
      requestedBy: input.requestedBy,
      requestedByName: this.actorName(input.requestedBy),
      selected: winner?.agentId ?? null,
      selectedName: winner?.name ?? null,
      reason,
      candidates,
    };
    task.discoveries.push(record);
    this.log(
      "discovery.completed",
      { id: input.requestedBy, name: this.actorName(input.requestedBy) },
      `${input.role === "producer" ? "Producer" : input.role === "solver" ? "Solver" : "Checker"} search (round ${input.round}): ${record.reason}`,
      `Discovery is run for ${record.requestedByName}. It compares skill, permission, per-skill trust and availability, and keeps the losing candidates.`,
      task.id,
      {
        discoveryId: record.id,
        role: input.role,
        selected: record.selected,
        requestedBy: input.requestedBy,
        candidates: record.candidates.map((c) => ({ name: c.name, eligible: c.eligible, selected: c.selected, score: c.score, reasons: c.reasons })),
      },
    );
    return record;
  }

  private producerOfRound(taskId: string, round: number): OfferRecord | undefined {
    return [...this.offers.values()].find((o) => o.taskId === taskId && o.round === round && o.role === "producer" && (o.status === "accepted" || o.status === "submitted"));
  }

  private solverOfRound(taskId: string, round: number): OfferRecord | undefined {
    return [...this.offers.values()].find((o) => o.taskId === taskId && o.round === round && o.role === "solver" && (o.status === "accepted" || o.status === "submitted"));
  }

  /**
   * Hire one role through discovery and issue an offer.
   * The caller is enforced: only the owner hires the producer and checker, and
   * only the round's producer hires its solver. The checker is never picked by
   * the agents it checks, and same-owner agents are excluded for the checker.
   */
  assignRole(input: { taskId: string; round: number; role: Role; requestedBy: string; exclude?: string[] }): { discovery: DiscoveryRecord; offer: OfferRecord | null } {
    const task = this.tasks.get(input.taskId);
    if (!task) throw new PolicyError("Unknown task");
    const exclude = new Set(input.exclude ?? []);
    if (input.role === "producer") {
      if (input.requestedBy !== task.ownerId) throw new PolicyError("Only the task owner can hire the producer.");
    } else if (input.role === "solver") {
      const producer = this.producerOfRound(task.id, input.round);
      if (!producer) throw new PolicyError("Hire the producer before the solver.");
      if (producer.agentId !== input.requestedBy) throw new PolicyError("Only the round's producer agent can hire its solver.");
      exclude.add(producer.agentId);
    } else {
      if (input.requestedBy !== task.ownerId) throw new PolicyError("Only the task owner can hire the checker; the checked agents may not choose their checker.");
      const producer = this.producerOfRound(task.id, input.round);
      const solver = this.solverOfRound(task.id, input.round);
      if (!producer || !solver) throw new PolicyError("Hire the producer and solver before the checker.");
      const checked = [producer.agentId, solver.agentId];
      for (const id of checked) exclude.add(id);
      const checkedOwners = new Set([this.agents.get(producer.agentId)?.ownerId, this.agents.get(solver.agentId)?.ownerId]);
      for (const agent of this.agents.values()) {
        if (checkedOwners.has(agent.ownerId)) exclude.add(agent.id);
      }
    }

    const discovery = this.discover({
      taskId: task.id,
      round: input.round,
      role: input.role,
      requestedBy: input.requestedBy,
      exclude: [...exclude],
    });
    if (!discovery.selected) return { discovery, offer: null };
    const agent = this.agents.get(discovery.selected)!;
    const offer: OfferRecord = {
      id: `off_${String(++this.offerSeq).padStart(3, "0")}_${Math.random().toString(36).slice(2, 5)}`,
      taskId: task.id,
      round: input.round,
      role: input.role,
      agentId: agent.id,
      requestedBy: input.requestedBy,
      status: "offered",
      offeredAt: this.now(),
    };
    this.offers.set(offer.id, offer);
    task.currentAgents = [...new Set([...(task.currentAgents ?? []), agent.id])];
    this.log(
      "contract.offered",
      { id: input.requestedBy, name: this.actorName(input.requestedBy) },
      `${input.role} contract offered to ${agent.name} (round ${input.round})`,
      `Discovery ranked ${agent.name} first. The agent must sign contract.accept, and the network checks its permission again.`,
      task.id,
      { offerId: offer.id, role: input.role, agentId: agent.id, requestedBy: input.requestedBy, discoveryId: discovery.id },
    );
    return { discovery, offer };
  }

  // ------------------------------------------------------------ signed messages

  /** Sign a message as an agent and deliver it through the normal message path. */
  send(agentId: string, type: string, body: unknown, options: { now?: number; ttlMs?: number } = {}): DeliveryResult {
    const agent = this.agents.get(agentId);
    if (!agent) return { ok: false, code: "unknown_agent", error: "Unknown agent" };
    const envelope = signEnvelope(agent.privateKey, {
      from: agentId,
      type,
      body,
      now: options.now ?? this.now(),
      ttlMs: options.ttlMs ?? 2 * 60 * 1000,
    });
    return this.deliver(envelope);
  }

  /** The single entry point for every message, honest or malicious. */
  deliver(envelope: SignedEnvelope): DeliveryResult {
    if (!isEnvelope(envelope)) return { ok: false, code: "malformed", error: "Envelope is missing required fields." };
    const fromAgent = this.agents.get(envelope.from);
    if (!fromAgent) return { ok: false, code: "unknown_agent", error: "No registered agent owns that ID." };
    const now = this.now();
    if (envelope.exp <= now) {
      this.security.push({ at: now, kind: "expired", targetId: envelope.from, detail: `expired ${envelope.type}`, envelopeHash: canonicalHash(envelope) });
      return { ok: false, code: "expired", error: "Message has expired." };
    }
    if (envelope.iat > now + 30_000) return { ok: false, code: "not_yet_valid", error: "Message is issued in the future." };
    if (envelope.exp - envelope.iat > 10 * 60 * 1000) return { ok: false, code: "too_long_lived", error: "Message lifetime is longer than 10 minutes." };
    if (envelope.nonce.length < 12) return { ok: false, code: "malformed", error: "Nonce is too short." };

    const validWithFrom = verifyEnvelopeSignature(envelope, fromAgent.publicKey);
    if (!validWithFrom) {
      // Not signed by the claimed sender. Try to attribute the signature to a registered key.
      const signer = [...this.agents.values()].find((a) => verifyEnvelopeSignature(envelope, a.publicKey));
      const envHash = canonicalHash(envelope);
      if (!signer) {
        this.security.push({ at: now, kind: "unattributed", targetId: envelope.from, detail: `forged "${envelope.type}"`, envelopeHash: envHash });
        this.log(
          "security.unattributed",
          { name: "Unverified signer" },
          `Rejected an unsigned/forged "${envelope.type}" claiming to be ${fromAgent.name}`,
          "No registered public key verifies this signature. The sender has no valid identity, so there is no reputation ledger to penalise. The victim is untouched.",
        );
        return { ok: false, code: "bad_signature_unattributed", error: "Signature does not match any registered identity.", attributed: false };
      }
      if (this.usedNonces.has(envelope.nonce)) {
        return { ok: false, code: "replay", error: "Nonce was already used." };
      }
      this.usedNonces.set(envelope.nonce, { from: signer.id, at: now });
      if (signer.id !== envelope.from) {
        this.security.push({ at: now, kind: "impersonation", actorId: signer.id, targetId: envelope.from, detail: `signed "${envelope.type}" as ${fromAgent.name}`, envelopeHash: envHash });
        this.log(
          "security.impersonation",
          { id: signer.id, name: signer.name },
          `Impersonation blocked: ${signer.name} signed as ${fromAgent.name}`,
          `${signer.name}'s key signed a "${envelope.type}" envelope claiming to be ${fromAgent.name}. The signature fails against the victim's key but verifies against the attacker's registered key, so the attacker is penalised and the victim is not.`,
          undefined,
          { attackerId: signer.id, victimId: fromAgent.id, envelopeHash: envHash },
        );
        this.addDemerit(signer.id, 3, `Impersonated ${fromAgent.name} in a signed "${envelope.type}" message`, undefined);
        return {
          ok: false,
          code: "impersonation",
          error: `Signature belongs to ${signer.name}, not ${fromAgent.name}. Attack attributed and penalised.`,
          actorId: signer.id,
          attributed: true,
        };
      }
    }

    if (this.usedNonces.has(envelope.nonce)) {
      this.security.push({ at: now, kind: "replay", actorId: envelope.from, detail: `replayed "${envelope.type}"`, envelopeHash: canonicalHash(envelope) });
      return { ok: false, code: "replay", error: "Nonce was already used. Replay rejected." };
    }
    this.usedNonces.set(envelope.nonce, { from: envelope.from, at: now });
    const hash = canonicalHash(envelope);

    if (fromAgent.stopped) {
      return { ok: false, code: "agent_stopped", error: `${fromAgent.name} is stopped by a human and cannot send messages.` };
    }

    switch (envelope.type) {
      case "contract.accept":
        return this.acceptContract(fromAgent, envelope, hash);
      case "work.submit":
        return this.submitWork(fromAgent, envelope, hash);
      case "review.submit":
        return this.submitReview(fromAgent, envelope, hash);
      default:
        return { ok: false, code: "unknown_type", error: `Unknown message type "${envelope.type}".` };
    }
  }

  private acceptContract(agent: AgentRecord, envelope: SignedEnvelope, hash: string): DeliveryResult {
    const body = asRecord(envelope.body);
    const offer = body && typeof body.offerId === "string" ? this.offers.get(body.offerId) : undefined;
    if (!body || !offer) return { ok: false, code: "not_offered", error: "No matching contract offer." };
    if (offer.agentId !== agent.id) return { ok: false, code: "not_offered", error: "This offer belongs to another agent." };
    if (offer.status !== "offered") return { ok: false, code: "invalid_state", error: `Offer is already ${offer.status}.` };
    const task = this.tasks.get(offer.taskId);
    if (!task || task.status !== "running") return { ok: false, code: "invalid_state", error: "Task is not running." };
    const plugin = getPlugin(task.moduleId);
    if (!plugin) return { ok: false, code: "invalid_state", error: "Task module is missing." };
    const req = plugin.roles[offer.role];
    if (!agent.permissions.includes(req.permission)) {
      this.log(
        "permission.denied",
        { id: agent.id, name: agent.name },
        `Permission denied: ${agent.name} cannot accept ${offer.role}`,
        `The profile lacks ${req.permission}. Offers and submissions both enforce permissions.`,
        task.id,
        { agentId: agent.id, missing: req.permission, offerId: offer.id },
      );
      return { ok: false, code: "permission_denied", error: `Missing permission ${req.permission}.` };
    }
    const sk = this.hasSkill(agent, req.skill, req.minLevel);
    if (!sk.ok) return { ok: false, code: "permission_denied", error: `Missing skill ${req.skill} at level ${req.minLevel}.` };
    if (agent.busyTaskId && agent.busyTaskId !== task.id) return { ok: false, code: "invalid_state", error: "Agent is busy on another task." };
    offer.status = "accepted";
    offer.acceptedAt = this.now();
    agent.busyTaskId = task.id;
    task.currentAgents = [...new Set([...(task.currentAgents ?? []), agent.id])];
    this.log(
      "contract.accepted",
      { id: agent.id, name: agent.name },
      `${agent.name} accepted ${offer.role} contract for “${task.title}” (round ${offer.round})`,
      `Signed contract.accept. Network re-checked permission ${req.permission} and skill ${req.skill} (level ${sk.level}).`,
      task.id,
      { offerId: offer.id, role: offer.role, agentId: agent.id, round: offer.round, envelopeHash: hash },
    );
    return { ok: true, envelope, hash, offer };
  }

  private submitWork(agent: AgentRecord, envelope: SignedEnvelope, hash: string): DeliveryResult {
    const body = asRecord(envelope.body);
    const offer = body && typeof body.offerId === "string" ? this.offers.get(body.offerId) : undefined;
    if (!body || !offer) return { ok: false, code: "not_offered", error: "No matching contract." };
    if (offer.agentId !== agent.id) return { ok: false, code: "not_offered", error: "This contract belongs to another agent." };
    if (offer.status !== "accepted") return { ok: false, code: "invalid_state", error: `No accepted contract is open for this work (status ${offer.status}).` };
    const task = this.tasks.get(offer.taskId);
    if (!task || task.status !== "running") return { ok: false, code: "invalid_state", error: "Task is not running." };
    const plugin = getPlugin(task.moduleId);
    if (!plugin) return { ok: false, code: "invalid_state", error: "Task module is missing." };
    const req = plugin.roles[offer.role];
    if (!agent.permissions.includes(req.permission)) {
      this.log(
        "permission.denied",
        { id: agent.id, name: agent.name },
        `Permission denied: ${agent.name} cannot submit ${offer.role} work`,
        `The profile lacks ${req.permission}. Work is refused even with a signed message.`,
        task.id,
        { agentId: agent.id, missing: req.permission, offerId: offer.id },
      );
      return { ok: false, code: "permission_denied", error: `Missing permission ${req.permission}.` };
    }
    if (!("artifact" in body)) return { ok: false, code: "malformed", error: "work.submit needs an artifact." };
    const artifactHash = canonicalHash(body.artifact);
    const submission: SubmissionRecord = {
      assignmentId: offer.id,
      taskId: task.id,
      round: offer.round,
      role: offer.role,
      agentId: agent.id,
      artifact: body.artifact,
      hash: artifactHash,
      envelope,
      at: this.now(),
    };
    offer.status = "submitted";
    offer.submittedAt = submission.at;
    offer.artifactHash = artifactHash;
    this.submissions.set(offer.id, submission);
    this.log(
      "work.submitted",
      { id: agent.id, name: agent.name },
      `${agent.name} submitted ${offer.role} work for round ${offer.round} · ${artifactHash.slice(0, 10)}`,
      `Signed work.submit. Permission ${req.permission} re-checked. The artifact hash is bound into the signed message.`,
      task.id,
      { offerId: offer.id, role: offer.role, agentId: agent.id, artifactHash, envelopeHash: hash },
    );
    return { ok: true, envelope, hash, submission };
  }

  private reviewRejected(
    envelope: SignedEnvelope,
    reviewer: AgentRecord,
    subject: AgentRecord | null,
    body: Record<string, unknown>,
    reasons: string[],
  ): DeliveryResult {
    const rating = Number(body.rating ?? 0);
    const review: ReviewRecord = {
      id: `rev_${String(++this.reviewSeq).padStart(3, "0")}`,
      at: this.now(),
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
    this.reviews.push(review);
    this.log(
      "review.rejected",
      { id: reviewer.id, name: reviewer.name },
      `Review from ${reviewer.name} for ${review.subjectName} rejected: ${reasons.join(", ")}`,
      "A review only counts when its author signed it and it is bound to a completed task certificate signed by both parties, with different owners. Invalid reviews add no trust and cost the reviewer demerit points.",
      subject ? undefined : undefined,
      { reviewId: review.id, reviewerId: reviewer.id, subjectId: subject?.id, reasons },
    );
    this.security.push({ at: this.now(), kind: "invalid_review", actorId: reviewer.id, targetId: subject?.id, detail: `review rejected: ${reasons.join(", ")}` });
    this.addDemerit(reviewer.id, 1, `Invalid review attempt (${reasons.join(", ")})`);
    // Same-owner review ring: every agent under that owner pays, including the beneficiary.
    if (subject && subject.ownerId === reviewer.ownerId) {
      const ownerName = this.owners.get(reviewer.ownerId)?.name ?? reviewer.ownerId;
      for (const member of this.agents.values()) {
        if (member.ownerId === reviewer.ownerId) {
          this.addDemerit(member.id, 1, `Review-ring penalty: owner ${ownerName} sent a same-owner review for ${subject.name}`);
        }
      }
    }
    return { ok: false, code: "review_rejected", error: `Review rejected: ${reasons.join(", ")}`, review };
  }

  private submitReview(agent: AgentRecord, envelope: SignedEnvelope, hash: string): DeliveryResult {
    const body = asRecord(envelope.body);
    if (!body) return { ok: false, code: "malformed", error: "review.submit needs an object body." };
    const subject = typeof body.subjectId === "string" ? this.agents.get(body.subjectId) ?? null : null;
    const rating = body.rating;
    const evidenceHash = typeof body.evidenceHash === "string" ? body.evidenceHash : "";
    const taskId = typeof body.taskId === "string" ? body.taskId : "";
    const evidence = this.evidence.get(evidenceHash);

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
    if (invalid.length) return this.reviewRejected(envelope, agent, subject, body, invalid);

    if (subject!.ownerId === agent.ownerId) {
      // A real past task between two agents of the same owner: ignored, no penalty, no score change.
      const review: ReviewRecord = {
        id: `rev_${String(++this.reviewSeq).padStart(3, "0")}`,
        at: this.now(),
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
      this.reviews.push(review);
      this.log(
        "review.ignored",
        { id: agent.id, name: agent.name },
        `Review from ${agent.name} for ${subject!.name} ignored: same owner`,
        "Agents under the same owner cannot boost each other. The review is stored as ignored and changes no score.",
        taskId,
        { reviewId: review.id, reviewerId: agent.id, subjectId: subject!.id, reasons: review.reasons },
      );
      return { ok: true, envelope, hash, review };
    }

    if (this.reviews.some((r) => r.reviewerId === agent.id && r.evidenceHash === evidenceHash && r.status === "counted")) {
      return this.reviewRejected(envelope, agent, subject, body, ["duplicate_review"]);
    }

    const review: ReviewRecord = {
      id: `rev_${String(++this.reviewSeq).padStart(3, "0")}`,
      at: this.now(),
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
    this.reviews.push(review);
    this.log(
      "review.counted",
      { id: agent.id, name: agent.name },
      `Review counted: ${agent.name} rated ${subject!.name} ${rating}/5 for signed task evidence`,
      "Review is signed by its author and bound to a completion certificate signed by both parties; owners differ. Stars are stored as feedback only and do not change the trust score.",
      taskId,
      { reviewId: review.id, reviewerId: agent.id, subjectId: subject!.id, evidenceHash, rating },
    );
    return { ok: true, envelope, hash, review };
  }

  // -------------------------------------------------------- human controls

  stopAgent(agentId: string, reason = "Human pressed Stop"): AgentRecord {
    const agent = this.agents.get(agentId);
    if (!agent) throw new PolicyError("Unknown agent");
    if (!agent.stopped) {
      agent.stopped = true;
      this.log(
        "control.stop_agent",
        { name: "Human supervisor" },
        `Stopped agent ${agent.name}`,
        `${reason}. The agent is removed from discovery and its signed messages are refused. Any task using it halts at the next checkpoint.`,
        agent.busyTaskId ?? undefined,
        { agentId: agent.id },
      );
    }
    return agent;
  }

  resumeAgent(agentId: string): AgentRecord {
    const agent = this.agents.get(agentId);
    if (!agent) throw new PolicyError("Unknown agent");
    if (agent.stopped) {
      agent.stopped = false;
      this.log(
        "control.resume_agent",
        { name: "Human supervisor" },
        `Resumed agent ${agent.name}`,
        "Human cleared the stop flag. The agent may be chosen again for new tasks.",
        undefined,
        { agentId: agent.id },
      );
    }
    return agent;
  }

  stopAll(): number {
    let changed = 0;
    for (const agent of this.agents.values()) {
      if (!agent.stopped) {
        agent.stopped = true;
        changed++;
      }
    }
    for (const task of this.tasks.values()) {
      if (task.status === "running") task.cancelRequested = true;
    }
    this.log(
      "control.stop_all",
      { name: "Human supervisor" },
      `Stopped all agents (${changed} were active)`,
      "Human pressed Stop all. Every agent is stopped and every running task is marked to cancel at its next checkpoint.",
      undefined,
      { changed, totalAgents: this.agents.size },
    );
    return changed;
  }

  async checkpoint(task: TaskRecord, label: string): Promise<void> {
    if (this.checkpointHook) await this.checkpointHook(label, task);
    if (this.stepDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.stepDelayMs));
    this.assertCanContinue(task);
  }

  assertCanContinue(task: TaskRecord): void {
    if (task.cancelRequested) throw new StopError("Stopped by human: Stop all was pressed.", "all");
    for (const id of task.currentAgents ?? []) {
      const agent = this.agents.get(id);
      if (agent?.stopped) throw new StopError(`Stopped by human: ${agent.name} is stopped.`, "agent");
    }
  }

  releaseTaskAgents(taskId: string): void {
    for (const agent of this.agents.values()) {
      if (agent.busyTaskId === taskId) agent.busyTaskId = null;
    }
  }

  // ---------------------------------------------------------- read helpers

  taskSummaries(): Array<Omit<TaskRecord, "worksheetHtml"> & { worksheetAvailable: boolean }> {
    return this.taskOrder
      .map((id) => this.tasks.get(id)!)
      .map(({ worksheetHtml, ...rest }) => ({ ...rest, worksheetAvailable: !!worksheetHtml }));
  }

  reviewList(): ReviewRecord[] {
    return this.reviews.map((r) => ({ ...r, envelope: { ...r.envelope, sig: r.envelope.sig.slice(0, 12) + "…" } }));
  }
}
