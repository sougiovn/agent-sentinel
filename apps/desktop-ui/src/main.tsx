import { render } from "@solidjs/web";
import "./index.css";
import { App } from "./App";
import { initLocalDaemon } from "./lib/api";

const root = document.getElementById("root");
if (root) {
  initLocalDaemon().then((error) => {
    if (error) {
      root.innerHTML = "";
      const box = document.createElement("div");
      box.className = "p-8 font-mono text-sm text-foreground whitespace-pre-wrap";
      box.textContent = `Agent Sentinel could not connect to its daemon.\n\n${error}`;
      root.appendChild(box);
      return;
    }
    render(() => <App />, root);
  });
}
