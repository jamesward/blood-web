// Builds every app twice with its framework's own Vite plugin: a server module and a client bundle.
// Leptos goes through cargo, wasm-bindgen and `wasm-opt -Oz` instead. Writes a page per app to
// `dist/pages`, with the server's HTML in it, and prints what a browser would download.
import { execFileSync } from "node:child_process"
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { brotliCompressSync, constants, gzipSync } from "node:zlib"
import { svelte } from "@sveltejs/vite-plugin-svelte"
import react from "@vitejs/plugin-react"
import vue from "@vitejs/plugin-vue"
import { build, minifySync } from "vite"
import solid2 from "vite-plugin-solid"
import solid1 from "vite-plugin-solid-1"

process.env.NODE_ENV = "production"

const FRAMEWORKS = {
  react: {
    plugin: () => react(),
    load: (app) => `import { ${app.name} as App } from "../../react/${app.file}.jsx"`,
    client: `import { hydrateRoot } from "react-dom/client"\nhydrateRoot(document.getElementById("app"), <App />)`,
    server: `import { renderToString } from "react-dom/server"\nexport const render = (props) => renderToString(<App {...props} />)`,
  },
  vue: {
    plugin: () => vue(),
    load: (app) => `import App from "../../vue/${app.vue ?? app.file}.vue"`,
    client: `import { createSSRApp } from "vue"\ncreateSSRApp(App).mount("#app")`,
    server: `import { createSSRApp } from "vue"\nimport { renderToString } from "vue/server-renderer"\nexport const render = (props) => renderToString(createSSRApp(App, props))`,
  },
  svelte: {
    plugin: () => svelte(),
    load: (app) => `import App from "../../svelte/${app.vue ?? app.file}.svelte"`,
    client: `import { hydrate } from "svelte"\nhydrate(App, { target: document.getElementById("app") })`,
    server: `import { render as draw } from "svelte/server"\nexport const render = (props) => draw(App, { props }).body`,
  },
  "solid-2": {
    plugin: () => solid2({ ssr: true }),
    load: (app) => `import { ${app.name} as App } from "../../solid-2/${app.file}.jsx"`,
    client: `import { hydrate } from "@solidjs/web"\nhydrate(() => <App />, document.getElementById("app"))`,
    server: `import { generateHydrationScript, renderToString } from "@solidjs/web"\nexport const head = generateHydrationScript()\nexport const render = (props) => renderToString(() => <App {...props} />)`,
  },
  "solid-1": {
    plugin: () => solid1({ ssr: true }),
    alias: [{ find: /^solid-js(?=\/|$)/, replacement: "solid-js-1" }],
    load: (app) => `import { ${app.name} as App } from "../../solid-1/${app.file}.jsx"`,
    client: `import { hydrate } from "solid-js/web"\nhydrate(() => <App />, document.getElementById("app"))`,
    server: `import { generateHydrationScript, renderToString } from "solid-js/web"\nexport const head = generateHydrationScript()\nexport const render = (props) => renderToString(() => <App {...props} />)`,
  },
}
// `table` is the component the server benchmark renders; `table-app` adds the buttons the browser
// benchmark presses.
const APPS = [
  { id: "counter", file: "counter", name: "Counter" },
  { id: "todo", file: "todo", name: "Todo" },
  { id: "table-app", file: "table", vue: "table-app", name: "TableApp" },
  { id: "table", file: "table", name: "Table", serverOnly: true },
]

const br = (b) => brotliCompressSync(b, { params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_LGWIN]: 22 } }).length
const page = (html, scripts, head = "") =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Bench</title><link rel="icon" href="data:,">${head}</head><body><div id="app">${html}</div>${scripts}</body></html>`

const only = process.argv.slice(2)
if (!only.length) {
  for (const dir of ["dist/entry", "dist/server", "dist/client", "dist/pages"]) rmSync(dir, { recursive: true, force: true })
}
for (const dir of ["dist/entry", "dist/pages"]) mkdirSync(dir, { recursive: true })

async function bundle(fw, id, source, server) {
  const name = `${fw}-${id}`
  const entry = `dist/entry/${name}.${server ? "server" : "client"}.jsx`
  writeFileSync(entry, source)
  const outDir = server ? `dist/server/${name}` : `dist/client/${name}`
  await build({
    configFile: false,
    logLevel: "error",
    mode: "production",
    plugins: [FRAMEWORKS[fw].plugin()],
    resolve: { alias: FRAMEWORKS[fw].alias ?? [] },
    ssr: { noExternal: true },
    build: {
      outDir, target: "es2022", ssr: server ? entry : false, modulePreload: { polyfill: false },
      rollupOptions: { input: entry, output: { entryFileNames: server ? "main.mjs" : `${name}.js`, chunkFileNames: "[name].js" } },
    },
  })
  return outDir
}

for (const fw of Object.keys(FRAMEWORKS)) {
  for (const app of APPS) {
    if (only.length && !only.includes(`${fw}-${app.id}`)) continue
    const f = FRAMEWORKS[fw]
    const serverDir = await bundle(fw, app.id, `${f.load(app)}\n${f.server}\n`, true)
    if (app.serverOnly) continue
    const dir = await bundle(fw, app.id, `${f.load(app)}\n${f.client}\n`, false)
    const { render, head } = await import(`${process.cwd()}/${serverDir}/main.mjs`)
    const html = await render({})
    writeFileSync(`dist/pages/${fw}-${app.id}.html`, page(html, `<script type="module" src="/client/${fw}-${app.id}/${fw}-${app.id}.js"></script>`, head))
    weigh(fw, app.id)
  }
}

function weigh(fw, id) {
  const dir = `dist/client/${fw}-${id}`
  const files = readdirSync(dir).filter((n) => /\.(js|wasm)$/.test(n)).map((n) => readFileSync(`${dir}/${n}`))
  const sum = (size) => files.reduce((n, b) => n + size(b), 0)
  console.log([fw, id, sum((b) => b.length), sum((b) => gzipSync(b, { level: 9 }).length), sum(br)].join("\t"))
}

const FEATURES = [
  "simd", "bulk-memory", "nontrapping-float-to-int", "sign-ext", "mutable-globals", "multivalue", "reference-types",
].map((f) => `--enable-${f}`)
if (!only.length || only.includes("leptos")) {
  const run = (cmd, ...args) => execFileSync(cmd, args, { stdio: ["ignore", "inherit", "inherit"] })
  const target = process.env.CARGO_TARGET_DIR ?? "leptos/target"
  for (const [id, feature] of [
    ["counter", "hydrate,counter"], ["todo", "hydrate,todo"], ["table-app", "hydrate,table"],
    ["client-counter", "csr,counter"], ["client-todo", "csr,todo"],
  ]) {
    const name = `leptos-${id}`
    const dir = `dist/client/${name}`
    run("cargo", "build", "--quiet", "--manifest-path", "leptos/Cargo.toml", "--release", "--lib", "--target", "wasm32-unknown-unknown", "--features", feature)
    run("wasm-bindgen", "--target", "web", "--no-typescript", "--out-name", name, "--out-dir", dir, `${target}/wasm32-unknown-unknown/release/bench_leptos.wasm`)
    run("wasm-opt", "-Oz", ...FEATURES, `${dir}/${name}_bg.wasm`, "-o", `${dir}/${name}_bg.wasm`)
    writeFileSync(`${dir}/${name}.js`, minifySync(`${name}.js`, readFileSync(`${dir}/${name}.js`, "utf8"), { module: true }).code)
    weigh("leptos", id)
  }
  run("cargo", "build", "--quiet", "--manifest-path", "leptos/Cargo.toml", "--profile", "server", "--features", "ssr", "--bin", "server")
  run(`${target}/server/server`, "pages", "dist/pages")
}
