---
title: Data & typed RPC
nav: Data and typed RPC
description: Describe each request once and share the types between the browser and the server.
---

Write down every request in one file that the browser and the server both compile. Rename a field and both sides stop building, instead of failing in front of a visitor.

```blood sample=samples/ui/notes.blood#contract title=contract.blood
```

An `Endpoint` names what goes in, what comes back and what can go wrong. `Endpoint<(), Vec<Note>>` sends nothing and returns a list.

![Everything that crosses is in the contract, even the refusal of the second save.](diagram:contract)

## Loading data

A `Query` holds a value that lives on the server. A `Mutation` follows a change on its way there.

```blood sample=samples/ui/notes.blood#state tab=State
```
```blood sample=samples/ui/notes.blood#listen tab=Replies
```

Ask for the list once the component is running:

```blood sample=samples/ui/notes.blood#load
```

The answer arrives as a message. Give it to the query, which decodes it and drops it if it belongs to an older request:

```blood sample=samples/ui/notes.blood#listed
```

Then draw whichever state you're in:

```blood sample=samples/ui/notes.blood#draw
```

`waiting` is true while a newer answer is on its way. A failed refresh doesn't lose the old value either. It's in `.Failed { prev, .. }`.

### When the page already has the data

If the server drew the list, pass the same list to the component and start from there. `load` sees that it has the answer and sends nothing.

```blood sample=samples/ui/notes.blood#seeded
```

### Search

Loading something different cancels the previous request, so a slow old answer can't replace a new one. `keep_previous` leaves the last results on screen until then.

```blood sample=samples/ui/notes.blood#search tab=Search
```
```blood sample=samples/ui/notes.blood#find tab=Contract
```

## Saving a change

```blood sample=samples/ui/notes.blood#save tab=Send
```
```blood sample=samples/ui/notes.blood#saved tab=Receive
```

`receive` takes the endpoint, so it knows how to read both answers, the saved note and your `NoteError`. It returns `true` once the note is saved. `refresh` then asks for the list again. If an older request is still on its way, `refresh` drops it, because that answer may have left before your note was saved.

A second `run` is ignored while the first is still going, which is what you want when someone clicks Save twice. If every click counts, pass `single_flight: false`, and the newest one wins.

For changes that should show up before the server answers, use a [synced room](/sync/).

## Showing what went wrong

```blood sample=samples/ui/notes.blood#form
```

`.Domain` holds the error type from your contract. The rest are the same for every request:

| Error | When |
| --- | --- |
| `.Unauthorized`, `.Forbidden` | 401 and 403 |
| `.NotFound`, `.Conflict`, `.RateLimited` | 404, 409 and 429 |
| `.BadRequest` | 400, 413, 415 and 422 |
| `.Server` | Any 5xx |
| `.Net` | Offline, timed out, cancelled, unreadable, or any other status |

## Answering on the server

```blood sample=samples/server/notes.blood#create tab=Create
```
```blood sample=samples/server/notes.blood#list tab=List
```
```blood sample=samples/server/notes.blood#routes tab=Routes
```

`serve` takes the same endpoint as the browser. The compiler checks what your code gets, what it returns and the type of its errors, so the two sides can't drift apart. `serve_empty` does the same for a request without a body.

Answer with `.Ok(…)`, with `.created(…)` for a 201, or with `.err(409, …)` and one of your own errors. Anything that shouldn't happen, such as a lost database, ends up in `catch`. Here, `failed` keeps the details in your log and tells the visitor only that something went wrong.

Bad requests never reach your code:

| `serve` refuses | With |
| --- | ---: |
| The wrong method | 405 |
| A request from another website | 403 |
| A body over 1 MB | 413 |
| The wrong content type | 415 |
| Broken JSON or a missing field | 400 |

`serve` tells other websites apart by the `Origin` header, which browsers add to every save. `curl` and your own tests have to send it too, or they get the 403.

Change the limits with options, such as `web.http.serve(notes.create_note(), req, max_body_bytes: 5_000_000)`. Every reply says `no-store`, so nobody's data ends up in a cache. On the browser side, `Request` also defaults to `CacheMode.NoStore`; call `Request.with_cache` with `.Default`, `.Reload`, `.NoCache`, `.ForceCache` or `.OnlyIfCached` (which also sets `mode: "same-origin"`) when calling a cacheable route.

> [!WARNING]
> In `routes`, you still write the method and pick the handler yourself. If they don't match the endpoint, every request gets a 405 or a 400. One test that sends a real request finds that.

## JSON or Wire

Endpoints use JSON unless you ask for `web.Wire`, blood-web's own binary format. Derive `web.Wire` on your types and add `.wire()` to the endpoint. The one-line helpers only speak JSON, so Wire takes a few more calls.

| | JSON | Wire |
| --- | --- | --- |
| Send | `request_json` | `request_wire` |
| Read the answer | `receive` | `receive_with` and `decode_wire` |
| Answer on the server | `serve` | `decode_wire_req` and `encode_wire_reply` |
| Readable in the network panel | Yes | No |
| Old page, new server | Depends on what changed | Refused with 426 |

Stay with JSON when anyone else calls your API. Wire suits large or frequent messages between two halves that you ship together.

## Testing both halves

```blood sample=samples/ui/notes.blood#test tab=Browser
```
```blood sample=samples/server/notes.blood#test tab=Server
```
```blood sample=samples/server/notes.blood#post tab="Sending a request"
```

`blood test` runs both. The first needs no browser, and the second sends real requests to your routes without opening a port, with a database in memory.
