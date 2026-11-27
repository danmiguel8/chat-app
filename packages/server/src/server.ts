import { randomUUID } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { ClientMessage, type ChatUser, type ServerMessage } from "@chat/protocol";
import { ChatError } from "./errors";
import type { ChatStore, CreateConversationInput, PostMessageResult } from "./types";

export interface ChatServerOptions {
  /** Persistance (par ex. PostgresChatStore). */
  store: ChatStore;
  /** Serveur HTTP existant sur lequel se greffer. Sinon, écoute sur `port`. */
  server?: Server;
  port?: number;
  path?: string;
  /** Qui est cet utilisateur ? null = connexion refusée. */
  authenticate?: (req: IncomingMessage) => ChatUser | null | Promise<ChatUser | null>;
  /**
   * Un utilisateur veut créer une conversation. L'hôte décide s'il en a le droit et retourne
   * les autres participants résolus, ou null pour refuser. Absent = création désactivée.
   */
  authorizeCreate?: (
    user: ChatUser,
    request: { type: "direct" | "group"; participantIds: string[] },
  ) => ChatUser[] | null | Promise<ChatUser[] | null>;
}

export class ChatServer {
  private wss: WebSocketServer;
  private store: ChatStore;
  private sockets = new Map<string, Set<WebSocket>>(); // userId -> ses connexions (onglets, appareils)

  constructor(private opts: ChatServerOptions) {
    this.store = opts.store;
    const common = { path: opts.path, maxPayload: 64 * 1024 };
    this.wss = new WebSocketServer(
      opts.server ? { ...common, server: opts.server } : { ...common, port: opts.port ?? 8080 },
    );
    this.wss.on("connection", (socket, req) => this.onConnection(socket, req));
  }

  // ---------- API pour l'application hôte ----------

  async createConversation(input: CreateConversationInput) {
    const result = await this.store.createConversation(input);
    await this.pushViews(result.id, result.memberIds);
    return result;
  }

  async publish(conversationId: string, author: ChatUser, text: string) {
    const result = await this.store.postMessage(conversationId, author, text, { system: true });
    await this.deliver(result);
    return result.message;
  }

  async destroyConversation(conversationId: string) {
    const { memberIds } = await this.store.destroy(conversationId);
    for (const id of memberIds) this.sendToUser(id, { type: "conversation.removed", payload: { conversationId } });
  }

  /** Port réellement utilisé (utile avec port: 0 dans les tests). */
  listening(): Promise<number> {
    return new Promise((resolve) => {
      const check = () => {
        const address = this.wss.address();
        if (address && typeof address === "object") resolve(address.port);
        else this.wss.once("listening", check);
      };
      check();
    });
  }

  close() {
    for (const set of this.sockets.values()) for (const s of set) s.close(1001, "server closing");
    this.wss.close();
  }

  // ---------- Connexions ----------

  private onConnection(socket: WebSocket, req: IncomingMessage) {
    const userPromise = Promise.resolve(
      this.opts.authenticate ? this.opts.authenticate(req) : this.anonymousUser(),
    )
      .then((user) => {
        if (!user) {
          socket.close(4401, "Unauthorized");
          return null;
        }
        this.addSocket(user.id, socket);
        this.send(socket, { type: "session.ready", payload: { user } });
        return user;
      })
      .catch((err) => {
        console.error("[chat] authenticate a échoué :", err);
        socket.close(4500, "Auth error");
        return null;
      });

    // Le listener est posé tout de suite : aucun message reçu pendant l'authentification n'est perdu
    socket.on("message", async (raw) => {
      const user = await userPromise;
      if (!user) return;
      try {
        await this.onMessage(socket, user, raw);
      } catch (err) {
        if (err instanceof ChatError) return this.sendError(socket, err.code, err.message);
        console.error("[chat] erreur interne :", err);
        this.sendError(socket, "internal_error", "Erreur interne");
      }
    });
    socket.on("close", async () => this.removeSocket(await userPromise, socket));
    socket.on("error", (err) => console.error("[chat] socket error:", err));
  }

  private async onMessage(socket: WebSocket, user: ChatUser, raw: RawData) {
    let json: unknown;
    try {
      json = JSON.parse(raw.toString());
    } catch {
      throw new ChatError("bad_json", "Le message n'est pas du JSON valide");
    }
    const parsed = ClientMessage.safeParse(json);
    if (!parsed.success) throw new ChatError("bad_message", "Format de message invalide");
    const msg = parsed.data;

    switch (msg.type) {
      case "conversation.list": {
        const conversations = await this.store.listViews(user.id, msg.payload.archived);
        return this.send(socket, {
          type: "conversation.list",
          payload: { archived: msg.payload.archived, conversations },
        });
      }
      case "conversation.create": {
        if (!this.opts.authorizeCreate) throw new ChatError("creation_disabled", "La création est désactivée");
        const { type, title, participantIds } = msg.payload;
        const others = await this.opts.authorizeCreate(user, { type, participantIds });
        if (!others) throw new ChatError("forbidden", "Création refusée");
        const result = await this.store.createConversation({
          type,
          title,
          members: [user, ...others],
          ownerId: user.id,
          requestedBy: user.id,
        });
        return this.pushViews(result.id, result.memberIds);
      }
      case "conversation.history": {
        const { conversationId, before, limit } = msg.payload;
        const messages = await this.store.history(conversationId, user.id, { before, limit });
        return this.send(socket, { type: "conversation.history", payload: { conversationId, messages } });
      }
      case "conversation.archive":
      case "conversation.unarchive": {
        const action = msg.type === "conversation.archive" ? "archive" : "unarchive";
        await this.store.setState(msg.payload.conversationId, user.id, action);
        return this.pushViews(msg.payload.conversationId, [user.id]);
      }
      case "conversation.delete": {
        await this.store.setState(msg.payload.conversationId, user.id, "delete");
        return this.sendToUser(user.id, {
          type: "conversation.removed",
          payload: { conversationId: msg.payload.conversationId },
        });
      }
      case "conversation.leave": {
        const { conversationId } = msg.payload;
        const { memberIds } = await this.store.leave(conversationId, user.id);
        this.sendToUser(user.id, { type: "conversation.removed", payload: { conversationId } });
        return this.pushViews(conversationId, memberIds); // la liste des participants a changé
      }
      case "chat.send": {
        const result = await this.store.postMessage(msg.payload.conversationId, user, msg.payload.text);
        return this.deliver(result);
      }
    }
  }

  // ---------- Diffusion ----------

  private async deliver(r: PostMessageResult) {
    const conversationId = r.message.conversationId;
    for (const userId of r.recipientIds) {
      // Conversation revenue d'entre les archives : on met d'abord la liste à jour.
      // Le client reçoit ensuite le message, qu'il déduplique grâce à son `id`.
      if (r.revivedIds.includes(userId)) await this.pushViews(conversationId, [userId]);
      this.sendToUser(userId, { type: "chat.message", payload: r.message });
    }
  }

  private async pushViews(conversationId: string, userIds: string[]) {
    for (const userId of userIds) {
      if (!this.sockets.has(userId)) continue; // personne n'écoute : on n'interroge pas la base pour rien
      const conversation = await this.store.viewFor(conversationId, userId);
      if (conversation) this.sendToUser(userId, { type: "conversation.updated", payload: { conversation } });
    }
  }

  private sendToUser(userId: string, message: ServerMessage) {
    for (const socket of this.sockets.get(userId) ?? []) this.send(socket, message);
  }

  private addSocket(userId: string, socket: WebSocket) {
    if (!this.sockets.has(userId)) this.sockets.set(userId, new Set());
    this.sockets.get(userId)!.add(socket);
  }

  private removeSocket(user: ChatUser | null, socket: WebSocket) {
    if (!user) return;
    const set = this.sockets.get(user.id);
    set?.delete(socket);
    if (set?.size === 0) this.sockets.delete(user.id);
  }

  private send(socket: WebSocket, message: ServerMessage) {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }

  private sendError(socket: WebSocket, code: string, message: string) {
    this.send(socket, { type: "error", payload: { code, message } });
  }

  private anonymousUser(): ChatUser {
    const id = randomUUID();
    return { id, name: `Invité-${id.slice(0, 4)}` };
  }
}
