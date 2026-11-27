import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ChatMessage, ChatUser, ConversationView } from "@chat/protocol";
import { ChatError } from "./errors";
import type { ChatStore, CreateConversationInput, PostMessageResult } from "./types";

const NOT_FOUND = () => new ChatError("not_found", "Conversation introuvable");

interface MessageRow {
  seq: string; // bigint -> string côté node-postgres
  id: string;
  conversation_id: string;
  author_id: string;
  author_name: string;
  text: string;
  sent_at: Date;
}

const toMessage = (r: MessageRow): ChatMessage => ({
  seq: Number(r.seq),
  id: r.id,
  conversationId: r.conversation_id,
  author: { id: r.author_id, name: r.author_name },
  text: r.text,
  sentAt: r.sent_at.getTime(),
});

export class PostgresChatStore implements ChatStore {
  constructor(private pool: Pool) {}

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  private async memberIds(db: Pick<Pool, "query">, conversationId: string): Promise<string[]> {
    const { rows } = await db.query(
      `SELECT user_id FROM chat_participants WHERE conversation_id = $1 AND state <> 'left' ORDER BY joined_at, user_id`,
      [conversationId],
    );
    return rows.map((r) => r.user_id as string);
  }

  // ---------- Création ----------

  async createConversation(input: CreateConversationInput) {
    const members = [...new Map(input.members.map((u) => [u.id, u])).values()];
    const title = input.title?.trim() || null;

    if (input.type === "direct") {
      if (members.length !== 2) throw new ChatError("bad_members", "Une conversation directe a exactement 2 participants");
    } else {
      if (members.length < 2) throw new ChatError("bad_members", "Un groupe a au moins 2 participants");
      if (!title) throw new ChatError("title_required", "Un groupe doit avoir un titre");
    }

    // Dédoublonnage des messages directs : seulement si l'hôte n'impose pas son propre id
    const directKey = input.type === "direct" && !input.id ? members.map((m) => m.id).sort().join("|") : null;
    const id = input.id ?? randomUUID();

    return this.tx(async (c) => {
      // ON CONFLICT DO NOTHING + contrainte UNIQUE : deux créations simultanées ne produisent qu'une conversation
      const inserted = await c.query(
        `INSERT INTO chat_conversations (id, type, title, direct_key)
         VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING id`,
        [id, input.type, title, directKey],
      );

      if (inserted.rowCount === 0) {
        if (!directKey) throw new ChatError("already_exists", "Cette conversation existe déjà");
        const existing = await c.query(`SELECT id FROM chat_conversations WHERE direct_key = $1`, [directKey]);
        const existingId = existing.rows[0].id as string;
        if (input.requestedBy) {
          await c.query(
            `UPDATE chat_participants SET state = 'active'
             WHERE conversation_id = $1 AND user_id = $2 AND state IN ('archived', 'deleted')`,
            [existingId, input.requestedBy],
          );
        }
        return { id: existingId, created: false, memberIds: await this.memberIds(c, existingId) };
      }

      for (const user of members) {
        await c.query(
          `INSERT INTO chat_participants (conversation_id, user_id, user_name, role) VALUES ($1, $2, $3, $4)`,
          [id, user.id, user.name, user.id === input.ownerId ? "owner" : "member"],
        );
      }
      return { id, created: true, memberIds: members.map((m) => m.id) };
    });
  }

  // ---------- Lecture ----------

  private async views(userId: string, states: string[], conversationId: string | null): Promise<ConversationView[]> {
    const { rows } = await this.pool.query(
      `SELECT c.id, c.type, c.title, c.updated_at, me.state,
              (SELECT json_agg(json_build_object('id', p.user_id, 'name', p.user_name) ORDER BY p.joined_at, p.user_id)
                 FROM chat_participants p
                WHERE p.conversation_id = c.id AND p.state <> 'left') AS participants,
              lm.seq AS m_seq, lm.id AS m_id, lm.author_id AS m_author_id, lm.author_name AS m_author_name,
              lm.text AS m_text, lm.sent_at AS m_sent_at
         FROM chat_participants me
         JOIN chat_conversations c ON c.id = me.conversation_id
         LEFT JOIN LATERAL (
              SELECT seq, id, author_id, author_name, text, sent_at
                FROM chat_messages m
               WHERE m.conversation_id = c.id AND m.seq > me.cleared_seq
               ORDER BY m.seq DESC LIMIT 1
         ) lm ON true
        WHERE me.user_id = $1 AND me.state = ANY($2::text[]) AND ($3::text IS NULL OR c.id = $3)
        ORDER BY c.updated_at DESC`,
      [userId, states, conversationId],
    );

    return rows.map((r) => ({
      id: r.id,
      type: r.type,
      title: r.title,
      participants: r.participants ?? [],
      archived: r.state === "archived",
      updatedAt: r.updated_at.getTime(),
      lastMessage:
        r.m_seq === null
          ? null
          : toMessage({
              seq: r.m_seq,
              id: r.m_id,
              conversation_id: r.id,
              author_id: r.m_author_id,
              author_name: r.m_author_name,
              text: r.m_text,
              sent_at: r.m_sent_at,
            }),
    }));
  }

  listViews(userId: string, archived: boolean) {
    return this.views(userId, [archived ? "archived" : "active"], null);
  }

  async viewFor(conversationId: string, userId: string) {
    return (await this.views(userId, ["active", "archived"], conversationId))[0] ?? null;
  }

  async history(conversationId: string, userId: string, opts: { before?: number; limit?: number } = {}) {
    // Une conversation inexistante et une conversation interdite donnent la même erreur :
    // on ne révèle jamais l'existence d'une conversation à un non-participant.
    const { rows } = await this.pool.query(
      `SELECT m.seq, m.id, m.conversation_id, m.author_id, m.author_name, m.text, m.sent_at
         FROM chat_messages m
         JOIN chat_participants p ON p.conversation_id = m.conversation_id AND p.user_id = $2
        WHERE m.conversation_id = $1
          AND p.state IN ('active', 'archived')
          AND m.seq > p.cleared_seq
          AND ($3::bigint IS NULL OR m.seq < $3)
        ORDER BY m.seq DESC
        LIMIT $4`,
      [conversationId, userId, opts.before ?? null, opts.limit ?? 50],
    );
    if (rows.length === 0) await this.requireMember(this.pool, conversationId, userId);
    return rows.map(toMessage).reverse(); // du plus ancien au plus récent
  }

  private async requireMember(db: Pick<Pool, "query">, conversationId: string, userId: string) {
    const { rowCount } = await db.query(
      `SELECT 1 FROM chat_participants
        WHERE conversation_id = $1 AND user_id = $2 AND state IN ('active', 'archived')`,
      [conversationId, userId],
    );
    if (!rowCount) throw NOT_FOUND();
  }

  // ---------- Cycle de vie ----------

  async setState(conversationId: string, userId: string, action: "archive" | "unarchive" | "delete") {
    const result =
      action === "delete"
        ? // cleared_seq = dernier message actuel : je ne verrai plus que ce qui arrive après
          await this.pool.query(
            `UPDATE chat_participants
                SET state = 'deleted',
                    cleared_seq = COALESCE((SELECT max(seq) FROM chat_messages WHERE conversation_id = $1), 0)
              WHERE conversation_id = $1 AND user_id = $2 AND state IN ('active', 'archived')`,
            [conversationId, userId],
          )
        : await this.pool.query(
            `UPDATE chat_participants SET state = $3
              WHERE conversation_id = $1 AND user_id = $2 AND state IN ('active', 'archived')`,
            [conversationId, userId, action === "archive" ? "archived" : "active"],
          );
    if (!result.rowCount) throw NOT_FOUND();
  }

  async leave(conversationId: string, userId: string) {
    return this.tx(async (c) => {
      const { rows } = await c.query(
        `SELECT cv.type, p.role
           FROM chat_participants p JOIN chat_conversations cv ON cv.id = p.conversation_id
          WHERE p.conversation_id = $1 AND p.user_id = $2 AND p.state IN ('active', 'archived')
          FOR UPDATE OF p`,
        [conversationId, userId],
      );
      const me = rows[0];
      if (!me) throw NOT_FOUND();
      if (me.type !== "group") throw new ChatError("not_allowed", "On ne quitte qu'un groupe");

      await c.query(
        `UPDATE chat_participants SET state = 'left', role = 'member' WHERE conversation_id = $1 AND user_id = $2`,
        [conversationId, userId],
      );

      // Le propriétaire part : le membre restant le plus ancien devient propriétaire
      if (me.role === "owner") {
        await c.query(
          `UPDATE chat_participants SET role = 'owner'
            WHERE conversation_id = $1
              AND user_id = (SELECT user_id FROM chat_participants
                              WHERE conversation_id = $1 AND state <> 'left'
                              ORDER BY joined_at, user_id LIMIT 1)`,
          [conversationId],
        );
      }

      const memberIds = await this.memberIds(c, conversationId);
      if (memberIds.length === 0) await c.query(`DELETE FROM chat_conversations WHERE id = $1`, [conversationId]);
      return { memberIds };
    });
  }

  // ---------- Messages ----------

  async postMessage(
    conversationId: string,
    author: ChatUser,
    text: string,
    opts: { system?: boolean } = {},
  ): Promise<PostMessageResult> {
    if (!text.trim() || text.length > 2000) throw new ChatError("bad_message", "Message vide ou trop long");

    const messageId = randomUUID();

    return this.tx(async (c) => {
      if (opts.system) {
        const { rowCount } = await c.query(`SELECT 1 FROM chat_conversations WHERE id = $1`, [conversationId]);
        if (!rowCount) throw NOT_FOUND();
      } else {
        await this.requireMember(c, conversationId, author.id);
      }

      const { rows } = await c.query(
        `INSERT INTO chat_messages (id, conversation_id, author_id, author_name, text)
         VALUES ($1, $2, $3, $4, $5) RETURNING seq, sent_at`,
        [messageId, conversationId, author.id, author.name, text],
      );
      const { seq, sent_at } = rows[0] as { seq: string; sent_at: Date };
      await c.query(`UPDATE chat_conversations SET updated_at = $2 WHERE id = $1`, [conversationId, sent_at]);

      // Un nouveau message fait revenir la conversation chez ceux qui l'avaient archivée ou supprimée.
      // (Pas chez ceux qui l'ont quittée.) cleared_seq est conservé : l'ancien historique reste masqué.
      const revived = await c.query(
        `UPDATE chat_participants SET state = 'active'
          WHERE conversation_id = $1 AND state IN ('archived', 'deleted')
          RETURNING user_id`,
        [conversationId],
      );

      return {
        message: {
          seq: Number(seq),
          id: messageId,
          conversationId,
          author,
          text,
          sentAt: sent_at.getTime(),
        },
        recipientIds: await this.memberIds(c, conversationId),
        revivedIds: revived.rows.map((r) => r.user_id as string),
      };
    });
  }

  async destroy(conversationId: string) {
    return this.tx(async (c) => {
      const memberIds = await this.memberIds(c, conversationId);
      const { rowCount } = await c.query(`DELETE FROM chat_conversations WHERE id = $1`, [conversationId]);
      if (!rowCount) throw NOT_FOUND();
      return { memberIds }; // les messages et participants partent en cascade
    });
  }
}
