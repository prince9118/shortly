import { fileURLToPath } from "node:url";
import { createApp } from "./app.ts";
import { LinkStore } from "./store.ts";

const PORT = Number(process.env.PORT ?? 4000);
const BASE_URL = process.env.BASE_URL ?? `http://localhost:${PORT}`;
const DATA_FILE =
  process.env.DATA_FILE ?? fileURLToPath(new URL("../data/links.json", import.meta.url));
const WEB_DIR = fileURLToPath(new URL("../../web", import.meta.url));

const store = new LinkStore(DATA_FILE);
const app = createApp({ store, baseUrl: BASE_URL, webDir: WEB_DIR });

const server = app.listen(PORT, () => {
  console.log(`Shortly running at ${BASE_URL.replace(/\/$/, "")}`);
});

function shutdown() {
  store.flush();
  server.close(() => process.exit(0));
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
