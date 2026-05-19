const http = require("http");
const fs = require("fs/promises");
const path = require("path");
const crypto = require("crypto");

const PORT = process.env.PORT || 3000;
const TOKEN_SECRET = process.env.TOKEN_SECRET || "dev-secret-change-me";
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, "public");
const DATA_DIR = path.join(ROOT, "data");
const DB_FILE = path.join(DATA_DIR, "db.json");

const clients = new Map();

const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon"
};

async function ensureDb() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    await fs.access(DB_FILE);
  } catch {
    await fs.writeFile(DB_FILE, JSON.stringify({ users: [], tasks: [] }, null, 2));
  }
}

async function readDb() {
  await ensureDb();
  const raw = await fs.readFile(DB_FILE, "utf8");
  return JSON.parse(raw);
}

async function writeDb(db) {
  await fs.writeFile(DB_FILE, JSON.stringify(db, null, 2));
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", chunk => {
      body += chunk;
      if (body.length > 1_000_000) {
        req.destroy();
        reject(new Error("Request body too large"));
      }
    });
    req.on("end", () => {
      if (!body) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function hashPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const hash = crypto.pbkdf2Sync(password, salt, 120000, 32, "sha256").toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  const [salt, hash] = stored.split(":");
  return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(hashPassword(password, salt).split(":")[1]));
}

function signToken(payload) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", TOKEN_SECRET).update(encoded).digest("base64url");
  return `${encoded}.${signature}`;
}

function verifyToken(token) {
  if (!token || !token.includes(".")) return null;
  const [encoded, signature] = token.split(".");
  const expected = crypto.createHmac("sha256", TOKEN_SECRET).update(encoded).digest("base64url");
  if (signature.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (payload.exp < Date.now()) return null;
  return payload;
}

function getToken(req) {
  const auth = req.headers.authorization || "";
  if (auth.startsWith("Bearer ")) return auth.slice(7);
  return null;
}

async function requireUser(req, res) {
  const payload = verifyToken(getToken(req));
  if (!payload) {
    sendJson(res, 401, { error: "Authentication required" });
    return null;
  }
  const db = await readDb();
  const user = db.users.find(item => item.id === payload.sub);
  if (!user) {
    sendJson(res, 401, { error: "User no longer exists" });
    return null;
  }
  return { db, user };
}

function publicUser(user) {
  return { id: user.id, name: user.name, email: user.email };
}

function validateTask(input) {
  const title = String(input.title || "").trim();
  const status = String(input.status || "todo");
  const priority = String(input.priority || "medium");
  const allowedStatus = ["todo", "in-progress", "done"];
  const allowedPriority = ["low", "medium", "high"];

  if (title.length < 2) return { error: "Task title must be at least 2 characters." };
  if (!allowedStatus.includes(status)) return { error: "Invalid task status." };
  if (!allowedPriority.includes(priority)) return { error: "Invalid task priority." };

  return {
    title,
    description: String(input.description || "").trim(),
    dueDate: String(input.dueDate || "").trim(),
    status,
    priority
  };
}

function broadcast(userId, event, payload) {
  const userClients = clients.get(userId);
  if (!userClients) return;
  const message = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of userClients) res.write(message);
}

async function serveStatic(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const requested = url.pathname === "/" ? "/index.html" : decodeURIComponent(url.pathname);
  const filePath = path.normalize(path.join(PUBLIC_DIR, requested));

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  try {
    const file = await fs.readFile(filePath);
    res.writeHead(200, { "Content-Type": contentTypes[path.extname(filePath)] || "application/octet-stream" });
    res.end(file);
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
}

async function handleApi(req, res) {
  const url = new URL(req.url, `http://${req.headers.host}`);
  const route = url.pathname;

  try {
    if (route === "/api/auth/register" && req.method === "POST") {
      const body = await parseBody(req);
      const name = String(body.name || "").trim();
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      if (name.length < 2 || !email.includes("@") || password.length < 6) {
        sendJson(res, 400, { error: "Use a name, valid email, and password of at least 6 characters." });
        return;
      }

      const db = await readDb();
      if (db.users.some(user => user.email === email)) {
        sendJson(res, 409, { error: "An account with this email already exists." });
        return;
      }

      const user = {
        id: crypto.randomUUID(),
        name,
        email,
        passwordHash: hashPassword(password),
        createdAt: new Date().toISOString()
      };
      db.users.push(user);
      await writeDb(db);
      const token = signToken({ sub: user.id, exp: Date.now() + 1000 * 60 * 60 * 24 * 7 });
      sendJson(res, 201, { token, user: publicUser(user) });
      return;
    }

    if (route === "/api/auth/login" && req.method === "POST") {
      const body = await parseBody(req);
      const email = String(body.email || "").trim().toLowerCase();
      const password = String(body.password || "");
      const db = await readDb();
      const user = db.users.find(item => item.email === email);
      if (!user || !verifyPassword(password, user.passwordHash)) {
        sendJson(res, 401, { error: "Invalid email or password." });
        return;
      }
      const token = signToken({ sub: user.id, exp: Date.now() + 1000 * 60 * 60 * 24 * 7 });
      sendJson(res, 200, { token, user: publicUser(user) });
      return;
    }

    if (route === "/api/me" && req.method === "GET") {
      const auth = await requireUser(req, res);
      if (!auth) return;
      sendJson(res, 200, { user: publicUser(auth.user) });
      return;
    }

    if (route === "/api/tasks/stream" && req.method === "GET") {
      const token = url.searchParams.get("token");
      const payload = verifyToken(token);
      if (!payload) {
        sendJson(res, 401, { error: "Authentication required" });
        return;
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive"
      });
      res.write("event: ready\ndata: {}\n\n");
      if (!clients.has(payload.sub)) clients.set(payload.sub, new Set());
      clients.get(payload.sub).add(res);
      req.on("close", () => {
        const userClients = clients.get(payload.sub);
        if (userClients) {
          userClients.delete(res);
          if (!userClients.size) clients.delete(payload.sub);
        }
      });
      return;
    }

    if (route === "/api/tasks" && req.method === "GET") {
      const auth = await requireUser(req, res);
      if (!auth) return;
      const tasks = auth.db.tasks
        .filter(task => task.userId === auth.user.id)
        .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
      sendJson(res, 200, { tasks });
      return;
    }

    if (route === "/api/tasks" && req.method === "POST") {
      const auth = await requireUser(req, res);
      if (!auth) return;
      const parsed = validateTask(await parseBody(req));
      if (parsed.error) {
        sendJson(res, 400, { error: parsed.error });
        return;
      }
      const now = new Date().toISOString();
      const task = {
        id: crypto.randomUUID(),
        userId: auth.user.id,
        ...parsed,
        createdAt: now,
        updatedAt: now
      };
      auth.db.tasks.push(task);
      await writeDb(auth.db);
      broadcast(auth.user.id, "tasks", { action: "created", task });
      sendJson(res, 201, { task });
      return;
    }

    const taskMatch = route.match(/^\/api\/tasks\/([^/]+)$/);
    if (taskMatch && (req.method === "PUT" || req.method === "DELETE")) {
      const auth = await requireUser(req, res);
      if (!auth) return;
      const task = auth.db.tasks.find(item => item.id === taskMatch[1] && item.userId === auth.user.id);
      if (!task) {
        sendJson(res, 404, { error: "Task not found." });
        return;
      }

      if (req.method === "DELETE") {
        auth.db.tasks = auth.db.tasks.filter(item => item.id !== task.id);
        await writeDb(auth.db);
        broadcast(auth.user.id, "tasks", { action: "deleted", taskId: task.id });
        sendJson(res, 200, { ok: true });
        return;
      }

      const parsed = validateTask(await parseBody(req));
      if (parsed.error) {
        sendJson(res, 400, { error: parsed.error });
        return;
      }
      Object.assign(task, parsed, { updatedAt: new Date().toISOString() });
      await writeDb(auth.db);
      broadcast(auth.user.id, "tasks", { action: "updated", task });
      sendJson(res, 200, { task });
      return;
    }

    sendJson(res, 404, { error: "Route not found." });
  } catch (error) {
    sendJson(res, 500, { error: error.message || "Server error" });
  }
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith("/api/")) {
    handleApi(req, res);
    return;
  }
  serveStatic(req, res);
});

server.on("error", error => {
  if (error.code === "EADDRINUSE") {
    console.error(`Port ${PORT} is already in use. Stop the other server or run with a different port, for example: $env:PORT=3001; npm run dev`);
    process.exit(1);
  }
  throw error;
});

ensureDb().then(() => {
  server.listen(PORT, () => {
    console.log(`Task Manager running at http://localhost:${PORT}`);
  });
});
