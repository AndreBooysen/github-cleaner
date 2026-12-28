import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GitHubClient } from "./lib/github.js";
import { scanAccount } from "./lib/scan.js";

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
      if (data.length > 1e6) req.destroy();
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, `http://127.0.0.1:${PORT}`);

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
      if (!token) return sendJSON(res, 200, { authenticated: false });
      const client = new GitHubClient(token);
      try {
        const { user, scopes } = await client.user();
        return sendJSON(res, 200, {
          authenticated: true,
          login: user.login,
          scopes,
        });
      } catch (err) {
        return sendJSON(res, 200, {
          authenticated: false,
          error: err.message,
        });
      }
    }

    if (req.method === "POST" && pathname === "/api/token") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const candidate = String(body.token ?? "").trim();
      if (!candidate) return sendJSON(res, 400, { error: "Missing token" });
      const client = new GitHubClient(candidate);
      try {
        const { user, scopes } = await client.user();
        token = candidate;
        fs.writeFileSync(TOKEN_FILE, token + "\n", { mode: 0o600 });
        return sendJSON(res, 200, {
          authenticated: true,
          login: user.login,
          scopes,
        });
      } catch (err) {
        return sendJSON(res, 401, {
          error: `Token rejected: ${err.message}`,
        });
      }
    }

    if (req.method === "GET" && pathname === "/api/scan") {
      if (!token) return sendJSON(res, 401, { error: "No token configured" });
      const data = await scanAccount(new GitHubClient(token));
      return sendJSON(res, 200, data);
    }

    sendJSON(res, 404, { error: "Not found" });
  } catch (err) {
    sendJSON(res, 500, { error: err.message });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`GitHub Cleaner running at http://127.0.0.1:${PORT}`);
  if (!token) console.log("No token configured yet — enter one in the UI.");
});
