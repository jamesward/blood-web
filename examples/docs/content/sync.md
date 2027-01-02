---
title: Offline-first sync
nav: Offline-first sync
description: Show changes at once, keep them through a lost connection and send them to every open tab.
---

A synced room holds something that lives on your server, such as a task list. When someone makes a change, it appears in their tab right away. The room sends it in the background, tries again if the connection is gone and picks up everyone else's changes.

![One change on its way. It shows up at once, waits out a lost connection and then reaches the other tab.](diagram:sync-round)

What you see is the confirmed list with the waiting changes applied on top. The room keeps the two apart, which makes undoing simple. It drops the refused change and applies the others again.

![The server refuses the first change. The second one still counts.](diagram:sync-overlay)

## How it fits together

[Step 6 of the tutorial](/tutorial/#6-instant-offline-and-live) builds a complete synced app. These are its main pieces.

```blood sample=tutorial/step6/contract.blood#apply tab="A change"
```
```blood sample=tutorial/step6/tasks.blood#on tab="In the browser"
```
```blood sample=tutorial/step6/store.blood#push tab="Saving"
```
```blood sample=tutorial/step6/store.blood#pull tab="Reading"
```
```blood sample=tutorial/step6/server.blood#handlers tab="Routes"
```

`apply` says what a change does to the list. In the browser, `submit` shows a change and queues it, and `step` handles whatever comes back.

On the server, `apply_push` calls your function once for every new change. It skips the ones that arrived before, and it locks the room so two people can't save at the same moment. You save the change and answer:

| Answer | What happens |
| --- | --- |
| `.Accept` | Everyone hears about the change |
| `.Refuse("…")` | The change is undone in the browser, and your reason is there to show |

Your data and the answer are saved in one transaction, so you never get one without the other.

`room_push` and `room_pull` connect this to your routes. They check the request, call your code and send the reply. After a save, `room_push` also tells the other tabs to fetch what's new. If a custom push handler catches `sync.sql.BatchTooLarge { max, got }`, return `web.http.sync_batch_too_large_response(max, got)` for a `413 Payload Too Large` JSON reply with `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.

> [!WARNING]
> Check a change before you save it. `.Refuse` turns the change down, but it doesn't undo what your function has already written to the database.

## When something goes wrong

| When… | The room… |
| --- | --- |
| the connection drops | keeps every change and tries again, soon at first and then every 30 seconds |
| the reply gets lost | sends the change again, and the server skips it |
| you refuse a change | takes it off the screen and keeps the later ones |
| two people change the same thing | keeps the change that reached the server last |
| the live connection drops | asks for news every 15 seconds until it's back |
| a tab was away for over 1,000 changes | loads the whole list instead |
| someone's session ends | waits until they [sign in again](#signing-in-again) |
| the server has a newer version of your types | stops and tells you, so you can ask for a reload |

> [!WARNING]
> Changes are applied one after another and never merged. If two people edit the same paragraph, the second save replaces the first.

## Tell people where they stand

```blood sample=samples/ui/sync.blood#status
```

`.Stalled` means that five attempts failed in a row. The room keeps trying, and `retry_now` tries right away.

## Start with the list on the page

A new room is empty until the first answer arrives. To avoid that, read the list on the server and pass it in.

```blood sample=samples/server/sync.blood#first tab=Server
```
```blood sample=samples/ui/sync.blood#seeded tab=Browser
```

`seq` counts the changes the list already contains, so the room asks only for newer ones. Read both in one transaction, or a change that lands in between gets lost or applied twice.

## Keep changes after the tab closes

Waiting changes live in memory. To keep them when someone closes the tab, store a copy of the room in the browser's database.

```blood sample=samples/ui/offline.blood#state tab=State
```
```blood sample=samples/ui/offline.blood#load tab="Read the copy"
```
```blood sample=samples/ui/offline.blood#restore tab="Start from it"
```
```blood sample=samples/ui/offline.blood#save tab="Update it"
```
```blood sample=samples/ui/offline.blood#sign-out tab="Sign out"
```

Mount the room only once the copy has arrived, and call `save_copy` at the end of `on`. `scope` says who the copy belongs to. The room refuses a copy that was made for someone else.

> [!WARNING]
> Tabs of the same app overwrite each other's copy. If two of them close with unsent changes, only the last copy written comes back.

> [!NOTE]
> This keeps the data and not the page. blood-web has no service worker, so your site still doesn't open without a connection.

## Let the server fill in details

The server may know something the browser doesn't, such as when a note was saved. Give the room another type for what the server decided, and use `apply_push_events` to answer with it.

```blood sample=samples/ui/sync.blood#event tab=Types
```
```blood sample=samples/server/sync.blood#decide tab="What the server decides"
```
```blood sample=samples/server/sync.blood#push tab="Saving"
```

The browser applies `Change` while it waits and `Event` once the answer is in. To refuse a change here, return `.Err("…")`.

## A room for each person

The example above does this already. It names the room after the person who [signed in](/auth/#who-is-asking), never after something the browser sent. Do the same when you read the list and in the topic you give to `room_push`.

## Signing in again

When the server answers 401 or 403, the room stops sending and keeps its queue. Call `resume` once the person is back. If your app sends a token, set the new one first.

```blood sample=samples/ui/sync.blood#resume
```

> [!WARNING]
> Browsers can't add headers to a live connection. An app that sends a token instead of a cookie hears about other people's changes every 15 seconds, not right away.

## Restoring a backup

Open tabs have seen changes that an older copy of the database hasn't. Run this once after you restore it:

```blood sample=samples/server/sync.blood#restore
```

Every tab then loads the whole list again and sends the changes it still holds. Changes that were saved after the backup was made are gone, as with any database.

## Testing

What the room shows is plain data, so a test needs no browser and no server.

```blood sample=samples/ui/sync.blood#undo
```
