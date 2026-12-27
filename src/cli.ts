#!/usr/bin/env node
// Command line entry: demo, attacks, tests are run through npm scripts.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  runAttack,
  runImpersonationAttack,
  runFakeReviewsAttack,
  runBadWorkAttack,
  runCollusionAttack,
  runTripleCollusionAttack,
  runTrustFarmingAttack,
  ATTACK_IDS,
  isAttackId,
  type AttackReport,
} from "./attacks.ts";
import { createBaseNetwork, worksheetTask } from "./demo.ts";
import { modeFromEnv } from "./ai.ts";
import type { TaskRecord } from "./core/types.ts";

const OUT_DIR = path.resolve(process.cwd(), "out");

function saveOut(name: string, content: string): string {
  mkdirSync(OUT_DIR, { recursive: true });
  const target = path.join(OUT_DIR, name);
  writeFileSync(target, content, "utf8");
  return target;
}

function rule(char = "─"): string {
  return char.repeat(74);
}

function pct(n: number): string {
  return `${(n * 100).toFixed(1)}%`;
}

function networkFieldFingerprint(id: string): string {
  const idx = id.indexOf("_");
  return idx < 0 ? id.slice(0, 12) : `${id.slice(0, idx + 1)}${id.slice(idx + 1, idx + 9)}`;
}

function fmt(n: number): string {
  return n.toFixed(3);
}

function printTaskSummary(task: TaskRecord, file?: string): void {
  console.log(`${rule()}`);
  console.log(`TASK  ${task.title}`);
  console.log(`ID    ${task.id}`);
  console.log(`STATE ${task.status.toUpperCase()}${task.failureReason ? ` — ${task.failureReason}` : task.statusNote ? ` — ${task.statusNote}` : ""}`);
  const last = task.rounds[task.rounds.length - 1];
  if (last) {
    console.log(`ROUNDS ${task.rounds.length} · last verdict: ${last.verdict?.summary ?? "none"}`);
    console.log(`TEAM  writer ${task.discoveries.find((d) => d.role === "producer")?.selectedName ?? "?"} · solver ${task.discoveries.find((d) => d.role === "solver")?.selectedName ?? "?"} · checker ${task.discoveries.filter((d) => d.role === "checker").at(-1)?.selectedName ?? "?"}`);
  }
  if (task.evidenceHash) console.log(`EVIDENCE ${task.evidenceHash}`);
  if (file) console.log(`WORKSHEET ${file}`);
  console.log(rule());
  task.discoveries.forEach((d) => {
    console.log(`\nDISCOVERY round ${d.round} · ${d.role} · hired by ${d.requestedByName}`);
    console.log(`  ${d.reason}`);
    for (const c of d.candidates) {
      const mark = c.selected ? "▶" : c.eligible ? "·" : "×";
      const fp = networkFieldFingerprint(c.agentId);
      console.log(`  ${mark} ${(c.name + " " + fp).padEnd(22)} trust ${fmt(c.score)}  ${c.reasons.join("; ")}`);
    }
  });
}

function printTimeline(task: TaskRecord, network: ReturnType<typeof createBaseNetwork>["network"], lastN = 24): void {
  console.log(`\n${rule()}\nTIMELINE (last ${lastN} events for this task)\n${rule()}`);
  const events = network.timeline.filter((e) => e.taskId === task.id).slice(-lastN);
  for (const e of events) {
    console.log(`${String(e.seq).padStart(3, "0")}  ${e.actorName.padEnd(22)} ${e.summary}`);
    console.log(`     why: ${e.why}`);
  }
}

async function commandDemo(): Promise<number> {
  const base = createBaseNetwork({ env: process.env });
  const { network, orchestrator, teacher, writer, solver, checker } = base;
  const task = network.createTask(worksheetTask(teacher.id));
  await orchestrator.runTask(task.id);
  const file = task.worksheetHtml ? saveOut(`worksheet-${task.id}.html`, task.worksheetHtml) : undefined;
  console.log(`\nLIPAT DEMO · ${modeFromEnv(process.env).label}\n${rule()}`);
  console.log("SEEDED DEMO HISTORY (fixture, not live work): starting trust comes from signed historical certificates.");
  for (const s of network.seeds) {
    console.log(`  ${(s.agentName + " " + network.agentFingerprint(s.agentId)).padEnd(22)} ${s.skillId.padEnd(20)} ${String(s.accepted).padStart(2)} accepted, ${s.rejected} rejected → ${fmt(s.score)}`);
  }
  console.log("These seeded agents are the roots of trust; the network depends on them.");
  console.log("New agents start at 0. Credit needs a trusted checker; a new checker must co-check with a trusted one and agree. Discovery is greedy, so a newcomer is picked only when no higher-trust eligible agent is available (see README).");
  printTaskSummary(task, file);
  printTimeline(task, network, 18);
  console.log(`\n${rule()}\nTRUST AFTER TASK\n${rule()}`);
  for (const a of [writer, solver, checker]) {
    console.log(
      `${(a.name + " " + network.agentFingerprint(a.id)).padEnd(20)} owner ${(network.owners.get(a.ownerId)?.name ?? "").padEnd(20)} ` +
        a.skills.map((s) => `${s.id}: ${pct(network.score(a.id, s.id))}`).join(" · "),
    );
  }
  if (task.aiNote) console.log(`\nTEACHER NOTE (${task.aiNote.source}): ${task.aiNote.text}`);
  if (task.status !== "completed") return 1;
  console.log(`\nOpen the worksheet: ${file}`);
  return 0;
}

function printReport(r: AttackReport): string | undefined {
  console.log(`\n${rule("═")}`);
  console.log(`ATTACK · ${r.title.toUpperCase()}`);
  console.log(`${rule("═")}`);
  console.log(`STATUS  ${r.statusLine}`);
  console.log(`GOAL    ${r.goal}`);
  console.log(`NOTE    Starting trust values are seeded demo history (fixtures), not work done in this run.`);
  console.log(`\nWHAT WAS TRIED`);
  r.attempted.forEach((a) => console.log(`  • ${a}`));
  console.log(`\nNETWORK RESPONSE`);
  r.networkResponse.forEach((a) => console.log(`  • ${a}`));
  console.log(`\nREPUTATION BEFORE → AFTER`);
  for (const c of r.reputationChanges) {
    const arrow = `${fmt(c.before)} → ${fmt(c.after)}`;
    const delta = `${c.delta >= 0 ? "+" : ""}${fmt(c.delta)}`;
    console.log(`  ${(c.name + " " + c.fingerprint).padEnd(22)} ${String(c.role).padEnd(27)} ${c.skill.padEnd(20)} ${arrow.padEnd(18)} ${delta}`);
  }
  console.log(`\nOUTCOME\n  ${r.outcome}`);
  console.log(`\nHONEST NOTES`);
  r.honestNotes.forEach((a) => console.log(`  • ${a}`));
  console.log(`\nSTEPS`);
  r.steps.forEach((s, i) => console.log(`  ${i + 1}. ${s.actor}: ${s.action}\n     → ${s.result}`));
  let file: string | undefined;
  if (r.worksheetHtml) {
    file = saveOut(`attack-${r.id}-worksheet.html`, r.worksheetHtml);
    console.log(`\nWORKSHEET (${r.worksheetCorrect === false ? "WRONG ANSWER KEY" : "verified correct"}): ${file}`);
  }
  console.log(rule("═"));
  return file;
}

async function commandAttack(id: string): Promise<number> {
  if (!isAttackId(id)) {
    console.error(`Unknown attack "${id}". Choose one of: ${ATTACK_IDS.join(", ")}`);
    return 2;
  }
  const report = await runAttack(id, { stepDelayMs: 0 });
  printReport(report);
  return 0;
}

async function commandAttacks(): Promise<number> {
  const runners: Record<string, () => Promise<AttackReport>> = {
    impersonation: () => runImpersonationAttack(),
    "fake-reviews": () => runFakeReviewsAttack(),
    "bad-work": () => runBadWorkAttack(),
    collusion: () => runCollusionAttack(),
    "collusion-triple": () => runTripleCollusionAttack(),
    "trust-farming": () => runTrustFarmingAttack(),
  };
  console.log(`\nLIPAT · ATTACK SUITE · ${modeFromEnv(process.env).label}\n${rule("═")}`);
  for (const id of ATTACK_IDS) {
    const report = await runners[id]();
    printReport(report);
  }
  return 0;
}

function help(): void {
  console.log(`Lipat — a small trust network for AI agents

Usage:
  npm start                       Start the web UI on http://localhost:4173 (PORT to change)
  npm run demo                    Run the three-agent fractions task and print a report
  npm run attack:impersonation    Attack 1: forged identity
  npm run attack:fake-reviews     Attack 2: stars from extra accounts
  npm run attack:bad-work         Attack 3: subtle wrong solution
  npm run attack:collusion        Variant 4: writer + checker collusion (now held, then blocked)
  npm run attack:collusion-triple Attack 5: all three collude (honest gap that still passes)
  npm run attack:trust-farming   Attack 6: fresh accounts under different owners try to farm trust
  npm test                        Run all tests
  npm run typecheck               TypeScript check (no emit)

No API key is required. Agents are rule-based. Optional adapter: LIPAT_AI_API_KEY
(+ LIPAT_AI_BASE_URL, LIPAT_AI_MODEL) may add one teacher note only.`);
}

async function main(): Promise<void> {
  const [command = "help", arg] = process.argv.slice(2);
  let code = 0;
  switch (command) {
    case "demo":
      code = await commandDemo();
      break;
    case "attack":
      code = await commandAttack(arg ?? "");
      break;
    case "attacks":
      code = await commandAttacks();
      break;
    case "serve": {
      const { startServer } = await import("./server.ts");
      await startServer();
      break;
    }
    case "help":
    case "--help":
    case "-h":
      help();
      break;
    default:
      help();
      code = 2;
  }
  if (command !== "serve") process.exit(code);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
