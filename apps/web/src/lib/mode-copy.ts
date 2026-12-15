/**
 * Mode labelling, in one place so every surface says the same true thing.
 *
 * Two different axes get confused here:
 * - Store test mode (sandbox) ON: invoices are practice. Checkout offers
 *   "Mark as paid (test)" and nothing settles anywhere.
 * - Store test mode OFF: payments settle live on Tachi signet — real
 *   invoices, real ledger transfers — but the coins are test coins with no
 *   monetary value, and no mainnet bitcoin moves.
 *
 * The old banner ("Test mode. No bitcoin moves.") only ever rendered in the
 * first state, yet read as if the whole product were a simulation. These
 * strings name which state the store is in and what settles where.
 */
export const LIVE_MODE_BANNER =
  "Tachi signet — live settlement, test coins.";

export const TEST_MODE_BANNER =
  "Test mode is on — practice payments only. Nothing settles on Tachi signet. Turn it off in Settings for live signet settlement.";

export const TEST_PAYMENT_NOTE =
  "Test payment — practice only. Nothing settles on Tachi signet.";

export const TEST_MODE_SETTING_HELP =
  "On: new invoices are practice and nothing settles. Off: payments settle live on Tachi signet with test coins. The store name is set on the API.";
