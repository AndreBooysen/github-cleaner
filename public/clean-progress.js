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

function safeNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function progressPercent(done, total) {
  if (!(total > 0)) return 0;
  return Math.max(0, Math.min(100, (done / total) * 100));
}

export function unitResultStatus(outcomes = []) {
  const deletedCount = outcomes.filter(
    (outcome) => outcome.status === "deleted",
  ).length;
  const hasFailures = outcomes.some((outcome) => outcome.status === "failed");
  if (hasFailures) return deletedCount > 0 ? "partial" : "failed";
  if (deletedCount === 0) return "skipped";
  return deletedCount < outcomes.length ? "partial" : "deleted";
}

function actionLabel(item) {
  return item?.label ?? item?.action?.label ?? item?.id ?? item?.unitId ?? "Cleanup unit";
}

function unitKindLabel(kind) {
  return ({
    "release-set": "releases sharing a tag",
    release: "release and tag",
    "artifact-set": "workflow artifact set",
    artifact: "artifact",
    run: "workflow run",
    package: "package version",
    cache: "cache",
  })[kind] ?? kind ?? "cleanup unit";
}

function renderOutcomes(outcomes = []) {
  if (!outcomes.length) return "";
  return `<ul class="clean-progress__outcomes">${outcomes
    .map(
      (outcome) => `<li>
        <span class="clean-progress__status clean-progress__status--${esc(outcome.status)}">${esc(outcome.status)}</span>
        <span>${esc(actionLabel(outcome))}</span>
        ${outcome.error ? `<span class="clean-progress__error">— ${esc(outcome.error)}</span>` : ""}
        ${outcome.reason ? `<span class="muted">— ${esc(outcome.reason)}</span>` : ""}
      </li>`,
    )
    .join("")}</ul>`;
}

function renderSummary(summary = {}) {
  const failedCount = Array.isArray(summary.failed) ? summary.failed.length : 0;
  const skippedCount = Array.isArray(summary.skipped) ? summary.skipped.length : 0;
  const rejectedCount = Array.isArray(summary.rejected) ? summary.rejected.length : 0;
  const notStarted = summary.notStarted ?? [];
  const state = summary.stopped ? "Stopped safely" : "Clean finished";
  const rows = (summary.unitResults ?? [])
    .map(
      (unit) => `<li class="clean-progress__result">
        <div class="clean-progress__result-head">
          <span class="clean-progress__status clean-progress__status--${esc(unit.status)}">${esc(unit.status)}</span>
          <strong>${esc(unit.label)}</strong>
          ${unit.repo ? `<span class="muted">${esc(unit.repo)}</span>` : ""}
        </div>
        ${renderOutcomes(unit.outcomes)}
      </li>`,
    )
    .join("");
  const unstarted = notStarted.length
    ? `<div class="clean-progress__not-started"><b>Not started (${notStarted.length})</b><ul>${notStarted
        .map((unit) => `<li>${esc(actionLabel(unit))}${unit.repo ? ` <span class="muted">— ${esc(unit.repo)}</span>` : ""}</li>`)
        .join("")}</ul></div>`
    : "";
  const rejected = rejectedCount
    ? `<div class="clean-progress__not-started"><b>Not confirmed by the fresh re-check (${rejectedCount})</b><ul>${summary.rejected
        .map((item) => `<li>${esc(actionLabel(item))}${item.reason ? ` <span class="muted">— ${esc(item.reason)}</span>` : ""}</li>`)
        .join("")}</ul></div>`
    : "";

  return `<section class="clean-progress clean-progress--finished" role="status" aria-live="polite">
    <h2>${esc(state)}</h2>
    <p class="clean-progress__summary">${safeNumber(summary.deleted)} deleted · ${skippedCount} skipped · ${failedCount} failed · ${rejectedCount} not re-confirmed</p>
    ${summary.stopped ? `<p class="muted">Completed deletions cannot be undone. No not-started unit was sent to GitHub.</p>` : ""}
    ${unstarted}${rejected}
    ${rows ? `<details class="clean-progress__results" open><summary>Unit-by-unit results (${(summary.unitResults ?? []).length})</summary><ol>${rows}</ol></details>` : ""}
    ${failedCount ? renderOutcomes(summary.failed.map((item) => ({
      ...item,
      label: actionLabel(item),
      status: "failed",
    }))) : ""}
  </section>`;
}

export function renderCleanProgress(state = {}) {
  if (state.summary) return renderSummary(state.summary);

  const done = Math.max(0, safeNumber(state.done));
  const total = Math.max(0, safeNumber(state.total));
  const percent = progressPercent(done, total);
  const indeterminate = state.phase === "rechecking" || !(total > 0);
  const progress = `<div class="clean-progress__track ${indeterminate ? "clean-progress__indeterminate" : ""}"
      role="progressbar"
      aria-label="Cleanup progress"
      aria-valuemin="0"
      aria-valuemax="100"
      ${indeterminate ? "" : `aria-valuenow="${Math.round(percent)}"`}>
    <span style="width:${percent}%"></span>
  </div>`;
  const current = state.waitingUnit
    ? `<div class="clean-progress__confirmation" role="group" aria-label="Confirm cleanup unit">
        <span class="clean-progress__eyebrow">Confirm this cleanup unit</span>
        <strong>${esc(state.waitingUnit.label)}</strong>
      <span class="muted">${esc(unitKindLabel(state.waitingUnit.kind))}${state.waitingUnit.repo ? ` · ${esc(state.waitingUnit.repo)}` : ""}</span>
        ${state.waitingUnit.itemLabels?.length
          ? `<ul>${state.waitingUnit.itemLabels.map((label) => `<li>${esc(label)}</li>`).join("")}</ul>`
          : ""}
        <div class="clean-progress__actions">
          <button class="primary" data-clean-command="confirm" data-unit-id="${esc(state.waitingUnit.unitId)}" ${state.awaitingControl ? "disabled" : ""}>Confirm unit</button>
          <button data-clean-command="skip" data-unit-id="${esc(state.waitingUnit.unitId)}" ${state.awaitingControl ? "disabled" : ""}>Skip unit</button>
        </div>
      </div>`
    : "";

  const controls = state.running
    ? `<div class="clean-progress__actions">
        <button data-clean-command="${state.paused ? "resume" : "pause"}" ${state.stopping || state.pauseRequested ? "disabled" : ""}>
          ${state.paused ? "Resume" : state.pauseRequested ? "Pause requested…" : "Pause"}
        </button>
        <button class="danger" data-clean-command="stop" ${state.stopping ? "disabled" : ""}>
          ${state.stopping ? "Stopping after this unit…" : "Stop after this unit"}
        </button>
      </div>`
    : "";

  return `<section class="clean-progress ${state.running ? "" : "clean-progress--finished"}" role="region" aria-label="Clean progress" aria-live="polite">
    <div class="clean-progress__heading">
      <div>
        <span class="clean-progress__eyebrow">${state.running ? "Clean in progress" : "Clean halted"}</span>
        <h2>${state.paused ? "Paused" : state.stopping ? "Stopping safely" : state.running ? "Cleanup activity" : "Review clean status"}</h2>
      </div>
      ${total > 0 ? `<span class="clean-progress__count">${done} / ${total} units</span>` : ""}
    </div>
    <p class="clean-progress__message">${esc(state.message ?? "Preparing clean…")}</p>
    ${progress}
    ${state.currentLabel ? `<p class="clean-progress__current">Current unit: <b>${esc(state.currentLabel)}</b></p>` : ""}
    ${state.error ? `<p class="clean-progress__error">${esc(state.error)}</p>` : ""}
    ${current}
    ${controls}
    ${state.mayHavePartialUnit
      ? `<p class="clean-progress__error">The current unit may be partially complete. Completed GitHub operations cannot be undone. Re-scan before trying again.</p>`
      : ""}
    ${state.results?.length
      ? `<details class="clean-progress__results"><summary>Completed unit results (${state.results.length})</summary><ol>${state.results
          .map((unit) => `<li><b>${esc(unit.label)}</b>${renderOutcomes(unit.outcomes)}</li>`)
          .join("")}</ol></details>`
      : ""}
  </section>`;
}
