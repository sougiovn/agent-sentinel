import { render } from "@solidjs/web";
import { SentinelProviders } from "@sentinel/ui-kit/app";
import "./index.css";
import { App } from "./App";
import { daemon } from "./lib/api";
import { platform } from "./platform";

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
