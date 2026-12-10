# SatsLoom design — Warm direction (DRAFT)

> **Status: APPLIED 10 Dec 2026.** Warm v2 was applied to the live site on the
> user's go-ahead in the UX Design chat ("Yes let's implement this then I'll
> check it on the live website", 10 Dec 17:47 WAT) and pushed to main.
> `apps/web/src/style.css` light block and `apps/web/src/loom.css` now carry
> the exact Warm tokens; Warm (light) is the default theme, dark stays
> available via the toggle.
>
> **Conflict to reconcile:** this supersedes the indigo-orange loom restyle
> locked in `apps/web/DESIGN.md` (9 Dec 2026, PR #6) — that file still
> describes indigo cloth / Bricolage Grotesque / orange actions and is now
> stale. It was left untouched here; the team should update or retire it.
>
> **Warm v5 — APPLIED 10 Dec 2026** (user: "Yeah carry on", UX Design
> chat). Uncrowded homepage + logo A "One bead" (chosen 10 Dec: terracotta
> tile, amber thread, sage ring, cream bead, terracotta dot — a single sat,
> no ₿; threads drop out at ≤24px). Colour rule locked: one colour, one
> job — terracotta `#B9531F` actions only, sage `#5B8A72` Settled/Paid/
> vault, amber `#F7931A` live money only, cream `#FBF6EF` page / white
> cards, dark `#17120A` only for vault + lab panels. Slim 64px loom band
> with the logo embedded, hero starts right underneath. Homepage now
> contains only: band, nav, hero ("Sats, woven live." since 10 Dec,
> 84px desktop / 56px mobile) + pay-it-for-real
> checkout (5,000 sats, example café, $2.50, 15-min expiry, exact amount,
> Xverse/UniSat), two ways to pay (Tachi instant first, pay-to-vault
> second, Lightning honestly third — fixture, no LND), how it works,
> point of sale + payment links, footer. Console rail, vault + payouts
> table, recent invoices and the dark lab band moved off the homepage
> into the console / #lab; their routes and components are untouched.
> Verified overflow-free at 320, 360, 390, 414, 600, 768, 1024, 1280 and
> 1600px. Pushed to main; see commit message for the hash.
>
> **Dark-mode sync + band removal — APPLIED 10 Dec 2026** (user checked
> the live site on his phone in dark mode and found pills unreadable).
> Dark mode is now Warm-dark, not indigo: page `#17120A`, raised panels
> `#221A0E`, cream text `#EFE7D3`, muted `#A79B7E`, light-terracotta text
> accent `#E8A87C` (terracotta `#B9531F` itself is ~2.9:1 on dark, so it
> stays fills-only with white text). Pills/badges that were pale-cream
> with pale-green text in dark mode (Live pill, Signet badge, demo tags,
> wallet pill) are now dark-surfaced (`#123528`) with light text
> (`#B6F0D2`); warn tags are `#3D2C16` / `#FFD7A8`. The console rail no
> longer switches to indigo-purple `#1A1340` in dark mode. Option 2 for
> the woven top: the slim 64px loom band (`LoomBand`) is REMOVED from the
> landing page entirely; the One-bead logo lives in the nav next to
> "SatsLoom"; the weave at the top is a thin 10px thread divider under
> the nav only (`.lp-thread-top`, terracotta/sage dashes, no box, no
> background — reads cleanly in both themes). Light theme unchanged.
>
> **Mobile bottom tab bar (Option B) + headline Option 4 — APPLIED 10 Dec
> 2026** (user picked Option B for the console rail on mobile, then
> headline Option 4 "Sats, woven live." — and bigger). Mobile (≤760px):
> the console's wrapping seven-link rail is replaced by a fixed bottom
> tab bar — Dashboard, Invoices, Point of sale (raised terracotta
> circular + button, central), Payouts, Settings — with Lucide-style line
> icons and text labels; the console top on mobile is just the One-bead
> logo + "SatsLoom" + theme toggle. Payment links and API keys are not
> tabs: on mobile they live under Settings / More (with Point of sale);
> on desktop they stay on the side rail. Desktop (>760px) keeps the
> existing horizontal side rail unchanged, no tab bar. Hero headline is
> now "Sats, woven live." (was "Money, woven live."), "live." highlighted
> in terracotta (lighter `#E07840` in dark mode), at 84px desktop /
> 56px mobile (`clamp(3.5rem, 7vw, 5.25rem)`). Verified overflow-free
> at 320, 360, 390, 414px (headline wraps "Sats," / "woven live." with
> no clipping) and desktop 1280px, both themes.
>
> **Settings layout rhythm + custom Warm checkbox — APPLIED 10 Dec 2026**
> (user sent phone screenshots of #/settings: sections ran together, the
> tick box was a huge centred blue default). Root cause: checkbox inputs
> inherited `width: 100%` + `min-height: 46px` from the generic form-input
> rules. Now a custom 22px checkbox: 2px `--line-strong` border, 6px
> radius, unchecked cream/white (`--paper-raised`; dark `#221A0E`),
> checked terracotta `#B9531F` fill with a white tick, terracotta focus
> ring, left-aligned with its label in one row ([box] [label], 10px gap)
> — same component for Test mode, "I wrote these words down", "Save a
> locked copy", and the API-key scopes. Settings panel is a grid: 28px
> between sections, heading 8px above its text, label 8px above its
> input, grouped fields (heading + lead, checkbox + note, label + its
> button) keep a tight 8–12px gap. "More" is a stacked list, one link per
> row with a chevron, note below with a gap. "Use this key" / "Cancel"
> sit in one button row. "Connect key" pale look is its disabled state
> (empty public key) — terracotta at 55% opacity, kept. Bottom "More"
> clears the mobile tab bar via the existing 128px `.loom-main` padding.

## Decision record

- 9 Dec 2026 ~21:27 WAT, UX Design chat: after seeing image samples of six
  presets, the user chose **Warm** — "I'm going with this but we still need
  to work on it more."
- 9 Dec 2026 ~21:30 WAT: a Warm sample was shown (cream background, white
  cards, terracotta actions, Fraunces headline, sage Paid states, dark x402
  panel inside). The user was asked what to change, or to say go so this
  could be locked in a `design.md` and applied.
- 10 Dec 2026 17:47 WAT: the user approved the Warm v2 sample ("Yes let's
  implement this then I'll check it on the live website"). Applied the same
  day: Warm tokens as the light theme and the default, Fraunces / DM Sans /
  DM Mono, hero "Money, woven live.", proof strip, woven strands, demo
  checkout card, dark vault card (real vault data only), route strands,
  friendly empty states. Pushed to main; see commit message for the hash.

## Warm tokens (exact, from design-presets)

Source: `~/workspace/custom-skills/design-presets/presets/presets.css`,
`[data-preset="warm"]`. Copy exactly; never approximate.

| Token | Value |
| --- | --- |
| `--bg` | `#fbf6ef` (cream) |
| `--surface` | `#ffffff` |
| `--surface-2` | `#f5ece0` |
| `--border` | `#ecdfcf` |
| `--border-strong` | `#dccab4` |
| `--text` | `#2b2118` |
| `--muted` | `#7a6753` |
| `--accent` (terracotta) | `#b9531f` |
| `--accent-ink` | `#ffffff` |
| `--accent-2` (sage) | `#5b8a72` |
| `--danger` | `#c2410c` |
| `--warning` | `#ca8a04` |
| `--success` | `#4d7c5f` |
| `--font-display` | `"Fraunces", system-ui, sans-serif` |
| `--font-body` | `"DM Sans", system-ui, sans-serif` |
| `--font-mono` | `"DM Mono", ui-monospace, monospace` |
| `--radius-sm / --radius / --radius-lg` | `10px / 16px / 24px` |
| `--shadow` | `0 1px 2px rgba(80,50,20,.06), 0 10px 30px rgba(80,50,20,.08)` |
| `--h1` | `clamp(40px, 5.5vw, 64px)`, weight 600, line-height 1.1 |

## SatsLoom adaptations (agreed in the 9 Dec discussion)

1. **Terracotta stays the action colour.** Do not swap it for Bitcoin orange —
   that kills the look.
2. **Bitcoin amber only where money is live.** Amber `#F7931A` (current
   `--amber`) is reserved for the amount, the Paid state and the live dot.
   Sage `#5b8a72` is the Paid / settled colour.
3. **A loom signature, or Warm is just generic cream.** Thin woven thread
   lines as dividers (not a grid backdrop); the route visualizer drawn as
   woven strands, not a generic diagram; hero headline in Fraunces with one
   word highlighted in terracotta, e.g. *"Weave sats into sales."*; Lucide
   icons in tinted sage/cream circles, no emoji.
4. **Dark panels inside warm.** The x402 terminal, Route Lab and telemetry
   cannot go cream — they would lose credibility. Keep them as dark inset
   panels inside the warm page (current dark tokens: ink `#0C0A06`,
   panel `#161209`, text `#EFE7D3`). Warm outside, dark where the tech lives.
5. **Redesign in this order, not everything at once:** landing hero first,
   then the merchant dashboard (white cards on cream, 28–32px padding,
   friendly empty states such as "Nothing here yet — create your first
   invoice"), then the checkout modal (big Fraunces amount, QR on white,
   pill copy button, sage Paid state).

## Sample facts used in the 9 Dec Warm sample

- 5,000-sat demo invoice, fee 1 sat, settled in about 6 seconds; Lightning +
  Tachi as the rails; preimage-verified credit. Real product copy.
- "12,400 sats settled today" in the sample is **sample data, not real** —
  replace with live data before any public use.

## Still open — needs the user's call

- Headline wording, thread-divider treatment, checkout-card details.
- Whether the dark theme stays available as an option, or Warm replaces it.
- Go-ahead to lock this as `design.md` and apply it to the real site.

## Files this would touch when approved

- `apps/web/src/style.css` — theme tokens (new Warm block; dark stays for
  the inset panels).
- `apps/web/src/components/` — `RouteVisualizer.tsx` (woven strands),
  `SatsLoomDashboard.tsx`, checkout modals (`QRCodeModal.tsx`,
  `LiveSignetCheckout.tsx`, `PayInstantCheckout.tsx`, `PayVaultCheckout.tsx`).
- No contract, SDK, tunnel or deployment change is part of this work.
