# Design system

The console is a single local page with no build step, no framework and no
remote asset. It must look deliberate at 1280 px and remain usable at 800 px,
work in dark and light, respect reduced motion, and never shift under a slow
network.

Everything here is already in `src/ui/styles.css`. This document explains the
rules so a new panel does not invent its own.

## Principles

1. **The window is not the product; the API is.** The console exists to make
   the gateway's state legible and to hold credentials safely. It is not a chat
   app. Density beats delight.
2. **No remote anything.** No CDN, no web font, no analytics, no icon pack.
   Fonts are first-party (`/fonts`), icons are characters. The served CSP is
   `default-src 'self'` with no third-party origin and no `unsafe-inline` for
   **script**; inline *style* is permitted because the theme and motion toggles
   set style attributes, and that is the only reason.
3. **Show the state, not a spinner.** Empty, loading and error are three
   distinct, labelled states. A blank panel is a bug.
4. **Never show a secret by accident.** A credential is a placeholder until the
   operator explicitly reveals it.

## Colour

Two themes, one token set. The dark theme is the default; light is applied with
`data-theme="light"` on `<html>`, and `color-scheme: dark light` tells the
browser which native widgets to draw.

| Token | Use |
| --- | --- |
| `--bg` | page |
| `--surface` | cards, panels |
| `--surface-2` | table headers, inset areas |
| `--border` | hairline separation |
| `--text` | primary text |
| `--muted` | labels, secondary values |
| `--accent` | the one interactive colour |
| `--ok` / `--warn` / `--danger` | status only |

Rules:

- **Colour never carries meaning alone.** `ok` is always accompanied by the word
  *Ready*, a badge label, or a checkmark. Colour is the emphasis, not the
  message — this is what makes the panels usable to a colour-blind operator.
- **One accent.** The accent marks what is interactive or currently selected. It
  is not decoration.
- **Status colours are for status.** A red border on an input is a validation
  error; a red heading is never "we think this looks nice".

## Type

System stack only:

```css
font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
```

| Role | Size / weight |
| --- | --- |
| Page title | 20 px / 600 |
| Panel heading (`h2`) | 15 px / 600 |
| Section heading (`h3`) | 13 px / 600, letter-spacing .02em |
| Body | 13 px / 400 |
| Label, meta | 12 px / 400, `--muted` |
| Code, identifier | 12 px / 400, `ui-monospace` |

Numerals in tables are tabular (`font-variant-numeric: tabular-nums`) so a
column of latencies does not jitter as it updates.

## Space

A 4 px scale: `4 8 12 16 24 32`. Panel padding is 16, gap between panels is 16,
gap inside a row is 8. If a value is not on the scale, it is a mistake.

## Components

### Panel

```
<section class="panel" id="panel-analytics">
  <header class="panel__head">
    <h2>Analytics</h2>
    <p class="panel__hint">Counts since the gateway started.</p>
  </header>
  …
</section>
```

A panel has one heading, at most one hint, and content. The hint states what the
numbers *mean* — "since the gateway started" is the difference between a figure
an operator can trust and one they cannot.

### Stat grid

```html
<div class="stat-grid">
  <div class="stat"><span class="stat__label">Requests</span><span class="stat__value">42</span></div>
</div>
```

Auto-fit columns, minimum 150 px. A stat is one number and one label; a second
number belongs in a table.

### Table

`.data-table` — sticky header, `--surface-2` header background, hairline row
separators, tabular numerals, and a `.data-table__empty` row that says *why* it
is empty ("No requests since the gateway started"), not "No data".

### Badge

`.badge--ok`, `--degraded`, `--failed`, `--disabled`, `--skipped`. Always
textual: *Ready*, *Degraded*, *Failed*. A badge is never an empty coloured dot.

### Button

`.btn` (default), `.btn--ghost` (secondary), `.btn--danger` (destructive and
irreversible). A destructive button states the object: *Delete key*, not
*Delete*. The action asks for confirmation when it cannot be undone.

### Field

A `label` bound with `for`, the input, and an optional `.field__hint` below.
Errors appear in `.field__error` and are linked with `aria-describedby`.

### Code block

`.code` holds copyable text on `--surface-2` with a `Copy` button. A code block
that contains a credential shows a placeholder (`<your-gateway-token>`) until
the operator reveals it.

## Motion

- Transitions are 120 ms on colour and border only.
- Nothing animates on load. A panel that fades in makes a fast local page feel
  slower.
- `@media (prefers-reduced-motion: reduce)` sets every transition to 0.01 ms and
  disables the toggle's own animation. The console's motion toggle mirrors the
  media query for operators whose OS setting is not available to them.

## Accessibility

| Requirement | How |
| --- | --- |
| Keyboard reachable | every control is a native `button`, `input`, `select` or `a` |
| Visible focus | `:focus-visible` outline in `--accent`, 2 px, offset 2 px |
| Tabs announce | `role="tablist"`, `role="tab"`, `aria-selected`, `aria-controls` |
| Panels announce | `role="tabpanel"`, `aria-labelledby` |
| Live updates | `aria-live="polite"` on the status line, never on a whole table |
| Contrast | text ≥ 4.5:1 on its own background in both themes |
| No colour-only meaning | every status has a word (see Colour) |
| Reduced motion | honoured, and overridable |

## Layout

- The tab strip is the only navigation; there is no routing and no URL state.
- Two columns collapse to one below 900 px. A table scrolls horizontally inside
  its panel rather than widening the page.
- The page never scrolls horizontally. `overflow-x: auto` belongs on the table
  wrapper, not the body.

## Testing the UI

The console has no test framework and does not need one; it has no logic worth
unit-testing beyond what `app.js` derives from an API response. What is checked:

- `node --check src/ui/app.js` in `npm run verify` — syntax.
- `security.test.ts` and `admin-security.test.ts` assert the served CSP and the
  HTML contract: no `onclick=`, no inline `<script>`, no CDN origin, no token in
  the page source.
- `brand-assets.test.ts` asserts the icon set is present and correctly sized.

A new panel adds a row to that HTML contract test: its id, its heading and the
two states it must render.
