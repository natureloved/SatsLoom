/**
 * Xverse cannot pay on Tachi signet until an Esplora-compatible endpoint
 * exists (SECURITY.md). Off unless the build opts in, so checkout never
 * offers a payment that is known to fail.
 */
export const XVERSE_CHECKOUT_ENABLED = import.meta.env.VITE_XVERSE_CHECKOUT === "true";
