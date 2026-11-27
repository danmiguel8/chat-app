import { readdirSync, readFileSync } from "node:fs";
import type { Pool } from "pg";

const DEFAULT_DIR = new URL("../migrations/", import.meta.url);

/** Applique les fichiers .sql non encore appliqués, dans l'ordre, chacun dans une transaction. */
export async function migrate(pool: Pool, dir: URL = DEFAULT_DIR): Promise<string[]> {
  const client = await pool.connect();
  const applied: string[] = [];
  try {
    // Verrou : si deux instances démarrent en même temps, une seule migre
    await client.query("SELECT pg_advisory_lock(727274)");
    await client.query(
      `CREATE TABLE IF NOT EXISTS chat_migrations (
         name text PRIMARY KEY,
         applied_at timestamptz NOT NULL DEFAULT now()
       )`,
    );
    const done = new Set((await client.query("SELECT name FROM chat_migrations")).rows.map((r) => r.name as string));

    for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
      if (done.has(file)) continue;
      const sql = readFileSync(new URL(file, dir), "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO chat_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
        applied.push(file);
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(727274)").catch(() => {});
    client.release();
  }
  return applied;
}
