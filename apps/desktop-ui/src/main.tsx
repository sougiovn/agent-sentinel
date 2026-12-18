import { render } from "@solidjs/web";
import { LeashUi } from "@leash/ui-kit/features";
import "./index.css";
import { platform } from "./platform";

const root = document.getElementById("root");
if (root) render(() => <LeashUi platform={platform} />, root);
