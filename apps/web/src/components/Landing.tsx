import React from "react";
import { Logo } from "./Logo";
import { LoomHero, WovenStrands } from "./motifs";
import { ThemeToggle, useTheme } from "./ThemeProvider";

/**
 * Warm v2 landing (10 Dec 2026): cream, terracotta actions, Fraunces headline,
 * proof strip and a woven-strand loom. The demo checkout card shows the real
 * 5,000-sat demo invoice (fee 1 sat, settled in ~6 seconds, explorer epoch
 * 1977461); the preimage chip is a truncated sample label, not a real hash.
 */
export function Landing() {
  const { theme, toggle } = useTheme();
  return (
    <div className="loom landing">
      <a className="skip" href="#landing-main">Skip to content</a>
      <div className="lp-hero">
        <header className="lp-bar">
          <a className="loom-brand" href="#/">
            <Logo />
            <span>SatsLoom</span>
          </a>
          <ThemeToggle theme={theme} onToggle={toggle} />
        </header>
        <main id="landing-main">
          <LoomHero />
          <div className="lp-copy">
            <h1>
              Money,
              <br />
              woven <em>live.</em>
            </h1>
            <p>
              A merchant invoice, a Lightning payment, a Tachi vault — woven into one receipt you can check.
              Paid only when the preimage matches. Nothing else counts.
            </p>
            <div className="lp-actions">
              <a className="lp-cta" href="#dashboard">Create invoice →</a>
              <a className="lp-secondary" href="#dashboard">See the proof</a>
            </div>
            <div className="lp-proof" aria-label="Proof from the demo payment">
              <span>
                preimage <b>9f3a…c21e ✓</b> <b>(sample)</b>
              </span>
              <span>
                explorer <b>epoch 1977461</b>
              </span>
              <span>
                fee <b>1 sat</b>
              </span>
              <span>
                settled <b>~6 sec</b>
              </span>
            </div>
            <WovenStrands />
          </div>
          <section className="lp-demo" aria-label="Demo checkout">
            <div className="lp-demo-head">
              <h2>Pay 5,000 sats</h2>
              <span className="lp-demo-tag">Sample invoice</span>
            </div>
            <p>SatsLoom demo payment · fee 1 sat · settled in about 6 seconds in the live demo.</p>
            <svg className="lp-demo-qr" viewBox="0 0 100 100" aria-hidden="true">
              <g fill="#2B2118">
                <rect x="6" y="6" width="24" height="24" />
                <rect x="10" y="10" width="16" height="16" fill="#FFFFFF" />
                <rect x="14" y="14" width="8" height="8" />
                <rect x="70" y="6" width="24" height="24" />
                <rect x="74" y="10" width="16" height="16" fill="#FFFFFF" />
                <rect x="78" y="14" width="8" height="8" />
                <rect x="6" y="70" width="24" height="24" />
                <rect x="10" y="74" width="16" height="16" fill="#FFFFFF" />
                <rect x="14" y="78" width="8" height="8" />
                <rect x="38" y="6" width="8" height="8" />
                <rect x="54" y="14" width="8" height="8" />
                <rect x="38" y="22" width="8" height="8" />
                <rect x="46" y="38" width="8" height="8" />
                <rect x="62" y="38" width="8" height="8" />
                <rect x="38" y="54" width="8" height="8" />
                <rect x="54" y="62" width="8" height="8" />
                <rect x="70" y="54" width="8" height="8" />
                <rect x="86" y="70" width="8" height="8" />
                <rect x="46" y="78" width="8" height="8" />
                <rect x="62" y="86" width="8" height="8" />
              </g>
            </svg>
            <p className="lp-demo-amount">
              5,000 <small>sats</small>
            </p>
            <div className="lp-demo-actions">
              <a className="lp-cta" href="/example-store.html">Try checkout</a>
              <a className="mc-secondary" href="#dashboard">Open the demo store</a>
            </div>
          </section>
        </main>
      </div>
      <section className="lp-steps" aria-label="How a payment settles">
        <p>Issue an invoice</p>
        <span className="lp-thread" aria-hidden="true" />
        <p>Customer pays</p>
        <span className="lp-thread" aria-hidden="true" />
        <p>Sats land in your vault</p>
      </section>
      <section className="lp-tools" aria-label="Ways to charge">
        <a href="#pos">
          <strong>Point of sale</strong>
          <span>Charge at the counter.</span>
        </a>
        <a href="#links">
          <strong>Payment links</strong>
          <span>Share a price.</span>
        </a>
      </section>
      <section className="lp-close">
        <h2>You keep the keys.</h2>
        <a className="lp-cta" href="#dashboard">Open the demo store</a>
      </section>
    </div>
  );
}
