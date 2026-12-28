import { setTimeout as delay } from "node:timers/promises";

const ENDPOINTS = {
  release: (a) => `/repos/${a.repo}/releases/${a.id}`,
  tag: (a) => `/repos/${a.repo}/git/refs/tags/${encodeURIComponent(a.id)}`,
  run: (a) => `/repos/${a.repo}/actions/runs/${a.id}`,
  artifact: (a) => `/repos/${a.repo}/actions/artifacts/${a.id}`,
  cache: (a) => `/repos/${a.repo}/actions/caches/${a.id}`,
  package: (a) =>
    a.org
      ? `/orgs/${a.org}/packages/${a.type}/${a.name}/versions/${a.versionId}`
      : `/user/packages/${a.type}/${a.name}/versions/${a.versionId}`,
};

function snapshot(a) {
  return {
    kind: a.kind,
    repo: a.repo ?? a.org ?? null,
    id: a.id ?? a.versionId,
    label: a.label,
  };
}

function skipReason(err) {
  if (err.status === 404) return "already gone";
  if (err.status === 403 && /5000/.test(err.message))
    return "public package with more than 5000 downloads — GitHub refuses deletion";
  return null;
}

async function del(client, path) {
  await client.request(path, { method: "DELETE" });
}

async function withRetries(client, action, retryDelays) {
  for (let i = 0; ; i++) {
    try {
      return await del(client, ENDPOINTS[action.kind](action));
    } catch (err) {
      if ((err.status === 403 || err.status === 429) && i < retryDelays.length) {
        await delay(retryDelays[i]);
        continue;
      }
      throw err;
    }
  }
}

function record(log, entry) {
  if (!log) return;
  try {
    log(entry);
  } catch (cause) {
    const error = new Error(`Audit log failed; cleaning halted: ${cause.message}`);
    error.name = "AuditLogError";
    error.cause = cause;
    throw error;
  }
}

/** Execute delete actions sequentially with throttling and retry.
 *  Returns { deleted, failed: [{action, error}], skipped: [{action, reason}] }.
 *  onProgress(done, total, action) fires after each attempt; log(entry)
 *  receives one JSONL-ready audit object per outcome. */
async function executeAction(client, action, { retryDelays, log, seenTags }) {
  const outcomes = [];
  const result = { deleted: 0, failed: [], skipped: [], outcomes };
  const actionSnapshot = snapshot(action);
  record(log, {
    ts: new Date().toISOString(),
    ...actionSnapshot,
    status: "starting",
  });

  let operationError = null;
  try {
    await withRetries(client, action, retryDelays);
  } catch (err) {
    operationError = err;
  }

  if (operationError) {
    const skip = skipReason(operationError);
    const outcome = {
      ...actionSnapshot,
      status: skip ? "skipped" : "failed",
      error: operationError.message,
    };
    record(log, { ts: new Date().toISOString(), ...outcome });
    outcomes.push(outcome);
    (skip ? result.skipped : result.failed).push({
      action,
      reason: skip,
      error: operationError.message,
    });
    return result;
  }

  record(log, {
    ts: new Date().toISOString(),
    ...actionSnapshot,
    status: "deleted",
  });
  outcomes.push({ ...actionSnapshot, status: "deleted" });
  result.deleted++;

  if (action.kind === "release" && action.tag)
    return mergeResult(
      result,
      await executeTag(client, action.repo, action.tag, action.label, {
        retryDelays,
        log,
        seenTags,
      }),
    );

  return result;
}

function mergeResult(target, source) {
  target.failed.push(...source.failed);
  target.skipped.push(...source.skipped);
  target.outcomes.push(...source.outcomes);
  return target;
}

async function executeTag(client, repo, tag, parentLabel, { retryDelays, log, seenTags }) {
  const key = `${repo}:${tag}`;
  if (seenTags.has(key))
    return { failed: [], skipped: [], outcomes: [] };
  seenTags.add(key);

  const tagAction = { kind: "tag", repo, id: tag };
  const tagSnapshot = {
    kind: "tag",
    repo,
    id: tag,
    label: `tag ${tag}${parentLabel ? ` (of ${parentLabel})` : ""}`,
  };
  record(log, {
    ts: new Date().toISOString(),
    ...tagSnapshot,
    status: "starting",
  });
  let tagError = null;
  try {
    await withRetries(client, tagAction, retryDelays);
  } catch (err) {
    tagError = err;
  }

  if (tagError?.status === 404) {
    const outcome = {
      ...tagSnapshot,
      status: "skipped",
      error: tagError.message,
    };
    record(log, { ts: new Date().toISOString(), ...outcome });
    return { failed: [], skipped: [], outcomes: [outcome] };
  }
  if (tagError) {
    const outcome = {
      ...tagSnapshot,
      status: "failed",
      error: tagError.message,
    };
    record(log, { ts: new Date().toISOString(), ...outcome });
    return {
      failed: [{ action: tagAction, error: tagError.message }],
      skipped: [],
      outcomes: [outcome],
    };
  }

  const outcome = { ...tagSnapshot, status: "deleted" };
  record(log, { ts: new Date().toISOString(), ...outcome });
  return { failed: [], skipped: [], outcomes: [outcome] };
}

/** Execute one safe confirmation/control unit at a time. */
export async function executeCleanUnits(
  client,
  units,
  {
    authorizeUnit,
    onProgress,
    log,
    minDelay = 250,
    retryDelays = [5000, 15000],
  } = {},
) {
  const summary = {
    deleted: 0,
    failed: [],
    skipped: [],
    stopped: false,
    unitResults: [],
  };
  const seenTags = new Set();

  for (let index = 0; index < units.length; index++) {
    const unit = units[index];
    const decision = (await authorizeUnit?.(unit)) ?? "confirm";
    if (decision === "stop") {
      summary.stopped = true;
      break;
    }
    if (decision !== "confirm" && decision !== "skip")
      throw new Error(`Invalid authorization decision: ${decision}`);

    const outcomes = [];
    if (decision === "skip") {
      for (const action of unit.actions) {
        summary.skipped.push({ action, reason: "skipped by user" });
        outcomes.push({
          ...snapshot(action),
          status: "skipped",
          reason: "skipped by user",
        });
      }
      summary.unitResults.push({
        unitId: unit.id,
        kind: unit.kind,
        label: unit.label,
        status: "skipped",
        outcomes,
      });
    } else {
      const beforeFailed = summary.failed.length;
      for (const [actionIndex, action] of unit.actions.entries()) {
        const result = await executeAction(
          client,
          unit.kind === "release-set" ? { ...action, tag: null } : action,
          {
          retryDelays,
          log,
          seenTags,
          },
        );
        summary.deleted += result.deleted;
        summary.failed.push(...result.failed);
        summary.skipped.push(...result.skipped);
        outcomes.push(...result.outcomes);
        if (minDelay && actionIndex < unit.actions.length - 1)
          await delay(minDelay);
      }
      if (unit.kind === "release-set") {
        const allReleasesDeleted =
          outcomes.length === unit.actions.length &&
          outcomes.every((outcome) => outcome.kind === "release" && outcome.status === "deleted");
        if (allReleasesDeleted) {
          mergeResult(
            { failed: summary.failed, skipped: summary.skipped, outcomes },
            await executeTag(
              client,
              unit.repo,
              unit.tag,
              unit.label,
              { retryDelays, log, seenTags },
            ),
          );
        } else {
          outcomes.push({
            kind: "tag",
            repo: unit.repo,
            id: unit.tag,
            label: `tag ${unit.tag}`,
            status: "not-attempted",
            reason: "a release sharing this tag was not deleted",
          });
        }
      }
      const hasFailures = summary.failed.length > beforeFailed;
      const deletedOutcomes = outcomes.filter(
        (outcome) => outcome.status === "deleted",
      ).length;
      const unitStatus = hasFailures
        ? deletedOutcomes > 0
          ? "partial"
          : "failed"
        : deletedOutcomes === 0
          ? "skipped"
          : deletedOutcomes < outcomes.length
            ? "partial"
            : "deleted";
      summary.unitResults.push({
        unitId: unit.id,
        kind: unit.kind,
        label: unit.label,
        status: unitStatus,
        outcomes,
      });
    }

    onProgress?.(
      index + 1,
      units.length,
      unit,
      outcomes,
    );
    if (minDelay && index < units.length - 1) await delay(minDelay);
  }

  return summary;
}

/** Execute delete actions sequentially with the legacy per-action callback. */
export async function executeClean(
  client,
  actions,
  { onProgress, ...options } = {},
) {
  const units = actions.map((action, index) => ({
    id: `unit-${index + 1}`,
    kind: action.kind,
    repo: action.repo ?? action.org ?? null,
    label: action.label ?? String(action.id ?? action.versionId),
    actions: [action],
  }));
  const summary = await executeCleanUnits(client, units, {
    ...options,
    authorizeUnit: async () => "confirm",
    onProgress: (done, total, unit) =>
      onProgress?.(done, total, unit.actions[0]),
  });
  return {
    deleted: summary.deleted,
    failed: summary.failed,
    skipped: summary.skipped,
  };
}
