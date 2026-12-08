"""Synchronize the authoritative Cloudflare delivery queue with the editorial journal."""

import datetime as dt
import hashlib
import json
import urllib.parse
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ValueError("Сервер публикации сменил адрес")


class Publisher:
    def __init__(self, url, token):
        target = urllib.parse.urlsplit(url)
        if (target.scheme != "https" or not target.hostname or target.username
                or target.password or target.query or target.fragment or target.path not in {"", "/"} or not token):
            raise ValueError("Некорректные настройки сервера публикации")
        self.url = url.rstrip("/")
        self.token = token
        self.connection = urllib.request.build_opener(NoRedirect)

    def request(self, path, method="GET", body=None, mime="application/json"):
        req = urllib.request.Request(self.url + path, body, method=method, headers={
            "Authorization": f"Bearer {self.token}", "Content-Type": mime,
        })
        with self.connection.open(req, timeout=60) as response:
            return json.load(response)

    def upload(self, slot, digest, expires, packets, serialize):
        manifest = {"digest": digest, "expires": round(expires.timestamp() * 1000), "packets": []}
        for index, (primary, fallback) in enumerate(packets):
            variants = []
            for variant, packet in enumerate((primary, fallback)):
                if not packet:
                    continue
                body, mime = serialize(packet[1], packet[2])
                if not 0 < len(body) <= 25_000_000:
                    raise ValueError("Пакет Telegram превышает допустимый размер")
                chunk_size = 2_000_000
                for part, offset in enumerate(range(0, len(body), chunk_size)):
                    chunk = body[offset:offset + chunk_size]
                    self.request(f"/packet/{slot}/{digest}/{index}/{variant}/{part}", "PUT", chunk, mime)
                variants.append({"length": len(body), "chunks": part + 1, "mime": mime})
            manifest["packets"].append({"method": primary[0], "variants": variants})
        self.request(f"/issue/{slot}", "PUT", json.dumps(manifest).encode())

    def states(self):
        return {row["slot"]: row for row in self.request("/state")["issues"]}

    def tick(self):
        return self.request("/tick", "POST", b"")

    def reconcile(self, slot, receipt):
        self.request(f"/reconcile/{slot}", "POST", json.dumps({"receipt": receipt}).encode())


def packet_digest(slot, packed, chat, thread):
    return hashlib.sha256(f"{slot}:{chat}:{thread}:".encode() + packed).hexdigest()


def expiry(items, due, config):
    tz = due.tzinfo
    expiry_day = due.date() + dt.timedelta(days=config["interval_days"] + 1)
    for row in items:
        item = row["item"]
        for key in ("event_end", "deadline", "reserve_expires"):
            if item.get(key):
                end = dt.date.fromisoformat(item[key][:10])
                expiry_day = min(expiry_day, end + dt.timedelta(days=1))
        if item.get("direction") == "news" and item.get("published") and not item.get("event_end"):
            date = dt.datetime.fromisoformat(item["published"]).astimezone(tz).date()
            expiry_day = min(expiry_day, date + dt.timedelta(days=config["news_days"] + 1))
    return min(dt.datetime.combine(expiry_day, dt.time(), tz), due + dt.timedelta(days=config["interval_days"]))
