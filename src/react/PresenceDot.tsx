import type { CSSProperties, HTMLAttributes } from "react";

import type { PresenceStatus } from "../core";

export type PresenceDotSize = "sm" | "md" | "lg";

export interface PresenceDotProps extends HTMLAttributes<HTMLSpanElement> {
  /** Presence status (`"online" | "away" | "offline"`). */
  status: PresenceStatus;
  /** Show a compact mobile indicator when active on a phone. Default: `false`. */
  mobile?: boolean;
  /** Size preset (`"sm" | "md" | "lg"`). Default: `"md"`. */
  size?: PresenceDotSize;
  /** Optional accessible label override. */
  label?: string;
}

const SIZE_PX: Record<PresenceDotSize, number> = {
  sm: 8,
  md: 10,
  lg: 12,
};

const STATUS_COLOR: Record<PresenceStatus, string> = {
  online: "#10b981",
  away: "#f59e0b",
  offline: "#9ca3af",
};

const STATUS_LABEL: Record<PresenceStatus, string> = {
  online: "Online",
  away: "Away",
  offline: "Offline",
};

/**
 * Zero-dependency accessible presence status indicator (`online`, `away`,
 * `offline`, plus optional mobile icon).
 */
export function PresenceDot({
  status,
  mobile = false,
  size = "md",
  label,
  style,
  ...rest
}: PresenceDotProps) {
  const px = SIZE_PX[size];
  const color = STATUS_COLOR[status];
  const ariaLabel =
    label ??
    (mobile && status !== "offline"
      ? `${STATUS_LABEL[status]} on mobile`
      : STATUS_LABEL[status]);

  if (mobile && status !== "offline") {
    const mobileStyle: CSSProperties = {
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      color,
      lineHeight: 0,
      ...style,
    };
    return (
      <span
        role="status"
        aria-label={ariaLabel}
        title={ariaLabel}
        data-status={status}
        data-mobile="true"
        style={mobileStyle}
        {...rest}
      >
        <svg
          aria-hidden="true"
          width={px + 2}
          height={px + 4}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <rect width="14" height="20" x="5" y="2" rx="2" ry="2" />
          <path d="M12 18h.01" />
        </svg>
      </span>
    );
  }

  const dotStyle: CSSProperties = {
    display: "inline-block",
    width: px,
    height: px,
    borderRadius: "9999px",
    backgroundColor: color,
    flexShrink: 0,
    ...style,
  };

  return (
    <span
      role="status"
      aria-label={ariaLabel}
      title={ariaLabel}
      data-status={status}
      data-mobile="false"
      style={dotStyle}
      {...rest}
    />
  );
}
