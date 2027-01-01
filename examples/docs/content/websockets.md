---
title: Live streams & WebSockets
nav: Streams and WebSockets
description: Send updates to the page as they happen, one way or both ways.
---

Pick the simplest one that does the job.

![With a stream, the page opens the connection and then only listens. With a WebSocket, either side can send at any time.](diagram:live)

| You want to… | Use |
| --- | --- |
| tell the page when something changes | [A live stream](#live-streams) |
| let people edit the same data | [A synced room](/sync/) |
| send many small messages both ways, as in a chat or a game | [A WebSocket](#websockets) |

## Live streams

The page opens one request and leaves it open. The server writes to it whenever something happens.

```blood sample=samples/ui/live.blood#browser tab=Browser
```
```blood sample=samples/server/live.blood#server tab=Server
```

`"queue"` is a topic. `publish` reaches everyone who subscribed to it. To run a server with streams, start it as in [step 6 of the tutorial](/tutorial/#6-instant-offline-and-live).

If the connection drops, the browser opens it again. Anything sent in between is lost, so load the current value when `.Open` arrives.

> [!WARNING]
> Topics live in the memory of one server. If you run two, each of them only reaches its own visitors.

## WebSockets

### In the browser

```blood sample=samples/ui/chat.blood#listen tab=Connect
```
```blood sample=samples/ui/chat.blood#state tab=State
```
```blood sample=samples/ui/chat.blood#on tab="Send and receive"
```

The socket stays open for as long as `listen` asks for it. Its name, `"chat"`, tells the commands which socket you mean. To send bytes, use `socket_send_bytes`. They arrive as `.Binary`.

Without `reconnect: true`, a dropped socket stays closed. With it, the first retry comes after half a second and the wait doubles up to ten seconds. Messages you send in the meantime wait in line, up to 64 of them. If the server closes with code 1000 (finished) or 1008 (not allowed), the browser doesn't try again.

### On the server

Any website can open a WebSocket to your server, and the browser attaches your visitor's cookies. `ws_upgrade` lets in only the address you name.

```blood sample=samples/server/chat.blood#upgrade
```

| It refuses | With |
| --- | ---: |
| A page from another address, or from none | 403 |
| A request that isn't asking for a WebSocket | 426 |
| Any socket, if your server handles HTTPS itself instead of a proxy | 501 |

> [!WARNING]
> blood-web stops here. Once the socket is open, you read the messages, answer the pings and send to everyone yourself, with `http.ws_decode_frame` and `http.ws_encode_frame`. A live stream, with ordinary requests going the other way, takes far less code.

### Testing

```blood sample=samples/ui/chat.blood#test
```
