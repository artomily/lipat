// Generic task workflow: discover → sign contract → submit work → independent check.
// Core rules (all domain-agnostic; the core never does math or reads inside artifacts):
//  1. Hold rule: module comparator says producer and solver disagree while a checker
//     accepts → hold the round and call a second checker from another owner.
//  2. Trust-bounded credit: credit = checker prior trust × team discount × same-task-
//     giver discount × worker-history discount. A zero-trust checker gives zero credit.
//     First-time workers are capped by their checker owner's vouch budget.
//  3. Apprenticeship: a zero-trust checker may co-check with a trusted checker and
//     agree. Trainee credit is small and capped per trainee owner and checker owner.
//  4. Fault isolation: writer/solver/checker errors become a rejected round and a retry;
//     trainee errors never stop the task and bar that trainee from future co-checks.
import { makeTeacherNote, modeFromEnv } from "../ai.ts";
import { canonicalHash, signObject } from "./crypto.ts";
import { findTraineeChecker } from "./discovery.ts";
import { observeThenable } from "./plain.ts";
import { Network, PolicyError, StopError, TaskFailure } from "./network.ts";
import {
  NEWCOMER_WORKER_CREDIT_CAP,
  TRAINEE_CREDIT_FACTOR,
  TRAINEE_OWNER_CREDIT_CAP,
  commitCreditUse,
  previewCredit,
} from "./reviews.ts";
import { getPlugin } from "../plugins/index.ts";
import type { CheckVerdict, ComparatorResult, Plugin } from "../plugins/types.ts";
import type {
  AgentRecord,
  EvidenceCertificate,
  OfferRecord,
  Role,
  RoundRecord,
  SkillTrust,
  SubmissionRecord,
  TaskRecord,
} from "./types.ts";

export interface NewTaskInput {
  title: string;
  moduleId: string;
  params?: Record<string, unknown>;
  ownerId: string;
  maxRounds?: number;
}

interface CheckerRun {
  agent: AgentRecord;
  offer: OfferRecord;
  sub: SubmissionRecord;
  verdict: CheckVerdict;
  /** Trust in the checker's skill before this task started. Bounds credit. */
  trustBefore: number;
}

interface TraineeRun {
  agent: AgentRecord;
  offer: OfferRecord;
  sub: SubmissionRecord;
  verdict: CheckVerdict;
  agreed: boolean;
  mentorTrustBefore: number;
}

/** A checker needs at least this much prior trust to mentor a zero-trust trainee. */
const MENTOR_MIN_TRUST = 0.5;

class RoleFault extends Error {
  role: Role;
  agent: AgentRecord;
  offer: OfferRecord;
  round: number;
  reason: string;

  constructor(role: Role, agent: AgentRecord, offer: OfferRecord, round: number, reason: string) {
    super(reason);
    this.name = "RoleFault";
    this.role = role;
    this.agent = agent;
    this.offer = offer;
    this.round = round;
    this.reason = reason;
  }
}

function validVerdict(v: unknown): v is CheckVerdict {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return typeof r.accepted === "boolean" && typeof r.summary === "string" && Array.isArray(r.issues);
}

function validComparator(v: unknown): v is ComparatorResult {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return typeof r.agree === "boolean" && typeof r.summary === "string";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function capLabel(role: Role): string {
  return role === "producer" ? "Writer" : role === "solver" ? "Solver" : "Checker";
}

export class Orchestrator {
  network: Network;

  constructor(network: Network) {
    this.network = network;
  }

  /** Create a task and run it asynchronously; the caller polls network state. */
  startTask(input: NewTaskInput): TaskRecord {
    const task = this.network.createTask(input);
    void this.runTask(task.id);
    return task;
  }

  async runTask(taskId: string): Promise<TaskRecord> {
    const net = this.network;
    const task = net.tasks.get(taskId);
    if (!task) throw new PolicyError("Unknown task");
    const plugin = getPlugin(task.moduleId);
    if (!plugin) throw new PolicyError("Unknown plugin");

    task.status = "running";
    task.startedAt = net.now();
    task.cancelRequested = false;
    net.log(
      "task.started",
      { id: task.ownerId, name: task.ownerName },
      `Task started: “${task.title}”`,
      `Workflow: producer → independent solver (no answer key) → independent checker. Up to ${task.maxRounds} rounds. Each step is signed and checked at a stop checkpoint.`,
      task.id,
      { taskId: task.id, moduleId: task.moduleId, params: task.params },
    );
    task.startSeq = net.seq;

    const failedProducers = new Set<string>();
    const failedSolvers = new Set<string>();
    const failedCheckers = new Set<string>();

    try {
      for (let round = 1; round <= task.maxRounds; round++) {
        task.currentAgents = [];
        const roundRec: RoundRecord = { round };
        task.rounds.push(roundRec);

        try {
          // ------------------------------------------------------- producer
          await net.checkpoint(task, "producer.search");
          const pPick = net.assignRole({ taskId: task.id, round, role: "producer", requestedBy: task.ownerId, exclude: [...failedProducers] });
          if (!pPick.offer) throw new TaskFailure(`No eligible producer: ${pPick.discovery.reason}`);
          const pOffer = pPick.offer;
          const producer = net.agents.get(pOffer.agentId)!;
          roundRec.producerId = producer.id;

          await net.checkpoint(task, "producer.contract");
          this.roleStep("producer", producer, pOffer, round, () => this.accept(producer, pOffer));

          await net.checkpoint(task, "producer.work");
          const authored = this.roleStep("producer", producer, pOffer, round, () =>
            this.callBehavior(
              producer,
              () => plugin.produce({ taskId: task.id, params: task.params, agentId: producer.id }),
              (honest) => producer.behavior?.produce?.({ taskId: task.id, params: task.params, agentId: producer.id, honest }),
            ),
          );
          const pSub = this.roleStep("producer", producer, pOffer, round, () => this.submit(producer, pOffer, { artifact: authored }));
          // Every later step reads the frozen plain snapshot stored at the signing boundary, never the caller's live object.
          const signedAuthored = pSub.artifact;
          // Validate the producer's artifact BEFORE the solver or checker sees it.
          // A malformed/unsupported artifact is a producer fault, never the honest solver's.
          if (plugin.validateAuthored) {
            const authoredErrors = this.roleStep("producer", producer, pOffer, round, () => plugin.validateAuthored!(signedAuthored));
            if (!Array.isArray(authoredErrors)) {
              throw new RoleFault("producer", producer, pOffer, round, "Task module returned malformed authored-artifact validation.");
            }
            if (authoredErrors.length > 0) {
              throw new RoleFault("producer", producer, pOffer, round, `Invalid authored artifact: ${authoredErrors.slice(0, 3).join("; ")}`);
            }
          }

          // --------------------------------------------------------- solver
          await net.checkpoint(task, "solver.search");
          const sPick = net.assignRole({ taskId: task.id, round, role: "solver", requestedBy: producer.id, exclude: [...failedSolvers] });
          if (!sPick.offer) throw new TaskFailure(`No eligible solver: ${sPick.discovery.reason}`);
          const sOffer = sPick.offer;
          const solver = net.agents.get(sOffer.agentId)!;
          roundRec.solverId = solver.id;

          await net.checkpoint(task, "solver.contract");
          this.roleStep("solver", solver, sOffer, round, () => this.accept(solver, sOffer));

          await net.checkpoint(task, "solver.work");
          // The solver only ever receives the public view. Answers stay with the producer and checker.
          const publicView = this.roleStep("producer", producer, pOffer, round, () => plugin.publicView(signedAuthored));
          const rawSolution = this.roleStep("solver", solver, sOffer, round, () =>
            this.callBehavior(
              solver,
              () => plugin.solve({ publicView, params: task.params }),
              (honest) => solver.behavior?.solve?.({ taskId: task.id, params: task.params, publicView, agentId: solver.id, honest }),
            ),
          );
          const sSub = this.roleStep("solver", solver, sOffer, round, () => this.submit(solver, sOffer, { artifact: rawSolution }));
          const signedSolution = sSub.artifact;

          // Module comparator: do producer and solver say the same thing? Core reads only `agree`.
          const comparator = this.roleStep("solver", solver, sOffer, round, () => plugin.compare({ authored: signedAuthored, solution: signedSolution, params: task.params }));
          if (!validComparator(comparator)) throw new RoleFault("solver", solver, sOffer, round, "Task module returned a malformed comparator result.");
          roundRec.comparator = comparator;

          // ------------------------------------------- first checker
          await net.checkpoint(task, "checker.search");
          const cPick = net.assignRole({
            taskId: task.id,
            round,
            role: "checker",
            requestedBy: task.ownerId,
            exclude: [...failedCheckers],
          });
          if (!cPick.offer) throw new TaskFailure(`No eligible checker: ${cPick.discovery.reason}`);
          const cOffer = cPick.offer;
          const checker = net.agents.get(cOffer.agentId)!;
          roundRec.checkerId = checker.id;
          const checkerSkill = plugin.roles.checker.skill;
          const firstCheckerTrustBefore = net.score(checker.id, checkerSkill);

          await net.checkpoint(task, "checker.contract");
          this.roleStep("checker", checker, cOffer, round, () => this.accept(checker, cOffer));

          await net.checkpoint(task, "checker.work");
          const verdict = this.roleStep("checker", checker, cOffer, round, () => this.askChecker(plugin, checker, task, signedAuthored, signedSolution));
          const cSub = this.roleStep("checker", checker, cOffer, round, () => this.submit(checker, cOffer, { artifact: verdict }));
          const firstVerdict = this.roleStep("checker", checker, cOffer, round, () => this.signedVerdict(cSub));
          roundRec.verdict = firstVerdict;
          roundRec.summary = firstVerdict.summary;
          net.log(
            "check.completed",
            { id: checker.id, name: checker.name },
            `Checker ${checker.name} ${firstVerdict.accepted ? "accepted" : "rejected"} round ${round}: ${firstVerdict.summary}`,
            firstVerdict.accepted
              ? "The signed verdict says all problems and answers are correct, unique and at the requested difficulty."
              : "The signed verdict lists problems to fix. Fault is assigned from the verdict issues; failed agents are replaced and try again.",
            task.id,
            { round, checkerId: checker.id, accepted: firstVerdict.accepted, issues: firstVerdict.issues },
          );

          // --------------------------------- comparator and hold rule
          const firstCheckerRun: CheckerRun = { agent: checker, offer: cOffer, sub: cSub, verdict: firstVerdict, trustBefore: firstCheckerTrustBefore };
          let decidingChecker: CheckerRun = firstCheckerRun;
          let secondCheckerRun: CheckerRun | undefined;
          let traineeRun: TraineeRun | undefined;

          if (firstVerdict.accepted && comparator.agree) {
            net.log(
              "comparator.agreed",
              { name: "Network" },
              `Module comparator agrees: ${comparator.summary}`,
              "A cheap consistency cross-check. It does not prove correctness; the independent checker still decides that.",
              task.id,
              { round, agree: true, summary: comparator.summary },
            );
          } else if (!firstVerdict.accepted && !comparator.agree) {
            net.log(
              "comparator.disagreed",
              { name: "Network" },
              `Module comparator found a difference: ${comparator.summary}`,
              "Because the checker rejected the round, normal fault handling continues. A second checker is only called when a checker accepts results that the comparator says disagree.",
              task.id,
              { round, agree: false, summary: comparator.summary },
            );
          }

          if (firstVerdict.accepted && !comparator.agree) {
            // CORE RULE 1: hold the round, call a second checker from another owner.
            roundRec.held = true;
            net.log(
              "task.held",
              { name: "Network" },
              `Round ${round} held: the module comparator says producer and solver differ, but ${checker.name} accepted. Calling a second checker from another owner.`,
              `Core rule: when producer and solver results disagree while a checker accepts, the round is held for a second independent checker. Comparator: ${comparator.summary}`,
              task.id,
              { round, firstCheckerId: checker.id, comparator: { agree: false, summary: comparator.summary } },
            );

            await net.checkpoint(task, "checker2.search");
            const c2Pick = net.assignRole({
              taskId: task.id,
              round,
              role: "checker",
              requestedBy: task.ownerId,
              exclude: [...failedCheckers, checker.id],
              excludeOwners: [checker.ownerId],
            });
            if (!c2Pick.offer) throw new TaskFailure(`Round held, but no second checker from another owner is eligible: ${c2Pick.discovery.reason}`);
            const c2Offer = c2Pick.offer;
            const checker2 = net.agents.get(c2Offer.agentId)!;
            roundRec.secondCheckerId = checker2.id;
            const secondCheckerTrustBefore = net.score(checker2.id, checkerSkill);

            await net.checkpoint(task, "checker2.contract");
            this.roleStep("checker", checker2, c2Offer, round, () => this.accept(checker2, c2Offer));

            await net.checkpoint(task, "checker2.work");
            const verdict2 = this.roleStep("checker", checker2, c2Offer, round, () => this.askChecker(plugin, checker2, task, signedAuthored, signedSolution));
            const c2Sub = this.roleStep("checker", checker2, c2Offer, round, () => this.submit(checker2, c2Offer, { artifact: verdict2 }));
            const secondVerdict = this.roleStep("checker", checker2, c2Offer, round, () => this.signedVerdict(c2Sub));
            roundRec.secondVerdict = secondVerdict;

            secondCheckerRun = { agent: checker2, offer: c2Offer, sub: c2Sub, verdict: secondVerdict, trustBefore: secondCheckerTrustBefore };
            decidingChecker = secondCheckerRun;
            roundRec.summary = secondVerdict.summary;
            net.log(
              "check.completed",
              { id: checker2.id, name: checker2.name },
              `Second checker ${checker2.name} ${secondVerdict.accepted ? "accepted" : "rejected"} held round ${round}: ${secondVerdict.summary}`,
              "This is the deciding verdict after a comparator disagreement. A rejection means the first checker's acceptance was wrong; an acceptance means two independent checkers approved the work.",
              task.id,
              { round, checkerId: checker2.id, secondChecker: true, accepted: secondVerdict.accepted, issues: secondVerdict.issues },
            );
          }

          const finalVerdict = decidingChecker.verdict;
          roundRec.accepted = finalVerdict.accepted;
          if (finalVerdict.accepted) {
            roundRec.blamed = "none";
            if (roundRec.held) {
              net.log(
                "task.held_resolved",
                { name: "Network" },
                `Hold resolved: both independent checkers accepted round ${round}`,
                "The first checker's acceptance was confirmed by a second checker from another owner. Two independent approvals are required when the module comparator reports a difference.",
                task.id,
                { round, firstCheckerId: checker.id, secondCheckerId: secondCheckerRun!.agent.id },
              );
            } else {
              // CORE RULE 3: a zero-trust trainee may co-check with the trusted checker.
              // Trainee failures are isolated inside coCheckTrainee and never abort the task.
              traineeRun = await this.coCheckTrainee(task, round, roundRec, plugin, {
                producer,
                solver,
                mentor: firstCheckerRun,
                authored: signedAuthored,
                solution: signedSolution,
                failedCheckers,
              });
            }
            await this.finalize(task, plugin, roundRec, {
              producer,
              solver,
              checkers: secondCheckerRun ? [firstCheckerRun, secondCheckerRun] : [firstCheckerRun],
              trainee: traineeRun,
              pOffer,
              sOffer,
              pSub,
              sSub,
              authored: signedAuthored,
              solution: signedSolution,
            });
            return task;
          }

          // ----------------------------------------------------- assign fault
          const blames = new Set(finalVerdict.issues.map((i) => i.blamed));
          let blamed: "producer" | "solver" | "both" | "checker" | "none";
          if (blames.has("both") || (blames.has("producer") && blames.has("solver"))) blamed = "both";
          else if (blames.has("producer")) blamed = "producer";
          else if (blames.has("solver")) blamed = "solver";
          else if (blames.has("checker") || blames.size === 0) blamed = "checker";
          else blamed = "none";
          roundRec.blamed = blamed;

          this.applyRejection({
            task,
            plugin,
            roundRec,
            blamed,
            producer,
            solver,
            firstChecker: firstCheckerRun.agent,
            firstCheckerTrustBefore,
            finalChecker: decidingChecker.agent,
            finalCheckerTrustBefore: decidingChecker.trustBefore,
            held: !!roundRec.held,
            pOffer,
            sOffer,
            cOffer,
            finalOffer: decidingChecker.offer,
            finalVerdict,
            failedProducers,
            failedSolvers,
            failedCheckers,
          });
          net.releaseTaskAgents(task.id);
        } catch (error) {
          if (error instanceof RoleFault) {
            this.handleRoleFault(task, plugin, roundRec, error, failedProducers, failedSolvers, failedCheckers);
            net.releaseTaskAgents(task.id);
            continue;
          }
          throw error;
        }
      }

      throw new TaskFailure(`No accepted result after ${task.maxRounds} rounds.`);
    } catch (error) {
      if (error instanceof StopError) {
        task.status = "stopped";
        task.statusNote = error.message;
        task.finishedAt = net.now();
        for (const offer of net.offers.values()) {
          if (offer.taskId === task.id && (offer.status === "offered" || offer.status === "accepted")) offer.status = "stopped";
        }
        net.log(
          "task.stopped",
          { name: "Human control" },
          `Task stopped: ${error.message}`,
          "Human stop takes effect at the next checkpoint. No further work is accepted, and unfinished work earns no verified outcome.",
          task.id,
          { taskId: task.id, reason: error.message },
        );
      } else if (error instanceof TaskFailure || error instanceof PolicyError) {
        task.status = "failed";
        task.failureReason = error.message;
        task.finishedAt = net.now();
        task.worksheetHtml = undefined;
        task.worksheetHash = undefined;
        task.evidenceHash = undefined;
        net.log(
          "task.failed",
          { name: "Network" },
          `Task failed: ${error.message}`,
          "The workflow could not find a valid path to an accepted result within its limits.",
          task.id,
          { taskId: task.id, reason: error.message },
        );
      } else {
        task.status = "failed";
        const message = errorMessage(error);
        task.failureReason = `Unexpected workflow error: ${message}`;
        task.finishedAt = net.now();
        task.worksheetHtml = undefined;
        task.worksheetHash = undefined;
        task.evidenceHash = undefined;
        net.log(
          "task.failed",
          { name: "Network" },
          `Task failed unexpectedly: ${message}`,
          "An internal workflow error stopped the run. No verified outcome was recorded for the unfinished round.",
          task.id,
        );
      }
      net.releaseTaskAgents(task.id);
      return task;
    }
  }

  /** Run one agent step. Any error or async/hanging response becomes an isolated RoleFault. */
  private roleStep<T>(role: Role, agent: AgentRecord, offer: OfferRecord, round: number, fn: () => T): T {
    try {
      const value = fn();
      const task = this.network.tasks.get(offer.taskId);
      // Attach a rejection handler in this same tick, even though the value is treated as a timeout failure.
      if (observeThenable(value, (reason) => this.noteLateAsyncRejection(task, agent, role, reason))) {
        throw new Error("timeout: async or hanging response is not supported");
      }
      return value;
    } catch (error) {
      if (error instanceof StopError) throw error;
      if (error instanceof RoleFault) throw error;
      throw new RoleFault(role, agent, offer, round, errorMessage(error));
    }
  }

  /** Record a rejection from a Promise/thenable that an agent returned. Never throws. */
  private noteLateAsyncRejection(task: TaskRecord | undefined, agent: AgentRecord, role: Role, reason: unknown): void {
    const message = reason instanceof Error ? reason.message : String(reason);
    const short = message.length > 180 ? `${message.slice(0, 177)}…` : message;
    this.network.log(
      "agent.async_rejection",
      { id: agent.id, name: agent.name },
      `Caught async rejection from ${capLabel(role)} ${agent.name}: ${short}`,
      "The call-site boundary attached this rejection handler in the same tick as the Promise was returned, so it can never become an unhandled rejection. The async response was already treated as a timeout-style failure for this role; the process and network stay up.",
      task?.id,
      { taskId: task?.id, role, agentId: agent.id, error: short },
    );
  }

  /** CORE RULE 4: isolate a writer/solver/checker error, penalise once, exclude and retry next round. */
  private handleRoleFault(
    task: TaskRecord,
    plugin: Plugin,
    roundRec: RoundRecord,
    fault: RoleFault,
    failedProducers: Set<string>,
    failedSolvers: Set<string>,
    failedCheckers: Set<string>,
  ): void {
    const net = this.network;
    const { role, agent, round, reason } = fault;
    const message = reason.length > 180 ? `${reason.slice(0, 177)}…` : reason;
    if (role === "producer") failedProducers.add(agent.id);
    else if (role === "solver") failedSolvers.add(agent.id);
    else failedCheckers.add(agent.id);

    roundRec.accepted = false;
    roundRec.blamed = role;
    roundRec.summary = `${capLabel(role)} error: ${message}`;
    for (const offer of net.offers.values()) {
      if (offer.taskId === task.id && offer.round === round && (offer.status === "offered" || offer.status === "accepted" || offer.status === "submitted")) {
        offer.status = "failed";
      }
    }
    const skillId = plugin.roles[role].skill;
    net.recordOutcome(agent.id, skillId, false, {
      taskId: task.id,
      reason: `${role} agent error (round ${round})`,
      credit: 0,
      eventSummary: `${capLabel(role)} ${agent.name} errored in round ${round}: rejected outcome · credit 0.000`,
      creditNote:
        "Agent error: no credit, one demerit point, and the agent is excluded from the next search. The task retries with a replacement in the next round. The network and other agents keep running.",
    });
    net.addDemerit(agent.id, 1, `${capLabel(role)} agent error: ${message}`, task.id);
    net.log(
      "agent.role_failed",
      { id: agent.id, name: agent.name },
      `${capLabel(role)} ${agent.name} failed in round ${round}: ${message}`,
      "Agent error isolated: no credit, 1 demerit, excluded from the next search, and the task retries in the next round. The network and other agents keep running.",
      task.id,
      { round, role, agentId: agent.id, error: message },
    );
  }

  private callBehavior<T>(agent: AgentRecord, honest: () => T, malicious: (honest: () => T) => T | undefined): T {
    const value = agent.behavior ? malicious(honest) : undefined;
    return value === undefined ? honest() : value;
  }

  private askChecker(plugin: Plugin, checker: AgentRecord, task: TaskRecord, authored: unknown, solution: unknown): CheckVerdict {
    const verdict = this.callBehavior(
      checker,
      () => plugin.check({ authored, solution, params: task.params }),
      (honest) => checker.behavior?.check?.({ taskId: task.id, params: task.params, authored, solution, agentId: checker.id, honest }),
    );
    // Applies to the main checker, second checker and trainee alike: handle a returned Promise in this tick.
    if (observeThenable(verdict, (reason) => this.noteLateAsyncRejection(task, checker, "checker", reason))) {
      throw new TaskFailure("Checker timeout: async or hanging response is not supported.");
    }
    if (!validVerdict(verdict)) throw new TaskFailure("Checker produced a malformed verdict.");
    return verdict;
  }

  private signedVerdict(sub: SubmissionRecord): CheckVerdict {
    const v = sub.artifact;
    if (!validVerdict(v)) throw new TaskFailure("Checker submitted a malformed verdict.");
    return v;
  }

  private accept(agent: AgentRecord, offer: OfferRecord): void {
    const res = this.network.send(agent.id, "contract.accept", { offerId: offer.id });
    if (!res.ok) {
      if (res.code === "agent_stopped") throw new StopError(res.error, "agent");
      throw new TaskFailure(`${agent.name} could not accept the ${offer.role} contract: ${res.error}`);
    }
    if (!res.offer || res.offer.status !== "accepted") throw new TaskFailure("Contract was not recorded as accepted.");
  }

  private submit(agent: AgentRecord, offer: OfferRecord, body: { artifact: unknown }): SubmissionRecord {
    const res = this.network.send(agent.id, "work.submit", { offerId: offer.id, artifact: body.artifact });
    if (!res.ok) {
      if (res.code === "agent_stopped") throw new StopError(res.error, "agent");
      throw new TaskFailure(`${agent.name} could not submit ${offer.role} work: ${res.error}`);
    }
    if (!res.submission) throw new TaskFailure("Submission was not stored.");
    return res.submission;
  }

  private closeOffer(offer: OfferRecord, status: "done" | "failed"): void {
    offer.status = status;
  }

  /**
   * CORE RULE 2 + 3: credit an outcome with all discounts and caps.
   *  raw = checker prior trust × team × task-giver × worker-history discounts.
   *  first accepted outcome of a worker (even after rejections): capped per worker at 0.50.
   *  trainee: × TRAINEE_CREDIT_FACTOR, capped by that trainee owner's 0.25 quota.
   */
  private recordCreditedOutcome(
    net: Network,
    workerId: string,
    skillId: string,
    accepted: boolean,
    ctx: {
      taskId: string;
      taskOwnerId: string;
      team: string[];
      checkerTrustBefore: number;
      reason: string;
      vouchOwnerId: string;
      kind?: "work" | "trainee";
      traineeOwnerId?: string;
    },
  ): SkillTrust {
    const decision = previewCredit(net, {
      workerId,
      checkerTrustBefore: ctx.checkerTrustBefore,
      team: ctx.team,
      taskOwnerId: ctx.taskOwnerId,
    });
    const prior = net.skillTrust(workerId, skillId);
    // Cap on the first ACCEPTED outcome. A rejected outcome first does not lift the cap (fixes vouch-bypass).
    const firstAccepted = prior.accepted === 0;
    let credit = decision.credit;
    let note: string;

    if (decision.checkerFactor <= 1e-12) {
      note = `No prior trust in the checker, so this ${accepted ? "accepted" : "rejected"} outcome earns zero credit. It is kept as raw history only.`;
    } else {
      note = `Credit ${credit.toFixed(3)} = checker prior trust ${decision.checkerFactor.toFixed(3)} × team discount ${decision.teamFactor.toFixed(3)} × same-task-giver discount ${decision.ownerFactor.toFixed(3)} × worker-history discount ${decision.historyFactor.toFixed(3)}.`;
      if (accepted && credit > 0 && ctx.kind === "trainee") {
        const traineeOwner = ctx.traineeOwnerId ?? ctx.vouchOwnerId;
        const traineeUsed = net.traineeCreditByOwner.get(traineeOwner) ?? 0;
        const traineeRemain = Math.max(0, TRAINEE_OWNER_CREDIT_CAP - traineeUsed);
        const beforeCap = Math.round(credit * TRAINEE_CREDIT_FACTOR * 10000) / 10000;
        credit = Math.round(Math.min(beforeCap, traineeRemain) * 10000) / 10000;
        note += ` Trainee factor ${TRAINEE_CREDIT_FACTOR.toFixed(2)} and per-owner quota applied: ${beforeCap.toFixed(3)} → ${credit.toFixed(3)} (trainee owner remaining ${traineeRemain.toFixed(3)} of ${TRAINEE_OWNER_CREDIT_CAP.toFixed(2)}). Other owners' quotas are untouched.`;
        if (credit > 0) net.traineeCreditByOwner.set(traineeOwner, traineeUsed + credit);
      } else if (accepted && credit > 0 && firstAccepted) {
        // Per-worker newcomer cap: fair to every newcomer and cannot be burned by someone else.
        const beforeCap = credit;
        credit = Math.round(Math.min(credit, NEWCOMER_WORKER_CREDIT_CAP) * 10000) / 10000;
        if (credit < beforeCap) note += ` First accepted outcome capped per worker at ${NEWCOMER_WORKER_CREDIT_CAP.toFixed(2)}: ${beforeCap.toFixed(3)} → ${credit.toFixed(3)}.`;
      }
    }

    const trust = net.recordOutcome(workerId, skillId, accepted, {
      taskId: ctx.taskId,
      reason: ctx.reason,
      credit,
      creditNote: note,
    });
    commitCreditUse(net, decision);
    return trust;
  }

  /**
   * CORE RULE 3: co-check a zero-trust trainee with a trusted mentor.
   * Every failure (throw, malformed verdict, async/timeout) is isolated here:
   * the task keeps going, the trainee gets no credit, one demerit, and is barred
   * from future trainee co-checks.
   */
  private async coCheckTrainee(
    task: TaskRecord,
    round: number,
    roundRec: RoundRecord,
    plugin: Plugin,
    ctx: {
      producer: AgentRecord;
      solver: AgentRecord;
      mentor: CheckerRun;
      authored: unknown;
      solution: unknown;
      failedCheckers: Set<string>;
    },
  ): Promise<TraineeRun | undefined> {
    const net = this.network;
    const { producer, solver, mentor, authored, solution, failedCheckers } = ctx;
    if (mentor.trustBefore < MENTOR_MIN_TRUST) return undefined;
    const exclude = [...failedCheckers, mentor.agent.id, producer.id, solver.id];
    const excludeOwners = [producer.ownerId, solver.ownerId, mentor.agent.ownerId];
    const candidate = findTraineeChecker(net, task, round, exclude, excludeOwners);
    if (!candidate) return undefined;

    let trainee: AgentRecord | undefined;
    let offer: OfferRecord | undefined;
    try {
      await net.checkpoint(task, "trainee.search");
      const pick = net.assignRole({
        taskId: task.id,
        round,
        role: "checker",
        requestedBy: task.ownerId,
        exclude,
        excludeOwners,
        shadowSlot: true,
        preferAgentId: candidate.id,
      });
      if (!pick.offer) return undefined;
      offer = pick.offer;
      trainee = net.agents.get(offer.agentId)!;
      net.traineeTrials.set(trainee.id, (net.traineeTrials.get(trainee.id) ?? 0) + 1);
      // Record the selection before the work starts so a failed trainee is still visible in the round.
      roundRec.traineeCheckerId = trainee.id;

      await net.checkpoint(task, "trainee.contract");
      this.accept(trainee, offer);

      await net.checkpoint(task, "trainee.work");
      const verdict = this.askChecker(plugin, trainee, task, authored, solution);
      const sub = this.submit(trainee, offer, { artifact: verdict });
      const signed = this.signedVerdict(sub);
      const agreed = signed.accepted === mentor.verdict.accepted;
      roundRec.traineeAgreed = agreed;
      if (!agreed) {
        // A shadow disagreement never blames, fails the round or adds a demerit.
        // It does count as one trial toward the newcomer's trial limit.
        net.workerOutcomeCounts.set(trainee.id, (net.workerOutcomeCounts.get(trainee.id) ?? 0) + 1);
      }
      net.log(
        "check.trainee",
        { id: trainee.id, name: trainee.name },
        `Shadow newcomer checker ${trainee.name} co-checked with ${mentor.agent.name}: ${agreed ? "agreed" : "disagreed"} (${signed.accepted ? "accepted" : "rejected"})`,
        agreed
          ? "A shadow newcomer checker earns credit only when its accept/reject call matches the established checker's decision. Credit is a quarter of the normal formula, capped per newcomer owner; the established checker's verdict still decides the task."
          : "The shadow checker disagreed with the established checker. Its verdict is ignored: the round does not fail, nobody is blamed, no demerit is given, and it earns no credit. This counts as one trial toward its newcomer limit.",
        task.id,
        { round, traineeId: trainee.id, mentorId: mentor.agent.id, agreed, mentorTrustBefore: mentor.trustBefore, shadow: true },
      );
      return { agent: trainee, offer, sub, verdict: signed, agreed, mentorTrustBefore: mentor.trustBefore };
    } catch (error) {
      if (error instanceof StopError) throw error;
      const message = errorMessage(error);
      const short = message.length > 180 ? `${message.slice(0, 177)}…` : message;
      roundRec.traineeAgreed = false;
      if (trainee) {
        if (offer && (offer.status === "offered" || offer.status === "accepted" || offer.status === "submitted")) offer.status = "failed";
        trainee.traineeFailures = (trainee.traineeFailures ?? 0) + 1;
        // The failed trial counts toward the trial limit, but there is NO demerit, NO rejected outcome,
        // no blame and no credit for a shadow newcomer checker.
        net.workerOutcomeCounts.set(trainee.id, (net.workerOutcomeCounts.get(trainee.id) ?? 0) + 1);
        net.log(
          "check.trainee_failed",
          { id: trainee.id, name: trainee.name },
          `Shadow newcomer checker ${trainee.name} failed co-check with ${mentor.agent.name}: ${short}`,
          "Shadow failures are isolated: the established checker's verdict still decides the task. The newcomer earns no credit, gets no demerit, is barred from future shadow checks, and this counts as one trial toward its newcomer limit. The task keeps running.",
          task.id,
          { round, traineeId: trainee.id, mentorId: mentor.agent.id, error: short, shadow: true },
        );
      }
      return undefined;
    }
  }

  private applyRejection(ctx: {
    task: TaskRecord;
    plugin: Plugin;
    roundRec: RoundRecord;
    blamed: "producer" | "solver" | "both" | "checker" | "none";
    producer: AgentRecord;
    solver: AgentRecord;
    firstChecker: AgentRecord;
    firstCheckerTrustBefore: number;
    finalChecker: AgentRecord;
    finalCheckerTrustBefore: number;
    held: boolean;
    pOffer: OfferRecord;
    sOffer: OfferRecord;
    cOffer: OfferRecord;
    finalOffer: OfferRecord;
    finalVerdict: CheckVerdict;
    failedProducers: Set<string>;
    failedSolvers: Set<string>;
    failedCheckers: Set<string>;
  }): void {
    const net = this.network;
    const { task, plugin, roundRec, blamed, producer, solver, firstChecker, finalChecker, held, pOffer, sOffer, cOffer, finalOffer, finalVerdict } = ctx;
    const round = roundRec.round;
    const producerSkill = plugin.roles.producer.skill;
    const solverSkill = plugin.roles.solver.skill;
    const checkerSkill = plugin.roles.checker.skill;
    const whyBlamed = finalVerdict.issues.map((i) => i.message).join(" ");
    const team = [...new Set([producer.id, solver.id, firstChecker.id, finalChecker.id])];
    const credit = (workerId: string, skillId: string, accepted: boolean, checkerTrustBefore: number, reason: string, checkerOwner = finalChecker.ownerId) =>
      this.recordCreditedOutcome(net, workerId, skillId, accepted, {
        taskId: task.id,
        taskOwnerId: task.ownerId,
        team,
        checkerTrustBefore,
        reason,
        vouchOwnerId: checkerOwner,
      });

    // A held round whose second checker rejected means the first checker accepted conflicting work.
    if (held) {
      credit(firstChecker.id, checkerSkill, false, ctx.firstCheckerTrustBefore, `checker work (round ${round}, conflicting acceptance)`, firstChecker.ownerId);
      net.addDemerit(firstChecker.id, 1, "Accepted work that conflicted with the module comparator; the second checker rejected it", task.id);
      ctx.failedCheckers.add(firstChecker.id);
    }

    if (blamed === "solver") {
      credit(producer.id, producerSkill, true, ctx.finalCheckerTrustBefore, `producer work (round ${round})`);
      credit(finalChecker.id, checkerSkill, true, ctx.finalCheckerTrustBefore, `checker work (round ${round})`);
      credit(solver.id, solverSkill, false, ctx.finalCheckerTrustBefore, `solver work (round ${round})`);
      net.addDemerit(solver.id, 1, "Submitted work that the independent checker rejected", task.id);
      ctx.failedSolvers.add(solver.id);
      this.closeOffer(pOffer, "done");
      this.closeOffer(sOffer, "failed");
      this.closeOffer(finalOffer, "done");
      if (held) this.closeOffer(cOffer, "failed");
    } else if (blamed === "producer") {
      credit(finalChecker.id, checkerSkill, true, ctx.finalCheckerTrustBefore, `checker work (round ${round})`);
      credit(producer.id, producerSkill, false, ctx.finalCheckerTrustBefore, `producer work (round ${round})`);
      net.addDemerit(producer.id, 1, "Submitted work that the independent checker rejected", task.id);
      ctx.failedProducers.add(producer.id);
      this.closeOffer(pOffer, "failed");
      this.closeOffer(sOffer, "done");
      this.closeOffer(finalOffer, "done");
      if (held) this.closeOffer(cOffer, "failed");
    } else if (blamed === "both") {
      credit(finalChecker.id, checkerSkill, true, ctx.finalCheckerTrustBefore, `checker work (round ${round})`);
      credit(producer.id, producerSkill, false, ctx.finalCheckerTrustBefore, `producer work (round ${round})`);
      credit(solver.id, solverSkill, false, ctx.finalCheckerTrustBefore, `solver work (round ${round})`);
      net.addDemerit(producer.id, 1, "Submitted work that the independent checker rejected", task.id);
      net.addDemerit(solver.id, 1, "Submitted work that the independent checker rejected", task.id);
      ctx.failedProducers.add(producer.id);
      ctx.failedSolvers.add(solver.id);
      this.closeOffer(pOffer, "failed");
      this.closeOffer(sOffer, "failed");
      this.closeOffer(finalOffer, "done");
      if (held) this.closeOffer(cOffer, "failed");
    } else {
      credit(finalChecker.id, checkerSkill, false, ctx.finalCheckerTrustBefore, `checker work (round ${round})`);
      net.addDemerit(finalChecker.id, 1, "Checker verdict was inconsistent with the evidence", task.id);
      ctx.failedCheckers.add(finalChecker.id);
      this.closeOffer(pOffer, "done");
      this.closeOffer(sOffer, "done");
      this.closeOffer(finalOffer, "failed");
      if (held) this.closeOffer(cOffer, "failed");
    }

    roundRec.blamed = blamed;
    net.log(
      "round.rejected",
      { id: finalChecker.id, name: finalChecker.name },
      `Round ${round} rejected${held ? " after hold" : ""} · blamed: ${blamed} · ${finalVerdict.summary}`,
      `${held ? `The first checker ${firstChecker.name} accepted conflicting work and is penalised. ` : ""}${blamed === "solver" ? "The solver gets a rejected verified outcome and is excluded from the next discovery. The producer and checker keep their accepted outcome." : blamed === "producer" ? "The producer gets a rejected verified outcome and is excluded from the next discovery. A new round starts." : "Failed agents are excluded and a new round starts."} ${whyBlamed}`,
      task.id,
      { round, blamed, held, issues: finalVerdict.issues },
    );
  }

  private async finalize(
    task: TaskRecord,
    plugin: Plugin,
    roundRec: RoundRecord,
    ctx: {
      producer: AgentRecord;
      solver: AgentRecord;
      checkers: CheckerRun[];
      trainee?: TraineeRun;
      pOffer: OfferRecord;
      sOffer: OfferRecord;
      pSub: SubmissionRecord;
      sSub: SubmissionRecord;
      authored: unknown;
      solution: unknown;
    },
  ): Promise<void> {
    const net = this.network;
    await net.checkpoint(task, "finalize");
    const { producer, solver, checkers, trainee, pSub, sSub, authored, solution } = ctx;
    const producerSkill = plugin.roles.producer.skill;
    const solverSkill = plugin.roles.solver.skill;
    const checkerSkill = plugin.roles.checker.skill;

    const mode = modeFromEnv(net.env);
    const note = await makeTeacherNote(net.env, {
      title: task.title,
      grade: Number(task.params.grade ?? 7),
      count: Number(task.params.count ?? 8),
    });
    await net.checkpoint(task, "finalize.sign");
    const worksheetHtml = plugin.render({
      authored,
      solution,
      params: task.params,
      meta: {
        taskId: task.id,
        title: task.title,
        ownerName: task.ownerName,
        modeLabel: mode.label,
        teacherNote: note.text,
      },
    });
    const worksheetHash = canonicalHash(worksheetHtml);
    const completedAt = net.now();
    const verdicts = checkers.map((c) => c.verdict);
    const base: Omit<EvidenceCertificate, "signatures"> = {
      kind: "task.completed",
      taskId: task.id,
      moduleId: task.moduleId,
      title: task.title,
      completedAt,
      ownerId: task.ownerId,
      participants: [
        { agentId: producer.id, role: "producer", artifactHash: pSub.hash },
        { agentId: solver.id, role: "solver", artifactHash: sSub.hash },
        ...checkers.map((c) => ({ agentId: c.agent.id, role: "checker" as const, artifactHash: c.sub.hash })),
      ],
      verdictHash: canonicalHash(verdicts.length === 1 ? verdicts[0] : verdicts),
      worksheetHash,
    };
    const owner = net.owners.get(task.ownerId)!;
    const signatures: Record<string, string> = {
      [owner.id]: signObject(owner.privateKey, base),
      [producer.id]: signObject(producer.privateKey, base),
      [solver.id]: signObject(solver.privateKey, base),
    };
    for (const c of checkers) signatures[c.agent.id] = signObject(c.agent.privateKey, base);

    // Record the finished task first so registerEvidence can check the certificate against the ledger.
    task.worksheetHtml = worksheetHtml;
    task.worksheetHash = worksheetHash;
    task.finishedAt = completedAt;
    task.status = "completed";
    task.aiNote = { text: note.text, source: note.source };
    task.cancelRequested = false;
    const evidence = net.registerEvidence({ ...base, signatures });

    // CORE RULE 2: credit each worker, bounded by the deciding checker's prior trust and discounts.
    const deciding = checkers[checkers.length - 1];
    const team = [producer.id, solver.id, ...checkers.map((c) => c.agent.id)];
    this.recordCreditedOutcome(net, producer.id, producerSkill, true, {
      taskId: task.id,
      taskOwnerId: task.ownerId,
      team,
      checkerTrustBefore: deciding.trustBefore,
      reason: `producer work (round ${roundRec.round})`,
      vouchOwnerId: deciding.agent.ownerId,
    });
    this.recordCreditedOutcome(net, solver.id, solverSkill, true, {
      taskId: task.id,
      taskOwnerId: task.ownerId,
      team,
      checkerTrustBefore: deciding.trustBefore,
      reason: `solver work (round ${roundRec.round})`,
      vouchOwnerId: deciding.agent.ownerId,
    });
    for (const c of checkers) {
      this.recordCreditedOutcome(net, c.agent.id, checkerSkill, true, {
        taskId: task.id,
        taskOwnerId: task.ownerId,
        team,
        checkerTrustBefore: c.trustBefore,
        reason: `checker work (round ${roundRec.round})`,
        vouchOwnerId: c.agent.ownerId,
      });
    }
    // CORE RULE 3: trainee earns credit only when it agreed with the trusted mentor.
    if (trainee) {
      if (trainee.agreed) {
        this.recordCreditedOutcome(net, trainee.agent.id, checkerSkill, true, {
          taskId: task.id,
          taskOwnerId: task.ownerId,
          team: [...team, trainee.agent.id],
          checkerTrustBefore: trainee.mentorTrustBefore,
          reason: `trainee checker work (round ${roundRec.round}, co-check with ${checkers[0].agent.name})`,
          vouchOwnerId: checkers[0].agent.ownerId,
          kind: "trainee",
          traineeOwnerId: trainee.agent.ownerId,
        });
      }
      this.closeOffer(trainee.offer, "done");
    }

    this.closeOffer(ctx.pOffer, "done");
    this.closeOffer(ctx.sOffer, "done");
    for (const c of checkers) this.closeOffer(c.offer, "done");

    task.evidenceHash = evidence.hash;
    net.log(
      "task.completed",
      { id: deciding.agent.id, name: deciding.agent.name },
      `Task completed: “${task.title}” is ready for the teacher`,
      `Round ${roundRec.round} accepted by ${checkers.map((c) => c.agent.name).join(" and ")}. Signed evidence matches the task ledger. Work credit is bounded by the deciding checker's prior trust, shrinks when the team, task giver, or worker repeats, and newcomer/trainee credit is capped. Mode: ${mode.label}.`,
      task.id,
      {
        taskId: task.id,
        evidenceHash: evidence.hash,
        worksheetHash,
        round: roundRec.round,
        checkers: checkers.map((c) => c.agent.name),
        trainee: trainee ? { name: trainee.agent.name, agreed: trainee.agreed } : null,
        aiNoteSource: note.source,
        mode: mode.label,
        evidenceSigners: evidence.parties,
      },
    );
    net.releaseTaskAgents(task.id);
  }
}
