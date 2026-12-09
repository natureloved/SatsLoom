import React from "react";
import { Logo } from "./Logo";
import { LoomHero } from "./motifs";
import { ThemeToggle, useTheme } from "./ThemeProvider";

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
            <h1>Instant Bitcoin payments for your store.</h1>
            <p>Issue an invoice. Your customer pays from their wallet. The sats land in your Tachi vault — you keep the keys.</p>
            <div className="lp-actions">
              <a className="lp-cta" href="#dashboard">Open the demo store</a>
              <a className="lp-secondary" href="/example-store.html">Try checkout</a>
            </div>
          </div>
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
