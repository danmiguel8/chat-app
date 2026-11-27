import pg from "pg";
import { migrate } from "./migrate";

export const testPool = new pg.Pool({
  connectionString: process.env.DATABASE_URL_TEST ?? "postgres://chat:chat@localhost:5432/chat_test",
});

export async function resetDb() {
  await migrate(testPool);
  await testPool.query("TRUNCATE chat_messages, chat_participants, chat_conversations RESTART IDENTITY CASCADE");
}
