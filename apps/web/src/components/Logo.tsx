import React from "react";

/**
 * Placeholder mark: a Bitcoin "B" of woven indigo and orange threads.
 * Swap this component for the final logo file when it arrives.
 */
export function LogoPaths() {
  return (
    <>
      <rect x="1.25" y="1.25" width="61.5" height="61.5" rx="14" fill="#2B1F6B" stroke="#F4EFE6" strokeWidth="2.5" />
      <path
        d="M8 30c14-12 26-6 36 0 8 5 12 8 16 6"
        fill="none"
        stroke="#F7931A"
        strokeWidth="3.4"
        strokeLinecap="round"
      />
      <path
        d="M10 46c16 10 28 6 38-2 8-6 12-6 16-2"
        fill="none"
        stroke="#F7931A"
        strokeWidth="3.4"
        strokeLinecap="round"
      />
      <path
        fill="#F4EFE6"
        fillRule="evenodd"
        d="M22 12h5.4v5.6H36c6.2 0 10.2 3.3 10.2 8.2 0 3.3-1.7 6-4.5 7.3 3.5 1.3 5.8 4.4 5.8 8.2 0 5.4-4.5 9.1-11.2 9.1H27.4V52H22V12zm5.4 9.6v7.4h6.2c2.5 0 4-1.4 4-3.7s-1.5-3.7-4-3.7h-6.2zm0 12.2v8.2h7.6c2.9 0 4.6-1.6 4.6-4.1s-1.7-4.1-4.6-4.1h-7.6z"
      />
      <rect x="14" y="8" width="4.6" height="48" rx="2.2" fill="#F4EFE6" />
      <path d="M12 33h18" stroke="#F7931A" strokeWidth="3.4" strokeLinecap="round" />
      <path d="M30 44h14" stroke="#2B1F6B" strokeWidth="3.2" strokeLinecap="round" />
    </>
  );
}

export function Logo({ size = 36, className = "" }: { size?: number; className?: string }) {
  return (
    <svg
      className={`loom-logo ${className}`.trim()}
      width={size}
      height={size}
      viewBox="0 0 64 64"
      role="img"
      aria-label="SatsLoom"
    >
      <LogoPaths />
    </svg>
  );
}
