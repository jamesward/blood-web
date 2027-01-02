# blood-web

> [!WARNING]
> This is experimental and very early — do not rely on it. It may change entirely or be removed without notice.

A web framework for [Blood](https://github.com/anomalyco/blood) (`v4`, Blood `0.0.30`). Write pages, servers, and islands in one language; each page ships only the runtime it uses, from **0 B of JS and WASM** up to a full-stack app with state-preserving hot reload.

- **No user-written JS or TS.** Apps are Blood only. The framework ships its own dependency-free JS in `js/` (and embeds the core bundles in `web.runtime`): a tiny Tier 1 tap runtime, single-request Tier 2 boot+core bundles with lazy motion/net/host chunks, and optional Canvas 2D, WebGL2, Web Audio, and Worker adapters.
- **Zero-import WASM.** Islands are freestanding `wasm32-unknown-unknown` modules exporting `bw_call` with no host imports, no `wasm-bindgen`, and no Node, npm, or Vite in the build.
- **Server HTML stays put.** Islands hydrate in place: the browser streams and compiles the WASM (`WebAssembly.compileStreaming`), runs `init`, builds the view, and adopts the server's DOM nodes by position and tag with **zero `<!--b:N-->` comment markers**. (Hydration is not resumability.)

## What works today

| Feature | How |
| --- | --- |
| Static sites | `web.build.Site`: hashed assets, CSS minification (`Site.minify_css` / `web.build.minify_css`), Tier 0/1/2 script tags (defaults to `blood-boot-prod.min.js`), opt-in tier-matched CSP (`emit_csp`), sitemap, `robots.txt`, `_headers`, `build-manifest.json` |
| Embedded JS runtime | `web.runtime` embeds the 8 core minified bundles (including `blood-theme.min.js`) with content-hashed lazy imports (no manual `js/` copying) plus the shared `build_csp` helper; `web.build.Site` falls back to it automatically and `web.http.serve_runtime_prefix` serves it with `ETag`/304, `HEAD`, immutable caching, and `br`/`gzip` |
| Direct-to-bytes SSR + HTTP | `web.page_bytes` / `web.page` (`SsrSink`), `web.http` (gzip SSR, precompressed `.br`/`.gz` static serving, SSE, CSRF, RPC, auth, and sync helpers) |
| Zero-marker hydration | `View.mount` renders with the island's own `draw`; the client adopts server DOM nodes in place |
| Automatic tiers | Tier 0: **0 B JS, 0 B WASM**. Tier 1 (tabs, copy, toggle, theme): `blood-tap.min.js` (plus blocking pre-paint `blood-theme.min.js` when `Head.theme` or a remembered `DocAttr` is used), **0 B WASM**. Tier 2: `blood-boot-prod.min.js` (or `blood-boot.min.js` for HMR/trace) + lazy `motion`/`net`/`host` chunks + WASM |
| Fast reconciler & views | 56 B flat-arena `Tree`, boxed live state (`std.hot`), `BWOP` v4 single-decode UTF-16 string arena, prefix/suffix scan, `O(M log M)` LIS, automatic template cloning, opt-in `View.memo`, zero-`Attrs` `View.tag`/`cls`/`cls_text`/`void_tag`, and semantic HTML helpers (`table`, `select`/`option`, `details`, `dl`, `figure`, `h4`–`h6`, `kbd`, `time`, etc.) |
| VDOM-free escape hatch | `pkg/web/slots` (`web.slots`): `Template.Builder`, `Template`, `List`, `Branch`, and `web.slots.dispatch` (zero dependency on `View`/`Reconciler`), paired with `blood-boot-slots-pure.min.js` |
| Motion, net, and browser hooks | Dirty-spring and FLIP motion (`View.spring`, `View.follow`, `View.show`, `View.presence`, `View.flip` with `FlipOptions`/`FlipAxis`, `MountOptions.motion`, `Num`), `Cmds.fetch` (`Request.with_cache`), `PointerEvent.is_self`, `View.on_load`/`View.on_error`, `App.listen` + `Subs` (`response`, `responses`, `events`, `route`, `after`, `every`, `shortcut`, `visible`, `online`), opt-in `Remote`/`Query`/`Keyed`/`TestApp`, and lazy `blood-host.min.js` hooks (observers, dialogs/popovers, scroll, measure, storage, clipboard, pointer capture, broadcasts, `requestAnimationFrame`) |
| Sockets, files, frames, and `Intl` | Bidirectional WebSockets (`Subs.socket` / `web.http.ws_upgrade`), local file reading and `multipart/form-data` (`Cmds.read_files` / `Multipart`), safe `Cmds.download`, opaque-origin sandboxed iframes (`View.sandbox_frame` / `Cmds.set_sandbox_html`), and batched browser `Intl` formatting (`Cmds.format_intl` / `Subs.intl`) — all via lazy `blood-host.min.js` |
| Typed RPC | `Endpoint`, `Mutation`, and `RpcError` (`pkg/web/rpc.blood`, in `namespace web`) over JSON or `web.Wire`, paired with `web.http.handle_json` / `handle_wire` |
| Auth & sessions | `web.auth` (`caps: []`: opaque sessions, PATs/API tokens, Argon2id PHC hashing, OAuth 2.0 PKCE S256, guards), `web.auth.sql` (portable SQLite/PostgreSQL persistence of SHA-256 token hashes), and `__Host-` session cookies + CSRF checks in `web.http` |
| Sync | `sync` (pure push/pull/poke `Room`, `Overlay`, `ServerCore`), `web.sync` (`Cmds`/`Subs`/`Wire` bridge), and `sync.sql` (portable multi-room `sql.Db` store with atomic `sql.Tx` push/pull, bounded event tail, and deduplication) |
| Dev server + HMR | `pkg/web/dev` + `js/blood-dev.js`: state-preserving WASM, CSS, and server hot reload |
| Graphics, audio, and edge | `Canvas2d`, `GpuBuffer`, `AudioBuffer` (`Cmds.{canvas2d,gpu,audio}`, adapters lazy-loaded on first use via `./blood-{canvas2d,gpu,audio}.min.js`, `data-bw-cap-*`, or `<meta name="bw-cap-*">`), and `web.worker` v1/v2 (`BWW2` step-based Cloudflare Worker contract: concurrent `Step.all`/`Step.race`, D1, R2 streaming & multipart, scheduled cron, Pipelines, WebCrypto RS256/JWKS JWT and HMAC-SHA256 verification) |

## Measured sizes

Measured Jan 2, 2027 (`bun scripts/sizes.mjs`, Blood `0.0.30`, `--opt z --lto full`, direct compiler output without `wasm-opt`):

### JS runtime

| File | Loaded when | Raw | Gzip (-9) | Brotli (-11) |
| --- | --- | ---: | ---: | ---: |
| `blood-theme.min.js` | Pre-paint `data-*` bootstrap (`blocking="render"`, 0 WASM) | 353 B | 264 B | **208 B** |
| `blood-tap.min.js` | Tier 1 (declarative actions, 0 WASM) | 2,351 B | 1,176 B | **1,024 B** |
| `blood-boot-slots-pure.min.js` | Tier 2, pure `web.slots` (no VDOM or lazy chunks) | 15,979 B | 6,545 B | **5,883 B** |
| `blood-boot-prod.min.js` | Tier 2 default (boot + core; no HMR, trap names, or trace) | 35,910 B | 13,759 B | **12,420 B** |
| `blood-boot.min.js` | Tier 2 dev/HMR (boot + core + HMR swap + `bw:trace`) | 39,585 B | 15,242 B | **13,753 B** |
| `blood-motion.min.js` | Lazy, when an island uses motion | 17,803 B | 6,807 B | **6,178 B** |
| `blood-net.min.js` | Lazy, when an island uses fetch/SSE/routes/timers | 7,340 B | 2,900 B | **2,580 B** |
| `blood-host.min.js` | Lazy, when an island uses browser hooks/observers | 38,588 B | 13,514 B | **12,145 B** |
| `blood-canvas2d.min.js` | Optional Canvas 2D (lazy on first use) | 5,981 B | 2,147 B | **1,931 B** |
| `blood-gpu.min.js` | Optional WebGL2 (lazy on first use) | 9,530 B | 3,198 B | **2,881 B** |
| `blood-audio.min.js` | Optional Web Audio (lazy on first use) | 12,263 B | 4,450 B | **4,058 B** |
| `blood-worklet.min.js` | Optional `AudioWorklet` | 5,102 B | 1,601 B | **1,429 B** |
| `blood-worker.min.js` | Cloudflare Worker (never sent to browsers) | 49,948 B | 15,675 B | **14,013 B** |

### WASM islands

| Module | Raw | Gzip (-9) | Brotli (-11) |
| --- | ---: | ---: | ---: |
| `slots-counter.wasm` (`web.slots.dispatch`) | 15,115 B | 7,742 B | **7,150 B** |
| `slots-todo.wasm` (`web.slots.dispatch`, keyed list + filters) | 38,701 B | 18,409 B | **16,443 B** |
| `counter.wasm` (`web.host.dispatch_bare`) | 60,001 B | 27,539 B | **24,315 B** |
| `todo-mini.wasm` (`web.host.dispatch_bare`, keyed list + forms) | 75,779 B | 33,672 B | **29,571 B** |
| `crud.wasm` (`web.host.dispatch`, routes, auth, forms, 1k rows) | 159,354 B | 68,382 B | **58,472 B** |
| `todo.release.wasm` (full-stack To-Do showcase) | 293,923 B | 121,983 B | **102,386 B** |

Combined `slots-counter.wasm` + `blood-boot-slots-pure.min.js` is **31,094 B** raw, **14,287 B** gzip (-9), and **13,033 B** (12.73 KiB) Brotli (-11). Pass `--wasm-opt` to `bun scripts/sizes.mjs` to also measure `wasm-opt -Oz` when Binaryen is installed.

`web.host.dispatch_bare` is for single-`App` production islands that do not need HMR snapshot/restore, springs, or `net`/SSE/timer/route/shortcut effects. It supports `init`, `App.on_mount`, DOM events, `Cmds.send`, `Cmds.focus`, and `Cmds.skip_draw`; other `Cmds.*` calls are ignored, so use `web.host.dispatch` for those. For tiny standalone islands or large flat keyed lists, use `pkg/web/slots` (`web.slots.dispatch`).

`examples/landing` shows all three tiers on one site:

| Route | Tier | JS | WASM |
| --- | --- | --- | --- |
| `/privacy`, `/404.html` | 0 | **0 B** (no `<script>` tag) | **0 B** |
| `/` | 1 | `blood-tap` (1,024 B br) | **0 B** |
| `/demo` | 2 | `blood-tap` + `blood-boot-prod` | 2 lazy islands (`counter`, `todo-mini`) |

## Layout

- `pkg/web/` (`caps: []`, no `unsafe`, native and `wasm32`) — `App`, `View`, `elements` (`View.tag`/`cls` + semantic HTML), `Cmds`, `Subs`, `browser` hooks, `rpc` (`Endpoint`, `Mutation`, `RpcError`), `Wire`, `Store`, `Tree`, `Reconciler`, `View.memo`, `SsrSink`, `OpBuffer` (`BWOP` v4), `host` (`dispatch` / `dispatch_all` / `dispatch_bare`), `safe`, `canvas2d`, `gpu`, `audio`, `worker` (v1 + `BWW2` v2)
- `pkg/web/slots/` (`caps: []`, no `unsafe`) — standalone VDOM-free `Template.Builder`, `Template`, `List`, `Branch`, `web.slots.dispatch`
- `pkg/web/docs/` (`caps: []`, no `unsafe`) and `pkg/web/docs/search/` (`caps: []`, exports `bw_call`) — reusable static docs engine (Markdown parser, build-time highlighter, page shell, search index, `llms.txt`, and default `@layer docs` `stylesheet()`) and zero-import `Cmd+K` search palette island
- `pkg/web/runtime/` (`caps: []`, zero deps) — embedded minified JS runtime bundles (`assets.blood`, generated by `bun scripts/build-js.mjs`) and content-hashed URL helpers
- `pkg/web/auth/` (`caps: []`) and `pkg/web/auth/sql/` — sessions, API tokens, Argon2id, OAuth 2.0 PKCE, guards, and portable `sql.Db` persistence
- `pkg/crdt/` (`caps: []`, zero deps) and `pkg/crdt/rich/` (`caps: []`) — standalone Eg-walker/FugueMax collaborative text CRDT (`BCRD` v1) and Peritext-style rich-text CRDT (`BCRR` v1), with no dependency on `web` or `sync`
- `pkg/sync/` (`caps: []`), `pkg/sync/sql/`, and `pkg/web/sync/` (`caps: []`) — transport-neutral push/pull/poke sync core, portable multi-room `sql.Db` store, and `blood-web` adapter
- `pkg/web/http/` — HTTP server helpers (SSR bytes/gzip, precompressed `.br`/`.gz` static files, `serve_runtime` / `serve_runtime_prefix`, SSE, CSRF, `__Host-` session cookies, RPC, sync)
- `pkg/web/dev/` — dev supervisor with WASM, CSS, and server hot reload
- `pkg/web/build/` — static site builder (`Site`, defaulting to `blood-boot-prod.min.js`), `minify_css`, and `rewrite_css_urls`
- `pkg/web/cli/` — pure-Blood `blood-web` CLI (`build`, `dev`, `new`) with automatic `bw_call` / `bw_worker_call` entry generation
- `js/` — dependency-free runtime, minified bundles, `test-v4.mjs`, `test-worker.mjs`, `test.mjs`, and `serve.mjs`
- `examples/`
  - `slots-counter/` (package `slots_counter`), `slots-todo/` (package `slots_todo`), `counter/`, `todo/` (package `todo_mini`), `crud/` — standalone islands and SPA examples
  - `landing/` — multi-page static site using Tiers 0, 1, and 2
  - `fullstack-todo/` — full-stack To-Do showcase (`todo`, `todo.ui`, `todo.wasm`, `todo.server`, `todo.dev`) with SQLite, SSE, springs, and HMR
  - `showcase/` — the framework's own site: three live demos, tested code samples, and size and speed measurements you can repeat, against React, Vue, Svelte, Solid, and Leptos

More: [landing-page migration guide](docs/migrating-a-landing-page.md) and the historical [original design note](docs/research.md).

## Use it from another repository

Add `pkg/web` (and any companion package) as a Git dependency. You don't need to vendor this repository or add a `workspace.blood` (a `.Path` dependency only reaches members of your own workspace). In your package's folder, run this with a full commit SHA from `dev`:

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

- **Build:** use the Blood version this commit pins in `workspace.blood` (`0.0.30`), and the same `blood build ... --target wasm32-unknown-unknown` flags as [below](#build--test). `examples/counter` and `examples/slots-counter` are small packages to start from.
- **Update:** to move to another commit, change `rev` and run `blood pkg lock`. To follow `dev` instead, run `blood pkg add https://github.com/anomalyco/blood-web.git --branch dev --path pkg/web`; `package.lock` still pins one commit until you run `blood pkg update web`.
- **Companion packages:** add the same `.Git` source with its `path` and `name`, e.g. `--path pkg/web/slots --name web.slots`, `--path pkg/web/runtime --name web.runtime`, `--path pkg/web/build --name web.build`, `--path pkg/web/http --name web.http`, `--path pkg/web/auth --name web.auth`, `--path pkg/web/auth/sql --name web.auth.sql`, `--path pkg/sync --name sync`, `--path pkg/sync/sql --name sync.sql`, or `--path pkg/web/sync --name web.sync`.
- **JS runtime (no manual copying):** `web.runtime` embeds `blood-theme`, `blood-tap`, `blood-boot-prod`, `blood-boot`, `blood-boot-slots-pure`, `blood-motion`, `blood-net`, and `blood-host`. `web.build.Site` falls back to them automatically when `js/` is absent (defaulting to `blood-boot-prod.min.js`), and live servers can call `web.http.serve_runtime_prefix(req, "/assets/")` alongside `web.runtime.boot_url()` / `tap_url()` / `theme_url()` / `slots_boot_url()`. Browser islands depending only on `web` pay zero bytes. Optional adapters (`blood-{canvas2d,gpu,audio,worklet,worker}.min.js`) are copied from `js/` at the same commit when used; `canvas2d`, `gpu`, and `audio` are lazy-loaded on first use (override with `data-bw-cap-{canvas2d,gpu,audio}` or `<meta name="bw-cap-...">`).

## Build & test

```sh
blood check --all-errors
blood lint
blood test --engine native

# WASM islands
mkdir -p target
blood build slots_counter.bw_call -o target/slots-counter.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
blood build slots_todo.bw_call -o target/slots-todo.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
blood build counter.bw_call -o target/counter.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
blood build todo_mini.bw_call -o target/todo-mini.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
blood build crud.bw_call -o target/crud.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
blood build todo.wasm.bw_call -o target/todo.release.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full

# Example landing site -> target/landing-dist/
blood build landing.main -o target/landing-build
./target/landing-build

# Rebuild minified JS (+ pkg/web/runtime/assets.blood), run headless JS + WASM checks, size report, and preview
bun scripts/build-js.mjs
bun js/test-v4.mjs && bun js/test-worker.mjs && bun js/test.mjs
bun scripts/sizes.mjs --wasm-opt
bun js/serve.mjs target/landing-dist 4173
```

### Windows x64

Requires LLVM 16+ (`clang.exe`, `lld-link.exe`, and `wasm-ld.exe`), MSVC C++ Build Tools with the Windows SDK, and [Bun](https://bun.sh) for the JS test suites and `js/serve.mjs` (pass `-SkipJs` to skip the JS step). `scripts/build-windows.ps1` works in Windows PowerShell 5.1 and PowerShell 7, downloads and SHA-256-verifies the official Blood `0.0.30` Windows x64 archive (unless `-BloodBin` or `BLOOD_BIN` is set), and keeps `BLOOD_CACHE_DIR` and `--db` outside the checkout:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-windows.ps1
```

Pass `-LlvmBin <dir>` if LLVM is not in `C:\Program Files\LLVM\bin` or on `PATH`, or `-BloodZip <path>` to reuse a pre-downloaded `blood-0.0.30-windows-x86_64.zip` (still SHA-256-verified).

## This fork

`jamesward/blood-web` adds what `jamesward/hey3d` needs on top of `anomalyco/blood-web`: browser Web Workers (`Cmds.worker_start`, `Subs.worker`), element `WHEEL` events, `Cmds.go` for other apps' schemes, `View.checked` and `View.selected`, `Env.user_agent`, `touch_points` and `tz_offset_min`, `blob:` links, depth and stencil in `GpuBuffer`, `TestApp` helpers for `blood-host.js`, and `pkg/web/js` (`web.js`), the capability runtimes (`canvas2d`, `gpu`, `audio`, `worklet`) as Blood strings beside `web.runtime`. `AGENTS.md` ("The fork") says how it stays in step with upstream.
