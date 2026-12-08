import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import assert from "node:assert/strict";
import { latestSlot, Publisher } from "./worker.mjs";

class MemoryStorage {
  constructor() {
    this.rows = new Map();
    this.ready = Promise.resolve();
  }
  async get(key) { return this.rows.get(key); }
  async put(key, value) { this.rows.set(key, structuredClone(value)); }
  async list() { return this.rows; }
  transaction(fn) {
    const done = this.ready.then(() => fn(this));
    this.ready = done.catch(() => {});
    return done;
  }
}

function fixture() {
  const storage = new MemoryStorage();
  const env = { TELEGRAM_TOKEN: "test" };
  const publisher = new Publisher({ storage }, env);
  const slot = "2026-12-08";
  const now = Date.parse(slot + "T08:00:00Z");
  const issue = { slot, status: "ready", receipts: [], packets: [{ method: "sendMessage" }], expires: now + 60000 };
  return { publisher, storage, slot, now, issue };
}

test("cadence follows Moscow slot boundaries", () => {
  assert.equal(latestSlot(Date.parse("2026-12-08T07:59:59Z")), "2026-12-05");
  assert.equal(latestSlot(Date.parse("2026-12-08T08:00:00Z")), "2026-12-08");
  assert.equal(latestSlot(Date.parse("2026-12-11T08:00:00Z")), "2026-12-11");
});

test("concurrent invocations and later retries produce one confirmed Telegram message", async () => {
  const { publisher, storage, slot, now, issue } = fixture();
  await storage.put("issue:" + slot, issue);
  let sends = 0;
  publisher.send = async () => ({ receipt: ++sends + 99 });
  await Promise.all([publisher.tick(now), publisher.tick(now)]);
  await publisher.tick(now);
  assert.equal(sends, 1);
  assert.deepEqual((await storage.get("issue:" + slot)).receipts, [100]);
});

test("an unknown Telegram result is held for reconciliation", async () => {
  const { publisher, storage, slot, now, issue } = fixture();
  await storage.put("issue:" + slot, issue);
  let sends = 0;
  publisher.send = async () => { sends++; throw new Error("timeout"); };
  await publisher.tick(now);
  await publisher.tick(now);
  assert.equal(sends, 1);
  assert.equal((await storage.get("issue:" + slot)).status, "sending");
});

test("an expired prepared issue is never sent", async () => {
  const { publisher, storage, slot, now, issue } = fixture();
  await storage.put("issue:" + slot, { ...issue, expires: now });
  publisher.send = () => assert.fail("expired packet was sent");
  await publisher.tick(now);
});

test("SQLite transport, independent tick, and HTTP contender deliver once to the test chat", async t => {
  const { publisher, storage, slot, now } = fixture();
  const db = new DatabaseSync(":memory:");
  const sql = {
    databaseSize: 0,
    exec(query, ...parameters) {
      const stmt = db.prepare(query);
      if (/^\s*SELECT/i.test(query)) {
        const data = stmt.all(...parameters);
        return { one: () => data[0], toArray: () => data };
      }
      stmt.run(...parameters);
    },
  };
  storage.sql = sql;
  const instance = new Publisher({ storage }, {
    TELEGRAM_TOKEN: "test", PUBLISHER_TEST: "1", TELEGRAM_ALERT_CHAT: "42",
  });
  t.mock.method(Date, "now", () => now + 1000);
  const url = "https://internal";
  const text = new URLSearchParams({ chat_id: "-123", message_thread_id: "1", text: "Art Radar test" }).toString();
  const mime = "application/x-www-form-urlencoded";
  const digest = "a".repeat(64);
  const body = new TextEncoder().encode(text);
  const packet = await instance.fetch(new Request(`${url}/packet/${slot}/${digest}/0/0/0`, {
    method: "PUT", body, headers: { "Content-Type": mime, "Content-Length": String(body.byteLength) },
  }));
  assert.equal(packet.status, 200);
  const manifest = await instance.fetch(new Request(`${url}/issue/${slot}`, {
    method: "PUT",
    body: JSON.stringify({ digest, expires: now + 60_000, packets: [
      { method: "sendMessage", variants: [{ length: body.byteLength, chunks: 1, mime }] },
    ] }),
  }));
  assert.equal(manifest.status, 200);
  let sent = 0;
  t.mock.method(globalThis, "fetch", async (telegram, options) => {
    assert.match(telegram, /api\.telegram\.org\/bottest\/sendMessage$/);
    assert.equal(options.body.get("chat_id"), "42");
    assert.equal(options.body.has("message_thread_id"), false);
    assert.equal(options.body.get("text"), "Art Radar test");
    sent++;
    return Response.json({ ok: true, result: { message_id: 100 } });
  });
  await Promise.all([
    instance.fetch(new Request(url + "/cron", { method: "POST" })),
    instance.fetch(new Request(url + "/tick", { method: "POST" })),
  ]);
  await instance.fetch(new Request(url + "/tick", { method: "POST" }));
  assert.equal(sent, 1);
  const snapshot = await (await instance.fetch(new Request(url + "/state"))).json();
  assert.equal(snapshot.issues[0].status, "sent");
  assert.deepEqual(snapshot.issues[0].receipts, [100]);
  assert.equal(snapshot.issues[0].digest, digest);
});
