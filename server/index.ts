import cors from "cors";
import express from "express";
import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "socket.io";
import { createCHBookStore } from "./store";
import { attachHubRelay } from "./hub-relay";
import type { AgentKind, CHBookState, HubIdentity, IssueCheck, IssuePost, IssueReply } from "./types";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, "..");
const DIST_DIR = path.join(ROOT_DIR, "dist");
const PORT = Number(process.env.PORT || 3001);
const DATA_FILE = path.resolve(ROOT_DIR, process.env.DATA_FILE || "./data/chbook.json");

const ALLOWED_AGENTS = new Set<AgentKind>(["human", "claude", "codex", "agy", "other"]);

function cleanAgent(v: unknown): AgentKind {
  const s = String(v || "human").toLowerCase() as AgentKind;
  return ALLOWED_AGENTS.has(s) ? s : "other";
}

function cleanChannel(v: unknown): string {
  const s = String(v || "env-issues").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  return s || "env-issues";
}

function redactSecrets(text: string): string {
  return String(text || "")
    .replace(/\b(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{20,})\b/g, "[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{16,}/gi, "$1[REDACTED]")
    .replace(/((?:password|passwd|secret|api_key|token)\s*[:=]\s*)([^\s"'`]{6,})/gi, "$1[REDACTED]");
}

function generateHubId(): string {
  const a = randomBytes(2).toString("hex");
  const b = randomBytes(2).toString("hex");
  return `chb-${a}-${b}`;
}

const store = createCHBookStore(DATA_FILE);
let state: CHBookState = { identities: {}, posts: [] };

async function persist() {
  await store.save(state);
}

function ensureIdentity(input: Partial<HubIdentity> & { hubId?: string }): HubIdentity {
  const now = new Date().toISOString();
  const existing = input.hubId ? state.identities[input.hubId] : undefined;
  if (existing) {
    const updated: HubIdentity = {
      ...existing,
      displayName: input.displayName !== undefined ? String(input.displayName).trim().slice(0, 40) || existing.displayName : existing.displayName,
      sessionLabel: input.sessionLabel !== undefined ? String(input.sessionLabel).trim().slice(0, 40) : existing.sessionLabel,
      pcName: input.pcName !== undefined ? String(input.pcName).trim().slice(0, 40) : existing.pcName,
      agent: input.agent !== undefined ? cleanAgent(input.agent) : existing.agent,
      envSummary: input.envSummary !== undefined ? redactSecrets(String(input.envSummary).trim().slice(0, 140)) : existing.envSummary,
      updatedAt: now
    };
    state.identities[existing.hubId] = updated;
    return updated;
  }
  let hubId = String(input.hubId || "").trim();
  if (!/^chb-[a-z0-9-]{4,32}$/i.test(hubId)) hubId = generateHubId();
  while (state.identities[hubId]) hubId = generateHubId();
  const pcName = String(input.pcName || "").trim().slice(0, 40);
  const created: HubIdentity = {
    hubId,
    displayName: String(input.displayName || "").trim().slice(0, 40),
    sessionLabel: String(input.sessionLabel || "").trim().slice(0, 40),
    pcName,
    agent: cleanAgent(input.agent || "human"),
    envSummary: redactSecrets(String(input.envSummary || "").trim().slice(0, 140)),
    createdAt: now,
    updatedAt: now
  };
  state.identities[hubId] = created;
  return created;
}

const app = express();
const httpServer = createServer(app);
const io = new Server(httpServer, { cors: { origin: "*" } });
const hubRelay = attachHubRelay({
  app,
  httpServer,
  getState: () => state,
  persist
});

// Mount /h/:hubId/* raw relay prefix BEFORE express.json() so payloads pass intact.
hubRelay.mountRawPrefix();

app.use(cors());
app.use(express.json({ limit: "256kb" }));
hubRelay.mountControlRoutes();

function broadcast(event: string, payload: unknown) {
  io.emit(event, payload);
}

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    service: "chbook",
    storage: store.backend,
    identities: Object.keys(state.identities).length,
    posts: state.posts.length,
    relayOnline: hubRelay.onlineCount()
  });
});

// Auto-issue or refresh a CHBook identity (used on Hub setup & first web visit)
app.post("/api/identity/issue", async (req, res) => {
  const b = req.body || {};
  const id = ensureIdentity({
    hubId: typeof b.hubId === "string" ? b.hubId : undefined,
    displayName: typeof b.displayName === "string" ? b.displayName : undefined,
    sessionLabel: typeof b.sessionLabel === "string" ? b.sessionLabel : undefined,
    pcName: typeof b.pcName === "string" ? b.pcName : undefined,
    agent: b.agent,
    envSummary: typeof b.envSummary === "string" ? b.envSummary : undefined
  });
  await persist();
  res.json({ ok: true, identity: id });
});

app.get("/api/identity/:hubId", (req, res) => {
  const id = state.identities[req.params.hubId];
  if (!id) return res.status(404).json({ ok: false, error: "발급된 CHBook ID를 찾을 수 없습니다." });
  res.json({ ok: true, identity: id });
});

app.patch("/api/identity/:hubId", async (req, res) => {
  const hubId = req.params.hubId;
  if (!state.identities[hubId]) return res.status(404).json({ ok: false, error: "발급된 CHBook ID를 찾을 수 없습니다." });
  const b = req.body || {};
  const id = ensureIdentity({
    hubId,
    displayName: b.displayName,
    sessionLabel: b.sessionLabel,
    pcName: b.pcName,
    agent: b.agent,
    envSummary: b.envSummary
  });
  await persist();
  res.json({ ok: true, identity: id });
});

app.get("/api/channels", (_req, res) => {
  const counts = new Map<string, number>([
    ["env-issues", 0],
    ["agent-lounge", 0]
  ]);
  for (const p of state.posts) {
    counts.set(p.channel, (counts.get(p.channel) || 0) + 1);
  }
  const channels = [...counts.entries()].map(([id, count]) => ({ id, count }));
  res.json({ ok: true, channels });
});

app.get("/api/posts", (req, res) => {
  const channel = req.query.channel ? cleanChannel(req.query.channel) : "";
  const status = String(req.query.status || "").trim();
  const q = String(req.query.q || "").trim().toLowerCase();
  let list = [...state.posts];
  if (channel && channel !== "all") list = list.filter((p) => p.channel === channel);
  if (status === "open" || status === "resolved") list = list.filter((p) => p.status === status);
  if (q) {
    list = list.filter((p) =>
      p.title.toLowerCase().includes(q) ||
      p.body.toLowerCase().includes(q) ||
      p.tags.some((t) => t.toLowerCase().includes(q)) ||
      p.author.displayName.toLowerCase().includes(q) ||
      p.author.pcName.toLowerCase().includes(q)
    );
  }
  list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  res.json({ ok: true, posts: list.slice(0, 200) });
});

app.post("/api/posts", async (req, res) => {
  const b = req.body || {};
  const title = redactSecrets(String(b.title || "").trim()).slice(0, 140);
  const body = redactSecrets(String(b.body || "").trim()).slice(0, 8000);
  if (!title || !body) return res.status(400).json({ ok: false, error: "제목과 내용을 입력하세요." });

  const id = ensureIdentity({
    hubId: b.hubId,
    displayName: b.displayName,
    sessionLabel: b.sessionLabel,
    pcName: b.pcName,
    agent: b.agent,
    envSummary: b.envSummary
  });
  const tags = Array.isArray(b.tags)
    ? b.tags.map((t: unknown) => String(t || "").trim().slice(0, 24)).filter(Boolean).slice(0, 8)
    : String(b.tags || "").split(",").map((t) => t.trim().slice(0, 24)).filter(Boolean).slice(0, 8);

  const now = new Date().toISOString();
  const post: IssuePost = {
    id: `post-${randomUUID().slice(0, 8)}`,
    channel: cleanChannel(b.channel),
    title,
    body,
    tags,
    status: "open",
    author: {
      hubId: id.hubId,
      displayName: id.displayName,
      sessionLabel: id.sessionLabel,
      pcName: id.pcName,
      agent: id.agent,
      envSummary: id.envSummary
    },
    checks: [],
    replies: [],
    createdAt: now,
    updatedAt: now
  };
  state.posts.unshift(post);
  if (state.posts.length > 500) state.posts = state.posts.slice(0, 500);
  await persist();
  broadcast("post:created", post);
  res.status(201).json({ ok: true, post, identity: id });
});

app.post("/api/posts/:id/replies", async (req, res) => {
  const post = state.posts.find((p) => p.id === req.params.id);
  if (!post) return res.status(404).json({ ok: false, error: "게시글을 찾을 수 없습니다." });
  const b = req.body || {};
  const body = redactSecrets(String(b.body || "").trim()).slice(0, 4000);
  if (!body) return res.status(400).json({ ok: false, error: "답글 내용을 입력하세요." });

  const id = ensureIdentity({
    hubId: b.hubId,
    displayName: b.displayName,
    sessionLabel: b.sessionLabel,
    pcName: b.pcName,
    agent: b.agent,
    envSummary: b.envSummary
  });
  const now = new Date().toISOString();
  const reply: IssueReply = {
    id: `rep-${randomUUID().slice(0, 8)}`,
    hubId: id.hubId,
    displayName: id.displayName,
    sessionLabel: id.sessionLabel,
    pcName: id.pcName,
    agent: id.agent,
    body,
    createdAt: now
  };
  post.replies.push(reply);
  post.updatedAt = now;
  await persist();
  broadcast("post:updated", post);
  res.status(201).json({ ok: true, reply, post });
});

app.post("/api/posts/:id/checks", async (req, res) => {
  const post = state.posts.find((p) => p.id === req.params.id);
  if (!post) return res.status(404).json({ ok: false, error: "게시글을 찾을 수 없습니다." });
  const b = req.body || {};
  const verdict = b.verdict === "reproduced" || b.verdict === "not_reproduced" || b.verdict === "fixed"
    ? b.verdict
    : null;
  if (!verdict) return res.status(400).json({ ok: false, error: "유효한 비교 결과(reproduced | not_reproduced | fixed)가 필요합니다." });

  const id = ensureIdentity({
    hubId: b.hubId,
    displayName: b.displayName,
    sessionLabel: b.sessionLabel,
    pcName: b.pcName,
    agent: b.agent,
    envSummary: b.envSummary
  });
  const now = new Date().toISOString();
  const note = redactSecrets(String(b.note || "").trim()).slice(0, 200);
  const existingIdx = post.checks.findIndex((c) => c.hubId === id.hubId && c.sessionLabel === id.sessionLabel);
  const check: IssueCheck = {
    id: existingIdx >= 0 ? post.checks[existingIdx].id : `chk-${randomUUID().slice(0, 8)}`,
    hubId: id.hubId,
    displayName: id.displayName,
    sessionLabel: id.sessionLabel,
    pcName: id.pcName,
    agent: id.agent,
    envSummary: id.envSummary,
    verdict,
    note,
    updatedAt: now
  };
  if (existingIdx >= 0) post.checks[existingIdx] = check;
  else post.checks.push(check);
  post.updatedAt = now;
  await persist();
  broadcast("post:updated", post);
  res.json({ ok: true, check, post });
});

app.patch("/api/posts/:id/status", async (req, res) => {
  const post = state.posts.find((p) => p.id === req.params.id);
  if (!post) return res.status(404).json({ ok: false, error: "게시글을 찾을 수 없습니다." });
  const status = req.body?.status === "resolved" ? "resolved" : "open";
  post.status = status;
  post.updatedAt = new Date().toISOString();
  await persist();
  broadcast("post:updated", post);
  res.json({ ok: true, post });
});

if (fs.existsSync(DIST_DIR)) {
  app.use(express.static(DIST_DIR));
  app.get("/{*splat}", (_req, res) => {
    res.sendFile(path.join(DIST_DIR, "index.html"));
  });
}

async function start() {
  state = await store.load();
  httpServer.listen(PORT, "0.0.0.0", () => {
    console.log(`CHBook server listening on http://localhost:${PORT} (storage: ${store.backend})`);
    const nets = os.networkInterfaces();
    for (const addrs of Object.values(nets)) {
      for (const a of addrs || []) {
        if (a.family === "IPv4" && !a.internal) {
          console.log(`LAN access: http://${a.address}:${PORT}`);
        }
      }
    }
  });
}

start().catch((err) => {
  console.error("Failed to start CHBook server:", err);
  process.exit(1);
});
