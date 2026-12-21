import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export interface LinkRecord {
  code: string;
  url: string;
  clicks: number;
  createdAt: string;
  lastClickedAt: string | null;
  /** ISO time after which the link stops redirecting, or null for never. */
  expiresAt: string | null;
  /** Clicks per UTC day ("YYYY-MM-DD"), trimmed to the last KEEP_DAYS days. */
  daily: Record<string, number>;
}

/** Days of click history returned to clients. */
export const HISTORY_DAYS = 14;
/** Days of click history kept on disk. */
const KEEP_DAYS = 30;
const DAY_MS = 86_400_000;

const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);

export const isExpired = (r: Pick<LinkRecord, "expiresAt">, now = Date.now()) =>
  r.expiresAt !== null && Date.parse(r.expiresAt) <= now;

/** Clicks for each of the last `days` days, oldest first, today last. */
export function history(daily: Record<string, number>, days = HISTORY_DAYS, now = Date.now()): number[] {
  return Array.from({ length: days }, (_, i) => daily[dayKey(now - (days - 1 - i) * DAY_MS)] ?? 0);
}

/** Tiny JSON-file backed store. Writes are debounced and atomic (tmp + rename). */
export class LinkStore {
  private links = new Map<string, LinkRecord>();
  private timer: NodeJS.Timeout | null = null;

  constructor(private file: string) {
    mkdirSync(dirname(file), { recursive: true });
    if (existsSync(file)) {
      try {
        const data = JSON.parse(readFileSync(file, "utf8")) as LinkRecord[];
        // older files may lack the newer fields
        for (const r of data) {
          this.links.set(r.code, { ...r, lastClickedAt: r.lastClickedAt ?? null, expiresAt: r.expiresAt ?? null, daily: r.daily ?? {} });
        }
      } catch (err) {
        console.error(`Could not read ${file}, starting empty:`, err);
      }
    }
  }

  has(code: string) {
    return this.links.has(code);
  }

  get(code: string) {
    return this.links.get(code);
  }

  list(): LinkRecord[] {
    return [...this.links.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  create(code: string, url: string, expiresAt: string | null = null): LinkRecord {
    const record: LinkRecord = {
      code,
      url,
      clicks: 0,
      createdAt: new Date().toISOString(),
      lastClickedAt: null,
      expiresAt,
      daily: {},
    };
    this.links.set(code, record);
    this.scheduleSave();
    return record;
  }

  click(code: string): LinkRecord | undefined {
    const r = this.links.get(code);
    if (!r || isExpired(r)) return r; // expired links are returned but not counted
    const now = Date.now();
    r.clicks += 1;
    r.lastClickedAt = new Date(now).toISOString();
    const today = dayKey(now);
    r.daily[today] = (r.daily[today] ?? 0) + 1;
    // drop days older than KEEP_DAYS (ISO dates compare correctly as strings)
    const oldest = dayKey(now - (KEEP_DAYS - 1) * DAY_MS);
    for (const day of Object.keys(r.daily)) if (day < oldest) delete r.daily[day];
    this.scheduleSave();
    return r;
  }

  /** Point an existing link at a new URL. Clicks and history are kept. */
  update(code: string, url: string): LinkRecord | undefined {
    const r = this.links.get(code);
    if (!r) return undefined;
    r.url = url;
    this.scheduleSave();
    return r;
  }

  delete(code: string): boolean {
    const ok = this.links.delete(code);
    if (ok) this.scheduleSave();
    return ok;
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.list(), null, 2));
    renameSync(tmp, this.file);
  }

  private scheduleSave() {
    if (this.timer) return;
    this.timer = setTimeout(() => this.flush(), 200);
  }
}
