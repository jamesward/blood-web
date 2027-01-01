# The same apps in other frameworks

A counter, a to-do list, and a table of orders, with the markup and behavior of `examples/counter`, `examples/todo`, and `bench/table`. They exist to be measured, and nothing here is part of the site. `package.json` and `leptos/Cargo.toml` pin every version.

| File | What it does |
| --- | --- |
| `build.mjs` | Builds each app for the server and the browser, writes a page for it to `dist/pages`, and prints its raw, gzip, and Brotli size. `bun build.mjs react-counter` builds only that one |
| `ssr.mjs` | Times server rendering: `node ssr.mjs react 1000` |
| `browser.mjs` | `check` plays the same clicks into every framework and compares the pages they end with. `time react` times the five buttons above the table |
| `scaffold.mjs` | Makes the smallest project for each JavaScript framework and prints how many packages it needs and what they weigh |

You need Bun and Node. Leptos also needs Rust with the `wasm32-unknown-unknown` target, `wasm-bindgen` at the version in `Cargo.toml`, and `wasm-opt`. `browser.mjs` runs the Chromium named in `CHROMIUM`.

## Add blood-web

Build the seven modules with the flags in the showcase README, then put them and their pages beside the others:

```sh
blood build counter.bw_call -o target/counter.wasm $WASM
blood build todo_mini.bw_call -o target/todo-mini.wasm $WASM
blood build slots_counter.bw_call -o target/slots-counter.wasm $WASM
blood build slots_todo.bw_call -o target/slots-todo.wasm $WASM
blood build bench_counter.bw_call -o target/bench-counter.wasm $WASM
blood build bench_table.bw_call -o target/bench-table.wasm $WASM
blood build bench_table_slots.bw_call -o target/bench-table-slots.wasm $WASM
./target/bench-server pages examples/showcase/bench/rivals/dist
```

For the smallest builds, add `--strip-blame`, run `wasm-opt -Oz` on the result with the `--enable-` flags in `scripts/sizes.mjs`, and save it under the same name in `target/smallest` first.

`dist/footprint.tsv` has a line per framework: its id, how many packages the counter needs, and their bytes, with tabs between them. `scaffold.mjs` prints the lines for the JavaScript frameworks. Ours is `app`, with two packages: `web`, which is the files in `pkg/web` and its `internal` and `diff` folders, and `motion`, which comes from Blood.

## Take turns

`bench-server race <file> <rounds> <command>...` runs every command once per round, so a busier minute slows all of them. It repeats a run when other programs used more than a third of the processors, and it only works on Linux:

```sh
mkdir -p dist/runs
bench-server race dist/runs/ssr-1000.jsonl 7 "bench-server ssr 1000" "node ssr.mjs svelte 1000" "node ssr.mjs react 1000"
bench-server race dist/runs/browser.jsonl 7 "node browser.mjs time app" "node browser.mjs time react"
```

To time builds, `bench-server clock <name> <op> <prepare> <command>` runs `prepare` and then times `command`. For the op `build`, `prepare` deletes everything compiled. For `edit`, it changes one line of the source, and the command is a `--dev` build.
