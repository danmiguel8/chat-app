import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { PostgresChatStore } from "./postgres-store";
import { resetDb, testPool } from "./test-db";

const alice = { id: "alice", name: "Alice" };
const bob = { id: "bob", name: "Bob" };
const claire = { id: "claire", name: "Claire" };
const system = { id: "system", name: "Système" };

const store = new PostgresChatStore(testPool);

beforeEach(resetDb);
afterAll(() => testPool.end());

describe("création", () => {
  it("réutilise la conversation directe existante, même créée en simultané", async () => {
    const [a, b] = await Promise.all([
      store.createConversation({ type: "direct", members: [alice, bob] }),
      store.createConversation({ type: "direct", members: [bob, alice] }),
    ]);
    expect(a.id).toBe(b.id);
    expect([a.created, b.created].sort()).toEqual([false, true]);
  });

  it("accepte un id imposé par l'hôte et refuse de le réutiliser", async () => {
    await store.createConversation({ id: "order:4521", type: "direct", members: [alice, bob] });
    await expect(
      store.createConversation({ id: "order:4521", type: "direct", members: [alice, bob] }),
    ).rejects.toMatchObject({ code: "already_exists" });
  });

  it("valide les participants et le titre", async () => {
    await expect(store.createConversation({ type: "direct", members: [alice] })).rejects.toMatchObject({ code: "bad_members" });
    await expect(store.createConversation({ type: "group", members: [alice, bob] })).rejects.toMatchObject({ code: "title_required" });
  });
});

describe("messages", () => {
  it("attribue un seq strictement croissant", async () => {
    const { id } = await store.createConversation({ type: "direct", members: [alice, bob] });
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => store.postMessage(id, alice, `m${i}`)),
    );
    const seqs = results.map((r) => r.message.seq).sort((x, y) => x - y);
    expect(new Set(seqs).size).toBe(20);
  });

  it("pagine vers le passé avec `before`", async () => {
    const { id } = await store.createConversation({ type: "direct", members: [alice, bob] });
    for (let i = 1; i <= 5; i++) await store.postMessage(id, alice, `m${i}`);

    const lastTwo = await store.history(id, "bob", { limit: 2 });
    expect(lastTwo.map((m) => m.text)).toEqual(["m4", "m5"]);

    const older = await store.history(id, "bob", { before: lastTwo[0].seq, limit: 2 });
    expect(older.map((m) => m.text)).toEqual(["m2", "m3"]);
  });

  it("accepte un message système de l'hôte, sans être participant", async () => {
    const { id } = await store.createConversation({ type: "direct", members: [alice, bob] });
    const r = await store.postMessage(id, system, "Colis expédié", { system: true });
    expect(r.recipientIds.sort()).toEqual(["alice", "bob"]);
  });
});

describe("archivage", () => {
  it("n'affecte que moi, et un nouveau message ramène la conversation", async () => {
    const { id } = await store.createConversation({ type: "direct", members: [alice, bob] });
    await store.setState(id, "bob", "archive");

    expect(await store.listViews("bob", false)).toHaveLength(0);
    expect(await store.listViews("bob", true)).toHaveLength(1);
    expect(await store.listViews("alice", false)).toHaveLength(1); // Alice ne voit rien changer

    const r = await store.postMessage(id, alice, "tu es là ?");
    expect(r.revivedIds).toEqual(["bob"]);
    expect(await store.listViews("bob", false)).toHaveLength(1);
  });
});

describe("suppression pour moi", () => {
  it("masque l'ancien historique pour moi seulement", async () => {
    const { id } = await store.createConversation({ type: "direct", members: [alice, bob] });
    await store.postMessage(id, alice, "ancien");
    await store.setState(id, "bob", "delete");
    await store.postMessage(id, alice, "nouveau");

    expect((await store.history(id, "bob")).map((m) => m.text)).toEqual(["nouveau"]);
    expect((await store.history(id, "alice")).map((m) => m.text)).toEqual(["ancien", "nouveau"]);
  });

  it("la conversation revient sans l'ancien message dans l'aperçu", async () => {
    const { id } = await store.createConversation({ type: "direct", members: [alice, bob] });
    await store.postMessage(id, alice, "ancien");
    await store.setState(id, "bob", "delete");
    expect(await store.listViews("bob", false)).toHaveLength(0);

    await store.postMessage(id, alice, "nouveau");
    const [view] = await store.listViews("bob", false);
    expect(view.lastMessage?.text).toBe("nouveau");
  });
});

describe("groupes", () => {
  it("quitter transfère la propriété au plus ancien membre restant", async () => {
    const { id } = await store.createConversation({
      type: "group", title: "Projet", members: [alice, bob, claire], ownerId: "alice",
    });
    const { memberIds } = await store.leave(id, "alice");
    expect(memberIds).toEqual(["bob", "claire"]);

    const { rows } = await testPool.query(
      `SELECT user_id FROM chat_participants WHERE conversation_id = $1 AND role = 'owner'`, [id],
    );
    expect(rows).toEqual([{ user_id: "bob" }]);
    expect(await store.viewFor(id, "alice")).toBeNull();
  });

  it("refuse de quitter une conversation directe", async () => {
    const { id } = await store.createConversation({ type: "direct", members: [alice, bob] });
    await expect(store.leave(id, "alice")).rejects.toMatchObject({ code: "not_allowed" });
  });

  it("ceux qui ont quitté ne reçoivent plus rien et ne reviennent pas", async () => {
    const { id } = await store.createConversation({
      type: "group", title: "Projet", members: [alice, bob, claire], ownerId: "alice",
    });
    await store.leave(id, "claire");
    const r = await store.postMessage(id, alice, "salut");
    expect(r.recipientIds).toEqual(["alice", "bob"]);
    expect(r.revivedIds).toEqual([]);
  });
});

describe("sécurité", () => {
  it("un non-participant reçoit not_found, comme si la conversation n'existait pas", async () => {
    const { id } = await store.createConversation({ type: "direct", members: [alice, bob] });
    await store.postMessage(id, alice, "secret");
    await expect(store.history(id, "mallory")).rejects.toMatchObject({ code: "not_found" });
    await expect(store.history("n-existe-pas", "mallory")).rejects.toMatchObject({ code: "not_found" });
    await expect(store.postMessage(id, { id: "mallory", name: "M" }, "hop")).rejects.toMatchObject({ code: "not_found" });
  });
});

describe("suppression pour tous (hôte)", () => {
  it("supprime la conversation, ses participants et ses messages", async () => {
    const { id } = await store.createConversation({ type: "direct", members: [alice, bob] });
    await store.postMessage(id, alice, "x");
    await store.destroy(id);
    const { rows } = await testPool.query(`SELECT count(*)::int AS n FROM chat_messages`);
    expect(rows[0].n).toBe(0);
    expect(await store.listViews("alice", false)).toHaveLength(0);
  });
});
