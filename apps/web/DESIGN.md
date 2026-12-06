---
name: Restaker
description: A calibrated instrument for Hedera staking. One scale, one cap line, every figure a reading.
colors:
  housing: "#f1f0ec"
  housing-panel: "#fbfaf7"
  housing-sunken: "#e7e6e1"
  ink: "#17181a"
  ink-muted: "#585b61"
  hairline: "#dddbd5"
  hairline-strong: "#c9c7c0"
  control-border: "#86888c"
  cap-signal: "#c2410c"
  cap-signal-ink: "#a3350b"
  cap-signal-tint: "#f8e3d8"
  over-cap-row: "#f7ebe3"
  full-rate-green: "#1b7340"
  full-rate-tint: "#e4efe6"
  loss-red: "#a8231c"
  loss-tint: "#f7e3e0"
  graphite-body: "#111213"
  graphite-panel: "#1a1b1d"
  bone-ink: "#ecebe7"
  bone-muted: "#a0a3a8"
  cap-signal-dark: "#ff7a3d"
typography:
  hero:
    fontFamily: "Geist, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "clamp(2.5rem, 1.3rem + 4.6vw, 4.75rem)"
    fontWeight: 600
    lineHeight: 1
    letterSpacing: "-0.04em"
  page-title:
    fontFamily: "Geist, system-ui, sans-serif"
    fontSize: "clamp(2rem, 1.4rem + 2.4vw, 3rem)"
    fontWeight: 600
    lineHeight: 1.08
    letterSpacing: "-0.03em"
  section:
    fontFamily: "Geist, system-ui, sans-serif"
    fontSize: "1.375rem"
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: "-0.015em"
  reading-large:
    fontFamily: "Geist, system-ui, sans-serif"
    fontSize: "clamp(2.5rem, 1.8rem + 2.4vw, 3.5rem)"
    fontWeight: 600
    lineHeight: 1.05
    letterSpacing: "-0.035em"
  body:
    fontFamily: "Geist, system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.55
  label:
    fontFamily: "Geist, system-ui, sans-serif"
    fontSize: "0.8125rem"
    fontWeight: 500
    lineHeight: 1.4
  identifier:
    fontFamily: "Geist Mono, ui-monospace, SFMono-Regular, Menlo, monospace"
    fontSize: "0.875rem"
    fontWeight: 500
    letterSpacing: "-0.01em"
rounded:
  pill: "999px"
  control: "10px"
  panel: "14px"
spacing:
  row: "0.75rem"
  block: "1.25rem"
  panel: "1.5rem"
  section: "3rem"
components:
  button-key:
    backgroundColor: "{colors.ink}"
    textColor: "{colors.housing-panel}"
    rounded: "{rounded.control}"
    padding: "0.5rem 1.25rem"
    height: "2.75rem"
  button-secondary:
    backgroundColor: "transparent"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    height: "2.75rem"
  input-field:
    backgroundColor: "{colors.housing}"
    textColor: "{colors.ink}"
    rounded: "{rounded.control}"
    height: "2.75rem"
  pill-over-cap:
    backgroundColor: "{colors.cap-signal-tint}"
    textColor: "{colors.cap-signal-ink}"
    rounded: "{rounded.pill}"
  panel:
    backgroundColor: "{colors.housing-panel}"
    rounded: "{rounded.panel}"
    padding: "1.5rem"
---

# Design System: Restaker

## Overview

Restaker is drawn as a calibrated instrument, in the line of Braun product design: a quiet housing,
ink type, hairline scales and one signal colour. Every figure on a page is a reading with its unit,
set in tabular numerals so columns align like a scale. The signal orange means one thing, the node
cap (450M HBAR of rewarded stake), and appears wherever the cap does: the cap line across the node
fill strip, the centre tick in every fill meter, over-cap pills, the current-page rule in the nav.

The world has two bodies chosen by `prefers-color-scheme`: warm housing grey in light, graphite in
dark. Both carry the same roles; neither is a skin of the other. It refuses the crypto default (near
black with neon glow) and the editorial default (cream, serif display, tracked mono labels).

Surfaces: the home page and `/check` decide and act (front door); onboarding, move, dashboard and
ledger are operated; method and FAQ are read at a 46rem measure.

## Colors

Restrained strategy: neutrals plus one signal. Status colours (full-rate green, loss red) appear only
on verdict plates and their text.

### Primary

- **Cap Signal** (`#c2410c` light, `#ff7a3d` dark): the cap and nothing else. 4.5:1 as text on the
  housing; the pill ink `#a3350b` on its tint is 5.5:1.

### Neutral

- **Housing** `#f1f0ec` / **Graphite body** `#111213`: page ground.
- **Housing panel** `#fbfaf7` / `#1a1b1d`: panels and the "Why this node" plate.
- **Ink** `#17181a` / **Bone** `#ecebe7`: text and key fills (keys invert per scheme).
- **Ink muted** `#585b61` / `#a0a3a8`: labels, hosts, notes. 5.7:1 or better on every ground,
  including over-cap rows.
- **Control border** `#86888c` / `#6c6f75`: 3:1 or better on page and panel.
- **Hairlines** `#dddbd5` / `#2a2c2f`: decorative row rules only.

### Named Rules

**The One Signal Rule.** Orange is the cap. Never use it for decoration, links, or a generic accent.

**The Text-Carries-State Rule.** Status is always written ("over cap", "near cap", the verdict
sentence); colour only repeats it.

## Typography

Geist (self-hosted, `public/fonts`, weights 400–600) for everything; Geist Mono only for account,
topic and transaction identifiers and code. Body numerals are tabular site-wide.

### Hierarchy

- **Hero** (600, up to 4.75rem, -0.04em, 13ch max): the home question only.
- **Page title** (600, up to 3rem): page H1s; an account ID inside it is set in Geist Mono.
- **Large reading** (600, up to 3.5rem): the network rate figure on the home page.
- **Section** (600, 1.375rem), **Sub-section** (600, 1.0625rem).
- **Body** (400, 1rem/1.55, 68ch max), **Lede** (1.125rem, muted, 62ch).
- **Label** (500, 0.8125rem, muted, sentence case): table headers, field labels.

## Layout

- Wide surfaces: 72rem container, 1.5rem gutters (1rem under 36rem). Read surfaces: 46rem.
- Label/value pairs are a spec sheet: two columns (label 9–15rem), hairline between rows, collapsing
  to stacked label-over-value under 36rem.
- Tables sit on the page ground with hairline rows. The node table keeps its header in view on wide
  screens (sticky header from 70rem) and pins the node column while scrolling sideways below that.
- More space above a heading than below; sections separate at 3–4.5rem.

## Elevation & Depth

Flat by default. Panels lift with one soft shadow (`0 1px 1px` plus `0 10px 30px -14px`, ink at
18%). No glows, no glass. Keys carry a 1px inner highlight and press down 1px.

## Shapes

Controls 10px, panels 14px, the hero check panel 18px; pills and the nav call to action fully round.
Meters are 6px capsules.

## Components

### Buttons

Graphite key (bone in dark), 2.75rem tall; the hero Check key is 3.5rem. Secondary: transparent with a
control border. Disabled at 45% opacity.

### Inputs / Fields

Label above, 2.75rem field with a control border; account-ID fields in Geist Mono with an orange
caret. A field and its key share one line (`.inline-form`), stacking under 36rem.

### Navigation

Brand dial mark plus wordmark; muted text links; the current page underlined with a 2px signal rule;
"Get started" is the only filled pill.

### Verdict plate (`.result`)

Tinted surface with a status lamp (dot with a soft ring). Never a coloured side rule.

### Fill meter (signature)

A 0–200% scale: the cap (100%) is a 2px signal tick at the centre, the 10% buffer a faint tick just
before it; the bar turns signal when the node is over its cap. The figure beside it is the reading.
On the home page the same scale drives the node fill strip, a row of bars crossed by the cap line,
which rises once on load (exponential ease-out, disabled under reduced motion).

### Status pills

"over cap": signal tint with signal ink. "near cap": outlined in signal, ink text.

## Do's and Don'ts

### Do:

- Show every number exactly as the engine produced it; let layout, not rounding, make it readable.
- Put the host or secondary fact on a muted second line rather than widening a column.
- Keep focus visible: 2px ink outline, 3px offset.

### Don't:

- Don't use orange for anything that is not the cap.
- Don't add eyebrows, kickers or section numbers that carry no information.
- Don't use colour alone for state, or coloured side borders on callouts.
- Don't add numbers to page copy that the engine did not produce (the golden UI tests sweep for them).
