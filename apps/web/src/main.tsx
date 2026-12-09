import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { DeveloperLab } from "./components/DeveloperLab";
import { Landing } from "./components/Landing";
import { MerchantCheckout } from "./components/MerchantCheckout";
import { MerchantConsole } from "./components/MerchantConsole";
import { consoleSection, viewFromHash } from "./lib/routes";
import "./style.css";

export function App() {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const onHash = () => setHash(window.location.hash);
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const view = viewFromHash(hash);
  if (view === "checkout") return <MerchantCheckout />;
  if (view === "lab") return <DeveloperLab />;
  if (view === "console") return <MerchantConsole section={consoleSection(hash)} />;
  return <Landing />;
}

const root = createRoot(document.getElementById("root")!);
root.render(<App />);
