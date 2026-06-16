import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./App.css";
import { hydrateSettings, subscribePersisted } from "./store/persistence";

/*
 * Boot sequence:
 * 1. Pull UI settings off disk so gridCols/sidebar/filmstrip hydrate BEFORE
 *    first paint - otherwise we flash the defaults then snap to the stored
 *    values, which looks broken.
 * 2. Wire the persistence subscriber so subsequent changes write back.
 * 3. Hand the persisted roots list to App so it can kick off load_library
 *    per-root on mount.
 *
 * hydrateSettings swallows IO errors internally and returns [] on failure;
 * this bootstrap never actually rejects. The .catch is a belt-and-braces
 * guard for truly unexpected issues (e.g. the subscribe call itself throwing).
 */
const mount = (initialRoots: string[]) => {
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <App initialRoots={initialRoots} />
    </React.StrictMode>,
  );
};

hydrateSettings()
  .then((persistedRoots) => {
    subscribePersisted();
    mount(persistedRoots);
  })
  .catch((err) => {
    console.error("bootstrap failed, starting with empty state:", err);
    mount([]);
  });
