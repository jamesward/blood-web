---
title: What's missing
nav: What's missing
description: What blood-web leaves out on purpose, what isn't built yet and what to do in the meantime.
---

blood-web is experimental. Names and behavior change from one commit to the next, and old code isn't kept working. Pin the commit you use, and read what changed before you move to a newer one.

## Before you choose it

- The smallest `App` island costs {{app-counter+boot}}, including the framework's script. If a page only needs a menu or a copy button, use [Tap](/tap/) for {{tap}}.
- An island runs its code once before it can answer the first click. It doesn't pick up where the server left off.
- Blood is a young language. You'll find fewer libraries, tools and answers than for TypeScript.

## Left out on purpose

| You won't find | Because |
| --- | --- |
| Routes that come from file names | A route is a line of code, so you can read them all in one place. |
| Functions that look local but run on the server | Every request is an [endpoint](/rpc/) you wrote down, so you can see what crosses the network. |
| Server components | A page has two kinds of parts, HTML and islands. A third kind would be one more thing to learn and to debug. |
| npm packages | Neither the framework nor your app needs Node or a bundler. |

## Not built yet

| Missing | Until then |
| --- | --- |
| Published releases | [Add blood-web from its repository](/tutorial/#your-own-project). |
| Cryptography that an outside expert has checked | Use [AWS-LC](/auth/#set-up) on a real site. |
| Codes from an authenticator app | Use [passkeys](/auth/#passkeys), or [sign in with a service](/auth/#signing-in-with-another-service) that has them. |
| Opening your site without a connection | [Synced rooms](/sync/#keep-changes-after-the-tab-closes) keep the data. The page itself needs a connection. |
| A WebSocket server that reads, answers and broadcasts | Use a [live stream](/websockets/#live-streams) and send ordinary requests back. |
| Merging two people's edits to one text | Save smaller pieces, such as one paragraph at a time. |
| Ready-made date pickers, data tables and menus you can move through with the arrow keys | The [`web.ui` package](/components/) has seven components so far. Build the others from elements and events. |
| Loading part of an island later | Split it into [several islands](/islands/). |
| Hot reload without any setup | Write [a small dev program](/deploy/#hot-reload) and give your server a few options. |
| Hot reload for pages that need a login | Start the server itself, build again and reload the page. |
| Routes that the compiler matches to your endpoints | [`serve`](/rpc/#answering-on-the-server) checks the types. A test that sends one request checks the route. |
