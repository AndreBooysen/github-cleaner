let keepN = 3;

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
      <label>Keep latest <input type="number" id="keepN" min="1" value="${keepN}" style="width:4em"> per category</label>
      <span class="muted">${data.accounts.reduce((n, a) => n + a.repos.length, 0)} repos · ${data.accounts.reduce((n, a) => n + a.packages.length, 0)} packages
      · token scopes: ${data.scopes?.join(", ") || "—"}</span>
    </div>`;
}

function mark(list) {
  return list.map((item, i) => ({ ...item, delete: i >= keepN }));
}

function countStats(list) {
  const del = list.filter((x) => x.delete);
  const bytes = del.reduce((n, x) => n + (x.assetBytes ?? x.sizeBytes ?? 0), 0);
  return `${del.length} to delete${bytes ? ` · ${humanBytes(bytes)}` : ""}`;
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

/** Group artifacts by the workflow run that produced them. Artifacts from
 *  one run form a set and are kept or deleted together, whole set. */
function groupArtifacts(artifacts, keepN) {
  const groups = new Map();
  for (const a of artifacts) {
    const key = a.runId ?? `orphan-${a.id}`;
    if (!groups.has(key))
      groups.set(key, {
        runId: key,
        runName: a.runName,
        runBranch: a.runBranch,
        runCreatedAt: a.runCreatedAt,
        items: [],
      });
    groups.get(key).items.push(a);
  }
  const arr = [...groups.values()];
  arr.forEach((g, gi) => {
    g.delete = gi >= keepN;
    for (const item of g.items) item.delete = g.delete;
  });
  return arr;
}

function artifactsBlock(repo) {
  const groups = groupArtifacts(repo.artifacts, keepN);
  const del = repo.artifacts.filter((a) => a.delete);
  const bytes = del.reduce((n, a) => n + (a.sizeBytes ?? 0), 0);
  const stats = del.length
    ? `${del.length} to delete · ${humanBytes(bytes)}`
    : "none to delete";
  const rows = groups
    .map(
      (g) =>
        `<tr><td colspan="3"><b>Run:</b> ${esc(g.runName ?? `#${g.runId}`)}
          <span class="muted">— ${esc(g.runBranch ?? "?")} · ${age(g.runCreatedAt)} · ${g.items.length} file(s)</span></td>
          <td><span class="tag ${g.delete ? "del" : "keep"}">${g.delete ? "delete" : "keep"}</span></td></tr>` +
        g.items
          .map(
            (a) =>
              `<tr class="art"><td style="padding-left:24px">${esc(a.name)}${
                a.expired ? ' <span class="warn">expired</span>' : ""
              }</td><td>${humanBytes(a.sizeBytes)}</td><td>${age(a.createdAt)}</td><td></td></tr>`,
          )
          .join(""),
    )
    .join("");
  return `<h4 style="margin:10px 0 0">Artifacts <span class="muted">— grouped by workflow run (whole sets are kept or deleted) · ${stats} · counts against 500 MB</span></h4>
    ${repo.artifacts.length ? `<table><tr><th>Artifact</th><th>Size</th><th>Age</th><th>Plan</th></tr>${rows}</table>` : `<p class="muted" style="margin:4px 0">Empty ✓</p>`}`;
}

function repoSection(repo) {
  const releases = mark(repo.releases);
  const runs = mark(repo.workflowRuns);
  const caches = repo.caches.map((c) => ({ ...c, delete: true }));

  const relBytes = repo.releases.reduce((n, r) => n + r.assetBytes, 0);
  const artBytes = repo.artifacts.reduce((n, a) => n + a.sizeBytes, 0);
  const cacheBytes = repo.caches.reduce((n, c) => n + c.sizeBytes, 0);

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
        const versions = mark(p.versions);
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
    `<div class="grid"><button class="primary" id="rescan">Rescan</button>
     <span class="muted">Nothing is deleted yet — this pass only shows the state of everything.</span></div>` +
    data.accounts.map(accountSection).join("") +
    (data.errors?.length
      ? `<div class="card"><b>Scan errors</b>${data.errors
          .map((e) => `<p class="err">${esc(JSON.stringify(e))}</p>`)
          .join("")}</div>`
      : "");

  $("#keepN").addEventListener("change", (e) => {
    keepN = Math.max(1, Number(e.target.value) || 3);
    render(data);
  });
  $("#rescan").addEventListener("click", () => loadScan().catch(showErr));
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
