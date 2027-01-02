---
title: Islands
nav: Islands
description: Put an interactive component on a page and choose when its code loads.
---

An island is a component mounted on a page that is otherwise plain HTML.

```blood sample=samples/ui/islands.blood#mount title=product.blood
```

The server writes the island's HTML into the page along with everything else. `src` is the address of its WebAssembly file, and `boot` says when to load it. To hand it data from the page, see [Starting data](/state/#starting-data).

## When the code loads

![Each island loads at its own moment. The rest of the page never loads any code.](diagram:islands)

| `boot` | The code loads… |
| --- | --- |
| `.Eager` | right away. This is the default. |
| `.Idle` | once the browser has nothing better to do |
| `.Visible` | when the island scrolls into view |
| `.Interact` | when someone points at the island, tabs to it or clicks it |
| `.Manual` | when [another island asks for it](#waking-an-island-from-another-one) |

### Clicks before the code arrives

With `.Interact`, the framework remembers the last click and replays it once the island is running. In the other modes, a click on a button does nothing until the island is ready.

Forms are safe in every mode. A form with an `action` posts to the server, as it would without the island. A form without one is held and delivered as soon as the island runs.

> [!WARNING]
> Text typed before the code arrives stays in the field, but your state doesn't hear about it until the next keystroke. When a form is submitted, read its values from the form, as the [tutorial](/tutorial/#4-a-task-list) does.

## Build the WebAssembly file

An island's package exports one function, `bw_call`, and the framework calls it for every event.

```blood sample=demos/app/app.blood#export tab=counter.blood
```
```blood sample=demos/app/package.blood tab=package.blood
```

Compile it with these flags:

```sh
blood build counter.bw_call -o target/counter.wasm --emit cdylib \
  --target wasm32-unknown-unknown --opt z --lto full
```

### Pick a dispatcher

Three functions can sit inside `bw_call`. Choose the smallest one that covers what the island uses.

| Function | What it adds | `counter.wasm` |
| --- | --- | ---: |
| `web.host.dispatch_bare` | State, events, forms and focus | {{app-counter}} |
| `web.host.dispatch_prod` | Requests, timers, shortcuts and browser features | {{app-counter-prod}} |
| `web.host.dispatch` | Animation and hot reload. Use it while you develop. | {{app-counter-dev}} |

Sizes are for a release build compressed with Brotli. The framework's own script adds {{boot}} to the page.

If an island animates, you can stay on `dispatch_prod` and pass `true` as its last argument.

> [!WARNING]
> `dispatch_bare` ignores everything it doesn't support, without an error. If a timer never fires or a request never leaves, check this first.

### Let the build write it

`bw_call` looks the same in every app. A build program can write it for you, in a package of its own:

```blood sample=samples/server/site.blood#entry title=build.blood
```

The result uses `dispatch_prod`. Add `motion: true` if the island animates, `mode: .Bare` for the smallest one, or `profile: .Dev` while you develop. List the new folder under `members` in `workspace.blood` and build it like any other island.

## Several islands in one file

Islands that appear on the same page can share a file, and with it most of their code.

```blood sample=samples/many/many.blood#many
```

Give each mount the same `src`. The name you passed to `App.new` tells them apart. While you develop, use `dispatch_all` for [hot reload](#keeping-state-while-you-edit).

You can also mount one component twice. Each copy keeps its own state, and the browser downloads the file once.

## Browser-only islands

A map or a text editor may have nothing useful to draw on the server. With `client_only`, the server leaves the space empty and the island fills it when it loads.

```blood sample=samples/ui/islands.blood#clientonly
```

Give that space a fixed height in CSS, or the page will jump when the island appears. If a `client_only` island (or one that only starts animating after the first render) uses motion, pass `motion: true` to `v.mount` (`MountOptions.motion`) so the browser preloads the motion script alongside the island.

## Waking an island from another one

```blood sample=samples/ui/islands.blood#wake
```

A chat panel mounted with `.Manual` costs nothing until someone opens it. When it starts, it receives `data` as a [broadcast](/browser/#talking-to-other-islands) on `topic`.

## Keeping state while you edit

[Hot reload](/deploy/#hot-reload) replaces the running WebAssembly each time you save and keeps the current state, so a half-filled form stays half-filled. It needs two things: `State` has to derive `web.Wire`, and `bw_call` has to use `dispatch`. With another dispatcher, the island stops responding after the first swap.

If you change the fields of `State`, the island starts over, unless you convert the old value with `App.migrate`.
