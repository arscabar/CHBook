import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { gunzipSync } from "node:zlib";
import type { IncomingMessage, Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import type { Express, Request, Response } from "express";
import { WebSocket, WebSocketServer } from "ws";
import type { CHBookState, RelayDevice, RelayDeviceRole, RelayHubRecord } from "./types";
import { hudLink, hudPath } from "./hud-link";

// Existing hubs can still have the old limit stored. Use the current cap without re-pairing.
const MAX_DEVICES_PER_HUB = 3;
const PAIR_TTL_MS = 5 * 60_000;
const DEVICE_TTL_MS = 30 * 24 * 3600_000;
const MAX_HTTP_BODY_BYTES = 10 * 1024 * 1024;
const MAX_PAIR_FAILURES = 5;
const HTTP_TIMEOUT_MS = 30_000;

interface PendingHttp {
  timer: NodeJS.Timeout;
  resolve: (msg: HttpResMsg) => void;
  reject: (err: Error) => void;
}

interface HttpResMsg {
  type: "http_res";
  reqId: string;
  status: number;
  headers?: Record<string, string | string[]>;
  body?: string; // base64
}

interface BridgedClient {
  ws: WebSocket;
  deviceId: string;
}

interface TunnelConn {
  hubId: string;
  ws: WebSocket;
  connectedAt: number;
  pendingHttp: Map<string, PendingHttp>;
  sockets: Map<string, BridgedClient>;
  pingTimer: NodeJS.Timeout;
}

interface PendingPairCode {
  hubId: string;
  code: string;
  label: string;
  role: RelayDeviceRole;
  expiresAt: number;
  failures: number;
}

function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

function safeEq(a: string, b: string): boolean {
  const ba = Buffer.from(String(a || ""), "utf8");
  const bb = Buffer.from(String(b || ""), "utf8");
  if (ba.length !== bb.length || ba.length === 0) return false;
  return timingSafeEqual(ba, bb);
}

function escHtml(s: string): string {
  return String(s || "").replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] || c
  ));
}

function isValidHubId(id: string): boolean {
  return /^[a-z0-9-]{4,40}$/i.test(id);
}

function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    out[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return out;
}

function readRawBody(req: IncomingMessage, maxBytes = MAX_HTTP_BODY_BYTES): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error("payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function isHttpsRequest(req: IncomingMessage): boolean {
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return proto === "https" || Boolean((req.socket as { encrypted?: boolean })?.encrypted);
}

function blockedRemotePath(pathname: string): boolean {
  return /^\/api\/(?:shutdown|remote|relay|pairing)(?:\/|$)/i.test(pathname);
}

function pairCookieName(hubId: string): string {
  return `chb_dev_${hubId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
}

function generatePairCode(): string {
  const raw = randomBytes(4).toString("hex").toUpperCase();
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

function publicDevice(d: RelayDevice) {
  return {
    id: d.id,
    label: d.label,
    role: d.role,
    createdAt: d.createdAt,
    lastSeenAt: d.lastSeenAt,
    expiresAt: d.expiresAt,
  };
}

function buildRelayManifest(hubId: string) {
  const base = `/h/${encodeURIComponent(hubId)}`;
  return {
    name: "Agent CLI Hub",
    short_name: "Agent Hub",
    id: `${base}/`,
    start_url: `${base}/`,
    scope: `${base}/`,
    display: "standalone",
    background_color: "#17171a",
    theme_color: "#1f1f23",
    icons: [
      { src: `${base}/icon-192.png`, sizes: "192x192", type: "image/png" },
      { src: `${base}/icon-512.png`, sizes: "512x512", type: "image/png" },
      { src: `${base}/icon.svg`, sizes: "any", type: "image/svg+xml" },
    ],
    share_target: {
      action: `${base}/share`,
      method: "POST",
      enctype: "multipart/form-data",
      params: {
        title: "title",
        text: "text",
        url: "url",
        files: [{ name: "files", accept: ["*/*"] }],
      },
    },
  };
}

function renderPairingHtml(hubId: string, { prefillCode = "", error = "", full = false } = {}): string {
  const safeHub = escHtml(hubId);
  const safeCode = escHtml(prefillCode);
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<link rel="manifest" href="/h/${encodeURIComponent(hubId)}/manifest.json">
<link rel="icon" href="/h/${encodeURIComponent(hubId)}/icon.svg">
<title>기기 등록 · Agent CLI Hub (${safeHub})</title>
<style>
:root{--bg:#0f1117;--card:#171a23;--line:#262b3a;--tx:#e8ecf4;--sub:#9aa4b8;--acc:#5b8cff;--err:#f87171}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:var(--bg);color:var(--tx);font:14px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;padding:16px}
.card{width:100%;max-width:400px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:24px}
h1{font-size:19px;margin:0 0 6px}
p{color:var(--sub);font-size:13px;margin:0 0 18px}
label{display:block;font-size:12px;color:var(--sub);margin-bottom:5px}
input{width:100%;padding:10px 12px;border-radius:8px;border:1px solid var(--line);background:#0c0f16;color:var(--tx);font-size:15px;margin-bottom:14px}
input[name="code"]{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;letter-spacing:1.5px;text-transform:uppercase;text-align:center}
button{width:100%;padding:11px;border:0;border-radius:8px;background:var(--acc);color:#fff;font-weight:600;font-size:14px;cursor:pointer}
button:disabled{opacity:.5;cursor:not-allowed}
.err{background:rgba(248,113,113,.12);border:1px solid rgba(248,113,113,.35);color:var(--err);padding:8px 10px;border-radius:8px;font-size:12.5px;margin-bottom:12px}
.foot{margin-top:14px;font-size:11.5px;color:var(--sub);text-align:center}
</style>
</head>
<body>
<div class="card">
  <h1>Agent CLI Hub 기기 등록</h1>
  <p>허브 <code>${safeHub}</code>에 이 기기를 연결합니다.<br>허브 PC의 <strong>고정 URL 릴레이</strong> 메뉴에서 발급한 5분 1회용 코드를 입력하세요.</p>
  ${error ? `<div class="err">${escHtml(error)}</div>` : ""}
  ${full ? `<div class="err">허브당 외부 기기는 최대 ${MAX_DEVICES_PER_HUB}대까지 등록할 수 있습니다. 기존 기기를 추방한 뒤 다시 시도하세요.</div>` : ""}
  <form method="POST" action="/h/${encodeURIComponent(hubId)}/_pair">
    <label for="pair-code">1회용 페어링 코드</label>
    <input id="pair-code" name="code" required autocomplete="off" placeholder="ABCD-1234" value="${safeCode}">
    <label for="pair-label">이 기기 별칭 (선택)</label>
    <input id="pair-label" name="label" maxlength="40" placeholder="예: 내 아이폰, 집 노트북">
    <button type="submit"${full ? " disabled" : ""}>이 기기 등록하기</button>
  </form>
  <div class="foot">CHBook 고정 URL 릴레이 · 허브당 최대 ${MAX_DEVICES_PER_HUB}대 · 30일 자동 만료</div>
</div>
</body>
</html>`;
}

function renderOfflineHtml(hubId: string): string {
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="8">
<title>허브 오프라인 · ${escHtml(hubId)}</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0f1117;color:#e8ecf4;font:14px/1.6 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;padding:16px;text-align:center}
.card{max-width:420px;background:#171a23;border:1px solid #262b3a;border-radius:14px;padding:24px}
p{color:#9aa4b8;font-size:13px}
</style>
</head>
<body><div class="card"><h2>대상 PC 허브가 오프라인입니다</h2><p><code>${escHtml(hubId)}</code> PC의 Agent CLI Hub가 켜지면 이 주소로 자동 연결됩니다. (8초마다 자동 재시도)</p></div></body>
</html>`;
}

function injectPrefixShim(html: string, base: string): string {
  const shim = `<script>(function(){var B=${JSON.stringify(base)};window.HUB_RELAY_BASE=B;window.HUB_HUD_LINK=true;`
    + `function fx(u){if(typeof u!=="string")return u;if(u.charAt(0)==="/"&&u.charAt(1)!=="/"&&u.indexOf(B+"/")!==0&&u!==B)return B+u;if(u.indexOf(location.origin+"/")===0&&u.indexOf(location.origin+B+"/")!==0&&u!==location.origin+B)return location.origin+B+u.slice(location.origin.length);if(u.indexOf("ws://")===0||u.indexOf("wss://")===0){try{var p=new URL(u);if(p.host===location.host&&p.pathname.indexOf(B+"/")!==0)return p.protocol+"//"+p.host+B+p.pathname+p.search}catch(e){}}return u}`
    + `var f=window.fetch;if(f)window.fetch=function(u,o){return f.call(this,fx(u),o)};`
    + `var W=window.WebSocket;if(W){window.WebSocket=function(u,p){return p!==undefined?new W(fx(u),p):new W(fx(u))};window.WebSocket.prototype=W.prototype;window.WebSocket.CONNECTING=W.CONNECTING;window.WebSocket.OPEN=W.OPEN;window.WebSocket.CLOSING=W.CLOSING;window.WebSocket.CLOSED=W.CLOSED}`
    + `var E=window.EventSource;if(E){window.EventSource=function(u,o){return new E(fx(u),o)};window.EventSource.prototype=E.prototype}`
    + `var X=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){arguments[1]=fx(u);return X.apply(this,arguments)};`
    + `var d=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,"src");if(d&&d.set)Object.defineProperty(HTMLImageElement.prototype,"src",{set:function(v){d.set.call(this,fx(v))},get:function(){return d.get.call(this)}});`
    + `})();</script>`;
  const rewritten = html.replace(/(\s(?:src|href|action)=["'])\/(?!\/)/gi, `$1${base}/`);
  return /<head[^>]*>/i.test(rewritten)
    ? rewritten.replace(/<head[^>]*>/i, (m) => m + shim)
    : shim + rewritten;
}

export function attachHubRelay({
  app,
  httpServer,
  getState,
  persist,
}: {
  app: Express;
  httpServer: HttpServer;
  getState: () => CHBookState;
  persist: () => Promise<void>;
}) {
  const tunnels = new Map<string, TunnelConn>();
  const pairCodes = new Map<string, PendingPairCode>();
  const link = hudLink();
  const wss = new WebSocketServer({ noServer: true });

  function getRelays(): Record<string, RelayHubRecord> {
    const s = getState();
    if (!s.relays) s.relays = {};
    return s.relays;
  }

  function pruneExpiredDevices(rec: RelayHubRecord): boolean {
    const now = Date.now();
    const before = rec.devices.length;
    rec.devices = rec.devices.filter((d) => Date.parse(d.expiresAt) > now);
    return rec.devices.length !== before;
  }

  function verifyHubSecret(req: Request, hubId: string): { rec: RelayHubRecord | null; status: number; error: string } {
    const rec = getRelays()[hubId];
    if (!rec) return { rec: null, status: 404, error: "등록된 릴레이 허브가 아닙니다." };
    const secret = String(req.headers["x-relay-secret"] || "");
    if (!secret || !safeEq(sha256(secret), rec.secretHash)) {
      return { rec: null, status: 403, error: "릴레이 인증 키가 올바르지 않습니다." };
    }
    return { rec, status: 200, error: "" };
  }

  function authenticateDevice(req: IncomingMessage, hubId: string, path = ""): RelayDevice | null {
    const rec = getRelays()[hubId];
    if (!rec) return null;
    pruneExpiredDevices(rec);
    const tok = parseCookies(req.headers.cookie)[pairCookieName(hubId)];
    if (!tok || tok.length < 32) return null;
    const hash = sha256(tok);
    const hud = hudPath(path);
    const hit = rec.devices.find((d) => safeEq(hash, d.tokenHash) ||
      (hud && d.role === "full" && safeEq(hash, d.hudTokenHash || "")));
    if (hit) hit.lastSeenAt = new Date().toISOString();
    return hit || null;
  }

  function closeTunnel(hubId: string, conn?: TunnelConn) {
    const cur = tunnels.get(hubId);
    if (!cur || (conn && cur !== conn)) return;
    tunnels.delete(hubId);
    clearInterval(cur.pingTimer);
    for (const p of cur.pendingHttp.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("tunnel closed"));
    }
    cur.pendingHttp.clear();
    for (const c of cur.sockets.values()) {
      try { c.ws.close(1012, "hub disconnected"); } catch {}
    }
    cur.sockets.clear();
    try { cur.ws.close(); } catch {}
  }

  function sendJson(ws: WebSocket, obj: unknown) {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(obj));
    }
  }

  // Mount /h/:hubId BEFORE express.json() so raw request bodies pass through unmodified.
  function mountRawPrefix() {
    app.use("/h/:hubId", async (req: Request, res: Response) => {
      const hubId = String(req.params.hubId || "");
      if (!isValidHubId(hubId)) {
        res.status(400).send("Invalid hubId");
        return;
      }
      const origUrl = req.originalUrl || req.url;
      const prefix = `/h/${hubId}`;
      const qIdx = origUrl.indexOf("?");
      const origPath = qIdx >= 0 ? origUrl.slice(0, qIdx) : origUrl;
      const origQuery = qIdx >= 0 ? origUrl.slice(qIdx) : "";

      if (origPath === prefix) {
        res.redirect(302, `${prefix}/${origQuery}`);
        return;
      }

      const subPath = origPath.slice(prefix.length) || "/";
      const subFull = `${subPath}${origQuery}`;

      const framed = req.headers["sec-fetch-dest"] === "iframe";
      if (framed) res.setHeader("Content-Security-Policy", "frame-ancestors 'self' https://*.ts.net:*");
      const secure = isHttpsRequest(req);
      const embedded = framed && secure && req.headers["sec-fetch-site"] === "same-origin";
      const cookieFlags = embedded ? "Secure; SameSite=None; Partitioned" : "SameSite=Lax" + (secure ? "; Secure" : "");
      if (subPath === "/_hud/link" || subPath === "/_hud/claim" || subPath === "/_hud/request") {
        res.setHeader("Cache-Control", "no-store");
        if (!secure || req.method !== "POST") { res.status(403).end(); return; }
        const rec = getRelays()[hubId];
        if (!rec) { res.status(404).end(); return; }
        pruneExpiredDevices(rec);
        if (subPath === "/_hud/request") {
          link.start(req, res, hubId);
        } else if (subPath === "/_hud/link") {
          link.issue(req, res, hubId, authenticateDevice(req, hubId));
        } else {
          await link.claim(req, res, rec, pairCookieName(hubId), prefix, persist);
        }
        return;
      }
      if (subPath === "/_logout" && req.method === "POST") {
        res.setHeader("Set-Cookie", `${pairCookieName(hubId)}=; HttpOnly; ${cookieFlags}; Path=${prefix}; Max-Age=0`);
        res.redirect(303, `${prefix}/`);
        return;
      }

      if (subPath === "/_pair" && req.method === "POST") {
        try {
          const raw = await readRawBody(req, 8192);
          const ct = String(req.headers["content-type"] || "");
          let code = "";
          let label = "";
          if (ct.includes("application/json")) {
            const j = JSON.parse(raw.toString("utf8") || "{}");
            code = String(j.code || "");
            label = String(j.label || "");
          } else {
            const params = new URLSearchParams(raw.toString("utf8"));
            code = String(params.get("code") || "");
            label = String(params.get("label") || "");
          }
          code = code.trim().toUpperCase();
          label = label.trim().slice(0, 40);

          const rec = getRelays()[hubId];
          if (!rec) {
            res.status(404).type("html").send(renderPairingHtml(hubId, { error: "등록된 허브를 찾을 수 없습니다." }));
            return;
          }
          pruneExpiredDevices(rec);
          if (rec.devices.length >= MAX_DEVICES_PER_HUB) {
            res.status(409).type("html").send(renderPairingHtml(hubId, { full: true }));
            return;
          }
          const pending = pairCodes.get(hubId);
          if (!pending || pending.expiresAt <= Date.now()) {
            pairCodes.delete(hubId);
            res.status(403).type("html").send(renderPairingHtml(hubId, { error: "페어링 코드가 없거나 만료되었습니다. 허브 PC에서 새로 발급하세요." }));
            return;
          }
          if (!safeEq(code, pending.code)) {
            pending.failures += 1;
            if (pending.failures >= MAX_PAIR_FAILURES) pairCodes.delete(hubId);
            res.status(403).type("html").send(renderPairingHtml(hubId, { error: "페어링 코드가 일치하지 않습니다." }));
            return;
          }

          const rawDeviceToken = randomBytes(32).toString("hex");
          const nowIso = new Date().toISOString();
          const device: RelayDevice = {
            id: `dev-${randomBytes(5).toString("hex")}`,
            label: label || pending.label || "외부 기기",
            role: pending.role,
            tokenHash: sha256(rawDeviceToken),
            createdAt: nowIso,
            lastSeenAt: nowIso,
            expiresAt: new Date(Date.now() + DEVICE_TTL_MS).toISOString(),
          };
          rec.devices.push(device);
          rec.updatedAt = nowIso;
          pairCodes.delete(hubId);
          await persist();

          res.setHeader("Set-Cookie", `${pairCookieName(hubId)}=${rawDeviceToken}; HttpOnly; ${cookieFlags}; Path=${prefix}; Max-Age=${Math.floor(DEVICE_TTL_MS / 1000)}`);
          res.redirect(303, `${prefix}/`);
        } catch (err) {
          res.status(400).type("html").send(renderPairingHtml(hubId, { error: (err as Error)?.message || "페어링 오류" }));
        }
        return;
      }

      if (subPath === "/manifest.json" && req.method === "GET") {
        if (!getRelays()[hubId]) { res.status(404).end(); return; }
        res.setHeader("content-type", "application/manifest+json; charset=utf-8");
        res.setHeader("cache-control", "no-cache");
        res.json(buildRelayManifest(hubId));
        return;
      }

      const isPublicPwaIcon = req.method === "GET" && ["/icon-192.png", "/icon-512.png", "/icon.svg"].includes(subPath) && Boolean(getRelays()[hubId]);
      const device = authenticateDevice(req, hubId, subPath);
      if (!device && !isPublicPwaIcon) {
        const rec = getRelays()[hubId];
        const full = Boolean(rec && rec.devices.length >= MAX_DEVICES_PER_HUB);
        const prefill = typeof req.query?.pair === "string" ? req.query.pair : "";
        res.status(subPath === "/" ? 200 : 401).type("html").send(renderPairingHtml(hubId, { prefillCode: prefill, full }));
        return;
      }
      const effectiveRole: RelayDeviceRole = device ? device.role : "readonly";

      if (blockedRemotePath(subPath)) {
        res.status(403).json({ error: "이 경로는 원격 릴레이에서 차단되어 있습니다." });
        return;
      }
      if (effectiveRole === "readonly" && !["GET", "HEAD"].includes(req.method)) {
        res.status(403).json({ error: "읽기 전용 기기에서는 수정할 수 없습니다." });
        return;
      }
      if (subPath === "/api/events") {
        res.status(204).end();
        return;
      }

      const tunnel = tunnels.get(hubId);
      if (!tunnel || tunnel.ws.readyState !== WebSocket.OPEN) {
        if (subPath.startsWith("/api/")) res.status(503).json({ error: "허브 PC가 오프라인입니다." });
        else res.status(503).type("html").send(renderOfflineHtml(hubId));
        return;
      }

      try {
        const reqBody = ["GET", "HEAD"].includes(req.method) ? Buffer.alloc(0) : await readRawBody(req);
        const reqId = randomBytes(8).toString("hex");
        const fwdHeaders: Record<string, string> = {};
        const clientAcceptsGzip = /\bgzip\b/i.test(String(req.headers["accept-encoding"] || ""));
        for (const [k, v] of Object.entries(req.headers)) {
          const kl = k.toLowerCase();
          if (["host", "cookie", "connection", "content-length", "accept-encoding", "x-hub-relay-internal", "x-hub-relay-role"].includes(kl)) continue;
          if (typeof v === "string") fwdHeaders[k] = v;
          else if (Array.isArray(v)) fwdHeaders[k] = v.join(", ");
        }
        if (clientAcceptsGzip) fwdHeaders["accept-encoding"] = "gzip";

        const resp = await new Promise<HttpResMsg>((resolve, reject) => {
          const timer = setTimeout(() => {
            tunnel.pendingHttp.delete(reqId);
            reject(new Error("gateway timeout"));
          }, HTTP_TIMEOUT_MS);
          tunnel.pendingHttp.set(reqId, { timer, resolve, reject });
          sendJson(tunnel.ws, {
            type: "http_req",
            reqId,
            method: req.method,
            path: subFull,
            headers: fwdHeaders,
            role: effectiveRole,
            body: reqBody.length ? reqBody.toString("base64") : "",
          });
        });

        let bodyBuf = resp.body ? Buffer.from(resp.body, "base64") : Buffer.alloc(0);
        const outHeaders: Record<string, string | string[]> = {};
        let contentType = "";
        let contentEncoding = "";
        for (const [k, v] of Object.entries(resp.headers || {})) {
          const kl = k.toLowerCase();
          if (kl === "content-encoding") { contentEncoding = String(v).toLowerCase().trim(); continue; }
          if (["content-length", "transfer-encoding", "connection", "set-cookie"].includes(kl)) continue;
          if (kl === "content-type") contentType = String(v);
          if (kl === "location" && typeof v === "string" && v.startsWith("/") && !v.startsWith(`${prefix}/`)) {
            outHeaders[k] = `${prefix}${v}`;
          } else {
            outHeaders[k] = v;
          }
        }
        const isGzip = contentEncoding === "gzip";
        const needsHtmlShim = /text\/html/i.test(contentType) && bodyBuf.length > 0 && !subPath.startsWith("/local-proxy/");
        if (needsHtmlShim) {
          if (isGzip) {
            try { bodyBuf = gunzipSync(bodyBuf); } catch {}
          }
          const html = injectPrefixShim(bodyBuf.toString("utf8"), prefix);
          bodyBuf = Buffer.from(html, "utf8");
        } else if (isGzip) {
          if (clientAcceptsGzip) {
            outHeaders["content-encoding"] = "gzip";
          } else {
            try { bodyBuf = gunzipSync(bodyBuf); } catch {}
          }
        }
        res.status(resp.status || 502);
        for (const [k, v] of Object.entries(outHeaders)) res.setHeader(k, v);
        res.setHeader("cache-control", isPublicPwaIcon ? "public, max-age=3600" : "no-store");
        res.setHeader("x-content-type-options", "nosniff");
        res.setHeader("content-length", String(bodyBuf.length));
        res.end(bodyBuf);
      } catch (err) {
        if (!res.headersSent) {
          res.status(504).json({ error: (err as Error)?.message || "릴레이 요청 시간이 초과되었습니다." });
        }
      }
    });
  }

  // Mount /api/relay/* AFTER express.json()
  function mountControlRoutes() {
    app.post("/api/relay/register", async (req: Request, res: Response) => {
      const hubId = String(req.body?.hubId || "").trim();
      const secret = String(req.body?.secret || "").trim();
      if (!isValidHubId(hubId) || secret.length < 24) {
        res.status(400).json({ ok: false, error: "유효한 hubId와 24자 이상의 relay secret이 필요합니다." });
        return;
      }
      const relays = getRelays();
      const existing = relays[hubId];
      if (existing) {
        if (!safeEq(sha256(secret), existing.secretHash)) {
          res.status(403).json({ ok: false, error: "이미 다른 인증 키로 등록된 hubId입니다." });
          return;
        }
        pruneExpiredDevices(existing);
        existing.maxDevices = MAX_DEVICES_PER_HUB;
        existing.updatedAt = new Date().toISOString();
        await persist();
        res.json({ ok: true, hubId, maxDevices: MAX_DEVICES_PER_HUB, devices: existing.devices.map(publicDevice), online: tunnels.has(hubId) });
        return;
      }
      const rec: RelayHubRecord = {
        hubId,
        secretHash: sha256(secret),
        maxDevices: MAX_DEVICES_PER_HUB,
        devices: [],
        updatedAt: new Date().toISOString(),
      };
      relays[hubId] = rec;
      await persist();
      res.status(201).json({ ok: true, hubId, maxDevices: MAX_DEVICES_PER_HUB, devices: [], online: false });
    });

    app.get("/api/relay/status/:hubId", (req: Request, res: Response) => {
      const hubId = String(req.params.hubId || "");
      const auth = verifyHubSecret(req, hubId);
      if (!auth.rec) { res.status(auth.status).json({ ok: false, error: auth.error }); return; }
      pruneExpiredDevices(auth.rec);
      const pending = pairCodes.get(hubId);
      const validPending = pending && pending.expiresAt > Date.now()
        ? { code: pending.code, label: pending.label, role: pending.role, expiresAt: pending.expiresAt }
        : null;
      if (pending && !validPending) pairCodes.delete(hubId);
      res.json({
        ok: true,
        hubId,
        online: tunnels.has(hubId),
        maxDevices: MAX_DEVICES_PER_HUB,
        devices: auth.rec.devices.map(publicDevice),
        pendingPair: validPending,
      });
    });

    app.post("/api/relay/pair-code", (req: Request, res: Response) => {
      const hubId = String(req.body?.hubId || "").trim();
      const auth = verifyHubSecret(req, hubId);
      if (!auth.rec) { res.status(auth.status).json({ ok: false, error: auth.error }); return; }
      pruneExpiredDevices(auth.rec);
      if (auth.rec.devices.length >= MAX_DEVICES_PER_HUB) {
        res.status(409).json({
          ok: false,
          error: `허브당 외부 기기는 최대 ${MAX_DEVICES_PER_HUB}대까지 등록할 수 있습니다. 기존 기기를 추방한 뒤 다시 시도하세요.`,
        });
        return;
      }
      const label = String(req.body?.label || "").trim().slice(0, 40) || "외부 기기";
      const role: RelayDeviceRole = req.body?.role === "readonly" ? "readonly" : "full";
      const code = generatePairCode();
      const expiresAt = Date.now() + PAIR_TTL_MS;
      pairCodes.set(hubId, { hubId, code, label, role, expiresAt, failures: 0 });
      res.json({
        ok: true,
        code,
        label,
        role,
        expiresAt,
        pairPath: `/h/${encodeURIComponent(hubId)}/?pair=${encodeURIComponent(code)}`,
      });
    });

    app.delete("/api/relay/devices/:hubId/:deviceId", async (req: Request, res: Response) => {
      const hubId = String(req.params.hubId || "");
      const deviceId = String(req.params.deviceId || "");
      const auth = verifyHubSecret(req, hubId);
      if (!auth.rec) { res.status(auth.status).json({ ok: false, error: auth.error }); return; }
      const before = auth.rec.devices.length;
      auth.rec.devices = auth.rec.devices.filter((d) => d.id !== deviceId);
      auth.rec.updatedAt = new Date().toISOString();
      await persist();

      const tunnel = tunnels.get(hubId);
      if (tunnel) {
        for (const [sockId, client] of tunnel.sockets.entries()) {
          if (client.deviceId === deviceId) {
            tunnel.sockets.delete(sockId);
            sendJson(tunnel.ws, { type: "ws_close", sockId });
            try { client.ws.close(1008, "device revoked"); } catch {}
          }
        }
      }
      res.json({ ok: true, revoked: auth.rec.devices.length !== before, devices: auth.rec.devices.map(publicDevice) });
    });
  }

  // Upgrade handler: ONLY claims /hub-relay/tunnel and /h/:hubId/* (leaves /socket.io untouched).
  httpServer.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    let url: URL;
    try { url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`); }
    catch { socket.destroy(); return; }

    if (url.pathname === "/hub-relay/tunnel") {
      wss.handleUpgrade(req, socket, head, (ws) => {
        let authedHub = "";
        let conn: TunnelConn | null = null;
        const authTimer = setTimeout(() => { if (!authedHub) ws.close(1008, "auth timeout"); }, 8000);

        ws.on("message", (raw) => {
          let msg: Record<string, unknown>;
          try { msg = JSON.parse(String(raw)); } catch { return; }

          if (!authedHub) {
            if (msg.type !== "auth") { ws.close(1008, "auth required"); return; }
            const hubId = String(msg.hubId || "").trim();
            const secret = String(msg.secret || "").trim();
            const rec = getRelays()[hubId];
            if (!rec || !secret || !safeEq(sha256(secret), rec.secretHash)) {
              sendJson(ws, { type: "auth_err", error: "invalid credentials" });
              ws.close(1008, "unauthorized");
              return;
            }
            clearTimeout(authTimer);
            authedHub = hubId;
            if (tunnels.has(hubId)) closeTunnel(hubId);
            const pingTimer = setInterval(() => {
              if (ws.readyState === WebSocket.OPEN) {
                try { ws.ping(); } catch {}
              }
            }, 20_000);
            pingTimer.unref?.();
            conn = { hubId, ws, connectedAt: Date.now(), pendingHttp: new Map(), sockets: new Map(), pingTimer };
            tunnels.set(hubId, conn);
            sendJson(ws, { type: "auth_ok", hubId, maxDevices: MAX_DEVICES_PER_HUB, supportsGzip: true });
            return;
          }

          if (!conn) return;
          if (msg.type === "http_res") {
            const p = conn.pendingHttp.get(String(msg.reqId || ""));
            if (p) {
              conn.pendingHttp.delete(String(msg.reqId));
              clearTimeout(p.timer);
              p.resolve(msg as unknown as HttpResMsg);
            }
          } else if (msg.type === "ws_msg") {
            const client = conn.sockets.get(String(msg.sockId || ""));
            if (client && client.ws.readyState === WebSocket.OPEN) {
              const payload = msg.binary ? Buffer.from(String(msg.data || ""), "base64") : String(msg.data || "");
              client.ws.send(payload);
            }
          } else if (msg.type === "ws_close") {
            const sockId = String(msg.sockId || "");
            const client = conn.sockets.get(sockId);
            if (client) {
              conn.sockets.delete(sockId);
              try { client.ws.close(1000); } catch {}
            }
          }
        });

        ws.on("close", () => { clearTimeout(authTimer); if (authedHub && conn) closeTunnel(authedHub, conn); });
        ws.on("error", () => { clearTimeout(authTimer); if (authedHub && conn) closeTunnel(authedHub, conn); });
      });
      return;
    }

    const hm = /^\/h\/([a-z0-9-]{4,40})(\/.*)$/i.exec(url.pathname);
    if (!hm) return; // Let socket.io or other handlers process it.

    const hubId = hm[1];
    let subPath = hm[2] || "/";
    if (blockedRemotePath(subPath)) { socket.destroy(); return; }
    const device = authenticateDevice(req, hubId);
    const tunnel = tunnels.get(hubId);
    if (!device || !tunnel || tunnel.ws.readyState !== WebSocket.OPEN) {
      socket.destroy();
      return;
    }
    const qs = new URLSearchParams(url.search);
    if (device.role === "readonly" && subPath === "/ws/term" && !qs.has("preview")) {
      qs.set("preview", "1");
    }
    const targetPath = qs.toString() ? `${subPath}?${qs.toString()}` : subPath;

    wss.handleUpgrade(req, socket, head, (clientWs) => {
      const sockId = randomBytes(8).toString("hex");
      tunnel.sockets.set(sockId, { ws: clientWs, deviceId: device.id });
      sendJson(tunnel.ws, { type: "ws_open", sockId, path: targetPath, role: device.role });

      clientWs.on("message", (data, isBinary) => {
        if (device.role === "readonly" && subPath === "/ws/term") return;
        const encoded = isBinary ? Buffer.from(data as Buffer).toString("base64") : String(data);
        sendJson(tunnel.ws, { type: "ws_msg", sockId, data: encoded, binary: isBinary });
      });
      const cleanup = () => {
        if (tunnel.sockets.delete(sockId)) {
          sendJson(tunnel.ws, { type: "ws_close", sockId });
        }
      };
      clientWs.on("close", cleanup);
      clientWs.on("error", cleanup);
    });
  });

  return {
    mountRawPrefix,
    mountControlRoutes,
    onlineCount: () => tunnels.size,
  };
}
