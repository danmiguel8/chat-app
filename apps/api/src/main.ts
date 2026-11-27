import { createServer } from "node:http";
import express from "express";
import pg from "pg";
import { ChatError, ChatServer, PostgresChatStore, migrate } from "@chat/server";

const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://chat:chat@localhost:5432/chat";
const PORT = Number(process.env.PORT ?? 8080);

const pool = new pg.Pool({ connectionString: DATABASE_URL });
const applied = await migrate(pool);
if (applied.length) console.log("[db] migrations appliquées :", applied.join(", "));

const app = express();

app.get("/", (_req, res) => res.json({ name: "chat-app", health: "/health", websocket: "/chat" }));

app.get("/health", async (_req, res) => {
  await pool.query("SELECT 1");
  res.json({ status: "ok" });
});

const http = createServer(app);

// TEMPORAIRE (jalon 1) : annuaire en dur et identité via ?name=alice.
// Le jalon 2 le remplace par de vrais comptes (argon2 + JWT + ticket WebSocket).
const directory: Record<string, { id: string; name: string }> = {
  alice: { id: "alice", name: "Alice" },
  bob: { id: "bob", name: "Bob" },
  claire: { id: "claire", name: "Claire" },
};

const chat = new ChatServer({
  server: http,
  path: "/chat",
  store: new PostgresChatStore(pool),
  authenticate: (req) => {
    const name = new URL(req.url ?? "", "http://localhost").searchParams.get("name") ?? "";
    return directory[name.toLowerCase()] ?? null;
  },
  // L'hôte résout les ids ET décide si la création est permise
  authorizeCreate: (_user, { participantIds }) => {
    const users = participantIds.map((id) => directory[id]);
    return users.every(Boolean) ? (users as { id: string; name: string }[]) : null;
  },
});

// Exemple de conversation créée par l'hôte, avec son propre identifiant métier
try {
  await chat.createConversation({
    id: "order:4521",
    type: "direct",
    title: "Commande #4521",
    members: [directory.alice, directory.bob],
  });
  await chat.publish("order:4521", { id: "system", name: "Système" }, "Commande expédiée");
} catch (err) {
  if (!(err instanceof ChatError && err.code === "already_exists")) throw err;
}

http.listen(PORT, () => console.log(`API sur http://localhost:${PORT} — chat sur ws://localhost:${PORT}/chat`));

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    chat.close();
    http.close();
    await pool.end();
    process.exit(0);
  });
}
