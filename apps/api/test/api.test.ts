import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { createApp } from "../src/app.ts";
import { LinkStore, history } from "../src/store.ts";

const BASE = "https://sho.rt";
let dir: string;
let store: LinkStore;
let server: ReturnType<ReturnType<typeof createApp>["listen"]>;
let origin: string;

/** Start a fresh app on a random port, optionally seeded with records on disk. */
async function start(seed?: unknown[]) {
  server?.close();
  store?.flush();
  const file = join(dir, `links-${Math.random().toString(36).slice(2)}.json`);
  if (seed) writeFileSync(file, JSON.stringify(seed));
  store = new LinkStore(file);
  server = createApp({ store, baseUrl: BASE }).listen(0);
  await new Promise((r) => server.once("listening", r));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return file;
}

const api = (path: string, { json, ...init }: RequestInit & { json?: unknown } = {}) =>
  fetch(origin + path, {
    redirect: "manual",
    ...init,
    ...(json !== undefined && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(json) }),
  });

const create = (json: Record<string, unknown>) => api("/api/links", { method: "POST", json });

before(() => { dir = mkdtempSync(join(tmpdir(), "shortly-test-")); });
beforeEach(() => start());
after(() => {
  server.close();
  store.flush();
  rmSync(dir, { recursive: true, force: true });
});

describe("create", () => {
  test("shortens a URL with a random 7-character code", async () => {
    const res = await create({ url: "https://example.com/a/long/path" });
    assert.equal(res.status, 201);
    const link = await res.json();
    assert.match(link.code, /^[A-Za-z0-9]{7}$/);
    assert.equal(link.shortUrl, `${BASE}/${link.code}`);
    assert.equal(link.clicks, 0);
    assert.equal(link.expiresAt, null);
    assert.deepEqual(link.history, Array(14).fill(0));
    assert.equal(link.daily, undefined, "internal daily map is not exposed");
  });

  test("accepts a custom alias and rejects a duplicate or reserved one", async () => {
    assert.equal((await create({ url: "https://example.com", alias: "mine" })).status, 201);
    assert.equal((await create({ url: "https://example.com", alias: "mine" })).status, 409);
    assert.equal((await create({ url: "https://example.com", alias: "API" })).status, 409);
  });

  test("rejects bad input", async () => {
    for (const body of [
      {},
      { url: "not a url" },
      { url: "ftp://example.com" },
      { url: `https://example.com/${"a".repeat(2050)}` },
      { url: "https://example.com", alias: "ab" },
      { url: "https://example.com", alias: "has space" },
      { url: "https://example.com", expiresIn: "2y" },
      { url: "https://example.com", expiresIn: "toString" },
    ]) {
      assert.equal((await create(body)).status, 400, JSON.stringify(body).slice(0, 80));
    }
  });

  test("sets an expiry from expiresIn", async () => {
    const before = Date.now();
    const link = await (await create({ url: "https://example.com", expiresIn: "1d" })).json();
    const ms = Date.parse(link.expiresAt) - before;
    assert.ok(ms >= 86_400_000 - 1000 && ms <= 86_400_000 + 1000);
    assert.equal(link.expired, false);
  });
});

describe("redirect", () => {
  test("redirects with 302 and counts the click in totals and history", async () => {
    await create({ url: "https://example.com/dest", alias: "go-here" });
    const res = await api("/go-here");
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "https://example.com/dest");
    await api("/go-here");

    const { links, totals } = await (await api("/api/links")).json();
    assert.equal(totals.clicks, 2);
    assert.equal(links[0].clicks, 2);
    assert.equal(links[0].history.at(-1), 2, "today's clicks are last");
    assert.ok(links[0].lastClickedAt);
  });

  test("returns 404 for an unknown code", async () => {
    assert.equal((await api("/nope123")).status, 404);
  });

  test("returns 410 for an expired link and does not count the click", async () => {
    await start([
      { code: "old", url: "https://example.com", clicks: 3, createdAt: "2026-01-01T00:00:00.000Z",
        lastClickedAt: null, expiresAt: "2026-01-02T00:00:00.000Z" },
    ]);
    assert.equal((await api("/old")).status, 410);
    const link = await (await api("/api/links/old")).json();
    assert.equal(link.clicks, 3);
    assert.equal(link.expired, true);
  });

  test("loads records saved before expiry and history existed", async () => {
    await start([{ code: "legacy", url: "https://example.com", clicks: 1, createdAt: "2026-01-01T00:00:00.000Z" }]);
    assert.equal((await api("/legacy")).status, 302);
    const link = await (await api("/api/links/legacy")).json();
    assert.equal(link.clicks, 2);
    assert.equal(link.expiresAt, null);
  });
});

describe("edit and delete", () => {
  test("PATCH changes the destination and keeps the clicks", async () => {
    await create({ url: "https://example.com/old", alias: "moving" });
    await api("/moving");
    const res = await api("/api/links/moving", { method: "PATCH", json: { url: "https://example.com/new" } });
    assert.equal(res.status, 200);
    const link = await res.json();
    assert.equal(link.url, "https://example.com/new");
    assert.equal(link.clicks, 1);
    assert.equal((await api("/moving")).headers.get("location"), "https://example.com/new");
  });

  test("PATCH validates the URL and the code", async () => {
    await create({ url: "https://example.com", alias: "stay" });
    assert.equal((await api("/api/links/stay", { method: "PATCH", json: { url: "javascript:alert(1)" } })).status, 400);
    assert.equal((await api("/api/links/ghost", { method: "PATCH", json: { url: "https://example.com" } })).status, 404);
  });

  test("DELETE removes the link", async () => {
    await create({ url: "https://example.com", alias: "gone" });
    assert.equal((await api("/api/links/gone", { method: "DELETE" })).status, 204);
    assert.equal((await api("/api/links/gone", { method: "DELETE" })).status, 404);
    assert.equal((await api("/gone")).status, 404);
  });
});

describe("qr", () => {
  test("serves an SVG QR code for an existing link", async () => {
    await create({ url: "https://example.com", alias: "scan" });
    const res = await api("/api/links/scan/qr");
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^image\/svg\+xml/);
    assert.match(await res.text(), /^<svg/);
    assert.equal((await api("/api/links/none/qr")).status, 404);
  });
});

describe("store", () => {
  test("history lists the last N days oldest first", () => {
    const now = Date.parse("2026-03-10T12:00:00Z");
    assert.deepEqual(history({ "2026-03-10": 4, "2026-03-08": 1, "2026-02-01": 9 }, 3, now), [1, 0, 4]);
  });

  test("persists links to disk on flush", async () => {
    const file = await start();
    await create({ url: "https://example.com/saved", alias: "kept" });
    store.flush();
    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(saved[0].code, "kept");
    assert.equal(saved[0].url, "https://example.com/saved");
  });
});
