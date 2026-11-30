import { render } from "@solidjs/web";
import "./index.css";
import { PlatformProvider } from "@sentinel/ui-kit/platform";
import { App } from "./App";
import { platform } from "./platform";

const root = document.getElementById("root");
if (root) {
  render(
    () => (
      <PlatformProvider value={platform}>
        <App />
      </PlatformProvider>
    ),
    root,
  );
}
