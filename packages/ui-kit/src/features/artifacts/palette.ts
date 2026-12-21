import { useNavigation } from "../../app/navigation";
import { useDaemon } from "../../daemon/context";
import { usePaletteCommands } from "../palette/commands";
import { artifactHash, artifactKindLabel, formatArtifactSize } from "./meta";

/** Recent artifacts in the command palette; `view:artifacts` already comes from the shell views. */
export function useArtifactsPaletteCommands(): void {
  const daemon = useDaemon();
  const nav = useNavigation();
  usePaletteCommands(() =>
    daemon.state.artifacts.slice(0, 10).map((a) => ({
      id: `artifact:${a.id}`,
      group: "Artifacts",
      title: a.title || a.id,
      subtitle: `${artifactKindLabel(a.kind)} · ${a.agent} · ${formatArtifactSize(a.size_bytes)}`,
      badge: artifactKindLabel(a.kind),
      keywords: `artifact ${a.kind} ${a.agent} ${a.session_title ?? ""} ${a.room_title ?? ""} ${a.id}`,
      run: () => nav.open(artifactHash(a.id)),
    })),
  );
}
