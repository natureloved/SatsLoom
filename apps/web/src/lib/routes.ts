export type AppView = "landing" | "console" | "checkout" | "lab";
export type ConsoleSection = "dashboard" | "invoices" | "settings";

export function viewFromHash(hash: string): AppView {
  if (hash.startsWith("#checkout/")) return "checkout";
  if (hash === "#lab" || hash === "#product") return "lab";
  if (hash === "#dashboard" || hash.startsWith("#invoices") || hash === "#settings") return "console";
  return "landing";
}

export function consoleSection(hash: string): ConsoleSection {
  if (hash.startsWith("#invoices")) return "invoices";
  if (hash === "#settings") return "settings";
  return "dashboard";
}
