import React from "react";
import { ThemeToggle, useTheme } from "./ThemeProvider";

export function Landing() {
  const { theme, toggle } = useTheme();
  return (
    <div className="lp">
      <header className="lp-bar">
        <span className="lp-mark">SATS<b>LOOM</b></span>
        <ThemeToggle theme={theme} onToggle={toggle} />
      </header>
      <main className="lp-main">
        <h1>Instant Bitcoin payments for your store.</h1>
        <p>Issue an invoice. Your customer pays from their wallet. The sats land in your Tachi vault — you keep the keys.</p>
        <a className="lp-cta" href="#dashboard">Open merchant console</a>
      </main>
    </div>
  );
}
