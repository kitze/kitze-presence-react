import type { CSSProperties, HTMLAttributes, ReactNode } from "react";

import { resolveMemberAvatarUrl, type PresenceMember } from "../core";
import { PresenceDot } from "./PresenceDot";

export interface OnlineAvatarPileProps<
  TMember extends PresenceMember = PresenceMember,
> extends Omit<HTMLAttributes<HTMLDivElement>, "children"> {
  /** Active members to render. */
  members: readonly TMember[];
  /** Maximum avatars shown before collapsing into a `+N` badge. Default: `5`. */
  max?: number;
  /** Avatar diameter in pixels. Default: `28`. */
  size?: number;
  /** Show a status dot badge on each default avatar. Default: `true`. */
  showStatusDot?: boolean;
  /** Custom avatar renderer for full design-system control. */
  renderAvatar?: (member: TMember, index: number) => ReactNode;
  /** Custom `+N` overflow badge renderer. */
  renderOverflow?: (remainingCount: number, hiddenMembers: TMember[]) => ReactNode;
  /** Optional click handler on default avatars. */
  onMemberClick?: (member: TMember) => void;
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    return "?";
  }
  if (parts.length === 1) {
    return (parts[0]?.charAt(0) ?? "?").toUpperCase();
  }
  return `${parts[0]?.charAt(0) ?? ""}${parts[parts.length - 1]?.charAt(0) ?? ""}`.toUpperCase();
}

/**
 * Overlapping avatar stack for live online members with `+N` overflow and
 * custom `renderAvatar` support.
 */
export function OnlineAvatarPile<
  TMember extends PresenceMember = PresenceMember,
>({
  members,
  max = 5,
  size = 28,
  showStatusDot = true,
  renderAvatar,
  renderOverflow,
  onMemberClick,
  style,
  "aria-label": ariaLabel,
  ...rest
}: OnlineAvatarPileProps<TMember>) {
  if (members.length === 0) {
    return null;
  }

  const limit = Math.max(0, max);
  const visible = members.slice(0, limit);
  const hidden = members.slice(limit);
  const overlap = Math.round(size * 0.25);

  const rootStyle: CSSProperties = {
    display: "inline-flex",
    alignItems: "center",
    ...style,
  };

  return (
    <div
      role="group"
      aria-label={
        ariaLabel ??
        `${members.length} ${members.length === 1 ? "member" : "members"} online`
      }
      data-count={members.length}
      style={rootStyle}
      {...rest}
    >
      {visible.map((member, index) => {
        const itemStyle: CSSProperties = {
          position: "relative",
          marginLeft: index === 0 ? 0 : -overlap,
          zIndex: visible.length - index,
        };

        if (renderAvatar) {
          return (
            <div key={member.id} style={itemStyle}>
              {renderAvatar(member, index)}
            </div>
          );
        }

        const avatarUrl = resolveMemberAvatarUrl(member);
        const status = member.status ?? "online";
        const avatarBoxStyle: CSSProperties = {
          position: "relative",
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          width: size,
          height: size,
          borderRadius: "9999px",
          overflow: "hidden",
          backgroundColor: "#e4e4e7",
          color: "#18181b",
          fontSize: Math.max(10, Math.round(size * 0.38)),
          fontWeight: 600,
          border: "2px solid #ffffff",
          padding: 0,
          cursor: onMemberClick ? "pointer" : "default",
        };

        const inner = avatarUrl ? (
          <img
            src={avatarUrl}
            alt={member.name}
            width={size}
            height={size}
            style={{ width: "100%", height: "100%", objectFit: "cover" }}
          />
        ) : (
          <span>{getInitials(member.name)}</span>
        );

        return (
          <div key={member.id} style={itemStyle}>
            {onMemberClick ? (
              <button
                type="button"
                title={member.name}
                aria-label={member.name}
                style={avatarBoxStyle}
                onClick={() => onMemberClick(member)}
              >
                {inner}
              </button>
            ) : (
              <span title={member.name} style={avatarBoxStyle}>
                {inner}
              </span>
            )}
            {showStatusDot ? (
              <PresenceDot
                status={status}
                mobile={member.isMobile}
                size="sm"
                style={{
                  position: "absolute",
                  right: -1,
                  bottom: -1,
                  border: "1.5px solid #ffffff",
                }}
              />
            ) : null}
          </div>
        );
      })}

      {hidden.length > 0 ? (
        <div
          style={{
            position: "relative",
            marginLeft: visible.length > 0 ? -overlap : 0,
            zIndex: 0,
          }}
        >
          {renderOverflow ? (
            renderOverflow(hidden.length, hidden)
          ) : (
            <span
              data-overflow-count={hidden.length}
              title={hidden.map((m) => m.name).join(", ")}
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                minWidth: size,
                height: size,
                padding: "0 6px",
                borderRadius: "9999px",
                backgroundColor: "#f4f4f5",
                color: "#3f3f46",
                fontSize: Math.max(10, Math.round(size * 0.36)),
                fontWeight: 600,
                border: "2px solid #ffffff",
              }}
            >
              +{hidden.length}
            </span>
          )}
        </div>
      ) : null}
    </div>
  );
}
