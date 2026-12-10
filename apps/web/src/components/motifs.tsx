import React from "react";
import { LogoPaths } from "./Logo";

const WARPS = Array.from({ length: 15 }, (_, index) => 48 + index * 62);

/** Wide loom. Threads draw in, then the mark locks at the centre. */
export function LoomHero() {
  return (
    <svg className="loom-hero-art" viewBox="0 0 960 250" role="img" aria-labelledby="loom-hero-title">
      <title id="loom-hero-title">Threads weaving into the SatsLoom mark</title>
      <rect className="loom-beam" x="24" y="22" width="912" height="10" rx="5" />
      <rect className="loom-beam" x="24" y="214" width="912" height="10" rx="5" />
      {WARPS.map((x, index) => (
        <path
          key={x}
          className={index % 2 === 0 ? "loom-warp loom-warp-a" : "loom-warp loom-warp-b"}
          style={{ animationDelay: `${index * 26}ms` }}
          d={`M${x} 32 V214`}
        />
      ))}
      {[78, 112, 146, 180].map((y, index) => (
        <path
          key={y}
          className="loom-weft"
          style={{ animationDelay: `${160 + index * 60}ms` }}
          d={`M36 ${y} H924`}
        />
      ))}
      {WARPS.filter((_, index) => index % 2 === 0).map((x) => (
        <path key={`over-${x}`} className="loom-warp-over" d={`M${x} 32 V214`} />
      ))}
      <rect className="loom-shuttle" x="36" y="136" width="46" height="12" rx="6" />
      <svg className="loom-hero-mark" x="428" y="73" width="104" height="104" viewBox="0 0 64 64" aria-hidden="true">
        <LogoPaths />
      </svg>
    </svg>
  );
}

/** Warm v2 (10 Dec 2026): three strands — customer, loom, vault — in
    terracotta, sage and Bitcoin amber. Purely decorative. */
export function WovenStrands() {
  return (
    <svg className="lp-strands" viewBox="0 0 520 150" role="img" aria-label="Three threads weaving from the customer, through the loom, into the vault">
      <g fill="none" strokeWidth="2">
        <path d="M10 20 C 140 20, 200 75, 260 75 S 400 130, 510 130" stroke="#B9531F" />
        <path d="M10 75 C 140 75, 200 75, 260 75 S 400 75, 510 75" stroke="#5B8A72" />
        <path d="M10 130 C 140 130, 200 75, 260 75 S 400 20, 510 20" stroke="#F7931A" />
      </g>
      <g fontFamily="DM Mono, monospace" fontSize="10" fill="#7A6753">
        <text x="10" y="12">CUSTOMER</text>
        <text x="225" y="68">LOOM</text>
        <text x="430" y="145">VAULT</text>
      </g>
      <circle cx="260" cy="75" r="10" fill="#B9531F" />
      <circle cx="260" cy="75" r="4" fill="#FBF6EF" />
    </svg>
  );
}

export function ThreadEmpty() {
  return (
    <svg className="thread-empty" viewBox="0 0 180 76" aria-hidden="true">
      <path className="te-warp" d="M8 30 H172" />
      <path className="te-warp te-dim" d="M8 46 H172" />
      <path className="te-weft" d="M46 14 V62" />
      <path className="te-weft" d="M90 14 V62" />
      <path className="te-weft" d="M134 14 V62" />
      <path className="te-over" d="M46 30 V46" />
      <path className="te-over" d="M134 30 V46" />
    </svg>
  );
}

export function EmptyNote({ children }: { children: React.ReactNode }) {
  return (
    <div className="loom-empty">
      <ThreadEmpty />
      <p>{children}</p>
    </div>
  );
}

export function WeaveMeter({ paid, waiting }: { paid: number; waiting: number }) {
  const total = paid + waiting;
  const paidPct = total > 0 ? (paid / total) * 100 : 0;
  const waitPct = total > 0 ? (waiting / total) * 100 : 0;
  const label = total > 0
    ? `${Math.round(paidPct)} percent settled, ${Math.round(waitPct)} percent still waiting`
    : "No payments yet";
  return (
    <div className="weave-meter" role="img" aria-label={label}>
      <span className="weave-paid" style={{ width: `${paidPct}%` }} />
      <span className="weave-wait" style={{ width: `${waitPct}%` }} />
    </div>
  );
}

export function SettledKnot() {
  return (
    <svg className="knot" viewBox="0 0 220 140" aria-hidden="true">
      <path className="knot-thread knot-b" d="M18 62 C44 58 56 78 70 92 L96 118" />
      <path className="knot-thread knot-a" d="M78 126 L172 34" />
      <path className="knot-thread knot-over" d="M58 80 L98 120" />
      <path className="knot-thread knot-tail" d="M172 34 C190 46 194 64 178 74" />
    </svg>
  );
}

export function CountdownRing({ remaining, total, label }: { remaining: number; total: number; label: string }) {
  const radius = 16;
  const circumference = 2 * Math.PI * radius;
  const ratio = total > 0 ? Math.max(0, Math.min(1, remaining / total)) : 0;
  return (
    <span className="co-clock" role="timer" aria-label={label}>
      <svg viewBox="0 0 40 40" width="40" height="40" aria-hidden="true">
        <circle className="ring-track" cx="20" cy="20" r={radius} />
        <circle
          className="ring-value"
          cx="20"
          cy="20"
          r={radius}
          strokeDasharray={circumference}
          strokeDashoffset={circumference * (1 - ratio)}
        />
      </svg>
      <span>{label}</span>
    </span>
  );
}
