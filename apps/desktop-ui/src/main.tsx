import { render } from "@solidjs/web";
import { PlatformProvider } from "@sentinel/ui-kit/platform";
import "./index.css";
import { App } from "./App";
import { initLocalDaemon } from "./lib/api";
import { platform } from "./platform";

const root = document.getElementById("root");
if (root) {
  initLocalDaemon().then(
    () =>
      render(
        () => (
          <PlatformProvider value={platform}>
            <App />
          </PlatformProvider>
        ),
        root,
      ),
    (err: unknown) => {
      root.innerHTML = "";
      const box = document.createElement("div");
      box.className = "p-8 font-mono text-sm text-foreground whitespace-pre-wrap";
      box.textContent = `Agent Sentinel could not connect to its daemon.\n\n${err instanceof Error ? err.message : String(err)}`;
      root.appendChild(box);
    },
  );
}
