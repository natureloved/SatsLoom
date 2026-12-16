# SatsLoom design — Warm

Short summary of the current design system. **The source of truth is
`apps/web/src/loom.css`** — tokens, layout, and motion live there; this file
only records the intent so future changes do not drift. (The previous
indigo-orange loom restyle this file used to describe was superseded on
10 Dec 2026 and is gone.)

## Idea

Payments are threads. Cream paper, one sat as a bead on a woven thread, and
colour with exactly one job each — everywhere, no exceptions:

| Colour | Token | Job |
|---|---|---|
| Cream paper | `--paper #FBF6EF` (dark `#17120A`) | Page background; white/`--paper-raised` cards on top |
| Terracotta | `--terra #B9531F` | Actions only — buttons, the raised POS tab, the "live." accent |
| Sage | `--sage #5B8A72`, `--ok` | Settled / Paid / vault states |
| Bitcoin amber | `--orange #F7931A` | Live money only — the thread, moving sats |
| Ink | `--ink #2B2118` (dark `#EFE7D3`) | Text |

If a new element needs colour, it takes the colour of its job. Terracotta
never decorates; amber never marks a button.

## Type

Epilogue for everything (16 Dec 2026): one self-hosted variable family
(400-800 used, latin + latin-ext woff2 in `apps/web/public/fonts/`,
`font-display: swap`, preloaded). Headlines 800 tight-tracked (landing
"Sats, woven live." at 84px desktop / 56px mobile, "live." highlighted
terracotta), amounts large with tabular numerals, micro-labels uppercase
muted, body calm. Latin-ext carries the naira glyph. Replaces Fraunces +
DM Sans + DM Mono, which read text-filled at one volume.

## Mark

The One-bead: a single sat held by the vault — terracotta tile, amber
thread, sage ring, cream bead, terracotta dot. No ₿ anywhere. Used in the
nav and favicon.

## Layout

- Landing is uncrowded: quiet-bar nav (logo + wordmark left, plain
  "Demo store →" link and circled theme toggle right) over a 3px woven
  thread hairline, hero + pay-it-for-real checkout, two ways to pay, how it
  works, POS / payment links, footer. Console, vault, invoices, and the lab
  live behind the demo store, not on the landing.
- Mobile (≤760px): console rail becomes a bottom tab bar — Dashboard,
  Invoices, raised terracotta Point of sale, Payouts, Settings. Desktop
  keeps the horizontal rail.
- Merchant vault card is dark in both themes.
- Light is the default; dark follows the OS until the visitor chooses, is
  set before first paint (no flash), and persists in `localStorage`.
- Overflow-free from 320px up. Contrast on the Warm tokens meets WCAG AA
  (light body 14.6:1, terracotta actions 4.5:1, dark body 15.1:1).

## Motion

One entrance, then rest: "the thread settles" — headline words rise, a
woven thread draws itself under the headline, the bead travels it and lands
with a soft squash and sage ring pulse, the "live." highlight sweeps in.
Idle is only a breathing bead glow and the live-dot pulse, paused
off-screen. `prefers-reduced-motion` gets the settled still immediately.
Transform/opacity only; no layout shift; final state is the static design.
