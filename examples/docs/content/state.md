---
title: State and events
nav: State and events
description: Keep state in one struct, change it in one function and draw it in another.
---

```blood sample=samples/ui/state.blood#timer title=timer.blood
```

- `State` holds everything that can change.
- `Msg` lists everything that can happen.
- `on` handles a message. It is the only place that changes the state.
- `draw` writes the HTML for the current state.

A click sends a message, `on` updates the state, `draw` runs again and the browser gets the differences. There are no hooks and no dependency lists.

![Every change goes around the same way, whether a click or a timer starts it.](diagram:loop)

## Commands

`on` can't reach the browser or the network by itself. It asks through `c`, and the framework does the work after `on` returns. The timer above uses `c.focus` to move the keyboard focus. You'll use the same `c` to [fetch data](/rpc/), [open a dialog](/browser/#dialogs-and-popovers) or [save a draft](/browser/#storage-and-clipboard).

To send another message from `on`, use `c.send(.Reset)`. If messages keep sending each other, the framework stops after 16 rounds, and `faults()` tells you so in a [test](#testing).

## Subscriptions

A command asks for one thing now. A subscription listens for as long as you want it: a timer, a keyboard shortcut, a live stream or a reply from the server.

```blood sample=samples/ui/state.blood#listen
```

`listen` runs after every change and lists what should be active in the current state. When `running` turns false, the timer is no longer on the list, so the framework stops it. You never clean up by hand.

`sub.every` repeats. `sub.after` fires once, and again when its key changes. [Toasts](/components/#toasts) use it to disappear after four seconds.

## Starting data

Use `App.from` when the component starts from data that the page passes in.

```blood sample=samples/ui/props.blood#props tab=inbox.blood
```
```blood sample=samples/ui/props.blood#page tab="The page"
```

`init` runs on the server and again in the browser, so it has to give the same answer in both. `on_mount` runs only in the browser, after the framework has taken over the server's HTML. That makes it the right place to read the clock, the address bar or saved data.

The server writes this data into the page, and the browser reads it from there. That's why `bw_call` passes plain `app()`.

> [!WARNING]
> `Props` travel inside the page's HTML, where anyone can read them. Don't put secrets there.

## Lists

```blood sample=samples/ui/parts.blood#each
```

`v.each` takes a key for every item. When a row moves, its key lets the framework move the existing element, so it keeps its focus and its text cursor.

If you look items up by ID, store them in `web.Keyed`. It keeps their order and edits one in place.

```blood sample=samples/ui/parts.blood#keyed
```

## State that only the view needs

Some state isn't worth a message, such as whether a help text is open. Keep it next to the element that uses it.

```blood sample=samples/ui/parts.blood#local
```

It disappears when the view stops asking for it. Anything you want to save, share or test belongs in `State`.

## Splitting a screen

A component can have its own state and messages, and know nothing about the screen it's on.

```blood sample=samples/ui/parts.blood#child title=filter.blood
```

The screen around it stores the filter's state, and has one message that carries whatever the filter sends:

```blood sample=samples/ui/parts.blood#parent title=tasks.blood
```

`v.scope` draws the filter and wraps each of its messages in `.Filter(…)`. The screen's `on` unwraps them and hands them back, along with the part of the state that belongs to the filter. The scope also has a name, so two filters on one screen never mix up their fields.

### A part that loads its own data

Commands and subscriptions have a `scope` too. This screen draws the [notes component](/rpc/) with `v.scope` as above, and lets it fetch its own list:

```blood sample=samples/ui/nested.blood#nested
```

> [!WARNING]
> `web.Id.root()` is always the top of the island, even inside a scope. To focus something in the filter, spell out the way there: `web.Id.root().child("filter").child("text")`.

## Skipping unchanged parts

Drawing a few hundred elements takes no time you would notice. For a long list, `v.memo` skips a part whose version number is the same as last time.

```blood sample=samples/ui/parts.blood#memo
```

Raise `rev` whenever the item changes. A `rev` of 0 turns the memo off.

## Testing

`web.TestApp` runs a component without a browser.

```blood sample=samples/ui/state.blood#test
```

You find an element by its key. For one inside another, write the path. `filter/clear` is a button in a scope, and `add/title` is a field in a form. If nothing there reacts, you get `false`, so a button that lost its message fails the test.

| To… | Call |
| --- | --- |
| press a button | `click("filter/clear")` |
| double-click an element | `double_click("7/title")` |
| type into a field | `input("add/title", "Milk")` |
| change a `<select>` or control | `change("filter/sort", "new")` |
| tick a checkbox | `toggle("7/done", true)` |
| press or release a key | `key_down("add/title", "Enter")` or `key_up(...)` |
| move focus in or out | `focus("add/title")` or `blur("add/title")` |
| move the pointer in or out | `hover("7/row")` or `unhover("7/row")` |
| submit a form | `submit("add", [("title", "Milk")])` |
| let a timer fire | `tick("tick")` |
| press a shortcut | `shortcut("n")` |
| answer a request | `reply_json(id, 200, value)` |
| send a message yourself | `send(.Reset)` |

`key_down` and `key_up` also take optional `KeyOptions` flags (`shift`, `ctrl`, `alt`, `meta`, `composing`, `repeat`). Then look at `state()` or `render_html()`. A request waits in `pending_fetches()` until you answer it. Commands for the browser, such as `c.focus` or `c.storage_get`, do nothing in a test, so send the message that their answer would bring.

These tests run with `blood test` in milliseconds.
