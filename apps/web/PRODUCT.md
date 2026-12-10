# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Merchants taking Bitcoin payments in person or from a link, and customers paying an invoice on a phone. Built by a Nigerian developer for Tachi's OP_FREEDOM hackathon.

## Product Purpose

SatsLoom is a self-hosted merchant payment app. A merchant issues an invoice, a payment link, or a point-of-sale charge. The customer pays from a checkout link. Sats settle into the merchant's Tachi vault, and the merchant keeps the keys.

## Positioning

Instant settlement through Tachi Bitcoin signet vaults, self-hosted, and aimed at the same job as BTCPay Server.

## Operating Context

The Vite app is hash-routed: landing, merchant console (`#dashboard`, `#invoices`, `#links`, `#payouts`, `#settings`, `#developer`), point of sale (`#pos`), customer checkout (`#checkout/<id>/<token>`), payment links (`#pay/<id>`), and the example store at `example-store.html`. The older route lab stays at `#lab`.

## Capabilities and Constraints

Visual and UX only. Do not change API behaviour, hash routes, or test expectations. Copy stays short. Prices are sats, US dollars, or Nigerian naira. API statuses are New, Processing, Settled, Expired, Refunded, and Invalid. Customer-facing words stay in `paymentLabel`.

## Brand Commitments

The name is SatsLoom. The owner pinned the identity: payments are threads being woven. Palette is deep indigo, warm Bitcoin orange, warm off-white paper, and near-black ink. The logo is a placeholder woven Bitcoin "B" in a rounded indigo square, in one swappable component. The motif is interlaced threads, not a stock gradient.

## Evidence on Hand

The working React app is `apps/web`. There are no customer logos, testimonials, or production metrics to invent.

## Product Principles

- Show the payment, not a pitch.
- Keep merchant and customer language short.
- The phone checkout is the star of the demo.
- The interface must not imply the service holds the merchant's keys.

## Accessibility & Inclusion

WCAG AA contrast, visible focus, and keyboard use. Honour `prefers-reduced-motion`.
