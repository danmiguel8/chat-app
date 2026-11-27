import { z } from "zod";

// ---------- Types métier partagés ----------

export const ChatUser = z.object({
  id: z.string().min(1).max(200),
  name: z.string().min(1).max(100),
});
export type ChatUser = z.infer<typeof ChatUser>;

const Id = z.string().min(1).max(200);

export const ChatMessage = z.object({
  /** Numéro d'ordre global, strictement croissant. Sert de curseur de pagination. */
  seq: z.number().int(),
  id: z.string(),
  conversationId: Id,
  author: ChatUser,
  text: z.string(),
  sentAt: z.number(),
});
export type ChatMessage = z.infer<typeof ChatMessage>;

/** Ce que voit UN utilisateur d'une conversation (l'état « archivée » lui est propre). */
export const ConversationView = z.object({
  id: Id,
  type: z.enum(["direct", "group"]),
  title: z.string().nullable(),
  participants: z.array(ChatUser),
  archived: z.boolean(),
  lastMessage: ChatMessage.nullable(),
  updatedAt: z.number(),
});
export type ConversationView = z.infer<typeof ConversationView>;

// ---------- Client -> Serveur ----------

const byConversation = <T extends string>(type: T) =>
  z.object({ type: z.literal(type), payload: z.object({ conversationId: Id }) });

export const ClientMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("conversation.list"), payload: z.object({ archived: z.boolean() }) }),
  z.object({
    type: z.literal("conversation.create"),
    payload: z.object({
      type: z.enum(["direct", "group"]),
      title: z.string().trim().max(100).optional(),
      participantIds: z.array(Id).min(1).max(100),
    }),
  }),
  z.object({
    type: z.literal("conversation.history"),
    payload: z.object({
      conversationId: Id,
      /** Renvoie les messages dont seq < before (pagination vers le passé). */
      before: z.number().int().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
  }),
  byConversation("conversation.archive"),
  byConversation("conversation.unarchive"),
  byConversation("conversation.delete"), // « pour moi » uniquement
  byConversation("conversation.leave"),
  z.object({
    type: z.literal("chat.send"),
    payload: z.object({ conversationId: Id, text: z.string().trim().min(1).max(2000) }),
  }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;
export type CreateConversationRequest = Extract<ClientMessage, { type: "conversation.create" }>["payload"];

// ---------- Serveur -> Client ----------

export const ServerMessage = z.discriminatedUnion("type", [
  z.object({ type: z.literal("session.ready"), payload: z.object({ user: ChatUser }) }),
  z.object({
    type: z.literal("conversation.list"),
    payload: z.object({ archived: z.boolean(), conversations: z.array(ConversationView) }),
  }),
  z.object({ type: z.literal("conversation.updated"), payload: z.object({ conversation: ConversationView }) }),
  z.object({ type: z.literal("conversation.removed"), payload: z.object({ conversationId: Id }) }),
  z.object({
    type: z.literal("conversation.history"),
    payload: z.object({ conversationId: Id, messages: z.array(ChatMessage) }),
  }),
  z.object({ type: z.literal("chat.message"), payload: ChatMessage }),
  z.object({ type: z.literal("error"), payload: z.object({ code: z.string(), message: z.string() }) }),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;
