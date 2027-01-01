---
title: Direct mode (Slots)
nav: Direct mode (Slots)
description: A lower-level way to write one component, for a widget that has to be tiny or a list with thousands of rows.
---

> [!NOTE]
> You don't need this page to build an app. The rest of these docs use [App](/state/) for everything.

With App, you describe a component and the framework finds what changed. With Slots, you name the parts that can change and write to them yourself. There is nothing to compare, so it is smaller and does less work. In return, keeping the page correct is your job.

![One click on a counter, in each style.](diagram:app-vs-slots)

These two counters do the same thing. Click them.

![Each counter loads its code when you first touch it.](demo:counters)

```blood sample=demos/slots/slots.blood#counter tab=Slots
```
```blood sample=demos/app/app.blood#counter tab=App
```

1. `mount` builds the HTML once. `text_slot` and `element_slot` mark the places you will come back to.
2. `on` changes the state and then writes to those places.

Nothing else runs. If you forget to write, the page keeps showing the old value.

## When it's worth it

- **One tiny widget on a page that needs nothing else.** The framework script and the smallest counter are {{slots-counter+boot-slots}} together, instead of {{app-counter+boot}}.
- **One flat list with thousands of rows**, when drawing them all is measurably slow. Try [`v.memo`](/state/#skipping-unchanged-parts) first.

> [!NOTE]
> The smallest counter writes its template as an HTML string. The builder shown above is easier to read and brings the total to {{slots-builder+boot-slots}}.

## What you give up

| | App | Slots |
| --- | --- | --- |
| Keeping the page in step with the state | The framework does it | You do it |
| Requests, timers, animation, browser features | Yes | No, only events on elements |
| [Ready-made components](/components/) | Yes | No |
| Putting it on a page | `v.mount` | [By hand](#mounting) |

## Lists

```blood sample=samples/ui/rows.blood#list title=table.blood
```

`sync_spawn` compares keys, never HTML. It creates a row for each new task, calls your second function for the ones it knows, moves what changed place and removes the rest.

## Writing only when a value changed

The `sync_` functions remember the last value and skip the write if it is the same.

```blood sample=samples/ui/rows.blood#sync
```

There is one for text, numbers, attributes, classes and properties.

## Mounting

The entry function has the same shape as for an App, with the three functions passed in directly:

```blood sample=demos/slots/slots.blood#export
```

`v.mount` only accepts an App, so write the element around the island yourself:

```blood sample=site/diagrams.blood#slots-island
```

On a page where every island uses Slots, load the smaller framework script. It is {{boot-slots}} instead of {{boot}}:

```blood sample=samples/server/site.blood#slots-page tab="Static site"
```
```blood sample=samples/server/site.blood#slots-script tab="Your own server"
```
