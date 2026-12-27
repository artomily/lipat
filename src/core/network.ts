// Lipat network facade. It owns shared stores, logging and task creation, and
// delegates every responsibility to a small module:
//   identity.ts   owners, owner-signed membership, signed messages
//   discovery.ts  ranking, rationale, role hiring rules
//   contracts.ts  offers, signed acceptance, signed work submission
//   reviews.ts    outcomes, demerits, evidence certificates, reviews
//   control.ts    stop, Stop all, checkpoints, release
// The core never imports a math plugin; it only calls the Plugin interface.
import { generateKeyPair, type KeyPair, type SignedEnvelope } from "./crypto.ts";
import { getPlugin } from "../plugins/index.ts";
import { acceptContract, submitWork } from "./contracts.ts";
import { deepFreeze, toPlain } from "./plain.ts";
import { assignRole, discover, type AssignRoleInput, type DiscoverInput } from "./discovery.ts";
import { PolicyError } from "./errors.ts";
import {
  addAgent,
  agentFingerprint,
  authorizeAgent,
  duplicateAgentNames,
  duplicateOwnerNames,
  ownerFingerprint,
  registerAgent,
  registerOwner,
  sendMessage,
  shortFingerprint,
  verifyMessage,
} from "./identity.ts";
import { assertCanContinue, checkpoint, releaseTaskAgents, resumeAgent, resumeAll, stopAgent, stopAll } from "./control.ts";
import {
  addDemerit,
  recordOutcome,
  registerEvidence,
  reputation,
  reviewList,
  score,
  seedVerifiedHistory,
  skillTrust,
  submitReviewMessage,
  verifyEvidence,
} from "./reviews.ts";
import type { OwnerAuthorization } from "./types.ts";
import type {
  AgentProfile,
  AgentRecord,
  DeliveryResult,
  Demerit,
  DiscoveryRecord,
  EvidenceCertificate,
  EvidenceRecord,
  OfferRecord,
  OutcomeCount,
  OwnerRecord,
  ReputationSummary,
  ReviewRecord,
  SeededRecord,
  SecurityEvent,
  SkillTrust,
  SubmissionRecord,
  TaskRecord,
  TimelineEvent,
} from "./types.ts";

export { StopError, PolicyError, TaskFailure } from "./errors.ts";
export type { DiscoverInput, AssignRoleInput } from "./discovery.ts";

export interface NetworkOptions {
  now?: () => number;
  stepDelayMs?: number;
  checkpointHook?: (label: string, task: TaskRecord) => void | Promise<void>;
  env?: NodeJS.ProcessEnv;
  /** Abort signal used by the web server so "Stop all" can cancel an attack run. */
  abortSignal?: AbortSignal;
}

export interface RegisterAgentInput {
  name: string;
  ownerId: string;
  skills: Array<{ id: string; level: number }>;
  permissions: string[];
  bio?: string;
  kind?: "rule-based" | "ai-assisted";
  color?: string;
  behavior?: import("./types.ts").AgentBehavior;
  attackRole?: string;
}

export class Network {
  // Shared stores. Kept public so the responsibility modules and tests can read them.
  now: () => number;
  stepDelayMs: number;
  env: NodeJS.ProcessEnv;
  checkpointHook?: (label: string, task: TaskRecord) => void | Promise<void>;
  abortSignal?: AbortSignal;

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
  seeds: SeededRecord[] = [];
  outcomes = new Map<string, Map<string, OutcomeCount>>();
  demerits = new Map<string, Demerit[]>();
  /** Repetition counters for the credit discount (same team / same task giver / all prior outcomes). */
  teamCounts = new Map<string, number>();
  ownerCounts = new Map<string, number>();
  workerOutcomeCounts = new Map<string, number>();
  /** Trainee credit spent by each trainee owner (credit, not count). */
  traineeCreditByOwner = new Map<string, number>();
  /** Fair rotation for shadow-checker slots and newcomer exploration. */
  traineeTrials = new Map<string, number>();
  roleHireCounts = new Map<string, number>();
  /** A role whose exploration turn was postponed because another role used the task's single seat. */
  roleExplorePending = new Map<string, boolean>();
  historyOwnerId: string;

  seq = 0;
  offerSeq = 0;
  taskSeq = 0;
  reviewSeq = 0;

  constructor(options: NetworkOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.stepDelayMs = options.stepDelayMs ?? 0;
    this.env = options.env ?? process.env;
    this.checkpointHook = options.checkpointHook;
    this.abortSignal = options.abortSignal;
    this.historyOwnerId = this.registerOwner("Lipat demo history", true).id;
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

  // ------------------------------------------- identity, membership, messages

  registerOwner(name: string, silent = false): OwnerRecord {
    return registerOwner(this, name, silent);
  }

  /** Owner-side signature proving that an agent public key belongs to that owner. */
  authorizeAgent(ownerId: string, info: { name: string; publicKey: string; skills: Array<{ id: string; level: number }>; permissions: string[] }): OwnerAuthorization {
    return authorizeAgent(this, ownerId, info);
  }

  /** Low-level registration: owner-signed proof is mandatory. */
  registerAgent(input: RegisterAgentInput, keys: KeyPair, authorization?: OwnerAuthorization): AgentRecord {
    return registerAgent(this, input, keys, authorization);
  }

  /** Owner-side helper: sign the membership proof with the owner's key, then register. */
  addAgent(ownerId: string, input: Omit<RegisterAgentInput, "ownerId">, keys: KeyPair = generateKeyPair()): AgentRecord {
    return addAgent(this, ownerId, input, keys);
  }

  fingerprint(id: string): string {
    return shortFingerprint(id);
  }

  agentFingerprint(agentId: string): string {
    return agentFingerprint(agentId);
  }

  ownerFingerprint(ownerId: string): string {
    return ownerFingerprint(ownerId);
  }

  /** Agents sharing the same display name (case/space-insensitive). Length > 1 means a flagged collision. */
  sameNameAgents(agentId: string): string[] {
    return duplicateAgentNames(this, agentId);
  }

  sameNameOwners(ownerId: string): string[] {
    return duplicateOwnerNames(this, ownerId);
  }

  publicProfile(agentId: string): AgentProfile | null {
    const a = this.agents.get(agentId);
    if (!a) return null;
    const { privateKey: _privateKey, behavior: _behavior, attackRole: _attackRole, ...profile } = a;
    return profile;
  }

  send(agentId: string, type: string, body: unknown, options: { now?: number; ttlMs?: number } = {}): DeliveryResult {
    return sendMessage(this, agentId, type, body, options);
  }

  /** The single entry point for every message, honest or malicious. */
  deliver(envelope: SignedEnvelope): DeliveryResult {
    // Boundary rule: snapshot incoming envelopes into frozen plain data once.
    // Signature checks and handlers only ever read this snapshot, never the caller's object again.
    let plainEnvelope: SignedEnvelope;
    try {
      plainEnvelope = deepFreeze(toPlain(envelope)) as SignedEnvelope;
    } catch (error) {
      return { ok: false, code: "malformed", error: `Envelope is not plain data: ${error instanceof Error ? error.message : "invalid value"}` };
    }
    const checked = verifyMessage(this, plainEnvelope);
    if (!checked.ok) return checked.result;
    switch (plainEnvelope.type) {
      case "contract.accept":
        return acceptContract(this, checked.agent, plainEnvelope, checked.hash);
      case "work.submit":
        return submitWork(this, checked.agent, plainEnvelope, checked.hash);
      case "review.submit":
        return submitReviewMessage(this, checked.agent, plainEnvelope, checked.hash);
      default:
        return { ok: false, code: "unknown_type", error: `Unknown message type "${plainEnvelope.type}".` };
    }
  }

  // --------------------------------------------------------------- discovery

  discover(input: DiscoverInput): DiscoveryRecord {
    return discover(this, input);
  }

  assignRole(input: AssignRoleInput): { discovery: DiscoveryRecord; offer: OfferRecord | null } {
    return assignRole(this, input);
  }

  // ------------------------------------------- reputation, evidence, reviews

  skillTrust(agentId: string, skillId: string): SkillTrust {
    return skillTrust(this, agentId, skillId);
  }

  score(agentId: string, skillId: string): number {
    return score(this, agentId, skillId);
  }

  reputation(agentId: string): ReputationSummary {
    return reputation(this, agentId);
  }

  recordOutcome(
    agentId: string,
    skillId: string,
    accepted: boolean,
    meta: { taskId: string; reason: string; silent?: boolean; credit?: number; creditNote?: string; eventSummary?: string; countsForRepeat?: boolean },
  ): SkillTrust {
    return recordOutcome(this, agentId, skillId, accepted, meta);
  }

  addDemerit(agentId: string, points: number, reason: string, taskId?: string, silent = false): void {
    addDemerit(this, agentId, points, reason, taskId, silent);
  }

  seedVerifiedHistory(agentId: string, skillId: string, accepted: number, rejected = 0): SkillTrust {
    return seedVerifiedHistory(this, agentId, skillId, accepted, rejected);
  }

  verifyEvidence(cert: EvidenceCertificate): { ok: boolean; reasons: string[]; hash: string; parties: string[] } {
    return verifyEvidence(this, cert);
  }

  registerEvidence(cert: EvidenceCertificate, silent = false): EvidenceRecord {
    return registerEvidence(this, cert, silent);
  }

  reviewList(): ReviewRecord[] {
    return reviewList(this);
  }

  // ----------------------------------------------------------- human control

  stopAgent(agentId: string, reason = "Human pressed Stop"): AgentRecord {
    return stopAgent(this, agentId, reason);
  }

  resumeAgent(agentId: string): AgentRecord {
    return resumeAgent(this, agentId);
  }

  stopAll(): number {
    return stopAll(this);
  }

  resumeAll(): number {
    return resumeAll(this);
  }

  checkpoint(task: TaskRecord, label: string): Promise<void> {
    return checkpoint(this, task, label);
  }

  assertCanContinue(task: TaskRecord): void {
    assertCanContinue(this, task);
  }

  releaseTaskAgents(taskId: string): void {
    releaseTaskAgents(this, taskId);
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

  taskSummaries(): Array<Omit<TaskRecord, "worksheetHtml"> & { worksheetAvailable: boolean }> {
    return this.taskOrder
      .map((id) => this.tasks.get(id)!)
      .map(({ worksheetHtml, ...rest }) => ({ ...rest, worksheetAvailable: !!worksheetHtml }));
  }
}
