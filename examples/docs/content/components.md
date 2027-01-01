---
title: Ready-made components
nav: Ready-made components
description: A combobox, dialogs, popovers, sorting, toasts and more from the optional web.ui package.
---

A list you can search or a row you can drag has to work with a mouse, a finger, a keyboard and a screen reader. The optional `web.ui` package has seven components that do.

![A shopping list that uses all seven. Its code loads when you first touch it.](demo:kit)

| Component | What it does |
| --- | --- |
| [`Combobox`](#a-component-in-your-state) | Filters a list while you type |
| [`segmented`](#one-of-a-few) | Picks one of a few choices |
| [`Sortable`](#sorting) | Moves rows by dragging or with the arrow keys |
| [`InlineEdit`](#renaming-in-place) | Turns text into a field when you click it |
| [`Dialog`](#dialogs) | Asks something before the page goes on |
| [`Popover`](#popovers) | Opens a panel next to a button |
| [`ToastQueue`](#toasts) | Shows short messages in a corner |

You download only the ones you use. The list above has all of them and is {{kit}}.

## A component in your state

Each component is a value in your state and has its own event type. `draw` puts it on the page and sends you its events. `step` handles them.

```blood sample=samples/ui/kit.blood#combobox title=weather.blood
```

`step` takes care of typing, the arrow keys, `Enter`, `Esc` and leaving the field. It returns something only when your app has work to do, which here means someone picked a city.

> [!WARNING]
> `draw` and `step` take the same options. If you pass `filter: .External` to one, pass it to the other as well.

With `filter: .External` the list shows what you give it. Use that when the matches come from your server, and fetch new ones each time `step` returns `.QueryChanged(text)`.

## Dialogs

```blood sample=samples/ui/kit_more.blood#dialog
```

`show_modal` needs the id of the element. That is `web.Id.root()` plus the key you gave `draw`, with the key of each keyed parent in between.

## Popovers

```blood sample=samples/ui/kit_more.blood#popover
```

The browser opens the panel itself, and closes it on `Esc` or a click outside. `step` keeps track of both, which is how `hide` knows what to close. To do something when the panel opens, such as loading its contents, look for `.Toggle { open, .. }` before you pass the event on.

## Sorting

```blood sample=samples/ui/kit_more.blood#sort
```

`row_attrs` marks the row a dragged item would land on, and `draw_live` tells screen readers where it is. To sort from the keyboard, focus a handle in the list above and press `Space`. Move with `↑` and `↓`, then press `Space` again.

## Renaming in place

```blood sample=samples/ui/kit_more.blood#rename
```

`Enter` saves, `Esc` cancels and leaving the field saves too. The field stays open until you call `accept`, so you can wait for a server first. `rev` makes sure a late answer can't close an edit that started after it.

## One of a few

```blood sample=samples/ui/kit_more.blood#segmented
```

`segmented` keeps no state of its own. You store the index of the chosen one.

## Toasts

```blood sample=samples/ui/kit_more.blood#toast
```

A toast stays until you dismiss it. The timer in `listen` does that after four seconds. A toast with `tone: .Danger` is read out by screen readers right away.

The `0` is the current time. It only matters if you remove old toasts with `prune_expired` instead of a timer.

## Styles

The components come without styles. The package has a stylesheet you can add to your page:

```blood sample=samples/server/site.blood#kit
```

Colors, spacing and corners are variables. They start dark and turn light with `data-theme="light"` on the `<html>` element, the same attribute the [theme button](/tap/#theme) sets.

```css
:root {
  --bw-accent: oklch(0.7 0.17 22);
  --bw-radius-md: 10px;
}
```

To restyle one part, use its class and its state, for example `.bw-dialog[data-state="open"]`.

> [!WARNING]
> Any rule of yours that isn't in a CSS layer beats the package's stylesheet, even a plain `button { padding: 0 }`. Put general rules like that in a layer that loads first, such as `@layer reset { … }`.
