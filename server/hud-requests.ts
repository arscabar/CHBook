import { createHash, randomBytes, randomInt } from "node:crypto";
import type { Request, Response } from "express";

type Pending = { id: string; label: string; hash: string; until: number };

export function hudRequests() {
  const requests = new Map<string, Pending[]>();
  function list(hub: string) {
    return (requests.get(hub) || []).filter(r => r.until > Date.now());
  }
  return {
    start(req: Request, res: Response, hub: string) {
      const proof = req.headers["x-hud-request"];
      if (req.headers.origin || typeof proof !== "string" || !/^[a-f0-9]{64}$/.test(proof)) {
        res.status(403).end();
        return;
      }
      const hash = createHash("sha256").update(proof).digest("hex");
      const items = list(hub);
      const old = items.find(r => r.hash === hash);
      if (old) { res.json({ label: old.label }); return; }
      if (items.length >= 5) { res.status(429).end(); return; }
      let label: string;
      do { label = String(randomInt(100000, 1000000)); } while (items.some(r => r.label === label));
      const item = { id: randomBytes(16).toString("hex"), label, hash, until: Date.now() + 120000 };
      requests.set(hub, [...items, item]);
      setTimeout(() => {
        const live = list(hub);
        if (live.length) requests.set(hub, live);
        else requests.delete(hub);
      }, 120000).unref();
      res.json({ label });
    },
    pending(hub: string) {
      return list(hub).map(({ id, label }) => ({ id, label }));
    },
    waiting(hub: string, hash: string) {
      return list(hub).some(r => r.hash === hash);
    },
    take(hub: string, id: string) {
      const items = list(hub);
      const match = items.find(r => r.id === id);
      if (match) requests.set(hub, items.filter(r => r !== match));
      return match;
    }
  };
}
