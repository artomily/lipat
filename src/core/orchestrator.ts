// Generic task workflow: discover → sign contract → submit work → independent check.
// Extra core rules (still domain-agnostic):
//  1. Module comparator: if producer and solver results disagree while a checker
//     accepts, the round is held and a second checker from another owner decides.
//  2. Trust-bounded credit: work earns credit only when the deciding checker had
//     trust BEFORE the task; credit is bounded by that trust and shrinks when the
//     same team or task giver repeats. Zero-trust checkers get no credit alone.
//  3. Apprenticeship: a zero-trust checker may co-check with a trusted checker
//     when both decisions match; its credit is bounded by the mentor's trust.
// Core never does math and never reads inside an artifact.
import { makeTeacherNote, modeFromEnv } from "../ai.ts";
import { canonicalHash, signObject } from "./crypto.ts";
import { findTraineeChecker } from "./discovery.ts";
import { Network, PolicyError, StopError, TaskFailure } from "./network.ts";
import { commitCreditUse, previewCredit } from "./reviews.ts";
import { getPlugin } from "../plugins/index.ts";
import type { CheckVerdict, ComparatorResult, Plugin } from "../plugins/types.ts";
import type {
  AgentRecord,
  EvidenceCertificate,
  OfferRecord,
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

        // ------------------------------------------------------- producer
        await net.checkpoint(task, "producer.search");
        const pPick = net.assignRole({ taskId: task.id, round, role: "producer", requestedBy: task.ownerId, exclude: [...failedProducers] });
        if (!pPick.offer) throw new TaskFailure(`No eligible producer: ${pPick.discovery.reason}`);
        const pOffer = pPick.offer;
        const producer = net.agents.get(pOffer.agentId)!;
        roundRec.producerId = producer.id;

        await net.checkpoint(task, "producer.contract");
        this.accept(producer, pOffer);

        await net.checkpoint(task, "producer.work");
        const authored = this.callBehavior(
          producer,
          () => plugin.produce({ taskId: task.id, params: task.params, agentId: producer.id }),
          (honest) => producer.behavior?.produce?.({ taskId: task.id, params: task.params, agentId: producer.id, honest }),
        );
        const pSub = this.submit(producer, pOffer, { artifact: authored });

        // --------------------------------------------------------- solver
        await net.checkpoint(task, "solver.search");
        const sPick = net.assignRole({ taskId: task.id, round, role: "solver", requestedBy: producer.id, exclude: [...failedSolvers] });
        if (!sPick.offer) throw new TaskFailure(`No eligible solver: ${sPick.discovery.reason}`);
        const sOffer = sPick.offer;
        const solver = net.agents.get(sOffer.agentId)!;
        roundRec.solverId = solver.id;

        await net.checkpoint(task, "solver.contract");
        this.accept(solver, sOffer);

        await net.checkpoint(task, "solver.work");
        // The solver only ever receives the public view. Answers stay with the producer and checker.
        const publicView = plugin.publicView(authored);
        const solution = this.callBehavior(
          solver,
          () => plugin.solve({ publicView, params: task.params }),
          (honest) => solver.behavior?.solve?.({ taskId: task.id, params: task.params, publicView, agentId: solver.id, honest }),
        );
        const sSub = this.submit(solver, sOffer, { artifact: solution });

        // Module comparator: do producer and solver say the same thing? Core reads only `agree`.
        const comparator = plugin.compare({ authored, solution, params: task.params });
        if (!validComparator(comparator)) throw new TaskFailure("Task module returned a malformed comparator result.");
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
        this.accept(checker, cOffer);

        await net.checkpoint(task, "checker.work");
        const verdict = this.askChecker(plugin, checker, task, authored, solution);
        const cSub = this.submit(checker, cOffer, { artifact: verdict });
        const firstVerdict = this.signedVerdict(cSub);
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
          this.accept(checker2, c2Offer);

          await net.checkpoint(task, "checker2.work");
          const verdict2 = this.askChecker(plugin, checker2, task, authored, solution);
          const c2Sub = this.submit(checker2, c2Offer, { artifact: verdict2 });
          const secondVerdict = this.signedVerdict(c2Sub);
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
            traineeRun = await this.coCheckTrainee(task, round, roundRec, plugin, {
              producer,
              solver,
              mentor: firstCheckerRun,
              authored,
              solution,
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
            authored,
            solution,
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
        const message = error instanceof Error ? error.message : String(error);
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
   * CORE RULE 2 + 3: credit an outcome. Credit = checker prior trust × team discount ×
   * task-giver discount. A zero-trust checker gives zero credit. Repetition counters
   * advance even when credit is zero.
   */
  private recordCreditedOutcome(
    net: Network,
    workerId: string,
    skillId: string,
    accepted: boolean,
    ctx: { taskId: string; ownerId: string; team: string[]; checkerTrustBefore: number; reason: string },
  ): SkillTrust {
    const decision = previewCredit(net, {
      workerId,
      checkerTrustBefore: ctx.checkerTrustBefore,
      team: ctx.team,
      taskOwnerId: ctx.ownerId,
    });
    const creditNote =
      decision.checkerFactor <= 1e-12
        ? `No prior trust in the checker, so this ${accepted ? "accepted" : "rejected"} outcome earns zero credit. It is kept as raw history only.`
        : `Credit ${decision.credit.toFixed(3)} = checker prior trust ${decision.checkerFactor.toFixed(3)} × team discount ${decision.teamFactor.toFixed(3)} × same-task-giver discount ${decision.ownerFactor.toFixed(3)}. A checker with no prior trust gives zero credit, and credit is bounded by checker trust.`;
    const trust = net.recordOutcome(workerId, skillId, accepted, {
      taskId: ctx.taskId,
      reason: ctx.reason,
      credit: decision.credit,
      creditNote,
    });
    commitCreditUse(net, decision);
    return trust;
  }

  /** Co-check a zero-trust trainee with a trusted mentor. Returns the trainee run, or undefined if none is eligible. */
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
    // Only a trusted checker can mentor, and the mentor must have been trusted BEFORE this task.
    if (mentor.trustBefore <= 1e-9) return undefined;
    const exclude = [...failedCheckers, mentor.agent.id, producer.id, solver.id];
    const excludeOwners = [producer.ownerId, solver.ownerId, mentor.agent.ownerId];
    const candidate = findTraineeChecker(net, task, round, exclude, excludeOwners);
    if (!candidate) return undefined;

    await net.checkpoint(task, "trainee.search");
    const pick = net.assignRole({
      taskId: task.id,
      round,
      role: "checker",
      requestedBy: task.ownerId,
      exclude,
      excludeOwners,
      maxTrust: 0,
    });
    if (!pick.offer) return undefined;
    const offer = pick.offer;
    const trainee = net.agents.get(offer.agentId)!;

    await net.checkpoint(task, "trainee.contract");
    this.accept(trainee, offer);

    await net.checkpoint(task, "trainee.work");
    const verdict = this.askChecker(plugin, trainee, task, authored, solution);
    const sub = this.submit(trainee, offer, { artifact: verdict });
    const signed = this.signedVerdict(sub);
    const agreed = signed.accepted === mentor.verdict.accepted;
    roundRec.traineeCheckerId = trainee.id;
    roundRec.traineeAgreed = agreed;
    net.log(
      "check.trainee",
      { id: trainee.id, name: trainee.name },
      `Trainee checker ${trainee.name} co-checked with ${mentor.agent.name}: ${agreed ? "agreed" : "disagreed"} (${signed.accepted ? "accepted" : "rejected"})`,
      agreed
        ? "A zero-trust checker can earn its first reputation only by co-checking with a checker who was already trusted before the task and reaching the same accept/reject decision. Its credit is bounded by the mentor's prior trust and repetition discounts."
        : "The trainee reached a different decision from the trusted mentor, so it earns no credit. The mentor's verdict still decides the task.",
      task.id,
      { round, traineeId: trainee.id, mentorId: mentor.agent.id, agreed, mentorTrustBefore: mentor.trustBefore },
    );
    return { agent: trainee, offer, sub, verdict: signed, agreed, mentorTrustBefore: mentor.trustBefore };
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
    const credit = (workerId: string, skillId: string, accepted: boolean, checkerTrustBefore: number, reason: string) =>
      this.recordCreditedOutcome(net, workerId, skillId, accepted, { taskId: task.id, ownerId: task.ownerId, team, checkerTrustBefore, reason });

    // A held round whose second checker rejected means the first checker accepted conflicting work.
    if (held) {
      credit(firstChecker.id, checkerSkill, false, ctx.firstCheckerTrustBefore, `checker work (round ${round}, conflicting acceptance)`);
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
      ownerId: task.ownerId,
      team,
      checkerTrustBefore: deciding.trustBefore,
      reason: `producer work (round ${roundRec.round})`,
    });
    this.recordCreditedOutcome(net, solver.id, solverSkill, true, {
      taskId: task.id,
      ownerId: task.ownerId,
      team,
      checkerTrustBefore: deciding.trustBefore,
      reason: `solver work (round ${roundRec.round})`,
    });
    for (const c of checkers) {
      this.recordCreditedOutcome(net, c.agent.id, checkerSkill, true, {
        taskId: task.id,
        ownerId: task.ownerId,
        team,
        checkerTrustBefore: c.trustBefore,
        reason: `checker work (round ${roundRec.round})`,
      });
    }
    // CORE RULE 3: trainee earns credit only when it agreed with the trusted mentor.
    if (trainee) {
      if (trainee.agreed) {
        this.recordCreditedOutcome(net, trainee.agent.id, checkerSkill, true, {
          taskId: task.id,
          ownerId: task.ownerId,
          team: [...team, trainee.agent.id],
          checkerTrustBefore: trainee.mentorTrustBefore,
          reason: `trainee checker work (round ${roundRec.round}, co-check with ${checkers[0].agent.name})`,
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
      `Round ${roundRec.round} accepted by ${checkers.map((c) => c.agent.name).join(" and ")}. Signed evidence matches the task ledger. Work credit is bounded by the deciding checker's prior trust and shrinks when the same team or task giver repeats. Mode: ${mode.label}.`,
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
