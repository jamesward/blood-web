---
title: Static sites & servers
nav: Static sites and servers
description: Build a folder of files for any host, run your own server, or run on Cloudflare Workers.
---

| Your site has… | Use |
| --- | --- |
| pages that look the same for everyone | [A static site](#static-sites) |
| accounts, a database or live updates | [A server](#servers) |
| a small API or redirects that should run close to visitors | [A Cloudflare Worker](#cloudflare-workers) |

## Static sites

Describe the site in a small Blood program and run it. You get a folder that any web host can serve. This site is built the same way.

```blood sample=samples/site/build.blood#build tab=build.blood
```
```blood sample=samples/site/package.blood tab=package.blood
```

Build [the counter's WebAssembly](/islands/#build-the-webassembly-file) first, then run the program. It writes everything to `target/site`.

```sh
blood run site.main
```

`add_asset` puts a fingerprint of the contents into the file name. Browsers can then keep the file for a year, and a new version gets a new name. `build` adds the framework's scripts to the pages that need them. Here the home page gets one and the About page gets none.

It also writes `robots.txt` and `_headers`, removes files from earlier builds and returns a table with the size of every page. Once `origin` is set, you get a `sitemap.xml` as well.

`Site.add_css_bundle` joins stylesheets and minifies them before hashing (`Site.minify_css` defaults to `true`; set it to `false` to keep the input as is). For CSS you build in memory, `Site.add_css_bytes` applies the same minification and hashing, while `add_asset` and `add_asset_bytes` keep bytes verbatim.

Set `site.precompress = true` (default `false`) to write `.gz` (gzip level 9) and `.br` (Brotli quality 6) sidecars next to emitted compressible files (`.html`, `.css`, `.js`, `.mjs`, `.wasm`, `.json`, `.svg`, `.xml`, `.txt`) larger than 256 bytes, keeping only copies that are strictly smaller. When `prune` is on, the sidecars are tracked in `.bw-manifest` so stale ones are removed on later builds.

### Load an island's code early

```blood sample=samples/server/site.blood#routes
```

`route_island` tells browsers to fetch the WebAssembly file early on every page under `/admin/`. Use it when the island starts right away.

### Security headers

The builder leaves out a [content security policy](/auth/#content-security-policy) by default so external CDNs don't break on upgrade. Set `site.emit_csp = true` (and configure `site.csp` with `CspOptions` for extra `img_src`, `connect_src` or `inline_style`) to write a tier-matched rule in `_headers` using the same `web.runtime.build_csp` builder as `web.http.csp_for`, including `manifest-src 'self'`. You can also add or override the header directly with `web.build.csp_for_tier` or `web.http.csp_for`:

```blood sample=samples/server/site.blood#headers
```

Cloudflare Pages and Netlify read the `_headers` file. On other hosts, copy the rules into the host's settings.

## Servers

[Step 5 of the tutorial](/tutorial/#the-server) has a complete server. To run one for real, leave out `--dev` and make the WebAssembly file as small as it gets:

```sh
blood build tasks.bw_call -o target/tasks.wasm --emit cdylib \
  --target wasm32-unknown-unknown --opt z --lto full
blood build tasks.main -o target/tasks
```

Those two files are all you copy to the server. The framework's own scripts are inside the program.

### Compress and cache

```blood sample=samples/server/serve.blood#release title=server.blood
```

`precompress_file` writes a Brotli and a gzip copy next to the file. With `false` as its last argument, `serve_file_request` sends the smallest one the browser accepts; content-hashed files (from `content_hash`) and fonts are cached as immutable for a year, while other files send `max-age=0, must-revalidate`. The tutorial passes `true`, which always sends the current file.

For the framework's embedded scripts, build a `web.http.RuntimeCache` once at startup with `RuntimeCache.new()` and share it across handlers. It is immutable and lock-free, pre-compresses each embedded bundle over 256 bytes with Brotli and gzip once, and serves them with `cache.serve(req, name)` or `cache.serve_prefix(req)` (default prefix `"/assets/"`). Responses match `serve_runtime` and `serve_runtime_prefix` without re-compressing on every request. When serving embedded scripts and a disk folder under one prefix, call `web.http.serve_assets_cached(req, cache, dir: "dist")` instead of `serve_assets` to get the same cached runtime responses with the same `AssetsOptions` (`prefix`, `dir`, `dev`).

### HTTPS

The server speaks plain HTTP. Put Caddy, nginx or your host's own proxy in front of it. `http.serve` listens only on the same machine, which suits a proxy that runs there too. In a container, listen on every address:

```blood sample=samples/server/serve.blood#listen
```

> [!WARNING]
> The proxy has to pass on the `Host` header. nginx replaces it by default. The server then thinks every save comes from another website and answers 403.

### Send the first part early

If one slow query holds up a page, send the heading first and the rest when it's ready.

![The query takes just as long both times. Only the wait looks different.](diagram:first-part)

```blood sample=samples/server/stream.blood#parts
```

The browser shows the heading while the query runs. You keep the page open between the two calls yourself, so this is more work than `web.http.page` and needs an `http.Exchange`. The [tests](https://github.com/anomalyco/blood-web/blob/dev/pkg/web/http/stream_tests.blood) include a small server that does it.

## Cloudflare Workers

A Worker can use blood-web too. This one looks up a short link in a D1 database.

```blood sample=samples/worker/links.blood#file tab=links.blood
```
```js tab=worker.js
import { createWorker } from "./blood-worker.min.js"
import wasm from "./links.wasm"

export default createWorker(wasm)
```
```toml tab=wrangler.toml
name = "links"
main = "worker.js"
compatibility_date = "2026-12-01"

[[d1_databases]]
binding = "DB"
database_name = "links"
database_id = "your-database-id"
```

WebAssembly can't wait in the middle of a function. Instead, `on_fetch` returns a question for Cloudflare, and `on_resume` gets the answer. If you need several in a row, keep your place in the struct that both functions share. To run calls at the same time, return `Step.all` (resumes with `Outcome.All` in input order) or `Step.race` (aborts losing `Fetch`, `Sleep` and `Custom` calls and resumes with `Outcome.Race { index, outcome }`).

Build it with the same flags as an [island](/islands/#build-the-webassembly-file), but name `bw_worker_call` instead of `bw_call`. Then copy `js/blood-worker.min.js` from the repository next to the result. `worker.js` is the only JavaScript you write in blood-web, and it's always these lines.

You can call D1, R2 (including large uploads in parts), Pipelines, other websites and the Worker's signing and hashing functions. `Handler.scheduled` runs a job on a timer.

## Hot reload

`web.dev` watches your files, builds what changed and swaps it into the open page, usually within a second. A component keeps its state, so a running timer keeps running. If something doesn't compile, the error appears over the page and the last good build carries on.

It's a small program of your own, in a package next to the app:

```blood sample=samples/dev/dev.blood#dev tab=dev.blood
```
```blood sample=samples/dev/package.blood tab=package.blood
```

`web.dev` starts a new copy of your server after each change. For that, the server has to take its port from the command line and answer `/__health`, and the page has to load two development scripts.

```blood sample=samples/hot/hot.blood#main tab=main
```
```blood sample=samples/hot/hot.blood#site tab="Routes and page"
```

Build it once and leave it running. The app is at [localhost:3000](http://localhost:3000).

```sh
blood build timer.dev.main -o target/timer-dev --dev
./target/timer-dev
```

The name of the folder decides what happens when you save:

| You save… | And get |
| --- | --- |
| a `.blood` file in a folder named `ui` | The new component, with its old state |
| one in a folder named `server` | A new server. Reload the page to see it. |
| one in a folder named `contract` | Both |
| a `.css` file | The new styles, if the page loads them from `/assets/app.css` |
| anything else | Nothing |

> [!WARNING]
> `web.dev` stands between the page and your server. Pass `trust_forwarded_host: true` to `serve` and `room_push` while you develop, or they answer every save with 403. `require` takes it after the scope (pass `""` when unscoped): `require(req, "", csrf: .{ trust_forwarded_host: true })`.
