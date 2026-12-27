// Dependency-free HTTP server + per-visitor sessions. No database: refresh after
// inactivity or press Reset and a visitor gets a fresh network.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ATTACK_IDS, AttackCancelledError, isAttackId, runAttack, type AttackReport } from "./attacks.ts";
import { modeFromEnv } from "./ai.ts";
import { createBaseNetwork, worksheetTask, type DemoNetwork } from "./demo.ts";
import { PolicyError } from "./core/network.ts";
import type { TaskRecord } from "./core/types.ts";

const PUBLIC_DIR = fileURLToPath(new URL("../public/", import.meta.url));
const SESSION_TTL_MS = 4 * 60 * 60 * 1000;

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

export interface LipatServerOptions {
  /** Delay at every workflow checkpoint. Gives a human time to press Stop mid-task. */
  stepDelayMs?: number;
  env?: NodeJS.ProcessEnv;
}

type Json = Record<string, unknown>;

function newId(): string {
  return randomBytes(18).toString("base64url");
}

function sendJson(res: ServerResponse, status: number, body: unknown, extraHeaders: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extraHeaders,
  });
  res.end(text);
}

function readBody(req: IncomingMessage, limit = 64 * 1024): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? "").split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

function cookieFor(id: string): string {
  return `lipat_sid=${encodeURIComponent(id)}; Path=/; HttpOnly; SameSite=Lax`;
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
    skills: a.skills.map((s) => {
      const t = rep.skills.find((x) => x.skillId === s.id)!;
      return {
        id: s.id,
        level: s.level,
        accepted: t.accepted,
        rejected: t.rejected,
        acceptedCredit: t.acceptedCredit,
        rejectedCredit: t.rejectedCredit,
        base: t.base,
        penalty: t.penalty,
        score: t.score,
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

function stateFor(session: Session, env: NodeJS.ProcessEnv): Json {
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
    mode: modeFromEnv(env),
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

export function createLipatServer(options: LipatServerOptions = {}): Server {
  const env = options.env ?? process.env;
  const defaultDelay = options.stepDelayMs ?? Number(env.LIPAT_STEP_DELAY_MS ?? 240);
  const sessions = new Map<string, Session>();

  const makeSession = (): Session => {
    const base = createBaseNetwork({ stepDelayMs: defaultDelay, env });
    const session: Session = {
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
    sessions.set(session.id, session);
    return session;
  };

  const getSession = (req: IncomingMessage): { session: Session; fresh: boolean } => {
    const cookies = parseCookies(req.headers.cookie);
    const existing = cookies.lipat_sid ? sessions.get(cookies.lipat_sid) : undefined;
    if (existing) {
      existing.lastSeen = Date.now();
      return { session: existing, fresh: false };
    }
    return { session: makeSession(), fresh: true };
  };

  const cleanup = setInterval(() => {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const [id, s] of sessions) if (s.lastSeen < cutoff && !s.runningTaskId) sessions.delete(id);
  }, 30 * 60 * 1000);
  cleanup.unref();

  const server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;

    try {
      // ---------------------------------------------------------- static files
      if (method === "GET" && !pathname.startsWith("/api/")) {
        const files: Record<string, { file: string; type: string }> = {
          "/": { file: "index.html", type: "text/html; charset=utf-8" },
          "/app.js": { file: "app.js", type: "text/javascript; charset=utf-8" },
          "/styles.css": { file: "styles.css", type: "text/css; charset=utf-8" },
        };
        if (pathname === "/favicon.ico") {
          res.writeHead(204);
          res.end();
          return;
        }
        const entry = files[pathname];
        if (!entry) {
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          res.end("Not found");
          return;
        }
        const body = readFileSync(PUBLIC_DIR + entry.file);
        res.writeHead(200, {
          "content-type": entry.type,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
        });
        res.end(body);
        return;
      }

      if (!pathname.startsWith("/api/")) {
        sendJson(res, 404, { error: "Not found" });
        return;
      }

      // ------------------------------------------------------- session handling
      const { session, fresh } = getSession(req);
      const headers: Record<string, string> = fresh ? { "set-cookie": cookieFor(session.id) } : {};

      if (method === "GET" && pathname === "/api/state") {
        sendJson(res, 200, stateFor(session, env), headers);
        return;
      }

      if (method === "GET" && pathname === "/api/worksheet") {
        const completed = session.network.taskOrder
          .map((id) => session.network.tasks.get(id)!)
          .filter((t) => t.worksheetHtml)
          .at(-1);
        if (!completed?.worksheetHtml) {
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          res.end("No worksheet yet. Run the task first.");
          return;
        }
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          ...headers,
        });
        res.end(completed.worksheetHtml);
        return;
      }

      if (method === "GET" && pathname.startsWith("/api/attacks/") && pathname.endsWith("/worksheet")) {
        const parts = pathname.split("/");
        const attackId = parts[3];
        const sheet = session.sheets.get(attackId);
        if (!sheet) {
          sendJson(res, 404, { error: "No worksheet for that attack yet." }, headers);
          return;
        }
        res.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          ...headers,
        });
        res.end(sheet.html);
        return;
      }

      // ------------------------------------------------------------- mutations
      if (method === "POST") {
        // Drain small bodies even when unused, so keep-alive connections stay clean.
        try {
          await readBody(req);
        } catch (error) {
          sendJson(res, 413, { error: error instanceof Error ? error.message : "Bad request" }, headers);
          return;
        }

        if (pathname === "/api/reset") {
          const old = session;
          old.attackAbort?.abort();
          const next = makeSession();
          sessions.delete(old.id);
          sendJson(res, 200, stateFor(next, env), { "set-cookie": cookieFor(next.id) });
          return;
        }

        if (pathname === "/api/run") {
          if (session.runningTaskId) {
            sendJson(res, 409, { error: "A task is already running in this session." }, headers);
            return;
          }
          if (session.network.agents.size === 0) {
            sendJson(res, 409, { error: "No agents." }, headers);
            return;
          }
          const task = session.network.createTask(worksheetTask(session.teacher.id));
          const taskId = task.id;
          session.runningTaskId = taskId;
          sendJson(res, 202, { ok: true, taskId }, headers);
          // Run asynchronously; each await checkpoint lets stop or Stop all arrive.
          void session.orchestrator.runTask(taskId).finally(() => {
            if (session.runningTaskId === taskId) session.runningTaskId = null;
            session.lastSeen = Date.now();
          });
          return;
        }

        if (pathname === "/api/stop-all") {
          const changed = session.network.stopAll();
          // Stop all also cancels an attack run in the isolated attack network.
          const attackCancelled = !!session.attackAbort && !session.attackAbort.signal.aborted;
          session.attackAbort?.abort();
          sendJson(res, 200, { ok: true, changed, attackCancelled }, headers);
          return;
        }

        if (pathname === "/api/resume-all") {
          const changed = session.network.resumeAll();
          sendJson(res, 200, { ok: true, changed }, headers);
          return;
        }

        const agentMatch = /^\/api\/agents\/([^/]+)\/(stop|resume)$/.exec(pathname);
        if (agentMatch) {
          const agentId = decodeURIComponent(agentMatch[1]);
          try {
            if (agentMatch[2] === "stop") session.network.stopAgent(agentId);
            else session.network.resumeAgent(agentId);
          } catch (error) {
            if (error instanceof PolicyError) {
              sendJson(res, 404, { error: error.message }, headers);
              return;
            }
            throw error;
          }
          sendJson(res, 200, { ok: true, agentId, action: agentMatch[2] }, headers);
          return;
        }

        const attackMatch = /^\/api\/attack\/([^/]+)$/.exec(pathname);
        if (attackMatch) {
          const attackId = decodeURIComponent(attackMatch[1]);
          if (!isAttackId(attackId)) {
            sendJson(res, 404, { error: "Unknown attack." }, headers);
            return;
          }
          if (session.attackBusy) {
            sendJson(res, 409, { error: "An attack is already running. Wait for it to finish." }, headers);
            return;
          }
          session.attackBusy = true;
          const controller = new AbortController();
          session.attackAbort = controller;
          try {
            const report = await runAttack(attackId, { stepDelayMs: Math.min(30, defaultDelay), signal: controller.signal });
            if (controller.signal.aborted) throw new AttackCancelledError();
            const { worksheetHtml, ...stripped } = report;
            session.reports.set(report.id, { ...stripped, worksheetHtml });
            if (worksheetHtml) {
              session.sheets.set(report.id, {
                html: worksheetHtml,
                label: report.worksheetLabel ?? "Worksheet",
                correct: report.worksheetCorrect,
              });
            } else {
              session.sheets.delete(report.id);
            }
            const withFlag = { ...stripped, worksheetAvailable: !!worksheetHtml };
            sendJson(res, 200, { ok: true, report: withFlag }, headers);
          } catch (error) {
            if (error instanceof AttackCancelledError) {
              sendJson(res, 409, { ok: false, cancelled: true, error: "Stopped by human: the attack was cancelled. No report was saved." }, headers);
            } else {
              throw error;
            }
          } finally {
            if (session.attackAbort === controller) session.attackAbort = null;
            session.attackBusy = false;
            session.lastSeen = Date.now();
          }
          return;
        }

        sendJson(res, 404, { error: "Unknown API route." }, headers);
        return;
      }

      sendJson(res, 405, { error: "Method not allowed." }, headers);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Server error";
      if (!res.headersSent) sendJson(res, 500, { error: message });
      else res.end();
    }
  });

  server.on("close", () => clearInterval(cleanup));
  return server;
}

export async function startServer(): Promise<void> {
  const port = Number(process.env.PORT ?? 4173);
  const host = process.env.HOST ?? "127.0.0.1";
  const server = createLipatServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const mode = modeFromEnv(process.env);
  console.log(`Lipat is running at http://localhost:${port}`);
  console.log(`Mode: ${mode.label}`);
  console.log("Each visitor gets an isolated in-memory session. Press Ctrl+C to stop.");
}
