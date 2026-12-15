import React, { useId, useLayoutEffect, useRef, useState } from "react";

/**
 * Paid receipt motion, Option A (picked 15 Dec 2026): amber beads rain
 * down faint sage guide threads, funnel into the vault slot with a
 * squash, the vault fills amber, the slot seals into the One bead, a
 * sage ring pulses and the check draws in the vault door. Paid and the
 * amount rise in from RECEIPT_PAID_AT_MS (the rise itself is CSS in
 * loom.css, keyed off the playing state reported through
 * onPlayingChange).
 *
 * Hand-rolled SVG plus a small seekable timeline: receiptVaultFrameAt
 * is a pure function of time, and the component applies frames with
 * transform/opacity (and SVG geometry) only. One shot, about 2.85s,
 * then fully calm — no idle loop.
 *
 * The static render is the settled final frame (vault filled and
 * sealed, check drawn). The animation only takes over in a layout
 * effect, before first paint, and only when motion is welcome: with
 * prefers-reduced-motion, a hidden tab, or the receipt off-screen it
 * stays settled, and if the tab hides or the receipt scrolls away
 * mid-play it jumps straight to the settled frame.
 */

export const RECEIPT_MOTION_MS = 2850;
export const RECEIPT_PAID_AT_MS = 1850;
export const RECEIPT_BEAD_COUNT = 16;

const clamp = (v: number, a = 0, b = 1) => Math.max(a, Math.min(b, v));
const seg = (t: number, a: number, b: number) => clamp((t - a) / (b - a));
const lerp = (a: number, b: number, p: number) => a + (b - a) * p;
const eOut = (p: number) => 1 - Math.pow(1 - p, 3);
const eIn = (p: number) => p * p;
const eIO = (p: number) => (p < 0.5 ? 2 * p * p : 1 - Math.pow(-2 * p + 2, 2) / 2);
const back = (p: number) => {
  const c = 1.70158;
  return 1 + (c + 1) * Math.pow(p - 1, 3) + c * Math.pow(p - 1, 2);
};

/** Check path M148 151 L157 160 L174 140, measured once. */
export const RECEIPT_CHECK_LENGTH = Math.hypot(157 - 148, 160 - 151) + Math.hypot(174 - 157, 140 - 160);

export type ReceiptBeadSpec = { r: number; x0: number; start: number; dur: number; land: number };

export function receiptBeadSpec(i: number): ReceiptBeadSpec {
  const start = 120 + i * 72;
  const dur = 560 + ((i * 29) % 140);
  return { r: 6.5 + ((i * 37) % 5), x0: 88 + ((i * 53) % 144), start, dur, land: start + dur };
}

export type ReceiptVaultFrame = {
  guidesOpacity: number;
  beads: { x: number; y: number; scaleX: number; scaleY: number; opacity: number }[];
  fillY: number;
  fillOpacity: number;
  glowOpacity: number;
  slotX: number;
  slotWidth: number;
  sealScale: number;
  sealOpacity: number;
  checkOpacity: number;
  checkDashOffset: number;
  pulseR: number;
  pulseOpacity: number;
  sparks: { r: number; opacity: number }[];
};

/** Pure seekable timeline: the whole scene as a function of t (ms). */
export function receiptVaultFrameAt(t: number): ReceiptVaultFrame {
  const beads = Array.from({ length: RECEIPT_BEAD_COUNT }, (_, i) => {
    const b = receiptBeadSpec(i);
    const p = seg(t, b.start, b.land);
    const squash = p > 0.94 ? 1 - 0.5 * seg(p, 0.94, 1) : 1;
    return {
      x: lerp(b.x0, 160, eIO(p) * 0.92),
      y: lerp(-14, 110, eIn(p)),
      scaleX: Math.min(1.25, 1 / Math.sqrt(squash)),
      scaleY: squash,
      opacity: p >= 1 ? 0 : seg(t, b.start, b.start + 90),
    };
  });
  const fillP = eOut(seg(t, 650, 1900));
  const slotQ = seg(t, 1920, 2120);
  const slotWidth = 64 * (1 - slotQ) + 14 * slotQ;
  const checkP = seg(t, 2080, 2440);
  const pulseP = seg(t, 2140, 2800);
  return {
    guidesOpacity: 0.22 * (1 - seg(t, 1750, 2200)),
    beads,
    fillY: 188 - 48 * fillP,
    fillOpacity: 0.25 + 0.55 * fillP,
    glowOpacity: 0.35 * Math.sin(Math.PI * seg(t, 400, 2000)),
    slotX: 160 - slotWidth / 2,
    slotWidth,
    sealScale: Math.max(0, back(seg(t, 1920, 2260))),
    sealOpacity: seg(t, 1980, 2120),
    checkOpacity: checkP > 0 ? 1 : 0,
    checkDashOffset: RECEIPT_CHECK_LENGTH * (1 - eOut(checkP)),
    pulseR: 52 + 46 * eOut(pulseP),
    pulseOpacity: pulseP <= 0 || pulseP >= 1 ? 0 : 0.55 * (1 - pulseP),
    sparks: Array.from({ length: 6 }, (_, i) => {
      const q = seg(t, 700 + i * 180, 1300 + i * 180);
      return { r: 8 + 22 * eOut(q), opacity: q > 0 && q < 1 ? 0.5 * (1 - q) : 0 };
    }),
  };
}

function Bead({ r, beadRef }: { r: number; beadRef?: (node: SVGGElement | null) => void }) {
  return (
    <g ref={beadRef} className="rv-bead" opacity={0} transform="translate(160 110)">
      <circle r={r} className="rv-bead-body" />
      <circle r={r * 0.34} cx={-r * 0.3} cy={-r * 0.32} className="rv-bead-shine" />
      <circle r={r * 0.2} className="rv-bead-core" />
    </g>
  );
}

export function ReceiptVaultMotion({
  play = true,
  onPlayingChange,
}: {
  /** False renders the settled frame only (for example a refund). */
  play?: boolean;
  onPlayingChange?: (playing: boolean) => void;
}) {
  const [phase, setPhase] = useState<"settled" | "playing">("settled");
  const wrapRef = useRef<HTMLDivElement>(null);
  const guideRefs = useRef<(SVGLineElement | null)[]>([]);
  const beadRefs = useRef<(SVGGElement | null)[]>([]);
  const sparkRefs = useRef<(SVGCircleElement | null)[]>([]);
  const fillRef = useRef<SVGRectElement>(null);
  const slotRef = useRef<SVGRectElement>(null);
  const glowRef = useRef<SVGEllipseElement>(null);
  const sealRef = useRef<SVGGElement>(null);
  const checkRef = useRef<SVGPathElement>(null);
  const pulseRef = useRef<SVGCircleElement>(null);
  const clipId = `rv-clip-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  const playingChangeRef = useRef(onPlayingChange);
  playingChangeRef.current = onPlayingChange;

  useLayoutEffect(() => {
    const node = wrapRef.current;
    if (!node || !play) return;
    const seek = (t: number) => {
      const f = receiptVaultFrameAt(t);
      guideRefs.current.forEach((g) => g?.setAttribute("opacity", String(f.guidesOpacity)));
      beadRefs.current.forEach((g, i) => {
        const b = f.beads[i];
        if (!g || !b) return;
        g.setAttribute("transform", `translate(${b.x} ${b.y}) scale(${b.scaleX} ${b.scaleY})`);
        g.setAttribute("opacity", String(b.opacity));
      });
      sparkRefs.current.forEach((s, i) => {
        const spark = f.sparks[i];
        if (!s || !spark) return;
        s.setAttribute("r", String(spark.r));
        s.setAttribute("opacity", String(spark.opacity));
      });
      fillRef.current?.setAttribute("y", String(f.fillY));
      fillRef.current?.setAttribute("opacity", String(f.fillOpacity));
      glowRef.current?.setAttribute("opacity", String(f.glowOpacity));
      slotRef.current?.setAttribute("x", String(f.slotX));
      slotRef.current?.setAttribute("width", String(f.slotWidth));
      sealRef.current?.setAttribute("transform", `translate(160 109) scale(${f.sealScale})`);
      sealRef.current?.setAttribute("opacity", String(f.sealOpacity));
      if (checkRef.current) {
        checkRef.current.setAttribute("opacity", String(f.checkOpacity));
        checkRef.current.style.strokeDashoffset = String(f.checkDashOffset);
      }
      pulseRef.current?.setAttribute("r", String(f.pulseR));
      pulseRef.current?.setAttribute("opacity", String(f.pulseOpacity));
    };

    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const rect = node.getBoundingClientRect();
    const offScreen =
      rect.bottom <= 0 || rect.top >= window.innerHeight || rect.right <= 0 || rect.left >= window.innerWidth;
    if (reduced || document.hidden || offScreen) {
      seek(RECEIPT_MOTION_MS);
      return;
    }

    let raf = 0;
    let done = false;
    const settle = () => {
      if (done) return;
      done = true;
      cancelAnimationFrame(raf);
      seek(RECEIPT_MOTION_MS);
      setPhase("settled");
      playingChangeRef.current?.(false);
    };
    const onVisibility = () => {
      if (document.hidden) settle();
    };
    const observer =
      typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(
            (entries) => {
              if (entries.some((entry) => !entry.isIntersecting)) settle();
            },
            { threshold: 0 },
          )
        : null;

    setPhase("playing");
    playingChangeRef.current?.(true);
    seek(0);
    const start = performance.now();
    const tick = (now: number) => {
      const t = now - start;
      if (t >= RECEIPT_MOTION_MS) {
        settle();
        return;
      }
      seek(t);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    document.addEventListener("visibilitychange", onVisibility);
    observer?.observe(node);
    return () => {
      done = true;
      cancelAnimationFrame(raf);
      document.removeEventListener("visibilitychange", onVisibility);
      observer?.disconnect();
    };
  }, [play]);

  const settled = receiptVaultFrameAt(RECEIPT_MOTION_MS);
  return (
    <div ref={wrapRef} className="co-bead-rain" aria-hidden="true" data-receipt-motion={phase}>
      <svg className="rv-scene" viewBox="0 0 320 204" focusable="false">
        {[0, 1, 2, 3, 4].map((i) => (
          <line
            key={i}
            ref={(node) => {
              guideRefs.current[i] = node;
            }}
            className="rv-guide"
            x1={92 + i * 34}
            y1={2}
            x2={160}
            y2={110}
            opacity={settled.guidesOpacity}
          />
        ))}
        <circle
          ref={pulseRef}
          className="rv-pulse"
          cx={160}
          cy={150}
          r={settled.pulseR}
          opacity={settled.pulseOpacity}
        />
        <rect className="rv-vault-body" x={92} y={112} width={136} height={76} rx={16} />
        <rect className="rv-vault-inner" x={99} y={119} width={122} height={62} rx={11} />
        <clipPath id={clipId}>
          <rect x={96} y={116} width={128} height={68} rx={13} />
        </clipPath>
        <rect
          ref={fillRef}
          className="rv-fill"
          x={96}
          y={settled.fillY}
          width={128}
          height={68}
          opacity={settled.fillOpacity}
          clipPath={`url(#${clipId})`}
        />
        <rect
          ref={slotRef}
          className="rv-slot"
          x={settled.slotX}
          y={103}
          width={settled.slotWidth}
          height={13}
          rx={6.5}
        />
        <rect className="rv-base" x={84} y={188} width={152} height={7} rx={3.5} />
        {[108, 212].map((x) => (
          <line key={x} className="rv-rail" x1={x} y1={122} x2={x} y2={180} />
        ))}
        <circle className="rv-door" cx={160} cy={150} r={26} />
        <ellipse ref={glowRef} className="rv-glow" cx={160} cy={110} rx={44} ry={9} opacity={0} />
        <path
          ref={checkRef}
          className="rv-check"
          d="M148 151 L157 160 L174 140"
          opacity={settled.checkOpacity}
          style={{ strokeDasharray: RECEIPT_CHECK_LENGTH, strokeDashoffset: settled.checkDashOffset }}
        />
        <g
          ref={sealRef}
          className="rv-bead rv-seal"
          opacity={settled.sealOpacity}
          transform={`translate(160 109) scale(${settled.sealScale})`}
        >
          <circle r={11} className="rv-bead-body" />
          <circle r={11 * 0.34} cx={-11 * 0.3} cy={-11 * 0.32} className="rv-bead-shine" />
          <circle r={11 * 0.2} className="rv-bead-core" />
        </g>
        {Array.from({ length: RECEIPT_BEAD_COUNT }, (_, i) => (
          <Bead
            key={i}
            r={receiptBeadSpec(i).r}
            beadRef={(node) => {
              beadRefs.current[i] = node;
            }}
          />
        ))}
        {Array.from({ length: 6 }, (_, i) => (
          <circle
            key={i}
            ref={(node) => {
              sparkRefs.current[i] = node;
            }}
            className="rv-spark"
            cx={160}
            cy={110}
            r={8}
            opacity={0}
          />
        ))}
      </svg>
    </div>
  );
}
