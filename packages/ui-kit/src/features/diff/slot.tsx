import { lazy } from "solid-js";
import { Deferred } from "../../components/Deferred";
import type { FeatureSlots } from "../context";

const DiffView = lazy(() => import("./DiffView"), { export: "DiffView" });

/** Drop-in for `FeatureSlots.renderDiff`; the viewer loads the first time a diff is opened. */
export const renderDiffSlot: FeatureSlots["renderDiff"] = (p) => (
  <Deferred>
    <DiffView session={p.session} hostId={p.hostId} prId={p.prId} refreshTick={p.refreshTick} />
  </Deferred>
);
