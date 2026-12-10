import React from "react";

/**
 * Logo A — "One bead" (chosen 10 Dec 2026, UX Design chat).
 * A single sat is a bead on a thread: terracotta tile, amber thread,
 * sage ring, cream bead, terracotta dot. No Bitcoin "B" anywhere.
 * At 24px and below the thread drops out — tile + bead + dot only.
 */
export function LogoPaths({ detailed = true }: { detailed?: boolean }) {
  return (
    <>
      <rect width="120" height="120" rx="28" fill="#B9531F" />
      {detailed ? (
        <line
          x1="8"
          y1="60"
          x2="112"
          y2="60"
          stroke="#FFB648"
          strokeWidth="4"
          strokeLinecap="round"
        />
      ) : null}
      <circle cx="60" cy="60" r="22" fill="#FBF6EF" />
      <circle cx="60" cy="60" r="22" fill="none" stroke="#5B8A72" strokeWidth="3" />
      <circle cx="60" cy="60" r="7" fill="#B9531F" />
    </>
  );
}

export function Logo({ size = 36, className = "" }: { size?: number; className?: string }) {
  return (
    <svg
      className={`loom-logo ${className}`.trim()}
      width={size}
      height={size}
      viewBox="0 0 120 120"
      role="img"
      aria-label="SatsLoom"
    >
      <LogoPaths detailed={size > 24} />
    </svg>
  );
}
