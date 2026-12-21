const $ = (id) => document.getElementById(id);
const form = $("form");
const urlInput = $("url");
const aliasInput = $("alias");
const submitBtn = $("submit");
const errorEl = $("error");
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

let allLinks = [];
let known = new Set(); // codes already rendered (so only new ones animate in)
let clickMap = new Map(); // code -> clicks (to bump counters that changed)
let firstLoad = true;
let lastSig = ""; // fingerprint of the last data rendered, to skip no-op refreshes
let loadFailed = false;

$("prefix").textContent = `${location.host}/`;

/* ---------- helpers ---------- */
function toast(msg) {
  const t = $("toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove("show"), 1800);
}

async function copy(text, msg = "Copied") {
  try {
    await navigator.clipboard.writeText(text);
    toast(msg);
  } catch {
    toast("Copy failed");
  }
}

function ago(iso) {
  const s = (Date.now() - new Date(iso)) / 1000;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 2592000) return `${Math.floor(s / 86400)}d ago`;
  return new Date(iso).toLocaleDateString();
}

/** "in 3d", "in 5h", "in 12m" until a future time. */
function until(iso) {
  const s = Math.max(0, (new Date(iso) - Date.now()) / 1000);
  if (s < 3600) return `in ${Math.max(1, Math.ceil(s / 60))}m`;
  if (s < 86400) return `in ${Math.round(s / 3600)}h`;
  return `in ${Math.round(s / 86400)}d`;
}

const isExpired = (l) => l.expired || (l.expiresAt && Date.parse(l.expiresAt) <= Date.now());
const bare = (u) => u.replace(/^https?:\/\//, "");
const saved = (l) => Math.max(0, bare(l.url).length - bare(l.shortUrl).length);
const fmt = (n) => n.toLocaleString();
const sleep = (ms) => new Promise((r) => setTimeout(r, reduceMotion ? 0 : ms));

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

/** Count a number up/down to its new value. */
function countTo(node, to) {
  const from = Number(node.dataset.v ?? 0);
  node.dataset.v = to;
  if (reduceMotion || from === to) { node.textContent = fmt(to); return; }
  const start = performance.now(), dur = 700;
  const step = (now) => {
    const t = Math.min(1, (now - start) / dur);
    const e = 1 - Math.pow(1 - t, 3);
    node.textContent = fmt(Math.round(from + (to - from) * e));
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/* ---------- ledger ---------- */
function metaText(meta) {
  const { created, clicked } = meta.dataset;
  meta.textContent = `snipped ${ago(created)}` + (clicked ? ` / last click ${ago(clicked)}` : "");
}
const refreshTimes = () => document.querySelectorAll(".meta").forEach(metaText);

function renderLink(l, i) {
  const s = saved(l);
  const isNew = !known.has(l.code);
  const prev = clickMap.get(l.code);
  const bumped = prev !== undefined && l.clicks > prev;

  const expired = isExpired(l);
  const code = el(
    "div",
    { className: "code" },
    el("a", { href: l.shortUrl, target: "_blank", rel: "noopener" }, bare(l.shortUrl)),
    ...(s > 0 && !expired ? [el("span", { className: "saved" }, `-${s} chars`)] : []),
    ...(l.expiresAt ? [el("span", { className: "exp", title: new Date(l.expiresAt).toLocaleString() }, expired ? "expired" : `expires ${until(l.expiresAt)}`)] : []),
  );
  const dest = el("div", { className: "dest", title: l.url }, l.url);
  const meta = el("div", { className: "meta" });
  meta.dataset.created = l.createdAt;
  if (l.lastClickedAt) meta.dataset.clicked = l.lastClickedAt;
  metaText(meta);

  const count = el("div", { className: `count${bumped ? " bump" : ""}` }, el("strong", {}, fmt(l.clicks)), el("span", {}, l.clicks === 1 ? "click" : "clicks"));
  const graph = sparkline(l.history ?? []);

  const li = el("li", { className: `item${isNew ? " enter" : ""}${expired ? " expired" : ""}` });
  const name = bare(l.shortUrl);
  const del = el("button", {
      type: "button",
      className: "del",
      ariaLabel: `Delete ${name}`,
      onclick: async () => {
        // first click arms the button, second click (within 3s) deletes
        if (!del.classList.contains("arm")) {
          del.classList.add("arm");
          del.textContent = "sure?";
          del.ariaLabel = `Confirm delete ${name}`;
          clearTimeout(del.timer);
          del.timer = setTimeout(disarm, 3000);
          return;
        }
        clearTimeout(del.timer);
        try {
          const res = await fetch(`/api/links/${encodeURIComponent(l.code)}`, { method: "DELETE" });
          if (!res.ok && res.status !== 404) throw new Error();
        } catch {
          toast("Delete failed");
          return;
        }
        known.delete(l.code);
        clickMap.delete(l.code);
        allLinks = allLinks.filter((x) => x.code !== l.code);
        // collapse the row, then refresh numbers
        const h = li.offsetHeight;
        await li.animate(
          [{ height: `${h}px`, opacity: 1, transform: "none" }, { height: 0, opacity: 0, paddingTop: 0, paddingBottom: 0, transform: "translateX(40px)" }],
          { duration: reduceMotion ? 1 : 380, easing: "cubic-bezier(.2,.8,.2,1)", fill: "forwards" },
        ).finished;
        toast("Link deleted");
        load();
      },
    }, "delete");
  const disarm = () => {
    del.classList.remove("arm");
    del.textContent = "delete";
    del.ariaLabel = `Delete ${name}`;
  };
  del.addEventListener("blur", disarm);

  const acts = el(
    "div",
    { className: "acts" },
    el("button", { type: "button", ariaLabel: `Copy ${name}`, onclick: () => copy(l.shortUrl) }, "copy"),
    el("button", { type: "button", ariaLabel: `QR code for ${name}`, onclick: () => showQr(l) }, "qr"),
    el("button", { type: "button", ariaLabel: `Edit destination of ${name}`, onclick: () => editDest(l, li, dest) }, "edit"),
    del,
  );
  li.append(code, dest, meta, el("div", { className: "side" }, graph, count, acts));
  if (isNew) li.style.animationDelay = `${firstLoad ? Math.min(i, 8) * 70 : 0}ms`;
  return li;
}

/** Bar chart of clicks per day, oldest first; today is the last bar. */
function sparkline(days) {
  const NS = "http://www.w3.org/2000/svg";
  const W = 84, H = 28, n = days.length || 1, gap = 2;
  const bw = (W - gap * (n - 1)) / n;
  const max = Math.max(1, ...days);
  const total = days.reduce((a, b) => a + b, 0);
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("class", "spark");
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", `${total} ${total === 1 ? "click" : "clicks"} in the last ${days.length} days`);
  const title = document.createElementNS(NS, "title");
  title.textContent = svg.getAttribute("aria-label");
  svg.append(title);
  days.forEach((v, i) => {
    const h = v ? Math.max(3, (v / max) * H) : 1.5; // empty days show as a thin baseline
    const r = document.createElementNS(NS, "rect");
    r.setAttribute("x", (i * (bw + gap)).toFixed(2));
    r.setAttribute("y", (H - h).toFixed(2));
    r.setAttribute("width", bw.toFixed(2));
    r.setAttribute("height", h.toFixed(2));
    if (v) r.setAttribute("class", i === days.length - 1 ? "on today" : "on");
    svg.append(r);
  });
  return svg;
}

/** Swap a row's destination for an inline form; Enter saves, Esc cancels. */
let editing = null;
function editDest(l, li, dest) {
  if (editing) editing.cancel();
  const input = el("input", { type: "url", value: l.url, required: true, ariaLabel: `New destination for ${bare(l.shortUrl)}` });
  const save = el("button", { type: "submit", className: "mini solid" }, "Save");
  const cancelBtn = el("button", { type: "button", className: "mini line" }, "Cancel");
  const form = el("form", { className: "edit" }, input, save, cancelBtn);

  const close = () => { form.replaceWith(dest); editing = null; };
  const cancel = () => { close(); li.querySelector(".acts button:nth-child(3)")?.focus(); };
  editing = { cancel };
  cancelBtn.onclick = cancel;
  input.addEventListener("keydown", (e) => { if (e.key === "Escape") { e.preventDefault(); cancel(); } });
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const url = input.value.trim();
    if (url === l.url) return cancel();
    save.disabled = true;
    try {
      const res = await fetch(`/api/links/${encodeURIComponent(l.code)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Update failed");
      close();
      toast("Destination updated");
      lastSig = ""; // force a re-render with the new url
      load();
    } catch (err) {
      save.disabled = false;
      toast(err.message);
      input.focus();
    }
  });

  dest.replaceWith(form);
  input.focus();
  input.select();
}

const SORTS = {
  new: (a, b) => b.createdAt.localeCompare(a.createdAt),
  clicks: (a, b) => b.clicks - a.clicks || b.createdAt.localeCompare(a.createdAt),
  az: (a, b) => a.code.localeCompare(b.code, undefined, { sensitivity: "base" }),
};

function renderList() {
  const q = $("search").value.trim().toLowerCase();
  const filtered = q ? allLinks.filter((l) => l.code.toLowerCase().includes(q) || l.url.toLowerCase().includes(q)) : allLinks;
  const links = [...filtered].sort(SORTS[$("sort").value] ?? SORTS.new);
  editing = null; // the rows (and any open edit form) are about to be replaced
  $("list").replaceChildren(...links.map(renderLink));
  for (const l of allLinks) { known.add(l.code); clickMap.set(l.code, l.clicks); }
  firstLoad = false;
  $("empty").textContent = links.length
    ? ""
    : allLinks.length
      ? "// nothing matches that"
      : "// no links yet. paste one above and snip it.";
}

function renderStats({ links, totals }) {
  const savedTotal = links.reduce((n, l) => n + saved(l), 0);
  countTo($("stat-links"), totals.links);
  countTo($("stat-clicks"), totals.clicks);
  countTo($("stat-saved"), savedTotal);
  $("total-links").textContent = fmt(totals.links);
  $("total-clicks").textContent = fmt(totals.clicks);
}

async function load() {
  try {
    const res = await fetch("/api/links");
    if (!res.ok) throw new Error();
    const data = await res.json();
    loadFailed = false;
    const sig = JSON.stringify(data.links.map((l) => [l.code, l.clicks, l.url, l.expired, l.history]));
    if (sig === lastSig) { refreshTimes(); return; } // nothing changed: keep the DOM (and focus) as is
    if (editing) return; // don't wipe out an open edit; the next poll picks up the change
    lastSig = sig;
    allLinks = data.links;
    renderStats(data);
    renderList();
  } catch {
    if (!loadFailed) toast("Could not load links"); // say it once, not on every poll
    loadFailed = true;
    if (firstLoad) $("empty").textContent = "// could not reach the server. retrying...";
  }
}

const search = $("search");
search.addEventListener("input", renderList);
$("sort").addEventListener("change", renderList);

/* ---------- qr code ---------- */
const qrDialog = $("qr");
function showQr(l) {
  const src = `/api/links/${encodeURIComponent(l.code)}/qr`;
  $("qr-img").src = src;
  $("qr-img").alt = `QR code for ${bare(l.shortUrl)}`;
  $("qr-url").textContent = bare(l.shortUrl);
  $("qr-download").href = src;
  $("qr-download").download = `shortly-${l.code}.svg`;
  qrDialog.showModal();
}
$("qr-close").addEventListener("click", () => qrDialog.close());
// click on the backdrop closes it
qrDialog.addEventListener("click", (e) => { if (e.target === qrDialog) qrDialog.close(); });

/* ---------- csv export ---------- */
$("export").addEventListener("click", () => {
  if (!allLinks.length) { toast("Nothing to export"); return; }
  const cell = (v) => {
    const s = String(v ?? "");
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const rows = [
    ["code", "short_url", "url", "clicks", "created_at", "last_clicked_at", "expires_at"],
    ...allLinks.map((l) => [l.code, l.shortUrl, l.url, l.clicks, l.createdAt, l.lastClickedAt, l.expiresAt]),
  ];
  const blob = new Blob([rows.map((r) => r.map(cell).join(",")).join("\r\n")], { type: "text/csv" });
  const a = el("a", { href: URL.createObjectURL(blob), download: `shortly-links-${new Date().toISOString().slice(0, 10)}.csv` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast(`Exported ${allLinks.length} links`);
});
search.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && search.value) { search.value = ""; renderList(); }
});
// "/" jumps to search
document.addEventListener("keydown", (e) => {
  if (e.key !== "/" || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.target.closest("input, textarea, [contenteditable]")) return;
  e.preventDefault();
  search.focus();
});

/* ---------- the snip: scissors cut the long url down to the short one ---------- */
const GLYPHS = "abcdefghijkmnpqrstuvwxyz23456789";
let snipRun = 0;

async function snip(data) {
  const run = ++snipRun;
  const box = $("result"), line = $("snip-line"), head = $("snip-head"), tail = $("snip-tail");
  const sc = $("snip-scissors"), fin = $("snip-final"), label = $("snip-label");
  const short = bare(data.shortUrl);
  const full = bare(data.url);
  box.hidden = false; // visible first, so the line can be measured
  fin.hidden = true;
  line.hidden = false;

  // fit the long url to the box width (~0.62em per monospace glyph)
  const fontPx = parseFloat(getComputedStyle(line).fontSize) || 16;
  const fits = Math.floor(line.clientWidth / (fontPx * 0.62)) - 3;
  const max = Math.max(short.length + 6, Math.min(70, fits));
  const long = full.length > max ? `${full.slice(0, max)}...` : full;
  const cut = Math.min(short.length, long.length);

  label.textContent = "Snipping...";
  $("result-link").href = data.shortUrl;
  $("result-link").textContent = short;
  $("copy-result").onclick = () => copy(data.shortUrl);
  $("qr-result").onclick = () => showQr(data);

  const finish = () => {
    if (run !== snipRun) return;
    line.hidden = true;
    fin.hidden = false;
    label.textContent = `Snipped. ${Math.max(0, full.length - short.length)} characters shorter.`;
  };

  if (reduceMotion || long.length <= cut + 2) return finish();

  head.textContent = long.slice(0, cut);
  tail.textContent = long.slice(cut);
  tail.style.cssText = "";
  sc.style.cssText = "";
  sc.style.opacity = 1;
  await sleep(250);
  if (run !== snipRun) return;

  // scissors travel right -> left to the cut point
  const stop = head.offsetWidth;
  const startX = line.clientWidth - 24;
  sc.classList.add("chomp");
  await sc.animate([{ left: `${startX}px` }, { left: `${stop}px` }], { duration: 1100, easing: "cubic-bezier(.6,0,.3,1)", fill: "forwards" }).finished;
  if (run !== snipRun) return;
  sc.classList.remove("chomp");

  // the tail falls away
  tail.animate(
    [{ transform: "none", opacity: 0.55 }, { transform: "translateY(70px) rotate(9deg)", opacity: 0 }],
    { duration: 650, easing: "cubic-bezier(.5,0,1,.6)", fill: "forwards" },
  );
  sc.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 400, fill: "forwards" });

  // the head scrambles into the short link
  const target = short.padEnd(cut, " ").slice(0, Math.max(cut, short.length));
  const frames = 22;
  for (let f = 0; f <= frames; f++) {
    if (run !== snipRun) return;
    const resolved = Math.floor((f / frames) * target.length);
    head.textContent = target
      .split("")
      .map((c, i) => (i < resolved || c === " " ? c : GLYPHS[Math.floor(Math.random() * GLYPHS.length)]))
      .join("");
    await sleep(28);
  }
  await sleep(350);
  finish();
}

/* ---------- create ---------- */
// clear a stale error as soon as the user edits
for (const input of [urlInput, aliasInput]) input.addEventListener("input", () => { errorEl.hidden = true; });

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  errorEl.hidden = true;
  submitBtn.disabled = true;
  submitBtn.querySelector("span").textContent = "Snipping";
  try {
    const res = await fetch("/api/links", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        url: urlInput.value.trim(),
        alias: aliasInput.value.trim() || undefined,
        expiresIn: $("expires").value,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Something went wrong");

    copy(data.shortUrl, "Short link copied");
    form.reset();
    await load();
    snip(data);
    $("result").scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "center" });
  } catch (err) {
    errorEl.hidden = true;
    errorEl.textContent = err.message;
    void errorEl.offsetWidth; // restart shake animation
    errorEl.hidden = false;
  } finally {
    submitBtn.disabled = false;
    submitBtn.querySelector("span").textContent = "Snip it";
  }
});

/* ---------- marquee strips ---------- */
const LONG_URLS = [
  "https://www.example.com/blog/2026/11/how-to-build-a-url-shortener-with-node?utm_source=newsletter&utm_medium=email&utm_campaign=autumn",
  "https://docs.example.org/guides/getting-started/installation#step-3-configure-your-environment-variables",
  "https://shop.example.com/collections/new-arrivals/products/limited-edition-sneaker?variant=4412093&ref=homepage",
];
const SHORT_DEMOS = ["shortly/k7Qm2x", "shortly/launch", "shortly/docs", "shortly/Xp9aRt", "shortly/menu", "shortly/b3Nw8e", "shortly/promo", "shortly/4gHtZz"];

function fillTrack(id, items, sep) {
  const group = () => items.flatMap((t) => [el("span", {}, t), el("em", {}, sep)]);
  $(id).replaceChildren(...group(), ...group()); // duplicated so the loop is seamless
}
fillTrack("track-a", LONG_URLS, "✂");
fillTrack("track-b", SHORT_DEMOS, "→");

/* ---------- theme ---------- */
// No saved choice means "follow the system". The button switches to the opposite
// of what is showing now and remembers it.
const systemDark = matchMedia("(prefers-color-scheme: dark)");
const ICONS = {
  // shown when the page is light: a moon (go dark)
  light: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>',
  // shown when the page is dark: a sun (go light)
  dark: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
};
const currentTheme = () => document.documentElement.dataset.theme || (systemDark.matches ? "dark" : "light");
function paintThemeButton() {
  const t = currentTheme();
  $("theme-icon").innerHTML = ICONS[t];
  $("theme").ariaLabel = `Switch to ${t === "dark" ? "light" : "dark"} theme`;
}
$("theme").addEventListener("click", () => {
  const next = currentTheme() === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("theme", next); } catch {}
  paintThemeButton();
});
systemDark.addEventListener("change", paintThemeButton);
paintThemeButton();

$("empty").textContent = "// loading...";
load();
// poll for new clicks, but not while the tab is in the background
setInterval(() => { if (!document.hidden) load(); }, 15000);
document.addEventListener("visibilitychange", () => { if (!document.hidden) load(); });
