// End-to-end headless verification for blood-web v4:
// 1. Compiled WASM islands (0 imports, bw_call export, BWOP v4 OPEN/COMMIT/CLOSE)
// 2. Built landing site (target/landing-dist): Tier 0/1/2 script invariants, hashed asset links, lazy-chunk siblings, sitemap/robots/manifest
// 3. serve.mjs path safety + 127.0.0.1 HTTP smoke
// 4. blood-canvas2d.js ops 51-54
// 5. blood-gpu.js vertex attributes after buffer delete/replace
// 6. blood-worker.js bounded bodies (413), alloc failure (503), and cached FETCH
import { createHash } from "node:crypto";
import { readFileSync, existsSync, readdirSync, statSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { createRuntime } from "./blood-core.js";
import { createWorker } from "./blood-worker.js";
import { applyCanvas2d } from "./blood-canvas2d.js";
import { applyGpu } from "./blood-gpu.js";
import { resolveSafePath, startServer } from "./serve.mjs";

function assert(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

function encodeVarint(n) {
  const out = [];
  n >>>= 0;
  do {
    let b = n & 127;
    n >>>= 7;
    if (n) b |= 128;
    out.push(b);
  } while (n);
  return out;
}

function encodeOpen(name, reduced = 0, props = new Uint8Array(0)) {
  const nb = new TextEncoder().encode(name);
  const out = new Uint8Array(4 + nb.length + 1 + 4 + props.length);
  const dv = new DataView(out.buffer);
  let o = 0;
  dv.setUint32(o, nb.length, true); o += 4;
  out.set(nb, o); o += nb.length;
  out[o++] = reduced;
  dv.setUint32(o, props.length, true); o += 4;
  out.set(props, o);
  return out;
}

// 1. Compiled v4 WASM islands (freestanding, 0 imports, BWOP v4 frame)
{
  const MAGIC = 0x504f5742; // "BWOP"
  const ABI_OPEN = 1, ABI_COMMIT = 3, ABI_CLOSE = 9;
  const targets = [
    ["target/slots-counter.wasm", "slots-counter"],
    ["target/slots-todo.wasm", "slots-todo"],
    ["target/counter.wasm", "counter"],
    ["target/todo-mini.wasm", "todo-mini"],
    ["target/crud.wasm", "crud"],
    ["target/todo.release.wasm", "todo-app"],
  ];
  let checked = 0;
  for (const [file, partName] of targets) {
    if (!existsSync(file)) continue;
    const bytes = readFileSync(file);
    const mod = await WebAssembly.compile(bytes);
    const imports = WebAssembly.Module.imports(mod);
    assert(imports.length === 0, `${file} must have 0 imports, got ${imports.length}`);
    const inst = await WebAssembly.instantiate(mod, {});
    const ex = inst.exports;
    assert(typeof ex.bw_call === "function", `${file} must export bw_call`);
    assert(ex.memory instanceof WebAssembly.Memory, `${file} must export memory`);
    assert(typeof ex.blood_alloc === "function" && typeof ex.blood_free === "function", `${file} must export blood_alloc/blood_free`);
    const rt = createRuntime(ex, bytes.byteLength);
    const openRes = rt.call(ABI_OPEN, 1, encodeOpen(partName), "OPEN", true);
    assert(openRes.byteLength === 1 && openRes[0] === 1, `${file} OPEN(${partName}) expected [1], got [${Array.from(openRes)}]`);
    const frame = rt.call(ABI_COMMIT, 1, new Uint8Array([1]), "COMMIT", true);
    assert(frame.byteLength >= 24, `${file} COMMIT frame too short: ${frame.byteLength}`);
    const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    assert(dv.getUint32(0, true) === MAGIC, `${file} bad BWOP magic`);
    assert(dv.getUint16(4, true) === 4, `${file} expected BWOP v4, got ${dv.getUint16(4, true)}`);
    const count = dv.getUint32(12, true);
    const opsLen = dv.getUint32(16, true);
    const strLen = dv.getUint32(20, true);
    assert(count > 0, `${file} COMMIT must emit >0 ops`);
    assert(24 + opsLen + strLen <= frame.byteLength, `${file} BWOP lengths overflow frame`);
    rt.call(ABI_CLOSE, 1, new Uint8Array(0), "CLOSE");
    checked++;
  }
  console.log(`PASS v4 WASM islands (${checked} compiled modules verified, 0 imports, BWOP v4)`);
}

// 5. Built landing site invariants
const dist = "target/landing-dist";
if (existsSync(dist)) {
  const manifest = JSON.parse(readFileSync(join(dist, "build-manifest.json"), "utf8"));
  const home = readFileSync(join(dist, "index.html"), "utf8");
  const demo = readFileSync(join(dist, "demo/index.html"), "utf8");
  const priv = readFileSync(join(dist, "privacy/index.html"), "utf8");
  const nf = readFileSync(join(dist, "404.html"), "utf8");
  const sm = readFileSync(join(dist, "sitemap.xml"), "utf8");

  assert(!priv.includes("<script"), "/privacy must be Tier 0 (0 <script> tags)");
  assert(!nf.includes("<script"), "/404.html must be Tier 0 (0 <script> tags)");
  assert(manifest.tap_runtime && home.includes(manifest.tap_runtime), "/ must load hashed blood-tap runtime");
  assert(!manifest.boot_runtime || !home.includes(manifest.boot_runtime), "/ must not load Tier 2 blood-boot runtime");
  assert(manifest.boot_runtime && demo.includes(manifest.boot_runtime), "/demo must load hashed blood-boot runtime");
  const motionUrl = manifest.assets["blood-motion.js"];
  const netUrl = manifest.assets["blood-net.js"];
  const hostUrl = manifest.assets["blood-host.js"];
  assert(motionUrl && /^\/assets\/blood-motion\.[0-9a-f]{12}\.js$/.test(motionUrl), `hashed blood-motion asset missing: ${motionUrl}`);
  assert(netUrl && /^\/assets\/blood-net\.[0-9a-f]{12}\.js$/.test(netUrl), `hashed blood-net asset missing: ${netUrl}`);
  assert(hostUrl && /^\/assets\/blood-host\.[0-9a-f]{12}\.js$/.test(hostUrl), `hashed blood-host asset missing: ${hostUrl}`);
  const bootCode = readFileSync(join(dist, manifest.boot_runtime.replace(/^\/+/, "")), "utf8");
  assert(bootCode.includes(`./${motionUrl.split("/").pop()}`), "blood-boot must import hashed blood-motion chunk");
  assert(bootCode.includes(`./${netUrl.split("/").pop()}`), "blood-boot must import hashed blood-net chunk");
  assert(bootCode.includes(`./${hostUrl.split("/").pop()}`), "blood-boot must import hashed blood-host chunk");
  assert(!bootCode.includes("./blood-motion.min.js") && !bootCode.includes("./blood-net.min.js") && !bootCode.includes("./blood-host.min.js"), "blood-boot must not keep unhashed lazy imports");
  assert(!home.includes(".wasm"), "/ must ship 0 KB WASM");
  assert(home.includes("application/ld+json"), "/ must include JSON-LD");
  assert(demo.includes("data-bw-island=\"counter\"") && demo.includes("data-bw-island=\"todo-mini\""), "/demo must have both islands");
  assert(!sm.includes("404"), "sitemap must exclude 404.html");
  assert(existsSync(join(dist, "favicon.svg")), "public/favicon.svg copied");
  assert(existsSync(join(dist, "llms.txt")), "llms.txt written");
  assert(existsSync(join(dist, "_headers")), "_headers written");
  assert(existsSync(join(dist, "robots.txt")), "robots.txt written");

  // Verify every hashed asset in manifest exists on disk.
  for (const [k, url] of Object.entries(manifest.assets)) {
    const rel = url.replace(/^\/+/, "");
    assert(existsSync(join(dist, rel)), `missing asset ${k} -> ${rel}`);
  }

  // Regression check (anomalyco/blood-web#3): emitted files must respect umask read bits (not 0600).
  if (process.platform !== "win32") {
    const u = process.umask(0o022);
    process.umask(u);
    const wantRead = 0o044 & ~u;
    if (wantRead !== 0) {
      const checkModes = (dir) => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            checkModes(full);
          } else if (entry.isFile()) {
            const st = statSync(full);
            const mode = st.mode & 0o777;
            assert(
              (st.mode & wantRead) === wantRead,
              `${full} has mode 0${mode.toString(8).padStart(3, "0")} (expected read bits 0${wantRead.toString(8).padStart(3, "0")} under umask 0${u.toString(8).padStart(3, "0")})`,
            );
          }
        }
      };
      checkModes(dist);
    }
  }
  console.log("PASS landing-dist invariants (Tier 0/1/2, hashed assets, sitemap, headers)");
}

// 6. Static preview server path-safety + 127.0.0.1 HTTP smoke test
{
  const fakeRoot = resolve("target", "landing-dist");
  const okTargets = ["/", "/index.html", "/demo/", "/demo/index.html", "/favicon.svg?v=1", "/.well-known/info.txt", "/console.html", "/com10.txt"];
  for (const t of okTargets) {
    const r = resolveSafePath(fakeRoot, t);
    assert(r.status === 200 && r.path, `expected 200 for ${t}, got ${r.status}`);
  }
  const badTargets = [
    "",
    "index.html",
    "/..",
    "/../landing-dist-secret/x",
    "/a/../../landing-dist-secret/x",
    "/%2e%2e/landing-dist-secret/x",
    "/a/./b",
    "/%2e/index.html",
    "/a\\b",
    "/..%5csecret",
    "/..%5Csecret",
    "/%5c%5cevil%5cshare",
    "/a%2fb",
    "/index.html%00.png",
    "//evil/share",
    "\\\\evil\\share",
    "/\\evil/share",
    "\\/evil/share",
    "\\??\\UNC\\evil\\share",
    "/??/UNC/evil/share",
    "/??\\UNC\\evil\\share",
    "/%3f%3f/UNC/evil/share",
    "/%5c%3f%3f%5cC:%5cWindows",
    "/a//b",
    "/demo//",
    "/index.html::$DATA",
    "/index.html:stream",
    "/C:foo",
    "/index.html.",
    "/index.html ",
    "/index.html%20",
    "/demo./index.html",
    "/demo%20/index.html",
    "/CON",
    "/con.txt",
    "/CON .txt",
    "/CON%20.txt",
    "/CON%20%20.tar.gz",
    "/PRN",
    "/AUX.html",
    "/NUL",
    "/COM1",
    "/com9.js",
    "/LPT1",
    "/lpt9%20.css",
    "/COM%C2%B9.txt",
    "/LPT%C2%B2",
    "/COM%C2%B3",
    "http://127.0.0.1:4173//evil/share",
    "http://127.0.0.1:4173/../landing-dist-secret/x",
    "http://127.0.0.1:4173/..%5csecret",
    "http://127.0.0.1:4173/??/UNC/evil/share",
  ];
  for (const t of badTargets) {
    const r = resolveSafePath(fakeRoot, t);
    assert(r.status === 403, `expected 403 for ${JSON.stringify(t)}, got ${r.status}`);
  }
  assert(resolveSafePath(fakeRoot, "/%E0%A4%A").status === 400, "malformed UTF-8 percent escape must return 400");
  assert(resolveSafePath(fakeRoot, "/%ZZ").status === 400, "invalid percent escape must return 400");

  if (existsSync(dist)) {
    const rawHttpStatus = (port, target) => new Promise((res, rej) => {
      const sock = createConnection({ host: "127.0.0.1", port }, () => {
        sock.write(`GET ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
      });
      let buf = "";
      sock.setTimeout(5000, () => { sock.destroy(); rej(new Error(`timeout for ${target}`)); });
      sock.on("data", (d) => { buf += d.toString("latin1"); });
      sock.on("end", () => {
        const m = buf.match(/^HTTP\/1\.[01] (\d{3})/);
        res(m ? Number(m[1]) : 0);
      });
      sock.on("error", rej);
    });

    const manifest = JSON.parse(readFileSync(join(dist, "build-manifest.json"), "utf8"));
    const server = startServer(dist, 0);
    try {
      const base = `http://127.0.0.1:${server.port}`;
      const rHome = await fetch(`${base}/`);
      assert(rHome.status === 200 && (await rHome.text()).includes("blood-web"), "GET / failed");
      const rDemo = await fetch(`${base}/demo/`);
      assert(rDemo.status === 200, "GET /demo/ failed");
      const rPriv = await fetch(`${base}/privacy/`);
      assert(rPriv.status === 200 && !(await rPriv.text()).includes("<script"), "GET /privacy/ failed");
      const rWasm = await fetch(`${base}${manifest.assets["counter.wasm"]}`);
      assert(rWasm.status === 200 && rWasm.headers.get("content-type") === "application/wasm", "GET counter.wasm MIME failed");
      const rNf = await fetch(`${base}/does-not-exist`);
      assert(rNf.status === 404 && (await rNf.text()).includes("404"), "GET /does-not-exist should serve 404.html");

      for (const target of [
        "/..%5c..%5csecret",
        "/%2e%2e/landing-dist-secret/x",
        "/index.html::$DATA",
        "/index.html.",
        "/index.html%20",
        "/CON%20.txt",
        "/NUL",
        "/%3f%3f/UNC/evil/share",
        "/%5c%5cevil%5cshare",
        "//evil/share",
        "/a%2fb",
      ]) {
        const code = await rawHttpStatus(server.port, target);
        assert(code === 400 || code === 403 || code === 404, `expected rejection for ${target}, got ${code}`);
        assert(code !== 200, `must never return 200 for ${target}`);
      }
      for (const target of ["/index.html::$DATA", "/index.html.", "/index.html%20", "/CON%20.txt", "/..%5csecret", "/%3f%3f/UNC/evil/share"]) {
        const code = await rawHttpStatus(server.port, target);
        assert(code === 403 || code === 400, `expected 400/403 for ${target}, got ${code}`);
      }
      const badPct = await rawHttpStatus(server.port, "/%E0%A4%A");
      assert(badPct === 400, `expected 400 for malformed percent encoding, got ${badPct}`);
    } finally {
      server.stop(true);
    }
  }
  {
    const tmp = mkdtempSync(join(tmpdir(), "bw-serve-cc-"));
    try {
      mkdirSync(join(tmp, "fonts"), { recursive: true });
      mkdirSync(join(tmp, "assets"), { recursive: true });
      writeFileSync(join(tmp, "index.html"), "<!doctype html><p>hi</p>");
      writeFileSync(join(tmp, "fonts", "mono.woff2"), "font");
      writeFileSync(join(tmp, "fonts", "fonts.css"), "body{}");
      writeFileSync(join(tmp, "assets", "app.0123456789ab.js"), "");
      writeFileSync(join(tmp, "assets", "app.0123456789ab.min.js"), "");
      writeFileSync(join(tmp, "assets", "report.20270101.draft.json"), "{}");
      writeFileSync(join(tmp, "assets", "plain.css"), "");
      const srv = startServer(tmp, 0);
      try {
        const cc = async (u) => (await fetch(`http://127.0.0.1:${srv.port}${u}`)).headers.get("cache-control");
        const imm = "public, max-age=31536000, immutable";
        assert((await cc("/")) === "no-cache", "HTML should be no-cache");
        assert((await cc("/fonts/mono.woff2?v=1")) === imm, "woff2 should be immutable");
        assert((await cc("/fonts/fonts.css")) === null, "unhashed /fonts/fonts.css must not be immutable");
        assert((await cc("/assets/app.0123456789ab.js")) === imm, "hashed asset should be immutable");
        assert((await cc("/assets/app.0123456789ab.min.js")) === imm, "hashed .min.js should be immutable");
        assert((await cc("/assets/report.20270101.draft.json")) === null, "multi-dot unhashed asset must not be immutable");
        assert((await cc("/assets/plain.css")) === null, "unhashed asset must not be immutable");
        assert((await cc("/missing.woff2")) === null, "404 must not set Cache-Control");
      } finally {
        srv.stop(true);
      }
      const devSrv = startServer(tmp, 0, { dev: true });
      try {
        const r = await fetch(`http://127.0.0.1:${devSrv.port}/fonts/mono.woff2`);
        assert(r.headers.get("cache-control") !== "public, max-age=31536000, immutable", "dev mode must not be immutable");
      } finally {
        devSrv.stop(true);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  console.log("PASS serve.mjs path safety + 127.0.0.1 HTTP smoke");
}

// 8. blood-canvas2d.js ops 51-54
{
  const te = new TextEncoder();
  const ops = [];
  const data = [];
  const pushF = (v) => { const b = new ArrayBuffer(4); new DataView(b).setFloat32(0, v, true); ops.push(...new Uint8Array(b)); };
  const pushS = (s) => { const r = te.encode(s); ops.push(...encodeVarint(data.length), ...encodeVarint(r.length)); data.push(...r); };
  ops.push(51, 0); // smoothing(false)
  ops.push(52); pushS("blur(2px)"); // filter
  ops.push(44, 1, 8, 8); // offscreen_begin(1, 8, 8)
  ops.push(45); // offscreen_end
  ops.push(53, 1); for (const v of [1, 2, 3, 4, 10, 20, 30, 40]) pushF(v); // draw_offscreen_sub
  ops.push(54); for (const v of [0, 0, 10, 0]) pushF(v); ops.push(2);
  for (const v of [0, 255, 0, 0, 1, 1, 0, 0, 255, 0.5]) pushF(v); // linear_grad_stroke
  const buf = new Uint8Array(16 + ops.length + data.length);
  const dv = new DataView(buf.buffer);
  dv.setUint32(0, 0x32435742, true);
  dv.setUint16(4, 1, true);
  dv.setUint32(8, ops.length, true);
  dv.setUint32(12, data.length, true);
  buf.set(ops, 16);
  buf.set(data, 16 + ops.length);

  const draws = [];
  const stops = [];
  const offCtx = {};
  const ctx = {
    imageSmoothingEnabled: true,
    filter: "none",
    fillStyle: null,
    strokeStyle: null,
    drawImage(...args) { draws.push(args); },
    createLinearGradient(x0, y0, x1, y1) {
      return { coords: [x0, y0, x1, y1], addColorStop(t, c) { stops.push([t, c]); } };
    },
  };
  const canvas = {
    getContext: () => ctx,
    ownerDocument: { createElement: () => ({ width: 0, height: 0, getContext: () => offCtx }) },
  };
  assert(applyCanvas2d(canvas, buf) === 6, "canvas2d op count");
  assert(ctx.imageSmoothingEnabled === false && ctx.filter === "blur(2px)", "canvas2d smoothing/filter");
  assert(draws.length === 1 && draws[0].slice(1).join(",") === "1,2,3,4,10,20,30,40", "canvas2d draw_offscreen_sub");
  assert(ctx.strokeStyle && ctx.fillStyle === null && stops.length === 2, "canvas2d linear_grad_stroke");
  console.log("PASS blood-canvas2d.js ops 51-54");
}

// 9. blood-gpu.js: deleting a buffer disables its attributes; replacing one keeps them attached to the new data
{
  // Like WebGL, the fake rejects a draw while any enabled attribute has no buffer.
  // A successful draw records the data each enabled attribute reads.
  const makeCanvas = () => {
    const enabled = new Set(), bound = new Map(), draws = [];
    let arrayBuffer = null;
    const gl = {
      ARRAY_BUFFER: 1,
      isContextLost: () => false,
      createVertexArray: () => ({}),
      bindVertexArray() {},
      createBuffer: () => ({ data: null }),
      bindBuffer(_target, buf) { arrayBuffer = buf; },
      bufferData(_target, data) { arrayBuffer.data = [...data]; },
      deleteBuffer(buf) { for (const [loc, b] of bound) if (b === buf) bound.delete(loc); },
      enableVertexAttribArray(loc) { enabled.add(loc); },
      disableVertexAttribArray(loc) { enabled.delete(loc); },
      vertexAttribPointer(loc) { bound.set(loc, arrayBuffer); },
      vertexAttribDivisor() {},
      drawArrays() {
        const ok = [...enabled].every((loc) => bound.has(loc));
        draws.push(ok ? [...enabled].map((loc) => `${loc}:${bound.get(loc).data}`).join(" ") : "rejected");
      },
      drawArraysInstanced() { gl.drawArrays(); },
      createShader: () => ({}),
      shaderSource() {},
      compileShader() {},
      getShaderParameter: () => true,
      deleteShader() {},
      createProgram: () => ({}),
      attachShader() {},
      linkProgram() {},
      getProgramParameter: () => true,
      useProgram() {},
    };
    const canvas = { getContext: () => gl, addEventListener() {} };
    return { canvas, enabled, draws };
  };
  // Every operand here is below 128, so each varint is one byte.
  const frame = (...ops) => {
    const code = [], data = [];
    for (const { op, bytes, tail = [] } of ops) {
      code.push(...op);
      if (bytes) { code.push(data.length, bytes.length); data.push(...bytes); }
      code.push(...tail);
    }
    const out = new Uint8Array(16 + code.length + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x4c475742, true);
    dv.setUint16(4, 1, true);
    dv.setUint32(8, code.length, true);
    dv.setUint32(12, data.length, true);
    out.set(code, 16);
    out.set(data, 16 + code.length);
    return out;
  };
  const create = (id, byte) => ({ op: [5, id], bytes: [byte], tail: [0] });
  const del = (id) => ({ op: [25, id] });
  const bind = (id, loc) => ({ op: [21, id, loc, 2, 8, 0] });
  const bindInstanced = (id, loc) => ({ op: [29, id, loc, 2, 8, 0, 1] });
  const program = [{ op: [3, 1], bytes: [] }, { op: [4, 1] }]; // draws are skipped without one
  const draw = { op: [22, 0, 0, 3] };
  const drawInstanced = { op: [30, 0, 0, 3, 1] };

  for (const [kind, bindOp, drawOp] of [["plain", bind, draw], ["instanced", bindInstanced, drawInstanced]]) {
    const setup = frame(...program, create(1, 10), create(2, 20), bind(1, 0), bindOp(2, 1), bindOp(2, 2), drawOp);

    const deleted = makeCanvas();
    applyGpu(deleted.canvas, setup);
    applyGpu(deleted.canvas, frame(del(2), drawOp));
    assert(deleted.draws.join("|") === "0:10 1:20 2:20|0:10", `gpu delete ${kind}: ${deleted.draws.join("|")}`);

    // Replaced buffers are drawn with their new data, without binding again; deleting one still disables it.
    const replaced = makeCanvas();
    applyGpu(replaced.canvas, setup);
    applyGpu(replaced.canvas, frame(create(2, 21), drawOp, create(1, 11), drawOp));
    assert([...replaced.enabled].join() === "0,1,2", `gpu replace ${kind}: attributes stay enabled`);
    applyGpu(replaced.canvas, frame(del(2), drawOp));
    assert(
      replaced.draws.join("|") === "0:10 1:20 2:20|0:10 1:21 2:21|0:11 1:21 2:21|0:11",
      `gpu replace ${kind}: ${replaced.draws.join("|")}`,
    );
  }

  // An attribute that has moved to another buffer stays enabled when its old buffer goes.
  const moved = makeCanvas();
  applyGpu(moved.canvas, frame(...program, create(1, 10), create(2, 20), bind(2, 0), bind(1, 0), del(2), draw));
  assert(moved.draws.join("|") === "0:10", `gpu moved attribute: ${moved.draws.join("|")}`);
  console.log("PASS blood-gpu.js vertex attributes after buffer delete/replace");
}

// 10. blood-worker.js bounded bodies (413), alloc failure (503), and cached FETCH
{
  const emptyMod = await WebAssembly.compile(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
  const origInst = WebAssembly.instantiate;
  const origFetch = globalThis.fetch;
  const origCaches = globalThis.caches;
  const origNow = Date.now;
  const te = new TextEncoder();
  const td = new TextDecoder();

  const makeMockWorker = (makeExports, options = {}) => {
    const state = {
      mem: new WebAssembly.Memory({ initial: 4 }),
      bump: 64,
      live: new Map(),
      doubleFrees: 0,
      zeroFrees: 0,
      allocCount: 0,
      failAt: 0,
      inBufFreedBeforeResume: false,
      firstPtr: 0,
    };
    new Uint8Array(state.mem.buffer)[0] = 0xA5;
    const baseEx = {
      memory: state.mem,
      blood_alloc(cap) {
        state.allocCount++;
        if (state.failAt === state.allocCount) return 0;
        const p = state.bump;
        state.bump += (cap + 15) & ~15;
        state.live.set(p, cap);
        if (!state.firstPtr) state.firstPtr = p;
        return p;
      },
      blood_free(ptr, cap) {
        if (ptr === 0) { state.zeroFrees++; return; }
        if (!state.live.has(ptr) || state.live.get(ptr) !== cap) { state.doubleFrees++; return; }
        state.live.delete(ptr);
        if (state.live.size === 0 && state.bump > 131072) state.bump = 64;
      },
    };
    const exports = { ...baseEx, ...makeExports(state) };
    const worker = createWorker(emptyMod, options);
    const run = async (req, env, ctx) => {
      WebAssembly.instantiate = async () => ({ exports });
      try { return await worker.fetch(req, env, ctx); }
      finally { WebAssembly.instantiate = origInst; }
    };
    return { state, run };
  };

  const writeStr = (mem, ptr, cap, s) => {
    const b = te.encode(s);
    if (b.byteLength <= cap) new Uint8Array(mem.buffer, ptr, b.byteLength).set(b);
    return b.byteLength;
  };

  // 10a. 413 with Content-Length and without Content-Length (stream)
  {
    const { run } = makeMockWorker((st) => ({
      bw_http_handle: (_ip, _il, op, oc) => writeStr(st.mem, op, oc, "REPLY 200\n\nok"),
    }), { maxRequestBytes: 16 });
    const r1 = await run(new Request("https://example.test/p", {
      method: "POST",
      headers: { "content-length": "100" },
      body: "small",
    }));
    assert(r1.status === 413, `expected 413 with content-length, got ${r1.status}`);

    const stream = new ReadableStream({
      start(ctl) {
        ctl.enqueue(te.encode("0123456789"));
        ctl.enqueue(te.encode("abcdefghij"));
        ctl.close();
      },
    });
    const r2 = await run({ method: "POST", url: "https://example.test/p", headers: new Headers(), body: stream });
    assert(r2.status === 413, `expected 413 without content-length, got ${r2.status}`);

    let cancelCalled = false;
    const realStreamReq = new Request("https://example.test/p", {
      method: "POST",
      body: new ReadableStream({
        start(ctl) {
          ctl.enqueue(te.encode("0123456789"));
          ctl.enqueue(te.encode("abcdefghij"));
        },
        cancel() {
          cancelCalled = true;
          return new Promise(() => {});
        },
      }),
      duplex: "half",
    });
    assert(realStreamReq.headers.get("content-length") === null, "stream Request should omit content-length");
    const r2b = await run(realStreamReq);
    assert(r2b.status === 413, `expected 413 for streaming Request without content-length, got ${r2b.status}`);
    assert(cancelCalled || r2b.status === 413, "streaming Request should return 413 without hanging");

    const r3 = await run(new Request("https://example.test/p", { method: "POST", body: "hello" }));
    assert(r3.status === 200 && (await r3.text()) === "ok", "small POST should pass");

    // ASSET forwards POST bodyText without cloning and passes GET request directly
    const { run: runAsset } = makeMockWorker((st) => ({
      bw_http_handle: (_ip, _il, op, oc) => writeStr(st.mem, op, oc, "ASSET 0 0\n\n"),
    }));
    let seenAssetReq = null;
    let seenAssetBody = null;
    const assets = {
      async fetch(req) {
        seenAssetReq = req;
        seenAssetBody = req.method === "GET" ? "" : await req.text();
        return new Response("asset-ok", { status: 200, headers: { "content-type": "text/plain" } });
      },
    };
    const getReq = new Request("https://example.test/a.txt");
    const ra1 = await runAsset(getReq, { ASSETS: assets });
    assert(ra1.status === 200 && seenAssetReq === getReq, "ASSET GET should pass original request");
    const ra2 = await runAsset(new Request("https://example.test/a.txt", { method: "POST", body: "payload" }), { ASSETS: assets });
    assert(ra2.status === 200 && seenAssetBody === "payload", `ASSET POST body mismatch: ${seenAssetBody}`);
  }

  // 10b. blood_alloc returning 0: initial inBuf (1), callOut initial (2), callOut resize (3)
  for (const failAt of [1, 2, 3]) {
    const { state, run } = makeMockWorker((st) => ({
      bw_http_handle: (_ip, _il, op, oc) => (oc < 16384 ? 16384 : writeStr(st.mem, op, oc, "REPLY 200\n\nok")),
    }));
    state.failAt = failAt;
    const r = await run(new Request("https://example.test/"));
    assert(r.status === 503, `callOut failAt=${failAt} expected 503, got ${r.status}`);
    assert(new Uint8Array(state.mem.buffer)[0] === 0xA5, `callOut failAt=${failAt} byte 0 touched`);
    assert(state.doubleFrees === 0 && state.zeroFrees === 0, `callOut failAt=${failAt} bad free`);
    assert(state.live.size === 0, `callOut failAt=${failAt} leaked ${state.live.size} allocs`);
  }

  // 10c. blood_alloc returning 0 in callResume: body (2), out ptr (3), out resize (4)
  for (const failAt of [2, 3, 4]) {
    let closed = 0;
    const { state, run } = makeMockWorker((st) => ({
      bw_http_start: () => 7,
      bw_http_resume: (_h, _rid, _status, _bp, _bl, op, oc) => {
        st.inBufFreedBeforeResume = !st.live.has(st.firstPtr);
        return oc < 16384 ? 16384 : writeStr(st.mem, op, oc, "REPLY 200\n\nok");
      },
      bw_http_close: () => { closed++; },
    }));
    state.failAt = failAt;
    const r = await run(new Request("https://example.test/"));
    assert(r.status === 503, `callResume failAt=${failAt} expected 503, got ${r.status}`);
    assert(new Uint8Array(state.mem.buffer)[0] === 0xA5, `callResume failAt=${failAt} byte 0 touched`);
    assert(state.doubleFrees === 0 && state.zeroFrees === 0, `callResume failAt=${failAt} bad free`);
    assert(state.live.size === 0, `callResume failAt=${failAt} leaked ${state.live.size} allocs`);
    assert(closed === 1, `callResume failAt=${failAt} handle not closed`);
    if (failAt === 4) assert(state.inBufFreedBeforeResume, "inBuf must be freed before settle/resume");
  }

  // 10d. Cached FETCH: 200 fresh, bearer, include-meta, inflight dedup, 304 ETag, 203 stale-on-error + backoff, SWR, 502 too large
  try {
    let now = 1700000000000;
    Date.now = () => now;
    const cacheMap = new Map();
    globalThis.caches = {
      default: {
        async match(req) { const r = cacheMap.get(req.url); return r ? r.clone() : undefined; },
        async put(req, res) { cacheMap.set(req.url, res.clone()); },
      },
    };
    let fetchCalls = 0;
    let mode = "ok1";
    const seenHeaders = [];
    let releaseSlow = null;
    globalThis.fetch = async (url, init = {}) => {
      fetchCalls++;
      const h = new Headers(init.headers);
      seenHeaders.push({
        url,
        method: init.method,
        auth: h.get("authorization"),
        accept: h.get("accept"),
        bearerEnv: h.get("x-bw-bearer-env"),
        swr: h.get("x-bw-swr"),
        cachePublic: h.get("x-bw-cache-public"),
        inm: h.get("if-none-match"),
        redirect: init.redirect,
      });
      if (mode === "slow") {
        await new Promise((res) => { releaseSlow = res; });
        return new Response('{"stars":42}', { status: 200, headers: { etag: '"v1"', "content-type": "application/json" } });
      }
      if (mode === "304") return new Response(null, { status: 304, headers: { etag: '"v1"', "content-length": "999999" } });
      if (mode === "204") return new Response(null, { status: 204, headers: { "content-length": "999999" } });
      if (mode === "201") return new Response("created", { status: 201 });
      if (mode === "206") return new Response("part", { status: 206 });
      if (mode === "head") return new Response(null, { status: 200, headers: { "content-length": "999999" } });
      if (mode === "echo") return new Response(`${h.get("authorization") || "anon"}|${h.get("accept") || "*"}|${fetchCalls}`, { status: 200 });
      if (mode === "err") return new Response("boom", { status: 500 });
      if (mode === "big") return new Response("x".repeat(200), { status: 200 });
      return new Response('{"stars":99}', { status: 200, headers: { etag: '"v2"' } });
    };

    const { run } = makeMockWorker((st) => ({
      bw_http_start: () => 1,
      bw_http_resume: (_h, reqId, status, bp, bl, op, oc) => {
        if (reqId === 0) {
          return writeStr(st.mem, op, oc, [
            "FETCH 1 10 GET https://api.example.test/repo",
            "H:x-bw-bearer-env:GH_TOKEN",
            "H:x-bw-auth-ttl:30",
            "H:x-bw-timeout-ms:2000",
            "H:x-bw-include-meta:1",
            "H:x-bw-swr:1",
            "H:x-bw-cache-public:1",
            "",
            "",
          ].join("\n"));
        }
        const body = td.decode(new Uint8Array(st.mem.buffer, bp, bl));
        return writeStr(st.mem, op, oc, `REPLY 200\n\n${status}|${body}`);
      },
      bw_http_close: () => {},
    }), { maxFetchBytes: 64 });

    // In-flight dedup on cold miss + bearer header + include-meta + public opt-in
    mode = "slow";
    const p1 = run(new Request("https://example.test/"), { GH_TOKEN: "tok123" });
    const p2 = run(new Request("https://example.test/"), { GH_TOKEN: "tok123" });
    for (let i = 0; i < 100 && !releaseSlow; i++) await new Promise((r) => setTimeout(r, 1));
    await new Promise((r) => setTimeout(r, 5));
    assert(releaseSlow, "slow fetch should have started");
    releaseSlow();
    const [t1, t2] = await Promise.all([p1.then((r) => r.text()), p2.then((r) => r.text())]);
    assert(fetchCalls === 1, `expected 1 deduped fetch, got ${fetchCalls}`);
    assert(
      seenHeaders[0].auth === "Bearer tok123"
        && seenHeaders[0].bearerEnv === null
        && seenHeaders[0].swr === null
        && seenHeaders[0].cachePublic === null
        && seenHeaders[0].redirect === "manual",
      "bearer/strip/redirect",
    );
    const iso0 = new Date(now).toISOString();
    assert(t1 === `200|${iso0}\n{"stars":42}` && t2 === t1, `unexpected fresh reply: ${t1}`);
    const cacheKeys = [...cacheMap.keys()];
    assert(cacheKeys.length === 1 && !cacheKeys[0].includes("tok123") && cacheKeys[0].includes("__bw_h="), `unexpected cache key: ${cacheKeys}`);
    const cached = cacheMap.get(cacheKeys[0]);
    assert(cached && cached.headers.get("cache-control") === "public, max-age=86400" && cached.headers.get("x-bw-etag") === '"v1"', "caches.default headers");

    // Still fresh at +20s because x-bw-auth-ttl=30 (overriding cacheTtl=10)
    now += 20000;
    const tFresh = await (await run(new Request("https://example.test/"), { GH_TOKEN: "tok123" })).text();
    assert(fetchCalls === 1 && tFresh.startsWith("200|"), "should stay fresh under auth TTL");

    // Expire at +31s -> 304 ETag refreshes savedAt
    now += 11000;
    mode = "304";
    const t304 = await (await run(new Request("https://example.test/"), { GH_TOKEN: "tok123" })).text();
    assert(fetchCalls === 2 && seenHeaders[1].inm === '"v1"' && t304 === `200|${new Date(now).toISOString()}\n{"stars":42}`, `304 mismatch: ${t304}`);

    // Expire again -> upstream 500 -> 203 stale + 60s retryAt backoff
    const savedBeforeErr = new Date(now).toISOString();
    now += 31000;
    mode = "err";
    const tErr = await (await run(new Request("https://example.test/"), { GH_TOKEN: "tok123" })).text();
    assert(fetchCalls === 3 && tErr === `203|${savedBeforeErr}\n{"stars":42}`, `stale-on-error mismatch: ${tErr}`);
    now += 10000;
    const tBackoff = await (await run(new Request("https://example.test/"), { GH_TOKEN: "tok123" })).text();
    assert(fetchCalls === 3 && tBackoff.startsWith("203|"), "retryAt backoff should skip fetch");

    // After 60s backoff, SWR with ctx.waitUntil returns 203 immediately and refreshes in background
    now += 55000;
    mode = "ok2";
    const waited = [];
    const tSwr = await (await run(new Request("https://example.test/"), { GH_TOKEN: "tok123" }, { waitUntil: (p) => waited.push(p) })).text();
    assert(tSwr.startsWith("203|") && waited.length >= 1, `SWR mismatch: ${tSwr}`);
    await Promise.all(waited);
    const tAfter = await (await run(new Request("https://example.test/"), { GH_TOKEN: "tok123" })).text();
    assert(tAfter === `200|${new Date(now).toISOString()}\n{"stars":99}`, `post-SWR mismatch: ${tAfter}`);

    // Oversized upstream on uncached FETCH -> 502
    const { run: runBig } = makeMockWorker((st) => ({
      bw_http_start: () => 1,
      bw_http_resume: (_h, reqId, status, bp, bl, op, oc) => {
        if (reqId === 0) return writeStr(st.mem, op, oc, "FETCH 1 0 GET http://api.example.test/big\nH:x-bw-bearer-env:GH_TOKEN\n\n");
        return writeStr(st.mem, op, oc, `REPLY 200\n\n${status}|${td.decode(new Uint8Array(st.mem.buffer, bp, bl))}`);
      },
      bw_http_close: () => {},
    }), { maxFetchBytes: 64 });
    mode = "big";
    const tBig = await (await runBig(new Request("https://example.test/"), { GH_TOKEN: "tok123" })).text();
    assert(tBig === "502|upstream response too large", `big upstream mismatch: ${tBig}`);
    assert(seenHeaders[seenHeaders.length - 1].auth === null, "bearer must not be sent over http://");

    // Dynamic FETCH helper for partitioning, default (non-SWR), non-200 2xx, eviction, and HEAD/204/304
    let nextAction = "";
    const { run: runDyn } = makeMockWorker((st) => ({
      bw_http_start: () => 1,
      bw_http_resume: (_h, reqId, status, bp, bl, op, oc) => {
        if (reqId === 0) return writeStr(st.mem, op, oc, nextAction);
        return writeStr(st.mem, op, oc, `REPLY 200\n\n${status}|${td.decode(new Uint8Array(st.mem.buffer, bp, bl))}`);
      },
      bw_http_close: () => {},
    }), { maxFetchBytes: 64 });
    const callDyn = async (lines, env = {}, ctx) => {
      nextAction = `${lines.join("\n")}\n\n`;
      return (await runDyn(new Request("https://example.test/"), env, ctx)).text();
    };

    // Credentialed without x-bw-cache-public stays out of caches.default, partitioned by auth and headers
    cacheMap.clear();
    mode = "echo";
    const beforePart = fetchCalls;
    const pa1 = await callDyn(["FETCH 1 60 GET https://api.example.test/me", "H:x-bw-bearer-env:T", "H:Accept:application/json"], { T: "alpha" });
    const pa2 = await callDyn(["FETCH 1 60 GET https://api.example.test/me", "H:x-bw-bearer-env:T", "H:Accept:application/json"], { T: "alpha" });
    const pb1 = await callDyn(["FETCH 1 60 GET https://api.example.test/me", "H:x-bw-bearer-env:T", "H:Accept:application/json"], { T: "beta" });
    const pc1 = await callDyn(["FETCH 1 60 GET https://api.example.test/me", "H:x-bw-bearer-env:T", "H:Accept:text/plain"], { T: "alpha" });
    assert(cacheMap.size === 0, `credentialed response without x-bw-cache-public must skip caches.default (got ${cacheMap.size})`);
    assert(fetchCalls === beforePart + 3, `expected 3 partitioned fetches, got ${fetchCalls - beforePart}`);
    assert(pa1 === pa2 && pa1.startsWith("200|Bearer alpha|application/json|"), `pa mismatch: ${pa1}`);
    assert(pb1.startsWith("200|Bearer beta|application/json|"), `pb mismatch: ${pb1}`);
    assert(pc1.startsWith("200|Bearer alpha|text/plain|"), `pc mismatch: ${pc1}`);

    // Default (no x-bw-swr): expiry awaits fresh refetch and returns upstream status, never 203
    mode = "ok2";
    const d1 = await callDyn(["FETCH 1 10 GET https://api.example.test/def"]);
    assert(d1 === '200|{"stars":99}', `default fresh mismatch: ${d1}`);
    now += 11000;
    mode = "err";
    const dWaited = [];
    const d2 = await callDyn(["FETCH 1 10 GET https://api.example.test/def"], {}, { waitUntil: (p) => dWaited.push(p) });
    assert(d2 === "500|boom", `default expired error should return 500, got ${d2}`);
    await Promise.all(dWaited);

    // Only status 200 is cached; 201/204/206 preserve their real status
    for (const [m, want] of [["201", "201|created"], ["204", "204|"], ["206", "206|part"]]) {
      mode = m;
      const c0 = fetchCalls;
      const rA = await callDyn([`FETCH 1 60 GET https://api.example.test/s${m}`, "H:x-bw-swr:1"]);
      const rB = await callDyn([`FETCH 1 60 GET https://api.example.test/s${m}`, "H:x-bw-swr:1"]);
      assert(rA === want && rB === want && fetchCalls === c0 + 2, `status ${m} mismatch: ${rA}, ${rB}, calls=${fetchCalls - c0}`);
    }

    // SWR cold miss respects retryAt backoff with 503
    mode = "err";
    const cMiss = fetchCalls;
    const m1 = await callDyn(["FETCH 1 60 GET https://api.example.test/cold-err", "H:x-bw-swr:1"]);
    const m2 = await callDyn(["FETCH 1 60 GET https://api.example.test/cold-err", "H:x-bw-swr:1"]);
    assert(m1 === "500|boom" && m2 === "503|retry backoff" && fetchCalls === cMiss + 1, `cold SWR backoff mismatch: ${m1}, ${m2}`);
    now += 61000;
    mode = "ok2";
    const m3 = await callDyn(["FETCH 1 60 GET https://api.example.test/cold-err", "H:x-bw-swr:1"]);
    assert(m3 === '200|{"stars":99}', `cold SWR post-backoff mismatch: ${m3}`);

    // HEAD, 204, 304 skip body read and Content-Length check
    mode = "head";
    const hRes = await callDyn(["FETCH 1 0 HEAD https://api.example.test/huge"]);
    assert(hRes === "200|", `HEAD should skip Content-Length check, got ${hRes}`);
    mode = "204";
    const r204 = await callDyn(["FETCH 1 0 GET https://api.example.test/empty"]);
    assert(r204 === "204|", `204 should skip Content-Length check, got ${r204}`);
    mode = "304";
    const r304 = await callDyn(["FETCH 1 0 GET https://api.example.test/notmod"]);
    assert(r304 === "304|", `304 should skip Content-Length check, got ${r304}`);

    // lastGood eviction (MAX_CACHE_ENTRIES = 32, oldest-first) and MAX_STALE_MS (24h)
    delete globalThis.caches;
    mode = "echo";
    for (let i = 0; i < 33; i++) {
      await callDyn([`FETCH 1 600 GET https://api.example.test/ev/${i}`, "H:x-bw-swr:1"]);
    }
    const cEv = fetchCalls;
    await callDyn(["FETCH 1 600 GET https://api.example.test/ev/32", "H:x-bw-swr:1"]);
    assert(fetchCalls === cEv, "newest entry should remain cached");
    await callDyn(["FETCH 1 600 GET https://api.example.test/ev/0", "H:x-bw-swr:1"]);
    assert(fetchCalls === cEv + 1, "oldest entry should be evicted past 32 entries");

    // Stale entry older than 24h is ignored even with x-bw-swr: 1
    now += 86_400_000 + 1000;
    mode = "err";
    const expired = await callDyn(["FETCH 1 600 GET https://api.example.test/ev/32", "H:x-bw-swr:1"]);
    assert(expired === "500|boom", `entry older than 24h should not serve stale 203, got ${expired}`);

    // retryAt cap (128 entries, oldest-first)
    mode = "err";
    for (let i = 0; i < 129; i++) {
      await callDyn([`FETCH 1 60 GET https://api.example.test/rt/${i}`, "H:x-bw-swr:1"]);
    }
    const cRt = fetchCalls;
    const rtNew = await callDyn(["FETCH 1 60 GET https://api.example.test/rt/128", "H:x-bw-swr:1"]);
    assert(rtNew === "503|retry backoff" && fetchCalls === cRt, "newest retryAt should remain active");
    const rtOld = await callDyn(["FETCH 1 60 GET https://api.example.test/rt/0", "H:x-bw-swr:1"]);
    assert(rtOld === "500|boom" && fetchCalls === cRt + 1, "oldest retryAt should be evicted past 128 entries");
  } finally {
    Date.now = origNow;
    globalThis.fetch = origFetch;
    if (origCaches === undefined) delete globalThis.caches;
    else globalThis.caches = origCaches;
  }
  console.log("PASS blood-worker.js 413, 503 alloc checks, and cached FETCH");
}

// 6. Drift check: pkg/web/runtime/assets.blood matches js/blood-*.min.js and rewritten boot hashes
{
  const root = resolve(import.meta.dir, "..");
  const src = readFileSync(join(root, "pkg/web/runtime/assets.blood"), "utf8");
  const sha12 = (buf) => createHash("sha256").update(buf).digest("hex").slice(0, 12);
  const strConst = (name) => {
    const m = new RegExp(`^pub const ${name}: str = "([^"\\n]*)"$`, "m").exec(src);
    assert(m, `assets.blood missing str const ${name}`);
    return m[1];
  };
  const u64Const = (name) => {
    const m = new RegExp(`^pub const ${name}: u64 = (\\d+)u64$`, "m").exec(src);
    assert(m, `assets.blood missing u64 const ${name}`);
    return Number(m[1]);
  };
  const rawConst = (name) => {
    const m = new RegExp(`^pub const ${name}: str = r(#+)"([\\s\\S]*?)"\\1$`, "m").exec(src);
    assert(m, `assets.blood missing raw str const ${name}`);
    return m[2];
  };

  const leaves = [
    ["THEME", "theme"],
    ["TAP", "tap"],
    ["MOTION", "motion"],
    ["NET", "net"],
    ["HOST", "host"],
    ["BOOT_SLOTS_PURE", "boot-slots-pure"],
  ];
  const leafHashed = new Map();
  for (const [id, slug] of leaves) {
    const file = `blood-${slug}.min.js`;
    const disk = readFileSync(join(root, "js", file));
    const embedded = rawConst(`${id}_JS`);
    assert(!embedded.includes("\r"), `assets.blood ${id}_JS contains CR`);
    assert(Buffer.from(embedded, "utf8").equals(disk), `assets.blood ${id}_JS drifted from js/${file}`);
    const hash = sha12(disk);
    const hashedName = `blood-${slug}.${hash}.js`;
    assert(strConst(`${id}_NAME`) === file, `assets.blood ${id}_NAME mismatch`);
    assert(strConst(`${id}_HASH`) === hash, `assets.blood ${id}_HASH mismatch`);
    assert(strConst(`${id}_HASHED_NAME`) === hashedName, `assets.blood ${id}_HASHED_NAME mismatch`);
    assert(u64Const(`${id}_LEN`) === disk.byteLength, `assets.blood ${id}_LEN mismatch`);
    leafHashed.set(slug, hashedName);
  }

  for (const [id, slug] of [["BOOT", "boot"], ["BOOT_PROD", "boot-prod"]]) {
    const file = `blood-${slug}.min.js`;
    const disk = readFileSync(join(root, "js", file));
    const rawEmbedded = rawConst(`${id}_JS`);
    assert(!rawEmbedded.includes("\r"), `assets.blood ${id}_JS contains CR`);
    assert(Buffer.from(rawEmbedded, "utf8").equals(disk), `assets.blood ${id}_JS drifted from js/${file}`);
    const rawHash = sha12(disk);
    assert(strConst(`${id}_NAME`) === file, `assets.blood ${id}_NAME mismatch`);
    assert(strConst(`${id}_RAW_HASH`) === rawHash, `assets.blood ${id}_RAW_HASH mismatch`);
    assert(u64Const(`${id}_RAW_LEN`) === disk.byteLength, `assets.blood ${id}_RAW_LEN mismatch`);

    let rewritten = disk.toString("utf8");
    for (const dep of ["motion", "net", "host"]) {
      const from = `./blood-${dep}.min.js`;
      const to = `./${leafHashed.get(dep)}`;
      assert(rewritten.includes(from), `js/${file} missing lazy import ${from}`);
      rewritten = rewritten.replaceAll(from, to);
      assert(!rewritten.includes(from), `js/${file} still contains ${from} after rewrite`);
    }
    const rewrittenBuf = Buffer.from(rewritten, "utf8");
    const hashedEmbedded = rawConst(`${id}_HASHED_JS`);
    assert(Buffer.from(hashedEmbedded, "utf8").equals(rewrittenBuf), `assets.blood ${id}_HASHED_JS drifted from rewritten js/${file}`);
    const hash = sha12(rewrittenBuf);
    assert(strConst(`${id}_HASH`) === hash, `assets.blood ${id}_HASH mismatch`);
    assert(u64Const(`${id}_HASHED_LEN`) === rewrittenBuf.byteLength, `assets.blood ${id}_HASHED_LEN mismatch`);
    assert(strConst(`${id}_HASHED_NAME`) === `blood-${slug}.${hash}.js`, `assets.blood ${id}_HASHED_NAME mismatch`);
  }
  console.log("PASS pkg/web/runtime/assets.blood matches js/blood-*.min.js and rewritten hashes");
}

// 7. blood-theme.min.js classic IIFE pre-paint bootstrap
{
  const root = resolve(import.meta.dir, "..");
  const code = readFileSync(join(root, "js/blood-theme.min.js"), "utf8");
  assert(!/\b(?:export|import)\b/.test(code), "blood-theme.min.js must be a classic script with no export/import");
  assert(code.trim().startsWith("(()=>{"), "blood-theme.min.js must be an IIFE");

  const runTheme = (attr, store, { throwStorage = false, noScript = false } = {}) => {
    const attrs = new Map();
    const style = {};
    const doc = {
      currentScript: noScript ? null : { getAttribute: (k) => (k === "data-bw-theme" ? attr : null) },
      documentElement: {
        setAttribute: (k, v) => attrs.set(k, v),
        style,
      },
    };
    const ls = throwStorage
      ? { getItem() { throw new Error("SecurityError"); } }
      : { getItem: (k) => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null) };
    // Execute as a classic script (not an ES module).
    const fn = new Function("document", "localStorage", code);
    fn(doc, ls);
    return { attrs, style };
  };

  // Restores data-theme and sets style.colorScheme for dark and light.
  const dark = runTheme("data-theme", { "bw:data-theme": "dark" });
  assert(dark.attrs.get("data-theme") === "dark", "should restore data-theme=dark");
  assert(dark.style.colorScheme === "dark", "should set colorScheme=dark");

  const light = runTheme("DATA-THEME", { "bw:DATA-THEME": "light" });
  assert(light.attrs.get("DATA-THEME") === "light", "should preserve ASCII case for data-theme");
  assert(light.style.colorScheme === "light", "should set colorScheme=light case-insensitively");

  // Non-dark/light theme value sets attribute without touching colorScheme.
  const sepia = runTheme("data-theme", { "bw:data-theme": "sepia" });
  assert(sepia.attrs.get("data-theme") === "sepia", "should restore custom data-theme");
  assert(sepia.style.colorScheme === undefined, "should not set colorScheme for non-dark/light");

  // Empty string stored in localStorage sets "" (matching blood-tap.js).
  const emptyVal = runTheme("data-density", { "bw:data-density": "" });
  assert(emptyVal.attrs.has("data-density") && emptyVal.attrs.get("data-density") === "", "empty stored value should set empty attribute");

  // Multiple comma-separated attrs, whitespace trimmed, invalid names rejected.
  const multi = runTheme(
    " data-theme , onclick, style, class, data-, data-foo bar, data-density , data-accent-2, data-bad_name ",
    {
      "bw:data-theme": "dark",
      "bw:onclick": "alert(1)",
      "bw:style": "color:red",
      "bw:class": "evil",
      "bw:data-": "x",
      "bw:data-foo bar": "x",
      "bw:data-density": "compact",
      "bw:data-accent-2": "crimson",
      "bw:data-bad_name": "x",
    },
  );
  assert(multi.attrs.size === 3, `expected 3 valid attrs, got ${multi.attrs.size}`);
  assert(multi.attrs.get("data-theme") === "dark", "multi: data-theme");
  assert(multi.attrs.get("data-density") === "compact", "multi: data-density");
  assert(multi.attrs.get("data-accent-2") === "crimson", "multi: data-accent-2");
  assert(multi.style.colorScheme === "dark", "multi: colorScheme");

  // Missing localStorage item is a no-op.
  const missing = runTheme("data-theme", {});
  assert(missing.attrs.size === 0 && missing.style.colorScheme === undefined, "missing item must be a no-op");

  // Throwing localStorage (private/sandboxed mode) does not throw.
  const blocked = runTheme("data-theme", {}, { throwStorage: true });
  assert(blocked.attrs.size === 0 && blocked.style.colorScheme === undefined, "throwing localStorage must not throw");

  // Empty/null data-bw-theme and missing currentScript are no-ops.
  assert(runTheme("", { "bw:data-theme": "dark" }).attrs.size === 0, "empty data-bw-theme must be a no-op");
  assert(runTheme(null, { "bw:data-theme": "dark" }).attrs.size === 0, "null data-bw-theme must be a no-op");
  assert(runTheme("data-theme", { "bw:data-theme": "dark" }, { noScript: true }).attrs.size === 0, "missing currentScript must be a no-op");

  console.log("PASS blood-theme.min.js classic IIFE bootstrap");
}

// 13. blood-gpu.js: OP_UNIFORM_MAT4, OP_UNIFORM_1FV, OP_UNIFORM_4FV reuse scratch Float32Arrays
{
  const matCalls = [], fv1Calls = [], fv4Calls = [];
  const gl = {
    isContextLost: () => false,
    createVertexArray: () => ({}),
    createShader: () => ({}),
    shaderSource() {},
    compileShader() {},
    getShaderParameter: () => true,
    deleteShader() {},
    createProgram: () => ({}),
    attachShader() {},
    linkProgram() {},
    getProgramParameter: () => true,
    useProgram() {},
    getUniformLocation: (_p, name) => name,
    uniformMatrix4fv(loc, transpose, vals) {
      matCalls.push({ loc, transpose, ref: vals, copy: [...vals] });
    },
    uniform1fv(loc, vals) {
      fv1Calls.push({ loc, buf: vals.buffer, len: vals.length, copy: [...vals] });
    },
    uniform4fv(loc, vals) {
      fv4Calls.push({ loc, buf: vals.buffer, len: vals.length, copy: [...vals] });
    },
  };
  const canvas = { getContext: () => gl, addEventListener() {} };
  const f32Bytes = (arr) => {
    const b = new Uint8Array(arr.length * 4);
    const dv = new DataView(b.buffer);
    arr.forEach((v, i) => dv.setFloat32(i * 4, v, true));
    return b;
  };
  const te = new TextEncoder();
  const mkFrame = (ops, data) => {
    const out = new Uint8Array(16 + ops.length + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x4c475742, true);
    dv.setUint16(4, 1, true);
    dv.setUint32(8, ops.length, true);
    dv.setUint32(12, data.length, true);
    out.set(ops, 16);
    out.set(data, 16 + ops.length);
    return out;
  };
  const data = te.encode("m"); // off=0, len=1
  const m1 = Array.from({ length: 16 }, (_, i) => i + 0.5);
  const m2 = Array.from({ length: 16 }, (_, i) => 100 - i);
  const big = Array.from({ length: 24 }, (_, i) => i * 0.25);
  const ops = [
    3, 1, 0, 0, // CREATE_FRAG_PROGRAM 1 ""
    4, 1,       // USE_PROGRAM 1
    19, 0, 1, ...f32Bytes(m1), // UNIFORM_MAT4 (unaligned offset)
    19, 0, 1, ...f32Bytes(m2),
    27, 0, 1, 3, ...f32Bytes([1.5, -2.25, 3.75]), // UNIFORM_1FV n=3
    28, 0, 1, 4, ...f32Bytes([4, 5, 6, 7]),       // UNIFORM_4FV n=4 (fits same scratch)
    28, 0, 1, 24, ...f32Bytes(big),               // UNIFORM_4FV n=24 (grows scratch)
    27, 0, 1, 2, ...f32Bytes([9, 10]),            // UNIFORM_1FV n=2 (reuses grown scratch)
  ];
  applyGpu(canvas, mkFrame(ops, data));
  assert(matCalls.length === 2 && matCalls[0].ref === matCalls[1].ref, "mat4 reuses scratch Float32Array(16)");
  assert(matCalls[0].copy.join() === m1.join() && matCalls[1].copy.join() === m2.join(), "mat4 values exact");
  assert(fv1Calls[0].buf === fv4Calls[0].buf, "1fv and 4fv share scratch buffer when fitting");
  assert(fv1Calls[0].len === 3 && fv1Calls[0].copy.join() === "1.5,-2.25,3.75", "1fv values exact");
  assert(fv4Calls[0].len === 4 && fv4Calls[0].copy.join() === "4,5,6,7", "4fv values exact");
  assert(fv4Calls[1].len === 24 && fv4Calls[1].copy.join() === big.join(), "4fv grown values exact");
  assert(fv1Calls[1].buf === fv4Calls[1].buf && fv1Calls[1].len === 2 && fv1Calls[1].copy.join() === "9,10", "grown scratch reused");
  console.log("PASS blood-gpu.js uniform scratch Float32Array reuse");
}

// 14. blood-dev.js: rapid CSS swaps supersede pending <link>, ignore stale callbacks,
//     remove all matching old <link>s on load, and remove failed pending <link> on error.
{
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("./blood-dev.js", import.meta.url), "utf8");
  const head = {
    children: [],
    appendChild(el) { el.parentNode = head; head.children.push(el); },
  };
  const mkLink = (href = "") => {
    const el = {
      rel: "stylesheet",
      href,
      parentNode: null,
      onload: null,
      onerror: null,
      getAttribute(k) { return k === "href" ? el.href : null; },
      remove() {
        const i = head.children.indexOf(el);
        if (i !== -1) head.children.splice(i, 1);
        el.parentNode = null;
      },
    };
    return el;
  };
  const old1 = mkLink("/app.css");
  const old2 = mkLink("/app.css?v=0");
  const other = mkLink("/other.css");
  head.appendChild(old1);
  head.appendChild(old2);
  head.appendChild(other);

  const esListeners = new Map();
  class FakeEventSource {
    addEventListener(type, fn) { esListeners.set(type, fn); }
  }
  const fakeWin = { addEventListener() {}, dispatchEvent() {} };
  const fakeDoc = {
    head,
    getElementById: () => null,
    addEventListener() {},
    createElement: () => mkLink(),
    querySelectorAll: () => head.children.filter((l) => l.rel === "stylesheet"),
  };
  new Function("window", "document", "EventSource", "CustomEvent", src)(
    fakeWin, fakeDoc, FakeEventSource, class { constructor(t, o) { this.type = t; this.detail = o?.detail; } },
  );
  const sendCss = (path, v) => esListeners.get("css")({ data: JSON.stringify({ path, v }) });

  // Rapid swap v1 -> v2 before v1 loads removes v1 and ignores its stale onload/onerror.
  sendCss("/app.css", 1);
  const v1 = head.children.find((l) => l.href === "/app.css?v=1");
  const staleLoad = v1.onload;
  const staleErr = v1.onerror;
  sendCss("/app.css", 2);
  const v2 = head.children.find((l) => l.href === "/app.css?v=2");
  assert(!head.children.includes(v1), "superseded pending link removed");
  staleLoad();
  staleErr();
  assert(head.children.includes(old1) && head.children.includes(v2), "stale callbacks ignored");

  // v2 load removes ALL matching old links and leaves unrelated links untouched.
  v2.onload();
  assert(
    head.children.map((l) => l.href).join(",") === "/other.css,/app.css?v=2",
    `expected only /other.css and v2, got ${head.children.map((l) => l.href).join(",")}`,
  );

  // Failed v3 removes v3 and keeps live v2.
  sendCss("/app.css", 3);
  const v3 = head.children.find((l) => l.href === "/app.css?v=3");
  v3.onerror();
  assert(
    head.children.map((l) => l.href).join(",") === "/other.css,/app.css?v=2",
    `expected failed v3 removed, got ${head.children.map((l) => l.href).join(",")}`,
  );
  console.log("PASS blood-dev.js rapid CSS swap cleanup");
}

// blood-canvas2d.js: put_rgba (op 43) rejects overflow / out-of-bounds dimensions before allocating.
{
  const mkC2 = (ops, data) => {
    const buf = new Uint8Array(16 + ops.length + data.length);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, 0x32435742, true);
    dv.setUint16(4, 1, true);
    dv.setUint32(8, ops.length, true);
    dv.setUint32(12, data.length, true);
    buf.set(ops, 16);
    buf.set(data, 16 + ops.length);
    return buf;
  };
  const puts = [];
  const ctx = {
    createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: (img, x, y) => puts.push({ w: img.width, h: img.height, x, y, px: [...img.data] }),
  };
  const canvas = { getContext: () => ctx };
  const putOp = (x, y, w, h, off, len) => [
    43, ...encodeVarint(x), ...encodeVarint(y), ...encodeVarint(w), ...encodeVarint(h),
    ...encodeVarint(off), ...encodeVarint(len),
  ];
  const data = [10, 20, 30, 255];
  // Huge w*h*4 overflow, off+n > data.length, off > data.length all skipped without throwing/allocating.
  applyCanvas2d(canvas, mkC2(putOp(0, 0, 0xffffffff, 0xffffffff, 0, 4), data));
  applyCanvas2d(canvas, mkC2(putOp(0, 0, 2, 1, 0, 8), data));
  applyCanvas2d(canvas, mkC2(putOp(0, 0, 1, 1, 4, 4), data));
  assert(puts.length === 0, "out-of-bounds put_rgba must be ignored");
  // Valid 1x1 pixel succeeds.
  applyCanvas2d(canvas, mkC2(putOp(3, 4, 1, 1, 0, 4), data));
  assert(puts.length === 1 && puts[0].x === 3 && puts[0].y === 4 && puts[0].px.join(",") === "10,20,30,255", "valid put_rgba applies");
  console.log("PASS blood-canvas2d.js put_rgba bounds");
}

// blood-audio.js: playing a ready sample purges queuedPlays for the same voiceId; worklet fetch sync throw doesn't escape.
{
  const origWin = globalThis.window;
  const started = [];
  let resolvePending;
  const pendingBuf = { tag: "pending" };
  const mkCtx = () => ({
    currentTime: 0,
    state: "running",
    destination: {},
    createGain: () => ({ gain: { value: 1, setValueAtTime() {} }, connect() {}, disconnect() {} }),
    createBuffer: (ch, n, sr) => ({ tag: "ready", ch, n, sr, getChannelData: () => new Float32Array(n) }),
    createBufferSource: () => {
      const s = { buffer: null, loop: false, playbackRate: { value: 1 }, connect() {}, disconnect() {}, start() { started.push(s.buffer.tag); }, stop() {} };
      return s;
    },
    decodeAudioData: async () => pendingBuf,
    audioWorklet: { addModule: async () => {} },
  });
  globalThis.window = {
    AudioContext: function () { return mkCtx(); },
    fetch: (url) => {
      if (url === "/boom.wasm") throw new Error("sync fetch boom");
      return new Promise((res) => { resolvePending = res; });
    },
  };
  try {
    const { applyAudio } = await import(`./blood-audio.js?t=${Date.now()}`);
    const f32 = (v) => { const b = new ArrayBuffer(4); new DataView(b).setFloat32(0, v, true); return [...new Uint8Array(b)]; };
    const u32 = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
    const mkAu = (ops, data) => {
      const buf = new Uint8Array(16 + ops.length + data.length);
      const dv = new DataView(buf.buffer);
      dv.setUint32(0, 0x55415742, true);
      dv.setUint16(4, 1, true);
      dv.setUint32(8, ops.length, true);
      dv.setUint32(12, data.length, true);
      buf.set(ops, 16);
      buf.set(data, 16 + ops.length);
      return buf;
    };
    const te = new TextEncoder();
    const u = te.encode("/slow.wav");
    const pcm = new Uint8Array(4); // 1 float32 sample
    const data = [...u, ...pcm];
    const ops = [
      10, 1, 0, u.length, // load_url(id=1, "/slow.wav")
      5, 1, 7, ...f32(1), ...f32(1), ...f32(0), 0, ...f32(0), // play(id=1, voice=7) -> queued
      4, 2, ...encodeVarint(48000), 1, 1, u.length, // load_pcm_f32(id=2, sr=48000, ch=1, n=1)
      5, 2, 7, ...f32(1), ...f32(1), ...f32(0), 0, ...f32(0), // play(id=2, voice=7) -> ready, must purge queued id=1
    ];
    applyAudio(mkAu(ops, data));
    assert(started.join(",") === "ready", `expected only ready started, got ${started}`);
    resolvePending({ ok: true, arrayBuffer: async () => new ArrayBuffer(4) });
    await new Promise((r) => setTimeout(r, 0));
    assert(started.join(",") === "ready", `pending sample must not replace newer ready voice, got ${started}`);

    // worklet_start with synchronously throwing fetch must not escape applyAudio.
    const w1 = te.encode("/w.js"), w2 = te.encode("/boom.wasm");
    const wOps = [11, 0, w1.length, w1.length, w2.length, ...u32(0), ...u32(0), ...u32(0), ...f32(1)];
    applyAudio(mkAu(wOps, [...w1, ...w2]));
    await new Promise((r) => setTimeout(r, 0));
    console.log("PASS blood-audio.js queuedPlays purge + worklet sync throw");
  } finally {
    globalThis.window = origWin;
  }
}

// blood-{canvas2d,gpu,audio}.js: bounds-checked readers reject truncated ops, overlong/overflowing varints, and OOB arena refs.
{
  const mk = (magic, ops, data = [], trailing = 0) => {
    const buf = new Uint8Array(16 + ops.length + data.length + trailing);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, magic, true);
    dv.setUint16(4, 1, true);
    dv.setUint32(8, ops.length, true);
    dv.setUint32(12, data.length, true);
    buf.set(ops, 16);
    buf.set(data, 16 + ops.length);
    return buf;
  };
  const expectRange = (label, fn) => {
    let threw = null;
    try { fn(); } catch (e) { threw = e; }
    assert(threw instanceof RangeError, `${label}: expected RangeError, got ${threw}`);
  };
  const C2 = 0x32435742, GL = 0x4c475742, AU = 0x55415742;
  const overlong6 = [0x80, 0x80, 0x80, 0x80, 0x80, 0x00];
  const overflow5 = [0xff, 0xff, 0xff, 0xff, 0x10];

  // canvas2d
  const c2Puts = [];
  const c2Ctx = {
    fillStyle: "",
    fillRect() {},
    createLinearGradient: () => ({ addColorStop() {} }),
    createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: (img) => c2Puts.push(img),
  };
  const c2Canvas = { getContext: () => c2Ctx };
  expectRange("c2 truncated f32 (even with data after opsEnd)", () => applyCanvas2d(c2Canvas, mk(C2, [29, 0, 0], [0, 0, 0, 0])));
  expectRange("c2 truncated u8", () => applyCanvas2d(c2Canvas, mk(C2, [51], [1])));
  expectRange("c2 truncated varint", () => applyCanvas2d(c2Canvas, mk(C2, [27, 0x80], [0])));
  expectRange("c2 overlong varint", () => applyCanvas2d(c2Canvas, mk(C2, [27, ...overlong6, 0], [])));
  expectRange("c2 overflowing varint", () => applyCanvas2d(c2Canvas, mk(C2, [27, ...overflow5, 0], [])));
  expectRange("c2 OOB str ref", () => applyCanvas2d(c2Canvas, mk(C2, [27, 1, 3], [65, 66, 67], 8)));
  expectRange("c2 OOB empty str off", () => applyCanvas2d(c2Canvas, mk(C2, [27, 4, 0], [65, 66, 67])));
  expectRange("c2 truncated fill_rects_batch", () => applyCanvas2d(c2Canvas, mk(C2, [47, 2, 0, 0, 0, 0])));
  // put_rgba with len past data.length (while w*h*4 fits) is still skipped without throwing.
  applyCanvas2d(c2Canvas, mk(C2, [43, 0, 0, 1, 1, 0, 9], [1, 2, 3, 4]));
  assert(c2Puts.length === 0, "c2 put_rgba with OOB len must be ignored");

  // gpu
  const gl = {
    isContextLost: () => false,
    createVertexArray: () => ({}),
    createBuffer: () => ({}),
    bindBuffer() {},
    bufferData() {},
    disable() {},
    enable() {},
    blendFuncSeparate() {},
    viewport() {},
    TRIANGLES: 4,
    ARRAY_BUFFER: 1,
    STATIC_DRAW: 2,
    DYNAMIC_DRAW: 3,
    BLEND: 5,
  };
  const glCanvas = { getContext: () => gl, addEventListener() {} };
  expectRange("gpu truncated f32", () => applyGpu(glCanvas, mk(GL, [12, 0, 0], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])));
  expectRange("gpu truncated u8 set_blend", () => applyGpu(glCanvas, mk(GL, [13], [1])));
  expectRange("gpu truncated u8 create_buffer dynamic", () => applyGpu(glCanvas, mk(GL, [5, 1, 0, 0], [1])));
  expectRange("gpu truncated u8 draw_arrays mode", () => applyGpu(glCanvas, mk(GL, [22], [0])));
  expectRange("gpu truncated i32 uniform_1i", () => applyGpu(glCanvas, mk(GL, [18, 0, 0, 1, 2], [0, 0, 0, 0])));
  expectRange("gpu truncated varint", () => applyGpu(glCanvas, mk(GL, [4, 0x80], [0])));
  expectRange("gpu overlong varint", () => applyGpu(glCanvas, mk(GL, [4, ...overlong6])));
  expectRange("gpu overflowing varint", () => applyGpu(glCanvas, mk(GL, [4, ...overflow5])));
  expectRange("gpu OOB blob ref", () => applyGpu(glCanvas, mk(GL, [5, 1, 1, 4, 0], [1, 2, 3, 4], 8)));
  expectRange("gpu OOB str ref", () => applyGpu(glCanvas, mk(GL, [14, 0, 5, 0, 0, 0, 0], [65, 66])));
  expectRange("gpu huge uniform_1fv rejected before alloc", () => applyGpu(glCanvas, mk(GL, [27, 0, 0, ...encodeVarint(0xffffffff)])));
  expectRange("gpu truncated uniform_mat4", () => applyGpu(glCanvas, mk(GL, [19, 0, 0, 0, 0, 0, 0])));

  // audio
  const { applyAudio } = await import(`./blood-audio.js?bounds=${Date.now()}`);
  expectRange("audio truncated u8", () => applyAudio(mk(AU, [2], [1])));
  expectRange("audio truncated f32", () => applyAudio(mk(AU, [3, 0, 0], [0, 0, 0, 0])));
  expectRange("audio truncated u32 worklet_start", () => applyAudio(mk(AU, [11, 0, 0, 0, 0, 1, 2, 3], [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])));
  expectRange("audio truncated varint", () => applyAudio(mk(AU, [9, 0x80], [0])));
  expectRange("audio overlong varint", () => applyAudio(mk(AU, [9, ...overlong6])));
  expectRange("audio overflowing varint", () => applyAudio(mk(AU, [9, ...overflow5])));
  expectRange("audio OOB str ref (even with trailing bytes)", () => applyAudio(mk(AU, [10, 1, 0, 4], [65, 66], 8)));
  expectRange("audio OOB load_pcm_f32 (even with trailing bytes)", () => applyAudio(mk(AU, [4, 1, ...encodeVarint(48000), 1, 2, 0], [0, 0, 0, 0], 16)));
  expectRange("audio OOB load_pcm_f32 offset", () => applyAudio(mk(AU, [4, 1, ...encodeVarint(48000), 1, 1, 4], [0, 0, 0, 0], 16)));
  console.log("PASS blood-{canvas2d,gpu,audio}.js bounds-checked readers");
}

// blood-worklet.js: rejects failed blood_seq_open / blood_alloc and frees bufPtr once on closeWasm().
{
  const origAWP = globalThis.AudioWorkletProcessor;
  const origReg = globalThis.registerProcessor;
  const origWA = globalThis.WebAssembly;
  let Proc = null;
  let nextExports = null;
  class FakeModule {}
  class FakeInstance {
    constructor() { this.exports = nextExports; }
  }
  globalThis.AudioWorkletProcessor = class {
    constructor() {
      this.msgs = [];
      this.port = { onmessage: null, postMessage: (m) => this.msgs.push(m) };
    }
  };
  globalThis.registerProcessor = (_name, ctor) => { Proc = ctor; };
  globalThis.WebAssembly = { ...origWA, Module: FakeModule, Instance: FakeInstance };
  try {
    await import(`./blood-worklet.js?t=${Date.now()}`);
    assert(typeof Proc === "function", "worklet processor registered");

    // 1. blood_seq_open returning 0, -1, or 0n fails cleanly without calling alloc or close.
    for (const bad of [0, -1, 0n]) {
      let allocs = 0, closes = 0;
      nextExports = {
        memory: { buffer: new ArrayBuffer(65536) },
        blood_seq_open: () => bad,
        blood_alloc: () => { allocs++; return 64; },
        blood_seq_close: () => { closes++; },
      };
      const p = new Proc({ processorOptions: { wasmModule: new FakeModule() } });
      assert(!p.ready && p.stopped, `open=${String(bad)} must stop processor`);
      assert(allocs === 0 && closes === 0, `open=${String(bad)} must not alloc/close`);
      assert(p.msgs.length === 1 && p.msgs[0].type === "error", `open=${String(bad)} posts error`);
    }

    // 2. blood_alloc returning 0 closes the opened handle and does not call blood_free.
    {
      const closed = [], freed = [];
      nextExports = {
        memory: { buffer: new ArrayBuffer(65536) },
        blood_seq_open: () => 7n,
        blood_alloc: () => 0,
        blood_free: (ptr, n) => freed.push([ptr, n]),
        blood_seq_close: (h) => closed.push(h),
      };
      const p = new Proc({ processorOptions: { wasmModule: new FakeModule() } });
      assert(!p.ready && p.stopped && p.bufPtr === 0, "alloc=0 must stop processor");
      assert(closed.length === 1 && closed[0] === 7n, "alloc=0 closes handle once");
      assert(freed.length === 0, "alloc=0 must not call blood_free");
      assert(p.msgs.length === 1 && p.msgs[0].type === "error", "alloc=0 posts error");
    }

    // 3. Normal init + stop + double closeWasm frees bufPtr and closes handle exactly once.
    {
      const closed = [], freed = [], cmds = [];
      nextExports = {
        memory: { buffer: new ArrayBuffer(65536) },
        blood_seq_open: () => 3,
        blood_alloc: () => 128,
        blood_free: (ptr, n) => freed.push([ptr, n]),
        blood_seq_close: (h) => closed.push(h),
        blood_seq_cmd: (h, c) => cmds.push([h, c]),
      };
      const p = new Proc({ processorOptions: { wasmModule: new FakeModule() } });
      assert(p.ready && !p.stopped && p.bufPtr === 128, "valid worklet init");
      p.port.onmessage({ data: { type: "stop" } });
      p.closeWasm();
      assert(p.stopped && p.bufPtr === 0, "stop resets bufPtr");
      assert(closed.length === 1 && closed[0] === 3, "close called once");
      assert(freed.length === 1 && freed[0][0] === 128 && freed[0][1] === 2688, "blood_free(128, 2688) called once");
    }
    console.log("PASS blood-worklet.js open/alloc checks + bufPtr cleanup");
  } finally {
    globalThis.AudioWorkletProcessor = origAWP;
    globalThis.registerProcessor = origReg;
    globalThis.WebAssembly = origWA;
  }
}

// blood-audio.js: createScriptSeqNode fallback mirrors blood-worklet.js open/alloc checks + bufPtr cleanup.
{
  const origWin = globalThis.window;
  const origAC = globalThis.AudioContext;
  const origAWN = globalThis.AudioWorkletNode;
  const origFetch = globalThis.fetch;
  const origWA = globalThis.WebAssembly;
  let nextExports = null;
  let lastScriptNode = null;
  const mkGain = () => ({ gain: { value: 1 }, connect() {}, disconnect() {} });
  class FakeAudioContext {
    constructor() {
      this.state = "running";
      this.sampleRate = 48000;
      this.currentTime = 0;
      this.destination = {};
    }
    createGain() { return mkGain(); }
    createScriptProcessor() {
      lastScriptNode = { connect() {}, disconnect() {}, onaudioprocess: null, port: null };
      return lastScriptNode;
    }
  }
  const fakeFetch = async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
  globalThis.AudioContext = FakeAudioContext;
  globalThis.AudioWorkletNode = undefined;
  globalThis.fetch = fakeFetch;
  globalThis.window = { AudioContext: FakeAudioContext, fetch: fakeFetch };
  globalThis.WebAssembly = {
    ...origWA,
    compile: async () => ({}),
    instantiate: async () => ({ exports: nextExports }),
  };
  const mkAudioFrame = (ops, data = []) => {
    const buf = new Uint8Array(16 + ops.length + data.length);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, 0x55415742, true);
    dv.setUint16(4, 1, true);
    dv.setUint32(8, ops.length, true);
    dv.setUint32(12, data.length, true);
    buf.set(ops, 16);
    buf.set(data, 16 + ops.length);
    return buf;
  };
  const startFrame = (wasmUrl) => {
    const wb = new TextEncoder().encode(wasmUrl);
    const ops = [
      11, 0, 0, 0, wb.length,
      0, 0, 0, 0, // trackId
      0, 0, 0, 0, // variantId
      0, 0, 0, 0, // phaseId
      0, 0, 0x80, 0x3f, // gain = 1.0f
    ];
    return mkAudioFrame(ops, wb);
  };
  const stopFrame = mkAudioFrame([12, 0, 0, 0]);
  const flush = () => new Promise((r) => setTimeout(r, 0));
  try {
    const { applyAudio } = await import(`./blood-audio.js?scriptseq=${Date.now()}`);

    // 1. blood_seq_open returning 0, -1, or 0n fails without alloc/close/free.
    for (const bad of [0, -1, 0n]) {
      let allocs = 0, closes = 0, frees = 0;
      const msgs = [];
      lastScriptNode = null;
      nextExports = {
        memory: { buffer: new ArrayBuffer(65536) },
        blood_seq_open: () => bad,
        blood_alloc: () => { allocs++; return 64; },
        blood_free: () => { frees++; },
        blood_seq_close: () => { closes++; },
      };
      applyAudio(startFrame("/seq.wasm"), (m) => msgs.push(m));
      await flush();
      assert(lastScriptNode === null, `scriptseq open=${String(bad)} must not create node`);
      assert(allocs === 0 && closes === 0 && frees === 0, `scriptseq open=${String(bad)} must not alloc/close/free`);
      assert(msgs.length === 1 && msgs[0] === "x:blood_seq_open failed", `scriptseq open=${String(bad)} msg=${msgs}`);
    }

    // 2. Missing blood_alloc closes handle once without calling blood_free.
    {
      const closed = [], freed = [], msgs = [];
      nextExports = {
        memory: { buffer: new ArrayBuffer(65536) },
        blood_seq_open: () => 5n,
        blood_free: (ptr, n) => freed.push([ptr, n]),
        blood_seq_close: (h) => closed.push(h),
      };
      applyAudio(startFrame("/seq.wasm"), (m) => msgs.push(m));
      await flush();
      assert(closed.length === 1 && closed[0] === 5n, "missing alloc closes handle once");
      assert(freed.length === 0, "missing alloc must not free");
      assert(msgs.length === 1 && msgs[0] === "x:blood_alloc export missing", `missing alloc msg=${msgs}`);
    }

    // 3. blood_alloc returning 0 closes handle once without calling blood_free.
    {
      const closed = [], freed = [], msgs = [];
      nextExports = {
        memory: { buffer: new ArrayBuffer(65536) },
        blood_seq_open: () => 7n,
        blood_alloc: () => 0,
        blood_free: (ptr, n) => freed.push([ptr, n]),
        blood_seq_close: (h) => closed.push(h),
      };
      applyAudio(startFrame("/seq.wasm"), (m) => msgs.push(m));
      await flush();
      assert(closed.length === 1 && closed[0] === 7n, "alloc=0 closes handle once");
      assert(freed.length === 0, "alloc=0 must not free");
      assert(msgs.length === 1 && msgs[0] === "x:blood_alloc failed", `alloc=0 msg=${msgs}`);
    }

    // 4. Error after alloc (e.g. blood_seq_cmd throws) closes handle and frees bufPtr once.
    {
      const closed = [], freed = [], msgs = [];
      nextExports = {
        memory: { buffer: new ArrayBuffer(65536) },
        blood_seq_open: () => 9,
        blood_alloc: () => 256,
        blood_free: (ptr, n) => freed.push([ptr, n]),
        blood_seq_close: (h) => closed.push(h),
        blood_seq_cmd: () => { throw new Error("init cmd boom"); },
      };
      applyAudio(startFrame("/seq.wasm"), (m) => msgs.push(m));
      await flush();
      assert(closed.length === 1 && closed[0] === 9, "post-alloc error closes handle once");
      assert(freed.length === 1 && freed[0][0] === 256 && freed[0][1] === 2688, "post-alloc error frees bufPtr once");
      assert(msgs.length === 1 && msgs[0] === "x:init cmd boom", `post-alloc error msg=${msgs}`);
    }

    // 5. Normal init + stop + repeated stop closes handle and frees bufPtr exactly once.
    {
      const closed = [], freed = [], cmds = [], msgs = [];
      lastScriptNode = null;
      nextExports = {
        memory: { buffer: new ArrayBuffer(65536) },
        blood_seq_open: () => 3,
        blood_alloc: () => 128,
        blood_free: (ptr, n) => freed.push([ptr, n]),
        blood_seq_close: (h) => closed.push(h),
        blood_seq_cmd: (h, c) => cmds.push([h, c]),
      };
      applyAudio(startFrame("/seq.wasm"), (m) => msgs.push(m));
      await flush();
      const node = lastScriptNode;
      assert(node && node.port && msgs.length === 0, "valid scriptseq init");
      applyAudio(stopFrame);
      node.port.postMessage({ type: "stop" });
      applyAudio(stopFrame);
      assert(closed.length === 1 && closed[0] === 3, "scriptseq close called once");
      assert(freed.length === 1 && freed[0][0] === 128 && freed[0][1] === 2688, "scriptseq blood_free(128, 2688) called once");
      assert(cmds.filter(([, c]) => c === 0).length === 1, "scriptseq stop cmd sent once");
    }
    console.log("PASS blood-audio.js createScriptSeqNode open/alloc checks + bufPtr cleanup");
  } finally {
    globalThis.window = origWin;
    globalThis.AudioContext = origAC;
    globalThis.AudioWorkletNode = origAWN;
    globalThis.fetch = origFetch;
    globalThis.WebAssembly = origWA;
  }
}

// Deterministic seeded xorshift32 fuzz test for BWC2, BWGL, and BWAU decoders (500 frames each).
{
  let seed = 0x5f3759df;
  const rnd = () => {
    seed ^= seed << 13;
    seed ^= seed >>> 17;
    seed ^= seed << 5;
    return seed >>> 0;
  };
  const mkFuzzFrame = (magic, maxOp, i) => {
    const mode = i % 5;
    if (mode === 0) {
      // Short / truncated or bad-header frame.
      const len = rnd() % 24;
      const b = new Uint8Array(len);
      for (let k = 0; k < len; k++) b[k] = rnd() & 255;
      if (len >= 6 && (rnd() & 1)) {
        const dv = new DataView(b.buffer);
        dv.setUint32(0, magic, true);
        dv.setUint16(4, rnd() & 3, true);
      }
      return b;
    }
    const opsLen = rnd() % 96;
    const dataLen = rnd() % 64;
    const trailing = (rnd() & 1) ? (rnd() % 16) : 0;
    const buf = new Uint8Array(16 + opsLen + dataLen + trailing);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, magic, true);
    dv.setUint16(4, 1, true);
    if (mode === 1) {
      // Mutated header lengths (including near-u32-max).
      dv.setUint32(8, (rnd() & 1) ? (0xffffffff - (rnd() % 32)) : (rnd() % 256), true);
      dv.setUint32(12, (rnd() & 1) ? 0xffffffff : (rnd() % 256), true);
    } else {
      dv.setUint32(8, opsLen, true);
      dv.setUint32(12, dataLen, true);
    }
    for (let k = 16; k < buf.length; k++) {
      const r = rnd();
      buf[k] = (mode === 2 && (r & 3) === 0) ? 0xff : (mode === 3 && (r & 3) === 0) ? (r % 8) : (r & 255);
    }
    if (opsLen > 0) buf[16] = rnd() % (maxOp + 2);
    return buf;
  };
  const isExpectedErr = (e, prefix) =>
    e instanceof RangeError ||
    (e && e.constructor === Error && typeof e.message === "string" &&
      e.message.startsWith(prefix) &&
      /^blood-(canvas2d|gpu|audio): (bad |unsupported |truncated frame|unknown )/.test(e.message));

  const noop = () => {};
  const grad = { addColorStop: noop };
  const c2Ctx = new Proxy({
    createLinearGradient: () => grad,
    createRadialGradient: () => grad,
    createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
  }, {
    get: (t, k) => (k in t ? t[k] : noop),
    set: (t, k, v) => { t[k] = v; return true; },
  });
  const mkC2Canvas = () => ({
    width: 1, height: 1,
    getContext: () => c2Ctx,
    ownerDocument: { createElement: () => mkC2Canvas() },
  });
  const c2Canvas = mkC2Canvas();

  const gl = new Proxy({
    isContextLost: () => false,
    createVertexArray: () => ({}),
    createBuffer: () => ({}),
    createTexture: () => ({}),
    createFramebuffer: () => ({}),
    createShader: () => ({}),
    createProgram: () => ({}),
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    getUniformLocation: () => ({}),
    getParameter: () => null,
    checkFramebufferStatus: () => 0x8cd5,
    FRAMEBUFFER_COMPLETE: 0x8cd5,
    TEXTURE0: 0x84c0,
    TEXTURE_2D: 0x0de1,
    TEXTURE_3D: 0x806f,
    TRIANGLES: 4,
  }, {
    get: (t, k) => (k in t ? t[k] : noop),
  });
  const glCanvas = { width: 1, height: 1, getContext: () => gl, addEventListener: noop };

  const origWin = globalThis.window;
  const origAC = globalThis.AudioContext;
  const origFetch = globalThis.fetch;
  const origErr = console.error;
  const mkParam = () => ({ value: 1, cancelAndHoldAtTime: noop, cancelScheduledValues: noop, setValueAtTime: noop, linearRampToValueAtTime: noop });
  class FuzzAudioContext {
    constructor() { this.state = "running"; this.sampleRate = 48000; this.currentTime = 0; this.destination = {}; }
    createGain() { return { gain: mkParam(), connect: noop, disconnect: noop }; }
    createStereoPanner() { return { pan: mkParam(), connect: noop, disconnect: noop }; }
    createBuffer(ch, frames) {
      const chans = Array.from({ length: ch }, () => new Float32Array(frames));
      return { getChannelData: (i) => chans[i] };
    }
    createBufferSource() { return { buffer: null, loop: false, playbackRate: mkParam(), connect: noop, disconnect: noop, start: noop, stop: noop, onended: null }; }
    decodeAudioData() { return Promise.reject(new Error("fuzz")); }
  }
  const fuzzFetch = () => Promise.resolve({ ok: false });
  globalThis.AudioContext = FuzzAudioContext;
  globalThis.fetch = fuzzFetch;
  globalThis.window = { AudioContext: FuzzAudioContext, fetch: fuzzFetch };
  console.error = noop;
  try {
    const { applyAudio } = await import(`./blood-audio.js?fuzz=${Date.now()}`);
    const t0 = performance.now();
    for (let i = 0; i < 500; i++) {
      const f = mkFuzzFrame(0x32435742, 54, i);
      try { applyCanvas2d(c2Canvas, f); }
      catch (e) { assert(isExpectedErr(e, "blood-canvas2d: "), `BWC2 fuzz #${i}: unexpected ${e?.stack || e}`); }
    }
    for (let i = 0; i < 500; i++) {
      const f = mkFuzzFrame(0x4c475742, 32, i);
      try { applyGpu(glCanvas, f); }
      catch (e) { assert(isExpectedErr(e, "blood-gpu: "), `BWGL fuzz #${i}: unexpected ${e?.stack || e}`); }
    }
    for (let i = 0; i < 500; i++) {
      const f = mkFuzzFrame(0x55415742, 12, i);
      try { applyAudio(f, noop); }
      catch (e) { assert(isExpectedErr(e, "blood-audio: "), `BWAU fuzz #${i}: unexpected ${e?.stack || e}`); }
    }
    for (let i = 0; i < 8; i++) await Promise.resolve();
    const ms = performance.now() - t0;
    console.log(`PASS blood-{canvas2d,gpu,audio}.js xorshift32 fuzz (1500 frames in ${ms.toFixed(1)} ms)`);
  } finally {
    console.error = origErr;
    globalThis.window = origWin;
    globalThis.AudioContext = origAC;
    globalThis.fetch = origFetch;
  }
}
