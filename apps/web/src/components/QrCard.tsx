import React, { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";

/**
 * QR Option A — woven-frame hero (picked 15 Dec 2026).
 *
 * One shared card for checkout, point of sale and the console issued-link
 * QR. The woven pattern is a ~12px frame only: the QR itself sits on a
 * plain white tile with a full quiet zone (margin 4 modules), so the
 * pattern never runs behind the modules and scanners never fight the
 * decoration. The One-bead mark straddles the top edge of the frame.
 *
 * The canvas is drawn at 2x (576px) and scaled by CSS to the frame, so it
 * stays crisp on retina and shrinks with the container instead of
 * overflowing a 320px viewport.
 */

export function truncateMiddle(value: string, head = 14, tail = 10): string {
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

/**
 * Copy with inline feedback, never a raw alert. Uses the async clipboard
 * where available and falls back to a temporary textarea selection for
 * insecure contexts and older webviews. Returns whether the copy landed.
 */
export async function copyText(
  value: string,
  clipboard: Pick<Clipboard, "writeText"> | undefined =
    typeof navigator !== "undefined" ? navigator.clipboard : undefined,
): Promise<boolean> {
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(value);
      return true;
    } catch {
      // Fall through to the textarea route below.
    }
  }
  if (typeof document === "undefined") return false;
  try {
    const area = document.createElement("textarea");
    area.value = value;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

function OneBead() {
  return (
    <svg className="qr-bead" width="44" height="44" viewBox="0 0 120 120" aria-hidden="true" focusable="false">
      <circle cx="60" cy="60" r="34" fill="#FBF6EF" />
      <circle cx="60" cy="60" r="34" fill="none" stroke="#5B8A72" strokeWidth="5" />
      <circle cx="60" cy="60" r="11" fill="#B9531F" />
    </svg>
  );
}

function CopyIcon() {
  return (
    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true" focusable="false">
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M5 15V5a2 2 0 0 1 2-2h10" />
    </svg>
  );
}

export type QrCardProps = {
  /** Exact string encoded in the QR. */
  payload: string;
  /** Accessible name for the QR canvas, e.g. "Payment QR". */
  label: string;
  /** Stable canvas id where a surface already had one (pay-qr, pos-qr, issue-qr). */
  canvasId?: string;
  /** Short line under the frame, e.g. "Scan to pay". */
  caption?: string;
  /** Value for the copy row (address or link). Omit to hide the row. */
  copyValue?: string;
  /** Display text for the copy row; defaults to a middle-truncated copyValue. */
  copyDisplay?: string;
  /** Accessible name for the copy button, e.g. "Copy payment address". */
  copyLabel?: string;
  /** Status/expiry chips rendered under the copy row. */
  children?: React.ReactNode;
};

export function QrCard({ payload, label, canvasId, caption, copyValue, copyDisplay, copyLabel, children }: QrCardProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !payload) return;
    QRCode.toCanvas(canvas, payload, {
      width: 576,
      margin: 4,
      color: { dark: "#16121C", light: "#FFFFFF" },
    }).catch(() => {});
  }, [payload]);

  useEffect(() => {
    if (!copied && !copyFailed) return;
    const id = window.setTimeout(() => {
      setCopied(false);
      setCopyFailed(false);
    }, 2000);
    return () => window.clearTimeout(id);
  }, [copied, copyFailed]);

  const copy = async () => {
    if (!copyValue) return;
    const ok = await copyText(copyValue);
    setCopied(ok);
    setCopyFailed(!ok);
  };

  return (
    <div className="qr-card">
      <div className="qr-loom">
        <OneBead />
        <div className="qr-tile">
          <canvas ref={canvasRef} id={canvasId} role="img" aria-label={label} />
        </div>
      </div>
      {caption && <p className="qr-caption">{caption}</p>}
      {copyValue && (
        <div className="qr-copy-row">
          <code title={copyValue}>{copyDisplay ?? truncateMiddle(copyValue)}</code>
          <button
            type="button"
            className="qr-copy"
            onClick={copy}
            aria-label={copyLabel ?? "Copy"}
            aria-live="polite"
          >
            <CopyIcon />
            {copied ? "Copied" : copyFailed ? "Copy failed" : "Copy"}
          </button>
        </div>
      )}
      {children && <div className="qr-meta">{children}</div>}
    </div>
  );
}
