import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";

process.env.GITHUB_CLEANER_NO_LISTEN = "1";
const { makeServer } = await import("../index.js");
const TEST_AUDIT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "github-cleaner-api-test-"));
after(() => fs.rmSync(TEST_AUDIT_DIR, { recursive: true, force: true }));

function err(status, msg = "") {
  const e = new Error(`GitHub ${status}: ${msg}`);
  e.status = status;
  return e;
}

function stubClient() {
  const calls = [];
  return {
    calls,
    async request(path, { method = "GET" } = {}) {
      calls.push(`${method} ${path}`);
      if (method === "GET") throw err(404); // scan is stubbed; no GETs expected
    },
  };
}

const CANNED_SCAN = {
  accounts: [
    {
      login: "u",
      org: false,
      repos: [
        {
          fullName: "u/repo",
          releases: [
            { id: 4, tag: "t4", name: "v4" },
            { id: 3, tag: "t3", name: "v3" },
            { id: 2, tag: "t2", name: "v2" },
            { id: 1, tag: "t1", name: "v1" },
          ],
          workflowRuns: [],
          artifacts: [],
          caches: [],
        },
      ],
      packages: [],
    },
  ],
};

async function startServer(deps = {}) {
  const server = makeServer({
    getToken: () => "test-token",
    scan: async () => CANNED_SCAN,
    clientFactory: () => deps.client ?? stubClient(),
    auditDir: TEST_AUDIT_DIR,
    ...deps,
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  return { server, base: `http://127.0.0.1:${port}` };
}

/** Parse the ndjson progress stream; resolve the summary line. */
async function post(base, body) {
  const res = await fetch(`${base}/api/clean`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) return { status: res.status, data: await res.json() };
  const text = await res.text();
  let summary = null;
  let fatal = null;
  let fatalEvent = null;
  const progress = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "summary") summary = msg;
    else if (msg.type === "progress") progress.push(msg);
    else if (msg.type === "fatal") {
      fatal = msg.error;
      fatalEvent = msg;
    }
  }
  return { status: 200, data: summary, progress, fatal, fatalEvent };
}

async function beginClean(base, body, { signal } = {}) {
  const res = await fetch(`${base}/api/clean`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) return { status: res.status, data: await res.json() };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return {
    status: res.status,
    async nextEvent() {
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          if (line.trim()) return JSON.parse(line);
          continue;
        }
        const { done, value } = await reader.read();
        if (done) return null;
        buffer += decoder.decode(value, { stream: true });
      }
    },
    async cancel() {
      await reader.cancel().catch(() => {});
    },
  };
}

async function control(base, jobId, command, unitId) {
  const res = await fetch(`${base}/api/clean/control`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jobId, command, unitId }),
  });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

function rawRequest(base, path, { method = "POST", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(new URL(path, base), { method, headers }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

const rel = (id, tag, n = 3) => ({
  kind: "release",
  repo: "u/repo",
  id,
  tag,
  label: `v${id}`,
  n,
});

test("confirmed action matching fresh server selection is executed", async () => {
  const client = stubClient();
  const { server, base } = await startServer({ client });
  const { status, data, progress } = await post(base, {
    actions: [rel(1, "t1")],
  });
  assert.equal(status, 200);
  assert.equal(data.deleted, 1);
  assert.ok(progress.length > 0, "progress events streamed");
  assert.ok(client.calls.includes("DELETE /repos/u/repo/releases/1"));
  assert.ok(client.calls.includes("DELETE /repos/u/repo/git/refs/tags/t1"));
  server.close()
  server.closeAllConnections?.();
});

test("stale client tag is never used — the server's fresh tag is", async () => {
  const client = stubClient();
  const { server, base } = await startServer({ client });
  const { status, data } = await post(base, { actions: [rel(1, "evil")] });
  assert.equal(status, 200);
  assert.equal(data.deleted, 1);
  assert.ok(!client.calls.some((c) => c.includes("tags/evil")), "client tag payload must never be executed");
  assert.ok(client.calls.some((c) => c.includes("tags/t1")), "fresh server tag is used");
  server.close()
  server.closeAllConnections?.();
});

test("action not confirmed by server re-check is skipped, not executed", async () => {
  const client = stubClient();
  const { server, base } = await startServer({ client });
  const { status, data } = await post(base, { actions: [rel(1, "t1"), rel(2, "t2")] });
  assert.equal(status, 200);
  assert.equal(data.deleted, 1);
  assert.equal(data.rejected.length, 1);
  assert.equal(data.rejected[0].id, 2);
  assert.match(data.rejected[0].reason, /not confirmed by server re-check/);
  assert.ok(!client.calls.some((c) => c.includes("releases/2")));
  server.close()
  server.closeAllConnections?.();
});

test("unknown kind is rejected with 400", async () => {
  const { server, base } = await startServer();
  const { status } = await post(base, {
    actions: [{ kind: "branch", repo: "u/repo", id: 1, n: 3 }],
  });
  assert.equal(status, 400);
  server.close()
  server.closeAllConnections?.();
});

test("inconsistent per-category keep-N is rejected with 400", async () => {
  const { server, base } = await startServer();
  const { status } = await post(base, {
    actions: [rel(1, "t1", 3), rel(2, "t2", 1)],
  });
  assert.equal(status, 400);
  server.close()
  server.closeAllConnections?.();
});

test("first-run cap blocks large batches unless lifted", async () => {
  const blockedClient = stubClient();
  const { server, base } = await startServer({ cap: 1, client: blockedClient });
  const blocked = await post(base, { actions: [rel(1, "t1"), rel(2, "t2")] });
  assert.equal(blocked.status, 400);
  assert.match(blocked.data.error, /first-run safety cap/i);
  assert.equal(blocked.data.deleted, undefined, "cap rejection is not a clean result");
  assert.equal(blockedClient.calls.length, 0, "cap rejection makes no GitHub calls");

  const client = stubClient();
  const { server: s2, base: b2 } = await startServer({ cap: 1, client });
  const allowed = await post(b2, {
    actions: [rel(1, "t1"), rel(2, "t2")],
    liftCap: true,
  });
  assert.equal(allowed.status, 200);
  server.close()
  server.closeAllConnections?.();
  s2.close()
  server.closeAllConnections?.();
});

test("clean streams a no-deletions-yet phase before a slow recheck finishes", async () => {
  let releaseScan;
  let markScanStarted;
  const scanStarted = new Promise((resolve) => (markScanStarted = resolve));
  const scanGate = new Promise((resolve) => (releaseScan = resolve));
  const client = stubClient();
  const { server, base } = await startServer({
    client,
    scan: async () => {
      markScanStarted();
      await scanGate;
      return CANNED_SCAN;
    },
  });
  try {
    const controller = new AbortController();
    const request = fetch(`${base}/api/clean`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ actions: [rel(1, "t1")] }),
      signal: controller.signal,
    });
    await scanStarted;
    let responseArrived = false;
    const earlyResponse = await Promise.race([
      request.then((res) => {
        responseArrived = true;
        return res;
      }),
      new Promise((resolve) => setTimeout(() => resolve(null), 40)),
    ]);
    assert.ok(earlyResponse, "stream headers should arrive before the recheck completes");
    const reader = earlyResponse.body.getReader();
    const line = await reader.read();
    const phase = JSON.parse(new TextDecoder().decode(line.value).trim());
    assert.equal(phase.type, "phase");
    assert.equal(phase.phase, "rechecking");
    assert.match(phase.message, /no deletions yet/i);
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 20));
    releaseScan();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(responseArrived, true);
    assert.equal(client.calls.length, 0);
  } finally {
    releaseScan();
    server.close();
    server.closeAllConnections?.();
  }
});

test("confirm-each waits for the matching unit confirmation before deleting", async () => {
  const client = stubClient();
  const { server, base } = await startServer({ client });
  try {
    const stream = await beginClean(base, {
      actions: [rel(1, "t1")],
      confirmEach: true,
    });
    const phase = await stream.nextEvent();
    assert.equal(phase.type, "phase");
    const ready = await stream.nextEvent();
    assert.equal(ready.type, "phase");
    assert.equal(ready.phase, "ready");
    const prompt = await stream.nextEvent();
    assert.equal(prompt.type, "confirmation");
    assert.equal(prompt.kind, "release");
    assert.equal(prompt.label, "v1");
    assert.equal(client.calls.length, 0);

    const wrongUnit = await control(base, prompt.jobId, "confirm", "another-unit");
    assert.equal(wrongUnit.status, 409);
    assert.equal(client.calls.length, 0, "a mismatched unit cannot authorize deletion");

    const accepted = await control(base, prompt.jobId, "confirm", prompt.unitId);
    assert.equal(accepted.status, 200);
    const deleting = await stream.nextEvent();
    assert.equal(deleting.type, "phase");
    assert.equal(deleting.phase, "deleting");
    const progress = await stream.nextEvent();
    assert.equal(progress.type, "progress");
    const summary = await stream.nextEvent();
    assert.equal(summary.type, "summary");
    assert.equal(summary.completed, 1);
    assert.equal(summary.deleted, 1);
    assert.ok(client.calls.includes("DELETE /repos/u/repo/releases/1"));
    await stream.nextEvent();
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("skipping a prompted unit performs no GitHub delete", async () => {
  const client = stubClient();
  const { server, base } = await startServer({ client });
  try {
    const stream = await beginClean(base, {
      actions: [rel(1, "t1")],
      confirmEach: true,
    });
    await stream.nextEvent(); // phase
    await stream.nextEvent(); // ready
    const prompt = await stream.nextEvent();
    const skipped = await control(base, prompt.jobId, "skip", prompt.unitId);
    assert.equal(skipped.status, 200);
    const progress = await stream.nextEvent();
    assert.equal(progress.type, "progress");
    assert.deepEqual(progress.outcomes.map((item) => item.status), ["skipped"]);
    const summary = await stream.nextEvent();
    assert.equal(summary.skipped.length, 1);
    assert.equal(summary.deleted, 0);
    assert.equal(client.calls.length, 0);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("stop requested during recheck prevents every delete", async () => {
  let releaseScan;
  let markScanStarted;
  const scanStarted = new Promise((resolve) => (markScanStarted = resolve));
  const scanGate = new Promise((resolve) => (releaseScan = resolve));
  const client = stubClient();
  const { server, base } = await startServer({
    client,
    scan: async () => {
      markScanStarted();
      await scanGate;
      return CANNED_SCAN;
    },
  });
  try {
    const requestPromise = fetch(`${base}/api/clean`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ actions: [rel(1, "t1")] }),
    });
    await scanStarted;
    const response = await Promise.race([
      requestPromise,
      new Promise((resolve) => setTimeout(() => resolve(null), 40)),
    ]);
    if (!response) {
      releaseScan();
      await requestPromise;
      assert.fail("stream response should arrive before the recheck completes");
    }
    const reader = response.body.getReader();
    const first = await reader.read();
    const phase = JSON.parse(new TextDecoder().decode(first.value).trim());
    const stop = await control(base, phase.jobId, "stop");
    assert.equal(stop.status, 200);
    releaseScan();
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    const events = text.trim().split("\n").map(JSON.parse);
    const summary = events.find((event) => event.type === "summary");
    assert.equal(summary.stopped, true);
    assert.equal(summary.deleted, 0);
    assert.equal(client.calls.length, 0);
  } finally {
    releaseScan();
    server.close();
    server.closeAllConnections?.();
  }
});

test("pause requested during recheck takes effect before the first unit", async () => {
  let releaseScan;
  let markScanStarted;
  const scanStarted = new Promise((resolve) => (markScanStarted = resolve));
  const scanGate = new Promise((resolve) => (releaseScan = resolve));
  const client = stubClient();
  const { server, base } = await startServer({
    client,
    scan: async () => {
      markScanStarted();
      await scanGate;
      return CANNED_SCAN;
    },
  });
  try {
    const stream = await beginClean(base, { actions: [rel(1, "t1")] });
    const phase = await stream.nextEvent();
    await scanStarted;
    assert.equal(phase.type, "phase");
    const pausedRequest = await control(base, phase.jobId, "pause");
    assert.equal(pausedRequest.status, 200);
    releaseScan();
    const paused = await stream.nextEvent();
    assert.equal(paused.type, "phase");
    assert.equal(paused.phase, "ready");
    const pauseState = await stream.nextEvent();
    assert.equal(pauseState.type, "paused");
    assert.equal(client.calls.length, 0);
    assert.equal((await control(base, phase.jobId, "resume")).status, 200);
    assert.equal((await stream.nextEvent()).type, "resumed");
    assert.equal((await stream.nextEvent()).phase, "deleting");
    assert.equal((await stream.nextEvent()).type, "progress");
    const summary = await stream.nextEvent();
    assert.equal(summary.type, "summary");
    assert.equal(summary.deleted, 1);
  } finally {
    releaseScan();
    server.close();
    server.closeAllConnections?.();
  }
});

test("pause holds before the next unit and resume continues the same session", async () => {
  const client = stubClient();
  const { server, base } = await startServer({ client, minDelay: 500 });
  try {
    const stream = await beginClean(base, {
      actions: [rel(1, "t1", 2), rel(2, "t2", 2)],
    });
    const phase = await stream.nextEvent();
    const jobId = phase.jobId;
    assert.equal((await stream.nextEvent()).phase, "ready");
    assert.equal((await stream.nextEvent()).phase, "deleting");
    const first = await stream.nextEvent();
    assert.equal(first.type, "progress");
    assert.equal(first.done, 1);
    const pause = await control(base, jobId, "pause");
    assert.equal(pause.status, 200);
    const paused = await stream.nextEvent();
    assert.equal(paused.type, "paused");
    assert.deepEqual(
      client.calls.filter((call) => call.startsWith("DELETE ")),
      [
        "DELETE /repos/u/repo/releases/1",
        "DELETE /repos/u/repo/git/refs/tags/t1",
      ],
    );

    const resumedControl = await control(base, jobId, "resume");
    assert.equal(resumedControl.status, 200);
    assert.equal((await stream.nextEvent()).type, "resumed");
    assert.equal((await stream.nextEvent()).phase, "deleting");
    const second = await stream.nextEvent();
    assert.equal(second.type, "progress");
    assert.equal(second.done, 2);
    const summary = await stream.nextEvent();
    assert.equal(summary.type, "summary");
    assert.equal(summary.completed, 2);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("stop during an in-flight release finishes its tag unit but starts no later unit", async () => {
  let releaseRequest;
  let markReleaseStarted;
  const releaseStarted = new Promise((resolve) => (markReleaseStarted = resolve));
  const releaseGate = new Promise((resolve) => (releaseRequest = resolve));
  const client = {
    calls: [],
    async request(path, { method = "GET" } = {}) {
      this.calls.push(`${method} ${path}`);
      if (path === "/repos/u/repo/releases/1") {
        markReleaseStarted();
        await releaseGate;
      }
    },
  };
  const { server, base } = await startServer({ client, minDelay: 0 });
  try {
    const stream = await beginClean(base, {
      actions: [rel(1, "t1", 2), rel(2, "t2", 2)],
    });
    const phase = await stream.nextEvent();
    await stream.nextEvent(); // ready
    assert.equal((await stream.nextEvent()).phase, "deleting");
    await releaseStarted;
    const stop = await control(base, phase.jobId, "stop");
    assert.equal(stop.status, 200);
    const stopping = await stream.nextEvent();
    assert.equal(stopping.type, "stopping");
    releaseRequest();

    const events = [];
    for (;;) {
      const event = await stream.nextEvent();
      if (!event) break;
      events.push(event);
    }
    const summary = events.find((event) => event.type === "summary");
    assert.equal(summary.stopped, true);
    assert.equal(summary.deleted, 1);
    assert.equal(summary.notStarted.length, 1);
    assert.deepEqual(client.calls, [
      "DELETE /repos/u/repo/releases/1",
      "DELETE /repos/u/repo/git/refs/tags/t1",
    ]);
  } finally {
    releaseRequest();
    server.close();
    server.closeAllConnections?.();
  }
});

test("stream disconnect requests stop before any later unit begins", async () => {
  const client = stubClient();
  const { server, base } = await startServer({ client, minDelay: 100 });
  try {
    const controller = new AbortController();
    const stream = await beginClean(base, {
      actions: [rel(1, "t1", 2), rel(2, "t2", 2)],
    }, { signal: controller.signal });
    await stream.nextEvent(); // phase
    await stream.nextEvent(); // ready
    assert.equal((await stream.nextEvent()).phase, "deleting");
    const first = await stream.nextEvent();
    assert.equal(first.type, "progress");
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 180));
    assert.deepEqual(
      client.calls.filter((call) => call.startsWith("DELETE ")),
      [
        "DELETE /repos/u/repo/releases/1",
        "DELETE /repos/u/repo/git/refs/tags/t1",
      ],
    );
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("control endpoint rejects cross-origin commands and mismatched confirmations", async () => {
  const { server, base } = await startServer();
  try {
    const crossOrigin = await rawRequest(base, "/api/clean/control", {
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
      },
      body: JSON.stringify({ jobId: "not-a-job", command: "stop" }),
    });
    assert.equal(crossOrigin.status, 403);

    const stale = await control(base, "not-a-job", "confirm", "unit-1");
    assert.equal(stale.status, 409);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("clean rejects non-JSON content type (CSRF simple request)", async () => {
  const { server, base } = await startServer();
  const r = await rawRequest(base, "/api/clean", {
    headers: { "Content-Type": "text/plain" },
    body: JSON.stringify({ actions: [] }),
  });
  assert.equal(r.status, 403);
  server.close()
  server.closeAllConnections?.();
});

test("clean rejects cross-origin posts", async () => {
  const { server, base } = await startServer();
  const r = await rawRequest(base, "/api/clean", {
    headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
    body: JSON.stringify({ actions: [] }),
  });
  assert.equal(r.status, 403);
  server.close()
  server.closeAllConnections?.();
});

test("same-origin posts are accepted", async () => {
  const { server, base } = await startServer();
  const r = await rawRequest(base, "/api/clean", {
    headers: { "Content-Type": "application/json", Origin: base },
    body: JSON.stringify({ actions: [] }),
  });
  assert.notEqual(r.status, 403);
  server.close()
  server.closeAllConnections?.();
});

test("clean rejects a different localhost origin/port", async () => {
  const { server, base } = await startServer();
  try {
    const r = await rawRequest(base, "/api/clean", {
      headers: {
        "Content-Type": "application/json",
        Origin: "http://localhost:3000",
      },
      body: JSON.stringify({ actions: [] }),
    });
    assert.equal(r.status, 403);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("token endpoint rejects cross-origin posts before validating the token", async () => {
  const { server, base } = await startServer();
  try {
    const r = await rawRequest(base, "/api/token", {
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil.example",
      },
      body: JSON.stringify({ token: "not-a-real-token" }),
    });
    assert.equal(r.status, 403);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("concurrent cleans are blocked with 409", async () => {
  const slowClient = {
    calls: [],
    async request(path, { method = "GET" } = {}) {
      if (method === "DELETE") await new Promise((r) => setTimeout(r, 60));
      this.calls.push(`${method} ${path}`);
    },
  };
  const { server, base } = await startServer({ client: slowClient });
  const first = post(base, { actions: [rel(1, "t1")] });
  await new Promise((r) => setTimeout(r, 15));
  const second = await post(base, { actions: [] });
  assert.equal(second.status, 409);
  const done = await first;
  assert.equal(done.status, 200);
  server.close()
  server.closeAllConnections?.();
});

test("serves the shared selection module used by the dashboard", async () => {
  const { server, base } = await startServer();
  try {
    const response = await fetch(`${base}/selection.js`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /export function markData/);

    const summaryView = await fetch(`${base}/summary-view.js`);
    assert.equal(summaryView.status, 200);
    assert.match(await summaryView.text(), /export function renderSummary/);

    const stylesheet = await fetch(`${base}/style.css`);
    assert.equal(stylesheet.status, 200);
    assert.match(stylesheet.headers.get("content-type"), /text\/css/);
    assert.match(await stylesheet.text(), /\.cleanup-summary/);

    const progressModule = await fetch(`${base}/clean-progress.js`);
    assert.equal(progressModule.status, 200);
    assert.match(await progressModule.text(), /export function renderCleanProgress/);

    const app = await fetch(`${base}/app.js`);
    assert.equal(app.status, 200);
    const appSource = await app.text();
    assert.match(appSource, /confirmEach/);
    assert.match(appSource, /\/api\/clean\/control/);
    assert.match(appSource, /JSON\.stringify\(\{ actions, liftCap, confirmEach \}\)/);
    assert.match(appSource, /jobId: activeClean\.jobId/);
    assert.match(appSource, /\.\.\.\(unitId \? \{ unitId \} : \{\}\)/);
    assert.match(appSource, /Nothing was deleted/);
    assert.match(appSource, /lift first-run safety cap/);
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
});

test("audit log failure is surfaced and prevents any GitHub delete", async () => {
  const client = stubClient();
  const { server, base } = await startServer({
    client,
    auditDir: path.join(TEST_AUDIT_DIR, "missing-directory"),
  });
  const result = await post(base, { actions: [rel(1, "t1")] });
  assert.match(result.fatal ?? "", /audit log failed/i);
  assert.equal(result.fatalEvent.mayHavePartialUnit, true);
  assert.equal(client.calls.length, 0);
  server.close();
  server.closeAllConnections?.();
});
