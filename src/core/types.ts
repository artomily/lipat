import type { SignedEnvelope } from "./crypto.ts";
import type { CheckVerdict, ComparatorResult, Plugin } from "../plugins/types.ts";

export type Role = "producer" | "solver" | "checker";
export type AgentKind = "rule-based" | "ai-assisted";

export const PERMS = {
  produce: "work.produce",
  solve: "work.solve",
  verify: "work.verify",
  review: "review.give",
} as const;

export interface Skill {
  id: string;
  level: number;
}

/**
 * Proof that an agent belongs to an owner. Only the owner's private key can make
 * this signature, so nobody can register an agent under someone else's owner ID.
 */
export interface OwnerAuthorization {
  ownerId: string;
  agentId: string;
  agentName: string;
  agentPublicKey: string;
  skills: Skill[];
  permissions: string[];
  issuedAt: number;
  signature: string;
}

export interface AgentProfile {
  id: string;
  name: string;
  ownerId: string;
  publicKey: string;
  skills: Skill[];
  permissions: string[];
  kind: AgentKind;
  bio: string;
  color: string;
  createdAt: number;
  ownerAuthorization: OwnerAuthorization;
}

/** Optional malicious/bespoke behaviour layered on top of an agent's normal plugin work. */
export interface AgentBehavior {
  produce?: (ctx: { taskId: string; params: unknown; agentId: string; honest: () => unknown }) => unknown;
  solve?: (ctx: { taskId: string; params: unknown; publicView: unknown; agentId: string; honest: () => unknown }) => unknown;
  check?: (ctx: { taskId: string; params: unknown; authored: unknown; solution: unknown; agentId: string; honest: () => CheckVerdict }) => CheckVerdict;
}

export interface AgentRecord extends AgentProfile {
  privateKey: string;
  stopped: boolean;
  /** Timeline sequence number of the latest stop, used to tell "stopped before" from "stopped during" a task. */
  stoppedSeq?: number;
  /** Failed trainee co-checks. An agent with any failure is barred from trainee selection. */
  traineeFailures?: number;
  /** Number of demo-fixture seed outcomes. Agents with zero are unseeded "rookies" for newcomer slots. */
  seededOutcomes?: number;
  busyTaskId: string | null;
  behavior?: AgentBehavior;
  attackRole?: string;
}

export interface OwnerRecord {
  id: string;
  name: string;
  publicKey: string;
  privateKey: string;
  createdAt: number;
}

export interface Demerit {
  at: number;
  points: number;
  reason: string;
  taskId?: string;
}

export interface OutcomeCount {
  /** Raw verified outcomes (shown as history). */
  accepted: number;
  rejected: number;
  /** Weighted credit that actually moves trust. Bounded by checker trust and repetition discounts. */
  acceptedCredit: number;
  rejectedCredit: number;
}

export interface SkillTrust {
  skillId: string;
  level: number;
  accepted: number;
  rejected: number;
  acceptedCredit: number;
  rejectedCredit: number;
  base: number;
  demeritPoints: number;
  penalty: number;
  score: number;
}

export interface ReputationSummary {
  agentId: string;
  skills: SkillTrust[];
  demerits: Demerit[];
}

export interface DiscoveryCandidate {
  agentId: string;
  name: string;
  eligible: boolean;
  selected: boolean;
  score: number;
  skillLevel: number | null;
  reasons: string[];
}

export interface DiscoveryRecord {
  id: string;
  at: number;
  taskId: string;
  round: number;
  role: Role;
  skill: string;
  minLevel: number;
  permission: string;
  requestedBy: string;
  requestedByName: string;
  selected: string | null;
  selectedName: string | null;
  reason: string;
  /** True when this pick came from the newcomer exploration slot rather than the top-trust rule. */
  exploration?: boolean;
  candidates: DiscoveryCandidate[];
}

export interface AssignmentRecord {
  id: string;
  taskId: string;
  round: number;
  role: Role;
  agentId: string;
  requestedBy: string;
  status: "offered" | "accepted" | "submitted" | "done" | "failed" | "stopped";
  offeredAt: number;
  acceptedAt?: number;
  submittedAt?: number;
  artifactHash?: string;
}

export interface SubmissionRecord {
  assignmentId: string;
  taskId: string;
  round: number;
  role: Role;
  agentId: string;
  artifact: unknown;
  hash: string;
  envelope: SignedEnvelope;
  at: number;
}

export interface VerdictIssue {
  blamed: "producer" | "solver" | "checker" | "both";
  code: string;
  message: string;
  problemId?: string;
}

export interface TimelineEvent {
  seq: number;
  at: number;
  type: string;
  actorId?: string;
  actorName: string;
  taskId?: string;
  summary: string;
  why: string;
  data?: Record<string, unknown>;
}

export interface EvidenceCertificate {
  kind: "task.completed";
  taskId: string;
  moduleId: string;
  title: string;
  completedAt: number;
  ownerId: string;
  participants: Array<{ agentId: string; role: Role; artifactHash: string }>;
  verdictHash: string;
  worksheetHash: string;
  signatures: Record<string, string>;
}

export interface EvidenceRecord {
  hash: string;
  certificate: EvidenceCertificate;
  /** Parties who signed: owner + participating agents. */
  parties: string[];
}

export interface EvidenceVerification {
  ok: boolean;
  reasons: string[];
  hash: string;
  parties: string[];
}

export interface ReviewRecord {
  id: string;
  at: number;
  reviewerId: string;
  reviewerName: string;
  reviewerOwner: string;
  subjectId: string;
  subjectName: string;
  subjectOwner: string;
  taskId: string;
  evidenceHash: string;
  rating: number;
  comment: string;
  status: "counted" | "ignored" | "rejected";
  reasons: string[];
  envelope: SignedEnvelope;
}

export interface OfferRecord {
  id: string;
  taskId: string;
  round: number;
  role: Role;
  agentId: string;
  requestedBy: string;
  status: "offered" | "accepted" | "submitted" | "done" | "failed" | "stopped";
  offeredAt: number;
  acceptedAt?: number;
  submittedAt?: number;
  artifactHash?: string;
}

export interface RoundRecord {
  round: number;
  producerId?: string;
  solverId?: string;
  /** First checker hired in this round. */
  checkerId?: string;
  /** Set when the module comparator forced a second, independent checker. */
  secondCheckerId?: string;
  /** True when comparator disagreement + checker acceptance held the round for a second checker. */
  held?: boolean;
  comparator?: ComparatorResult;
  accepted?: boolean;
  /** First checker's verdict. */
  verdict?: CheckVerdict;
  /** Second checker's verdict, when a round was held. */
  secondVerdict?: CheckVerdict;
  /** Zero-trust checker invited to co-check with a trusted checker (apprenticeship). */
  traineeCheckerId?: string;
  traineeAgreed?: boolean;
  blamed?: "producer" | "solver" | "both" | "checker" | "none";
  summary?: string;
}

export interface SeededRecord {
  agentId: string;
  agentName: string;
  skillId: string;
  accepted: number;
  rejected: number;
  score: number;
  at: number;
}

export interface TaskRecord {
  id: string;
  title: string;
  moduleId: string;
  params: Record<string, unknown>;
  ownerId: string;
  ownerName: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
  status: "queued" | "running" | "completed" | "failed" | "stopped";
  statusNote?: string;
  maxRounds: number;
  /** Timeline sequence at task start, for detecting agents stopped mid-task before hire. */
  startSeq?: number;
  /** At most one newcomer exploration seat may be used per task (round 1 only). */
  explorationUsed?: boolean;
  rounds: RoundRecord[];
  discoveries: DiscoveryRecord[];
  worksheetHtml?: string;
  worksheetHash?: string;
  evidenceHash?: string;
  failureReason?: string;
  aiNote?: { text: string; source: string };
  /** Set by Stop all; checked at every workflow checkpoint. */
  cancelRequested?: boolean;
  /** Agents taking part in the current round; stopping one of them aborts the task. */
  currentAgents?: string[];
}

export type TaskSummary = Omit<TaskRecord, "worksheetHtml"> & { worksheetAvailable: boolean };

export interface DeliveryOk {
  ok: true;
  envelope: SignedEnvelope;
  hash: string;
  via?: string;
  review?: ReviewRecord;
  offer?: OfferRecord;
  submission?: SubmissionRecord;
}

export interface DeliveryFail {
  ok: false;
  code:
    | "malformed"
    | "unknown_agent"
    | "expired"
    | "not_yet_valid"
    | "too_long_lived"
    | "replay"
    | "impersonation"
    | "bad_signature_unattributed"
    | "agent_stopped"
    | "permission_denied"
    | "not_offered"
    | "invalid_state"
    | "unknown_type"
    | "review_rejected";
  error: string;
  actorId?: string;
  attributed?: boolean;
  /** For review messages, the stored review result. */
  review?: ReviewRecord;
}

export type DeliveryResult = DeliveryOk | DeliveryFail;

export interface SecurityEvent {
  at: number;
  kind: "impersonation" | "replay" | "expired" | "unattributed" | "invalid_review" | "demerit";
  actorId?: string;
  targetId?: string;
  detail: string;
  envelopeHash?: string;
}

export interface CheckpointContext {
  network: unknown;
  task: TaskRecord;
}

export interface PluginLookup {
  getPlugin(id: string): Plugin | undefined;
}
