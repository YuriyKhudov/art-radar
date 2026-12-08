const DAY = 86400_000;
const INTERVAL = 3 * DAY;
const ANCHOR = Date.parse("2026-11-20T08:00:00Z");
const GRACE = 15 * 60_000;
const METHODS = new Set(["sendMessage", "sendPhoto", "sendRichMessage"]);
const SLOT = /^\d{4}-\d{2}-\d{2}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const CHUNK = 2_000_000;
const MAX_PACKET = 25_000_000;
const MAX_STORAGE = 256_000_000;
const CONTENT_TYPE = /^(application\/x-www-form-urlencoded|multipart\/form-data; boundary=[a-f0-9]{32})$/;

export function latestSlot(now) {
  if (!Number.isFinite(now)) return null;
  const due = ANCHOR + Math.floor((now - ANCHOR) / INTERVAL) * INTERVAL;
  return due < ANCHOR ? null : new Date(due).toISOString().slice(0, 10);
}

const response = (body, status = 200) => Response.json(body, { status });
const timeFor = slot => Date.parse(slot + "T08:00:00Z");
const keyFor = slot => "issue:" + slot;

export default {
  async fetch(request, env) {
    const supplied = request.headers.get("Authorization") || "";
    const expected = "Bearer " + env.PUBLISHER_KEY;
    const encoder = new TextEncoder();
    if (!env.PUBLISHER_KEY || !/^[\x20-\x7e]+$/.test(supplied) || supplied.length !== expected.length ||
        !crypto.subtle.timingSafeEqual(encoder.encode(supplied), encoder.encode(expected))) {
      return response({ error: "unauthorized" }, 401);
    }
    const url = new URL(request.url);
    if (!/^\/(state|tick|(?:issue|reconcile)\/\d{4}-\d{2}-\d{2}|packet\/\d{4}-\d{2}-\d{2}\/[a-f0-9]{64}\/[0-3]\/[01]\/\d{1,2})$/.test(url.pathname)) {
      return response({ error: "not_found" }, 404);
    }
    return env.PUBLISHER.getByName("journal").fetch(request);
  },
  async scheduled(_event, env) {
    const result = await env.PUBLISHER.getByName("journal").fetch("https://internal/cron", { method: "POST" });
    if (!result.ok) throw new Error("Art Radar publication check failed");
  },
};

export class Publisher {
  constructor(ctx, env) {
    this.storage = ctx.storage;
    this.sql = ctx.storage.sql;
    this.sql?.exec(`
      CREATE TABLE IF NOT EXISTS packet_parts (
        slot TEXT, digest TEXT, packet INTEGER, variant INTEGER, part INTEGER,
        mime TEXT NOT NULL, body BLOB NOT NULL, PRIMARY KEY (slot,digest,packet,variant,part)
      )
    `);
    this.env = env;
  }

  async fetch(request) {
    const [route, id, digest, packet, variant, part] = new URL(request.url).pathname.slice(1).split("/");
    if (route === "state" && request.method === "GET") {
      const entries = await this.storage.list({ prefix: "issue:", reverse: true, limit: 24 });
      return response({ issues: Array.from(entries.values()) });
    }
    if (route === "packet" && request.method === "PUT") {
      const mime = request.headers.get("Content-Type");
      const length = Number(request.headers.get("Content-Length"));
      const due = timeFor(id);
      if (latestSlot(due) !== id || due < Date.now() - INTERVAL || due > Date.now() + 21 * DAY ||
          !DIGEST.test(digest) || !CONTENT_TYPE.test(mime) || Number(part) >= Math.ceil(MAX_PACKET / CHUNK) ||
          !Number.isSafeInteger(length) || length < 1 || length > CHUNK) {
        return response({ error: "invalid_packet" }, 400);
      }
      if (this.sql.databaseSize + length > MAX_STORAGE) return response({ error: "storage_budget" }, 507);
      const body = await request.arrayBuffer();
      if (body.byteLength !== length) return response({ error: "invalid_packet_size" }, 400);
      const issue = await this.storage.get(keyFor(id));
      if (issue?.digest === digest) return response({ stored: true });
      this.sql.exec("INSERT OR REPLACE INTO packet_parts VALUES (?,?,?,?,?,?,?)",
                    id, digest, Number(packet), Number(variant), Number(part), mime, body);
      return response({ stored: true });
    }
    if (route === "issue" && request.method === "PUT" && SLOT.test(id) && latestSlot(timeFor(id)) === id) {
      const manifest = await request.json();
      if (!DIGEST.test(manifest.digest) || !Number.isFinite(manifest.expires) || manifest.expires <= timeFor(id) ||
          !Array.isArray(manifest.packets) || !manifest.packets.length || manifest.packets.length > 4 ||
          manifest.expires > timeFor(id) + INTERVAL ||
          manifest.packets.some(packet => !METHODS.has(packet.method) ||
            !Array.isArray(packet.variants) || packet.variants.length < 1 ||
            packet.variants.length > (packet.method === "sendRichMessage" ? 2 : 1))) {
        return response({ error: "invalid_manifest" }, 400);
      }
      for (const [index, packet] of manifest.packets.entries()) {
        for (const [variant, spec] of packet.variants.entries()) {
          const { count, size } = this.sql.exec(`
            SELECT count(*) AS count, sum(length(body)) AS size FROM packet_parts
            WHERE slot=? AND digest=? AND packet=? AND variant=? AND part>=0 AND part<? AND mime=?
          `, id, manifest.digest, index, variant, spec.chunks, spec.mime).one();
          if (!Number.isInteger(spec.chunks) || spec.chunks < 1 || spec.chunks > Math.ceil(MAX_PACKET / CHUNK) ||
              count !== spec.chunks || size !== spec.length || size > MAX_PACKET ||
              (this.env.PUBLISHER_TEST === "1" && (packet.method !== "sendMessage" || count !== 1 ||
                spec.mime !== "application/x-www-form-urlencoded" || size > 8192))) {
            return response({ error: "invalid_or_missing_packet" }, 409);
          }
        }
      }
      const stored = await this.storage.transaction(async txn => {
        const old = await txn.get(keyFor(id));
        if (old?.digest === manifest.digest) return true;
        if (old && (old.status !== "ready" || old.receipts.length)) return false;
        await txn.put(keyFor(id), { ...manifest, slot: id, status: "ready", receipts: [] });
        const first = await txn.get("first-slot");
        if (!first || id < first) await txn.put("first-slot", id);
        return true;
      });
      return stored ? response({ stored }) : response({ error: "already_attempted" }, 409);
    }
    if (route === "reconcile" && request.method === "POST" && SLOT.test(id)) {
      const { receipt } = await request.json();
      if (receipt !== null && (!Number.isSafeInteger(receipt) || receipt <= 0)) {
        return response({ error: "invalid_receipt" }, 400);
      }
      const updated = await this.storage.transaction(async txn => {
        const row = await txn.get(keyFor(id));
        if (row?.status !== "sending" || !row.started || Date.now() - row.attemptedAt < 300_000 ||
            row.receipts.includes(receipt)) return null;
        const { attempt, started, ...clean } = row;
        const receipts = receipt ? [...row.receipts, receipt] : row.receipts;
        const status = receipts.length === row.packets.length ? "sent" : "ready";
        const issue = { ...clean, receipts, status };
        if (status === "sent") issue.sent = new Date().toISOString();
        await txn.put(keyFor(id), issue);
        return issue;
      });
      return updated ? response(updated) : response({ error: "no_unknown_attempt" }, 409);
    }
    if ((route === "cron" || route === "tick") && request.method === "POST") {
      const now = Date.now();
      return response(await this.tick(now, route === "cron" ? "cloudflare-cron" : "http"));
    }
    return response({ error: "not_found" }, 404);
  }

  async alert(slot, reason) {
    if (this.env.PUBLISHER_TEST === "1" || !this.env.TELEGRAM_ALERT_CHAT || !this.env.TELEGRAM_TOKEN) return;
    const key = `alert:${slot}:${reason}`;
    if (!await this.storage.transaction(async txn => {
      if (await txn.get(key)) return false;
      await txn.put(key, "pending");
      return true;
    })) return;
    try {
      const reply = await fetch(`https://api.telegram.org/bot${this.env.TELEGRAM_TOKEN}/sendMessage`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chat_id: this.env.TELEGRAM_ALERT_CHAT, text: `Art Radar · ${slot} · ${reason}` }),
      });
      const result = await reply.json();
      if (result.ok && Number.isSafeInteger(result.result?.message_id) && result.result.message_id > 0) {
        await this.storage.put(key, result.result.message_id);
      } else if (result.ok === false && result.error_code === reply.status && reply.status === 429) {
        await this.storage.delete(key);
      }
    } catch {
      // A lost response can hide a successful send. Leave the claim in storage.
    }
  }

  async send(issue, index, alternative = false) {
    const method = alternative ? "sendMessage" : issue.packets[index].method;
    const variant = Number(alternative);
    const spec = issue.packets[index].variants[variant];
    const blocks = this.sql.exec(`
      SELECT body FROM packet_parts WHERE slot=? AND digest=? AND packet=? AND variant=? ORDER BY part
    `, issue.slot, issue.digest, index, variant).toArray();
    if (blocks.length !== spec.chunks || blocks.reduce((total, row) => total + row.body.byteLength, 0) !== spec.length) {
      return { rejected: true, retry: 600 };
    }
    let body = new Blob(blocks.map(row => row.body), { type: spec.mime });
    if (this.env.PUBLISHER_TEST === "1") {
      if (method !== "sendMessage" || !/^[1-9][0-9]*$/.test(this.env.TELEGRAM_ALERT_CHAT)) {
        throw new Error("Test delivery requires the configured private Telegram chat");
      }
      const form = new URLSearchParams(await body.text());
      // A test manifest cannot target the journal, even with production packet data.
      form.set("chat_id", this.env.TELEGRAM_ALERT_CHAT);
      form.delete("message_thread_id");
      body = form;
    }
    const reply = await fetch(`https://api.telegram.org/bot${this.env.TELEGRAM_TOKEN}/${method}`, {
      method: "POST", headers: { "Content-Type": spec.mime }, body,
      signal: AbortSignal.timeout(30000),
    });
    const result = await reply.json();
    if (result.ok && Number.isSafeInteger(result.result?.message_id) && result.result.message_id > 0) {
      return { receipt: result.result.message_id };
    }
    if (result.ok !== false || result.error_code !== reply.status || ![400, 401, 403, 404, 429].includes(reply.status)) {
      throw new Error("Telegram delivery outcome is unknown");
    }
    if (reply.status === 404 && !alternative && issue.packets[index].variants.length === 2) return this.send(issue, index, true);
    return { rejected: true, retry: reply.status === 429 ? Number(result.parameters?.retry_after) || 60 : 600 };
  }

  async tick(now, origin = "http") {
    const slot = latestSlot(now);
    if (!slot || !this.env.TELEGRAM_TOKEN) return { status: "disabled" };
    const first = await this.storage.get("first-slot");
    if (first && slot < first) return { slot, status: "awaiting_first_slot" };
    const active = await this.storage.list({ prefix: "issue:", reverse: true, limit: 24 });
    for (const issue of active.values()) {
      if (issue.slot < slot && (issue.status === "sending" ||
          issue.status !== "sent" && issue.receipts.length)) {
        await this.alert(issue.slot, "Прежний выпуск ожидает сверки с Telegram.");
        return { slot, status: "blocked_by_previous" };
      }
    }
    if (this.sql && origin === "cloudflare-cron") {
      const today = new Date(now).toISOString().slice(0, 10);
      if (await this.storage.get("pruned") !== today) {
        const cutoff = new Date(now - 30 * DAY).toISOString().slice(0, 10);
        this.sql.exec("DELETE FROM packet_parts WHERE slot < ?", cutoff);
        await this.storage.put("pruned", today);
      }
    }
    const key = keyFor(slot);
    const late = now - timeFor(slot) >= GRACE;
    while (true) {
      const issue = await this.storage.transaction(async txn => {
        const row = await txn.get(key);
        if (row?.status !== "ready" || row.expires <= now || row.retryAt > now) return row;
        const attempt = { ...row, status: "sending", attempt: crypto.randomUUID(),
                          attemptedAt: Date.now(), origin };
        await txn.put(key, attempt);
        return attempt;
      });
      if (issue?.status !== "sending" || !issue.attempt || issue.expires <= now) {
        if (late && issue?.status !== "sent" && (first || issue)) {
          await this.alert(slot, issue ? "Готовый выпуск не подтверждён Telegram." : "Нет готового выпуска.");
        }
        return issue || { slot, status: "missing" };
      }
      // Only the invocation which changed ready to sending can transmit.
      if (!await this.storage.transaction(async txn => {
        const row = await txn.get(key);
        if (row?.attempt !== issue.attempt || row.started) return false;
        await txn.put(key, { ...row, started: true });
        return true;
      })) {
        if (late && now - issue.attemptedAt >= 60_000) {
          await this.alert(slot, "Неизвестен результат отправки. Нужна сверка с Telegram.");
        }
        return { slot, status: "sending" };
      }
      let result;
      try {
        result = await this.send(issue, issue.receipts.length);
      } catch {
        await this.alert(slot, "Неизвестен результат отправки. Нужна сверка с Telegram.");
        return { slot, status: "sending" };
      }
      const receipts = result.receipt ? [...issue.receipts, result.receipt] : issue.receipts;
      const status = receipts.length === issue.packets.length ? "sent" : "ready";
      const { attempt, started, ...clean } = issue;
      const updated = { ...clean, receipts, status };
      if (result.rejected) {
        updated.retryAt = Date.now() + Math.max(1, result.retry) * 1000;
      } else {
        delete updated.retryAt;
      }
      if (status === "sent") updated.sent = new Date().toISOString();
      await this.storage.put(key, updated);
      if (result.rejected || status === "sent") {
        if (late) await this.alert(slot, status === "sent" ? "Выпуск восстановлен и подтверждён Telegram." :
          "Telegram отклонил отправку. Будет повторная проверка.");
        return updated;
      }
    }
  }
}
