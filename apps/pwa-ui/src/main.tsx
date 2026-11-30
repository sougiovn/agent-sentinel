import { render } from "@solidjs/web";
import { SentinelUi } from "@sentinel/ui-kit/features";
import "./index.css";
import { registerServiceWorker } from "./lib/push";
import { APP_BASE, platform } from "./platform";

void registerServiceWorker(APP_BASE);

const root = document.getElementById("root");
if (root) render(() => <SentinelUi platform={platform} />, root);
