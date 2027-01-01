---
title: Websites and apps in Blood
nav: Introduction
description: Write the page, the interactive parts and the server in one language. You write no JavaScript, and each page downloads only what it uses.
---

```blood sample=samples/ui/intro.blood#counter title=counter.blood
```

This is a complete interactive component. The server calls `draw` to write the HTML, so people can read the page right away. The browser then downloads the same code as WebAssembly and answers every click itself. No click waits for the network.

## If you know another framework

| You know | What will feel familiar |
| --- | --- |
| React | State goes in and a view comes out. The framework compares it with the last one and changes only what differs. Every update goes through one function, like a reducer. |
| Next.js | Pages render on the server. The browser calls your server through types that both sides share. |
| Astro | Pages are plain HTML. Only the parts you mark as interactive load any code. |

> [!NOTE]
> This isn't HTMX or LiveView. Those ask the server what to show after an interaction. Here the server is involved only when you load or save data.

## Pay for what a page does

![What the smallest page of each kind downloads on top of its HTML. One square is a kilobyte, compressed with Brotli.](diagram:levels)

A page is plain HTML until you add something to it. A copy button, tab bar, menu or theme switch adds one tiny ready-made script, with no custom logic and no WebAssembly. Your own Blood code goes to the browser only when you put an App on the page.

You choose for each page, so an article can stay at 0 B on a site whose editor is an App.

| If the page… | Use | Learn it in |
| --- | --- | --- |
| shows text, links and forms that post to a server | Static HTML | [Views](/views/) |
| has copy buttons, tabs, a menu or a theme switch | Built-in actions | [Small actions](/tap/) |
| keeps state, loads data or updates live | Interactive app | [State and events](/state/) |

## Start here

Install Blood on macOS or Linux:

```sh
curl -fsSL https://blood-lang.org/install.sh | sh
```

Then [build a task list](/tutorial/). It starts as a static page and ends as an app that saves to a database and updates in every open tab. If you'd rather see the machinery first, read [how it works](/how-it-works/).

> [!WARNING]
> blood-web is experimental, and any release can break your code. [What's missing](/limits/) lists the gaps.
