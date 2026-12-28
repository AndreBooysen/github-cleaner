import { markData, buildActions, buildSummary } from "./selection.js";
import { renderSummary } from "./summary-view.js";
import {
  renderCleanProgress,
  unitResultStatus,
} from "./clean-progress.js";

let settings = {
  releases: { on: true, n: 3 },
  packages: { on: true, n: 3 },
  artifacts: { on: true, n: 3 },
  runs: { on: true, n: 3 },
  caches: { on: true },
};

const $ = (sel) => document.querySelector(sel);
let activeClean = null;
const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

function humanBytes(n) {
  if (n == null) return "—";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n;
  let u = "B";
  for (const unit of units) {
    if (v < 1024) break;
    v /= 1024;
    u = unit;
  }
  return `${v.toFixed(1)} ${u}`;
}

function age(dateStr) {
  if (!dateStr) return "—";
  const days = Math.floor((Date.now() - new Date(dateStr)) / 864e5);
  if (days < 1) return "today";
  if (days < 30) return `${days}d ago`;
  if (days < 365) return `${Math.floor(days / 30)}mo ago`;
  return `${(days / 365).toFixed(1)}y ago`;
}

async function api(path, opts) {
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `${res.status} ${path}`);
  return data;
}

/* ---------- auth ---------- */

function renderAuthForm(msg) {
  $("#status").textContent = msg ?? "Connect to GitHub";
  $("#auth").innerHTML = `
    <div class="card">
      <p class="muted">Paste a classic personal access token with scopes
      <code>repo</code>, <code>read:packages</code>, <code>delete:packages</code>.
      It is stored locally in this folder only (.token, gitignored).</p>
      <form id="tokenForm">
        <input type="password" id="token" placeholder="ghp_…" size="50" required>
        <button class="primary" type="submit">Connect</button>
      </form>
      <p class="err" id="authErr"></p>
    </div>`;
  $("#tokenForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("#authErr").textContent = "";
    try {
      await api("/api/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: $("#token").value.trim() }),
      });
      boot();
    } catch (err) {
      $("#authErr").textContent = err.message;
    }
  });
}

/* ---------- scan ---------- */

async function loadScan() {
  $("#status").textContent = "Scanning your account… this can take a while";
  $("#content").innerHTML = "";
  const t0 = Date.now();
  const data = await api("/api/scan");
  $("#status").textContent = `Scanned in ${((Date.now() - t0) / 1000).toFixed(1)}s`;
  render(data);
}

/* ---------- render ---------- */

function headerHTML(data) {
  const b = data.billing ?? {};
  const used = b.total_billable_giga_bytes ?? b.total_giga_bytes ?? null;
  const included = b.included_giga_bytes ?? 0.5;
  let bar = "";
  if (used != null) {
    const pct = Math.min(100, (used / (included || 0.5)) * 100).toFixed(0);
    bar = `<div class="grid">
      <span>Storage: <b>${used} GB</b> of ${included} GB included (${pct}%)</span>
      <span class="bar" style="flex:1"><i style="width:${pct}%"></i></span>
    </div>`;
  } else {
    const artBytes = data.accounts.reduce(
      (n, a) =>
        n +
        a.repos.reduce(
          (m, r) =>
            m + r.artifacts.reduce((x, y) => x + (y.sizeBytes ?? 0), 0),
          0,
        ),
      0,
    );
    bar = `<p class="muted">GitHub's billing API isn't populated for this account. Known Actions artifact sizes: <b>${humanBytes(
      artBytes,
    )}</b>. This is not total storage usage; private package sizes aren't exposed by the API.</p>`;
  }
  return `${bar}
    <div class="grid">
      <span class="muted">${data.accounts.reduce((n, a) => n + a.repos.length, 0)} repos · ${data.accounts.reduce((n, a) => n + a.packages.length, 0)} packages
      · token scopes: ${data.scopes?.join(", ") || "—"}</span>
    </div>`;
}

function cleanPanelHTML(data) {
  const selected = buildActions(data, settings).length;
  const cat = (key, label, extra = "") =>
    `<label><input type="checkbox" data-cat="${key}" ${settings[key].on ? "checked" : ""}> ${label}
      ${extra ? `keep <input type="number" data-n="${key}" min="1" value="${settings[key].n}" style="width:3.5em">` : ""}</label>`;
  return `<div class="card">
    <b>Clean rules</b> <span class="muted">— keep the latest N per category, delete the rest. Ticks and numbers apply live to the markers below.</span>
    <div class="grid">
      ${cat("releases", "Releases", 1)}
      ${cat("packages", "Packages", 1)}
      ${cat("artifacts", "Artifacts per run", 1)}
      ${cat("runs", "Runs per workflow", 1)}
      ${cat("caches", "Caches (delete all)")}
    </div>
    <div class="grid">
      <button class="primary" id="cleanBtn" ${selected ? "" : "disabled"}>Clean ${selected} selected item${selected === 1 ? "" : "s"}</button>
      <label class="muted"><input type="checkbox" id="liftCap"> lift first-run safety cap (25)</label>
      <span class="muted">Nothing is deleted until you press Clean. The server re-checks every item against fresh data before deleting.</span>
    </div>
    <div class="grid clean-options">
      <label><input type="checkbox" id="confirmEach"> Confirm each cleanup unit before it starts</label>
      <span class="muted">Off by default. Releases sharing a tag and artifacts from one run are confirmed together.</span>
    </div>
    <div id="cleanResult"></div>
  </div>`;
}

function countStats(list) {
  const del = list.filter((x) => x.delete);
  const bytes = del.reduce((n, x) => n + (x.assetBytes ?? x.sizeBytes ?? 0), 0);
  return del.length
    ? `${del.length} to delete${bytes ? ` · ${humanBytes(bytes)}` : ""}`
    : "none to delete";
}

function itemTable(list, columns) {
  if (!list.length) return `<p class="muted" style="margin:4px 0">Empty ✓</p>`;
  return `<table><tr>${columns
    .map(([h]) => `<th>${h}</th>`)
    .join("")}<th>Plan</th></tr>${list
    .map(
      (x) => `<tr>${columns
        .map(([, fn]) => `<td>${fn(x)}</td>`)
        .join("")}<td><span class="tag ${x.delete ? "del" : "keep"}">${
        x.delete ? "delete" : "keep"
      }</span></td></tr>`,
    )
    .join("")}</table>`;
}

function artifactsBlock(repo) {
  const arts = repo.artifacts;
  const del = arts.filter((a) => a.delete);
  const bytes = del.reduce((n, a) => n + (a.sizeBytes ?? 0), 0);
  const stats = del.length
    ? `${del.length} to delete · ${humanBytes(bytes)}`
    : "none to delete";

  const groupsMap = new Map();
  for (const a of arts) {
    const key = a.runId ?? `orphan-${a.id}`;
    if (!groupsMap.has(key)) groupsMap.set(key, { key, items: [] });
    groupsMap.get(key).items.push(a);
  }
  const groups = [...groupsMap.values()];
  const rows = groups
    .map((g) => {
      const a0 = g.items[0];
      return `<tr><td colspan="3"><b>Run:</b> ${esc(a0.runName ?? `#${g.key}`)}
          <span class="muted">— ${esc(a0.runBranch ?? "?")} · ${age(a0.runCreatedAt)} · ${g.items.length} file(s)</span></td>
          <td><span class="tag ${a0.delete ? "del" : "keep"}">${a0.delete ? "delete" : "keep"}</span></td></tr>` +
        g.items
          .map(
            (a) =>
              `<tr class="art"><td style="padding-left:24px">${esc(a.name)}${
                a.expired ? ' <span class="warn">expired</span>' : ""
              }</td><td>${humanBytes(a.sizeBytes)}</td><td>${age(a.createdAt)}</td><td></td></tr>`,
          )
          .join("");
    })
    .join("");
  return `<h4 style="margin:10px 0 0">Artifacts <span class="muted">— grouped by workflow run (whole sets are kept or deleted) · ${stats} · counts against 500 MB</span></h4>
    ${arts.length ? `<table><tr><th>Artifact</th><th>Size</th><th>Age</th><th>Plan</th></tr>${rows}</table>` : `<p class="muted" style="margin:4px 0">Empty ✓</p>`}`;
}

function repoSection(repo) {
  const releases = repo.releases;
  const runs = repo.workflowRuns;
  const caches = repo.caches;

  const relBytes = repo.releases.reduce((n, r) => n + r.assetBytes, 0);
  const artBytes = repo.artifacts.reduce((n, a) => n + (a.sizeBytes ?? 0), 0);
  const cacheBytes = repo.caches.reduce((n, c) => n + (c.sizeBytes ?? 0), 0);

  const errs = repo.errors.length
    ? repo.errors.map((e) => `<p class="err">⚠ ${esc(e.kind ?? "")}: ${esc(e.message)}</p>`).join("")
    : "";

  return `<details>
    <summary>${esc(repo.fullName)} ${repo.private ? "" : "· public"}
      <span class="muted">— ${releases.length} releases (${humanBytes(relBytes)})
      · ${runs.length} runs · ${repo.artifacts.length} artifacts (${humanBytes(artBytes)})
      · ${caches.length} caches (${humanBytes(cacheBytes)})</span></summary>
    ${errs}
    <h4 style="margin:10px 0 0">Releases <span class="muted">— ${countStats(releases)} (assets are free, tidy-up only)</span></h4>
    ${itemTable(releases, [
      ["Name", (r) => `${esc(r.name || r.tag)} ${r.draft ? "(draft)" : ""} ${r.prerelease ? "(pre)" : ""}`],
      ["Assets", (r) => `${r.assetCount} (${humanBytes(r.assetBytes)})`],
      ["Age", (r) => age(r.createdAt)],
    ])}
    <h4 style="margin:10px 0 0">Workflow runs <span class="muted">— ${countStats(runs)}</span></h4>
    ${itemTable(runs, [
      ["Workflow", (r) => esc(r.name)],
      ["File", (r) => `<span class="muted">${esc((r.path ?? "").split("/").pop())}</span>`],
      ["Branch / tag", (r) => esc(r.headBranch ?? "—")],
      ["Event", (r) => esc(r.event)],
      ["Result", (r) => esc(r.conclusion ?? r.status ?? "—")],
      ["Age", (r) => age(r.createdAt)],
    ])}
    <h4 style="margin:10px 0 0">Artifacts</h4>
    ${artifactsBlock(repo)}
    <h4 style="margin:10px 0 0">Caches <span class="muted">— delete all (${caches.length}) · ${humanBytes(cacheBytes)}</span></h4>
    ${itemTable(caches, [
      ["Key", (c) => `<code>${esc(c.key)}</code>`],
      ["Size", (c) => humanBytes(c.sizeBytes)],
      ["Age", (c) => age(c.createdAt)],
    ])}
  </details>`;
}

function packagesSection(packages) {
  if (!packages.length) return `<details open><summary>Packages</summary><p class="muted">No packages ✓</p></details>`;
  const total = packages.reduce((n, p) => n + p.versions.length, 0);
  return `<details open><summary>Packages <span class="muted">— ${packages.length} packages, ${total} versions (count against 500 MB when private)</span></summary>
    ${packages
      .map((p) => {
        const versions = p.versions;
        return `<p style="margin:10px 0 2px"><b>${esc(p.name)}</b>
          <span class="muted">· ${esc(p.type)} · ${esc(p.visibility)} — ${countStats(versions)}</span></p>
          ${itemTable(versions, [
            ["Version", (v) => esc(v.version ?? v.name)],
            ["Age", (v) => age(v.createdAt)],
          ])}`;
      })
      .join("")}
  </details>`;
}

function accountSection(acct) {
  const label = acct.org
    ? `Organization — ${esc(acct.login)}`
    : `Personal — ${esc(acct.login)}`;
  const errs = acct.errors.length
    ? acct.errors
        .map(
          (e) =>
            `<p class="err">⚠ ${esc(e.kind ?? "")}${e.repo ? ` (${esc(e.repo)})` : ""}: ${esc(e.message)}</p>`,
        )
        .join("")
    : "";
  return `<h2 style="margin:20px 0 4px">${label}</h2>${errs}${packagesSection(
    acct.packages,
  )}${acct.repos.map(repoSection).join("")}`;
}

function render(data) {
  const view = markData(data, settings);
  const cleanupSummary = renderSummary(buildSummary(view, settings));
  $("#content").innerHTML =
    headerHTML(view) +
    cleanupSummary +
    cleanPanelHTML(view) +
    `<div class="grid"><button id="rescan">Rescan</button></div>` +
    view.accounts.map(accountSection).join("") +
    (view.errors?.length
      ? `<div class="card"><b>Scan errors</b>${data.errors
          .map((e) => `<p class="err">${esc(JSON.stringify(e))}</p>`)
          .join("")}</div>`
      : "");

  for (const cb of document.querySelectorAll("[data-cat]"))
    cb.addEventListener("change", (e) => {
      settings[e.target.dataset.cat].on = e.target.checked;
      render(data);
    });
  for (const num of document.querySelectorAll("[data-n]"))
    num.addEventListener("change", (e) => {
      settings[e.target.dataset.n].n = Math.max(1, Number(e.target.value) || 3);
      render(data);
    });
  $("#rescan").addEventListener("click", () => loadScan().catch(showErr));
  $("#cleanBtn").addEventListener("click", () => clean(view).catch(showErr));
  $("#cleanResult").addEventListener("click", (event) => {
    if (event.target.closest("#rescanAfter")) {
      loadScan().catch(showErr);
      return;
    }
    const button = event.target.closest("[data-clean-command]");
    if (!button || !activeClean) return;
    sendCleanControl(button.dataset.cleanCommand, button.dataset.unitId).catch((err) => {
      if (!activeClean) return;
      activeClean.awaitingControl = false;
      activeClean.error = err.message;
      renderActiveClean();
    });
  });
}

/* ---------- clean ---------- */

function renderActiveClean() {
  const result = $("#cleanResult");
  if (!result || !activeClean) return;
  result.innerHTML = renderCleanProgress(activeClean);
  if (activeClean.summary && activeClean.running === false) {
    const refresh = document.createElement("button");
    refresh.id = "rescanAfter";
    refresh.textContent = "Rescan to refresh";
    result.append(refresh);
  }
}

async function sendCleanControl(command, unitId) {
  if (!activeClean?.jobId) throw new Error("The clean session is not ready for controls yet.");
  activeClean.awaitingControl = true;
  activeClean.error = "";
  if (command === "pause") activeClean.pauseRequested = true;
  if (command === "stop") activeClean.stopping = true;
  renderActiveClean();

  const res = await fetch("/api/clean/control", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jobId: activeClean.jobId,
      command,
      ...(unitId ? { unitId } : {}),
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `${res.status} /api/clean/control`);
  activeClean.awaitingControl = false;
  if (command === "resume") {
    activeClean.paused = false;
    activeClean.pauseRequested = false;
  }
  if (command === "stop") activeClean.stopping = true;
  renderActiveClean();
}

function updateCleanEvent(event) {
  if (!activeClean) return;
  if (event.jobId) activeClean.jobId = event.jobId;
  activeClean.error = "";
  switch (event.type) {
    case "phase":
      activeClean.phase = event.phase;
      activeClean.message = event.message;
      activeClean.total = event.totalUnits ?? activeClean.total;
      if (event.label) activeClean.currentLabel = event.label;
      break;
    case "confirmation":
      activeClean.phase = "running";
      activeClean.waitingUnit = event;
      activeClean.awaitingControl = false;
      activeClean.pauseRequested = false;
      activeClean.currentLabel = "";
      break;
    case "progress":
      activeClean.phase = "running";
      activeClean.done = event.done;
      activeClean.total = event.total;
      activeClean.currentLabel = event.label;
      activeClean.message = `Settled safe unit ${event.done} of ${event.total}: ${event.label}.`;
      activeClean.waitingUnit = null;
      activeClean.awaitingControl = false;
      activeClean.pauseRequested = false;
      activeClean.results.push({
        unitId: event.unitId,
        kind: event.kind,
        repo: event.repo,
        label: event.label,
        outcomes: event.outcomes ?? [],
        status: unitResultStatus(event.outcomes ?? []),
      });
      break;
    case "paused":
      activeClean.phase = "paused";
      activeClean.paused = true;
      activeClean.pauseRequested = false;
      activeClean.awaitingControl = false;
      activeClean.message = event.message;
      break;
    case "resumed":
      activeClean.phase = "running";
      activeClean.paused = false;
      activeClean.pauseRequested = false;
      activeClean.message = event.message;
      break;
    case "stopping":
      activeClean.stopping = true;
      activeClean.awaitingControl = false;
      activeClean.message = event.message;
      break;
    case "fatal":
      activeClean.running = false;
      activeClean.phase = "finished";
      activeClean.error = event.error;
      activeClean.mayHavePartialUnit = event.mayHavePartialUnit === true;
      activeClean.message = activeClean.mayHavePartialUnit
        ? "The current safe unit may be incomplete; check GitHub state before trying again."
        : "Fresh re-check failed before execution; no deletions started.";
      $("#status").textContent = "Clean halted — review the results before rescanning";
      break;
    case "summary":
      activeClean.running = false;
      activeClean.phase = "finished";
      activeClean.summary = event;
      activeClean.waitingUnit = null;
      activeClean.paused = false;
      activeClean.stopping = false;
      activeClean.awaitingControl = false;
      $("#status").textContent = event.stopped
        ? "Clean stopped safely — completed deletions cannot be undone"
        : "Clean done — rescan to see the new state";
      break;
  }
  renderActiveClean();
}

async function clean(data) {
  const actions = buildActions(data, settings);
  if (!actions.length) return;
  const cats = Object.entries(settings)
    .filter(([, s]) => s.on)
    .map(([k]) => k);
  const liftCap = $("#liftCap").checked;
  const confirmEach = $("#confirmEach").checked;
  if (
    !confirm(
      `Delete ${actions.length} item(s) — categories: ${cats.join(", ")}?\n\n` +
        `Releases delete with their git tags. This cannot be undone.`,
    )
  )
    return;
  $("#cleanBtn").disabled = true;
  $("#status").textContent = `Starting clean for ${actions.length} item(s)…`;
  activeClean = {
    running: true,
    phase: "starting",
    message: "Starting a fresh server re-check…",
    done: 0,
    total: 0,
    results: [],
    paused: false,
    stopping: false,
    awaitingControl: false,
  };
  setCleanBusy(true);
  renderActiveClean();
  try {
    const res = await fetch("/api/clean", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ actions, liftCap, confirmEach }),
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      const message = errData.error ?? `${res.status} /api/clean`;
      if (/first-run safety cap/i.test(message)) {
        activeClean.running = false;
        activeClean.phase = "finished";
        activeClean.message = "Clean not started.";
        activeClean.error = "";
        $("#cleanResult").innerHTML = `<section class="clean-progress clean-progress--notice" role="status">
          <h2>Nothing was deleted</h2>
          <p>${esc(message)}</p>
          <p>To proceed, select “lift first-run safety cap” above and press Clean again. The server will re-check every item before any deletion.</p>
        </section>`;
        $("#status").textContent = "Clean not started — safety cap";
        return;
      }
      throw new Error(errData.error ?? `${res.status} /api/clean`);
    }
    // The server streams progress lines (ndjson); read them as they land.
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (!done) buf += decoder.decode(value, { stream: true });
      else buf += decoder.decode();
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        updateCleanEvent(event);
      }
      if (done) break;
    }
    if (buf.trim()) updateCleanEvent(JSON.parse(buf));
    if (activeClean.running) {
      activeClean.running = false;
      activeClean.error = "The clean stream ended before a final summary was received. Completed GitHub operations cannot be undone.";
      activeClean.message = "Review the completed unit results; no later units will be started.";
      renderActiveClean();
      $("#status").textContent = "Clean stream ended — review results and rescan";
    }
  } catch (err) {
    if (activeClean) {
      activeClean.running = false;
      activeClean.error = err.message;
      renderActiveClean();
    }
    throw err;
  } finally {
    setCleanBusy(false);
    activeClean = activeClean?.running ? activeClean : null;
  }
}

function setCleanBusy(busy) {
  const cleanButton = $("#cleanBtn");
  if (cleanButton) cleanButton.disabled = busy;
  for (const control of document.querySelectorAll(
    "#rescan, #rescanAfter, #liftCap, #confirmEach, [data-cat], [data-n]",
  ))
    control.disabled = busy;
}

function showErr(err) {
  $("#status").innerHTML = `<span class="err">${esc(err.message)}</span>`;
}

/* ---------- boot ---------- */

async function boot() {
  try {
    const me = await api("/api/me");
    if (!me.authenticated) return renderAuthForm(me.error);
    $("#status").textContent = `Connected as ${me.login}`;
    await loadScan();
  } catch (err) {
    showErr(err);
  }
}

boot();
