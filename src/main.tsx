import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "quill/dist/quill.snow.css";
import "./styles.css";
import { preloadOssSdk } from "./oss";
import { preloadQuill } from "./quill-loader";

preloadOssSdk();
preloadQuill();

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {
      // Offline support is optional; the application remains usable online.
    });
  });
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
