import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { GitHubClient } from "./lib/github.js";
import { scanAccount } from "./lib/scan.js";
import {
  groupActionsIntoUnits,
  selectDeletions,
  validateActions,
} from "./lib/clean.js";
import { executeCleanUnits } from "./lib/execute.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 7777;
const TOKEN_FILE = path.join(ROOT, ".token");

function loadEnvFile() {
  const file = path.join(ROOT, ".env");
  if (!fs.existsSync(file)) return {};
  const out = {};
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && m[1] !== "" && m[2] !== "")
      out[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
  return out;
}

const envFile = loadEnvFile();
let token =
  process.env.GITHUB_CLEANER_TOKEN ||
  envFile.GITHUB_CLEANER_TOKEN ||
  (fs.existsSync(TOKEN_FILE) ? fs.readFileSync(TOKEN_FILE, "utf8").trim() : "");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
};

const KINDS = new Set(["release", "run", "artifact", "cache", "package"]);
const KIND_TO_CAT = { release: "releases", package: "packages", artifact: "artifacts", run: "runs" };

function validateActionShape(a) {
  if (!a || typeof a !== "object") return "not an object";
  if (!KINDS.has(a.kind)) return `unknown kind "${a.kind}"`;
  if (a.kind !== "cache") {
    // The keep-N that produced this selection travels with every action so
    // the server can re-select without trusting a client options blob.
    if (!Number.isInteger(a.n) || a.n < 1)
      return "n (keep-count) must be an integer >= 1";
  }
  if (a.kind === "package") {
    if (!Number.isInteger(a.versionId)) return "versionId must be an integer";
    if (typeof a.type !== "string" || typeof a.name !== "string")
      return "package type/name required";
    return null;
  }
  if (!Number.isInteger(a.id)) return "id must be an integer";
  if (typeof a.repo !== "string") return "repo required";
  return null;
}

/** Derive the selection options from the action list itself (plan Task 3:
 *  "the options implied by the action list"), never from a client blob. */
function deriveOptions(actions) {
  const ns = {};
  const options = { releases: 0, packages: 0, artifacts: 0, runs: 0, caches: false };
  for (const a of actions) {
    if (a.kind === "cache") {
      options.caches = true;
      continue;
    }
    const cat = KIND_TO_CAT[a.kind];
    if (ns[cat] == null) ns[cat] = a.n;
    else if (ns[cat] !== a.n)
      return { error: `Inconsistent keep-N for ${cat}: ${ns[cat]} vs ${a.n}` };
  }
  for (const cat of Object.keys(ns)) options[cat] = ns[cat];
  return { options };
}

function sameOriginOk(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser clients (curl, tests)
  try {
    const parsed = new URL(origin);
    const host = String(req.headers.host ?? "").toLowerCase();
    return (
      parsed.protocol === "http:" &&
      ["127.0.0.1", "localhost"].includes(parsed.hostname) &&
      parsed.host.toLowerCase() === host
    );
  } catch {
    return false;
  }
}

function isJsonRequest(req) {
  return /^\s*application\/json(?:\s*;|$)/i.test(
    req.headers["content-type"] ?? "",
  );
}

function makeCleanSession(jobId, res, confirmEach) {
  let paused = false;
  let stopRequested = false;
  let finished = false;
  let unitStarted = false;
  let decision = null;
  let resume = null;
  let stopMessage = "Stop requested; waiting for the current safe unit to finish.";

  const write = (event) => {
    if (!res.destroyed && !res.writableEnded)
      res.write(JSON.stringify({ jobId, ...event }) + "\n");
  };

  const waitUntilResumed = async () => {
    if (!paused) return !stopRequested;
    write({ type: "paused", message: "Paused before the next cleanup unit." });
    await new Promise((resolve) => (resume = resolve));
    resume = null;
    if (stopRequested) return false;
    write({ type: "resumed", message: "Resuming cleanup." });
    return true;
  };

  const authorizeUnit = async (unit, index, total) => {
    if (stopRequested) return "stop";
    if (!(await waitUntilResumed())) return "stop";
    if (!confirmEach) {
      unitStarted = true;
      write({
        type: "phase",
        phase: "deleting",
        label: unit.label,
        message: `Starting safe unit ${index} of ${total}: ${unit.label}. A request may now be in progress; completed GitHub operations cannot be undone.`,
      });
      return "confirm";
    }

    const choice = await new Promise((resolve) => {
      decision = { unitId: unit.id, resolve };
      write({
        type: "confirmation",
        unitId: unit.id,
        index,
        total,
        kind: unit.kind,
        repo: unit.repo,
        label: unit.label,
        itemLabels: unit.actions.map((action) => action.label),
      });
    });
    decision = null;
    if (choice !== "confirm") return choice;
    if (!(await waitUntilResumed())) return "stop";
    unitStarted = true;
    write({
      type: "phase",
      phase: "deleting",
      label: unit.label,
      message: `Starting safe unit ${index} of ${total}: ${unit.label}. A request may now be in progress; completed GitHub operations cannot be undone.`,
    });
    return "confirm";
  };

  return {
    id: jobId,
    confirmEach,
    write,
    authorizeUnit,
    get stopRequested() {
      return stopRequested;
    },
    get finished() {
      return finished;
    },
    get unitStarted() {
      return unitStarted;
    },
    markFinished() {
      finished = true;
    },
    requestStop(message, emit = true) {
      if (finished) return;
      stopRequested = true;
      paused = false;
      stopMessage = message ?? stopMessage;
      resume?.();
      resume = null;
      if (decision) {
        const pending = decision;
        decision = null;
        pending.resolve("stop");
      }
      if (emit) write({ type: "stopping", message: stopMessage });
    },
    control(command, unitId) {
      if (finished) return { status: 409, error: "Clean session has finished." };
      if (command === "pause") {
        if (stopRequested)
          return { status: 409, error: "Clean is already stopping." };
        paused = true;
        return {
          status: 200,
          data: { accepted: true, message: "Pause will take effect between safe units." },
        };
      }
      if (command === "resume") {
        if (stopRequested)
          return { status: 409, error: "Clean is already stopping." };
        paused = false;
        resume?.();
        resume = null;
        return { status: 200, data: { accepted: true } };
      }
      if (command === "stop") {
        this.requestStop();
        return { status: 200, data: { accepted: true, message: stopMessage } };
      }
      if (command === "confirm" || command === "skip") {
        if (!decision || decision.unitId !== unitId)
          return {
            status: 409,
            error: "No matching cleanup unit is waiting for confirmation.",
          };
        const pending = decision;
        decision = null;
        pending.resolve(command);
        return { status: 200, data: { accepted: true } };
      }
      return { status: 400, error: "Unknown clean control command." };
    },
  };
}

function send(res, status, body, type = "application/json") {
  res.writeHead(status, { "Content-Type": type });
  res.end(body);
}

function sendJSON(res, status, data) {
  send(res, status, JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 5e6) req.destroy();
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

export function makeServer({
  getToken = () => token,
  scan = scanAccount,
  clientFactory = (t) => new GitHubClient(t),
  cap = 25,
  auditDir = ROOT,
  minDelay = 250,
} = {}) {
  let activeClean = null;
  const server = http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, "http://127.0.0.1");
    // A lifted-cap clean of 2000 actions can run for many minutes.
    server.requestTimeout = 0;

    try {
      if (req.method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        return send(
          res,
          200,
          fs.readFileSync(path.join(ROOT, "public", "index.html")),
          MIME[".html"],
        );
      }
      if (req.method === "GET" && pathname === "/app.js") {
        return send(
          res,
          200,
          fs.readFileSync(path.join(ROOT, "public", "app.js")),
          MIME[".js"],
        );
      }
      if (req.method === "GET" && pathname === "/selection.js") {
        return send(
          res,
          200,
          fs.readFileSync(path.join(ROOT, "public", "selection.js")),
          MIME[".js"],
        );
      }
      if (req.method === "GET" && pathname === "/summary-view.js") {
        return send(
          res,
          200,
          fs.readFileSync(path.join(ROOT, "public", "summary-view.js")),
          MIME[".js"],
        );
      }
      if (req.method === "GET" && pathname === "/clean-progress.js") {
        return send(
          res,
          200,
          fs.readFileSync(path.join(ROOT, "public", "clean-progress.js")),
          MIME[".js"],
        );
      }
      if (req.method === "GET" && pathname === "/style.css") {
        return send(
          res,
          200,
          fs.readFileSync(path.join(ROOT, "public", "style.css")),
          MIME[".css"],
        );
      }

      if (req.method === "GET" && pathname === "/api/me") {
        const t = getToken();
        if (!t) return sendJSON(res, 200, { authenticated: false });
        try {
          const { user, scopes } = await new GitHubClient(t).user();
          return sendJSON(res, 200, {
            authenticated: true,
            login: user.login,
            scopes,
          });
        } catch (err) {
          return sendJSON(res, 200, { authenticated: false, error: err.message });
        }
      }

      if (req.method === "POST" && pathname === "/api/token") {
        if (!isJsonRequest(req) || !sameOriginOk(req))
          return sendJSON(res, 403, {
            error: "Token updates require a same-origin JSON request",
          });
        const body = JSON.parse((await readBody(req)) || "{}");
        const candidate = String(body.token ?? "").trim();
        if (!candidate) return sendJSON(res, 400, { error: "Missing token" });
        try {
          const { user, scopes } = await new GitHubClient(candidate).user();
          token = candidate;
          fs.writeFileSync(TOKEN_FILE, token + "\n", { mode: 0o600 });
          return sendJSON(res, 200, {
            authenticated: true,
            login: user.login,
            scopes,
          });
        } catch (err) {
          return sendJSON(res, 401, { error: `Token rejected: ${err.message}` });
        }
      }

      if (req.method === "GET" && pathname === "/api/scan") {
        const t = getToken();
        if (!t) return sendJSON(res, 401, { error: "No token configured" });
        const data = await scan(clientFactory(t));
        return sendJSON(res, 200, data);
      }

      if (req.method === "POST" && pathname === "/api/clean/control") {
        if (!isJsonRequest(req))
          return sendJSON(res, 403, {
            error: "Content-Type must be application/json",
          });
        if (!sameOriginOk(req))
          return sendJSON(res, 403, { error: "Cross-origin posts are not allowed" });
        const body = JSON.parse((await readBody(req)) || "{}");
        if (typeof body.jobId !== "string" || typeof body.command !== "string")
          return sendJSON(res, 400, { error: "jobId and command are required" });
        if (!activeClean || activeClean.id !== body.jobId)
          return sendJSON(res, 409, { error: "No matching active clean session." });
        const result = activeClean.control(body.command, body.unitId);
        return result.status === 200
          ? sendJSON(res, 200, result.data)
          : sendJSON(res, result.status, { error: result.error });
      }

      if (req.method === "POST" && pathname === "/api/clean") {
        // CSRF gate: browsers may send "simple" cross-site POSTs without a
        // preflight; require JSON content-type and a same-origin Origin.
        if (!isJsonRequest(req))
          return sendJSON(res, 403, { error: "Content-Type must be application/json" });
        if (!sameOriginOk(req))
          return sendJSON(res, 403, { error: "Cross-origin posts are not allowed" });

        const t = getToken();
        if (!t) return sendJSON(res, 401, { error: "No token configured" });
        const body = JSON.parse((await readBody(req)) || "{}");
        const actions = body.actions;
        if (!Array.isArray(actions))
          return sendJSON(res, 400, { error: "actions must be an array" });
        if (body.confirmEach != null && typeof body.confirmEach !== "boolean")
          return sendJSON(res, 400, { error: "confirmEach must be a boolean" });
        if (actions.length > 2000)
          return sendJSON(res, 400, { error: "Too many actions (max 2000 per clean)" });
        if (!body.liftCap && actions.length > cap)
          return sendJSON(res, 400, {
            error: `First-run safety cap: at most ${cap} actions per clean while the cap is on (${actions.length} selected). Verify the preview, then tick "lift the cap".`,
          });
        for (const a of actions) {
          const bad = validateActionShape(a);
          if (bad)
            return sendJSON(res, 400, {
              error: `Invalid action ${JSON.stringify(a).slice(0, 120)} — ${bad}`,
            });
        }
        const derived = deriveOptions(actions);
        if (derived.error) return sendJSON(res, 400, { error: derived.error });

        if (activeClean)
          return sendJSON(res, 409, { error: "A clean is already running — wait for it to finish" });
        const session = makeCleanSession(randomUUID(), res, body.confirmEach === true);
        activeClean = session;
        res.writeHead(200, {
          "Content-Type": "application/x-ndjson",
          "Cache-Control": "no-store",
          "X-Accel-Buffering": "no",
        });
        res.on("close", () => {
          if (!session.finished && !res.writableEnded)
            session.requestStop("Browser connection closed; stopping before the next safe unit.", false);
        });
        try {
          try {
            session.write({
              type: "phase",
              phase: "rechecking",
              message: "Rechecking current GitHub state — no deletions yet.",
            });
            // Double-key rule: independently re-scan and re-select from the
            // options implied by the action list; only fresh server actions
            // that match the client confirmation become executable units.
            const scanData = await scan(clientFactory(t));
            const serverActions = selectDeletions(scanData, derived.options);
            const { ok, rejected } = validateActions(actions, serverActions);
            const units = groupActionsIntoUnits(ok);
            session.write({
              type: "phase",
              phase: "ready",
              message: `Fresh re-check complete: ${units.length} safe cleanup units; no deletions have happened yet.`,
              totalUnits: units.length,
            });
            const auditPath = path.join(
              auditDir,
              `deleted-${new Date().toISOString().slice(0, 10)}.jsonl`,
            );
            const audit = (entry) =>
              fs.appendFileSync(auditPath, JSON.stringify(entry) + "\n");
            let unitIndex = 0;
            const summary = await executeCleanUnits(clientFactory(t), units, {
              minDelay,
              log: audit,
              authorizeUnit: (unit) =>
                session.authorizeUnit(unit, ++unitIndex, units.length),
              onProgress: (done, total, unit, outcomes) =>
                session.write({
                  type: "progress",
                  done,
                  total,
                  unitId: unit.id,
                  kind: unit.kind,
                  repo: unit.repo,
                  label: unit.label,
                  outcomes,
                }),
            });
            const unitResults = summary.unitResults;
            const notStarted = units.slice(unitResults.length).map((unit) => ({
              unitId: unit.id,
              kind: unit.kind,
              repo: unit.repo,
              label: unit.label,
            }));
            session.write({
              type: "summary",
              ...summary,
              completed: unitResults.length,
              totalUnits: units.length,
              stopped: session.stopRequested || summary.stopped,
              notStarted,
              rejected: rejected.map((a) => ({
                kind: a.kind,
                repo: a.repo ?? a.org ?? null,
                id: a.id ?? a.versionId,
                label: a.label,
                reason: "not confirmed by server re-check",
              })),
            });
          } catch (err) {
            session.write({
              type: "fatal",
              error: `Clean halted before any further safe unit: ${err.message}`,
              mayHavePartialUnit: session.unitStarted,
            });
          }
        } finally {
          session.markFinished();
          if (activeClean === session) activeClean = null;
          if (!res.writableEnded) res.end();
        }
        return;
      }

      sendJSON(res, 404, { error: "Not found" });
    } catch (err) {
      sendJSON(res, 500, { error: err.message });
    }
  });
  return server;
}

if (!process.env.GITHUB_CLEANER_NO_LISTEN) {
  makeServer().listen(PORT, "127.0.0.1", () => {
    console.log(`GitHub Cleaner running at http://127.0.0.1:${PORT}`);
    if (!token) console.log("No token configured yet — enter one in the UI.");
  });
}
