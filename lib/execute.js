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
export async function executeClean(
  client,
  actions,
  { onProgress, log, minDelay = 250, retryDelays = [5000, 15000] } = {},
) {
  const summary = { deleted: 0, failed: [], skipped: [] };
  const seenTags = new Set();
  let done = 0;

  for (const action of actions) {
    record(log, {
      ts: new Date().toISOString(),
      ...snapshot(action),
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
      record(log, {
        ts: new Date().toISOString(),
        ...snapshot(action),
        status: skip ? "skipped" : "failed",
        error: operationError.message,
      });
      (skip ? summary.skipped : summary.failed).push({
        action,
        reason: skip,
        error: operationError.message,
      });
    } else {
      record(log, {
        ts: new Date().toISOString(),
        ...snapshot(action),
        status: "deleted",
      });
      summary.deleted++;

      if (action.kind === "release" && action.tag) {
        // Delete each unique tag once, recording intent before making the
        // destructive request. Audit failures halt the remaining clean.
        const key = `${action.repo}:${action.tag}`;
        if (!seenTags.has(key)) {
          seenTags.add(key);
          const tagAction = { kind: "tag", repo: action.repo, id: action.tag };
          const tagSnapshot = {
            ts: new Date().toISOString(),
            kind: "tag",
            repo: action.repo,
            id: action.tag,
            label: `tag ${action.tag} (of ${action.label})`,
          };
          record(log, { ...tagSnapshot, status: "starting" });
          let tagError = null;
          try {
            await withRetries(client, tagAction, retryDelays);
          } catch (err) {
            tagError = err;
          }
          if (tagError?.status === 404) {
            record(log, { ...tagSnapshot, status: "skipped", error: tagError.message });
          } else if (tagError) {
            record(log, {
              ...tagSnapshot,
              status: "failed",
              error: tagError.message,
            });
            summary.failed.push({ action: tagAction, error: tagError.message });
          } else {
            record(log, { ...tagSnapshot, status: "deleted" });
          }
        }
      }
    }

    onProgress?.(++done, actions.length, action);
    if (minDelay && done < actions.length) await delay(minDelay);
  }

  return summary;
}
