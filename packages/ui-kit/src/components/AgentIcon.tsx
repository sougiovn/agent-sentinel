import { Show } from "solid-js";
import type { AgentKind } from "../daemon/generated/protocol";
import { agentDisplayName } from "../lib/format";
import antigravity from "../assets/agents/antigravity.svg";
import claudeCode from "../assets/agents/claude-code.svg";
import codex from "../assets/agents/codex.svg";
import opencode from "../assets/agents/opencode.svg";

const LOGOS: Record<string, string> = { claude: claudeCode, codex, agy: antigravity, opencode };

export function agentLogo(agent: AgentKind | string): string | null {
  return LOGOS[agent] ?? null;
}

/**
 * The agent's logo; an agent without one gets its first letter in a circle. Decorative by
 * default (the agent's name is next to it); pass `labelled` where the icon stands alone.
 */
export function AgentIcon(props: { agent: AgentKind | string; class?: string; labelled?: boolean }) {
  const name = () => agentDisplayName(props.agent);
  return (
    <Show
      when={agentLogo(props.agent)}
      fallback={
        <span
          data-agent-icon={props.agent}
          role={props.labelled ? "img" : undefined}
          aria-label={props.labelled ? name() : undefined}
          aria-hidden={props.labelled ? undefined : "true"}
          title={props.labelled ? name() : undefined}
          class={[
            "inline-flex shrink-0 items-center justify-center rounded-full border border-border bg-muted font-mono text-[0.6em] font-bold uppercase text-foreground",
            props.class ?? "h-4 w-4",
          ].join(" ")}
        >
          {String(props.agent).slice(0, 1)}
        </span>
      }
    >
      {(src) => (
        <img
          src={src()}
          alt={props.labelled ? name() : ""}
          title={props.labelled ? name() : undefined}
          data-agent-icon={props.agent}
          draggable={false}
          class={[
            "shrink-0 select-none",
            props.agent === "opencode" ? "invert dark:invert-0" : "",
            props.class ?? "h-4 w-4",
          ].join(" ")}
        />
      )}
    </Show>
  );
}
