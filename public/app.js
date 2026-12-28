let settings = {
  releases: { on: true, n: 3 },
  packages: { on: true, n: 3 },
  artifacts: { on: true, n: 3 },
  runs: { on: true, n: 3 },
  caches: { on: true },
};

const $ = (sel) => document.querySelector(sel);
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

/* ---------- marking (what the rules select) ---------- */

function mark(list, s) {
  if (!s.on) return list.map((x) => ({ ...x, delete: false }));
  return list.map((x, i) => ({ ...x, delete: i >= s.n }));
}

function markRuns(runs, s) {
  if (!s.on) return runs.map((r) => ({ ...r, delete: false }));
  const seen = new Map();
  return runs.map((r) => {
    const name = r.name ?? "unknown";
    const idx = seen.get(name) ?? 0;
    seen.set(name, idx + 1);
    return { ...r, delete: idx >= s.n };
  });
}

function markArtifacts(artifacts, s) {
  const groups = [];
  const byRun = new Map();
  for (const a of artifacts) {
    const key = a.runId ?? `orphan-${a.id}`;
    if (!byRun.has(key)) {
      byRun.set(key, []);
      groups.push(key);
    }
    byRun.get(key).push(a);
  }
  const delSets = s.on ? new Set(groups.slice(s.n)) : new Set();
  return artifacts.map((a) => ({
    ...a,
    delete: delSets.has(a.runId ?? `orphan-${a.id}`),
  }));
}

/* ---------- action list for the server ---------- */

function buildActions(data) {
  const actions = [];
  for (const acct of data.accounts) {
    for (const p of acct.packages)
      for (const v of p.versions)
        if (v.delete)
          actions.push({
            kind: "package",
            type: p.type,
            name: p.name,
            org: p.org ?? null,
            versionId: v.id,
            label: `${p.name}@${v.version ?? v.name ?? v.id}`,
            n: settings.packages.n,
          });
    for (const repo of acct.repos) {
      const keptTags = new Set(
        repo.releases.filter((r) => !r.delete).map((r) => r.tag),
      );
      for (const r of repo.releases)
        if (r.delete)
          actions.push({
            kind: "release",
            repo: repo.fullName,
            id: r.id,
            tag: r.draft || keptTags.has(r.tag) ? null : r.tag,
            label: r.name || r.tag || String(r.id),
            n: settings.releases.n,
          });
      for (const a of repo.artifacts)
        if (a.delete)
          actions.push({
            kind: "artifact",
            repo: repo.fullName,
            id: a.id,
            label: a.name ?? String(a.id),
            n: settings.artifacts.n,
          });
      for (const r of repo.workflowRuns)
        if (r.delete)
          actions.push({
            kind: "run",
            repo: repo.fullName,
            id: r.id,
            label: `${r.name ?? "unknown"} #${r.id}`,
            n: settings.runs.n,
          });
      for (const c of repo.caches)
        if (c.delete)
          actions.push({
            kind: "cache",
            repo: repo.fullName,
            id: c.id,
            label: c.key ?? String(c.id),
          });
    }
  }
  return actions;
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
    bar = `<p class="muted">Quota meter: GitHub's billing API isn't populated for this account. Estimate from artifact sizes: <b>${humanBytes(
      artBytes,
    )}</b> of 500 MB — private packages also count against the pool but their sizes aren't exposed by the API.</p>`;
  }
  return `${bar}
    <div class="grid">
      <span class="muted">${data.accounts.reduce((n, a) => n + a.repos.length, 0)} repos · ${data.accounts.reduce((n, a) => n + a.packages.length, 0)} packages
      · token scopes: ${data.scopes?.join(", ") || "—"}</span>
    </div>`;
}

function cleanPanelHTML(data) {
  const selected = buildActions(data).length;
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
  const arts = markArtifacts(repo.artifacts, settings.artifacts);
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
  const releases = mark(repo.releases, settings.releases);
  const runs = markRuns(repo.workflowRuns, settings.runs);
  const caches = repo.caches.map((c) => ({ ...c, delete: settings.caches.on }));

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
      ["Result", (r) => esc(r.conclusion ?? "—")],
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
        const versions = mark(p.versions, settings.packages);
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
  $("#content").innerHTML =
    headerHTML(data) +
    cleanPanelHTML(data) +
    `<div class="grid"><button id="rescan">Rescan</button></div>` +
    data.accounts.map(accountSection).join("") +
    (data.errors?.length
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
  $("#cleanBtn").addEventListener("click", () => clean(data).catch(showErr));
}

/* ---------- clean ---------- */

async function clean(data) {
  const actions = buildActions(data);
  if (!actions.length) return;
  const cats = Object.entries(settings)
    .filter(([, s]) => s.on)
    .map(([k]) => k);
  const liftCap = $("#liftCap").checked;
  if (
    !confirm(
      `Delete ${actions.length} item(s) — categories: ${cats.join(", ")}?\n\n` +
        `Releases delete with their git tags. This cannot be undone.`,
    )
  )
    return;
  $("#cleanBtn").disabled = true;
  $("#status").textContent = `Cleaning ${actions.length} item(s)…`;
  try {
    const res = await fetch("/api/clean", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ actions, liftCap }),
    });
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error ?? `${res.status} /api/clean`);
    }
    // The server streams progress lines (ndjson); read them as they land.
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let summary = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.type === "progress")
          $("#status").textContent = `Cleaning… ${msg.done}/${msg.total}: ${msg.label}`;
        else if (msg.type === "summary") summary = msg;
      }
    }
    const parts = [
      `<b>Clean finished:</b> ${summary.deleted} deleted, ${summary.skipped.length} skipped, ${summary.failed.length} failed, ${summary.rejected.length} not confirmed by server re-check.`,
    ];
    for (const s of summary.skipped)
      parts.push(`<p class="warn">skipped: ${esc(s.action.label)} — ${esc(s.reason ?? s.error ?? "")}</p>`);
    for (const f of summary.failed)
      parts.push(`<p class="err">failed: ${esc(f.action.label)} — ${esc(f.error ?? "")}</p>`);
    for (const r of summary.rejected)
      parts.push(`<p class="warn">not re-confirmed: ${esc(r.label ?? r.id)}</p>`);
    parts.push(`<button id="rescanAfter">Rescan to refresh</button>`);
    $("#cleanResult").innerHTML = parts.join("");
    $("#rescanAfter").addEventListener("click", () => loadScan().catch(showErr));
    $("#status").textContent = "Clean done — rescan to see the new state";
  } finally {
    $("#cleanBtn").disabled = false;
  }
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
