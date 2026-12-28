// Browser-side equivalent of src/server.ts: one isolated session per page load.
// It reuses src/core, src/plugins, src/demo.ts and src/attacks.ts unchanged; the
// only substitution is node:crypto (see crypto-shim.ts).
import { ATTACK_IDS, AttackCancelledError, isAttackId, runAttack, type AttackReport } from "../attacks.ts";
import { modeFromEnv } from "../ai.ts";
import { createBaseNetwork, worksheetTask, type DemoNetwork } from "../demo.ts";
import { PolicyError } from "../core/network.ts";
import type { TaskRecord } from "../core/types.ts";

interface AttackSheet {
  html: string;
  label: string;
  correct: boolean | undefined;
}

interface Session extends DemoNetwork {
  id: string;
  createdAt: number;
  lastSeen: number;
  runningTaskId: string | null;
  attackBusy: boolean;
  attackAbort: AbortController | null;
  reports: Map<string, AttackReport>;
  sheets: Map<string, AttackSheet>;
}

type Json = Record<string, unknown>;

const ENV: Record<string, string | undefined> = {};
const DEFAULT_STEP_DELAY_MS = 240;

function newId(): string {
  const bytes = new Uint8Array(18);
  globalThis.crypto.getRandomValues(bytes);
  let s = "";
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return `live_${btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "")}`;
}

function publicAgent(session: Session, agentId: string): Json | null {
  const net = session.network;
  const a = net.agents.get(agentId);
  if (!a) return null;
  const rep = net.reputation(agentId);
  const sameName = net.sameNameAgents(agentId).filter((id) => id !== agentId);
  const sameOwnerName = net.sameNameOwners(a.ownerId).filter((id) => id !== a.ownerId);
  return {
    id: a.id,
    fingerprint: net.agentFingerprint(a.id),
    name: a.name,
    nameCollision: sameName.length > 0,
    nameCollisionWith: sameName.map((id) => ({ agentId: id, fingerprint: net.agentFingerprint(id), ownerName: net.owners.get(net.agents.get(id)!.ownerId)?.name ?? "" })),
    ownerId: a.ownerId,
    ownerName: net.owners.get(a.ownerId)?.name ?? "Unknown owner",
    ownerFingerprint: net.ownerFingerprint(a.ownerId),
    ownerNameCollision: sameOwnerName.length > 0,
    ownerNameCollisionWith: sameOwnerName.map((id) => ({ ownerId: id, fingerprint: net.ownerFingerprint(id) })),
    publicKey: a.publicKey,
    bio: a.bio,
    color: a.color,
    kind: a.kind,
    skills: a.skills.map((skill) => {
      const trust = rep.skills.find((x) => x.skillId === skill.id)!;
      return {
        id: skill.id,
        level: skill.level,
        accepted: trust.accepted,
        rejected: trust.rejected,
        acceptedCredit: trust.acceptedCredit,
        rejectedCredit: trust.rejectedCredit,
        base: trust.base,
        penalty: trust.penalty,
        score: trust.score,
      };
    }),
    permissions: a.permissions,
    ownerAuthorization: a.ownerAuthorization,
    stopped: a.stopped,
    busyTaskId: a.busyTaskId,
    demerits: rep.demerits,
    history: net.timeline
      .filter((e) => e.actorId === a.id || e.data?.agentId === a.id)
      .slice(-8)
      .map((e) => ({ at: e.at, type: e.type, summary: e.summary })),
  };
}

function taskSummary(task: TaskRecord, network: DemoNetwork["network"]): Json {
  const offers = [...network.offers.values()].filter((o) => o.taskId === task.id);
  const lastCheckerDiscovery = task.discoveries.filter((d) => d.role === "checker").at(-1);
  const producerDiscovery = task.discoveries
    .filter((d) => d.role === "producer")
    .find((d) => d.selected === task.rounds.at(-1)?.producerId);
  return {
    id: task.id,
    title: task.title,
    moduleId: task.moduleId,
    params: task.params,
    ownerName: task.ownerName,
    createdAt: task.createdAt,
    startedAt: task.startedAt,
    finishedAt: task.finishedAt,
    status: task.status,
    statusNote: task.statusNote,
    failureReason: task.failureReason,
    maxRounds: task.maxRounds,
    rounds: task.rounds.map((r) => ({
      round: r.round,
      producerId: r.producerId,
      solverId: r.solverId,
      checkerId: r.checkerId,
      secondCheckerId: r.secondCheckerId,
      held: r.held === true,
      accepted: r.accepted,
      blamed: r.blamed,
      summary: r.summary,
      issues: r.verdict?.issues ?? [],
      secondSummary: r.secondVerdict?.summary,
      secondIssues: r.secondVerdict?.issues ?? [],
      comparator: r.comparator ? { agree: r.comparator.agree, summary: r.comparator.summary } : null,
      traineeCheckerId: r.traineeCheckerId,
      traineeAgreed: r.traineeAgreed,
    })),
    discoveries: task.discoveries.map((d) => ({
      ...d,
      selectedFingerprint: d.selected ? network.agentFingerprint(d.selected) : null,
      candidates: d.candidates.map((c) => ({ ...c, fingerprint: network.agentFingerprint(c.agentId) })),
    })),
    worksheetAvailable: !!task.worksheetHtml,
    worksheetHash: task.worksheetHash,
    evidenceHash: task.evidenceHash,
    aiNote: task.aiNote,
    team: {
      producer: producerDiscovery?.selectedName ?? null,
      solver: task.discoveries.filter((d) => d.role === "solver").at(-1)?.selectedName ?? null,
      checker: lastCheckerDiscovery?.selectedName ?? null,
    },
    offerCount: offers.length,
  };
}

function stateFor(session: Session): Json {
  const net = session.network;
  const agentOrder = [session.writer.id, session.solver.id, session.checker.id, ...[...net.agents.keys()].filter((id) => ![session.writer.id, session.solver.id, session.checker.id].includes(id))];
  const tasks = net.taskOrder
    .map((id) => net.tasks.get(id)!)
    .filter((t) => t.status !== "queued")
    .reverse()
    .slice(0, 6)
    .map((t) => taskSummary(t, net));
  const latest = tasks[0] ?? null;
  const coreIds = new Set([session.writer.id, session.solver.id, session.checker.id]);
  const reports = [...session.reports.values()].map((r) => {
    const { worksheetHtml: _html, ...rest } = r;
    return { ...rest, worksheetAvailable: session.sheets.has(r.id) };
  });
  return {
    mode: modeFromEnv(ENV as NodeJS.ProcessEnv),
    session: { id: session.id, createdAt: session.createdAt, runningTaskId: session.runningTaskId, attackBusy: session.attackBusy },
    plugin: {
      id: "fractions.grade7",
      title: "Grade 7 fractions worksheet",
      description: "8 problems · exact answer key · duplicate and difficulty checks · comparator for second-checker hold rule",
      roles: [
        { role: "producer", skill: "fractions.authoring", permission: "work.produce", minLevel: 2 },
        { role: "solver", skill: "fractions.solving", permission: "work.solve", minLevel: 2 },
        { role: "checker", skill: "fractions.checking", permission: "work.verify", minLevel: 2 },
      ],
    },
    agents: agentOrder
      .map((id) => {
        const a = publicAgent(session, id);
        return a ? { ...a, core: coreIds.has(id) } : null;
      })
      .filter((x) => x !== null) as Json[],
    seeds: net.seeds,
    task: latest,
    tasks,
    timeline: net.timeline.map((e) => ({
      ...e,
      actorLabel:
        e.actorId && net.agents.has(e.actorId)
          ? `${e.actorName} (${net.agentFingerprint(e.actorId)})`
          : e.actorId && net.owners.has(e.actorId)
            ? `${e.actorName} (${net.ownerFingerprint(e.actorId)})`
            : e.actorName,
    })),
    reviews: net.reviewList(),
    creditModel: {
      summary: "Trust = Wilson lower bound of credited outcomes minus demerits. Credit = checker trust before the task × team discount × same-task-giver discount × worker-history discount (0.75 per prior outcome). A zero-trust checker gives zero credit. A worker's first accepted outcome is capped at 0.50. Trainee credit is a quarter of the formula and capped at 0.25 per trainee owner. Every second normal hire per role is a newcomer exploration slot for an eligible unseeded rookie.",
      roots: "Seeded agents are the roots of trust in this demo; the network relies on them. A brand-new network with no seeded root cannot issue its first credit.",
    },
    evidenceCount: net.evidence.size,
    attackIds: ATTACK_IDS,
    reports,
  };
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function html(status: number, body: string): Response {
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
  });
}

export function createLiveFetch(originalFetch: typeof fetch, options: { stepDelayMs?: number } = {}) {
  const defaultDelay = options.stepDelayMs ?? DEFAULT_STEP_DELAY_MS;

  const makeSession = (): Session => {
    const base = createBaseNetwork({ stepDelayMs: defaultDelay, env: ENV as NodeJS.ProcessEnv });
    return {
      ...base,
      id: newId(),
      createdAt: Date.now(),
      lastSeen: Date.now(),
      runningTaskId: null,
      attackBusy: false,
      attackAbort: null,
      reports: new Map(),
      sheets: new Map(),
    };
  };

  let session = makeSession();

  async function handleApi(url: URL, method: string): Promise<Response> {
    const pathname = url.pathname;

    if (method === "GET" && pathname === "/api/state") return json(200, stateFor(session));

    if (method === "GET" && pathname === "/api/worksheet") {
      const completed = session.network.taskOrder
        .map((id) => session.network.tasks.get(id)!)
        .filter((t) => t.worksheetHtml)
        .at(-1);
      if (!completed?.worksheetHtml) return new Response("No worksheet yet. Run the task first.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
      return html(200, completed.worksheetHtml);
    }

    if (method === "GET" && pathname.startsWith("/api/attacks/") && pathname.endsWith("/worksheet")) {
      const parts = pathname.split("/");
      const attackId = parts[3];
      const sheet = session.sheets.get(attackId);
      if (!sheet) return json(404, { error: "No worksheet for that attack yet." });
      return html(200, sheet.html);
    }

    if (method === "POST") {
      if (pathname === "/api/reset") {
        const old = session;
        old.attackAbort?.abort();
        session = makeSession();
        return json(200, stateFor(session));
      }

      if (pathname === "/api/run") {
        if (session.runningTaskId) return json(409, { error: "A task is already running in this session." });
        if (session.network.agents.size === 0) return json(409, { error: "No agents." });
        const task = session.network.createTask(worksheetTask(session.teacher.id));
        const taskId = task.id;
        session.runningTaskId = taskId;
        void session.orchestrator
          .runTask(taskId)
          .catch(() => {})
          .finally(() => {
            if (session.runningTaskId === taskId) session.runningTaskId = null;
            session.lastSeen = Date.now();
          });
        return json(202, { ok: true, taskId });
      }

      if (pathname === "/api/stop-all") {
        const changed = session.network.stopAll();
        const attackCancelled = !!session.attackAbort && !session.attackAbort.signal.aborted;
        session.attackAbort?.abort();
        return json(200, { ok: true, changed, attackCancelled });
      }

      if (pathname === "/api/resume-all") {
        const changed = session.network.resumeAll();
        return json(200, { ok: true, changed });
      }

      const agentMatch = /^\/api\/agents\/([^/]+)\/(stop|resume)$/.exec(pathname);
      if (agentMatch) {
        const agentId = decodeURIComponent(agentMatch[1]);
        try {
          if (agentMatch[2] === "stop") session.network.stopAgent(agentId);
          else session.network.resumeAgent(agentId);
        } catch (error) {
          if (error instanceof PolicyError) return json(404, { error: error.message });
          throw error;
        }
        return json(200, { ok: true, agentId, action: agentMatch[2] });
      }

      const attackMatch = /^\/api\/attack\/([^/]+)$/.exec(pathname);
      if (attackMatch) {
        const attackId = decodeURIComponent(attackMatch[1]);
        if (!isAttackId(attackId)) return json(404, { error: "Unknown attack." });
        if (session.attackBusy) return json(409, { error: "An attack is already running. Wait for it to finish." });
        session.attackBusy = true;
        const controller = new AbortController();
        session.attackAbort = controller;
        try {
          const report = await runAttack(attackId, { stepDelayMs: Math.min(30, defaultDelay), signal: controller.signal });
          if (controller.signal.aborted) throw new AttackCancelledError();
          const { worksheetHtml, ...stripped } = report;
          session.reports.set(report.id, { ...stripped, worksheetHtml });
          if (worksheetHtml) {
            session.sheets.set(report.id, { html: worksheetHtml, label: report.worksheetLabel ?? "Worksheet", correct: report.worksheetCorrect });
          } else {
            session.sheets.delete(report.id);
          }
          return json(200, { ok: true, report: { ...stripped, worksheetAvailable: !!worksheetHtml } });
        } catch (error) {
          if (error instanceof AttackCancelledError) {
            return json(200, { ok: true, cancelled: true, error: "Stopped by human: the attack was cancelled. No report was saved." });
          }
          throw error;
        } finally {
          if (session.attackAbort === controller) session.attackAbort = null;
          session.attackBusy = false;
          session.lastSeen = Date.now();
        }
      }

      return json(404, { error: "Unknown API route." });
    }

    return json(405, { error: "Method not allowed." });
  }

  return async function liveFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(rawUrl, globalThis.location.href);
    if (url.pathname.startsWith("/api/")) {
      const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
      return handleApi(url, method);
    }
    return originalFetch(input as any, init);
  };
}
