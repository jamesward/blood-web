# blood-web

> [!WARNING]
> This is experimental and very early — do not rely on it. It may change entirely or be removed without notice.

A web framework for [Blood](https://github.com/anomalyco/blood) (`v4`, Blood `0.0.28`). Write pages, servers, and islands in one language; each page ships only the runtime it uses, from **0 B of JS and WASM** up to a full-stack app with state-preserving hot reload.

- **No user-written JS or TS.** Apps are Blood only. The framework ships its own dependency-free JS in `js/`: a tiny Tier 1 tap runtime, a single-request Tier 2 boot+core bundle with lazy motion/net chunks, and optional Canvas 2D, WebGL2, Web Audio, and Worker adapters.
- **Zero-import WASM.** Islands are freestanding `wasm32-unknown-unknown` modules exporting `bw_call` with no host imports, no `wasm-bindgen`, and no Node, npm, or Vite in the build.
- **Server HTML stays put.** Islands hydrate in place: the browser streams and compiles the WASM (`WebAssembly.compileStreaming`), runs `init`, builds the view, and adopts the server's DOM nodes by position and tag with **zero `<!--b:N-->` comment markers**. (Hydration is not resumability.)

## What works today

| Feature | How |
| --- | --- |
| Static sites | `web.build.Site`: hashed assets, Tier 0/1/2 script tags, sitemap, `robots.txt`, `_headers`, `build-manifest.json` |
| Direct-to-bytes SSR + HTTP | `web.page_bytes` / `web.page` (`SsrSink`), `web.http` (gzip SSR, precompressed `.br`/`.gz` static serving, SSE, CSRF) |
| Zero-marker hydration | `View.island` renders with the island's own `draw`; the client adopts server DOM nodes in place |
| Automatic tiers | Tier 0: **0 B JS, 0 B WASM**. Tier 1 (tabs, copy, toggle, theme): `blood-tap.min.js`, **0 B WASM**. Tier 2: `blood-boot.min.js` + lazy `motion`/`net`/`media` chunks + WASM |
| Fast reconciler | 56 B flat-arena `Tree`, boxed live state (`std.hot`), `BWOP` v4 single-decode UTF-16 string arena, prefix/suffix scan, `O(M log M)` LIS, automatic template cloning, and opt-in `View.memo` |
| VDOM-free escape hatch | `pkg/web/slots` (`web.slots`): `Template.Builder`, `Template`, `List`, `Branch`, and `web.slots.dispatch` (zero dependency on `View`/`Reconciler`) |
| Motion, net, and SSE | Dirty-spring motion (`View.spring`, `View.follow`, `View.show`, `View.presence`, `Num`), `Cmds.fetch` (`Request` / `RequestId`), `App.listen` + `Subs` (`response`, `responses`, `events`, `route`, `after`, `every`, `shortcut`, `worker`), opt-in `Remote`, `Query`, `Keyed`, `TestApp` |
| Browser facts and events | `Env` (path, dark mode, seed, `user_agent`, `touch_points`, `tz_offset_min`), `DOUBLE_CLICK`, `CONTEXT_MENU`, `WHEEL`, `PointerEvent` with its `id`, `buttons` and modifier keys, `Listen { capture: true }` (pointer capture), `Cmds.prevent_default` from a handler, `blob:` links |
| Browser commands and subscriptions | `Cmds.go` (also other apps' schemes), `title`, `scroll_into_view`, `copy_text`, `store`/`unstore` (`localStorage`), `style` (a keyed element's CSS property, under a strict CSP); `Subs.media`, `stored`, `frame` and `layout` (animation frames and resizes, with `Layout.rect(id)` of keyed elements), `gpu_context`; `View.checked` and `View.selected` |
| Microphones, cameras and calls | `Cmds.devices`, `open_media`, `show_media`, `levels`, `mix`, `record` (`MediaRecorder`), `store_put`/`get`/`list`/`drop`/`upload` (bytes in IndexedDB, uploaded by range), `lock`, `peer`/`peer_offer`/`peer_answer`/`peer_accept` (WebRTC), `beacon_on_leave`, `guard_leaving`, `wake_lock`, `ping`; `Subs.media_events` (`MediaEvent`), run by the lazy `blood-media.js` |
| Web Workers | `Cmds.worker_start` / `worker_post` (JSON plus bytes as an `ArrayBuffer`) / `worker_stop` / `revoke_url`, and `Subs.worker` (`WorkerMessage`, `WorkerBytes`, `WorkerBlob`), run by `blood-net.js` |
| Dev server + HMR | `pkg/web/dev` + `js/blood-dev.js`: state-preserving WASM, CSS, and server hot reload |
| Graphics, audio, and edge | `Canvas2d`, `GpuBuffer` (depth, stencil, typed attributes; `data-bw-gl` context options), `AudioBuffer` (`Cmds.{canvas2d,gpu,audio}`), and Cloudflare Worker adapter (`web.worker.Request` / `web.worker.Response`) |
| Runtime in your binary | `pkg/web/js` (`web.js`): the minified `js/*.min.js` as Blood strings, written by `scripts/embed-js.sh` |

## Measured sizes

Measured Dec 30, 2026 (`bun scripts/sizes.mjs --wasm-opt`, Blood `0.0.28`, `--opt z --lto full`):

### JS runtime

| File | Loaded when | Raw | Gzip (-9) | Brotli (-11) |
| --- | --- | ---: | ---: | ---: |
| `blood-tap.min.js` | Tier 1 (declarative actions, 0 WASM) | 1,493 B | 644 B | **507 B** |
| `blood-boot.min.js` | Tier 2 (single-request boot + core) | 31,223 B | 11,536 B | **10,407 B** |
| `blood-motion.min.js` | Lazy, when an island uses motion | 2,283 B | 1,022 B | **917 B** |
| `blood-net.min.js` | Lazy, when an island uses fetch/SSE/routes/workers | 7,798 B | 3,056 B | **2,780 B** |
| `blood-media.min.js` | Lazy, when an island uses microphones, cameras, recording or calls | 11,199 B | 4,450 B | **3,985 B** |
| `blood-canvas2d.min.js` | Optional Canvas 2D | 5,564 B | 1,994 B | **1,793 B** |
| `blood-gpu.min.js` | Optional WebGL2 | 10,156 B | 3,328 B | **2,992 B** |
| `blood-audio.min.js` | Optional Web Audio | 11,966 B | 4,311 B | **3,962 B** |
| `blood-worklet.min.js` | Optional `AudioWorklet` | 4,685 B | 1,485 B | **1,323 B** |
| `blood-worker.min.js` | Cloudflare Worker (never sent to browsers) | 16,405 B | 5,829 B | **5,324 B** |

### WASM islands

| Module | Raw | Gzip (-9) | Brotli (-11) | `wasm-opt -Oz` Brotli (-11) |
| --- | ---: | ---: | ---: | ---: |
| `counter.wasm` (`web.host.dispatch_bare`) | 76,635 B | 33,699 B | **29,735 B** | **29,332 B** |
| `todo-mini.wasm` (`web.host.dispatch_bare`, keyed list + forms) | 104,715 B | 45,540 B | **39,650 B** | **36,666 B** |
| `crud.wasm` (`web.host.dispatch`, routes, auth, forms, 1k rows) | 202,404 B | 84,418 B | **72,224 B** | **71,446 B** |
| `todo.release.wasm` (full-stack To-Do showcase) | 296,962 B | 122,146 B | **103,228 B** | **100,373 B** |

`web.host.dispatch_bare` is for single-`App` production islands that do not need HMR snapshot/restore, springs, or `net`/SSE/timer/route/shortcut effects. It supports `init`, `App.on_mount`, DOM events, `Cmds.send`, `Cmds.focus`, and `Cmds.skip_draw`; other `Cmds.*` calls are ignored, so use `web.host.dispatch` for those. For tiny standalone islands (~16 KiB Brotli) or large flat keyed lists, use `pkg/web/slots` (`web.slots.dispatch`).

`examples/landing` shows all three tiers on one site:

| Route | Tier | JS | WASM |
| --- | --- | --- | --- |
| `/privacy`, `/404.html` | 0 | **0 B** (no `<script>` tag) | **0 B** |
| `/` | 1 | `blood-tap` (507 B br) | **0 B** |
| `/demo` | 2 | `blood-tap` + `blood-boot` | 2 lazy islands (`counter`, `todo-mini`) |

## Layout

- `pkg/web/` (`caps: []`, no `unsafe`, native and `wasm32`) — `App`, `View`, `Cmds`, `Wire`, `Store`, `Tree`, `Reconciler`, `View.memo`, `SsrSink`, `OpBuffer` (`BWOP` v4), `U64Map`, `host` (`dispatch` / `dispatch_all` / `dispatch_bare`), `safe`, `canvas2d`, `gpu`, `audio`, `worker` (edge), `webworker` (browser Web Workers), `browser` (the browser commands and subscriptions above)
- `pkg/web/slots/` (`caps: []`, no `unsafe`) — standalone VDOM-free `Template.Builder`, `Template`, `List`, `Branch`, `web.slots.dispatch`
- `pkg/web/http/` — HTTP server helpers (SSR bytes/gzip, precompressed `.br`/`.gz` static files, SSE, CSRF)
- `pkg/web/dev/` — dev supervisor with WASM, CSS, and server hot reload
- `pkg/web/build/` — static site builder (`Site`) and `rewrite_css_urls`
- `pkg/web/js/` (`caps: []`) — `web.js`: the minified browser runtime as Blood strings, for a server that serves it from its own binary (`scripts/embed-js.sh` writes it)
- `js/` — dependency-free runtime, minified bundles, `test-v4.mjs`, `test-worker.mjs`, `test.mjs`, `test-media.mjs`, and `serve.mjs` (legacy v1 `blood-dom.js` remains on disk alongside `examples/blood-lang`)
- `examples/`
  - `counter/`, `todo/` (package `todo_mini`), `crud/` — standalone islands and SPA examples
  - `landing/` — multi-page static site using Tiers 0, 1, and 2
  - `fullstack-todo/` — full-stack To-Do showcase (`todo`, `todo.ui`, `todo.wasm`, `todo.server`, `todo.dev`) with SQLite, SSE, springs, and HMR
  - `blood-lang/` — legacy v1 site snapshot (35K LOC), intentionally excluded from `workspace.blood` pending archival or removal; the live site lives in `anomalyco/blood/site/`

More: [landing-page migration guide](docs/migrating-a-landing-page.md) and the historical [original design note](docs/research.md).

## Use it from another repository

Add `pkg/web` as a Git dependency. You don't need to vendor this repository or add a `workspace.blood` (a `.Path` dependency only reaches members of your own workspace). In your package's folder, run this with a full commit SHA from `dev`:

```sh
blood pkg add github:anomalyco/blood-web@<sha> --path pkg/web
```

This writes `package.lock` and adds the dependency to `package.blood`. An island that exports `bw_call` also declares it in `ffi`:

```blood
Package {
    name: "app"
    caps: []
    ffi: Ffi { symbols: ["bw_call"] }
    deps: [
        Dep { name: "web", source: .Git { url: "https://github.com/anomalyco/blood-web.git", rev: "<sha>", path: "pkg/web" } }
    ]
}
```

- **Build:** use the Blood version this commit pins in `workspace.blood`, and the same `blood build ... --target wasm32-unknown-unknown` flags as [below](#build--test). `examples/counter` is a small package to start from.
- **Update:** to move to another commit, change `rev` and run `blood pkg lock`. To follow `dev` instead, run `blood pkg add https://github.com/anomalyco/blood-web.git --branch dev --path pkg/web`; `package.lock` still pins one commit until you run `blood pkg update web`.
- **Slots:** for `web.slots`, use `--path pkg/web/slots --name web.slots`.
- **JS runtime:** the dependency doesn't include `js/`. Copy the `js/*.min.js` files you need from the same commit, and keep `blood-motion.min.js`, `blood-net.min.js` and `blood-media.min.js` next to `blood-boot.min.js`, which loads them by relative URL. Or depend on `pkg/web/js` (`--path pkg/web/js --name web.js`) and serve `web.js.BOOT`, `web.js.MOTION`, `web.js.NET`, `web.js.MEDIA`, and the rest from your server's binary under the same names.

## Build & test

```sh
blood check --all-errors
blood lint
blood test --engine native

# WASM islands
mkdir -p target
blood build counter.bw_call -o target/counter.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
blood build todo_mini.bw_call -o target/todo-mini.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
blood build crud.bw_call -o target/crud.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
blood build todo.wasm.bw_call -o target/todo.release.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full

# Example landing site -> target/landing-dist/
blood build landing.main -o target/landing-build
./target/landing-build

# Rebuild minified JS, run headless JS + WASM checks, size report, and preview
bun scripts/build-js.mjs
sh scripts/embed-js.sh  # after rebuilding, so pkg/web/js matches js/*.min.js
bun js/test-v4.mjs && bun js/test-worker.mjs && bun js/test.mjs
bun js/test-media.mjs  # headless Chrome, fake microphone and camera
bun scripts/sizes.mjs --wasm-opt
bun js/serve.mjs target/landing-dist 4173
```

### Windows x64

Requires LLVM 16+ (`clang.exe`, `lld-link.exe`, and `wasm-ld.exe`), MSVC C++ Build Tools with the Windows SDK, and [Bun](https://bun.sh) for the JS test suites and `js/serve.mjs` (pass `-SkipJs` to skip the JS step). `scripts/build-windows.ps1` works in Windows PowerShell 5.1 and PowerShell 7, downloads and SHA-256-verifies the official Blood `0.0.28` Windows x64 archive (unless `-BloodBin` or `BLOOD_BIN` is set), and keeps `BLOOD_CACHE_DIR` and `--db` outside the checkout:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-windows.ps1
```

Pass `-LlvmBin <dir>` if LLVM is not in `C:\Program Files\LLVM\bin` or on `PATH`, or `-BloodZip <path>` to reuse a pre-downloaded `blood-0.0.28-windows-x86_64.zip` (still SHA-256-verified).
