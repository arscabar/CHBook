import fs from "node:fs";
import path from "node:path";
import { Pool } from "pg";
import type { CHBookState } from "./types";

const DEFAULT_STATE: CHBookState = {
  identities: {},
  posts: [],
  relays: {}
};

export interface CHBookStore {
  load(): Promise<CHBookState>;
  save(state: CHBookState): Promise<void>;
  backend: "postgres" | "file";
}

export function createCHBookStore(dataFile: string): CHBookStore {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (databaseUrl) {
    const useSsl = process.env.DATABASE_SSL !== "false";
    const pool = new Pool({
      connectionString: databaseUrl,
      ssl: useSsl ? { rejectUnauthorized: false } : undefined
    });
    let ready = false;
    const ensureTable = async () => {
      if (ready) return;
      await pool.query(`
        CREATE TABLE IF NOT EXISTS chbook_state (
          id INTEGER PRIMARY KEY,
          payload JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `);
      ready = true;
    };
    return {
      backend: "postgres",
      async load() {
        await ensureTable();
        const res = await pool.query("SELECT payload FROM chbook_state WHERE id = 1");
        const payload = res.rows[0]?.payload;
        return {
          identities: payload?.identities && typeof payload.identities === "object" ? payload.identities : {},
          posts: Array.isArray(payload?.posts) ? payload.posts : [],
          relays: payload?.relays && typeof payload.relays === "object" ? payload.relays : {}
        };
      },
      async save(state: CHBookState) {
        await ensureTable();
        await pool.query(
          `INSERT INTO chbook_state (id, payload, updated_at)
           VALUES (1, $1::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()`,
          [JSON.stringify(state)]
        );
      }
    };
  }

  return {
    backend: "file",
    async load() {
      try {
        if (!fs.existsSync(dataFile)) return structuredClone(DEFAULT_STATE);
        const raw = JSON.parse(fs.readFileSync(dataFile, "utf8"));
        return {
          identities: raw?.identities && typeof raw.identities === "object" ? raw.identities : {},
          posts: Array.isArray(raw?.posts) ? raw.posts : [],
          relays: raw?.relays && typeof raw.relays === "object" ? raw.relays : {}
        };
      } catch {
        return structuredClone(DEFAULT_STATE);
      }
    },
    async save(state: CHBookState) {
      fs.mkdirSync(path.dirname(dataFile), { recursive: true });
      fs.writeFileSync(dataFile, JSON.stringify(state, null, 2), "utf8");
    }
  };
}
