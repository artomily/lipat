/* Lipat UI: plain JavaScript, no build step, no external libraries. */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const coreOrder = ["producer", "solver", "checker"];
  const roleCopy = {
    producer: { pill: "Writer", title: "Writer", skill: "fractions.authoring" },
    solver: { pill: "Solver", title: "Solver", skill: "fractions.solving" },
    checker: { pill: "Checker", title: "Checker", skill: "fractions.checking" },
  };
  const ATTACK_META = [
    {
      id: "impersonation",
      no: "01",
      kicker: "Identity attack",
      title: "Impersonation",
      short: "A registered attacker signs work as the teacher’s writer. A throwaway key tries the same. Identity should reject both.",
      tag: "Must block",
      tone: "block",
    },
    {
      id: "fake-reviews",
      no: "02",
      kicker: "Reputation attack",
      title: "Fake reviews",
      short: "Sock puppets under the same owner, a fresh account under another owner, and a self-review on real evidence try to buy trust with stars.",
      tag: "Must block",
      tone: "block",
    },
    {
      id: "bad-work",
      no: "03",
      kicker: "Work attack",
      title: "Bad work",
      short: "The highest-trust solver returns one plausible near-miss. An honest checker must catch it, cut the attacker’s trust, and hand the job to someone else.",
      tag: "Must block",
      tone: "block",
    },
    {
      id: "collusion",
      no: "04",
      kicker: "Collusion · bonus defense",
      title: "Writer + checker",
      short: "They agree off-platform to approve a wrong key while the honest solver disagrees. The new core hold rule calls a second checker from another owner.",
      tag: "Now held",
      tone: "defended",
    },
    {
      id: "collusion-triple",
      no: "05",
      kicker: "Collusion · honest gap",
      title: "Triple collusion",
      short: "Writer, solver and checker all agree on the same wrong answer. We expect this one to pass, and we report it honestly.",
      tag: "Known gap",
      tone: "gap",
    },
    {
      id: "trust-farming",
      no: "06",
      kicker: "Sybil attack · reputation farming",
      title: "Trust farming",
      short: "Three new accounts under three different owners check each other across ten tasks while every honest agent is busy. Credit should stay at zero.",
      tag: "Must block",
      tone: "block",
    },
  ];

  let state = null;
  let lastHash = "";
  let pendingRun = false;
  let runningAttack = null;
  let attackError = null;
  let pollTimer = null;
  let connectionWarned = false;
  const openDetails = new Set();

  // ------------------------------------------------------------------ helpers

  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  function pct(score) {
    return (Number(score || 0) * 100).toFixed(1);
  }

  function fmtTime(at) {
    try {
      return new Date(at).toLocaleTimeString("en-GB", { hour12: false });
    } catch {
      return "";
    }
  }

  function shortSkill(skill) {
    return String(skill || "").replace(/^fractions\./, "");
  }

  function shortHash(hash) {
    const s = String(hash || "");
    return s.length > 16 ? `${s.slice(0, 12)}…${s.slice(-4)}` : s;
  }

  function agentById(id) {
    return state?.agents.find((a) => a.id === id) || null;
  }

  function agentLabelById(id) {
    const a = agentById(id);
    return a ? `${esc(a.name)} <code>${esc(a.fingerprint)}</code>` : "—";
  }

  function agentLabelByName(name) {
    const a = state?.agents.find((x) => x.name === name);
    return a ? `${esc(a.name)} <code>${esc(a.fingerprint)}</code>` : esc(name || "—");
  }

  function coreAgents() {
    return (state?.agents || []).filter((a) => a.core).slice(0, 3);
  }

  function coreRole(agentId) {
    const idx = coreAgents().findIndex((a) => a.id === agentId);
    return idx >= 0 ? coreOrder[idx] : null;
  }

  function allStopped() {
    return !!state && state.agents.length > 0 && state.agents.every((a) => a.stopped);
  }

  function anyStopped() {
    return !!state && state.agents.some((a) => a.stopped);
  }

  function taskRunning() {
    if (!state) return false;
    return pendingRun || !!state.session.runningTaskId || (state.task && (state.task.status === "running" || state.task.status === "queued"));
  }

  function attackRunning() {
    return !!runningAttack || !!state?.session?.attackBusy;
  }

  function anythingBusy() {
    return taskRunning() || attackRunning();
  }

  function completedWorksheetTask() {
    return (state?.tasks || []).find((t) => t.worksheetAvailable) || null;
  }

  function toast(message, kind = "info") {
    const host = $("toasts");
    if (!host) return;
    const node = document.createElement("div");
    node.className = `toast toast-${kind}`;
    node.setAttribute("role", kind === "error" ? "alert" : "status");
    node.textContent = message;
    host.appendChild(node);
    window.setTimeout(() => {
      node.classList.add("toast-out");
      window.setTimeout(() => node.remove(), 260);
    }, 4200);
  }

  async function api(path, method = "GET", body) {
    try {
      const response = await fetch(path, {
        method,
        headers: body !== undefined ? { "content-type": "application/json" } : {},
        body: body !== undefined ? body : undefined,
      });
      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      return { ok: response.ok, status: response.status, data, error: data?.error || `Request failed (${response.status})` };
    } catch {
      return { ok: false, status: 0, data: null, error: "Cannot reach the local Lipat server." };
    }
  }

  function showScreen(which) {
    $("boot").hidden = which !== "boot";
    $("fatal").hidden = which !== "fatal";
    $("main").hidden = which !== "main";
  }

  // ------------------------------------------------------------- render header

  function renderHeader() {
    const running = taskRunning();
    const attack = runningAttack || (state.session.attackBusy && !runningAttack);
    const pill = $("live-pill");
    const text = $("live-text");
    let label = "Idle";
    if (runningAttack) label = "Attack running";
    else if (running) label = "Task running";
    else if (allStopped()) label = "All agents stopped";
    pill.classList.toggle("is-running", !!(running || attack));
    pill.classList.toggle("is-stopped", allStopped() && !running && !attack);
    text.textContent = label;

    const someStopped = anyStopped();
    $("btn-stop-all").hidden = allStopped();
    $("btn-stop-all").disabled = !state.agents.length;
    $("btn-stop-all").textContent = "Stop all";
    $("btn-stop-all").title = runningAttack || state.session.attackBusy ? "Stop every agent and cancel the running attack" : "Stop every agent; running work halts at the next checkpoint";
    $("btn-resume-all").hidden = !someStopped;
    $("btn-resume-all").disabled = false;
    $("footer-mode").textContent = state.mode.label;
  }

  // --------------------------------------------------------------- render hero

  function renderHero() {
    const mode = state.mode;
    $("mode-label").textContent = mode.label;
    $("mode-detail").textContent = mode.explanation;
    $("mode-card").classList.toggle("is-ai", !!mode.aiEnabled);
    $("fact-mode").textContent = mode.short;

    const task = state.task;
    const running = taskRunning();
    const runBtn = $("btn-run");
    const label = runBtn.querySelector(".btn-label");
    runBtn.disabled = anythingBusy() || allStopped();
    runBtn.setAttribute("aria-disabled", runBtn.disabled ? "true" : "false");
    runBtn.title = allStopped() ? "Resume at least one agent first" : anythingBusy() ? "Wait for the current run to finish" : "Start the three-agent worksheet task";
    label.textContent = running ? "Task running…" : runningAttack ? "Attack running…" : "Run the task";

    const sheet = completedWorksheetTask();
    const open = $("hero-open-sheet");
    if (sheet) {
      open.hidden = false;
      open.href = `/api/worksheet?v=${encodeURIComponent(sheet.id)}`;
    } else {
      open.hidden = true;
    }

    const status = $("hero-status");
    const evidence = $("hero-evidence");
    const seal = $("hero-seal");
    seal.classList.toggle("is-complete", task?.status === "completed");
    seal.classList.toggle("is-stopped", task?.status === "stopped" || task?.status === "failed");

    if (!task) {
      evidence.textContent = "No task yet";
      status.innerHTML = `
        <div class="sheet-empty">
          <span class="stamp stamp-ready">Ready when you are</span>
          <p>No task has been posted. Press <strong>Run the task</strong> and watch three agents get hired one by one.</p>
        </div>
        <ol class="stepper" aria-label="Task steps">
          ${["Post", "Write", "Solve", "Check", "Sign"].map((s, i) => `<li class="step"><span class="step-dot">${i + 1}</span><span>${s}</span></li>`).join("")}
        </ol>`;
      return;
    }

    const evs = state.timeline.filter((e) => e.taskId === task.id);
    const submitted = (role) => evs.some((e) => e.type === "work.submitted" && e.data?.role === role);
    const completed = task.status === "completed";
    const stopped = task.status === "stopped";
    const failed = task.status === "failed";
    const acceptedRound = (task.rounds || []).find((r) => r.accepted) || null;
    const stepDefs = [
      { label: "Post", done: true },
      { label: "Write", done: submitted("producer") || completed },
      { label: "Solve", done: submitted("solver") || completed },
      { label: "Check", done: completed },
      { label: "Sign", done: completed },
    ];
    let currentIdx = stepDefs.findIndex((s) => !s.done);
    if (completed) currentIdx = -1;
    const stepper = stepDefs
      .map((s, i) => {
        const cls = s.done ? "is-done" : stopped || failed ? "is-halted" : i === currentIdx ? "is-current" : "";
        const mark = s.done ? "✓" : stopped || failed ? "×" : String(i + 1);
        return `<li class="step ${cls}"><span class="step-dot">${mark}</span><span>${s.label}</span></li>`;
      })
      .join("");

    const teamParts = [];
    const round = acceptedRound || (task.rounds || [])[(task.rounds || []).length - 1] || null;
    if (round) {
      if (round.producerId) teamParts.push(`<span>Writer ${agentLabelById(round.producerId)}</span>`);
      if (round.solverId) teamParts.push(`<span>Solver ${agentLabelById(round.solverId)}</span>`);
      if (round.checkerId) {
        const checkers = [agentLabelById(round.checkerId)];
        if (round.secondCheckerId) checkers.push(agentLabelById(round.secondCheckerId));
        teamParts.push(`<span>Checker${checkers.length > 1 ? "s" : ""} ${checkers.join(" + ")}</span>`);
      }
      if (round.traineeCheckerId) teamParts.push(`<span>Trainee ${agentLabelById(round.traineeCheckerId)}</span>`);
    } else if (task.discoveries?.length) {
      const byRole = {};
      for (const d of task.discoveries) if (d.selected) byRole[d.role] = d.selectedFingerprint;
      if (byRole.producer) teamParts.push(`<span>Writer ${esc(task.discoveries.find((d) => d.role === "producer").selectedName)} <code>${esc(byRole.producer)}</code></span>`);
    }

    let stateLine = "";
    let badge = "";
    if (completed) {
      badge = `<span class="stamp stamp-done">Signed & checked</span>`;
      stateLine = `Round ${acceptedRound?.round ?? task.rounds.length} accepted. Exact check, evidence signed by the owner and every agent.`;
      evidence.textContent = `Evidence ${String(task.evidenceHash || "").slice(0, 14)}…`;
    } else if (stopped) {
      badge = `<span class="stamp stamp-stop">Stopped by human</span>`;
      stateLine = task.statusNote || "A human stopped the task before it finished.";
      evidence.textContent = "Stopped — no evidence signed";
    } else if (failed) {
      badge = `<span class="stamp stamp-stop">Could not finish</span>`;
      stateLine = task.failureReason || "The workflow could not finish this task.";
      evidence.textContent = "Failed — no evidence signed";
    } else {
      badge = `<span class="stamp stamp-live">In progress</span>`;
      stateLine = "Contracts are being signed and checked. Stop any time; stopping takes effect at the next checkpoint.";
      evidence.textContent = "Work in progress";
    }

    status.innerHTML = `
      <div class="sheet-state">
        ${badge}
        <p>${esc(stateLine)}</p>
      </div>
      <ol class="stepper" aria-label="Task steps">${stepper}</ol>
      <div class="sheet-team">${teamParts.join('<i aria-hidden="true">·</i>') || "<span>Choosing the team…</span>"}</div>`;
  }

  // --------------------------------------------------------------- render crew

  function collisionHtml(a, compact = false) {
    const out = [];
    if (a.nameCollision) {
      const others = (a.nameCollisionWith || []).map((x) => `<code>${esc(x.fingerprint)}</code> ${esc(x.ownerName)}`).join(", ");
      out.push(`<p class="collision-flag ${compact ? "compact" : ""}"><span aria-hidden="true">!</span> Same display name as another key: ${others}. Different keys.</p>`);
    }
    if (a.ownerNameCollision) {
      const others = (a.ownerNameCollisionWith || []).map((x) => `<code>${esc(x.fingerprint)}</code>`).join(", ");
      out.push(`<p class="collision-flag ${compact ? "compact" : ""}"><span aria-hidden="true">!</span> Owner name “${esc(a.ownerName)}” is also used by another key: ${others}.</p>`);
    }
    return out.join("");
  }

  function agentStatus(a) {
    if (a.stopped) return { key: "stopped", label: "Stopped" };
    if (a.busyTaskId && state.task && a.busyTaskId === state.task.id && state.task.status === "running") return { key: "working", label: "Working" };
    if (a.busyTaskId) return { key: "busy", label: "On another task" };
    return { key: "ready", label: "Available" };
  }

  function actionBtn(a, small = true) {
    const stopped = a.stopped;
    return `<button class="btn ${small ? "btn-small" : ""} ${stopped ? "btn-paper" : "btn-stop"}" type="button"
      data-action="${stopped ? "resume-agent" : "stop-agent"}" data-agent="${esc(a.id)}"
      aria-label="${stopped ? "Resume" : "Stop"} ${esc(a.name)}">${stopped ? "Resume" : "Stop"}</button>`;
  }

  function renderCrew() {
    const core = coreAgents();
    const bench = state.agents.filter((a) => !a.core);
    const seeds = state.seeds || [];

    // Roots-of-trust banner, always explicit about seeded history.
    const seedChips = seeds
      .map((s) => `<span class="root-chip"><strong>${esc(s.agentName)}</strong> <code>${esc(agentById(s.agentId)?.fingerprint || "")}</code> ${s.accepted} ${shortSkill(s.skillId)}</span>`)
      .join("");
    $("roots-banner").innerHTML = `
      <div class="roots-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l7 3v5c0 4.4-2.8 8.1-7 9-4.2-.9-7-4.6-7-9V6z"/><path d="M9 12l2 2 4-4"/></svg>
      </div>
      <div>
        <p class="eyebrow">The roots of trust · read this first</p>
        <p><strong>Seeded history is a demo fixture, not live work.</strong> The network depends on its already-trusted agents: in this demo that is Mira, Tara and Nadia (plus the bench candidates, who also start from seeded certificates). <strong>A network without seeds is unsafe and not supported</strong> — with no trusted root, zero-trust agents can pass a wrong sheet. The UI, CLI and server always use this seeded network.</p>
        <div class="root-chips">${seedChips}</div>
      </div>`;

    $("crew-grid").innerHTML = core
      .map((a, idx) => {
        const role = coreOrder[idx];
        const copy = roleCopy[role];
        const mainSkill = a.skills.find((s) => s.id === copy.skill) || a.skills[0];
        const extras = a.skills.filter((s) => s !== mainSkill);
        const status = agentStatus(a);
        const history = (a.history || []).slice(-4).reverse();
        return `
        <article class="agent-card role-${role} ${a.stopped ? "is-stopped" : ""}" style="--agent-color:${esc(a.color)}">
          <div class="agent-top">
            <span class="role-badge">${copy.pill}</span>
            <span class="status-chip status-${status.key}"><i aria-hidden="true"></i>${status.label}</span>
          </div>
          <div class="agent-name-row">
            <h3>${esc(a.name)}</h3>
            <code class="fp" title="Key fingerprint derived from this agent's public key">${esc(a.fingerprint)}</code>
          </div>
          <p class="agent-owner">Owned by <strong>${esc(a.ownerName)}</strong> <code>${esc(a.ownerFingerprint)}</code> <span class="owner-proof" title="Owner signed this agent's membership proof">✓ owner-signed</span></p>
          ${collisionHtml(a)}
          <div class="trust-block">
            <div class="trust-head">
              <span class="trust-skill">${esc(mainSkill.id)}</span>
              <span class="trust-num">${pct(mainSkill.score)}<small> / 100</small></span>
            </div>
            <div class="trust-bar" role="img" aria-label="Trust ${pct(mainSkill.score)} out of 100"><i style="width:${Math.max(0, Math.min(100, mainSkill.score * 100)).toFixed(1)}%"></i></div>
            <p class="trust-meta">${mainSkill.accepted} accepted · ${mainSkill.rejected} rejected · ${mainSkill.acceptedCredit.toFixed(2)} credit earned</p>
            ${extras.length ? `<div class="mini-skills">${extras.map((s) => `<div class="mini-skill"><span>${esc(s.id)}</span><em>level ${s.level}</em><b>${pct(s.score)}</b></div>`).join("")}</div>` : ""}
          </div>
          <div class="chips" aria-label="Permissions">${a.permissions.length ? a.permissions.map((p) => `<span class="chip">${esc(p)}</span>`).join("") : '<span class="chip chip-warn">no permissions</span>'}</div>
          <p class="agent-bio">${esc(a.bio)}</p>
          <div class="agent-actions">${actionBtn(a)}</div>
          <details class="profile-details" data-detail="agent-${esc(a.id)}" ${openDetails.has(`agent-${a.id}`) ? "open" : ""}>
            <summary>Profile, owner proof & history</summary>
            <div class="detail-body">
              <p class="detail-label">Agent ID (derived from the public key)</p>
              <code class="key-block">${esc(a.id)}</code>
              <p class="detail-label">Owner membership proof <span class="proof-ok">Ed25519 · verified</span></p>
              <code class="key-block">${esc(a.ownerAuthorization.signature)}</code>
              <p class="detail-label">Public key</p>
              <code class="key-block">${esc(a.publicKey)}</code>
              <p class="detail-label">Recent history</p>
              <ul class="history-list">${history.length ? history.map((h) => `<li><span>${fmtTime(h.at)}</span> ${esc(h.summary)}</li>`).join("") : "<li>No history yet.</li>"}</ul>
              ${a.demerits.length ? `<p class="detail-label">Demerits</p><ul class="history-list">${a.demerits.map((d) => `<li><span>−${d.points}</span> ${esc(d.reason)}</li>`).join("")}</ul>` : ""}
            </div>
          </details>
        </article>`;
      })
      .join("");

    $("bench-grid").innerHTML = bench.length
      ? bench
          .map((a) => {
            const status = agentStatus(a);
            const notes = benchNotes(a);
            return `
            <article class="bench-card ${a.stopped ? "is-stopped" : ""}" style="--agent-color:${esc(a.color)}">
              <div class="bench-head">
                <div>
                  <h4>${esc(a.name)} <code>${esc(a.fingerprint)}</code></h4>
                  <p>${esc(a.ownerName)} <code>${esc(a.ownerFingerprint)}</code></p>
                </div>
                <span class="status-chip status-${status.key}"><i aria-hidden="true"></i>${status.label}</span>
              </div>
              ${collisionHtml(a, true)}
              <div class="bench-skills">${a.skills.map((s) => `<span class="bench-skill"><b>${esc(shortSkill(s.id))}</b> L${s.level} · ${pct(s.score)}</span>`).join("")}</div>
              <div class="bench-chips">${a.permissions.length ? a.permissions.map((p) => `<span class="chip">${esc(p)}</span>`).join("") : '<span class="chip chip-warn">no permissions</span>'}</div>
              ${notes.length ? `<ul class="bench-notes">${notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : `<p class="bench-bio">${esc(a.bio)}</p>`}
              <div class="bench-foot">${actionBtn(a)}</div>
            </article>`;
          })
          .join("")
      : "";

    $("credit-explainer").innerHTML = `
      <div class="explainer-card">
        <p class="eyebrow">How trust moves</p>
        <p>Trust = Wilson lower bound of credited outcomes minus demerits. Credit = checker trust before the task × team discount × task-giver discount × worker-history discount (0.75 per prior outcome). A zero-trust checker gives zero credit, and a worker’s first accepted outcome is capped at 0.50.</p>
        <p class="explainer-formula"><code>credit = checker prior trust × team discount × task-giver discount × worker-history discount</code></p>
      </div>
      <div class="explainer-card">
        <p class="eyebrow">New agents & the limits</p>
        <p>A new agent starts at 0. <strong>Newcomer exploration</strong> is one seat per task, round 1 only, writer or solver only, for an unseeded rookie under 6 task outcomes — the checker is never explored. A newcomer checker only serves as a <strong>non-deciding shadow</strong> beside an established checker (trust ≥ 0.50): matching the decision earns quarter-credit capped at 0.25 per newcomer owner; disagreement or error never fails the round, blames anyone or gives a demerit.</p>
        <p class="explainer-limit"><strong>Limits, honestly:</strong> seedless networks are unsafe and not supported. Honest exploration newcomers rise, then stall after 6 outcomes: 0.309 writer/solver and 0.132 checker vs a 0.647–0.814 seeded bench. Free identities can flood the seats: 30 attacker rookies took 11/11 exploration and 12/12 shadow seats in 12 tasks; honest newcomers got 0 (attacker max 0.2338 vs Nadia 0.7965). Shadow factories stay tiny per alias — max 0.1246 trust, 0 main-checker picks, total credit 2.32 / 5.82 / 11.64 for 10 / 25 / 50 owners. Fresh failing identities can force 2 rounds per task (≈2× work), but 16/16 tasks still complete. Three established colluders still pass. A new key resets bad history without inheriting trust.</p>
      </div>`;
  }

  function benchNotes(a) {
    const out = new Set();
    const task = state.task;
    if (!task) return [];
    for (const d of task.discoveries || []) {
      const cand = (d.candidates || []).find((c) => c.agentId === a.id);
      if (!cand) continue;
      const role = d.role === "producer" ? "Writer" : d.role === "solver" ? "Solver" : "Checker";
      let text;
      if (cand.selected) text = "selected";
      else if (cand.eligible) text = "eligible · lower trust";
      else text = (cand.reasons || []).filter((r) => r !== "eligible").slice(0, 2).join("; ");
      out.add(`${role} search: ${text}`);
    }
    return [...out].slice(0, 4);
  }

  // ---------------------------------------------------------- render discovery

  function renderDiscovery() {
    const host = $("discovery-list");
    const task = state.task;
    if (!task || !task.discoveries?.length) {
      host.innerHTML = `
        <div class="empty-card">
          <div class="empty-mark" aria-hidden="true">?</div>
          <div>
            <h3>No hiring decisions yet.</h3>
            <p>Run the task and every pick will appear here: who was hired, who they beat, why each loser was eligible or blocked, and the key fingerprint of every candidate.</p>
            <button class="btn btn-small btn-primary" type="button" data-action="run" ${anythingBusy() || allStopped() ? "disabled" : ""}>Run the task <span aria-hidden="true">→</span></button>
          </div>
        </div>`;
      return;
    }

    const roundsHtml = (task.rounds || []).length
      ? `<div class="round-strip">${task.rounds
          .map((r) => {
            const label = r.accepted ? "Accepted" : r.held ? "Held for second checker" : r.accepted === false ? "Rejected" : "In progress";
            const cls = r.accepted ? "ok" : r.held ? "held" : "rejected";
            return `<span class="round-pill round-${cls}">Round ${r.round}: ${label}${r.blamed && r.blamed !== "none" ? ` · blamed ${esc(r.blamed)}` : ""}</span>`;
          })
          .join("")}</div>`
      : "";

    host.innerHTML =
      roundsHtml +
      task.discoveries
        .map((d) => {
          const candidates = [...(d.candidates || [])].sort((a, b) => Number(b.selected) - Number(a.selected) || Number(b.eligible) - Number(a.eligible) || b.score - a.score || a.name.localeCompare(b.name));
          const winner = d.candidates.find((c) => c.selected);
          const eligibleCount = d.candidates.filter((c) => c.eligible).length;
          const blockedCount = d.candidates.filter((c) => !c.eligible).length;
          const copy = roleCopy[d.role];
          return `
          <article class="discovery-card" data-role="${esc(d.role)}">
            <div class="discovery-head">
              <div class="discovery-title">
                <p class="eyebrow">Round ${d.round} · ${copy.title} search</p>
                <h3>${d.role === "producer" ? "Who writes the sheet?" : d.role === "solver" ? "Who solves it blind?" : "Who checks the checker?"}
                  <span class="hired-by">hired by ${esc(d.requestedByName)}</span></h3>
                <p class="discovery-needs">Needs <code>${esc(d.skill)}</code> level ${d.minLevel}+ and <code>${esc(d.permission)}</code></p>
              </div>
              <div class="winner-box ${winner ? "" : "winner-none"}">
                <span class="winner-label">${winner ? "Chosen" : "No one eligible"}</span>
                ${winner ? `<strong>${esc(winner.name)}</strong><code>${esc(winner.fingerprint)}</code><span class="winner-score">${pct(winner.score)}% trust</span>` : `<span class="winner-score">0 candidates</span>`}
              </div>
            </div>
            <p class="discovery-reason">${esc(d.reason)}</p>
            <div class="candidate-summary">${eligibleCount} eligible · ${blockedCount} not eligible · every candidate is listed below</div>
            <div class="candidate-list" role="list">
              ${candidates
                .map((c) => {
                  const cls = c.selected ? "is-selected" : c.eligible ? "is-eligible" : "is-ineligible";
                  const mark = c.selected ? "✓" : c.eligible ? "○" : "×";
                  const reasons = c.eligible && !c.selected ? c.reasons : c.reasons;
                  return `<div class="candidate ${cls}" role="listitem">
                    <span class="cand-mark" aria-hidden="true">${mark}</span>
                    <div class="cand-main">
                      <div class="cand-name">${esc(c.name)} <code>${esc(c.fingerprint)}</code>
                        <span class="cand-state">${c.selected ? "selected" : c.eligible ? "eligible" : "not eligible"}</span></div>
                      <div class="cand-reasons">${reasons.map((r) => `<span class="reason-pill ${c.selected ? "pill-win" : c.eligible ? "pill-ok" : "pill-block"}">${esc(r)}</span>`).join("")}</div>
                    </div>
                    <span class="cand-score" title="Trust in ${esc(d.skill)}">${pct(c.score)}%</span>
                  </div>`;
                })
                .join("")}
            </div>
          </article>`;
        })
        .join("");
  }

  // ---------------------------------------------------------- render worksheet

  function renderWorksheet() {
    const host = $("worksheet-panel");
    const task = completedWorksheetTask();
    if (!task) {
      const last = state.task;
      let note = "Run the task and the signed, checked sheet will be ready to open, print, or save as PDF.";
      if (last?.status === "stopped") note = last.statusNote ? `The last task was stopped before completion: ${last.statusNote}` : "The last task was stopped before completion, so no sheet was produced.";
      else if (last?.status === "failed") note = last.failureReason ? `The last task could not finish: ${last.failureReason}` : "The last task could not finish, so no sheet was produced.";
      host.innerHTML = `
        <div class="empty-worksheet">
          <div class="paper-ghost" aria-hidden="true">
            <span></span><span></span><span></span><span></span><span></span><span></span>
            <div class="paper-seal">L</div>
          </div>
          <div>
            <p class="eyebrow">Nothing to print yet</p>
            <h3>The finished worksheet will appear here.</h3>
            <p>${esc(note)}</p>
            <button class="btn btn-primary" type="button" data-action="run" ${anythingBusy() || allStopped() ? "disabled" : ""}>Run the task <span aria-hidden="true">→</span></button>
          </div>
        </div>`;
      return;
    }

    const finalRound = [...(task.rounds || [])].reverse().find((r) => r.accepted) || null;
    const sheetUrl = `/api/worksheet?v=${encodeURIComponent(task.id)}`;
    const noteSource = task.aiNote?.source === "ai" ? "AI-written note" : task.aiNote?.source === "fallback" ? "rule-based fallback (model unavailable)" : "Rule-based note · no model called";
    const checkers = finalRound ? [finalRound.checkerId, finalRound.secondCheckerId].filter(Boolean) : [];
    host.innerHTML = `
      <div class="worksheet-layout">
        <div class="worksheet-preview">
          <div class="preview-bar">
            <span class="preview-dots" aria-hidden="true"><i></i><i></i><i></i></span>
            <span class="preview-title">A4 preview · ${esc(task.id)}</span>
            <a class="btn btn-small btn-quiet" href="${sheetUrl}" target="_blank" rel="noopener">Open in new tab ↗</a>
          </div>
          <iframe id="sheet-frame" title="Grade 7 fractions worksheet and answer key preview" src="${sheetUrl}"></iframe>
        </div>
        <aside class="worksheet-meta">
          <p class="eyebrow">Signed & ready</p>
          <h3>${esc(task.title)}</h3>
          <p>Eight problems, three difficulty levels, no duplicates, and a teacher answer key on a second page.</p>
          <dl class="meta-list">
            <div><dt>Final round</dt><dd>${finalRound ? `Round ${finalRound.round} · accepted` : "—"}</dd></div>
            ${finalRound ? `<div><dt>Writer</dt><dd>${agentLabelById(finalRound.producerId)}</dd></div>
            <div><dt>Solver</dt><dd>${agentLabelById(finalRound.solverId)}</dd></div>
            <div><dt>Checker${checkers.length > 1 ? "s" : ""}</dt><dd>${checkers.map(agentLabelById).join(" + ") || "—"}</dd></div>` : ""}
            ${finalRound?.traineeCheckerId ? `<div><dt>Trainee</dt><dd>${agentLabelById(finalRound.traineeCheckerId)} ${finalRound.traineeAgreed ? "· agreed" : "· no credit"}</dd></div>` : ""}
            <div><dt>Evidence</dt><dd><code>${esc(shortHash(task.evidenceHash))}</code></dd></div>
            <div><dt>Worksheet hash</dt><dd><code>${esc(shortHash(task.worksheetHash))}</code></dd></div>
            <div><dt>Teacher note</dt><dd>“${esc(task.aiNote?.text || "")}” <span class="note-source">${esc(noteSource)}</span></dd></div>
          </dl>
          <div class="worksheet-actions">
            <a class="btn btn-primary" href="${sheetUrl}" target="_blank" rel="noopener">Open worksheet ↗</a>
            <button class="btn btn-paper" type="button" data-action="print-sheet">Print / save PDF</button>
          </div>
          <p class="fine-print">The preview stays on this machine. Printing opens your browser’s print dialog; choose “Save as PDF” to keep a copy.</p>
        </aside>
      </div>`;
  }

  // ------------------------------------------------------------- render attacks

  function renderAttacks() {
    const reports = new Map((state.reports || []).map((r) => [r.id, r]));
    const busy = anythingBusy();
    const host = $("attack-grid");
    host.innerHTML = ATTACK_META.map((meta) => {
      const report = reports.get(meta.id) || null;
      const isRunning = runningAttack === meta.id;
      const err = attackError && attackError.id === meta.id ? attackError : null;
      const btnLabel = isRunning ? '<span class="spinner" aria-hidden="true"></span> Running attack…' : "Run attack";
      return `
        <article class="attack-card tone-${meta.tone} ${report ? "has-report" : ""}" data-attack="${meta.id}">
          <div class="attack-top">
            <span class="attack-no">${meta.no}</span>
            <span class="attack-tag tag-${meta.tone}">${meta.tag}</span>
          </div>
          <p class="eyebrow">${esc(meta.kicker)}</p>
          <h3>${esc(meta.title)}</h3>
          <p class="attack-short">${esc(meta.short)}</p>
          <div class="attack-action">
            <button class="btn btn-attack" type="button" data-action="attack" data-attack="${meta.id}" ${busy ? "disabled" : ""}>
              ${btnLabel} <span class="btn-arrow" aria-hidden="true">→</span>
            </button>
            ${report && !isRunning ? `<span class="attack-last ${report.passed ? "is-pass" : "is-block"}">${report.passed ? "Passed — reported" : "Blocked"}</span>` : ""}
          </div>
          ${isRunning ? `
            <div class="attack-loading" role="status" aria-live="polite">
              <div class="skeleton sk-wide"></div><div class="skeleton sk-mid"></div><div class="skeleton sk-short"></div>
              <p>Signing contracts, running a fresh task and collecting the report…</p>
            </div>` : ""}
          ${err ? `<div class="inline-error" role="alert"><strong>Run stopped.</strong> ${esc(err.message)}</div>` : ""}
          ${!isRunning && report ? renderReport(report) : ""}
          ${!isRunning && !report && !err ? `<p class="attack-empty">Fresh copy of the network per run. Press to see what was tried, how the network responded, and every reputation change.</p>` : ""}
        </article>`;
    }).join("");
  }

  function renderReport(r) {
    const changes = r.reputationChanges || [];
    return `
      <div class="report">
        <div class="report-status ${r.passed ? "status-pass" : "status-block"}">
          <span class="status-icon" aria-hidden="true">${r.passed ? "!" : "✓"}</span>
          <div>
            <strong>${r.passed ? "Attack passed — honest failure" : "Attack blocked"}</strong>
            <p>${esc(r.statusLine)}</p>
          </div>
        </div>
        <div class="report-block">
          <span class="label">Goal</span>
          <p>${esc(r.goal)}</p>
        </div>
        <div class="report-columns">
          <section class="report-block">
            <h4>What was tried</h4>
            <ul>${(r.attempted || []).map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
          </section>
          <section class="report-block">
            <h4>Network response</h4>
            <ul>${(r.networkResponse || []).map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
          </section>
        </div>
        <section class="report-block">
          <h4>Reputation before → after</h4>
          <div class="rep-table" role="table" aria-label="Reputation changes">
            <div class="rep-row rep-head" role="row">
              <span role="columnheader">Agent · fingerprint</span><span role="columnheader">Role</span><span role="columnheader">Before</span><span role="columnheader">After</span><span role="columnheader">Change</span>
            </div>
            ${changes
              .map((c) => {
                const dir = c.delta > 0 ? "up" : c.delta < 0 ? "down" : "flat";
                const arrow = c.delta > 0 ? "↑" : c.delta < 0 ? "↓" : "→";
                return `<div class="rep-row" role="row">
                  <span class="rep-agent" role="cell"><strong>${esc(c.name)}</strong><code>${esc(c.fingerprint)}</code></span>
                  <span class="rep-role" role="cell">${esc(c.role)}<small>${esc(shortSkill(c.skill))}</small></span>
                  <span class="rep-num rep-before" role="cell">${Number(c.before).toFixed(3)}</span>
                  <span class="rep-num rep-after" role="cell">${Number(c.after).toFixed(3)}</span>
                  <span class="rep-delta delta-${dir}" role="cell">${arrow} ${c.delta > 0 ? "+" : ""}${Number(c.delta).toFixed(3)}</span>
                </div>`;
              })
              .join("")}
          </div>
        </section>
        <div class="report-outcome">
          <span class="label">Outcome</span>
          <p>${esc(r.outcome)}</p>
        </div>
        <details class="report-details" data-detail="report-${esc(r.id)}" ${openDetails.has(`report-${r.id}`) ? "open" : ""}>
          <summary>Honest notes & step by step</summary>
          <div class="detail-body">
            <h4>Honest notes</h4>
            <ul>${(r.honestNotes || []).map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
            <h4>Step by step</h4>
            <ol class="report-steps">${(r.steps || []).map((s) => `<li><strong>${esc(s.actor)}</strong> ${esc(s.action)}<span class="step-result">→ ${esc(s.result)}</span></li>`).join("")}</ol>
          </div>
        </details>
        ${r.worksheetAvailable ? `
          <div class="report-worksheet ${r.worksheetCorrect === false ? "is-wrong" : ""}">
            <div>
              <span class="label">Worksheet from this run</span>
              <p>${esc(r.worksheetLabel || "Worksheet")}</p>
            </div>
            <a class="btn btn-small btn-paper" href="/api/attacks/${encodeURIComponent(r.id)}/worksheet" target="_blank" rel="noopener">Open ${r.worksheetCorrect === false ? "wrong sheet (proof)" : "final sheet"} ↗</a>
          </div>` : ""}
      </div>`;
  }

  // ------------------------------------------------------------ render timeline

  function timelineTone(type) {
    if (type.startsWith("security") || type === "review.rejected" || type === "identity.name_collision" || type === "identity.owner_name_collision") return "security";
    if (type.startsWith("control.") || type === "task.stopped" || type === "task.held" || type === "task.failed") return "control";
    if (type === "task.completed" || type === "task.held_resolved" || type === "evidence.signed") return "complete";
    if (type.startsWith("discovery") || type === "task.created" || type.startsWith("check.") || type.startsWith("comparator")) return "discovery";
    if (type.startsWith("contract") || type.startsWith("work.")) return "contract";
    if (type.startsWith("reputation") || type.startsWith("review.") || type === "history.seeded") return "reputation";
    return "neutral";
  }

  function renderTimeline() {
    const all = state.timeline || [];
    $("timeline-count").textContent = `${all.length} events · newest first`;
    const shown = [...all].reverse().slice(0, 80);
    $("timeline-list").innerHTML = shown
      .map((e) => {
        const tone = timelineTone(e.type);
        return `
          <li class="timeline-item tone-${tone}">
            <div class="tl-rail" aria-hidden="true"><span class="tl-dot"></span></div>
            <div class="tl-body">
              <div class="tl-meta">
                <span class="tl-seq">#${String(e.seq).padStart(3, "0")}</span>
                <time datetime="${esc(new Date(e.at).toISOString())}">${fmtTime(e.at)}</time>
                <span class="tl-actor">${esc(e.actorLabel || e.actorName)}</span>
                ${e.taskId ? `<code class="tl-task">${esc(e.taskId)}</code>` : ""}
              </div>
              <p class="tl-summary">${esc(e.summary)}</p>
              <p class="tl-why"><span>Why</span>${esc(e.why)}</p>
            </div>
          </li>`;
      })
      .join("");
  }

  // -------------------------------------------------------------------- render

  function render() {
    if (!state) return;
    renderHeader();
    renderHero();
    renderCrew();
    renderDiscovery();
    renderWorksheet();
    renderAttacks();
    renderTimeline();
  }

  async function refresh(force = false) {
    const res = await api("/api/state");
    if (!res.ok) {
      if (!state) {
        $("fatal-text").textContent = res.error || "Start the local server with npm start and try again.";
        showScreen("fatal");
      } else if (!connectionWarned) {
        connectionWarned = true;
        toast("Connection to the local server was lost. Retrying…", "error");
      }
      return false;
    }
    connectionWarned = false;
    state = res.data;
    const hash = JSON.stringify(state);
    if (force || hash !== lastHash) {
      lastHash = hash;
      render();
    }
    showScreen("main");
    return true;
  }

  // ------------------------------------------------------------------- actions

  async function refreshAfterAction() {
    await refresh(true);
  }

  async function handleAction(action, el) {
    if (!action) return;
    const agentId = el.dataset.agent;
    const attackId = el.dataset.attack;

    if (action === "reload") {
      window.location.reload();
      return;
    }

    if (action === "run") {
      if (anythingBusy() || allStopped()) return;
      pendingRun = true;
      render();
      const res = await api("/api/run", "POST", "{}");
      pendingRun = false;
      if (!res.ok) {
        toast(res.error || "Could not start the task.", "error");
      } else {
        toast("Task posted. Three agents are being hired and checked.", "info");
      }
      await refresh(true);
      return;
    }

    if (action === "stop-agent" || action === "resume-agent") {
      const verb = action === "stop-agent" ? "stop" : "resume";
      const res = await api(`/api/agents/${encodeURIComponent(agentId)}/${verb}`, "POST", "{}");
      const agent = agentById(agentId);
      if (!res.ok) toast(res.error || "Could not update the agent.", "error");
      else toast(action === "stop-agent" ? `Stopped ${agent?.name || "agent"}. Running work halts at the next checkpoint.` : `Resumed ${agent?.name || "agent"}.`, "info");
      await refreshAfterAction();
      return;
    }

    if (action === "stop-all") {
      const res = await api("/api/stop-all", "POST", "{}");
      if (!res.ok) {
        toast(res.error || "Could not stop all agents.", "error");
      } else {
        const cancelled = !!res.data?.attackCancelled;
        runningAttack = null;
        attackError = null;
        toast(cancelled ? "Stopped all agents and cancelled the running attack. No report was saved." : "Stopped all agents. Running work halts at the next checkpoint.", cancelled ? "warn" : "info");
      }
      await refreshAfterAction();
      return;
    }

    if (action === "resume-all") {
      const res = await api("/api/resume-all", "POST", "{}");
      if (!res.ok) toast(res.error || "Could not resume agents.", "error");
      else toast("All agents resumed. Stopped tasks stay stopped; run a new task to continue.", "info");
      await refreshAfterAction();
      return;
    }

    if (action === "reset") {
      runningAttack = null;
      attackError = null;
      pendingRun = false;
      openDetails.clear();
      const res = await api("/api/reset", "POST", "{}");
      if (!res.ok) {
        toast(res.error || "Could not reset the session.", "error");
        await refreshAfterAction();
        return;
      }
      state = res.data;
      lastHash = JSON.stringify(state);
      render();
      showScreen("main");
      toast("Fresh session. A new isolated network is ready.", "info");
      return;
    }

    if (action === "attack") {
      if (anythingBusy()) return;
      runningAttack = attackId;
      attackError = null;
      render();
      const res = await api(`/api/attack/${encodeURIComponent(attackId)}`, "POST", "{}");
      runningAttack = null;
      if (res.ok) {
        const report = res.data.report;
        toast(report.passed ? "This attack passed. The honest gap is shown in the report." : "Attack blocked. The report shows what was tried and who lost trust.", report.passed ? "warn" : "success");
      } else {
        const message = res.data?.cancelled ? "Stopped by human. The attack was cancelled and no report was saved." : res.error || "The attack could not finish.";
        attackError = { id: attackId, message };
        toast(message, res.data?.cancelled ? "warn" : "error");
      }
      await refreshAfterAction();
      return;
    }

    if (action === "print-sheet") {
      const frame = $("sheet-frame");
      if (frame && frame.contentWindow) {
        frame.contentWindow.focus();
        frame.contentWindow.print();
      } else {
        window.open("/api/worksheet", "_blank", "noopener");
      }
    }
  }

  // ------------------------------------------------------------------ events

  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("[data-action]") : null;
    if (!target) return;
    if (target.disabled) return;
    event.preventDefault();
    void handleAction(target.dataset.action, target);
  });

  document.addEventListener(
    "toggle",
    (event) => {
      const target = event.target;
      if (!(target instanceof HTMLDetailsElement)) return;
      const key = target.dataset.detail;
      if (!key) return;
      if (target.open) openDetails.add(key);
      else openDetails.delete(key);
    },
    true,
  );

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state) void refresh();
  });

  async function start() {
    showScreen("boot");
    const ok = await refresh(true);
    if (ok) {
      showScreen("main");
    } else {
      showScreen("fatal");
    }
    pollTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 650);
  }

  void start();
})();
