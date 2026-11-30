import type { PendingApproval } from "../../daemon/generated/protocol";

export type ApprovalTone = "allow" | "reject" | "neutral";

export interface ApprovalChoice {
  key: string;
  label: string;
  /** What `resolveApproval` gets; `null` cancels the request, which the agent reads as a denial. */
  optionId: string | null;
  tone: ApprovalTone;
}

/** The daemon sends ACP's option kinds lowercased: `allowonce`, `allowalways`, `rejectonce`, … */
function toneOf(kind: string): ApprovalTone {
  const k = kind.toLowerCase();
  if (k.includes("reject") || k.includes("deny")) return "reject";
  if (k.includes("allow")) return "allow";
  return "neutral";
}

/**
 * The buttons for an approval. The daemon only forwards an option id the agent offered (any
 * other id reaches the agent as a cancellation while the timeline records it as chosen), so
 * there is never a synthetic "Allow". A synthetic "Deny" (`null`) is added only when the agent
 * offered no reject option of its own.
 */
export function approvalChoices(approval: Pick<PendingApproval, "options">): ApprovalChoice[] {
  const offered = approval.options.map<ApprovalChoice>((opt) => ({
    key: `option:${opt.option_id}`,
    label: opt.name,
    optionId: opt.option_id,
    tone: toneOf(opt.kind),
  }));
  if (offered.some((c) => c.tone === "reject")) return offered;
  return [...offered, { key: "cancel", label: "Deny", optionId: null, tone: "reject" }];
}
