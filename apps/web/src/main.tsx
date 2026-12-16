import { Buffer } from "buffer";
import React, { useEffect, useState } from "react";

if (!globalThis.Buffer) globalThis.Buffer = Buffer;
import { createRoot } from "react-dom/client";
import { RegisterScreen, SignInScreen } from "./components/AuthScreens";
import { DeveloperLab } from "./components/DeveloperLab";
import { Landing } from "./components/Landing";
import { MerchantCheckout } from "./components/MerchantCheckout";
import { MerchantConsole } from "./components/MerchantConsole";
import { MerchantEntry } from "./components/MerchantEntry";
import { PayLinkPage } from "./components/PayLinkPage";
import { PointOfSale } from "./components/PointOfSale";
import { consoleSection, viewFromHash } from "./lib/routes";
import "./style.css";
import "./loom.css";

export function App() {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    const onHash = () => setHash(window.location.hash);
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const view = viewFromHash(hash);
  if (view === "checkout") return <MerchantCheckout />;
  if (view === "paylink") return <PayLinkPage />;
  if (view === "pos") return <PointOfSale />;
  if (view === "lab") return <DeveloperLab />;
  if (view === "signin") return <SignInScreen />;
  if (view === "register") return <RegisterScreen />;
  if (view === "entry") return <MerchantEntry />;
  if (view === "console") return <MerchantConsole section={consoleSection(hash)} />;
  return <Landing />;
}

const root = createRoot(document.getElementById("root")!);
root.render(<App />);
