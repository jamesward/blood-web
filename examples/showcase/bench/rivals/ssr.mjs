// Times server rendering for one framework: `node ssr.mjs react 1000`. Prints one line of JSON.
import { orders } from "./model.js"

process.env.NODE_ENV = "production"
const [name, count] = process.argv.slice(2)
const { render } = await import(`./dist/server/${name}-table/main.mjs`)
const rows = orders(+count)
const page = (html) =>
  `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Orders</title></head><body>${html}</body></html>`

let length = 0
async function run(times) {
  const start = process.hrtime.bigint()
  for (let i = 0; i < times; i++) {
    const html = render({ rows })
    length += page(typeof html === "string" ? html : await html).length
  }
  return Number(process.hrtime.bigint() - start)
}

// Warm up for two seconds, then take 41 samples of about 50 ms each.
const SAMPLES = 41
const until = performance.now() + 2000
let each = Infinity
while (performance.now() < until) each = Math.min(each, await run(1))
const times = Math.max(1, Math.round(50e6 / each))
const samples = []
for (let i = 0; i < SAMPLES; i++) samples.push((await run(times)) / times)
const html = page(await render({ rows }))
const id = process.versions.bun ? `${name}-bun` : name
console.log(JSON.stringify({ name: id, op: `ssr-${count}`, bytes: Buffer.byteLength(html), samples }))
if (length < 0) console.log(length)
