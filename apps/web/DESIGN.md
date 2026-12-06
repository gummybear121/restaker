---
name: Restaker
description: A bento of solid slabs on a near-black frame. Orange for the agent's pitch, sage for its state, black for the ledger.
colors:
  void: "#0a0a0a"
  frame: "#141414"
  card: "#1b1b1b"
  sunken: "#0f0f0f"
  raised: "#242424"
  ink: "#f3efe7"
  ink-muted: "#a9a49b"
  hairline: "#2a2a2a"
  hairline-strong: "#3a3a3a"
  control-border: "#6d6a64"
  black: "#141414"
  apricot: "#e59d5c"
  apricot-hi: "#efb47e"
  on-apricot-muted: "#3a2817"
  sage: "#8fbc8f"
  sage-hi: "#a5cca5"
  sage-deep: "#7fae80"
  on-sage-muted: "#1f3320"
  loss-red: "#ff8f7a"
  over-cap-row: "#221a13"
typography:
  hero:
    fontFamily: "Geist, system-ui, -apple-system, Segoe UI, sans-serif"
    fontSize: "clamp(3.25rem, 1.4rem + 5.4vw, 6rem)"
    fontWeight: 900
    lineHeight: 0.9
    letterSpacing: "-0.04em"
  page-title:
    fontFamily: "Geist, system-ui, sans-serif"
    fontSize: "clamp(2.5rem, 1.6rem + 3.2vw, 4.25rem)"
    fontWeight: 850
    lineHeight: 0.95
    letterSpacing: "-0.04em"
  reading:
    fontFamily: "Geist, system-ui, sans-serif"
    fontSize: "clamp(2.25rem, 1.4rem + 2.4vw, 3.5rem)"
    fontWeight: 850
    lineHeight: 1
    letterSpacing: "-0.04em"
  section:
    fontFamily: "Geist, system-ui, sans-serif"
    fontSize: "1.5rem"
    fontWeight: 800
    lineHeight: 1.2
    letterSpacing: "-0.025em"
  body:
    fontFamily: "Geist, system-ui, sans-serif"
    fontSize: "1rem"
    fontWeight: 400
    lineHeight: 1.55
  caps:
    fontFamily: "Geist, system-ui, sans-serif"
    fontSize: "0.75rem"
    fontWeight: 650
    lineHeight: 1.4
    letterSpacing: "0.16em"
  code:
    fontFamily: "Geist Mono, ui-monospace, SFMono-Regular, Menlo, monospace"
    fontSize: "0.8125rem"
    fontWeight: 500
rounded:
  pill: "999px"
  box: "20px"
  panel: "28px"
  frame: "32px"
  card: "40px"
spacing:
  row: "0.75rem"
  gutter: "1rem"
  card: "clamp(1.5rem, 1rem + 1.6vw, 2.5rem)"
  section: "5rem"
components:
  button-primary:
    backgroundColor: "{colors.apricot}"
    textColor: "{colors.black}"
    rounded: "{rounded.pill}"
    height: "3rem"
    padding: "0 1.5rem"
  button-dark:
    backgroundColor: "{colors.black}"
    textColor: "{colors.ink}"
    rounded: "{rounded.pill}"
    height: "3.5rem"
  button-launch:
    backgroundColor: "{colors.sage}"
    textColor: "{colors.black}"
    rounded: "{rounded.pill}"
    height: "2.75rem"
  input-bar:
    backgroundColor: "{colors.black}"
    textColor: "{colors.ink}"
    rounded: "{rounded.pill}"
    height: "4rem"
  card-hero:
    backgroundColor: "{colors.apricot}"
    textColor: "{colors.black}"
    rounded: "{rounded.card}"
  card-brain:
    backgroundColor: "{colors.sage}"
    textColor: "{colors.black}"
    rounded: "{rounded.card}"
  card-ledger:
    backgroundColor: "#101010"
    textColor: "{colors.ink}"
    rounded: "{rounded.card}"
  panel:
    backgroundColor: "{colors.card}"
    rounded: "{rounded.panel}"
    padding: "1.75rem"
---

# Design System: Restaker

## Overview

Restaker is a bento: solid slabs of colour on a near-black frame, taken from the owner's mockup. The
whole site sits inside one rounded outer frame (`.frame`, 32px radius, 10px inset from a darker void).
The home page opens on three cards: a tall apricot hero (the pitch and the account-ID input bar), a
sage Agent Brain (the network's current state, from the daily snapshot) and a black Public Ledger
(the message types the agent will publish). Every other page uses the same frame, type, pills and
slabs for its panels and verdicts, so the product reads as one thing.

**One scheme.** The world is dark by design. `prefers-color-scheme: light` gets the same frame
(`color-scheme: dark`), so form controls and scrollbars match it.

Surfaces: `/` and `/check` persuade and act; onboarding, move, dashboard and ledger are operated;
method and FAQ are read at a 46rem measure.

## Colors

Committed: two slab colours carry whole regions, each with black type, on a near-black frame.

- **Apricot** `#e59d5c`: the hero card, the primary button, the over-cap state (pills, strip bars,
  meters, the bad verdict slab). Black on it is 8.2:1; secondary text `#3a2817` is 6.3:1.
- **Sage** `#8fbc8f`: the Agent Brain card, Launch App, room and the full rate (strip bars, meters,
  the good verdict slab, done steps). Black on it is 8.6:1; sage as text on the frame is 8.5:1 (ledger
  codes, "done"). The inner alert panel is `#7fae80` (black 7.2:1).
- **Frame** `#141414`, **void** `#0a0a0a`, **card** `#1b1b1b`, **raised** `#242424` (hover fills,
  current nav tab, inline code), **sunken** `#0f0f0f` (inputs on the frame).
- **Ink** `#f3efe7` and **muted** `#a9a49b` (7.6:1 on the frame, 7.0:1 on cards).
- **Control border** `#6d6a64` (3.3:1); **hairlines** `#2a2a2a` / `#3a3a3a` are decorative only.
- **Loss red** `#ff8f7a` for error text only (8:1 on the frame).

### Named Rules

**The Slab Rule.** A coloured surface always carries black type, and secondary text on it is a dark
tint of the slab's own hue, never grey.

**The Text-Carries-State Rule.** State is written ("over cap", "near cap", "Not live yet", the verdict
sentence); colour repeats it.

## Typography

Geist, self-hosted from `public/fonts` (variable, 100–900), is the one face. Headlines and readings run
at 850–900 with -0.04em tracking: the heavy grotesk of the mockup. Labels, table heads, card titles and
`dt` are spaced caps (0.75rem, 650, 0.16em). Geist Mono is for account IDs, ledger message codes and
code. Numerals are tabular site-wide.

- **Hero** (900, up to 6rem, 0.9 line height): the home headline only, word by word.
- **Page title** (850, up to 4.25rem): page H1s; an account ID inside it is Geist Mono.
- **Reading** (850, up to 3.5rem): the hero stats, the network rate in node health; units and "of"
  drop to 0.42em at 650.
- **Section** (800, 1.5rem), **sub-section** (700, 1.125rem), **body** (400, 1rem/1.55),
  **lede** (1.1875rem, muted).

## Layout

- Container 82rem with 1.75rem gutters (1rem under 36rem); read pages 46rem.
- Home bento: two columns, 1.38fr / 1fr, 1rem gap; the hero spans both rows. One column under 60rem.
- Label/value pairs are a spec sheet: caps label column (9–15rem), hairline rows, stacked under 36rem.
- The node table keeps its header in view from 70rem and pins the node column below that.

## Elevation & Depth

Flat slabs. Cards lift 4px on hover with one soft shadow (`0 2px 4px` plus `0 26px 50px -26px`, black).
Buttons lift 2px on hover and settle on press. The input bar carries a soft drop shadow and a glow on
focus. No glass, no neon edges.

## Shapes

Bento cards 40px (30px on phones), the frame 32px, panels and the Why-this-node plate 28px, verdict
slabs, fieldsets and disclosures 20px. Every control is a pill: buttons, inputs, selects, nav links,
the stepper, status pills.

## Components

### Navigation

Brand: an apricot disc with a black four-point spark, then RESTAKER in 900 caps. Links in spaced caps:
Network (`/#nodes`), Ledger, Docs (`/method`), FAQ; the current page is a raised pill. Launch App is the
sage pill (`/onboarding`). Under 48rem the links wrap to their own scrolling row.

### Buttons

Primary: apricot pill, black 700 text, 3rem. Dark: black pill, ink text (Connect Wallet on the hero).
Secondary: transparent with a control-border ring. Disabled at 45% opacity. Arrows are inline SVG.

### Input bar (`.check-panel`)

The account-ID field as a 4rem pill with its submit inside its right end; label in caps above. On the
hero it is black on apricot; elsewhere it sits in a dark panel. Focus: orange (or black on the hero)
ring plus a soft glow.

### Verdict slab (`.result`)

Sage when the stake earns the full rate, apricot when it does not, black type, a black status lamp.

### Hero stats

Two readings under a hairline: the full rate (engine APR) and, when the API serves an account crawl,
the stake on removed nodes; otherwise the count of nodes with room. Every figure is engine output.

### Agent Brain

Live dot (pulses) when the snapshot is current, otherwise the period date. The node with the most room
in a black disc with a wallet glyph; the Optimizer alert names the fullest over-cap node with its
table figures, over a trace of every node's fill on the 0–200% scale (dashed cap line), drawn on a loop.

### Public Ledger

The ledger's message codes in sage mono with what each records; "Not live yet" until a topic exists.
Never fake rows.

### Fill meter and strip

A 0–200% scale: the cap (100%) is an ink tick at the centre, the 10% buffer a faint tick before it.
Sage under the cap, apricot over it. The home strip draws the same scale as bars under a dashed cap line.

## Motion

One sequence on the home page (exponential ease-out from a visible default): the three cards rise and
scale in, staggered 140ms; headline words rise out of masks; copy, input bar and actions settle; the
readings slide up out of their slots; ledger codes arrive as a list; the brand spark turns into place.
Loops: the live dot breathes, the trace redraws every 7s. Hover: cards lift 4px, buttons 2px, arrows
nudge. Reduced motion: no movement, no loops, a 260ms fade on the cards; colour and focus feedback stay.

## Do's and Don'ts

### Do:

- Show every number exactly as the engine (or the API's crawl) produced it; golden.test.ts sweeps `/`.
- Put black type on every slab, and tint secondary text from the slab's hue.
- Keep focus visible: a 2px ink ring (black on slabs), 3px offset.

### Don't:

- Don't show invented figures, fake ledger rows or a network switch that does not switch.
- Don't use apricot or sage as text on each other, or grey text on a slab.
- Don't use colour alone for state, or coloured side borders on callouts.
- Don't load fonts or images from outside `public/` (CSP `font-src 'self'`).
