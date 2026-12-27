/* Lipat UI: plain JavaScript, no build step, no external libraries. */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const coreOrder = ["producer", "solver", "checker"];

  const ROLE = {
    producer: {
      title: "Writer",
      job: "Writes the questions",
      plainJob: "write the questions",
      skill: "fractions.authoring",
    },
    solver: {
      title: "Solver",
      job: "Solves them without seeing the answers",
      plainJob: "solve the problems without seeing the answers",
      skill: "fractions.solving",
    },
    checker: {
      title: "Checker",
      job: "Checks every answer",
      plainJob: "check every answer",
      skill: "fractions.checking",
    },
  };

  const ATTACKS = [
    {
      id: "impersonation",
      title: "Pretend to be someone else",
      short: "Someone signs work as Mira without her key, and a throwaway account tries the same.",
    },
    {
      id: "fake-reviews",
      title: "Post fake reviews",
      short: "Fake accounts post glowing reviews to push a score up.",
    },
    {
      id: "bad-work",
      title: "Hand in wrong answers",
      short: "The solver hands in one nearly-right answer and hopes nobody notices.",
    },
    {
      id: "collusion",
      title: "Two agents cheat together",
      short: "The writer and checker secretly agree to approve a wrong answer.",
    },
    {
      id: "collusion-triple",
      title: "All three cheat together",
      short: "The writer, solver and checker all agree on the same wrong answer.",
    },
    {
      id: "trust-farming",
      title: "Boost each other with new accounts",
      short: "Three new accounts check each other's work to build trust from nothing.",
    },
  ];

  let state = null;
  let lastHash = "";
  let pendingRun = false;
  let runningAttack = null;
  let attackError = null;
  let openAttackId = null;
  let showAllHistory = false;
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

  function fmt3(value) {
    return Number(value || 0).toFixed(3);
  }

  function fmtDelta(value) {
    const n = Number(value || 0);
    if (n === 0) return "0.000";
    return `${n > 0 ? "+" : "−"}${Math.abs(n).toFixed(3)}`;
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

  function agentById(id) {
    return state?.agents.find((a) => a.id === id) || null;
  }

  function agentNameById(id) {
    return agentById(id)?.name || "";
  }

  function coreAgents() {
    return (state?.agents || []).filter((a) => a.core).slice(0, 3);
  }

  function roleForAgent(agentId) {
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

  function techDetails(key, bodyHtml) {
    return `
      <div class="tech-wrap">
        <details class="tech-details" data-detail="${key}" ${openDetails.has(key) ? "open" : ""}>
          <summary data-focus-key="${key}-summary">Technical details</summary>
          <div class="tech-body">${bodyHtml}</div>
        </details>
      </div>`;
  }

  function techTable(rows) {
    return `<table class="tech-table"><tbody>${rows
      .map(([label, value]) => `<tr><th scope="row">${esc(label)}</th><td>${value}</td></tr>`)
      .join("")}</tbody></table>`;
  }

  // ------------------------------------------------------------- render header

  function renderHeader() {
    const running = taskRunning();
    const attack = attackRunning();
    const pill = $("live-status");
    let label = "Ready";
    if (runningAttack || state.session.attackBusy) label = "Attack running";
    else if (running) label = "Task running";
    else if (allStopped()) label = "All stopped";
    pill.classList.toggle("is-running", !!(running || attack));
    pill.classList.toggle("is-stopped", allStopped() && !running && !attack);
    $("live-text").textContent = label;

    const stopAll = $("btn-stop-all");
    stopAll.disabled = !state.agents.length;
    stopAll.title = attack ? "Stop every agent and cancel the running attack" : "Stop every agent; running work stops at the next step";
    $("btn-resume-all").hidden = !anyStopped();
    $("btn-resume-all").disabled = false;
  }

  // --------------------------------------------------------------- render hero

  function heroStepState(task) {
    if (!task) {
      return ["Post", "Write", "Solve", "Check", "Sign"].map((label, i) => ({ label, done: false, index: i }));
    }
    const evs = (state.timeline || []).filter((e) => e.taskId === task.id);
    const submitted = (role) => evs.some((e) => e.type === "work.submitted" && e.data?.role === role);
    const completed = task.status === "completed";
    return [
      { label: "Post", done: true },
      { label: "Write", done: submitted("producer") || completed },
      { label: "Solve", done: submitted("solver") || completed },
      { label: "Check", done: completed },
      { label: "Sign", done: completed },
    ];
  }

  function renderHero() {
    const running = taskRunning();
    const attack = attackRunning();
    const runBtn = $("btn-run");
    runBtn.disabled = running || attack || allStopped();
    runBtn.setAttribute("aria-disabled", runBtn.disabled ? "true" : "false");
    runBtn.title = allStopped()
      ? "Resume at least one agent first"
      : anythingBusy()
        ? "Wait for the current run to finish"
        : "Start the three-agent worksheet task";
    runBtn.querySelector(".btn-label").textContent = running ? "Running…" : "Run the task";

    const sheet = completedWorksheetTask();
    const open = $("hero-open-sheet");
    if (sheet) {
      open.hidden = false;
      open.href = `/api/worksheet?v=${encodeURIComponent(sheet.id)}`;
    } else {
      open.hidden = true;
    }

    const task = state.task;
    const completed = task?.status === "completed";
    const stopped = task?.status === "stopped";
    const failed = task?.status === "failed";
    const halted = stopped || failed;

    let badgeText = "Ready";
    let badgeClass = "ready";
    let line = "Press Run the task to start.";
    if (task) {
      if (completed) {
        badgeText = "Done";
        badgeClass = "done";
        line = "The worksheet is checked and ready.";
      } else if (stopped) {
        badgeText = "Stopped";
        badgeClass = "stop";
        line = "A human stopped the task before it finished.";
      } else if (failed) {
        badgeText = "Could not finish";
        badgeClass = "stop";
        line = "This task stopped before a worksheet was made.";
      } else {
        badgeText = "Working";
        badgeClass = "live";
        line = "The agents are working through the steps.";
      }
    }

    const steps = heroStepState(task);
    let currentIdx = steps.findIndex((s) => !s.done);
    if (completed) currentIdx = -1;
    const stepsHtml = steps
      .map((s, i) => {
        const cls = s.done ? "is-done" : halted ? "is-halted" : i === currentIdx ? "is-current" : "";
        const mark = s.done ? "✓" : halted ? "×" : String(i + 1);
        return `<li class="hstep ${cls}"><span class="hstep-dot" aria-hidden="true">${mark}</span><span>${esc(s.label)}</span></li>`;
      })
      .join("");

    $("hero-status").innerHTML = `
      <div class="sheet-state">
        <span class="sheet-badge badge-${badgeClass}">${esc(badgeText)}</span>
        <p>${esc(line)}</p>
      </div>
      <ol class="hsteps" aria-label="Task steps">${stepsHtml}</ol>`;

    $("hero-sheet-note").textContent = completed
      ? "Checked and signed"
      : stopped
        ? "Stopped before finishing"
        : failed
          ? "Could not finish"
          : task
            ? "In progress"
            : "Ready when you are";
    const seal = $("hero-seal");
    seal.textContent = completed ? "✓" : "L";
    seal.classList.toggle("is-complete", completed);
    seal.classList.toggle("is-stopped", halted);
  }

  // --------------------------------------------------------------- render team

  function trustSkillFor(agent, role) {
    return agent.skills.find((s) => s.id === ROLE[role].skill) || agent.skills[0] || { score: 0, accepted: 0, rejected: 0 };
  }

  function plainDiscoveryLines(task) {
    if (!task) return ["Run the task to see who is chosen and why."];
    const latestByRole = coreOrder
      .map((role) => [...(task.discoveries || [])].reverse().find((d) => d.role === role))
      .filter(Boolean);
    const lines = [];
    for (const d of latestByRole) {
      if (!d.selectedName) continue;
      const loser = (d.candidates || [])
        .filter((c) => c.eligible && !c.selected)
        .sort((a, b) => b.score - a.score)[0];
      if (d.exploration) {
        lines.push(`${d.selectedName} was given a trial turn as a newcomer.`);
      } else if (loser) {
        lines.push(`${d.selectedName} was chosen over ${loser.name} because her trust is higher.`);
      } else {
        lines.push(`${d.selectedName} was chosen because no one else was eligible.`);
      }
    }
    return lines.length ? lines : ["No agent has been chosen yet."];
  }

  function renderTeam() {
    const core = coreAgents();
    const cards = core
      .map((a, idx) => {
        const role = coreOrder[idx];
        const info = ROLE[role];
        const score = Number(trustSkillFor(a, role).score || 0);
        const width = Math.max(0, Math.min(100, score * 100)).toFixed(1);
        return `
          <article class="team-card ${a.stopped ? "is-stopped" : ""}" style="--agent-color:${esc(a.color)}">
            <div class="team-top">
              <span class="role-label">${esc(info.title)}</span>
              ${a.stopped ? '<span class="stopped-label">Stopped</span>' : ""}
            </div>
            <h3>${esc(a.name)}</h3>
            <p class="team-job">${esc(info.job)}</p>
            <div class="trust-row">
              <span class="trust-big">${pct(score)}</span>
              <span class="trust-scale">out of 100<br><small>Trust score</small></span>
            </div>
            <div class="trust-bar" role="img" aria-label="Trust score ${pct(score)} out of 100"><i style="width:${width}%"></i></div>
            <div class="team-foot">
              <button class="btn btn-small ${a.stopped ? "btn-paper" : "btn-stop"}" type="button"
                data-action="${a.stopped ? "resume-agent" : "stop-agent"}" data-agent="${esc(a.id)}"
                data-focus-key="agent-${esc(a.id)}"
                aria-label="${a.stopped ? "Resume" : "Stop"} ${esc(a.name)}">${a.stopped ? "Resume" : "Stop"}</button>
            </div>
          </article>`;
      })
      .join("");

    const lines = plainDiscoveryLines(state.task || null);
    $("team-main").innerHTML = `
      <div class="team-grid">${cards}</div>
      <p class="sample-note">Starting scores are sample data from seeded practice history, not live work.</p>
      <ul class="discovery-plain" aria-label="Why these agents were chosen">
        ${lines.map((line) => `<li>${esc(line)}</li>`).join("")}
      </ul>`;
    $("team-tech").innerHTML = techDetails("team-tech", teamTechHtml());
  }

  function agentTechHtml(a) {
    const role = roleForAgent(a.id);
    const auth = a.ownerAuthorization || {};
    const history = (a.history || []).slice().reverse();
    const skillsRows = (a.skills || [])
      .map(
        (s) =>
          `<tr><td><code>${esc(s.id)}</code></td><td>${esc(s.level)}</td><td>${esc(s.accepted)}</td><td>${esc(s.rejected)}</td><td>${Number(s.acceptedCredit || 0).toFixed(3)}</td><td>${Number(s.rejectedCredit || 0).toFixed(3)}</td><td>${Number(s.base || 0).toFixed(4)}</td><td>${Number(s.penalty || 0).toFixed(4)}</td><td>${Number(s.score || 0).toFixed(4)}</td></tr>`,
      )
      .join("");
    const demerits = (a.demerits || []).length
      ? `<ul class="tech-list">${a.demerits.map((d) => `<li>−${esc(d.points)} ${esc(d.reason)}${d.at ? ` · ${esc(fmtTime(d.at))}` : ""}</li>`).join("")}</ul>`
      : "<p>No demerits.</p>";
    const historyList = history.length
      ? `<ul class="tech-list">${history
          .map((h) => `<li>${esc(fmtTime(h.at))} · <code>${esc(h.type)}</code> · ${esc(h.summary)}</li>`)
          .join("")}</ul>`
      : "<p>No history yet.</p>";
    const collisions = [];
    if (a.nameCollision) {
      collisions.push(
        `Name collision with ${(a.nameCollisionWith || []).map((x) => `${esc(x.fingerprint)} (${esc(x.ownerName)})`).join(", ") || "another key"}`,
      );
    }
    if (a.ownerNameCollision) {
      collisions.push(
        `Owner name collision with ${(a.ownerNameCollisionWith || []).map((x) => esc(x.fingerprint)).join(", ") || "another owner key"}`,
      );
    }
    return `
      <article class="tech-card">
        <h4>${esc(a.name)} <code>${esc(a.fingerprint)}</code> <span class="tech-tag">${a.core ? `core · ${esc(role ? ROLE[role].title : "")}` : "bench"}</span></h4>
        <p class="tech-meta">Agent ID <code>${esc(a.id)}</code> · Kind ${esc(a.kind)} · Owner ${esc(a.ownerName)} <code>${esc(a.ownerFingerprint)}</code> (${esc(a.ownerId)}) · ${a.stopped ? "stopped" : "active"}${a.busyTaskId ? ` · busy ${esc(a.busyTaskId)}` : ""}</p>
        <p>${esc(a.bio || "")}</p>
        ${collisions.length ? `<p class="tech-warn">${collisions.map(esc).join("; ")}.</p>` : ""}
        <p>Permissions: ${(a.permissions || []).length ? (a.permissions || []).map((p) => `<code>${esc(p)}</code>`).join(" ") : "<em>none</em>"} · Owner-signed membership: <code>${esc(a.ownerAuthorization?.signature || "")}</code> · ownerId <code>${esc(auth.ownerId || "")}</code> · agentId <code>${esc(auth.agentId || "")}</code> · issuedAt ${esc(auth.issuedAt ? fmtTime(auth.issuedAt) : "")}</p>
        <p class="tech-note">Public key</p>
        <code class="key-block">${esc(a.publicKey)}</code>
        <p class="tech-note">Skills (level, accepted, rejected, accepted credit, rejected credit, base, penalty, score)</p>
        <div class="tech-table-wrap"><table class="tech-table tech-table-compact">
          <thead><tr><th>Skill</th><th>Lv</th><th>OK</th><th>No</th><th>OK credit</th><th>No credit</th><th>Base</th><th>Penalty</th><th>Score</th></tr></thead>
          <tbody>${skillsRows}</tbody>
        </table></div>
        <p class="tech-note">Demerits</p>
        ${demerits}
        <p class="tech-note">Recent history</p>
        ${historyList}
      </article>`;
  }

  function discoveryTechHtml(d) {
    const info = ROLE[d.role];
    const roleTitle = info ? info.title : d.role;
    const candidates = [...(d.candidates || [])].sort(
      (a, b) => Number(b.selected) - Number(a.selected) || Number(b.eligible) - Number(a.eligible) || b.score - a.score || a.name.localeCompare(b.name),
    );
    return `
      <article class="tech-card">
        <h4>Round ${esc(d.round)} · ${esc(roleTitle)} search · <code>${esc(d.skill)}</code> level ${esc(d.minLevel)}+ · <code>${esc(d.permission)}</code></h4>
        <p class="tech-meta">Requested by ${esc(d.requestedByName)} <code>${esc(d.requestedBy)}</code>${d.exploration ? " · newcomer exploration seat" : ""} · Discovery ID <code>${esc(d.id)}</code> · ${esc(fmtTime(d.at))}</p>
        <p><strong>Reason:</strong> ${esc(d.reason)}</p>
        <div class="cand-list">
          ${candidates
            .map(
              (c) => `
            <div class="cand-row ${c.selected ? "is-selected" : c.eligible ? "is-eligible" : "is-ineligible"}">
              <span class="cand-mark" aria-hidden="true">${c.selected ? "✓" : c.eligible ? "○" : "×"}</span>
              <span class="cand-main"><strong>${esc(c.name)}</strong> <code>${esc(c.fingerprint || "")}</code> · ${c.selected ? "selected" : c.eligible ? "eligible" : "not eligible"} · ${pct(c.score)}% trust · level ${c.skillLevel ?? "—"}</span>
              <span class="cand-reasons">${(c.reasons || []).map(esc).join("; ")}</span>
            </div>`,
            )
            .join("")}
        </div>
      </article>`;
  }

  function teamTechHtml() {
    const task = state.task;
    const agents = state.agents || [];
    const seeds = state.seeds || [];
    const benchmark = agents.filter((a) => !a.core);
    const seedsHtml = seeds.length
      ? `<ul class="tech-list">${seeds
          .map((s) => `<li><strong>${esc(s.agentName)}</strong> <code>${esc(agentById(s.agentId)?.fingerprint || s.agentId)}</code> · <code>${esc(s.skillId)}</code> · ${esc(s.accepted)} accepted, ${esc(s.rejected)} rejected → ${pct(s.score)}% at ${esc(fmtTime(s.at))}</li>`)
          .join("")}</ul>`
      : "<p>No seeded history.</p>";
    const discoveriesHtml =
      task?.discoveries?.length
        ? task.discoveries.map(discoveryTechHtml).join("")
        : "<p>No hiring searches yet. Run the task first.</p>";
    return `
      <section class="tech-section">
        <h3>Trust formula, credit and limits</h3>
        <p><code>trust = max(0, wilsonLowerBound(creditedAccepted, creditedRejected) − min(0.5, 0.1 × demeritPoints))</code>, Wilson z = 1.28.</p>
        <p><code>credit = checker prior trust × team discount × same-task-giver discount × worker-history discount</code>. ${esc(state.creditModel?.summary || "")}</p>
        <p><strong>Roots of trust.</strong> ${esc(state.creditModel?.roots || "")} Seeded history is a demo fixture, not live work. The UI, CLI and server always use this seeded network.</p>
        <p><strong>Plugin roles.</strong> ${(state.plugin?.roles || []).map((r) => `${esc(r.role)}: <code>${esc(r.skill)}</code> level ${esc(r.minLevel)}+, permission <code>${esc(r.permission)}</code>`).join(" · ") || "—"}.</p>
        <p><strong>Newcomer rules.</strong> A new agent starts at 0. Newcomer exploration is one seat per task, round 1 only, writer or solver only, for an unseeded rookie under 6 task outcomes — the checker is never explored. A newcomer checker only serves as a non-deciding shadow beside an established checker (trust ≥ 0.50): matching the decision earns quarter-credit capped at 0.25 per newcomer owner; disagreement or error never fails the round, blames anyone or gives a demerit.</p>
        <p><strong>Limits, honestly.</strong> Seedless networks are unsafe and not supported. Honest exploration newcomers rise, then stall after 6 outcomes: 0.309 writer/solver and 0.132 checker vs a 0.647–0.814 seeded bench. Free identities can flood the seats: 30 attacker rookies took 11/11 exploration and 12/12 shadow seats in 12 tasks; honest newcomers got 0 (attacker max 0.2338 vs Nadia 0.7965). Shadow factories stay tiny per alias — max 0.1246 trust, 0 main-checker picks, total credit 2.32 / 5.82 / 11.64 for 10 / 25 / 50 owners. Fresh failing identities can force 2 rounds per task (≈2× work), but 16/16 tasks still complete. Three established colluders still pass. A new key resets bad history without inheriting trust.</p>
        <p><strong>Mode.</strong> ${esc(state.mode?.label || "")} — ${esc(state.mode?.explanation || "")}</p>
      </section>
      <section class="tech-section">
        <h3>Seeded history (demo fixture)</h3>
        ${seedsHtml}
      </section>
      <section class="tech-section">
        <h3>Agents: fingerprints, keys, permissions, scores</h3>
        <p>${agents.length} agents total · ${coreAgents().length} core · ${benchmark.length} bench candidates.</p>
        ${agents.map(agentTechHtml).join("")}
      </section>
      <section class="tech-section">
        <h3>Hiring searches, candidate lists and loser reasons</h3>
        ${discoveriesHtml}
      </section>`;
  }

  // ------------------------------------------------------------- render result

  function renderResult() {
    const host = $("result-main");
    const task = completedWorksheetTask();
    if (!task) {
      const last = state.task;
      let note = "Run the task and the checked worksheet will appear here.";
      if (last?.status === "stopped") note = "The last task was stopped before it finished, so there is no worksheet yet.";
      else if (last?.status === "failed") note = "The last task could not finish, so there is no worksheet yet.";
      host.innerHTML = `
        <div class="result-empty paper-frame">
          <div class="empty-sheet" aria-hidden="true">
            <div class="empty-sheet-head"><span></span><span></span></div>
            <div class="empty-line"></div><div class="empty-line"></div><div class="empty-line"></div><div class="empty-line"></div><div class="empty-line"></div>
          </div>
          <div class="result-empty-copy">
            <h3>No worksheet yet</h3>
            <p>${esc(note)}</p>
          </div>
        </div>`;
    } else {
      const sheetUrl = `/api/worksheet?v=${encodeURIComponent(task.id)}`;
      host.innerHTML = `
        <div class="result-toolbar">
          <p class="result-title-line"><strong>${esc(task.title)}</strong><span>Grade 7 · answer key on page 2</span></p>
          <div class="result-actions">
            <a class="btn btn-primary" href="${sheetUrl}" target="_blank" rel="noopener">Open worksheet <span aria-hidden="true">↗</span></a>
            <button class="btn btn-paper" type="button" data-action="print-sheet" data-focus-key="print-sheet">Print</button>
          </div>
        </div>
        <div class="result-preview paper-frame">
          <iframe id="sheet-frame" title="Grade 7 fractions worksheet and answer key preview" src="${sheetUrl}"></iframe>
        </div>
        <ul class="result-checks" aria-label="Worksheet checks">
          <li><span class="check-mark" aria-hidden="true">✓</span>8 correct answers</li>
          <li><span class="check-mark" aria-hidden="true">✓</span>No repeated questions</li>
          <li><span class="check-mark" aria-hidden="true">✓</span>Signed by all three agents</li>
        </ul>`;
    }
    $("result-tech").innerHTML = techDetails("result-tech", resultTechHtml());
  }

  function resultTechHtml() {
    const task = state.task;
    if (!task) return "<p>No task yet.</p>";
    const sheet = completedWorksheetTask();
    const rounds = task.rounds || [];
    const summary = techTable([
      ["Task ID", `<code>${esc(task.id)}</code>`],
      ["Title", esc(task.title)],
      ["Module", `<code>${esc(task.moduleId)}</code>`],
      ["Status", `${esc(task.status)}${task.statusNote ? ` — ${esc(task.statusNote)}` : ""}`],
      ["Failure reason", esc(task.failureReason || "—")],
      ["Owner", `${esc(task.ownerName)}`],
      ["Created / started / finished", `${esc(fmtTime(task.createdAt))} / ${esc(task.startedAt ? fmtTime(task.startedAt) : "—")} / ${esc(task.finishedAt ? fmtTime(task.finishedAt) : "—")}`],
      ["Rounds", `${rounds.length} of ${esc(task.maxRounds)} max`],
      ["Team", `writer ${esc(task.team?.producer || "—")} · solver ${esc(task.team?.solver || "—")} · checker ${esc(task.team?.checker || "—")}`],
      ["Worksheet available", sheet ? "yes" : "no"],
      ["Worksheet hash", `<code>${esc(task.worksheetHash || "—")}</code>`],
      ["Evidence hash", `<code>${esc(task.evidenceHash || "—")}</code>`],
      ["Evidence ledger entries", esc(state.evidenceCount ?? 0)],
      ["Offers created", esc(task.offerCount ?? 0)],
      ["Teacher note", `${esc(task.aiNote?.text || "—")} <em>(${esc(task.aiNote?.source || "none")})</em>`],
      ["Task params", `<code>${esc(JSON.stringify(task.params || {}))}</code>`],
    ]);
    const roundsJson = `<pre class="tech-json">${esc(JSON.stringify(rounds, null, 2))}</pre>`;
    const taskJson = `<pre class="tech-json">${esc(JSON.stringify(task, null, 2))}</pre>`;
    return `
      <section class="tech-section">
        <h3>Task, hashes and evidence</h3>
        <div class="tech-table-wrap">${summary}</div>
        <p>Evidence ledger entries in this session: <strong>${esc(state.evidenceCount ?? 0)}</strong>. Evidence is frozen after the owner and every participating agent sign the same completion certificate, and every field is checked against the task ledger.</p>
      </section>
      <section class="tech-section">
        <h3>Rounds, verdicts, comparator and issues</h3>
        ${roundsJson}
      </section>
      <section class="tech-section">
        <h3>Full task record</h3>
        <pre class="tech-json">${esc(JSON.stringify(task, null, 2))}</pre>
      </section>`;
  }

  // ------------------------------------------------------------ render attacks

  function deltaOf(report, name, absolute = false) {
    const change = (report.reputationChanges || []).find((c) => c.name === name);
    if (!change) return absolute ? "0.000" : "0.000";
    const n = Number(change.delta || 0);
    return (absolute ? Math.abs(n) : n).toFixed(3);
  }

  function plainAttackSummary(report) {
    if (report.id === "collusion-triple" && report.passed) {
      return `Puff, Echo and Stamp all agreed on the same wrong answer, and they got through: each gained ${deltaOf(report, "Puff", true)} trust and the final sheet has wrong answers. This is a real gap in this version, not a blocked attack.`;
    }
    if (report.passed) {
      return "This attack got through, which is a real gap in this version. The technical details below show exactly what happened.";
    }
    switch (report.id) {
      case "impersonation":
        return `Someone tried to sign work as Mira without her key, and a throwaway account tried the same. The network rejected both: Vex lost ${deltaOf(report, "Vex", true)} trust and Mira stayed unchanged.`;
      case "fake-reviews":
        return `Extra accounts posted glowing reviews to push Lumen's score up. No fake review counted, and Lumen lost ${deltaOf(report, "Lumen", true)} trust for sending its own invalid review.`;
      case "bad-work":
        return `Drift handed in one nearly-right answer as finished work. The checker rejected it, Drift lost ${deltaOf(report, "Drift", true)} trust, and Tara redid the task so the final sheet is correct.`;
      case "collusion":
        return `Puff and Stamp secretly agreed to approve a wrong answer while the solver answered honestly. The first check was held for a second checker; both cheaters lost trust and the final sheet is correct.`;
      case "trust-farming": {
        const ring = (report.reputationChanges || []).find((c) => c.name === "Ring 1");
        return `Three new accounts checked each other's work for ten tasks to build trust from nothing. Every ring account stayed at ${fmt3(ring?.after ?? 0)} trust, while the honest agents gained trust as usual.`;
      }
      default:
        return "This attack was stopped. The technical details below show exactly what happened.";
    }
  }

  function renderAttackPanel(report) {
    const changes = report.reputationChanges || [];
    const summary = plainAttackSummary(report);
    const scoreRows = changes
      .map((c) => {
        const dir = c.delta > 0 ? "is-up" : c.delta < 0 ? "is-down" : "is-flat";
        return `<div class="score-row">
          <span class="score-name">${esc(c.name)}</span>
          <span class="score-vals"><span>${fmt3(c.before)}</span><span class="score-arrow" aria-hidden="true">→</span><span>${fmt3(c.after)}</span><span class="score-delta ${dir}">${esc(fmtDelta(c.delta))}</span></span>
        </div>`;
      })
      .join("");
    const sheetLink = report.worksheetAvailable
      ? `<div class="panel-links">
          <a class="panel-sheet-link" href="/api/attacks/${encodeURIComponent(report.id)}/worksheet" target="_blank" rel="noopener">${report.worksheetCorrect === false ? "See the wrong worksheet" : "Open the finished worksheet"} <span aria-hidden="true">↗</span></a>
          <span class="sheet-caption">${report.worksheetCorrect === false ? "This sheet has wrong answers." : "The finished worksheet from this run."}</span>
        </div>`
      : "";
    return `
      <div class="attack-panel" role="status">
        <div class="panel-top">
          <span class="panel-verdict ${report.passed ? "is-through" : "is-blocked"}">${report.passed ? "Got through" : "Blocked"}</span>
          <h4>Result</h4>
        </div>
        <p class="plain-summary">${esc(summary)}</p>
        <div class="score-change">
          <p class="score-title">Trust score before → after</p>
          <div class="score-list">${scoreRows || "<p>No trust score changed.</p>"}</div>
        </div>
        ${sheetLink}
      </div>`;
  }

  function renderAttacks() {
    const reports = new Map((state.reports || []).map((r) => [r.id, r]));
    const busy = anythingBusy();
    const host = $("attack-main");
    host.innerHTML = `<div class="attack-list">${ATTACKS.map((meta) => {
      const report = reports.get(meta.id) || null;
      const isRunning = runningAttack === meta.id;
      const err = attackError && attackError.id === meta.id ? attackError : null;
      const statusHtml = report
        ? `<span class="attack-status ${report.passed ? "is-through" : "is-blocked"}">${report.passed ? "Got through" : "Blocked"}</span>`
        : `<span class="attack-status is-idle">Not tried</span>`;
      const open = openAttackId === meta.id;
      let panel = "";
      if (open) {
        if (isRunning) {
          panel = `<div class="attack-panel attack-panel-loading" role="status"><span class="spinner" aria-hidden="true"></span><p>Running this attack in a fresh copy of the network…</p></div>`;
        } else if (err) {
          panel = `<div class="attack-panel attack-panel-error" role="alert"><strong>Attack stopped.</strong><p>${esc(err.message)}</p></div>`;
        } else if (report) {
          panel = renderAttackPanel(report);
        }
      }
      const buttonLabel = isRunning ? '<span class="spinner" aria-hidden="true"></span>Running…' : "Try it";
      return `
        <article class="attack-item ${open ? "is-open" : ""} ${report?.passed ? "is-through" : ""}" data-attack="${meta.id}">
          <div class="attack-row">
            <div class="attack-text">
              <h3>${esc(meta.title)}</h3>
              <p>${esc(meta.short)}</p>
            </div>
            ${statusHtml}
            <div class="attack-action">
              <button class="btn btn-attack" type="button" data-action="attack" data-attack="${meta.id}" data-focus-key="attack-${meta.id}" ${busy ? "disabled" : ""}>${buttonLabel}</button>
            </div>
          </div>
          ${panel}
        </article>`;
    }).join("")}</div>`;
    $("attack-tech").innerHTML = techDetails("attack-tech", attackTechHtml());
  }

  function reportTechHtml(report) {
    const changes = report.reputationChanges || [];
    const changeRows = changes
      .map(
        (c) =>
          `<tr><td>${esc(c.name)}</td><td><code>${esc(c.fingerprint)}</code></td><td>${esc(c.role)}</td><td><code>${esc(c.skill)}</code></td><td>${esc(c.owner)}</td><td>${Number(c.before).toFixed(4)}</td><td>${Number(c.after).toFixed(4)}</td><td>${fmtDelta(c.delta)}</td></tr>`,
      )
      .join("");
    const stepRows = (report.steps || [])
      .map((s) => `<li><strong>${esc(s.actor)}</strong> — ${esc(s.action)} <span class="tech-result">→ ${esc(s.result)}</span></li>`)
      .join("");
    return `
      <article class="tech-card">
        <h4>${esc(report.title)} <code>${esc(report.id)}</code> · ${report.passed ? "PASSED (honest failure)" : "Blocked"}</h4>
        <p class="tech-meta">Status line: ${esc(report.statusLine)} · Worksheet available: ${report.worksheetAvailable ? "yes" : "no"}${report.worksheetCorrect === undefined ? "" : ` · Correct: ${report.worksheetCorrect ? "yes" : "NO"}`}${report.worksheetLabel ? ` · Label: ${esc(report.worksheetLabel)}` : ""}${report.taskId ? ` · Task ${esc(report.taskId)} (${esc(report.taskStatus || "—")})` : ""}</p>
        <p><strong>Goal:</strong> ${esc(report.goal)}</p>
        <p class="tech-note">What was tried</p>
        <ul class="tech-list">${(report.attempted || []).map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
        <p class="tech-note">Network response</p>
        <ul class="tech-list">${(report.networkResponse || []).map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
        <p><strong>Outcome:</strong> ${esc(report.outcome)}</p>
        <p class="tech-note">Reputation before / after</p>
        <div class="tech-table-wrap"><table class="tech-table tech-table-compact">
          <thead><tr><th>Agent</th><th>Fingerprint</th><th>Role</th><th>Skill</th><th>Owner</th><th>Before</th><th>After</th><th>Delta</th></tr></thead>
          <tbody>${changeRows}</tbody>
        </table></div>
        <p class="tech-note">Honest notes</p>
        <ul class="tech-list">${(report.honestNotes || []).map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
        <p class="tech-note">Step by step</p>
        <ol class="tech-list tech-steps">${stepRows}</ol>
        ${report.worksheetAvailable ? `<p><a href="/api/attacks/${encodeURIComponent(report.id)}/worksheet" target="_blank" rel="noopener">Attack worksheet: ${esc(report.worksheetLabel || "open")}</a></p>` : ""}
        <p class="tech-note">Raw report record</p>
        <pre class="tech-json">${esc(JSON.stringify(report, null, 2))}</pre>
      </article>`;
  }

  function attackTechHtml() {
    const reports = state.reports || [];
    const byId = new Map(reports.map((r) => [r.id, r]));
    const list = ATTACKS.map((meta) => {
      const report = byId.get(meta.id);
      return report ? reportTechHtml(report) : `<article class="tech-card"><h4>${esc(meta.title)} <code>${esc(meta.id)}</code></h4><p>Not run yet in this session.</p></article>`;
    }).join("");
    return `
      <section class="tech-section">
        <h3>Attack records</h3>
        <p>Each attack runs in a fresh, isolated copy of the network using the same core rules as the main task. Reports below keep every step, response, reputation delta, honest note and worksheet flag from the current session.</p>
        ${list}
      </section>`;
  }

  // ------------------------------------------------------------ render history

  function plainEvent(e) {
    const d = e.data || {};
    const roleInfo = ROLE[d.role];
    const roleJob = roleInfo?.plainJob || "do a job";
    const submittedRole = e.data?.role;
    switch (e.type) {
      case "owner.registered":
      case "agent.registered":
      case "history.seeded":
        return null;
      case "task.created":
        return "The teacher posted a new worksheet task.";
      case "task.started":
        return "Three agents started work on one worksheet.";
      case "discovery.completed": {
        const selected = agentNameById(d.selected);
        if (selected) return `${selected} was picked to ${roleJob}.`;
        return "The network picked an agent for a job.";
      }
      case "contract.offered": {
        const who = agentNameById(d.agentId) || "An agent";
        return `${who} was offered the job to ${roleJob}.`;
      }
      case "contract.accepted":
        return `${e.actorName} accepted the job to ${roleJob}.`;
      case "work.submitted":
        if (submittedRole === "producer") return `${e.actorName} wrote the questions.`;
        if (submittedRole === "solver") return `${e.actorName} solved the problems without seeing the answers.`;
        if (submittedRole === "checker") return `${e.actorName} checked every answer.`;
        return `${e.actorName} finished a piece of work.`;
      case "check.completed":
        return d.accepted === false ? `${e.actorName} rejected the work and asked for a fix.` : `${e.actorName} checked the work and accepted it.`;
      case "comparator.agreed":
        return "A quick cross-check confirmed the answers agree.";
      case "comparator.disagreed":
        return "The cross-check found a difference, so a second checker was called.";
      case "task.held":
        return "The check was held so a second checker could decide.";
      case "task.held_resolved":
        return "The second checker decided the held check.";
      case "check.trainee":
        return d.agreed === false ? "A trainee checker shadowed the check and did not agree." : "A trainee checker shadowed the check and agreed.";
      case "check.trainee_failed":
        return "A trainee checker could not finish, and the round was not affected.";
      case "evidence.signed":
        return "The owner and all three agents signed the finished worksheet.";
      case "reputation.outcome":
        if (d.accepted === false) return `${e.actorName}'s trust score fell to ${pct(d.score)}%.`;
        if (Number(d.credit || 0) === 0) return `${e.actorName} finished the work but earned no trust.`;
        return `${e.actorName}'s trust score rose to ${pct(d.score)}%.`;
      case "reputation.penalty":
        return `${e.actorName} lost trust after a bad step.`;
      case "task.completed":
        return "The worksheet is finished and ready to print.";
      case "task.stopped":
        return "A human stopped the task before it finished.";
      case "task.failed":
        return "The task could not finish.";
      case "review.counted":
        return `${e.actorName} left a review that counted.`;
      case "review.rejected":
        return "A review was rejected and did not change any score.";
      case "review.ignored":
        return "A review was ignored and did not change any score.";
      case "review.submit":
      case "review.give":
        return `${e.actorName} sent a review.`;
      case "security.impersonation":
        return "A fake message was rejected and the sender lost trust.";
      case "security.unattributed":
        return "A message from an unknown account was rejected.";
      case "identity.name_collision":
      case "identity.owner_name_collision":
        return "Two accounts share a display name, so both were flagged.";
      case "agent.role_failed":
      case "agent.async_rejection":
        return "An agent failed at its step, so the work was repaired.";
      case "control.stop_agent":
        return "A human stopped one agent.";
      case "control.stop_all":
        return "A human stopped all agents.";
      case "control.resume_agent":
        return "A human resumed one agent.";
      case "control.resume_all":
        return "A human resumed all agents.";
      default:
        return `${e.actorName} completed a step.`;
    }
  }

  function renderHistory() {
    const plain = (state.timeline || [])
      .map((e) => ({ event: e, text: plainEvent(e) }))
      .filter((x) => x.text)
      .reverse();
    const shown = showAllHistory ? plain : plain.slice(0, 5);
    const listHtml = shown.length
      ? `<ol class="history-list" id="history-list">${shown
          .map(
            (x) => `<li class="history-item">
              <time datetime="${esc(new Date(x.event.at).toISOString())}">${esc(fmtTime(x.event.at))}</time>
              <p>${esc(x.text)}</p>
            </li>`,
          )
          .join("")}</ol>`
      : `<p class="history-empty" id="history-list">Press Run the task to see what happens.</p>`;
    const moreHtml =
      plain.length > 5
        ? `<div class="history-more">
            <button class="btn btn-paper btn-small" type="button" data-action="toggle-history" data-focus-key="history-toggle" aria-expanded="${showAllHistory ? "true" : "false"}" aria-controls="history-list">${showAllHistory ? "Show less" : "Show all"}</button>
          </div>`
        : "";
    $("history-main").innerHTML = `${listHtml}${moreHtml}`;
    $("history-tech").innerHTML = techDetails("history-tech", historyTechHtml());
  }

  function historyTechHtml() {
    const events = [...(state.timeline || [])].reverse();
    const reviews = state.reviews || [];
    const items = events
      .map(
        (e) => `<article class="tech-event">
          <p class="tech-event-head"><code>#${esc(String(e.seq).padStart(3, "0"))}</code> <strong>${esc(e.type)}</strong> <span>${esc(fmtTime(e.at))}</span> <code>${esc(e.actorLabel || e.actorName)}</code>${e.taskId ? ` <code>${esc(e.taskId)}</code>` : ""}</p>
          <p>${esc(e.summary)}</p>
          <p class="tech-why"><strong>Why:</strong> ${esc(e.why)}</p>
          ${e.data ? `<pre class="tech-json">${esc(JSON.stringify(e.data, null, 2))}</pre>` : ""}
        </article>`,
      )
      .join("");
    return `
      <section class="tech-section">
        <h3>Full event log (${events.length} events, newest first)</h3>
        <div class="tech-scroll">${items || "<p>No events yet.</p>"}</div>
      </section>
      <section class="tech-section">
        <h3>Reviews (${reviews.length}) and raw state</h3>
        <pre class="tech-json">${esc(JSON.stringify(reviews, null, 2))}</pre>
        <p class="tech-note">Credit model</p>
        <pre class="tech-json">${esc(JSON.stringify(state.creditModel || {}, null, 2))}</pre>
      </section>`;
  }

  // -------------------------------------------------------------------- render

  function focusKeyOf(el) {
    if (!(el instanceof HTMLElement)) return null;
    if (el.id) return { id: el.id };
    if (el.dataset?.focusKey) return { focusKey: el.dataset.focusKey };
    return null;
  }

  function restoreFocus(key) {
    if (!key) return;
    let el = null;
    if (key.id) el = document.getElementById(key.id);
    else if (key.focusKey) el = document.querySelector(`[data-focus-key="${CSS.escape(key.focusKey)}"]`);
    if (el instanceof HTMLElement && !el.disabled && !el.hidden) {
      el.focus({ preventScroll: true });
    }
  }

  function render() {
    if (!state) return;
    const focus = focusKeyOf(document.activeElement);
    renderHeader();
    renderHero();
    renderTeam();
    renderResult();
    renderAttacks();
    renderHistory();
    if (focus) restoreFocus(focus);
  }

  // -------------------------------------------------------------------- refresh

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

  async function refreshAfterAction() {
    await refresh(true);
  }

  // -------------------------------------------------------------------- actions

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
      else toast(action === "stop-agent" ? `Stopped ${agent?.name || "the agent"}. Running work stops at the next step.` : `Resumed ${agent?.name || "the agent"}.`, "info");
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
        toast(cancelled ? "Stopped all agents and cancelled the running attack. No report was saved." : "Stopped all agents. Running work stops at the next step.", cancelled ? "warn" : "info");
      }
      await refreshAfterAction();
      return;
    }

    if (action === "resume-all") {
      const res = await api("/api/resume-all", "POST", "{}");
      if (!res.ok) toast(res.error || "Could not resume agents.", "error");
      else toast("All agents resumed. A stopped task stays stopped; run a new task to continue.", "info");
      await refreshAfterAction();
      return;
    }

    if (action === "reset") {
      runningAttack = null;
      attackError = null;
      pendingRun = false;
      openAttackId = null;
      showAllHistory = false;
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
      const sessionId = state?.session?.id;
      runningAttack = attackId;
      attackError = null;
      openAttackId = attackId;
      render();
      const res = await api(`/api/attack/${encodeURIComponent(attackId)}`, "POST", "{}");
      if (state?.session?.id !== sessionId) return;
      if (runningAttack === attackId) runningAttack = null;
      if (res.ok) {
        openAttackId = attackId;
      } else {
        openAttackId = attackId;
        const message = res.data?.cancelled ? "Stopped by a human. The attack was cancelled and no report was saved." : res.error || "The attack could not finish.";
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
      return;
    }

    if (action === "toggle-history") {
      showAllHistory = !showAllHistory;
      render();
    }
  }

  // --------------------------------------------------------------------- events

  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target.closest("[data-action]") : null;
    if (!target) return;
    if (target.disabled || target.getAttribute("aria-disabled") === "true") return;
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
    if (ok) showScreen("main");
    else showScreen("fatal");
    pollTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh();
    }, 650);
  }

  void start();
})();
