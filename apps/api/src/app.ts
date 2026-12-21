import express from "express";
import { randomBytes } from "node:crypto";
import QRCode from "qrcode";
import { HISTORY_DAYS, LinkStore, history, isExpired, type LinkRecord } from "./store.ts";

export interface AppOptions {
  store: LinkStore;
  /** Public base URL used to build `shortUrl`, without a trailing slash. */
  baseUrl: string;
  /** Folder with the web UI. Omit to serve the API only. */
  webDir?: string;
}

const ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const CODE_RE = /^[A-Za-z0-9_-]{3,32}$/;
const RESERVED = new Set(["api", "health", "index", "app", "styles", "favicon"]);

/** Allowed lifetimes for `expiresIn`, in milliseconds. */
const LIFETIMES: Record<string, number> = {
  "1h": 3_600_000,
  "1d": 86_400_000,
  "7d": 7 * 86_400_000,
  "30d": 30 * 86_400_000,
};

function generateCode(length = 7): string {
  let code = "";
  for (const b of randomBytes(length)) code += ALPHABET[b % ALPHABET.length];
  return code;
}

export function isValidUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048) return false;
  try {
    const u = new URL(value);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

export function createApp({ store, baseUrl, webDir }: AppOptions) {
  const app = express();
  baseUrl = baseUrl.replace(/\/$/, "");

  const uniqueCode = () => {
    let code = generateCode();
    while (store.has(code) || RESERVED.has(code)) code = generateCode();
    return code;
  };

  // `daily` is internal; clients get a fixed-length `history` array instead.
  const view = ({ daily, ...r }: LinkRecord) => ({
    ...r,
    expired: isExpired(r),
    history: history(daily),
    shortUrl: `${baseUrl}/${r.code}`,
  });

  app.use(express.json({ limit: "10kb" }));

  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  app.get("/api/links", (_req, res) => {
    const links = store.list();
    res.json({
      links: links.map(view),
      totals: { links: links.length, clicks: links.reduce((n, l) => n + l.clicks, 0) },
      historyDays: HISTORY_DAYS,
    });
  });

  app.post("/api/links", (req, res) => {
    const { url, alias, expiresIn } = (req.body ?? {}) as { url?: unknown; alias?: unknown; expiresIn?: unknown };

    if (!isValidUrl(url)) {
      res.status(400).json({ error: "Enter a valid http(s) URL" });
      return;
    }

    let expiresAt: string | null = null;
    if (expiresIn !== undefined && expiresIn !== "" && expiresIn !== "never") {
      const ms = typeof expiresIn === "string" && Object.hasOwn(LIFETIMES, expiresIn) ? LIFETIMES[expiresIn] : undefined;
      if (ms === undefined) {
        res.status(400).json({ error: `expiresIn must be one of: never, ${Object.keys(LIFETIMES).join(", ")}` });
        return;
      }
      expiresAt = new Date(Date.now() + ms).toISOString();
    }

    let code: string;
    if (alias !== undefined && alias !== "") {
      if (typeof alias !== "string" || !CODE_RE.test(alias)) {
        res.status(400).json({ error: "Alias must be 3-32 characters: letters, digits, _ or -" });
        return;
      }
      if (RESERVED.has(alias.toLowerCase()) || store.has(alias)) {
        res.status(409).json({ error: "That alias is already taken" });
        return;
      }
      code = alias;
    } else {
      code = uniqueCode();
    }

    res.status(201).json(view(store.create(code, url, expiresAt)));
  });

  app.get("/api/links/:code/qr", async (req, res) => {
    const record = store.get(req.params.code);
    if (!record) {
      res.status(404).json({ error: "Link not found" });
      return;
    }
    const svg = await QRCode.toString(`${baseUrl}/${record.code}`, {
      type: "svg",
      margin: 2,
      errorCorrectionLevel: "M",
      color: { dark: "#16130f", light: "#fffdf6" },
    });
    res.type("image/svg+xml").set("Cache-Control", "public, max-age=86400").send(svg);
  });

  app.get("/api/links/:code", (req, res) => {
    const record = store.get(req.params.code);
    if (!record) {
      res.status(404).json({ error: "Link not found" });
      return;
    }
    res.json(view(record));
  });

  // Change where a link points. Clicks and history are kept.
  app.patch("/api/links/:code", (req, res) => {
    const { url } = (req.body ?? {}) as { url?: unknown };
    if (!store.has(req.params.code)) {
      res.status(404).json({ error: "Link not found" });
      return;
    }
    if (!isValidUrl(url)) {
      res.status(400).json({ error: "Enter a valid http(s) URL" });
      return;
    }
    res.json(view(store.update(req.params.code, url)!));
  });

  app.delete("/api/links/:code", (req, res) => {
    if (!store.delete(req.params.code)) {
      res.status(404).json({ error: "Link not found" });
      return;
    }
    res.status(204).end();
  });

  // Web UI (static). Registered before /:code so assets resolve first.
  if (webDir) app.use(express.static(webDir));

  app.get("/:code", (req, res) => {
    const record = store.click(req.params.code);
    if (!record) {
      res.status(404).type("text/plain").send("Link not found");
      return;
    }
    if (isExpired(record)) {
      res.status(410).type("text/plain").send("This link has expired");
      return;
    }
    res.redirect(302, record.url);
  });

  return app;
}
