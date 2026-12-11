# CAIRN UI Style

**Rule: never write a control that resolves to no CSS rule on the page it appears on.**

This document exists because CAIRN shipped ten buttons carrying `class="btn"` and
`class="btn btn-secondary"` in the main window. Those classes _are_ real — they live
in `public/licensing.css`, which only `licensing.html` loads. `index.html` loads
`styles/index.css` alone, so on the page that actually used them they resolved to
nothing and rendered as default grey chrome.

Nothing errored. No console warning, no failed request, no broken layout. The only
symptom was that the controls looked foreign to the product around them — and one of
them was the licence install prompt, where looking untrustworthy is the single worst
outcome available.

`npm run verify:styles` enforces this. It runs before every packaged build.

---

## Buttons

Defined in `public/styles/index.css`, available to `index.html` and anything
`components/index.js` renders into it.

| Class                           | Use for                                                               |
| ------------------------------- | --------------------------------------------------------------------- |
| `action-btn`                    | The default. Any neutral action: Cancel, Refresh, Stop, Remove, Test. |
| `action-btn action-btn-primary` | The **one** main action in a group. Install, Save, Confirm.           |
| `action-btn action-btn-success` | Completing or confirming a positive outcome.                          |
| `action-btn action-btn-danger`  | Destructive and not undoable: Delete, Purge, Revoke.                  |
| `nav-btn`                       | Top-level view switching only. Not for actions.                       |

One primary per group. If two buttons are both primary, neither reads as primary.

`action-btn-danger` exists because the Automation Vault's Delete button was
carrying five inline style declarations with a literal `#ef4444` in them — which
is the copy-paste source for the next destructive button, and the reason
`--accent-red` had no token. Reach for the class, not the literal.

```html
<!-- correct -->
<button class="action-btn action-btn-primary" id="lic-install-btn">Install licence</button>
<button class="action-btn" id="lic-cancel-btn">Cancel</button>

<!-- wrong: .btn is not reachable from index.html -->
<button class="btn">Install licence</button>
```

### Buttons created in JavaScript

The same classes apply. `components/index.js` renders into `index.html`, so it
inherits that page's stylesheets — not `licensing.css`.

```js
const install = document.createElement('button');
install.className = 'action-btn action-btn-primary';
```

### Behaviour hooks

A class used only as a JS selector is fine **alongside** a styling class:

```html
<button class="action-btn pkg-remove" data-name="...">Remove</button>
```

`action-btn` styles it; `pkg-remove` is the hook. The check allows this because at
least one class resolves. It blocks only when _nothing_ on the element does.

---

## Which stylesheet is loaded where

| Page             | Loads                                        |
| ---------------- | -------------------------------------------- |
| `index.html`     | `styles/index.css` + its own `<style>` block |
| `setup.html`     | its own `<style>` block only                 |
| `licensing.html` | `licensing.css` + its own `<style>` block    |

`licensing.css` defines `.btn`, `.btn-primary`, `.btn-secondary`. **Those names are
only valid inside `licensing.html`.** Copying a line from there into the main window
is precisely how this went wrong.

If you add a page, add it to `PAGES` in `scripts/verify-styles.js` — otherwise the
check cannot reason about it.

---

## Icons

Carbon geometry on a 32×32 grid, inline SVG with `fill="currentColor"`.

- **No emoji.** Anywhere. Enforced separately in `src/utils/responseStyle.js` for
  generated text.
- **No skeuomorphs.** The upload control uses an upload glyph, not a paperclip —
  a paperclip is Office convention for "attach to a message", which is not what
  happens when a licence is uploaded.
- **Give every icon-only button an `aria-label`.** An icon button with no label and
  no text has no accessible name.

```html
<button class="action-btn" aria-label="Close trace" title="Close (Esc)">
    <svg viewBox="0 0 32 32" width="18" height="18" fill="currentColor" aria-hidden="true">
        <path d="..." />
    </svg>
</button>
```

**An empty `<button></button>` has no size and no affordance.** The audit trace modal
shipped with one: the close handler worked perfectly and there was nothing to click,
so the only way out was to kill the application. If a button has no text, it must
have a glyph.

---

## Dialogs

Every modal needs **three** ways out: a visible close control, `Escape`, and a click
on the backdrop. Clicks inside the panel must not dismiss it — people select text.

A dialog with one escape route is one styling mistake away from trapping the user,
and that failure is total: they cannot reach anything else in the product.

---

## Colour

Use the CSS variables, never literals. They are defined in `:root` in each page.

`--accent` · `--success` · `--warn` · `--error` / `--danger` · `--text` ·
`--text-sec` · `--text-muted` · `--border` · `--bg-card`

Status colour must carry a text label too. Colour alone is not readable to everyone,
which is the same reason the Accessibility card exists at all.

---

## What the check does and does not do

`scripts/verify-styles.js` answers one mechanical question: **does every button-like
element have at least one class that resolves on its own page?**

It does not judge whether the styling looks right, or whether the correct variant was
chosen. Those are decisions for a person. It catches the failure that is invisible to
every other tool in the stack.

Non-interactive elements with undefined classes are reported as a note, not a
failure — an unstyled `<h2>` is plain, not broken, and blocking on those would demand
a sweeping refactor to fix a button. That is how a useful check gets switched off
instead of obeyed.
