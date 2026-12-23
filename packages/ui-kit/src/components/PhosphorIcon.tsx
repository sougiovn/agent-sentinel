import pauseFill from "@phosphor-icons/core/assets/fill/pause-fill.svg?raw";
import archive from "@phosphor-icons/core/assets/regular/archive.svg?raw";
import arrowDown from "@phosphor-icons/core/assets/regular/arrow-down.svg?raw";
import arrowLeft from "@phosphor-icons/core/assets/regular/arrow-left.svg?raw";
import arrowRight from "@phosphor-icons/core/assets/regular/arrow-right.svg?raw";
import arrowSquareOut from "@phosphor-icons/core/assets/regular/arrow-square-out.svg?raw";
import arrowUUpLeft from "@phosphor-icons/core/assets/regular/arrow-u-up-left.svg?raw";
import arrowUp from "@phosphor-icons/core/assets/regular/arrow-up.svg?raw";
import arrowsClockwise from "@phosphor-icons/core/assets/regular/arrows-clockwise.svg?raw";
import bell from "@phosphor-icons/core/assets/regular/bell.svg?raw";
import caretDown from "@phosphor-icons/core/assets/regular/caret-down.svg?raw";
import caretLeft from "@phosphor-icons/core/assets/regular/caret-left.svg?raw";
import caretRight from "@phosphor-icons/core/assets/regular/caret-right.svg?raw";
import chatsCircle from "@phosphor-icons/core/assets/regular/chats-circle.svg?raw";
import check from "@phosphor-icons/core/assets/regular/check.svg?raw";
import clock from "@phosphor-icons/core/assets/regular/clock.svg?raw";
import clockCountdown from "@phosphor-icons/core/assets/regular/clock-countdown.svg?raw";
import code from "@phosphor-icons/core/assets/regular/code.svg?raw";
import command from "@phosphor-icons/core/assets/regular/command.svg?raw";
import copy from "@phosphor-icons/core/assets/regular/copy.svg?raw";
import cornersIn from "@phosphor-icons/core/assets/regular/corners-in.svg?raw";
import cornersOut from "@phosphor-icons/core/assets/regular/corners-out.svg?raw";
import desktop from "@phosphor-icons/core/assets/regular/desktop.svg?raw";
import dotsThree from "@phosphor-icons/core/assets/regular/dots-three.svg?raw";
import fastForward from "@phosphor-icons/core/assets/regular/fast-forward.svg?raw";
import file from "@phosphor-icons/core/assets/regular/file.svg?raw";
import folders from "@phosphor-icons/core/assets/regular/folders.svg?raw";
import frameCorners from "@phosphor-icons/core/assets/regular/frame-corners.svg?raw";
import gearSix from "@phosphor-icons/core/assets/regular/gear-six.svg?raw";
import gitBranch from "@phosphor-icons/core/assets/regular/git-branch.svg?raw";
import gitDiff from "@phosphor-icons/core/assets/regular/git-diff.svg?raw";
import gitPullRequest from "@phosphor-icons/core/assets/regular/git-pull-request.svg?raw";
import graph from "@phosphor-icons/core/assets/regular/graph.svg?raw";
import hardDrives from "@phosphor-icons/core/assets/regular/hard-drives.svg?raw";
import image from "@phosphor-icons/core/assets/regular/image.svg?raw";
import kanban from "@phosphor-icons/core/assets/regular/kanban.svg?raw";
import keyboard from "@phosphor-icons/core/assets/regular/keyboard.svg?raw";
import linkBreak from "@phosphor-icons/core/assets/regular/link-break.svg?raw";
import list from "@phosphor-icons/core/assets/regular/list.svg?raw";
import magnifyingGlass from "@phosphor-icons/core/assets/regular/magnifying-glass.svg?raw";
import minus from "@phosphor-icons/core/assets/regular/minus.svg?raw";
import moon from "@phosphor-icons/core/assets/regular/moon.svg?raw";
import pencilSimple from "@phosphor-icons/core/assets/regular/pencil-simple.svg?raw";
import play from "@phosphor-icons/core/assets/regular/play.svg?raw";
import plus from "@phosphor-icons/core/assets/regular/plus.svg?raw";
import puzzlePiece from "@phosphor-icons/core/assets/regular/puzzle-piece.svg?raw";
import question from "@phosphor-icons/core/assets/regular/question.svg?raw";
import robot from "@phosphor-icons/core/assets/regular/robot.svg?raw";
import sealCheck from "@phosphor-icons/core/assets/regular/seal-check.svg?raw";
import sidebarSimple from "@phosphor-icons/core/assets/regular/sidebar-simple.svg?raw";
import slidersHorizontal from "@phosphor-icons/core/assets/regular/sliders-horizontal.svg?raw";
import sparkle from "@phosphor-icons/core/assets/regular/sparkle.svg?raw";
import sun from "@phosphor-icons/core/assets/regular/sun.svg?raw";
import terminalWindow from "@phosphor-icons/core/assets/regular/terminal-window.svg?raw";
import ticket from "@phosphor-icons/core/assets/regular/ticket.svg?raw";
import trash from "@phosphor-icons/core/assets/regular/trash.svg?raw";
import warningCircle from "@phosphor-icons/core/assets/regular/warning-circle.svg?raw";
import wrench from "@phosphor-icons/core/assets/regular/wrench.svg?raw";
import x from "@phosphor-icons/core/assets/regular/x.svg?raw";

/** The Phosphor Regular icons the UI draws, inlined so they inherit `currentColor` and scale. */
const ICONS = {
  archive,
  "arrow-down": arrowDown,
  "arrow-left": arrowLeft,
  "arrow-right": arrowRight,
  "arrow-square-out": arrowSquareOut,
  "arrow-u-up-left": arrowUUpLeft,
  "arrow-up": arrowUp,
  "arrows-clockwise": arrowsClockwise,
  bell,
  "caret-down": caretDown,
  "caret-left": caretLeft,
  "caret-right": caretRight,
  "chats-circle": chatsCircle,
  check,
  clock,
  "clock-countdown": clockCountdown,
  code,
  command,
  copy,
  "corners-in": cornersIn,
  "corners-out": cornersOut,
  desktop,
  "dots-three": dotsThree,
  "fast-forward": fastForward,
  file,
  folders,
  "frame-corners": frameCorners,
  "gear-six": gearSix,
  "git-branch": gitBranch,
  "git-diff": gitDiff,
  "git-pull-request": gitPullRequest,
  graph,
  "hard-drives": hardDrives,
  image,
  kanban,
  keyboard,
  "link-break": linkBreak,
  list,
  "magnifying-glass": magnifyingGlass,
  minus,
  moon,
  "pause-fill": pauseFill,
  "pencil-simple": pencilSimple,
  play,
  plus,
  "puzzle-piece": puzzlePiece,
  question,
  robot,
  "seal-check": sealCheck,
  "sidebar-simple": sidebarSimple,
  "sliders-horizontal": slidersHorizontal,
  sparkle,
  sun,
  "terminal-window": terminalWindow,
  ticket,
  trash,
  "warning-circle": warningCircle,
  wrench,
  x,
} as const;

export type PhosphorIconName = keyof typeof ICONS;

/**
 * A Phosphor Regular icon. The SVG is inlined from `@phosphor-icons/core` so it follows the
 * surrounding text color; the size comes from the `class` (16px by default).
 */
export function PhosphorIcon(props: { name: PhosphorIconName; class?: string; label?: string }) {
  return (
    <span
      data-phosphor-icon={props.name}
      role={props.label ? "img" : undefined}
      aria-label={props.label}
      aria-hidden={props.label ? undefined : "true"}
      class={["inline-flex shrink-0 items-center justify-center", props.class ?? "h-4 w-4"].join(" ")}
      innerHTML={ICONS[props.name]}
    />
  );
}
