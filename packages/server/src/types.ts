import type { ChatMessage, ChatUser, ConversationView } from "@chat/protocol";

export interface CreateConversationInput {
  /** Identifiant imposé par l'hôte (ex. "order:4521"). Sinon un uuid est généré. */
  id?: string;
  type: "direct" | "group";
  title?: string | null;
  members: ChatUser[];
  ownerId?: string;
  /** Pour rouvrir une conversation directe que ce participant avait archivée ou supprimée. */
  requestedBy?: string;
}

export interface PostMessageResult {
  message: ChatMessage;
  /** Tous les participants qui doivent recevoir le message. */
  recipientIds: string[];
  /** Ceux dont la conversation était archivée ou supprimée « pour eux » et vient de revenir. */
  revivedIds: string[];
}

/**
 * Contrat de persistance. Chaque méthode est atomique : les règles (état par participant,
 * suppression « pour moi », transfert de propriété…) vivent dans l'implémentation, car elles
 * doivent s'exécuter dans une transaction.
 */
export interface ChatStore {
  createConversation(input: CreateConversationInput): Promise<{ id: string; created: boolean; memberIds: string[] }>;
  listViews(userId: string, archived: boolean): Promise<ConversationView[]>;
  viewFor(conversationId: string, userId: string): Promise<ConversationView | null>;
  setState(conversationId: string, userId: string, action: "archive" | "unarchive" | "delete"): Promise<void>;
  leave(conversationId: string, userId: string): Promise<{ memberIds: string[] }>;
  postMessage(
    conversationId: string,
    author: ChatUser,
    text: string,
    opts?: { system?: boolean },
  ): Promise<PostMessageResult>;
  history(conversationId: string, userId: string, opts?: { before?: number; limit?: number }): Promise<ChatMessage[]>;
  /** Suppression pour tous : réservée à l'application hôte. */
  destroy(conversationId: string): Promise<{ memberIds: string[] }>;
}
