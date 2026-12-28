import React from "react";
import ReactDOM from "react-dom/client";
import { getCurrentWindow } from "@tauri-apps/api/window";
import "./App.css";
import { i18nReady } from "./i18n";
import { initTheme } from "./lib/theme";

initTheme();

function windowLabel(): string {
    try {
        return getCurrentWindow().label;
    } catch {
        return "main"; // plain browser during development
    }
}

// The mini window shares this file but must not load the whole app
const page = windowLabel() === "slave-popup"
    ? import("./pages/slave-popup-page").then((m) => m.SlavePopupPage)
    : import("./App").then((m) => m.default);

// Rendering before the texts are ready would leave memoized components in the fallback language
Promise.all([page, i18nReady.catch(console.error)]).then(([Page]) => {
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
        <React.StrictMode>
            <Page />
        </React.StrictMode>,
    );
});
