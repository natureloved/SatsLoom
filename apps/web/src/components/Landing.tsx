import React, { useEffect, useRef } from "react";
import { useAuth } from "../lib/auth";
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
 * The checkout card is a labelled preview, not a live invoice: no fake
 * QR and no hard-coded expiry (must-fix, 15 Dec 2026). The main CTA
 * lands on #start, where a first-time merchant picks a receiving key —
 * not the example store, whose first field demands a store key.
 * Xverse is the only connected wallet offered; UniSat cannot be
 * switched to Tachi signet.
 */
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
const easeInOutCubic = (value: number) =>
  value < 0.5 ? 4 * value * value * value : 1 - Math.pow(-2 * value + 2, 3) / 2;

/**
 * Hero entrance, "The thread settles" (15 Dec 2026). The SVG is rendered
 * in its settled state, so no-JS, reduced-motion and hook failures all show
 * the finished design. When motion is allowed, this hook rewinds the two
 * threads and bead, plays the entrance once on the preview timings, then
 * restores the settled state and leaves only the idle glow/dot pulse.
 * Elapsed time is accumulated from frame deltas (capped), so time spent in
 * a hidden tab does not advance the entrance.
 */
function useThreadSettlesMotion() {
  const heroRef = useRef<HTMLDivElement>(null);
  const threadARef = useRef<SVGPathElement>(null);
  const threadBRef = useRef<SVGPathElement>(null);
  const beadRef = useRef<SVGGElement>(null);
  const ringRef = useRef<SVGCircleElement>(null);
  const glowRef = useRef<SVGCircleElement>(null);

  useEffect(() => {
    const hero = heroRef.current;
    const threadA = threadARef.current;
    const threadB = threadBRef.current;
    const bead = beadRef.current;
    const ring = ringRef.current;
    const glow = glowRef.current;
    if (!hero || !threadA || !threadB || !bead || !ring || !glow) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    const updatePaused = () => {
      hero.classList.toggle(
        "is-motion-paused",
        document.hidden || hero.dataset.motionVisible === "false",
      );
    };
    const observer =
      "IntersectionObserver" in window
        ? new IntersectionObserver(
            ([entry]) => {
              hero.dataset.motionVisible = entry.isIntersecting ? "true" : "false";
              updatePaused();
            },
            { threshold: 0.05 },
          )
        : null;
    observer?.observe(hero);
    document.addEventListener("visibilitychange", updatePaused);
    updatePaused();

    const lengthA = threadA.getTotalLength();
    const lengthB = threadB.getTotalLength();
    threadA.style.strokeDasharray = `${lengthA}`;
    threadB.style.strokeDasharray = `${lengthB}`;
    threadA.style.strokeDashoffset = `${lengthA}`;
    threadB.style.strokeDashoffset = `${lengthB}`;
    bead.setAttribute("opacity", "0");
    glow.setAttribute("opacity", "0");

    let frame = 0;
    let last = performance.now();
    let elapsed = 0;
    const duration = 3400;

    const draw = (time: number) => {
      const progressA = easeInOutCubic(clamp((time - 950) / 1350, 0, 1));
      const progressB = easeInOutCubic(clamp((time - 1100) / 1350, 0, 1));
      threadA.style.strokeDashoffset = `${lengthA * (1 - progressA)}`;
      threadB.style.strokeDashoffset = `${lengthB * (1 - progressB)}`;

      const point = threadA.getPointAtLength(Math.max(0.001, progressA) * lengthA);
      let scaleX = 1;
      let scaleY = 1;
      if (progressA > 0.93 && progressA < 1) {
        const squash = Math.sin(((progressA - 0.93) / 0.07) * Math.PI);
        scaleY = 1 - 0.22 * squash;
        scaleX = 1 + 0.16 * squash;
      }
      if (time > 2300 && time < 2750) {
        const squash = Math.sin(((time - 2300) / 450) * Math.PI);
        scaleY = 1 - 0.13 * squash;
        scaleX = 1 + 0.09 * squash;
      }
      bead.setAttribute(
        "transform",
        `translate(${point.x} ${point.y}) scale(${scaleX} ${scaleY})`,
      );
      bead.setAttribute("opacity", progressA <= 0 ? "0" : "1");

      const ringProgress = clamp((time - 2320) / 900, 0, 1);
      ring.setAttribute("cx", `${point.x}`);
      ring.setAttribute("cy", `${point.y}`);
      ring.setAttribute("r", `${10 + ringProgress * 22}`);
      ring.setAttribute(
        "opacity",
        ringProgress > 0 && ringProgress < 1 ? `${(1 - ringProgress) * 0.65}` : "0",
      );

      glow.setAttribute("cx", `${point.x}`);
      glow.setAttribute("cy", `${point.y}`);
      glow.setAttribute(
        "opacity",
        time > 2400 ? `${0.1 + 0.07 * Math.sin((time - 2400) / 650)}` : "0",
      );
    };

    const finish = () => {
      threadA.style.removeProperty("stroke-dasharray");
      threadA.style.removeProperty("stroke-dashoffset");
      threadB.style.removeProperty("stroke-dasharray");
      threadB.style.removeProperty("stroke-dashoffset");
      bead.setAttribute("transform", "translate(330 16)");
      bead.setAttribute("opacity", "1");
      ring.setAttribute("cx", "330");
      ring.setAttribute("cy", "16");
      ring.setAttribute("r", "10");
      ring.setAttribute("opacity", "0");
      glow.setAttribute("cx", "330");
      glow.setAttribute("cy", "16");
      glow.removeAttribute("opacity");
      hero.classList.add("is-thread-settled");
    };

    const tick = (now: number) => {
      const delta = Math.min(now - last, 50);
      last = now;
      if (!document.hidden) elapsed += delta;
      draw(elapsed);
      if (elapsed < duration) {
        frame = requestAnimationFrame(tick);
      } else {
        finish();
      }
    };
    draw(0);
    frame = requestAnimationFrame(tick);

    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      document.removeEventListener("visibilitychange", updatePaused);
    };
  }, []);

  return { heroRef, threadARef, threadBRef, beadRef, ringRef, glowRef };
}

export function Landing() {
  const { theme, toggle } = useTheme();
  const auth = useAuth();
  const motion = useThreadSettlesMotion();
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
        {auth.status === "signed-in"
          ? <a className="lp-nav-signin" href="#dashboard">{auth.store.name}</a>
          : <a className="lp-nav-signin" href="#signin">Sign in</a>}
        <a className="lp-nav-demo" href="#start">
          <span className="lp-cta-full">Start as merchant</span>
          <span className="lp-cta-short">Start</span>
          <span className="lp-nav-demo-arrow" aria-hidden="true">→</span>
        </a>
        <ThemeToggle theme={theme} onToggle={toggle} />
      </header>
      <span className="lp-thread-top" aria-hidden="true" />
      <main id="landing-main">
        <div className="lp-hero-grid" ref={motion.heroRef}>
          <div className="lp-copy">
            <span className="lp-live-pill">
              <span className="lp-dot" aria-hidden="true" />
              Live · Tachi signet · instant settlement
            </span>
            <h1>
              <span className="lp-h1-line">
                <span className="lp-h1-word lp-h1-word-1">Sats,</span>
              </span>
              <span className="lp-h1-line">
                <span className="lp-h1-word lp-h1-word-2">
                  woven <em>live.</em>
                </span>
              </span>
            </h1>
            <svg
              className="lp-thread-settles"
              viewBox="0 0 346 44"
              fill="none"
              aria-hidden="true"
              focusable="false"
            >
              <path
                ref={motion.threadBRef}
                className="lp-thread-settles-sage"
                d="M2 30 C 80 12, 150 40, 225 26 S 315 16, 330 24"
              />
              <path
                ref={motion.threadARef}
                className="lp-thread-settles-terra"
                d="M2 22 C 80 4, 150 32, 225 18 S 315 8, 330 16"
              />
              <circle ref={motion.glowRef} className="lp-thread-settles-glow" cx="330" cy="16" r="17" />
              <circle ref={motion.ringRef} className="lp-thread-settles-ring" cx="330" cy="16" r="10" opacity="0" />
              <g ref={motion.beadRef} className="lp-thread-settles-bead" transform="translate(330 16)">
                <circle className="lp-thread-settles-bead-ring" r="10" />
                <circle className="lp-thread-settles-bead-core" r="6.6" />
                <circle className="lp-thread-settles-bead-dot" r="2.7" />
              </g>
            </svg>
            <p>
              A merchant invoice, settled in seconds on the Tachi ledger to your x-only key — no block
              confirmation, no quorum cosign. Instant pay draws on SatsLoom's demo pool; on-chain pay
              is the customer's own sats.
            </p>
            <div className="lp-actions">
              <a className="lp-cta" href="#start">Start as merchant →</a>
              <a className="lp-secondary" href="#pos">See point of sale</a>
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
          <section className="lp-demo" aria-label="Checkout preview">
            <div className="lp-demo-head">
              <h2>What your customer sees</h2>
              <span className="lp-demo-tag">Preview · Tachi signet</span>
            </div>
            <p>
              Example café · $2.50 · send <b>exactly</b> 5,000 sats
            </p>
            <p className="lp-demo-amount">
              5,000 <small>sats</small>
            </p>
            <p>
              This is a preview, not a live invoice. Create an invoice and your customer gets a
              real checkout link and QR — instant pay from SatsLoom's finite demo pool, or their own
              sats sent to the vault address on <b>Tachi signet</b> (public signet looks the same but will not credit).
            </p>
            <div className="lp-demo-actions">
              <a className="lp-cta" href="#start">Create your first invoice →</a>
            </div>
          </section>
        </div>
        <span className="lp-divider" aria-hidden="true" />
        <section className="lp-ways" aria-label="Two ways to pay">
          <h2>Two ways to pay. One vault.</h2>
          <p>Instant transfer from the demo pool, or exact L1 BTC from the customer's own wallet to your vault address. Lightning is a second option, under #lab.</p>
          <div className="lp-ways-grid">
            <article className="lp-way-card">
              <span className="lp-demo-tag">Live · demo pool</span>
              <h3>Tachi transfer</h3>
              <p>
                SatsLoom's shared demo pool pays your x-only key in seconds — not the customer's
                wallet. The pool is operator-funded, finite and capped per store; when it runs low,
                on-chain pay still works.
              </p>
            </article>
            <article className="lp-way-card">
              <span className="lp-demo-tag">Live · pay-to-vault</span>
              <h3>L1 BTC deposit</h3>
              <p>
                The customer sends exact L1 BTC to your vault address. On your own key you register
                the deposit by signing in the console; on the demo vault SatsLoom registers it. Paid
                appears once it is registered.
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
                <p>Demo-pool instant pay, or exact L1 BTC from their own wallet. Status updates live; a paid invoice shows a receipt.</p>
              </div>
            </article>
            <article className="lp-step-card">
              <span className="lp-step-num" aria-hidden="true">3</span>
              <div>
                <h3>Sats land in your vault</h3>
                <p>On your own vault key, you hold the key: refund, pay out, or spend it yourself, signing on your device. The demo vault is SatsLoom-held signet only.</p>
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
