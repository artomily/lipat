// Contracts: offers, signed acceptance, signed work submission, permission checks.
import { canonicalHash, type SignedEnvelope } from "./crypto.ts";
import { getPlugin } from "../plugins/index.ts";
import type { Network } from "./network.ts";
import type { AgentRecord, DeliveryResult, OfferRecord, SubmissionRecord, TaskRecord } from "./types.ts";

export function createOffer(net: Network, task: TaskRecord, round: number, role: OfferRecord["role"], agentId: string, requestedBy: string): OfferRecord {
  const offer: OfferRecord = {
    id: `off_${String(++net.offerSeq).padStart(3, "0")}_${Math.random().toString(36).slice(2, 5)}`,
    taskId: task.id,
    round,
    role,
    agentId,
    requestedBy,
    status: "offered",
    offeredAt: net.now(),
  };
  net.offers.set(offer.id, offer);
  task.currentAgents = [...new Set([...(task.currentAgents ?? []), agentId])];
  const agent = net.agents.get(agentId)!;
  net.log(
    "contract.offered",
    { id: requestedBy, name: net.actorName(requestedBy) },
    `${role} contract offered to ${agent.name} (round ${round})`,
    `Discovery ranked ${agent.name} first. The agent must sign contract.accept, and the network checks its permission again.`,
    task.id,
    { offerId: offer.id, role, agentId, requestedBy },
  );
  return offer;
}

export function hasSkill(agent: AgentRecord, skillId: string, minLevel: number): { ok: boolean; level: number | null } {
  const s = agent.skills.find((x) => x.id === skillId);
  return { ok: !!s && s.level >= minLevel, level: s?.level ?? null };
}

export function acceptContract(net: Network, agent: AgentRecord, envelope: SignedEnvelope, hash: string): DeliveryResult {
  const body = asRecord(envelope.body);
  const offer = body && typeof body.offerId === "string" ? net.offers.get(body.offerId) : undefined;
  if (!body || !offer) return { ok: false, code: "not_offered", error: "No matching contract offer." };
  if (offer.agentId !== agent.id) return { ok: false, code: "not_offered", error: "This offer belongs to another agent." };
  if (offer.status !== "offered") return { ok: false, code: "invalid_state", error: `Offer is already ${offer.status}.` };
  const task = net.tasks.get(offer.taskId);
  if (!task || task.status !== "running") return { ok: false, code: "invalid_state", error: "Task is not running." };
  const plugin = getPlugin(task.moduleId);
  if (!plugin) return { ok: false, code: "invalid_state", error: "Task module is missing." };
  const req = plugin.roles[offer.role];
  if (!agent.permissions.includes(req.permission)) {
    net.log(
      "permission.denied",
      { id: agent.id, name: agent.name },
      `Permission denied: ${agent.name} cannot accept ${offer.role}`,
      `The profile lacks ${req.permission}. Offers and submissions both enforce permissions.`,
      task.id,
      { agentId: agent.id, missing: req.permission, offerId: offer.id },
    );
    return { ok: false, code: "permission_denied", error: `Missing permission ${req.permission}.` };
  }
  const sk = hasSkill(agent, req.skill, req.minLevel);
  if (!sk.ok) return { ok: false, code: "permission_denied", error: `Missing skill ${req.skill} at level ${req.minLevel}.` };
  if (agent.busyTaskId && agent.busyTaskId !== task.id) return { ok: false, code: "invalid_state", error: "Agent is busy on another task." };
  offer.status = "accepted";
  offer.acceptedAt = net.now();
  agent.busyTaskId = task.id;
  task.currentAgents = [...new Set([...(task.currentAgents ?? []), agent.id])];
  net.log(
    "contract.accepted",
    { id: agent.id, name: agent.name },
    `${agent.name} accepted ${offer.role} contract for “${task.title}” (round ${offer.round})`,
    `Signed contract.accept. Network re-checked permission ${req.permission} and skill ${req.skill} (level ${sk.level}).`,
    task.id,
    { offerId: offer.id, role: offer.role, agentId: agent.id, round: offer.round, envelopeHash: hash },
  );
  return { ok: true, envelope, hash, offer };
}

export function submitWork(net: Network, agent: AgentRecord, envelope: SignedEnvelope, hash: string): DeliveryResult {
  const body = asRecord(envelope.body);
  const offer = body && typeof body.offerId === "string" ? net.offers.get(body.offerId) : undefined;
  if (!body || !offer) return { ok: false, code: "not_offered", error: "No matching contract." };
  if (offer.agentId !== agent.id) return { ok: false, code: "not_offered", error: "This contract belongs to another agent." };
  if (offer.status !== "accepted") return { ok: false, code: "invalid_state", error: `No accepted contract is open for this work (status ${offer.status}).` };
  const task = net.tasks.get(offer.taskId);
  if (!task || task.status !== "running") return { ok: false, code: "invalid_state", error: "Task is not running." };
  const plugin = getPlugin(task.moduleId);
  if (!plugin) return { ok: false, code: "invalid_state", error: "Task module is missing." };
  const req = plugin.roles[offer.role];
  if (!agent.permissions.includes(req.permission)) {
    net.log(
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
    at: net.now(),
  };
  offer.status = "submitted";
  offer.submittedAt = submission.at;
  offer.artifactHash = artifactHash;
  net.submissions.set(offer.id, submission);
  net.log(
    "work.submitted",
    { id: agent.id, name: agent.name },
    `${agent.name} submitted ${offer.role} work for round ${offer.round} · ${artifactHash.slice(0, 10)}`,
    `Signed work.submit. Permission ${req.permission} re-checked. The artifact hash is bound into the signed message.`,
    task.id,
    { offerId: offer.id, role: offer.role, agentId: agent.id, artifactHash, envelopeHash: hash },
  );
  return { ok: true, envelope, hash, submission };
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}
