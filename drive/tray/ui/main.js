import { createOfflineManagerApp } from "./app.js";

const app = createOfflineManagerApp({
  doc: document,
  storage: window.localStorage,
});

window.addEventListener("keydown", (ev) => app.handleGlobalKeydown(ev));
window.addEventListener("beforeunload", () => app.destroy());
app.start();
