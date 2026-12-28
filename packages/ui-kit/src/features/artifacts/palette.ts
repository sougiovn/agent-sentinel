import { useNavigation } from "../../app/navigation";
import { useDaemon } from "../../daemon/context";
import { isLocalHost } from "../../daemon/hosts";
import { usePaletteCommands } from "../palette/commands";
import { artifactHash, artifactKindLabel, formatArtifactSize } from "./meta";

/** Recent artifacts across all connected hosts in the command palette. */
export function useArtifactsPaletteCommands(): void {
  const daemon = useDaemon();
  const nav = useNavigation();
  usePaletteCommands(() =>
    [...daemon.allArtifacts()]
      .sort((a, b) => (b.created_at ?? 0) - (a.created_at ?? 0))
      .slice(0, 12)
      .map((a) => {
        const hostTag = isLocalHost(a.hostId) ? "" : `${a.hostName} · `;
        return {
          id: `artifact:${a.hostId}:${a.id}`,
          group: "Artifacts",
          title: a.title || a.id,
          subtitle: `${hostTag}${artifactKindLabel(a.kind)} · ${a.agent} · ${formatArtifactSize(a.size_bytes)}`,
          badge: artifactKindLabel(a.kind),
          keywords: `artifact ${a.kind} ${a.agent} ${a.session_title ?? ""} ${a.room_title ?? ""} ${a.id} ${a.hostName}`,
          run: () => nav.open(artifactHash(a.id, a.hostId)),
        };
      }),
  );
}
