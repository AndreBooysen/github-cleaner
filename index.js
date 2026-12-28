import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GitHubClient } from "./lib/github.js";
import { scanAccount } from "./lib/scan.js";
import { selectDeletions, validateActions } from "./lib/clean.js";
import { executeClean } from "./lib/execute.js";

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

function validateActionShape(a) {
  if (!a || typeof a !== "object") return "not an object";
  if (!KINDS.has(a.kind)) return `unknown kind "${a.kind}"`;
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
} = {}) {
  return http.createServer(async (req, res) => {
    const { pathname } = new URL(req.url, "http://127.0.0.1");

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

      if (req.method === "POST" && pathname === "/api/clean") {
        const t = getToken();
        if (!t) return sendJSON(res, 401, { error: "No token configured" });
        const body = JSON.parse((await readBody(req)) || "{}");
        const actions = body.actions;
        if (!Array.isArray(actions))
          return sendJSON(res, 400, { error: "actions must be an array" });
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

        // Double-key rule: independently re-scan and re-select with the
        // client's options; execute only actions both sides agree on.
        const scanData = await scan(clientFactory(t));
        const serverActions = selectDeletions(scanData, body.options ?? {});
        const { ok, rejected } = validateActions(actions, serverActions);

        const auditPath = path.join(
          auditDir,
          `deleted-${new Date().toISOString().slice(0, 10)}.jsonl`,
        );
        const audit = (entry) => {
          try {
            fs.appendFileSync(auditPath, JSON.stringify(entry) + "\n");
          } catch {}
        };

        const summary = await executeClean(clientFactory(t), ok, { log: audit });
        return sendJSON(res, 200, {
          ...summary,
          rejected: rejected.map((a) => ({
            kind: a.kind,
            repo: a.repo ?? a.org ?? null,
            id: a.id ?? a.versionId,
            label: a.label,
            reason: "not confirmed by server re-check",
          })),
        });
      }

      sendJSON(res, 404, { error: "Not found" });
    } catch (err) {
      sendJSON(res, 500, { error: err.message });
    }
  });
}

if (!process.env.GITHUB_CLEANER_NO_LISTEN) {
  makeServer().listen(PORT, "127.0.0.1", () => {
    console.log(`GitHub Cleaner running at http://127.0.0.1:${PORT}`);
    if (!token) console.log("No token configured yet — enter one in the UI.");
  });
}
