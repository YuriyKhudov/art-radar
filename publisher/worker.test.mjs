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
