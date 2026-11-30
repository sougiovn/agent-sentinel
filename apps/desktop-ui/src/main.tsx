import { render } from "@solidjs/web";
import { SentinelUi } from "@sentinel/ui-kit/features";
import "./index.css";
import { platform } from "./platform";

const root = document.getElementById("root");
if (root) render(() => <SentinelUi platform={platform} />, root);
