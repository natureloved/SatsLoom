export type AppView = "landing" | "entry" | "signin" | "register" | "console" | "checkout" | "lab" | "pos" | "paylink";
export type ConsoleSection = "dashboard" | "invoices" | "items" | "links" | "payouts" | "settings" | "developer";

export function viewFromHash(hash: string): AppView {
  if (hash.startsWith("#checkout/")) return "checkout";
  if (hash.startsWith("#pay/")) return "paylink";
  if (hash === "#pos") return "pos";
  if (hash === "#start") return "entry";
  if (hash === "#signin") return "signin";
  if (hash === "#register") return "register";
  if (hash === "#lab" || hash === "#product") return "lab";
  if (
    hash === "#dashboard" ||
    hash.startsWith("#invoices") ||
    hash === "#items" ||
    hash === "#settings" ||
    hash === "#links" ||
    hash === "#payouts" ||
    hash === "#developer"
  ) return "console";
  return "landing";
}

export function consoleSection(hash: string): ConsoleSection {
  if (hash.startsWith("#invoices")) return "invoices";
  if (hash === "#items") return "items";
  if (hash === "#settings") return "settings";
  if (hash === "#links") return "links";
  if (hash === "#payouts") return "payouts";
  if (hash === "#developer") return "developer";
  return "dashboard";
}

export function payLinkId(hash = ""): string | null {
  const match = hash.match(/^#pay\/([A-Za-z0-9_-]{4,80})$/);
  return match?.[1] ?? null;
}
