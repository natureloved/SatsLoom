---
name: SatsLoom
description: Payments are threads. Indigo cloth, paper, and a Bitcoin-orange action.
colors:
  paper: "#F3EEE4"
  paper-raised: "#FBF7F0"
  ink: "#16121C"
  ink-soft: "#3C3452"
  indigo: "#2B1F6B"
  indigo-deep: "#1A1340"
  orange: "#F7931A"
  orange-hover: "#FFB03A"
  orange-ink: "#6E3B00"
  on-orange: "#1A1208"
  cream: "#F6F1E7"
  line: "#D5CBBC"
  danger: "#8C1F18"
  ok: "#0D5A38"
  dark-canvas: "#0E0A18"
  dark-raised: "#181228"
  dark-ink: "#F6F1E7"
  dark-soft: "#D2C8E4"
  status-new-bg: "#E4DFF6"
  status-new-fg: "#2B1F6B"
  status-processing-bg: "#FDE4C4"
  status-processing-fg: "#7A3E00"
  status-settled-bg: "#D5F0E2"
  status-settled-fg: "#0E5C3A"
  status-expired-bg: "#E7E2DA"
  status-expired-fg: "#3F3A34"
  status-refunded-bg: "#F6D9EA"
  status-refunded-fg: "#7A2458"
  status-invalid-bg: "#F8D6D2"
  status-invalid-fg: "#8E1E16"
typography:
  display:
    fontFamily: "Bricolage Grotesque, sans-serif"
    fontSize: "clamp(2.7rem, 5.4vw, 4.75rem)"
    fontWeight: 700
    lineHeight: 0.94
    letterSpacing: "-0.04em"
  amount:
    fontFamily: "Bricolage Grotesque, sans-serif"
    fontSize: "clamp(3rem, 6vw, 4.4rem)"
    fontWeight: 700
    lineHeight: 0.92
    letterSpacing: "-0.045em"
  body:
    fontFamily: "Source Sans 3, sans-serif"
    fontSize: "1.0625rem"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "0"
  ui:
    fontFamily: "Source Sans 3, sans-serif"
    fontSize: "1rem"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "0"
rounded:
  control: "12px"
  key: "18px"
  panel: "20px"
  checkout: "28px"
  pill: "999px"
  mark: "14px"
spacing:
  xs: "8px"
  sm: "12px"
  md: "16px"
  lg: "28px"
  xl: "48px"
  page: "72px"
components:
  button-primary:
    backgroundColor: "{colors.orange}"
    textColor: "{colors.on-orange}"
    typography: "{typography.ui}"
    rounded: "{rounded.control}"
    padding: "12px 18px"
    height: "48px"
  button-primary-hover:
    backgroundColor: "{colors.orange-hover}"
    textColor: "{colors.on-orange}"
    rounded: "{rounded.control}"
  button-secondary:
    backgroundColor: "{colors.paper-raised}"
    textColor: "{colors.ink}"
    typography: "{typography.ui}"
    rounded: "{rounded.control}"
    padding: "12px 18px"
    height: "48px"
  status-pill:
    typography: "{typography.ui}"
    rounded: "{rounded.pill}"
    padding: "2px 10px"
    height: "26px"
---

## Overview

SatsLoom’s interface is a loom. Indigo cloth carries the landing and the merchant rail. The working surface is warm paper with near-black ink. Bitcoin orange is only the primary action. Threads are drawn as SVG, not as gradients. The customer checkout is a phone card; the point of sale is a keypad; the console is a tool with one signature, a woven meter.

## Colors

Light is the paper world: `#F3EEE4` ground, `#FBF7F0` raised panels, `#16121C` ink, `#3C3452` secondary text. Indigo `#2B1F6B` is cloth: the landing hero, the close band, and the console rail. Orange `#F7931A` with `#1A1208` text is the button. Links on paper are indigo. On dark mode the canvas is indigo-black `#0E0A18`, text is `#F6F1E7`, and the rail is `#1A1340`.

Status pills keep separate pairs: New indigo, Processing amber, Settled green, Expired stone, Refunded rose, Invalid red. Each pair clears 4.5:1. Customer-facing words still come from `paymentLabel` (Paid, Waiting for payment). The pill color follows the API status.

## Typography

Display and amounts use self-hosted Bricolage Grotesque (600–800), with tabular lining figures on amounts. UI and body use self-hosted Source Sans 3 (400–700). Naira uses the latin-ext subset. Code and keys use the system monospace. Headings use `text-wrap: balance`. Tracking on display type stays around `-0.04em`.

## Layout

Landing: a full-bleed indigo hero, the loom drawing across the top, the headline and two actions under it, then at most three short bands (the three beats on one thread, two tool links, an indigo close). Console: a 240px indigo rail at desktop; on a phone the same links wrap under the mark. Content column maxes at 1040px. Checkout and payment links are a single card, `min(420px, 100%)`, centered. POS is a 440px column, amount then keypad then charge, centered in the viewport.

## Elevation & Depth

One shadow: `0 18px 40px rgba(28, 20, 72, 0.1)` on paper panels and the checkout card. Dark mode deepens it. No glow, no hard offset. The checkout edge is a 3px woven mask, not a drop shadow doing the motif’s job.

## Shapes

Controls 12px, keypad keys 18px, panels 20px, the checkout card 28px, pills fully round, the mark a rounded square. The woven border and the meter use 2px threads on a 7–8px pitch.

## Components

The mark lives in `Logo.tsx` and `public/favicon.svg`. Swap that component when the final file arrives. Primary buttons are orange. The wallet pay button is primary; “Pay instantly with Tachi” is the outline secondary. Status is a pill. Empty lists use the loose-thread drawing, not a sentence alone. The settled state is two interlaced strokes forming a check. The countdown is a 40px ring plus tabular time. QR codes stay black on white, inside a woven mat.

## Do's and Don'ts

Do keep copy at the length already on the page. Do animate settlement, a new settled row, the hero threads, and the keypad press, each between 150ms and 400ms, and honor `prefers-reduced-motion`. Do not put orange on body text. Do not add a gradient, a glass panel, or a second illustration style. Do not turn the console into a poster: the rail, table, and forms stay ordinary controls. The paper ground is the pinned cloth color, not a generic cream theme.
