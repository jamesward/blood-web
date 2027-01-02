---
title: Views
nav: Views
description: Draw elements, forms and whole pages with ordinary functions.
---

A view is a function that takes a `web.View` and adds elements to it.

```blood sample=samples/ui/views.blood#card title=card.blood
```

The block after `v.section(…)` draws what goes inside the section. To use this component in another view, call it: `task_card(task, mut v)`.

## Conditions and loops

Use `if` and `for`. There is no template language to learn.

```blood sample=samples/ui/views.blood#control
```

> [!WARNING]
> `return` inside an element's block leaves only that block. The code after the element still runs.

If the list can change while the page is open, use [`v.each`](/state/#lists) so each row keeps its identity.

## Elements

Common tags have a method with the same name, such as `v.main`, `v.h2`, `v.table` and `v.details`. A few general methods cover the rest.

```blood sample=samples/ui/views.blood#elements
```

| Method | Use it for |
| --- | --- |
| `v.section(…)` and friends | A common tag, with any of the options below |
| `v.cls(tag, class)` | Any tag with one class |
| `v.cls_text(tag, class, text)` | Any tag with one class and only text inside |
| `v.tag(tag)` | Any tag with no options |
| `v.el(tag, …)` | Any tag, with any of the options below |
| `v.void_tag(tag)` | A tag with nothing inside, such as `hr` or `wbr` |

### Options

`v.el` and every method named after a tag take the same options.

```blood api=pkg/web/types.blood#Attrs
```

`label` sets `aria-label`, and `decorative` hides the element from screen readers. For any other attribute, call `v.attr(name, value)` inside the block.

> [!WARNING]
> Options can't hold a string you build on the spot, so `class: "row-${n}"` doesn't compile. Use `v.cls`, or call `v.class` inside the block.

```blood sample=samples/ui/views.blood#classname
```

## Links and buttons

```blood sample=samples/ui/views.blood#links
```

A button's first argument names it among its siblings. Its second is the text, and its third is the [message](/state/) that a click sends. Use `button_with` when the button holds more than text.

For a copy button, tab or menu that needs no WebAssembly, use [`tap_button`](/tap/).

## Forms

Say what a finished form gives you, then draw its fields.

```blood sample=samples/ui/views.blood#form title=booking.blood
```

When someone submits the form, `on` receives `.Book(booking)` with everything filled in. `v.input` draws a field with its label, and its first argument is also the name that `form.get` looks for.

The form works before WebAssembly has loaded, and without it. The browser then posts the same fields to `/bookings`, and your server reads them with the same code:

```blood sample=samples/server/form.blood#post title=server.blood
```

`check_csrf` turns away a form that another website sent in your visitor's name. `see_other` moves the visitor on to another page, so a reload doesn't book the table twice.

## Fields your code can see

`v.input` keeps its text to itself until the form is submitted. Use `v.field` when your code needs every keystroke, or has to change the text.

```blood sample=samples/ui/views.blood#fields
```

The second argument names the field for screen readers and draws nothing. Put the field inside `v.label` to show a label.

### Field options

```blood api=pkg/web/types.blood#FieldOptions tab=v.field
```
```blood api=pkg/web/form.blood#InputOptions tab=v.input
```

`kind` is `.Text`, `.Area`, `.Email`, `.Password`, `.Number`, `.Search`, `.Tel`, `.Url` or `.Date`. `name` is what the form sends. It's the same as the key unless you change it.

For anything else, `v.field` takes a list, such as `attrs: [("maxlength", "200")]`. `v.input` can't do that yet.

### Showing a mistake

```blood sample=samples/ui/views.blood#error
```

`error` marks the field as invalid. `hint` ties it to the paragraph below, so a screen reader reads that text together with the field. You draw the text yourself, and `dom_id` is the `id` to give it.

## SVG

SVG and MathML tags work like any other tag.

```blood sample=samples/ui/views.blood#svg
```

## A whole page

`web.page` returns a complete HTML document. You can serve it from a [server](/deploy/#servers) or write it to a file with the [static site builder](/deploy/#static-sites).

```blood sample=samples/ui/views.blood#document title=home.blood
```

`web.Head` covers icons, social cards, font preloading, the web app manifest and `theme` (remembered `data-*` attributes restored before first paint by `blood-theme.min.js`, see [Tap](/tap/#theme)). Add anything else through `more`, for example `more: [web.Head.Tag.meta("robots", "noindex")]`.

## Safe by default

Text is escaped. Links accept only `http`, `https`, `mailto`, `tel` and relative URLs. Attributes that start with `on` are dropped.

```blood sample=samples/ui/views.blood#safety tab=Blood
```
```html tab=HTML
&lt;script&gt;alert(1)&lt;/script&gt;<a>Bad link</a><p></p>
```

To insert markup you already have, such as rendered Markdown, say that you trust it:

```blood sample=samples/ui/views.blood#trusted
```
