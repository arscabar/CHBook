import { createHash, randomBytes } from "node:crypto";
import type { Request, Response } from "express";
import type { RelayDevice, RelayHubRecord } from "./types";
import { hudRequests } from "./hud-requests";

export function hudPath(path: string) {
  return /^\/app-(signal-hud|hud-studio)\/relay-session\//.test(path)
    && !/(?:\\|%2e|%2f|%5c|%25|\/\.\.?(?:\/|$))/i.test(path);
}

const digest = (s: string) => createHash("sha256").update(s).digest("hex");

export function hudLink() {
  const requests = hudRequests();
  const grants = new Map<string, { hash: string; until: number }>();
  return {
    start: requests.start,
    issue(req: Request, res: Response, hubId: string, device: RelayDevice | null) {
      if (device?.role !== "full" || req.headers.origin !== "https://" + req.headers.host ||
          req.headers["sec-fetch-site"] !== "same-origin" || req.headers["x-hud-link"] !== "1") {
        res.status(403).end();
        return;
      }
      const key = hubId + "/" + device.id;
      const id = req.headers["x-hud-approve"];
      if (id === "pending") {
        res.json({ requests: requests.pending(hubId) });
        return;
      }
      const match = typeof id === "string" && requests.take(hubId, id);
      if (id !== undefined && !match) { res.status(410).end(); return; }
      const code = match ? "" : randomBytes(32).toString("hex");
      const ttl = match ? 120000 : 30000;
      const grant = { hash: match ? match.hash : digest(code), until: Date.now() + ttl };
      grants.set(key, grant);
      setTimeout(() => {
        if (grants.get(key) === grant) grants.delete(key);
      }, ttl).unref();
      res.json(match ? { approved: true } : { code });
    },

    async claim(req: Request, res: Response, rec: RelayHubRecord, name: string, prefix: string,
                persist: () => Promise<void>) {
      const code = req.headers["x-hud-claim"];
      if (typeof code !== "string" || !/^[a-f0-9]{64}$/.test(code) || req.headers.origin) {
        res.status(403).end();
        return;
      }
      const hash = digest(code);
      if (requests.waiting(rec.hubId, hash)) { res.status(202).end(); return; }
      const device = rec.devices.find(d => {
        const grant = grants.get(rec.hubId + "/" + d.id);
        return d.role === "full" && grant?.hash === hash && grant.until > Date.now();
      });
      if (!device) { res.status(403).end(); return; }
      grants.delete(rec.hubId + "/" + device.id);
      const token = randomBytes(32).toString("hex");
      const previous = device.hudTokenHash;
      const next = digest(token);
      device.hudTokenHash = next;
      try { await persist(); }
      catch {
        if (device.hudTokenHash === next) device.hudTokenHash = previous;
        res.status(503).end();
        return;
      }
      const ttl = Math.floor((Date.parse(device.expiresAt) - Date.now()) / 1000);
      if (ttl < 1 || !rec.devices.includes(device) || device.hudTokenHash !== next) {
        res.status(403).end();
        return;
      }
      res.setHeader("Set-Cookie", name + "=" + token + "; HttpOnly; Secure; SameSite=Lax; Path=" + prefix + "; Max-Age=" + ttl);
      res.status(204).end();
    }
  };
}
