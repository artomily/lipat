// Generic task workflow: discover → sign contract → submit work → independent check.
// The core never sees inside the artifact; it only calls plugin hooks and checks signatures.
import { makeTeacherNote, modeFromEnv } from "../ai.ts";
import { canonicalHash, signObject } from "./crypto.ts";
import { Network, PolicyError, StopError, TaskFailure } from "./network.ts";
import { getPlugin } from "../plugins/index.ts";
import type { CheckVerdict, Plugin } from "../plugins/types.ts";
import type {
  AgentRecord,
  EvidenceCertificate,
  OfferRecord,
  Role,
  RoundRecord,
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

function validVerdict(v: unknown): v is CheckVerdict {
  if (!v || typeof v !== "object") return false;
  const r = v as Record<string, unknown>;
  return typeof r.accepted === "boolean" && typeof r.summary === "string" && Array.isArray(r.issues);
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
        this.accept(producer, pOffer, task);

        await net.checkpoint(task, "producer.work");
        const authored = this.callBehavior(
          producer,
          () => plugin.produce({ taskId: task.id, params: task.params, agentId: producer.id }),
          (honest) => producer.behavior?.produce?.({ taskId: task.id, params: task.params, agentId: producer.id, honest }),
        );
        const pSub = this.submit(producer, pOffer, { artifact: authored }, task);

        // --------------------------------------------------------- solver
        await net.checkpoint(task, "solver.search");
        const sPick = net.assignRole({ taskId: task.id, round, role: "solver", requestedBy: producer.id, exclude: [...failedSolvers] });
        if (!sPick.offer) throw new TaskFailure(`No eligible solver: ${sPick.discovery.reason}`);
        const sOffer = sPick.offer;
        const solver = net.agents.get(sOffer.agentId)!;
        roundRec.solverId = solver.id;

        await net.checkpoint(task, "solver.contract");
        this.accept(solver, sOffer, task);

        await net.checkpoint(task, "solver.work");
        // The solver only ever receives the public view. Answers stay with the producer and checker.
        const publicView = plugin.publicView(authored);
        const solution = this.callBehavior(
          solver,
          () => plugin.solve({ publicView, params: task.params }),
          (honest) => solver.behavior?.solve?.({ taskId: task.id, params: task.params, publicView, agentId: solver.id, honest }),
        );
        const sSub = this.submit(solver, sOffer, { artifact: solution }, task);

        // -------------------------------------------------------- checker
        await net.checkpoint(task, "checker.search");
        // The task owner hires the checker. assignRole excludes the producer, the solver
        // and every agent sharing an owner with either of them.
        const cPick = net.assignRole({ taskId: task.id, round, role: "checker", requestedBy: task.ownerId, exclude: [...failedCheckers] });
        if (!cPick.offer) throw new TaskFailure(`No eligible checker: ${cPick.discovery.reason}`);
        const cOffer = cPick.offer;
        const checker = net.agents.get(cOffer.agentId)!;
        roundRec.checkerId = checker.id;

        await net.checkpoint(task, "checker.contract");
        this.accept(checker, cOffer, task);

        await net.checkpoint(task, "checker.work");
        const verdict = this.callBehavior(
          checker,
          () => plugin.check({ authored, solution, params: task.params }),
          (honest) => checker.behavior?.check?.({ taskId: task.id, params: task.params, authored, solution, agentId: checker.id, honest }),
        );
        const cSub = this.submit(checker, cOffer, { artifact: verdict }, task);
        const signedVerdict = cSub.artifact as CheckVerdict;
        if (!validVerdict(signedVerdict)) throw new TaskFailure("Checker submitted a malformed verdict.");

        roundRec.verdict = signedVerdict;
        roundRec.accepted = signedVerdict.accepted;
        roundRec.summary = signedVerdict.summary;
        net.log(
          "check.completed",
          { id: checker.id, name: checker.name },
          `Checker ${checker.name} ${signedVerdict.accepted ? "accepted" : "rejected"} round ${round}: ${signedVerdict.summary}`,
          signedVerdict.accepted
            ? "The signed verdict says all problems and answers are correct, unique and at the requested difficulty. It becomes the basis for verified outcomes."
            : "The signed verdict lists problems to fix. Fault is assigned from the verdict issues; failed agents are replaced and try again.",
          task.id,
          { round, accepted: signedVerdict.accepted, issues: signedVerdict.issues },
        );

        if (signedVerdict.accepted) {
          await this.finalize(task, plugin, roundRec, {
            producer,
            solver,
            checker,
            pOffer,
            sOffer,
            cOffer,
            pSub,
            sSub,
            cSub,
            authored,
            solution,
            verdict: signedVerdict,
          });
          return task;
        }

        // ----------------------------------------------------- assign fault
        const blames = new Set(signedVerdict.issues.map((i) => i.blamed));
        let blamed: "producer" | "solver" | "both" | "checker" | "none";
        if (blames.has("both") || (blames.has("producer") && blames.has("solver"))) blamed = "both";
        else if (blames.has("producer")) blamed = "producer";
        else if (blames.has("solver")) blamed = "solver";
        else if (blames.has("checker") || blames.size === 0) blamed = "checker";
        else blamed = "none";
        roundRec.blamed = blamed;

        const producerSkill = plugin.roles.producer.skill;
        const solverSkill = plugin.roles.solver.skill;
        const checkerSkill = plugin.roles.checker.skill;
        const whyBlamed = signedVerdict.issues.map((i) => i.message).join(" ");

        if (blamed === "solver") {
          net.recordOutcome(producer.id, producerSkill, true, { taskId: task.id, reason: `producer work (round ${round})` });
          net.recordOutcome(checker.id, checkerSkill, true, { taskId: task.id, reason: `checker work (round ${round})` });
          net.recordOutcome(solver.id, solverSkill, false, { taskId: task.id, reason: `solver work (round ${round})` });
          net.addDemerit(solver.id, 1, "Submitted work that the independent checker rejected", task.id);
          failedSolvers.add(solver.id);
          this.closeOffer(pOffer, "done");
          this.closeOffer(sOffer, "failed");
          this.closeOffer(cOffer, "done");
        } else if (blamed === "producer") {
          net.recordOutcome(checker.id, checkerSkill, true, { taskId: task.id, reason: `checker work (round ${round})` });
          net.recordOutcome(producer.id, producerSkill, false, { taskId: task.id, reason: `producer work (round ${round})` });
          net.addDemerit(producer.id, 1, "Submitted work that the independent checker rejected", task.id);
          failedProducers.add(producer.id);
          this.closeOffer(pOffer, "failed");
          this.closeOffer(sOffer, "done");
          this.closeOffer(cOffer, "done");
        } else if (blamed === "both") {
          net.recordOutcome(checker.id, checkerSkill, true, { taskId: task.id, reason: `checker work (round ${round})` });
          net.recordOutcome(producer.id, producerSkill, false, { taskId: task.id, reason: `producer work (round ${round})` });
          net.recordOutcome(solver.id, solverSkill, false, { taskId: task.id, reason: `solver work (round ${round})` });
          net.addDemerit(producer.id, 1, "Submitted work that the independent checker rejected", task.id);
          net.addDemerit(solver.id, 1, "Submitted work that the independent checker rejected", task.id);
          failedProducers.add(producer.id);
          failedSolvers.add(solver.id);
          this.closeOffer(pOffer, "failed");
          this.closeOffer(sOffer, "failed");
          this.closeOffer(cOffer, "done");
        } else {
          net.recordOutcome(checker.id, checkerSkill, false, { taskId: task.id, reason: `checker work (round ${round})` });
          net.addDemerit(checker.id, 1, "Checker verdict was inconsistent with the evidence", task.id);
          failedCheckers.add(checker.id);
          this.closeOffer(pOffer, "done");
          this.closeOffer(sOffer, "done");
          this.closeOffer(cOffer, "failed");
        }

        net.log(
          "round.rejected",
          { id: checker.id, name: checker.name },
          `Round ${round} rejected · blamed: ${blamed} · ${signedVerdict.summary}`,
          `${blamed === "solver" ? "The solver gets a rejected verified outcome and is excluded from the next discovery. The producer and checker keep their accepted outcome." : blamed === "producer" ? "The producer gets a rejected verified outcome and is excluded from the next discovery. A new round starts." : "Failed agents are excluded and a new round starts."} ${whyBlamed}`,
          task.id,
          { round, blamed, issues: signedVerdict.issues },
        );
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

  private accept(agent: AgentRecord, offer: OfferRecord, task: TaskRecord): void {
    const res = this.network.send(agent.id, "contract.accept", { offerId: offer.id });
    if (!res.ok) {
      if (res.code === "agent_stopped") throw new StopError(res.error, "agent");
      throw new TaskFailure(`${agent.name} could not accept the ${offer.role} contract: ${res.error}`);
    }
    if (!res.offer || res.offer.status !== "accepted") throw new TaskFailure("Contract was not recorded as accepted.");
    void task;
  }

  private submit(agent: AgentRecord, offer: OfferRecord, body: { artifact: unknown }, task: TaskRecord): SubmissionRecord {
    const res = this.network.send(agent.id, "work.submit", { offerId: offer.id, artifact: body.artifact });
    if (!res.ok) {
      if (res.code === "agent_stopped") throw new StopError(res.error, "agent");
      throw new TaskFailure(`${agent.name} could not submit ${offer.role} work: ${res.error}`);
    }
    if (!res.submission) throw new TaskFailure("Submission was not stored.");
    void task;
    return res.submission;
  }

  private closeOffer(offer: OfferRecord, status: "done" | "failed"): void {
    offer.status = status;
  }

  private async finalize(
    task: TaskRecord,
    plugin: Plugin,
    roundRec: RoundRecord,
    ctx: {
      producer: AgentRecord;
      solver: AgentRecord;
      checker: AgentRecord;
      pOffer: OfferRecord;
      sOffer: OfferRecord;
      cOffer: OfferRecord;
      pSub: SubmissionRecord;
      sSub: SubmissionRecord;
      cSub: SubmissionRecord;
      authored: unknown;
      solution: unknown;
      verdict: CheckVerdict;
    },
  ): Promise<void> {
    const net = this.network;
    await net.checkpoint(task, "finalize");
    const { producer, solver, checker, pSub, sSub, cSub, authored, solution, verdict } = ctx;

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

    const base: Omit<EvidenceCertificate, "signatures"> = {
      kind: "task.completed",
      taskId: task.id,
      moduleId: task.moduleId,
      title: task.title,
      completedAt: net.now(),
      ownerId: task.ownerId,
      participants: [
        { agentId: producer.id, role: "producer", artifactHash: pSub.hash },
        { agentId: solver.id, role: "solver", artifactHash: sSub.hash },
        { agentId: checker.id, role: "checker", artifactHash: cSub.hash },
      ],
      verdictHash: canonicalHash(verdict),
      worksheetHash,
    };
    const owner = net.owners.get(task.ownerId)!;
    const cert: EvidenceCertificate = {
      ...base,
      signatures: {
        [owner.id]: signObject(owner.privateKey, base),
        [producer.id]: signObject(producer.privateKey, base),
        [solver.id]: signObject(solver.privateKey, base),
        [checker.id]: signObject(checker.privateKey, base),
      },
    };
    const evidence = net.registerEvidence(cert);

    net.recordOutcome(producer.id, plugin.roles.producer.skill, true, { taskId: task.id, reason: `producer work (round ${roundRec.round})` });
    net.recordOutcome(solver.id, plugin.roles.solver.skill, true, { taskId: task.id, reason: `solver work (round ${roundRec.round})` });
    net.recordOutcome(checker.id, plugin.roles.checker.skill, true, { taskId: task.id, reason: `checker work (round ${roundRec.round})` });

    this.closeOffer(ctx.pOffer, "done");
    this.closeOffer(ctx.sOffer, "done");
    this.closeOffer(ctx.cOffer, "done");

    task.worksheetHtml = worksheetHtml;
    task.worksheetHash = worksheetHash;
    task.evidenceHash = evidence.hash;
    task.aiNote = { text: note.text, source: note.source };
    task.status = "completed";
    task.finishedAt = net.now();
    task.cancelRequested = false;

    net.log(
      "task.completed",
      { id: checker.id, name: checker.name },
      `Task completed: “${task.title}” is ready for the teacher`,
      `Round ${roundRec.round} accepted by the independent checker ${checker.name}. Signed evidence binds the owner, all three agents and the worksheet hash. Each agent earned one verified outcome in their own skill. Mode: ${mode.label}.`,
      task.id,
      {
        taskId: task.id,
        evidenceHash: evidence.hash,
        worksheetHash,
        round: roundRec.round,
        aiNoteSource: note.source,
        mode: mode.label,
        evidenceSigners: evidence.parties,
      },
    );
    net.releaseTaskAgents(task.id);
  }
}
