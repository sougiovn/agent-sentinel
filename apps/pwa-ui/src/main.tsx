import { render } from "@solidjs/web";
import "./index.css";
import { SentinelProviders } from "@sentinel/ui-kit/app";
import { App } from "./App";
import { daemon } from "./lib/api";
import { registerServiceWorker } from "./lib/push";
import { platform } from "./platform";

void registerServiceWorker();

const root = document.getElementById("root");
if (root) {
  render(
    () => (
      <SentinelProviders platform={platform} connection={daemon}>
        <App />
      </SentinelProviders>
    ),
    root,
  );
}
