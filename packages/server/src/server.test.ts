import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { ChatServer } from "./server";
import { PostgresChatStore } from "./postgres-store";
import { resetDb, testPool } from "./test-db";

const directory: Record<string, { id: string; name: string }> = {
  alice: { id: "alice", name: "Alice" },
  bob: { id: "bob", name: "Bob" },
  carol: { id: "carol", name: "Carol" },
};

type Msg = { type: string; payload: any };

class TestClient {
  inbox: Msg[] = [];
  private constructor(private ws: WebSocket) {
    ws.on("message", (raw) => this.inbox.push(JSON.parse(raw.toString())));
  }
  static async connect(port: number, name: string) {
    const ws = new WebSocket(`ws://localhost:${port}/chat?name=${name}`);
    const client = new TestClient(ws);
    await client.next("session.ready");
    return client;
  }
  send(type: string, payload: object) { this.ws.send(JSON.stringify({ type, payload })); }
  sendRaw(text: string) { this.ws.send(text); }
  async next(type: string, where: (p: any) => boolean = () => true, timeout = 2000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const i = this.inbox.findIndex((m) => m.type === type && where(m.payload));
      if (i >= 0) return this.inbox.splice(i, 1)[0].payload;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`Timeout en attendant « ${type} » (reçu : ${this.inbox.map((m) => m.type).join(", ") || "rien"})`);
  }
  close() { this.ws.close(); }
}

let chat: ChatServer;
let port: number;
const clients: TestClient[] = [];
const connect = async (name: string) => { const c = await TestClient.connect(port, name); clients.push(c); return c; };

beforeAll(async () => {
  await resetDb();
  chat = new ChatServer({
    store: new PostgresChatStore(testPool),
    port: 0,
    path: "/chat",
    authenticate: (req) => directory[new URL(req.url ?? "", "http://x").searchParams.get("name") ?? ""] ?? null,
    authorizeCreate: (_u, { participantIds }) => {
      const users = participantIds.map((id) => directory[id]);
      return users.every(Boolean) ? users : null;
    },
  });
  port = await chat.listening();
});
beforeEach(resetDb);
afterEach(() => { clients.splice(0).forEach((c) => c.close()); });
afterAll(async () => { chat.close(); await testPool.end(); });

describe("temps réel de bout en bout", () => {
  it("crée un groupe, diffuse les messages, archive et ramène la conversation", async () => {
    const alice = await connect("alice");
    const bob = await connect("bob");

    alice.send("conversation.create", { type: "group", title: "Projet Acme", participantIds: ["bob"] });
    const forAlice = await alice.next("conversation.updated");
    const forBob = await bob.next("conversation.updated");
    expect(forAlice.conversation.title).toBe("Projet Acme");
    expect(forBob.conversation.participants.map((p: any) => p.name)).toEqual(["Alice", "Bob"]);
    const id = forAlice.conversation.id;

    alice.send("chat.send", { conversationId: id, text: "Bienvenue !" });
    expect((await bob.next("chat.message")).text).toBe("Bienvenue !");
    expect((await alice.next("chat.message")).author.name).toBe("Alice");

    bob.send("conversation.archive", { conversationId: id });
    expect((await bob.next("conversation.updated")).conversation.archived).toBe(true);
    bob.send("conversation.list", { archived: false });
    expect((await bob.next("conversation.list")).conversations).toHaveLength(0);

    alice.send("chat.send", { conversationId: id, text: "Tu es là ?" });
    const revived = await bob.next("conversation.updated");
    expect(revived.conversation.archived).toBe(false);
    expect((await bob.next("chat.message")).text).toBe("Tu es là ?");
  });

  it("synchronise les onglets d'un même utilisateur", async () => {
    const alice1 = await connect("alice");
    const alice2 = await connect("alice");
    const bob = await connect("bob");

    bob.send("conversation.create", { type: "direct", participantIds: ["alice"] });
    const { conversation } = await alice1.next("conversation.updated");
    await alice2.next("conversation.updated");

    alice1.send("conversation.archive", { conversationId: conversation.id });
    expect((await alice2.next("conversation.updated")).conversation.archived).toBe(true); // l'autre onglet suit
  });

  it("refuse l'accès à un non-participant sans révéler l'existence de la conversation", async () => {
    const alice = await connect("alice");
    const carol = await connect("carol");
    alice.send("conversation.create", { type: "group", title: "Privé", participantIds: ["bob"] });
    const { conversation } = await alice.next("conversation.updated");

    carol.send("conversation.history", { conversationId: conversation.id });
    const real = await carol.next("error");
    carol.send("conversation.history", { conversationId: "n-existe-pas" });
    const fake = await carol.next("error");
    expect(real).toEqual(fake);
    expect(real.code).toBe("not_found");
  });

  it("rejette les messages invalides et les connexions non authentifiées", async () => {
    const alice = await connect("alice");
    alice.sendRaw("pas du json");
    expect((await alice.next("error")).code).toBe("bad_json");
    alice.send("chat.send", { conversationId: "x", text: "" });
    expect((await alice.next("error")).code).toBe("bad_message");

    const anonymous = new WebSocket(`ws://localhost:${port}/chat`);
    const code = await new Promise<number>((resolve) => anonymous.on("close", resolve));
    expect(code).toBe(4401);
  });

  it("permet à l'hôte de créer une conversation et d'y publier", async () => {
    const bob = await connect("bob");
    await chat.createConversation({ id: "order:4521", type: "direct", title: "Commande #4521", members: [directory.alice, directory.bob] });
    expect((await bob.next("conversation.updated")).conversation.id).toBe("order:4521");

    await chat.publish("order:4521", { id: "system", name: "Système" }, "Commande expédiée");
    expect((await bob.next("chat.message")).author.name).toBe("Système");
  });
});
