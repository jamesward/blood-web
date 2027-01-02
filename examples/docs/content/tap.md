---
title: Small actions (Tap)
nav: Small actions (Tap)
description: Copy buttons, tabs, menus and a theme switch, all from one ready-made script of {{tap}}.
---

A copy button only has to copy. It doesn't need a component, and it doesn't need WebAssembly. `v.tap_button` writes a plain HTML button that says what it does, and a script called Tap does it. The tabs, copy buttons, menu and theme switch on this site all work this way.

![Everything Tap can do. One script runs all four, and none of your code runs in the browser.](diagram:tap-tour)

A plain page has no script at all. The first tap button adds Tap, which is {{tap}}, and more buttons add nothing. The [static site builder](/deploy/#static-sites) puts the script on the pages that need it.

## Copy

```blood sample=samples/ui/tap.blood#copy
```

The label changes to "Copied" for a moment. Set `done` to use another word. If the button holds an icon, the label stays as it is, and you can style `[data-bw-copied]` instead.

## Tabs

```blood sample=samples/ui/tap.blood#tabs title=install.blood
```

The two highlighted attributes connect a panel to its tab. The arrow keys, `Home` and `End` move between tabs. With `query: "os"`, the choice goes into the address, so a link to `?os=linux` opens the Linux tab.

> [!WARNING]
> Give every set of tabs its own `group`. Two sets that share one can't both show a selected tab.

## Show and hide

```blood sample=samples/ui/tap.blood#toggle
```

`target` is the `id` of the element to show or hide. The button also tells screen readers whether that element is open, and it starts out as closed. If yours starts open, add `v.attr("aria-expanded", "true")` inside the button.

## Theme

```blood sample=samples/ui/tap.blood#theme
```

A click sets `data-theme="light"` on the `<html>` element, and your CSS does the rest:

```css
:root { --background: #111; }
:root[data-theme="light"] { --background: #fff; }
```

`remember: true` stores the choice in the browser and restores it on the next page. `DocAttr` works for any attribute that starts with `data-`, such as a text size or a compact layout.

When a page renders a remembered `DocAttr` or lists the attribute in `Head.theme` (such as `theme: ["data-theme"]`), `web.build.Site` and `web.http.auto_page` automatically inject `blood-theme.min.js` ({{theme}}) as a classic `blocking="render"` script before stylesheets. It restores the stored choice before first paint with no flash and stays allowed under `script-src 'self'`. On a page that wires scripts itself, `web.runtime.theme_url()` returns its hashed address.

## When to move on

Tap has no state and runs none of your code. When a click has to count, check or save something, write a [component](/state/). Both can be on the same page.
