---
title: Motion and browser APIs
nav: Motion and browser APIs
description: Springs, dialogs, shortcuts, storage, files and more, each loaded only where it is used.
---

Everything here is a method on the view, a [command](/state/#commands) or a [subscription](/state/#subscriptions). The scripts behind them load only on pages that use them.

| Script | Loads for | Size |
| --- | --- | ---: |
| Motion | Springs and animation | {{motion}} |
| Net | Requests, live streams, timers, shortcuts, routes | {{net}} |
| Host | Everything else on this page | {{host}} |

> [!NOTE]
> These features need `dispatch_prod` or `dispatch`. The smaller `dispatch_bare` [leaves them out](/islands/#pick-a-dispatcher).

## Animation

```blood sample=samples/ui/browser.blood#animate
```

Each value moves on a spring. If the target changes halfway, the spring continues from where it is. `when` can be `.Hover`, `.Press` or `.Focus`, and none of them needs a message. For people who ask their system for less motion, values jump straight to the end.

`.X`, `.Y`, `.Scale`, `.Rotate` and `.Opacity` use the Web Animations API and can run on the browser's compositor, with no WebAssembly animation frames and no WebAssembly round-trips on `.Hover`, `.Press` or `.Focus`. Other properties, duplicate animations on the same property and older browsers without additive `KeyframeEffect` support fall back to WebAssembly springs automatically.

### Showing and hiding

```blood sample=samples/ui/browser.blood#show
```

### Following another element

This underline slides to the selected tab, wherever the layout puts it.

```blood sample=samples/ui/browser.blood#follow
```

### Reordering and layout shifts

Call `v.flip` inside a container to animate its direct children when a render reorders, inserts, removes or resizes siblings. It measures before paint and moves each child on an interruptible spring, snapping right away under reduced motion when `lane` is `.Geometry`.

```blood api=pkg/web/flip.blood#FlipAxis,FlipOptions,View.flip
```

`fade_enter` fades newly added children in once the container already has visible items, and `fade_exit` keeps removed children in place as `inert` clones while they fade out. Set `target` to a CSS selector to move matching descendants instead of the child itself, such as the cells inside a `<tr>`.

### Every frame

For a meter, a game or a drag, `App.tick` runs on every frame and writes straight to the page. It skips `draw`.

```blood sample=samples/ui/browser.blood#tick
```

To do something once on the next frame, ask for a single one:

```blood sample=samples/ui/browser.blood#frame
```

## Dialogs and popovers

```blood sample=samples/ui/browser.blood#dialog
```

These are the browser's own dialogs, so focus, `Esc` and the backdrop already work. `c.show_popover` does the same for an element with the `popover` attribute. To close a custom overlay only when someone clicks the backdrop itself, check `PointerEvent.is_self`, which is `true` when the event started on the element holding the handler rather than a child. For a dialog that comes with a title, a close button and its labels, use [`web.ui.Dialog`](/components/#dialogs).

## Keyboard shortcuts

```blood sample=samples/ui/browser.blood#keys
```

`mod: true` matches either `Cmd` or `Ctrl`, never both. A single key works too, as in `sub.shortcut("n", .New)`. A shortcut stays quiet while someone is typing. The page doesn't see the key, so an `n` that moves the focus to a field won't end up in it. `in_widget` is true when the focused element needs the key itself, such as a slider, a menu or a text field.

## Watching the page

```blood sample=samples/ui/browser.blood#observe
```

`media` reports the current match right away and again on every change. `intersect` tells you when an element scrolls into view, which is enough for an endless list. `page_restore` fires when the back button brings an old copy of the page back, so you can refresh its data. On an individual element such as an `<img>`, `v.on_load(msg)` and `v.on_error(msg)` send a message when it finishes loading or fails (`<iframe>` supports `v.on_load`, since browsers suppress iframe `error` events).

## Storage and clipboard

```blood sample=samples/ui/browser.blood#storage
```

A question and its answer are separate. `c.storage_get("draft")` asks, and `sub.storage("draft")` receives the answer. The key ties them together, so it has to match exactly.

`storage_set` takes text. To keep a struct, derive `std.Json`, store `std.json.encode(draft)` and read it back with `std.json.decode`.

### Larger data

`storage_set` has room for about 5 MB on the whole site, and drops a write that doesn't fit without an error. For bytes or bigger data, use IndexedDB, the browser's own database.

```blood sample=samples/ui/browser.blood#idb
```

One value can be up to 16 MB. To keep a [synced room](/sync/#keep-changes-after-the-tab-closes) this way, call the methods on the room instead.

## Talking to other islands

```blood sample=samples/ui/browser.blood#broadcast
```

`sticky: true` keeps the last value for islands that start later.

## Passkeys

`c.passkey_get` and `c.passkey_create` open the browser's own prompt, and `sub.passkey` receives the answer. The [auth page](/auth/#passkeys) shows them together with the server.

## Files

```blood sample=samples/ui/browser.blood#files
```

Reading fails with a clear error when a file is over the limit. The upload is an ordinary form post, so any server can read it.

## Untrusted HTML

To show an email or a preview that someone else wrote, put it in a frame that can't reach your page.

```blood sample=samples/ui/browser.blood#sandbox
```

The frame has its own empty origin, so it can't read your cookies. Scripts in it don't run unless you pass `allow_scripts: true`.

## Dates, numbers and currencies

The browser already knows how to write these in the reader's language. Send it a batch and get all the text back at once.

```blood sample=samples/ui/browser.blood#intl
```

`r.values` holds one string per item, in the same order.

## Canvas, WebGL2 and audio

`Cmds.canvas2d`, `Cmds.gpu` and `Cmds.audio` send binary command buffers to optional adapters (`blood-canvas2d.min.js`, `blood-gpu.min.js` and `blood-audio.min.js`). The boot script loads each adapter lazily on first use from `./blood-<name>.min.js` and runs queued commands in order once it arrives.

To point at another path, such as a hashed file, set `data-bw-cap-canvas2d`, `data-bw-cap-gpu` or `data-bw-cap-audio` on the island root, or add `<meta name="bw-cap-audio" content="/assets/…">` (and likewise for `gpu` or `canvas2d`) in `<head>`. Only root-relative (`/…`) and `./…` paths are accepted.
