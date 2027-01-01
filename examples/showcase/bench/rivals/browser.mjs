// Drives the built pages in headless Chromium through the Chrome DevTools Protocol.
// `node browser.mjs time react` presses the five buttons of the 1,000-row table and prints one line
// of JSON per button. `node browser.mjs check` plays the same clicks into every framework and fails
// unless all of them end with the same page.
import { readFile } from "node:fs/promises"
import { readdirSync, readFileSync } from "node:fs"
import { createServer } from "node:http"
import { extname } from "node:path"
import { chromium } from "playwright-core"

const IDS = ["slots", "app", "react", "vue", "svelte", "solid-1", "solid-2", "leptos"]
const OPS = ["create", "update", "mark", "swap", "clear"]
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".wasm": "application/wasm" }

// Cross-origin isolation gives the page a clock that ticks every 5 µs instead of every 100.
const server = createServer(async (req, res) => {
  const body = await readFile(`dist${new URL(req.url, "http://x").pathname}`).catch(() => null)
  res.writeHead(body ? 200 : 404, {
    "content-type": TYPES[extname(req.url)] ?? "text/plain",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-embedder-policy": "require-corp",
  })
  res.end(body)
}).listen(0, "127.0.0.1")
await new Promise((done) => server.once("listening", done))
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM, args: ["--js-flags=--expose-gc"] })

async function open(name, { markRoot = false } = {}) {
  const page = await browser.newPage()
  if (markRoot) {
    // Mark the server-rendered root before deferred module scripts run and hydrate it.
    await page.addInitScript(() => {
      let marked = false
      const mark = () => {
        if (marked) return true
        const el = document.querySelector(".counter, .todo, .bench")
        if (!el) return false
        el.kept = true
        marked = true
        return true
      }
      const obs = new MutationObserver(() => { if (mark()) obs.disconnect() })
      obs.observe(document, { childList: true, subtree: true })
      document.addEventListener("readystatechange", () => { mark(); obs.disconnect() }, { once: true })
    })
  }
  const errors = []
  page.on("console", (m) => (m.type() === "error" || m.type() === "warning") && errors.push(m.text()))
  page.on("pageerror", (e) => errors.push(String(e)))
  await page.goto(`http://127.0.0.1:${server.address().port}/pages/${name}.html`)
  // Hydration is over once a click does something. The two extra frames let slow starters finish.
  await page.waitForLoadState("networkidle")
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
  return { page, errors }
}

// Presses every button in turn: 10 rounds to warm up, then `rounds` that count. A sample runs from
// the click until the page has changed. It stays inside one browser task, because between two tasks
// the browser may draw a frame, and that would add layout to some frameworks' times and not others'.
// `layout` adds the browser's layout of the changed table to every one of them.
const measure = async ([ops, rounds]) => {
  const settle = () => new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = r; c.port2.postMessage(0) })
  const rows = () => document.querySelectorAll(".orders tr")
  const done = {
    create: () => rows().length === 1000,
    update: () => rows()[990].cells[1].textContent.endsWith(" !") && !rows()[991].cells[1].textContent.endsWith("!"),
    mark: () => rows()[500].className === "is-open",
    swap: () => rows()[1].cells[0].textContent === "16986" && rows()[998].cells[0].textContent === "10007",
    clear: () => rows().length === 0,
  }
  const out = Object.fromEntries(ops.flatMap((op) => [[op, []], [`${op}-layout`, []]]))
  for (let round = -10; round < rounds; round++) {
    for (const op of ops) {
      const button = document.querySelector(`[data-op=${op}]`)
      document.body.offsetHeight
      gc()
      await settle()
      const start = performance.now()
      button.click()
      // Most frameworks change the page in a microtask, and some need a few in a row.
      for (let i = 0; i < 20; i++) await null
      const end = performance.now()
      if (!done[op]()) throw new Error(`${op} left the wrong rows`)
      const checked = performance.now()
      document.body.offsetHeight
      const laid = performance.now()
      if (round >= 0) { out[op].push((end - start) * 1e6); out[`${op}-layout`].push((end - start + laid - checked) * 1e6) }
    }
  }
  return out
}

// What a person sees: tags, classes, text and form state, without each framework's own markers.
const shape = () => {
  const walk = (el) => {
    const attrs = ["class", "type", "name", "placeholder", "aria-label", "action", "method", "data-op"]
      .flatMap((a) => (el.getAttribute(a) ? [`${a}=${el.getAttribute(a).trim()}`] : []))
    if (el.tagName === "INPUT") attrs.push(`value=${el.type === "checkbox" ? "" : el.value}`, `checked=${el.checked}`)
    const kids = [...el.childNodes].flatMap((n) => (n.nodeType === 1 ? [walk(n)] : n.nodeType === 3 && n.data.trim() ? [n.data] : []))
    const text = kids.reduce((all, k) => (typeof k === "string" && typeof all.at(-1) === "string" ? [...all.slice(0, -1), all.at(-1) + k] : [...all, k]), [])
    return [el.tagName.toLowerCase(), attrs, text]
  }
  return JSON.stringify(walk(document.querySelector(".counter, .todo, .bench")), null, 1)
}

// Processor time the browser's helpers have used, in clock ticks (Linux only). Chromium doesn't wait
// for them when it closes, so `bench-server race` would take their work for someone else's.
function helperTicks() {
  const all = new Map()
  for (const pid of readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
    try {
      const f = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1).split(" ")
      all.set(+pid, { parent: +f[1], ticks: +f[11] + +f[12] })
    } catch {}
  }
  let sum = 0
  for (const [, p] of all) {
    let depth = 0, up = p.parent
    while (up && up !== process.pid) { up = all.get(up)?.parent; depth++ }
    if (up && depth > 0) sum += p.ticks
  }
  return sum
}

const SCRIPTS = {
  counter: async (page) => { for (const i of [1, 1, 1, 0]) await page.locator(".counter__btn").nth(i).click() },
  todo: async (page) => {
    await page.fill(".todo__input", "Write a letter")
    await page.press(".todo__input", "Enter")
    await page.locator(".todo__item input").nth(2).click()
    await page.locator(".todo__del").nth(0).click()
    await page.locator(".todo__filter").nth(1).click()
    await page.fill(".todo__input", "  Post it ")
    await page.locator(".todo__add").click()
    await page.locator(".todo__filter").nth(2).click()
    await page.locator(".todo__item input").nth(0).click()
    await page.locator(".todo__filter").nth(0).click()
  },
  "table-app": async (page) => { for (const op of OPS.slice(0, 4)) await page.click(`[data-op=${op}]`) },
}

const [mode, id, rounds = "20"] = process.argv.slice(2)
let failed = false
if (mode === "time") {
  const { page, errors } = await open(`${id}-table-app`)
  const out = await page.evaluate(measure, [OPS, +rounds])
  if (errors.length) throw new Error(errors.join("\n"))
  for (const [op, samples] of Object.entries(out)) console.log(JSON.stringify({ name: id, op, bytes: 0, samples }))
  console.log(`ticks ${helperTicks()}`)
} else {
  for (const [app, play] of Object.entries(SCRIPTS)) {
    let want
    for (const id of IDS) {
      const { page, errors } = await open(`${id}-${app}`, { markRoot: true })
      const title = await page.title()
      await play(page)
      await page.waitForTimeout(50)
      const got = await page.evaluate(shape)
      want ??= got
      const kept = await page.evaluate(() => document.querySelector(".counter, .todo, .bench")?.kept === true)
      const ok = got === want && kept && !errors.length && title
      if (!ok) failed = true
      console.log(ok ? "same" : "DIFFERENT", app, id, kept ? "" : "(server HTML was replaced)", errors.join(" | "))
      if (got !== want) console.log(got.split("\n").filter((l, i) => l !== want.split("\n")[i]).slice(0, 12).join("\n"))
      await page.close()
    }
  }
}
await browser.close()
server.close()
if (failed) process.exitCode = 1
