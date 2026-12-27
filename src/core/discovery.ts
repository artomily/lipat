// Discovery: rank available agents by skill, permission, per-skill trust and
// availability. Every pick keeps its rationale and every losing candidate.
import { getPlugin } from "../plugins/index.ts";
import { createOffer, hasSkill } from "./contracts.ts";
import { PolicyError, StopError } from "./errors.ts";
import { TRAINEE_OWNER_CREDIT_CAP } from "./reviews.ts";
import type { Network } from "./network.ts";
import type { AgentRecord, DiscoveryCandidate, DiscoveryRecord, OfferRecord, Role, TaskRecord } from "./types.ts";

/** A rookie (unseeded, with fewer than this many task outcomes) can use a newcomer exploration slot. */
export const ROOKIE_TRIAL_LIMIT = 6;
/** Every 2nd normal hire for a role (indices 1, 3, 5, …) is reserved for a rookie when one is eligible. */
export const ROOKIE_SLOT_EVERY = 2;

export interface DiscoverInput {
  taskId: string;
  round: number;
  role: Role;
  requestedBy: string;
  exclude?: string[];
  /** Extra owner IDs to keep out, e.g. the first checker's owner when a second checker is called. */
  excludeOwners?: string[];
  /** Trainee co-checks only consider agents at or below this trust score (0 = zero-trust newcomers). */
  maxTrust?: number;
  /** Set by assignRole for every second normal hire: prefer an eligible rookie if there is one. */
  exploreSlot?: boolean;
  /** Fair trainee ordering: the candidate chosen by findTraineeChecker is pinned here. */
  preferAgentId?: string;
}

export interface AssignRoleInput {
  taskId: string;
  round: number;
  role: Role;
  requestedBy: string;
  exclude?: string[];
  excludeOwners?: string[];
  maxTrust?: number;
  preferAgentId?: string;
}

export function discover(net: Network, input: DiscoverInput): DiscoveryRecord {
  const task = net.tasks.get(input.taskId);
  if (!task) throw new PolicyError("Unknown task for discovery");
  const plugin = getPlugin(task.moduleId);
  if (!plugin) throw new PolicyError("Unknown plugin");
  const req = plugin.roles[input.role];
  const exclude = new Set(input.exclude ?? []);
  const excludeOwners = new Set(input.excludeOwners ?? []);
  const candidates: DiscoveryCandidate[] = [];

  for (const agent of net.agents.values()) {
    const trust = net.skillTrust(agent.id, req.skill);
    const sk = hasSkill(agent, req.skill, req.minLevel);
    const ownerTraineeCredit = net.traineeCreditByOwner.get(agent.ownerId) ?? 0;
    const reasons: string[] = [];
    if (exclude.has(agent.id)) reasons.push("excluded for this role (independence or earlier failed work)");
    else if (excludeOwners.has(agent.ownerId)) reasons.push("excluded: shares an owner with an agent already ruled out for this role");
    if (agent.stopped) reasons.push("stopped by human");
    if (agent.busyTaskId && agent.busyTaskId !== task.id) reasons.push(`busy on ${agent.busyTaskId}`);
    if (sk.level === null) reasons.push(`missing skill ${req.skill}`);
    else if (!sk.ok) reasons.push(`skill level ${sk.level} is below required ${req.minLevel}`);
    if (!agent.permissions.includes(req.permission)) reasons.push(`missing permission ${req.permission}`);
    if (input.maxTrust !== undefined && trust.score > input.maxTrust + 1e-12) reasons.push(`already has trust ${(trust.score * 100).toFixed(1)}%; this search is only for zero-trust trainees`);
    if (input.maxTrust !== undefined && (agent.traineeFailures ?? 0) > 0) reasons.push("barred from trainee co-checks after a failed co-check");
    if (input.maxTrust !== undefined && ownerTraineeCredit >= TRAINEE_OWNER_CREDIT_CAP - 1e-12) reasons.push("trainee owner credit quota already used");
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
  const taskOutcomes = (agentId: string) => net.workerOutcomeCounts.get(agentId) ?? 0;
  const isRookie = (agentId: string) => {
    const agent = net.agents.get(agentId);
    return !!agent && (agent.seededOutcomes ?? 0) === 0 && taskOutcomes(agentId) < ROOKIE_TRIAL_LIMIT;
  };

  let winner: DiscoveryCandidate | null = eligible[0] ?? null;
  let exploration = false;
  if (input.exploreSlot && eligible.length > 0) {
    // Newcomer exploration slot: only unseeded agents with fewer than ROOKIE_TRIAL_LIMIT task outcomes.
    // For the checker role, only rookies that already have positive trust (e.g. a trainee graduate);
    // zero-trust checkers are handled through the trainee co-check path instead.
    const rookies = eligible.filter((c) => isRookie(c.agentId) && (input.role !== "checker" || c.score > 1e-12));
    if (rookies.length > 0) {
      rookies.sort(
        (a, b) =>
          taskOutcomes(a.agentId) - taskOutcomes(b.agentId) ||
          b.score - a.score ||
          (b.skillLevel ?? 0) - (a.skillLevel ?? 0) ||
          a.name.localeCompare(b.name),
      );
      winner = rookies[0];
      exploration = true;
    }
  }
  if (input.preferAgentId) {
    const preferred = eligible.find((c) => c.agentId === input.preferAgentId);
    if (preferred) {
      winner = preferred;
      exploration = false;
    }
  }

  let reason: string;
  if (winner) {
    winner.selected = true;
    const losers = eligible.filter((c) => c.agentId !== winner!.agentId);
    winner.reasons = [
      `highest trust in ${req.skill} among eligible agents: ${(winner.score * 100).toFixed(1)}%`,
      `has skill ${req.skill} at level ${winner.skillLevel} (needs ${req.minLevel})`,
      `has permission ${req.permission}`,
      "is available and not stopped",
    ];
    if (exploration) {
      const n = taskOutcomes(winner.agentId);
      winner.reasons[0] = `chosen by the newcomer exploration slot (${n} prior task outcome${n === 1 ? "" : "s"}, under ${ROOKIE_TRIAL_LIMIT})`;
      for (const loser of losers) {
        loser.reasons = ["eligible; skipped for this newcomer exploration slot", `trust ${(loser.score * 100).toFixed(1)}%`];
      }
      reason =
        `Newcomer exploration slot: selected ${winner.name} for ${input.role} (trust ${(winner.score * 100).toFixed(1)}%, ${n} prior task outcome${n === 1 ? "" : "s"}). ` +
        (losers.length ? `Higher-trust candidates skipped this turn: ${losers.map((l) => `${l.name} (${(l.score * 100).toFixed(1)}%)`).join(", ")}.` : "No other agent was eligible.");
    } else {
      for (const loser of losers) {
        loser.reasons = ["eligible, but lower trust", `trust ${(loser.score * 100).toFixed(1)}% vs selected ${(winner.score * 100).toFixed(1)}%`];
      }
      if (input.maxTrust !== undefined) {
        winner.reasons[0] = "selected by fair trainee-slot order (owner without trainee credit first, fewest trials, oldest registration)";
      }
      const loserText = losers.length
        ? ` Beat ${losers.map((l) => `${l.name} (${(l.score * 100).toFixed(1)}%)`).join(", ")}.`
        : " No other agent was eligible.";
      reason =
        input.maxTrust !== undefined
          ? `Trainee co-check slot: selected ${winner.name} for checker (trust ${(winner.score * 100).toFixed(1)}%).`
          : `Selected ${winner.name} for ${input.role}: trust ${(winner.score * 100).toFixed(1)}% in ${req.skill}, level ${winner.skillLevel}, permission ${req.permission} present, available.${loserText}`;
    }
  } else {
    reason = `No eligible ${input.role}: every candidate was excluded, stopped, busy, below level, or missing ${req.permission}.`;
  }

  const record: DiscoveryRecord = {
    id: `dsc_${task.discoveries.length + 1}_${Math.random().toString(36).slice(2, 6)}`,
    at: net.now(),
    taskId: task.id,
    round: input.round,
    role: input.role,
    skill: req.skill,
    minLevel: req.minLevel,
    permission: req.permission,
    requestedBy: input.requestedBy,
    requestedByName: net.actorName(input.requestedBy),
    selected: winner?.agentId ?? null,
    selectedName: winner?.name ?? null,
    reason,
    exploration: exploration || undefined,
    candidates,
  };
  task.discoveries.push(record);
  const roleLabel = input.role === "producer" ? "Producer" : input.role === "solver" ? "Solver" : "Checker";
  net.log(
    "discovery.completed",
    { id: input.requestedBy, name: net.actorName(input.requestedBy) },
    `${roleLabel} search (round ${input.round}): ${record.reason}`,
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

function producerOfRound(net: Network, taskId: string, round: number): OfferRecord | undefined {
  return [...net.offers.values()].find((o) => o.taskId === taskId && o.round === round && o.role === "producer" && (o.status === "accepted" || o.status === "submitted"));
}

function solverOfRound(net: Network, taskId: string, round: number): OfferRecord | undefined {
  return [...net.offers.values()].find((o) => o.taskId === taskId && o.round === round && o.role === "solver" && (o.status === "accepted" || o.status === "submitted"));
}

/**
 * Hire one role through discovery and issue an offer.
 * The caller is enforced: only the owner hires the producer and checker, and
 * only the round's producer hires its solver. The checker is never picked by
 * the agents it checks, and same-owner agents are excluded for the checker.
 */
export function assignRole(net: Network, input: AssignRoleInput): { discovery: DiscoveryRecord; offer: OfferRecord | null } {
  const task = net.tasks.get(input.taskId);
  if (!task) throw new PolicyError("Unknown task");
  const exclude = new Set(input.exclude ?? []);
  const excludeOwners = new Set(input.excludeOwners ?? []);

  if (input.role === "producer") {
    if (input.requestedBy !== task.ownerId) throw new PolicyError("Only the task owner can hire the producer.");
  } else if (input.role === "solver") {
    const producer = producerOfRound(net, task.id, input.round);
    if (!producer) throw new PolicyError("Hire the producer before the solver.");
    if (producer.agentId !== input.requestedBy) throw new PolicyError("Only the round's producer agent can hire its solver.");
    exclude.add(producer.agentId);
  } else {
    if (input.requestedBy !== task.ownerId) throw new PolicyError("Only the task owner can hire the checker; the checked agents may not choose their checker.");
    const producer = producerOfRound(net, task.id, input.round);
    const solver = solverOfRound(net, task.id, input.round);
    if (!producer || !solver) throw new PolicyError("Hire the producer and solver before the checker.");
    exclude.add(producer.agentId);
    exclude.add(solver.agentId);
    excludeOwners.add(net.agents.get(producer.agentId)!.ownerId);
    excludeOwners.add(net.agents.get(solver.agentId)!.ownerId);
    for (const agent of net.agents.values()) {
      if (excludeOwners.has(agent.ownerId)) exclude.add(agent.id);
    }
  }

  // Every 2nd normal hire per role (indices 1, 3, 5, …) is reserved for a rookie
  // when an eligible unseeded newcomer exists. Trainee searches (maxTrust set) do not count.
  const hireIndex = net.roleHireCounts.get(input.role) ?? 0;
  let exploreSlot = false;
  if (input.maxTrust === undefined) {
    net.roleHireCounts.set(input.role, hireIndex + 1);
    exploreSlot = hireIndex % ROOKIE_SLOT_EVERY === ROOKIE_SLOT_EVERY - 1;
  }

  const discovery = discover(net, {
    taskId: task.id,
    round: input.round,
    role: input.role,
    requestedBy: input.requestedBy,
    exclude: [...exclude],
    excludeOwners: [...excludeOwners],
    maxTrust: input.maxTrust,
    exploreSlot,
    preferAgentId: input.preferAgentId,
  });
  const stoppedOnly = (c: DiscoveryCandidate) => c.reasons.length === 1 && c.reasons[0] === "stopped by human";
  const startSeq = task.startSeq ?? Number.MAX_SAFE_INTEGER;

  // Human control: an agent stopped DURING this task (before being hired) halts the
  // task instead of silently falling through to a lower-trust candidate.
  const stoppedTop = discovery.candidates
    .filter((c) => stoppedOnly(c) && (net.agents.get(c.agentId)?.stoppedSeq ?? 0) > startSeq)
    .sort((a, b) => b.score - a.score || (b.skillLevel ?? 0) - (a.skillLevel ?? 0) || a.name.localeCompare(b.name));
  const selectedScore = discovery.selected ? discovery.candidates.find((c) => c.agentId === discovery.selected)?.score ?? 0 : -1;

  if (!discovery.selected) {
    const stopped = discovery.candidates.filter(stoppedOnly);
    if (stopped.length > 0) {
      const names = stopped.map((c) => c.name).join(", ");
      throw new StopError(`Stopped by human: no ${input.role} is available because ${names} ${stopped.length === 1 ? "is" : "are"} stopped.`, "agent");
    }
    return { discovery, offer: null };
  }
  if (stoppedTop.length > 0 && stoppedTop[0].score >= selectedScore) {
    throw new StopError(`Stopped by human: ${stoppedTop[0].name} was stopped before being hired for ${input.role}; the task halts instead of falling back to a lower-trust candidate.`, "agent");
  }
  const offer = createOffer(net, task, input.round, input.role, discovery.selected, input.requestedBy);
  return { discovery, offer };
}

/** Is there a zero-trust checker eligible to co-check with a trusted checker? */
export function findTraineeChecker(net: Network, task: TaskRecord, round: number, exclude: string[], excludeOwners: string[]): AgentRecord | null {
  const plugin = getPlugin(task.moduleId);
  if (!plugin) return null;
  const req = plugin.roles.checker;
  const ex = new Set(exclude);
  const exOwners = new Set(excludeOwners);
  const registrationIndex = new Map([...net.agents.values()].map((a, i) => [a.id, i] as const));
  const candidates = [...net.agents.values()].filter((agent) => {
    if (ex.has(agent.id) || exOwners.has(agent.ownerId)) return false;
    if (agent.stopped) return false;
    if ((agent.traineeFailures ?? 0) > 0) return false;
    if (agent.busyTaskId && agent.busyTaskId !== task.id) return false;
    if (!hasSkill(agent, req.skill, req.minLevel).ok) return false;
    if (!agent.permissions.includes(req.permission)) return false;
    if ((net.traineeCreditByOwner.get(agent.ownerId) ?? 0) >= TRAINEE_OWNER_CREDIT_CAP - 1e-12) return false;
    return net.skillTrust(agent.id, req.skill).score <= 1e-12;
  });
  // Fair trainee slot: owners with no trainee credit yet go first, then fewest prior
  // trainee trials, then oldest registration. A trainee mill cannot burn another owner's
  // quota; each trainee owner has its own 0.25 credit cap.
  candidates.sort((a, b) => {
    const aHas = (net.traineeCreditByOwner.get(a.ownerId) ?? 0) > 1e-12 ? 1 : 0;
    const bHas = (net.traineeCreditByOwner.get(b.ownerId) ?? 0) > 1e-12 ? 1 : 0;
    if (aHas !== bHas) return aHas - bHas;
    const aCredit = net.traineeCreditByOwner.get(a.ownerId) ?? 0;
    const bCredit = net.traineeCreditByOwner.get(b.ownerId) ?? 0;
    if (Math.abs(aCredit - bCredit) > 1e-12) return aCredit - bCredit;
    const aTrials = net.traineeTrials.get(a.id) ?? 0;
    const bTrials = net.traineeTrials.get(b.id) ?? 0;
    if (aTrials !== bTrials) return aTrials - bTrials;
    return (registrationIndex.get(a.id) ?? 0) - (registrationIndex.get(b.id) ?? 0);
  });
  void round;
  return candidates[0] ?? null;
}
