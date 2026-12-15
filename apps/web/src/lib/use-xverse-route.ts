import { useEffect, useState } from "react";
import {
  detectWallets,
  isMobileBrowser,
  xverseAppBrowserUrl,
  xverseConnectRoute,
  type XverseConnectRoute,
} from "./wallet";

export type XverseRouteState = {
  route: XverseConnectRoute;
  providerPresent: boolean;
  mobile: boolean;
  /** Deep link opening this exact page (hash route + token) in the Xverse app. */
  appUrl: string;
};

function readRoute(): XverseRouteState {
  const providerPresent = detectWallets(window).xverse;
  const mobile = isMobileBrowser({
    userAgent: navigator.userAgent,
    maxTouchPoints: navigator.maxTouchPoints,
    coarsePointer: window.matchMedia?.("(pointer: coarse)").matches,
  });
  let appUrl = "";
  try {
    appUrl = xverseAppBrowserUrl(window.location.href);
  } catch {
    // Non-http(s) page: no app hand-off is possible; surfaces fall back
    // to their install guidance instead of rendering a dead link.
  }
  return {
    route: appUrl ? xverseConnectRoute({ providerPresent, mobile }) : providerPresent ? "provider" : "install",
    providerPresent,
    mobile,
    appUrl,
  };
}

/**
 * Live Xverse connect route for a surface. Re-reads briefly after mount
 * because wallet extensions can inject their provider after first paint,
 * and on hash changes so the app hand-off always carries the current
 * route (entry #start, checkout invoice + token).
 */
export function useXverseRoute(): XverseRouteState {
  const [state, setState] = useState<XverseRouteState>(() =>
    typeof window === "undefined"
      ? { route: "install", providerPresent: false, mobile: false, appUrl: "" }
      : readRoute(),
  );

  useEffect(() => {
    const update = () =>
      setState((current) => {
        const next = readRoute();
        return current.route === next.route &&
          current.providerPresent === next.providerPresent &&
          current.mobile === next.mobile &&
          current.appUrl === next.appUrl
          ? current
          : next;
      });
    update();
    const started = Date.now();
    const timer = window.setInterval(() => {
      update();
      if (Date.now() - started > 5_000) window.clearInterval(timer);
    }, 400);
    window.addEventListener("hashchange", update);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("hashchange", update);
    };
  }, []);

  return state;
}
