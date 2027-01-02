# blood-web

Web framework for Blood (`v4`, Blood `0.0.30`). The active workspace (`workspace.blood`) contains `pkg/crdt`, `pkg/crdt/rich`, `pkg/sync`, `pkg/sync/sql`, `pkg/web`, `pkg/web/slots`, `pkg/web/ui`, `pkg/web/docs`, `pkg/web/docs/search`, `pkg/web/runtime`, `pkg/web/sync`, `pkg/web/auth`, `pkg/web/auth/sql`, `pkg/web/http`, `pkg/web/dev`, `pkg/web/build`, `pkg/web/cli` (the `blood-web` CLI: `build`, `dev`, `new`), the six small examples (`examples/counter`, `examples/slots-counter` as package `slots_counter`, `examples/slots-todo` as package `slots_todo`, `examples/todo` as package `todo_mini`, `examples/crud`, `examples/landing`), the full-stack To-Do showcase (`examples/fullstack-todo`: `todo`, `todo.ui`, `todo.wasm`, `todo.server`, `todo.dev`), and the framework's own site (`examples/showcase`: `showcase.ui`, `showcase.wasm`, `showcase.site`, `showcase.gen`, `showcase.samples`, `showcase.bench`; build steps in its README). The live `blood-lang.org` site lives in `anomalyco/blood/site/`. `docs/research.md` is the original historical design note, not a description of the code.

## Invariants

- **Pure core:** `pkg/web`, `pkg/web/slots`, `pkg/web/ui`, `pkg/web/docs`, `pkg/web/runtime`, `pkg/web/auth`, `pkg/web/sync`, `pkg/sync`, `pkg/crdt`, and `pkg/crdt/rich` are `caps: []`, zero `unsafe`, zero FFI, and compile to both native and freestanding `wasm32-unknown-unknown`. Keep `InstanceTable`, `Store`, `Tree`, `Reconciler`, `MemoStore`, `Mutation`, and `slots.Host` free of bare `fn` pointers so they stay `std.Storable` for `std.hot`. Do not put `Storable` bounds on `M` in `View.*`, `Cmds.*`, `Subs.*`, or `App.*` (only on `Mounts.mount` / `web.host.dispatch` / `web.host.dispatch_bare`).
- **Small core & opt-in modules:** `App<S, M, P>`, `View<M>` (plus zero-`Attrs` `View.tag`/`cls`/`cls_text`/`void_tag` and semantic HTML helpers in `pkg/web/elements.blood`), `Cmds<M>`, `Subs<M>`, `Request`/`RequestId`, opt-in `Remote`/`Query`/`Keyed`/`TestApp`, typed RPC (`Endpoint`, `Mutation`, `RpcError` in `pkg/web/rpc.blood`, `namespace web`; server handlers in `pkg/web/http/rpc.blood`), `@derive(web.Wire)`, `Store`, `View.memo`, and `web.host.dispatch` / `web.host.dispatch_all` / `web.host.dispatch_bare` (`bw_call`). Opt-in VDOM-free `web.slots` (`Template.Builder`, `Template`, `List`, `web.slots.dispatch`) has zero dependency on `View`/`Reconciler`. Opt-in `Canvas2d`, `GpuBuffer`, `AudioBuffer`, browser hooks (`pkg/web/browser*.blood`), and `web.worker` v1/v2 (`BWW2` step-based edge worker contract in `pkg/web/worker_v2*.blood`) live in `pkg/web/` and add zero bytes when unused. Server/data packages: `web.auth` + `web.auth.sql` (sessions, API tokens, Argon2id, PKCE; `__Host-` cookies in `web.http`), `sync` + `sync.sql` (portable multi-room `sql.Db` store) + `web.sync`. Option structs use `*Options` (not `*Opts`).
- **Honest claims:** islands hydrate, they do not resume: the client downloads the WASM, runs `init`, builds the view, and adopts server DOM nodes in place by position/tag with zero `<!--b:N-->` comment markers. "0 user JS" means no user-written JS/TS; the framework ships its own dependency-free JS in `js/`.
- **JS runtime:** `js/blood-tap.min.js` is Tier 1 (declarative tabs/copy/toggle/doc-attr, 0 WASM). Tier 2 ships single-request boot+core bundles (`WebAssembly.compileStreaming`, dense handle array, root-delegated events): `js/blood-boot-prod.min.js` (default in `web.build.Site` and `web.runtime.boot_url`; strips HMR swap, `TRAP_NAMES`, and `emitTrace`), `js/blood-boot.min.js` (dev/HMR/trace), and `js/blood-boot-slots-pure.min.js` (pure `web.slots` boot, no VDOM/lazy chunks). The full and prod boot bundles lazy-load `js/blood-motion.min.js`, `js/blood-net.min.js`, and `js/blood-host.min.js` (preloaded in parallel when `data-bw-feat` is present). Rebuild minified bundles and regenerate `pkg/web/runtime/assets.blood` (never edit by hand) with `bun scripts/build-js.mjs` (pass `--all` to also rebuild `worker`/`canvas2d`/`gpu`/`audio`/`worklet`). `js/blood-dev.js` is dev-only HMR. `bw:trace` events are gated behind `window.__bwTrace = true`.
- **One wire format:** `BWOP` v4 binary opcode stream (24-byte header, `FLAG_UTF16_OFFSETS` single-decode UTF-8 string arena, `FLAG_NON_ASCII`, `FLAG_HAS_BIN`, `FLAG_POST_MOUNT`, trailing `bins` arena, opcodes `1..48`) in `pkg/web/op.blood` and `pkg/web/internal/protocol.blood`, consumed by `js/blood-core.js` (zero-import WASM, zero Node/npm/Vite required for apps). Keep `pkg/web/op.blood`, `pkg/web/internal/protocol.blood`, and `js/blood-core.js` (plus `pkg/web/browser*.blood` and `js/blood-host.js` for `OP_CMD_HOST`) in sync.
- **Pre-alpha:** no backwards-compatibility shims; keep every `.blood` file concise and `<= 800` lines (enforced by CI).
- **Branches:** `dev` is the default branch (no `main`).

## Commands

```sh
blood check --all-errors
blood lint
blood test --engine native

mkdir -p target
blood build slots_counter.bw_call -o target/slots-counter.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
blood build counter.bw_call -o target/counter.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
blood build todo_mini.bw_call -o target/todo-mini.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
blood build crud.bw_call -o target/crud.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
blood build todo.wasm.bw_call -o target/todo.release.wasm --emit cdylib --target wasm32-unknown-unknown --opt z --lto full
blood build landing.main -o target/landing-build && ./target/landing-build

bun scripts/build-js.mjs
bun js/test-v4.mjs && bun js/test-worker.mjs && bun js/test.mjs
bun scripts/sizes.mjs --wasm-opt

# Full-stack To-Do dev supervisor (with HMR)
blood build todo.wasm.bw_call -o target/todo.wasm --emit cdylib --target wasm32-unknown-unknown --dev
blood build todo.dev.main -o target/todo-dev --dev
```

## The fork

This is `jamesward/blood-web`, a fork of `anomalyco/blood-web` (the `upstream` remote) for what `jamesward/hey3d` needs and upstream doesn't have. Upstream takes no pull requests, only issues (`CONTRIBUTING.md`): report bugs there, without patches.

- **What's the fork's:** browser Web Workers (`pkg/web/webworker.blood`: `Cmds.worker_start`, `worker_post`, `worker_stop`, `revoke_url`, `Subs.worker`), element `WHEEL` events, `Cmds.go` (also other apps' schemes), `View.checked` and `View.selected` (`pkg/web/extras.blood`), `Env.user_agent`, `touch_points` and `tz_offset_min`, `blob:` links in `is_safe_url`, depth, stencil, typed attributes, vec3 arrays and `data-bw-gl` context options in `GpuBuffer` and `js/blood-gpu.js`, the `TestApp` helpers for `blood-host.js` (`pkg/web/test_app_host.blood`), `pkg/web/js` (`web.js`: the capability runtimes that `web.runtime` leaves out, written by `scripts/embed-js.sh`), `js/test-fork.mjs`, and `.github/workflows/fork.yml`. Keep them in files of their own where they can be, and small where they must touch upstream's, so that merging upstream stays easy.
- **Numbers:** the fork's host commands, host replies and event codes start at 64 (`HC_WORKER_*` 64..67, `HC_GO` 68, `HK_WORKER` 64, `EV_WHEEL` 64), above upstream's. What upstream has (pointer ids and capture, `CONTEXT_MENU`, `Subs.media`, `frame`, `resize`, `gpu_context`, storage, the clipboard, `set_title`, `set_style`, `scroll_into_view`, SVG namespaces), the fork uses as upstream has it, and doesn't add again.
- **CI:** `.github/workflows/fork.yml`, upstream's Linux job on GitHub's runners with `bun js/test-fork.mjs`, runs on pushes to `dev` and on pull requests. Upstream's `ci.yml` runs on a schedule on Blacksmith runners, which a fork doesn't run.
- **Bundles:** build the minified bundles with the Bun that made upstream's (1.4.5 for upstream's 8c85c3e: it leaves the bundles the fork doesn't change as they are), then `sh scripts/embed-js.sh`.
- **Upstream is a dependency:** every maintenance run merges `upstream/dev` into the rolling PR (`git fetch upstream dev && git merge upstream/dev`, with `git remote add upstream https://github.com/anomalyco/blood-web` where it's missing), keeps the fork's additions, rebuilds the bundles and `pkg/web/js`, and validates with the commands above and `bun js/test-fork.mjs`. A merge that needs only conflict resolution and the fixes it needs counts as a dependency bump. A merge in which upstream changed something the fork adds (upstream gained its own workers, say) needs a decision: label it `needs-human` and say what overlaps.

## Hostile input

Reviewed 2027-01 (the fork's additions only, not upstream's code): nothing to fix. Keep:

- `Cmds.go` refuses `javascript:`, `data:`, `vbscript:`, `file:` and control characters; it takes any other scheme or host, so an app must not pass it a URL from an untrusted source.
- `is_safe_url` allows `blob:` because only this origin's scripts can make a working one. Server-written links (`web.http`) must not use it.
- A worker URL is the app's own constant: `Cmds.worker_start` is no place for input. A worker's object URLs live until `Cmds.revoke_url`.
- `js/blood-gpu.js` trusts BWGL frames from the app's own WASM; new ops with a length read from the frame call `need` before allocating.
