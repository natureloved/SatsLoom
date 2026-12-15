import React from "react";
import { Logo } from "./Logo";
import { ThemeToggle, useTheme } from "./ThemeProvider";

/**
 * Warm v5 landing (10 Dec 2026): uncrowded homepage. Only the quiet nav
 * (One-bead logo, plain demo-store link, circled theme toggle — header
 * variant A, 15 Dec 2026), a thin 3px woven thread hairline under it, hero + pay-it-for-real
 * hero + pay-it-for-real checkout, two ways to pay, how it works, point of
 * sale / payment links, and a footer. The merchant console rail, vault +
 * payouts table, recent invoices and the dark lab band live in the console
 * and under #lab — not on the landing page.
 *
 * Settlement order follows the README: Tachi instant transfer first,
 * pay-to-vault second, Lightning honestly third (fixture on this
 * deployment — no LND node configured). Signet only; nothing here can
 * move mainnet funds.
 *
 * The demo checkout card shows the real 5,000-sat demo invoice (example
 * café, $2.50, 15-minute expiry, fee 1 sat, explorer epoch 1977461).
 * The preimage chip is a truncated sample label, not a real hash.
 * "Connect Xverse" / "Connect UniSat" open the real example-store
 * checkout, where the wallet handlers live — this card takes no payment.
 */
export function Landing() {
  const { theme, toggle } = useTheme();
  return (
    <div className="loom landing">
      <a className="skip" href="#landing-main">Skip to content</a>
      <header className="lp-nav">
        <a className="loom-brand" href="#/">
          <Logo size={36} />
          SatsLoom
        </a>
        <nav aria-label="Merchant console">
          <a href="#dashboard">Dashboard</a>
          <a href="#invoices">Invoices</a>
          <a href="#links">Payment links</a>
          <a href="#payouts">Payouts</a>
        </nav>
        <span className="lp-signet-pill">
          <span className="lp-dot" aria-hidden="true" />
          Signet · no mainnet funds
        </span>
        <a className="lp-nav-demo" href="#dashboard">
          <span className="lp-cta-full">Open demo store</span>
          <span className="lp-cta-short">Demo store</span>
          <span className="lp-nav-demo-arrow" aria-hidden="true">→</span>
        </a>
        <ThemeToggle theme={theme} onToggle={toggle} />
      </header>
      <span className="lp-thread-top" aria-hidden="true" />
      <main id="landing-main">
        <div className="lp-hero-grid">
          <div className="lp-copy">
            <span className="lp-live-pill">
              <span className="lp-dot" aria-hidden="true" />
              Live · Tachi signet · instant settlement
            </span>
            <h1>
              Sats,
              <br />
              woven <em>live.</em>
            </h1>
            <p>
              A merchant invoice, settled in seconds on the Tachi ledger — an owner-signed transfer to your
              x-only key, no block confirmation, no quorum cosign.
            </p>
            <div className="lp-actions">
              <a className="lp-cta" href="/example-store.html">Pay it for real →</a>
              <a className="lp-secondary" href="#dashboard">Create invoice</a>
            </div>
            <div className="lp-proof" aria-label="Proof from the demo payment">
              <span>
                instant <b>Tachi transfer · seconds</b>
              </span>
              <span>
                explorer <b>epoch 1977461</b>
              </span>
              <span>
                preimage <b>sha256 ✓</b>
              </span>
              <span>
                fee <b>1 sat</b>
              </span>
            </div>
          </div>
          <section className="lp-demo" aria-label="Demo checkout">
            <div className="lp-demo-head">
              <h2>Pay it for real — 5,000 sats</h2>
              <span className="lp-demo-tag">Signet</span>
            </div>
            <p>
              Example café · $2.50 · expires in 14:32 · send <b>exactly</b> 5,000 sats
            </p>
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
            <p>
              Pay from your own signet wallet — Xverse or UniSat — or the manual address. Off-amount
              deposits are not credited.
            </p>
            <div className="lp-demo-actions">
              <a className="lp-cta" href="/example-store.html">Connect Xverse</a>
              <a className="mc-secondary" href="/example-store.html">Connect UniSat</a>
            </div>
          </section>
        </div>
        <span className="lp-divider" aria-hidden="true" />
        <section className="lp-ways" aria-label="Two ways to pay">
          <h2>Two ways to pay. One vault.</h2>
          <p>Instant Tachi transfer, or exact L1 BTC to the vault address. Lightning is a second option, under #lab.</p>
          <div className="lp-ways-grid">
            <article className="lp-way-card">
              <span className="lp-demo-tag">Live · instant</span>
              <h3>Tachi transfer</h3>
              <p>
                Owner-signed, to your x-only key. Commits in seconds. One 50,000-sat top-up funds payments
                until it runs out.
              </p>
            </article>
            <article className="lp-way-card">
              <span className="lp-demo-tag">Live · pay-to-vault</span>
              <h3>L1 BTC deposit</h3>
              <p>
                Send exact L1 BTC. The API watches, registers it as a VTXO, and marks the invoice paid.
              </p>
            </article>
            <article className="lp-way-card">
              <span className="lp-tag-warn">Second option</span>
              <h3>Lightning</h3>
              <p>
                Real BOLT11, credited only on a valid preimage. Fixture on this deployment — not the
                settlement story here.
              </p>
            </article>
          </div>
        </section>
        <section className="lp-steps" aria-label="How it works">
          <h2>How it works</h2>
          <div className="lp-steps-grid">
            <article className="lp-step-card">
              <span className="lp-step-num" aria-hidden="true">1</span>
              <div>
                <h3>Issue an invoice</h3>
                <p>Sats, USD or NGN — converted once, rate locked. You get a link and a QR.</p>
              </div>
            </article>
            <article className="lp-step-card">
              <span className="lp-step-num" aria-hidden="true">2</span>
              <div>
                <h3>Customer pays</h3>
                <p>Instant transfer, or exact L1 BTC. Status updates live; a paid invoice shows a receipt.</p>
              </div>
            </article>
            <article className="lp-step-card">
              <span className="lp-step-num" aria-hidden="true">3</span>
              <div>
                <h3>Sats land in your vault</h3>
                <p>You hold the key. Refund, pay out, or spend it yourself.</p>
              </div>
            </article>
          </div>
        </section>
        <section className="lp-tools" aria-label="Ways to charge">
          <article className="lp-tool-card">
            <div className="lp-tool-head">
              <h3>Point of sale</h3>
              <span className="lp-demo-tag">Counter</span>
            </div>
            <p>A keypad that shows a QR on the till.</p>
            <a className="lp-cta" href="#pos">Open point of sale →</a>
          </article>
          <article className="lp-tool-card">
            <div className="lp-tool-head">
              <h3>Payment links</h3>
              <span className="lp-demo-tag">Share</span>
            </div>
            <p>A fixed price, or an amount the customer types.</p>
            <a className="mc-secondary" href="#links">Create a payment link →</a>
          </article>
        </section>
      </main>
      <footer className="lp-footer">
        <span>SatsLoom · Bitcoin signet · nothing here can move mainnet funds</span>
        <span>
          <a href="#dashboard">Merchant console →</a>
          {" · "}
          <a href="#lab">Lab →</a>
        </span>
      </footer>
    </div>
  );
}
