import { useEffect, useRef, useState } from "react";
import { parseCheckoutHash, requestCheckoutHandoffCode } from "./api";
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
  /**
   * Deep link opening this page in the Xverse app. On a checkout page it
   * carries a single-use handoff code, never the checkout bearer token;
   * empty while that code is being fetched (appUrlPending) or if the
   * exchange failed (appUrlError).
   */
  appUrl: string;
  appUrlPending: boolean;
  appUrlError: string;
};

function readEnvironment(): { providerPresent: boolean; mobile: boolean } {
  return {
    providerPresent: detectWallets(window).xverse,
    mobile: isMobileBrowser({
      userAgent: navigator.userAgent,
      maxTouchPoints: navigator.maxTouchPoints,
      coarsePointer: window.matchMedia?.("(pointer: coarse)").matches,
    }),
  };
}

/**
 * Live Xverse connect route for a surface. Re-reads briefly after mount
 * because wallet extensions can inject their provider after first paint,
 * and on hash changes so the app hand-off always carries the current
 * route. Checkout hand-offs exchange the bearer token for a single-use
 * code first (refreshed before its 5-minute expiry) so the token itself
 * never enters the connect.xverse.app URL.
 */
export function useXverseRoute(): XverseRouteState {
  const [state, setState] = useState<XverseRouteState>(() =>
    typeof window === "undefined"
      ? { route: "install", providerPresent: false, mobile: false, appUrl: "", appUrlPending: false, appUrlError: "" }
      : { route: "install", ...readEnvironment(), appUrl: "", appUrlPending: false, appUrlError: "" },
  );
  const handoffRef = useRef<{ key: string; code: string; fetchedAt: number } | null>(null);
  const fetchingRef = useRef<string>("");
  // A failed exchange must not retry on every poll: remember the failure
  // per checkout key and surface its error until the backoff lapses or
  // the hash (key) changes.
  const failureRef = useRef<{ key: string; failedAt: number; message: string } | null>(null);

  useEffect(() => {
    let cancelled = false;

    const update = () => {
      const { providerPresent, mobile } = readEnvironment();
      const checkout = parseCheckoutHash();
      const needsHandoff = Boolean(checkout?.token) && mobile && !providerPresent;
      const handoffKey = checkout?.token ? `${checkout.invoiceId}:${checkout.token}` : "";
      const cached = handoffRef.current?.key === handoffKey ? handoffRef.current : null;
      const codeFresh = cached && Date.now() - cached.fetchedAt < 4 * 60_000;

      let appUrl = "";
      let appUrlPending = false;
      let appUrlError = "";
      const failure = failureRef.current?.key === handoffKey ? failureRef.current : null;
      const failureFresh = failure && Date.now() - failure.failedAt < 30_000;

      try {
        if (needsHandoff && !codeFresh && failureFresh) {
          appUrlError = failure.message;
        } else if (needsHandoff && !codeFresh) {
          appUrlPending = true;
          if (fetchingRef.current !== handoffKey) {
            fetchingRef.current = handoffKey;
            requestCheckoutHandoffCode(checkout!.invoiceId, checkout!.token!)
              .then((code) => {
                handoffRef.current = { key: handoffKey, code, fetchedAt: Date.now() };
                if (failureRef.current?.key === handoffKey) failureRef.current = null;
              })
              .catch(() => {
                failureRef.current = {
                  key: handoffKey,
                  failedAt: Date.now(),
                  message:
                    "Could not prepare the Xverse app hand-off. Check your connection and reload this checkout.",
                };
              })
              .finally(() => {
                if (fetchingRef.current === handoffKey) fetchingRef.current = "";
                if (!cancelled) update();
              });
          }
        } else {
          appUrl = xverseAppBrowserUrl(window.location.href, needsHandoff ? cached?.code : undefined);
        }
      } catch {
        // Non-http(s) page: no app hand-off is possible; surfaces fall back
        // to their install guidance instead of rendering a dead link.
      }

      const route = appUrl || appUrlPending || appUrlError
        ? xverseConnectRoute({ providerPresent, mobile })
        : providerPresent
          ? "provider"
          : "install";
      setState((current) => {
        const next = { route, providerPresent, mobile, appUrl, appUrlPending, appUrlError };
        return current.route === next.route &&
          current.providerPresent === next.providerPresent &&
          current.mobile === next.mobile &&
          current.appUrl === next.appUrl &&
          current.appUrlPending === next.appUrlPending &&
          current.appUrlError === next.appUrlError
          ? current
          : next;
      });
    };

    update();
    const started = Date.now();
    const timer = window.setInterval(() => {
      update();
      if (Date.now() - started > 5_000) window.clearInterval(timer);
    }, 400);
    const refreshTimer = window.setInterval(update, 30_000);
    window.addEventListener("hashchange", update);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      window.clearInterval(refreshTimer);
      window.removeEventListener("hashchange", update);
    };
  }, []);

  return state;
}
