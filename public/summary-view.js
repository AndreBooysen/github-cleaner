const LABELS = {
  releases: "Releases",
  packages: "Package versions",
  artifacts: "Artifacts",
  runs: "Workflow runs",
  caches: "Caches",
};

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) =>
    ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    })[char],
  );
}

function bytes(value) {
  const amount = Number.isFinite(value) && value > 0 ? value : 0;
  if (amount < 1024) return `${amount} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let number = amount;
  let unit = "B";
  for (const next of units) {
    number /= 1024;
    unit = next;
    if (number < 1024) break;
  }
  return `${number.toFixed(1)} ${unit}`;
}

function widthPercent(value, max) {
  if (!(value > 0) || !(max > 0)) return 0;
  return Math.max(0, Math.min(100, (value / max) * 100));
}

function bar(label, value, max, display, className = "") {
  const width = widthPercent(value, max);
  return `<div class="summary-bar ${className}">
    <span class="summary-bar__label" title="${esc(label)}">${esc(label)}</span>
    <span class="summary-bar__track" aria-hidden="true"><span style="width:${width}%"></span></span>
    <span class="summary-bar__value">${esc(display)}</span>
  </div>`;
}

export function renderSummary(summary) {
  const maxCategory = Math.max(0, ...summary.categories.map((row) => row.count));
  const categoryBars = summary.categories
    .map((row) =>
      bar(
        LABELS[row.key] ?? row.key,
        row.count,
        maxCategory,
        String(row.count),
        "summary-bar--count",
      ),
    )
    .join("");

  const repoBarsData = [...summary.artifactBytesByRepo];
  if (summary.otherArtifactBytes > 0)
    repoBarsData.push({ repo: "Other repositories", bytes: summary.otherArtifactBytes });
  const maxRepoBytes = Math.max(0, ...repoBarsData.map((row) => row.bytes));
  const repoBars = repoBarsData.length
    ? repoBarsData
        .map((row) =>
          bar(
            row.repo,
            row.bytes,
            maxRepoBytes,
            bytes(row.bytes),
            "summary-bar--bytes",
          ),
        )
        .join("")
    : `<p class="muted summary-empty">No selected artifact bytes</p>`;

  const inventoryCopy = `Known Actions artifacts: ${bytes(summary.artifactBytesTotal)} in the scan; ${bytes(summary.artifactBytesSelected)} selected. 500 MB is a plan reference, not a live quota meter.`;
  const warnings = [
    `<p class="summary-caveat">Artifact sizes are only part of the shared pool: private package sizes are not exposed by the scan. Cache usage is separate; release assets are free.</p>`,
    summary.packageListingIncomplete
      ? `<p class="summary-warning" role="status">Package inventory is incomplete; see the scan warnings below.</p>`
      : "",
  ].join("");

  return `<section class="cleanup-summary" aria-label="Cleanup summary">
    <div class="summary-card summary-card--count">
      <span class="summary-card__eyebrow">Selected cleanup</span>
      <strong class="summary-card__number">${summary.candidateCount}</strong>
      <span class="summary-card__detail">candidate items under the current rules</span>
    </div>
    <div class="summary-card summary-card--storage">
      <span class="summary-card__eyebrow">Known artifact bytes</span>
      <strong class="summary-card__number">${bytes(summary.artifactBytesSelected)}</strong>
      <span class="summary-card__detail">${esc(inventoryCopy)}</span>
    </div>
    <div class="summary-panel">
      <h2>Candidates by category</h2>
      ${categoryBars}
    </div>
    <div class="summary-panel">
      <h2>Selected artifact bytes by repository</h2>
      ${repoBars}
    </div>
    <div class="summary-notes">${warnings}</div>
  </section>`;
}
