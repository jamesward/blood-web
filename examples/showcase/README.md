# Showcase

The `blood-web` site, built with `blood-web`: a home page with three live demos, a few smaller pages, and the benchmarks behind the numbers on them.

| Folder | What it holds |
| --- | --- |
| `site/` | The pages and stylesheets, as functions of `Facts` |
| `ui/` | The three demos: patches, sync, and motion |
| `wasm/` | The browser module that runs them |
| `samples/` | The code shown on the pages, with tests |
| `gen/` | The generator. It weighs every file it writes, prints the weights on the pages, and repeats until the two agree |
| `bench/` | The benchmarks, and the same apps in other frameworks under `rivals/` |

## Build it and measure it

From the root of the repository, with the `brotli` command installed:

```sh
# This site, in target/showcase-dist
WASM="--emit cdylib --target wasm32-unknown-unknown --opt z --lto full"
blood build showcase.wasm.bw_call -o target/showcase.wasm $WASM
blood build slots_counter.bw_call -o target/slots-counter.wasm $WASM
blood build showcase.gen.main -o target/showcase-gen
./target/showcase-gen

# Our server rendering, patches, encodings, and sync
blood build bench_server.main -o target/bench-server --opt 3 --lto full
./target/bench-server ssr 1000
blood bench -k showcase.bench --samples 41 --min-ms 2000 --json

# The other frameworks, and our benchmark pages beside them
(cd examples/showcase/bench/rivals && bun install && bun build.mjs && node ssr.mjs react 1000)
blood build counter.bw_call -o target/counter.wasm $WASM
blood build todo_mini.bw_call -o target/todo-mini.wasm $WASM
blood build slots_todo.bw_call -o target/slots-todo.wasm $WASM
blood build bench_counter.bw_call -o target/bench-counter.wasm $WASM
blood build bench_table.bw_call -o target/bench-table.wasm $WASM
blood build bench_table_slots.bw_call -o target/bench-table-slots.wasm $WASM
./target/bench-server pages examples/showcase/bench/rivals/dist

# Clicks in a browser, after checking that every framework ends with the same page
cd examples/showcase/bench/rivals
export CHROMIUM=/path/to/chrome-headless-shell
node browser.mjs check
node browser.mjs time react
```

Serve `target/showcase-dist` with any static host. Each file has a `.br` version beside it, which is the size the pages quote.

## Record new measurements

`measured.json` holds every number that doesn't come from the site's own files. [`bench/rivals/README.md`](bench/rivals/README.md) explains how to fill `dist/`: the apps in `client/`, one line of JSON per run in `runs/*.jsonl`, and `footprint.tsv`. Then, from the root:

```sh
./target/showcase-gen measure --dist examples/showcase/bench/rivals/dist \
  --date 2026-12-31 --cpu "<processor>" --os "<system>" --commit <sha> \
  --node <version> --bun <version> --rust <version> --browser "<name and version>"
```

It pools the samples of every run, writes the median, the fastest, and the 95th percentile, and refuses to finish if a number the pages need is missing.

Timing takes hours on a quiet machine, and weighing takes minutes. After a new Blood, weigh our own apps again and keep the rest:

```sh
./target/showcase-gen weigh --dist examples/showcase/bench/rivals/dist --date 2026-12-31 --commit <sha>
```

The pages say which Blood the speeds came from, and which the sizes. The version itself is read from `workspace.blood`.
