import React from "react";
import { SatsLoomDashboard } from "./SatsLoomDashboard";
import { ThemeToggle, useTheme } from "./ThemeProvider";

/** Route lab, x402, and telemetry. Not part of the merchant or customer flow. */
export function DeveloperLab() {
  const { theme, toggle } = useTheme();
  return (
    <div className="lab-wrap">
      <div className="lab-banner">
        <a href="#dashboard">Back to the store</a>
        <span>Developer</span>
        <ThemeToggle theme={theme} onToggle={toggle} />
      </div>
      <SatsLoomDashboard
        onOpenReceive={() => {}}
        onOpenSend={() => {}}
        onBackToHome={() => { window.location.hash = "dashboard"; }}
      />
    </div>
  );
}
