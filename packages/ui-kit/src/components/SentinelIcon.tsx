import sentinelLogo from "../assets/sentinel.svg";

/** Sentinel's app icon, for things Sentinel did on its own (prompts it sent to an agent). Decorative. */
export function SentinelIcon(props: { class?: string }) {
  return (
    <img
      src={sentinelLogo}
      alt=""
      aria-hidden="true"
      data-sentinel-icon=""
      draggable={false}
      class={["shrink-0 select-none", props.class ?? "h-4 w-4"].join(" ")}
    />
  );
}
