---
title: Build a full-stack app
nav: Tutorial
description: Start with a static page and finish with a task list that saves to a database, works offline and updates in every open tab.
---

You'll build one app in six steps. Each step adds a single idea and ends with something you can run.

| Step | What you add | The page downloads |
| --- | --- | ---: |
| [1](#1-a-static-page) | A page | 0 B |
| [2](#2-a-copy-button) | A button that copies the link | {{tap}} |
| [3](#3-a-counter) | A counter that runs in the browser | {{tasks3+tap+boot}} |
| [4](#4-a-task-list) | A form and a list | {{tasks4+tap+boot}} |
| [5](#5-save-to-a-database) | A server API and a database | {{tasks5+tap+boot+net}} |
| [6](#6-instant-offline-and-live) | Instant clicks, offline edits and live updates | {{tasks6+tap+boot+net}} |

Sizes are all the JavaScript and WebAssembly on the page, from a release build compressed with Brotli.

## Set up

[Install Blood](/#start-here), then get the code. blood-web isn't published as a package yet, so you'll work inside a copy of its repository.

```sh
git clone https://github.com/anomalyco/blood-web
cd blood-web
mkdir examples/tasks
```

Describe your app in `examples/tasks/package.blood`. This lists everything the finished app needs, so you only write it once.

```blood sample=tutorial/step6/package.blood#file title=examples/tasks/package.blood
```

`caps` is what the app is allowed to touch: the network, files, a clock and so on. A package that uses something it didn't ask for won't compile.

Then add `"examples/tasks"` to `members` in `workspace.blood`.

> [!TIP]
> Every step is also in the repository, finished, under `examples/docs/tutorial`. To try one, use its package name in the commands below, such as `tasks4` instead of `tasks`.

## 1. A static page

```blood sample=tutorial/step1/server.blood#file title=examples/tasks/server.blood
```

```sh
blood run tasks.main
```

Open [localhost:8080](http://localhost:8080). `v` is the page being written, and each call on it adds an element. `.Static` sends a security policy that forbids scripts, and there are none to forbid.

When you change something, stop the server with `Ctrl+C` and run it again. Once you're building your own app, [hot reload](/deploy/#hot-reload) does that for you.

## 2. A copy button

Copying a link takes a little JavaScript, but you don't have to write it. Change these two parts of `server.blood`:

```blood sample=tutorial/step2/server.blood#home tab=Page
```
```blood sample=tutorial/step2/server.blood#routes tab=Routes
```

`tap_button` writes an ordinary button with a note in its attributes, and a {{tap}} script acts on the note. [Tap](/tap/) can also run tabs, menus and a theme switch.

That script is compiled into your server. `serve_runtime_prefix` hands it out, so there's nothing to install or copy.

## 3. A counter

Now for something with state. A component is a `State`, a list of messages that can change it, and two functions.

```blood sample=tutorial/step3/counter.blood#file title=examples/tasks/counter.blood
```

`on` changes the state and `draw` shows it. The browser calls `bw_call` for every event. It looks the same in every app.

In `server.blood`, mount the counter on the page and serve its WebAssembly:

```blood sample=tutorial/step3/server.blood#home tab=Page
```
```blood sample=tutorial/step3/server.blood#routes tab=Routes
```

There are two things to build now, the part for the browser and the server:

```sh
blood build tasks.bw_call -o target/tasks.wasm --emit cdylib \
  --target wasm32-unknown-unknown --dev
blood run tasks.main
```

Open the network panel in your browser and click plus. Nothing appears, because the click runs entirely inside the tab. The server also called `draw`, once, to write the first HTML, so the number was on the page before any code arrived.

## 4. A task list

Rename `counter.blood` to `tasks.blood`. Keep `app` and `bw_call`, and replace the rest:

```blood sample=tutorial/step4/tasks.blood#state tab=State
```
```blood sample=tutorial/step4/tasks.blood#on tab=Updates
```
```blood sample=tutorial/step4/tasks.blood#draw tab=View
```

Build and run again, or try it here:

![Step 4, running in this page. Its code loads when you first touch it.](demo:tasks)

`.Add` takes its title from the submitted form. `draft` is there so that `on` can empty the field afterwards.

`v.each` needs a key for every row, here the task's id. The key tells the framework which row is which when the list changes, so it can keep a row's focus and its half-typed text.

You can test all of this without a browser. The test types, submits and clicks the way a visitor would:

```blood sample=tutorial/step4/tasks.blood#test title=examples/tasks/tasks.blood
```

`1/done` is the checkbox `done` inside the row with key `1`. If nothing there reacts, the call returns `false` and the test fails.

```sh
blood test examples/tasks
```

Reload the page and the tasks are gone. They only exist in the tab.

## 5. Save to a database

The browser and the server have to agree on what they send each other. Write that down once, in a file they both compile.

```blood sample=tutorial/step5/contract.blood#file title=examples/tasks/contract.blood
```

### The server

Put the queries in a new file, `store.blood`. The other three tabs go in `server.blood`.

```blood sample=tutorial/step5/store.blood#file tab=store.blood
```
```blood sample=tutorial/step5/server.blood#handlers tab=Handlers
```
```blood sample=tutorial/step5/server.blood#routes tab=Routes
```
```blood sample=tutorial/step5/server.blood#main tab=main
```

Inside `sql"…"`, `${title}` is sent to the database separately from the query, so nobody can type their way out of it.

`serve` connects a function to an endpoint from the contract. It turns away requests from other websites, oversized bodies and broken JSON before your code sees them, and it won't compile if you answer with the wrong type. It can't know that a title of only spaces is no title, so you check that yourself. The page doesn't show the reason yet. That comes in step 6.

### The browser

Replace these parts of `tasks.blood`. `Task` now comes from the contract. Delete the test from step 4 too, because it expects a plain list.

```blood sample=tutorial/step5/tasks.blood#state tab=State
```
```blood sample=tutorial/step5/tasks.blood#on tab=Updates
```
```blood sample=tutorial/step5/tasks.blood#draw tab=View
```
```blood sample=tutorial/step5/tasks.blood#app tab=App
```

A [`Query`](/rpc/) holds a value that lives on the server. `on_mount` asks for the list once the page is running, and `listen` turns each answer into a message. After a save, `refresh` asks for the list again. If an older one is still on its way, `refresh` drops it, since it may be out of date.

`bw_call` changes too. `dispatch_bare` can't make requests and doesn't warn you, so switch to `dispatch_prod`.

Build both parts and run. Your tasks now survive a reload, and a restart of the server.

## 6. Instant, offline and live

Two things are still wrong. Every click waits for two trips to the server, and a second tab doesn't notice a change until you reload it.

A synced room fixes both. It applies each change in the tab at once, sends it in the background, and tells the other tabs.

### The contract

```blood sample=tutorial/step6/contract.blood#file title=examples/tasks/contract.blood
```

A change now knows how to apply itself to the list, which is how the browser can show the result right away. Ids become text made by the browser, because a new task needs one before the server has heard of it.

### The server

`store.blood` and `server.blood` change again.

```blood sample=tutorial/step6/store.blood#file tab=store.blood
```
```blood sample=tutorial/step6/server.blood#handlers tab=Handlers
```
```blood sample=tutorial/step6/server.blood#routes tab=Routes
```
```blood sample=tutorial/step6/server.blood#main tab=main
```

A phone that loses its connection sends the same change again. `apply_push` skips it, so nothing is saved twice. `.Refuse` turns a change down and says why.

The new `/live` route keeps a connection open to each tab. After every save, `room_push` sends a small message down it, and the tabs fetch what's new.

### The browser

The last change is in `tasks.blood`.

```blood sample=tutorial/step6/tasks.blood#state tab=State
```
```blood sample=tutorial/step6/tasks.blood#on tab=Updates
```
```blood sample=tutorial/step6/tasks.blood#draw tab=View
```

`submit` shows the change and queues it. `step` handles whatever comes back. If the server refused a change, the room has already undone it by then, and you show the reason.

### Try it

Ids were numbers and are now text, so start with a new database. Then build and run as before.

```sh
rm tasks.db*
```

1. Open two tabs. Add a task in one and it appears in the other.
2. Add a task that is only a space. It shows up, then disappears with a reason.
3. Stop the server, tick a few tasks, and start it again. The changes arrive.

> [!WARNING]
> Changes that haven't been sent live in the tab's memory. If you close the tab while you're offline, they're lost, unless you [keep a copy](/sync/#keep-changes-after-the-tab-closes).

## Your own project

Outside this repository, blood-web comes from Git. An island on its own needs one package:

```sh
blood new app && cd app
blood pkg add https://github.com/anomalyco/blood-web.git --branch dev --path pkg/web
```

Then add `ffi: Ffi { symbols: ["bw_call"] }` to `package.blood`, so the island may export its entry function.

An app with a server needs a few more packages, and permission for the ones they bring along. Start from this `package.blood`, then run `blood pkg lock`.

```blood sample=content/own-package.txt#file title=package.blood
```

Add the other packages from the [list above](#set-up) in the same way when you need them. `package.lock` keeps you on one commit until you run `blood pkg update`.

## Where to go next

- Everyone shares one list so far. [Auth & security](/auth/) gives each person their own.
- [Hot reload](/deploy/#hot-reload) shows your changes as soon as you save.
- [Offline-first sync](/sync/) explains what the room does when two people edit at once.
- [Static sites & servers](/deploy/) covers release builds and going live.
