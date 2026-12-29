# blood-web

Web framework for Blood (`pkg/web` + `pkg/web_build`): static sites, build-time SSR with in-place hydration, lazy WASM islands, and pure SPAs. The README lists what is shipped, what is partial, and what does not exist. See `docs/migrating-a-landing-page.md`; `docs/research.md` is the original design note, not a description of the code.

## Invariants

- **Pure core:** `pkg/web` is `caps: []`, zero `unsafe`, zero FFI, and compiles to both native and freestanding `wasm32-unknown-unknown`. Keep `View<Msg>` and `Reconciler<Msg>` free of bare `fn` pointers so they stay `std.Storable` for `std.hot`.
- **Small core:** `View<Msg>`, `State` + `Msg` + `on`, `Cell<T, E>`, and `IslandHost`. No `"use client"`/`"use server"`, no JSX/RSX.
- **Honest claims:** islands hydrate, they do not resume: the client downloads the WASM, runs `init`, builds the view, and adopts server nodes by `data-b` and `<!--b:N-->` markers. Streaming, `LiveSession`, and `Router` are helpers with no built-in server (`web.serve`, a dev server, and HMR do not exist). "0 user JS" means no user-written JS/TS; the framework ships its own in `js/`. Update the README sizes and lists when these change.
- **Event slots:** resolve them with `IslandHost.dispatch` or `binding_at`. A slot is not an index into `rec.current.bindings`.
- **One wire format:** `web.Op` (`BWOP` v1) binary opcode stream + UTF-8 string arena per batch, consumed by `js/blood-dom.js` (zero-import WASM, zero Node/npm/Vite required for apps). Rebuild `js/blood-dom.min.js` with `bun build js/blood-dom.js --minify --outfile js/blood-dom.min.js` when editing `js/blood-dom.js`.
- **One state, one owner:** a `LiveSession` owns its state on the server; an island or SPA owns its state in the browser.
- **Pre-alpha:** no backwards-compatibility shims; keep files concise and under 800 lines.
- **Branches:** `dev` is the default branch (no `main`).

## Commands

```sh
blood test pkg/web/web_tests.blood pkg/web_build/build_tests.blood examples/todo/todo_tests.blood examples/crud/crud_tests.blood
blood check pkg/web/ pkg/web_build/ examples/counter/ examples/todo/ examples/crud/ examples/landing/
blood lint
blood build counter.root -o target/counter.wasm --emit cdylib --target wasm32-unknown-unknown --opt z
blood build todo.root -o target/todo.wasm --emit cdylib --target wasm32-unknown-unknown --opt z
blood build crud.root -o target/crud.wasm --emit cdylib --target wasm32-unknown-unknown --opt z
blood build landing.main -o target/landing-build && ./target/landing-build
bun js/test.mjs
# Windows x64 (PowerShell 5.1 or 7; downloads and SHA-256-verifies Blood 0.0.26):
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\build-windows.ps1
```
