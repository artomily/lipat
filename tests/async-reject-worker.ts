// Standalone worker for QA probe 14 regression tests. Run in a child process:
//   node tests/async-reject-worker.ts <mode>
// If a returned rejected Promise is left unhandled, Node exits non-zero and the
// parent test fails. With the call-site boundary handler, the process exits 0.
import { createBaseNetwork, SKILLS, worksheetTask } from "../src/demo.ts";
import { PERMS } from "../src/core/types.ts";
import type { CheckVerdict } from "../src/plugins/types.ts";

type Mode = "trainee-immediate" | "trainee-late" | "checker-immediate" | "checker-late" | "producer-immediate" | "producer-late";

const mode = process.argv[2] as Mode | undefined;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function asyncCheck(label: string, late: boolean): () => CheckVerdict {
  if (!late) {
    return (async () => {
      throw new Error(`async reject from ${label}`);
    }) as unknown as () => CheckVerdict;
  }
  return (() =>
    new Promise((_resolve, reject) => {
      setTimeout(() => reject(new Error(`late async reject from ${label}`)), 30);
    })) as unknown as () => CheckVerdict;
}

async function run(): Promise<void> {
  if (!mode) throw new Error("missing mode");
  const base = createBaseNetwork();
  const { network, orchestrator, teacher, checker, writer } = base;
  const late = mode.endsWith("-late");
  let targetId = "";
  let targetRole = "";

  if (mode.startsWith("trainee-")) {
    const owner = network.registerOwner("Async Trainee Owner");
    const trainee = network.addAgent(owner.id, {
      name: "AAA Async Trainee",
      skills: [{ id: SKILLS.checking, level: 3 }],
      permissions: [PERMS.verify],
      behavior: { check: asyncCheck("trainee", late) },
    });
    targetId = trainee.id;
    targetRole = "trainee";
  } else if (mode.startsWith("checker-")) {
    checker.behavior = { check: asyncCheck("main checker", late) };
    targetId = checker.id;
    targetRole = "checker";
  } else if (mode.startsWith("producer-")) {
    writer.behavior = {
      produce: (!late
        ? (async () => {
            throw new Error("async reject from producer");
          })
        : () =>
            new Promise((_resolve, reject) => {
              setTimeout(() => reject(new Error("late async reject from producer")), 30);
            })) as unknown as () => unknown,
    };
    targetId = writer.id;
    targetRole = "producer";
  } else {
    throw new Error(`unknown mode ${mode}`);
  }

  const task = network.createTask(worksheetTask(teacher.id, `Async reject test: ${mode}`));
  await orchestrator.runTask(task.id);
  // Let a delayed rejection fire after the task has already finished.
  await sleep(90);
  const asyncEvents = network.timeline.filter((e) => e.type === "agent.async_rejection");
  const result = {
    mode,
    targetRole,
    targetId,
    taskStatus: task.status,
    worksheet: !!task.worksheetHtml,
    rounds: task.rounds.length,
    firstBlamed: task.rounds[0]?.blamed ?? null,
    firstSummary: task.rounds[0]?.summary ?? null,
    firstTraineeId: task.rounds[0]?.traineeCheckerId ?? null,
    firstTraineeAgreed: task.rounds[0]?.traineeAgreed ?? null,
    targetDemerits: network.reputation(targetId).demerits.length,
    asyncEvents: asyncEvents.map((e) => ({ actorId: e.actorId, taskId: e.taskId, summary: e.summary })),
  };
  process.stdout.write(`RESULT ${JSON.stringify(result)}\n`);
}

run().catch((error) => {
  process.stderr.write(`WORKER_ERROR ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 2;
});
