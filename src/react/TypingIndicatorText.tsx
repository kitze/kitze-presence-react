import type { HTMLAttributes, ReactNode } from "react";

import { formatTypingIndicatorText, type TypingEntry } from "../core";

export interface TypingIndicatorTextProps
  extends Omit<HTMLAttributes<HTMLSpanElement>, "children"> {
  /** Active typers to format. */
  typers: readonly Pick<TypingEntry, "userId" | "userName">[];
  /** Maximum names listed before collapsing to "and N others". Default: `3`. */
  maxNames?: number;
  /** Fallback name when `userName` is missing. Default: `"Someone"`. */
  fallbackName?: string;
  /** Optional placeholder rendered when nobody is typing. Default: `null`. */
  empty?: ReactNode;
}

/**
 * Accessible live-region typing indicator ("Alex is typing...",
 * "Alex and Sam are typing...").
 */
export function TypingIndicatorText({
  typers,
  maxNames = 3,
  fallbackName = "Someone",
  empty = null,
  ...rest
}: TypingIndicatorTextProps) {
  const formatted = formatTypingIndicatorText(typers, {
    maxNames,
    fallbackName,
  });

  if (!formatted) {
    return <>{empty}</>;
  }

  return (
    <span role="status" aria-live="polite" {...rest}>
      {formatted}
    </span>
  );
}
