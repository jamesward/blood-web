// End-to-end headless verification for blood-web:
// 1. Size report (raw / gzip / brotli) for counter.wasm, todo.wasm, blood-dom.js, blood-dom.min.js
// 2. counter.wasm: 0 imports, SPA mount, 1-op diff, SSR resume (0 createElement calls!)
// 3. todo.wasm: 0 imports, SPA mount, input payload, submit add, toggle, keyed delete preserves DOM identity, filter
// 4. Tier 1 ClientOps: tabs, platform detection, copy, theme toggle, toggle-hidden
// 5. Built landing site (target/landing-dist): Tier 0/1/2 script invariants, hashed asset links, sitemap/robots/manifest
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { join, resolve } from "node:path";
import { gzipSync, brotliCompressSync, constants } from "node:zlib";
import { mountWasm, createHost, decodeBase64, selectTab, guessPlatform } from "./blood-dom.js";
import { createWorker } from "./blood-worker.js";
import { applyCanvas2d } from "./blood-canvas2d.js";
import { resolveSafePath, startServer } from "./serve.mjs";

function assert(cond, msg) {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

class FakeNode {
  constructor(tag, text = "") {
    this.tag = tag;
    this.tagName = tag.toUpperCase();
    this.nodeType = tag === "#text" ? 3 : tag === "#comment" ? 8 : 1;
    this._text = text;
    this.data = tag === "#comment" ? text : undefined;
    this.attrs = new Map();
    this.children = [];
    this.parentNode = null;
    this.handlers = new Map();
    this.value = "";
    this.checked = false;
    this.type = "";
    this.innerHTML = "";
  }
  get nextSibling() {
    if (!this.parentNode) return null;
    const kids = this.parentNode.children;
    const i = kids.indexOf(this);
    return i >= 0 && i + 1 < kids.length ? kids[i + 1] : null;
  }
  get textContent() {
    if (this.nodeType === 8) return "";
    if (this.nodeType === 3) return this._text;
    return this.children.map((c) => c.textContent).join("");
  }
  set textContent(v) {
    if (this.nodeType === 8) return;
    if (this.nodeType === 3) this._text = v;
    else this.children = v ? [new FakeNode("#text", v)] : [];
  }
  setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === "type") this.type = String(v); }
  getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
  hasAttribute(k) { return this.attrs.has(k); }
  removeAttribute(k) { this.attrs.delete(k); }
  appendChild(ch) {
    if (ch.parentNode) ch.parentNode.removeChild(ch);
    ch.parentNode = this;
    this.children.push(ch);
  }
  insertBefore(ch, ref) {
    if (ch.parentNode) ch.parentNode.removeChild(ch);
    ch.parentNode = this;
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i >= 0) this.children.splice(i, 0, ch); else this.children.push(ch);
  }
  removeChild(ch) {
    this.children = this.children.filter((c) => c !== ch);
    ch.parentNode = null;
  }
  addEventListener(name, fn) { this.handlers.set(name, fn); }
  querySelectorAll(sel) {
    const out = [];
    const eq = sel.match(/^\[([a-z0-9-]+)="([^"]*)"\]$/i);
    const pre = sel.match(/^\[([a-z0-9-]+)\^="([^"]*)"\]$/i);
    const bare = sel.match(/^\[([a-z0-9-]+)\]$/i);
    const walk = (n) => {
      if (n.nodeType === 1) {
        if (eq && n.attrs.get(eq[1]) === eq[2]) out.push(n);
        else if (pre && (n.attrs.get(pre[1]) || "").startsWith(pre[2])) out.push(n);
        else if (bare && n.attrs.has(bare[1])) out.push(n);
      }
      for (const c of n.children) walk(c);
    };
    walk(this);
    return out;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  dispatch(name, target = this, extra = {}) {
    const fn = this.handlers.get(name);
    if (fn) fn({ target, preventDefault() {}, ...extra });
  }
}

function makeDoc() {
  const doc = {
    creates: 0,
    createElement(t) { doc.creates++; return new FakeNode(t); },
    createElementNS(_ns, t) { doc.creates++; return new FakeNode(t); },
    createTextNode(t) { doc.creates++; return new FakeNode("#text", t); },
    createComment(t) { doc.creates++; return new FakeNode("#comment", t); },
  };
  return doc;
}

function countComments(node) {
  let n = node.nodeType === 8 ? 1 : 0;
  for (const c of node.children) n += countComments(c);
  return n;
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

function bwopFrame(ops, arena = "") {
  const opsBytes = [];
  for (let i = 0; i < ops.length; ) {
    const op = ops[i++];
    opsBytes.push(op);
    if (op === 27) {
      opsBytes.push(ops[i++]);
      for (let k = 0; k < 3; k++) opsBytes.push(...encodeVarint(ops[i++]));
    } else if (op === 9) {
      opsBytes.push(...encodeVarint(ops[i++]), ops[i++], ...encodeVarint(ops[i++]));
    } else if (op === 13 || op === 3) {
      opsBytes.push(...encodeVarint(ops[i++]));
      if (op === 3) {
        opsBytes.push(...encodeVarint(ops[i++]));
        opsBytes.push(...encodeVarint(ops[i++]));
      }
    }
  }
  const strBytes = new TextEncoder().encode(arena);
  const out = new Uint8Array(16 + opsBytes.length + strBytes.length);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x504f5742, true);
  dv.setUint16(4, 1, true);
  dv.setUint16(6, 1, true);
  dv.setUint32(8, opsBytes.length, true);
  dv.setUint32(12, strBytes.length, true);
  out.set(opsBytes, 16);
  out.set(strBytes, 16 + opsBytes.length);
  return out;
}

// Hand-encoded tiny zero-import WASM module whose bw_notify turns each
// HOST_CUSTOM payload into a BWOP SET_TEXT(0, payload) frame on root.
function stickyWasm() {
  const sleb = (v) => {
    const out = [];
    v |= 0;
    let more = true;
    while (more) {
      let b = v & 127;
      v >>= 7;
      if ((v === 0 && (b & 64) === 0) || (v === -1 && (b & 64) !== 0)) more = false;
      else b |= 128;
      out.push(b);
    }
    return out;
  };
  const section = (id, body) => [id, ...encodeVarint(body.length), ...body];
  const vec = (items) => [...encodeVarint(items.length), ...items.flat(Infinity)];
  const type = (params, results) => [0x60, ...encodeVarint(params.length), ...params, ...encodeVarint(results.length), ...results];
  const str = (s) => [...encodeVarint(s.length), ...[...s].map((c) => c.charCodeAt(0))];

  const types = [
    type([0x7f, 0x7f], [0x7f]), // 0: (i32,i32)->i32 blood_alloc/bw_open
    type([0x7f, 0x7f], []),     // 1: (i32,i32)->() blood_free
    type([0x7f, 0x7f, 0x7f], [0x7f]), // 2: (i32,i32,i32)->i32 bw_mount/bw_resume
    type([0x7f], [0x7f]),       // 3: (i32)->i32 bw_close
    type([0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f, 0x7f], [0x7f]), // 4: bw_notify
  ];
  const funcs = [0, 1, 0, 2, 2, 3, 4];
  const exports = [
    ["memory", 0x02, 0],
    ["blood_alloc", 0x00, 0],
    ["blood_free", 0x00, 1],
    ["bw_open", 0x00, 2],
    ["bw_mount", 0x00, 3],
    ["bw_resume", 0x00, 4],
    ["bw_close", 0x00, 5],
    ["bw_notify", 0x00, 6],
  ];
  const expBytes = vec(exports.map(([name, kind, idx]) => [...str(name), kind, ...encodeVarint(idx)]));

  // Locals: none. Instructions:
  const i32Const = (n) => [0x41, ...sleb(n)];
  const localGet = (i) => [0x20, i];
  const store = (off) => [0x36, 2, ...encodeVarint(off)];
  const bodies = [];
  // 0: blood_alloc(size, align): return old global; global += (size + 15) & ~15
  bodies.push([
    0x23, 0,
    0x23, 0, 0x20, 0, 0x6a, ...i32Const(15), 0x6a, ...i32Const(-16), 0x71,
    0x24, 0,
    0x0b,
  ]);
  // 1: blood_free(ptr, size): no-op
  bodies.push([0x0b]);
  // 2: bw_open(a, b): return 1
  bodies.push([...i32Const(1), 0x0b]);
  // 3, 4: bw_mount / bw_resume: return 0
  bodies.push([...i32Const(0), 0x0b], [...i32Const(0), 0x0b]);
  // 5: bw_close(handle): return 1
  bodies.push([...i32Const(1), 0x0b]);
  // 6: bw_notify(handle, kind, reqId, inPtr, inLen, outPtr, outCap):
  //    write BWOP frame with SET_TEXT(0, payload copied from inPtr)
  bodies.push([
    ...localGet(5), ...i32Const(0x504f5742), ...store(0),     // magic
    ...localGet(5), ...i32Const(0x00010001), ...store(4),      // ver=1, flags=1
    ...localGet(5), ...i32Const(4), ...store(8),               // opsLen=4
    ...localGet(5), ...localGet(4), ...store(12),              // strLen=inLen
    ...localGet(5), ...i32Const(3), ...localGet(4), ...i32Const(24), 0x74, 0x72, ...store(16), // [3,0,0,inLen]
    ...localGet(5), ...i32Const(20), 0x6a,
    ...localGet(3), ...localGet(4),
    0xfc, 0x0a, 0x00, 0x00,                                    // memory.copy
    ...localGet(4), ...i32Const(20), 0x6a,
    0x0b,
  ]);
  const codeBytes = vec(bodies.map((ins) => [...encodeVarint(1 + ins.length), 0x00, ...ins]));

  const bytes = [
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, vec(types)),
    ...section(3, vec(funcs.map((t) => [...encodeVarint(t)].flat()))),
    ...section(5, [1, 0, 1]),
    ...section(6, [1, 0x7f, 0x01, 0x41, ...sleb(1024), 0x0b]),
    ...section(7, expBytes),
    ...section(10, codeBytes),
  ];
  return new Uint8Array(bytes);
}

function reportSize(label, path) {
  const buf = readFileSync(path);
  const gz = gzipSync(buf, { level: 9 }).byteLength;
  const br = brotliCompressSync(buf, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).byteLength;
  console.log(`${label.padEnd(20)} raw=${String(buf.byteLength).padStart(7)} B  gzip=${String(gz).padStart(6)} B (${(gz/1024).toFixed(1)} KiB)  brotli=${String(br).padStart(6)} B (${(br/1024).toFixed(1)} KiB)`);
}

console.log("=== Sizes ===");
reportSize("counter.wasm", "target/counter.wasm");
reportSize("todo.wasm", "target/todo.wasm");
reportSize("blood-dom.js", "js/blood-dom.js");
if (existsSync("js/blood-dom.min.js")) reportSize("blood-dom.min.js", "js/blood-dom.min.js");

// 1. Counter SPA mount + 1-op diff
{
  const doc = makeDoc();
  const root = new FakeNode("div");
  const app = await mountWasm(readFileSync("target/counter.wasm"), root, { state: "10", doc, initialOutCap: 8 });
  assert(root.textContent === "-10+", `counter mount got ${root.textContent}`);
  const [dec, , inc] = root.children[0].children;
  root.dispatch("click", inc);
  assert(root.textContent === "-11+" && app.lastOps === 1, `counter inc got ${root.textContent} ops=${app.lastOps}`);
  root.dispatch("click", dec);
  root.dispatch("click", dec);
  assert(root.textContent === "-9+" && app.lastOps === 1, `counter dec got ${root.textContent}`);
  app.close();
  console.log("PASS counter SPA mount + 1-op diff");
}

// 2. Counter SSR resume (0 createElement/createTextNode calls!)
{
  const doc = makeDoc();
  const root = new FakeNode("div");
  const el = (tag, id) => {
    const n = new FakeNode(tag);
    n.setAttribute("data-b", String(id));
    return n;
  };
  const addText = (parent, id, text) => {
    const marker = new FakeNode("#comment", `b:${id}`);
    const tn = new FakeNode("#text", text);
    parent.appendChild(marker);
    parent.appendChild(tn);
    return tn;
  };
  const wrap = el("div", 1);
  const dec = el("button", 2); const decTxt = addText(dec, 3, "-");
  const val = el("span", 4); const valTxt = addText(val, 5, "7");
  const inc = el("button", 6); const incTxt = addText(inc, 7, "+");
  wrap.appendChild(dec); wrap.appendChild(val); wrap.appendChild(inc);
  root.appendChild(wrap);
  assert(root.textContent === "-7+" && countComments(root) === 3, "bad SSR tree fixture");

  const app = await mountWasm(readFileSync("target/counter.wasm"), root, { state: "7", resume: true, doc });
  assert(doc.creates === 0, `resume should create 0 DOM nodes, got ${doc.creates}`);
  assert(countComments(root) === 0, "resume should remove all b: comment markers");
  assert(app.host.nodes.get(3) === decTxt && app.host.nodes.get(5) === valTxt && app.host.nodes.get(7) === incTxt, "resume should adopt SSR text nodes");
  root.dispatch("click", inc);
  assert(root.textContent === "-8+" && app.lastOps === 1, `resumed inc got ${root.textContent} ops=${app.lastOps}`);
  assert(incTxt.textContent === "+" && decTxt.textContent === "-" && valTxt.textContent === "8", "adopted text nodes not updated in place");
  assert(doc.creates === 0, "resumed click should still create 0 DOM nodes");
  app.close();
  console.log("PASS counter SSR resume (0 DOM nodes created, comment-marked text adopted)");
}

// 2b. createHost comment-marker text adoption (adjacent + empty markers)
{
  const doc = makeDoc();
  const root = new FakeNode("div");
  const t1 = new FakeNode("#text", "hi");
  const t2 = new FakeNode("#text", "there");
  root.appendChild(new FakeNode("#comment", "b:1"));
  root.appendChild(t1);
  root.appendChild(new FakeNode("#comment", "b:2"));
  root.appendChild(t2);
  root.appendChild(new FakeNode("#comment", "b:3"));

  const host = createHost(root, () => {}, doc);
  const arena = "HI" + "THERE" + "X";
  // ADOPT 1/2/3, then SET_TEXT 1=HI, 2=THERE, 3=X
  const frame = bwopFrame([13, 1, 13, 2, 13, 3, 3, 1, 0, 2, 3, 2, 2, 5, 3, 3, 7, 1], arena);
  host.apply(frame);
  assert(host.nodes.get(1) === t1 && host.nodes.get(2) === t2, "adjacent text nodes not adopted independently");
  assert(t1.textContent === "HI" && t2.textContent === "THERE", `text updates got ${t1.textContent}/${t2.textContent}`);
  const t3 = host.nodes.get(3);
  assert(t3 && t3.nodeType === 3 && t3.textContent === "X" && t3.parentNode === root, "empty marker text node not created/updated");
  assert(root.children.length === 3 && root.children[2] === t3, "unexpected root children after marker adoption");
  assert(countComments(root) === 0, "leftover comment markers after adoption");
  console.log("PASS createHost comment-marker text adoption");
}

// 2c. Sticky broadcast (CMD_BROADCAST_STICKY=27) retained per document, plain broadcast=16 not retained
{
  const mod = await WebAssembly.compile(stickyWasm());
  const doc = makeDoc();
  const root1 = new FakeNode("div");
  const app1 = await mountWasm(mod, root1, { doc });
  const bc = (cmd, arena) => bwopFrame([27, cmd, 0, 0, arena.length], arena);

  app1.host.apply(bc(27, "topic\n42"));
  assert(root1.textContent === "topic\n42", `sticky broadcast not delivered live: ${JSON.stringify(root1.textContent)}`);

  const root2 = new FakeNode("div");
  const app2 = await mountWasm(mod, root2, { doc });
  assert(root2.textContent === "topic\n42", `sticky broadcast not replayed on mount: ${JSON.stringify(root2.textContent)}`);

  app1.host.apply(bc(16, "topic\n99"));
  assert(root1.textContent === "topic\n99" && root2.textContent === "topic\n99", "plain broadcast not delivered live");
  const root3 = new FakeNode("div");
  const app3 = await mountWasm(mod, root3, { doc });
  assert(root3.textContent === "topic\n42", `late island should get last sticky value, got ${JSON.stringify(root3.textContent)}`);

  const otherDoc = makeDoc();
  const root4 = new FakeNode("div");
  const app4 = await mountWasm(mod, root4, { doc: otherDoc });
  assert(root4.textContent === "", "sticky state must be scoped per document");

  app1.close(); app2.close(); app3.close(); app4.close();
  console.log("PASS sticky broadcast retention + late-mount replay");
}

// 2d. createHost event delivery: enter/leave only on the target, click modifiers, stale slots
{
  const doc = makeDoc();
  const root = new FakeNode("div");
  const card = new FakeNode("div"); card.setAttribute("data-b", "1");
  const kid = new FakeNode("span"); kid.setAttribute("data-b", "2");
  card.appendChild(kid);
  root.appendChild(card);
  const got = [];
  const host = createHost(root, (slot, kind, value) => got.push([slot, kind, kind === 1 ? value : ""]), doc);
  host.apply(bwopFrame([13, 1, 13, 2, 9, 1, 13, 0, 9, 1, 14, 1, 9, 1, 1, 2]));
  for (const [name, target] of [["pointerenter", card], ["pointerenter", kid], ["pointerleave", kid], ["pointerleave", card]]) root.dispatch(name, target);
  root.dispatch("click", kid, { shiftKey: true, metaKey: true, button: 0 });
  assert(JSON.stringify(got) === '[[0,13,""],[1,14,""],[2,1,"9,0"]]', `event delivery got ${JSON.stringify(got)}`);
  assert(host.slotOf(card, 1) === 2 && host.slotOf(kid, 1) === undefined, "slotOf should report live bindings only");
  host.apply(bwopFrame([12]));
  assert(host.slotOf(card, 1) === undefined, "slotOf should forget nodes cleared from the root");
  console.log("PASS createHost enter/leave targeting + click payload");
}

// 2e. Hydration mismatch warning
{
  const root = new FakeNode("div");
  root.setAttribute("data-bw-island", "cart");
  const el = new FakeNode("p"); el.setAttribute("data-b", "1");
  root.appendChild(el);
  const warnings = [];
  const warn = console.warn;
  console.warn = (msg) => warnings.push(msg);
  try { createHost(root, () => {}, makeDoc()).apply(bwopFrame([13, 1, 13, 7, 13, 8])); } finally { console.warn = warn; }
  assert(warnings.length === 1 && warnings[0].includes('"cart"') && warnings[0].includes("2 id(s): 7, 8"), `mismatch warning got ${JSON.stringify(warnings)}`);
  console.log("PASS hydration mismatch warning");
}

// Helper for arbitrary BWOP frames with explicit flags.
function makeFrame(ops, flags = 0) {
  const te = new TextEncoder();
  const out = [], arena = [];
  for (const [op, ...args] of ops) {
    out.push(op);
    for (const a of args) {
      if (typeof a === "number") out.push(...encodeVarint(a));
      else if (a && a.u8 !== undefined) out.push(a.u8);
      else {
        const raw = typeof a === "string" ? te.encode(a) : a;
        out.push(...encodeVarint(arena.length), ...encodeVarint(raw.length));
        arena.push(...raw);
      }
    }
  }
  const f = new Uint8Array(16 + out.length + arena.length);
  const dv = new DataView(f.buffer);
  dv.setUint32(0, 0x504f5742, true);
  dv.setUint16(4, 1, true);
  dv.setUint16(6, flags, true);
  dv.setUint32(8, out.length, true);
  dv.setUint32(12, arena.length, true);
  f.set(out, 16);
  f.set(arena, 16 + out.length);
  return f;
}

// 2f. String decoding: FLAG_NON_ASCII (2), short-ASCII fallback, BOM preservation
{
  const doc = makeDoc();
  const root = new FakeNode("div");
  const host = createHost(root, () => {}, doc);
  const origDecode = TextDecoder.prototype.decode;
  const decodedLens = [];
  TextDecoder.prototype.decode = function (input, ...rest) {
    decodedLens.push(input?.byteLength ?? 0);
    return origDecode.call(this, input, ...rest);
  };
  try {
    // flags=2 (FLAG_NON_ASCII): short ASCII "div", "hello-16-chars!!" skip TextDecoder completely;
    // BOM-prefixed UTF-8 string and non-ASCII string go through TextDecoder without stripping BOM.
    const f = makeFrame([
      [1, 1, "div"],
      [2, 2, "0123456789abcdef"],
      [2, 3, "\uFEFFhi"],
      [2, 4, "café"],
      [6, 1, 2], [6, 1, 3], [6, 1, 4], [6, 0, 1],
    ], 2);
    host.apply(f);
    assert(host.nodes.get(2).textContent === "0123456789abcdef", "short ASCII 16-byte decode");
    assert(host.nodes.get(3).textContent === "\uFEFFhi", `BOM stripped: ${JSON.stringify(host.nodes.get(3).textContent)}`);
    assert(host.nodes.get(4).textContent === "café", "UTF-8 decode");
    // Only the two non-ASCII strings (5 bytes each: 3+2 and 3+2) should have called TextDecoder.decode.
    assert(JSON.stringify(decodedLens) === "[5,5]", `expected [5,5] decode calls, got ${JSON.stringify(decodedLens)}`);

    // Also verify BOM preserved when flags=0 (no FLAG_NON_ASCII hint).
    host.apply(makeFrame([[3, 3, "\uFEFFok"]], 0));
    assert(host.nodes.get(3).textContent === "\uFEFFok", "BOM preserved with flags=0");
  } finally {
    TextDecoder.prototype.decode = origDecode;
  }
  console.log("PASS string decoding (FLAG_NON_ASCII, short-ASCII fast path, BOM preserved)");
}

// 2f2. FLAG_UTF16_OFFSETS (4 | 2 | 1): single decode, surrogate pairs, BOM, trailing binary cmdBytes
{
  const te = new TextEncoder();
  const makeUtf16Frame = (ops, flags = 4 | 2 | 1) => {
    const out = [], cmdArena = [];
    let strArena = "";
    for (const [op, ...args] of ops) {
      out.push(op);
      for (const a of args) {
        if (typeof a === "number") out.push(...encodeVarint(a));
        else if (a && a.u8 !== undefined) out.push(a.u8);
        else if (typeof a === "string") {
          out.push(...encodeVarint(strArena.length), ...encodeVarint(a.length));
          strArena += a;
        } else {
          out.push(...encodeVarint(cmdArena.length), ...encodeVarint(a.length));
          cmdArena.push(...a);
        }
      }
    }
    const strBytes = te.encode(strArena);
    const f = new Uint8Array(16 + out.length + strBytes.length + cmdArena.length);
    const dv = new DataView(f.buffer);
    dv.setUint32(0, 0x504f5742, true);
    dv.setUint16(4, 1, true);
    dv.setUint16(6, flags, true);
    dv.setUint32(8, out.length, true);
    dv.setUint32(12, strBytes.length, true);
    f.set(out, 16);
    f.set(strBytes, 16 + out.length);
    f.set(cmdArena, 16 + out.length + strBytes.length);
    return { f, strByteLen: strBytes.length };
  };

  const doc = makeDoc();
  const root = new FakeNode("div");
  const cmds = [];
  const host = createHost(root, () => {}, doc, (kind, reqId, payload) => cmds.push([kind, reqId, Array.from(payload)]));
  const rawBin = new Uint8Array([0xff, 0x00, 0xfe, 0x80, 0x42]); // invalid UTF-8 bytes
  const { f, strByteLen } = makeUtf16Frame([
    [1, 1, "div"],
    [2, 2, "ascii"],
    [2, 3, "é"],
    [2, 4, "—"],
    [2, 5, "\uFEFFbom"],
    [2, 6, "😀"],
    [2, 7, "tail"],
    [2, 8, ""],
    [6, 0, 1],
    [27, { u8: 99 }, 7, rawBin],
  ], 4 | 2 | 1);

  const origDecode = TextDecoder.prototype.decode;
  const decodedLens = [];
  TextDecoder.prototype.decode = function (input, ...rest) {
    decodedLens.push(input?.byteLength ?? 0);
    return origDecode.call(this, input, ...rest);
  };
  try {
    host.apply(f);
  } finally {
    TextDecoder.prototype.decode = origDecode;
  }
  assert(decodedLens.length === 1 && decodedLens[0] === strByteLen, `expected single decode of ${strByteLen}, got ${JSON.stringify(decodedLens)}`);
  assert(host.nodes.get(2).textContent === "ascii", "utf16 ascii");
  assert(host.nodes.get(3).textContent === "é", "utf16 2-byte");
  assert(host.nodes.get(4).textContent === "—", "utf16 3-byte");
  assert(host.nodes.get(5).textContent === "\uFEFFbom", "utf16 BOM preserved");
  assert(host.nodes.get(6).textContent === "😀" && host.nodes.get(6).textContent.length === 2, "utf16 surrogate pair");
  assert(host.nodes.get(7).textContent === "tail", "utf16 trailing ascii");
  assert(host.nodes.get(8).textContent === "", "utf16 empty string");
  assert(JSON.stringify(cmds) === JSON.stringify([[99, 7, [0xff, 0x00, 0xfe, 0x80, 0x42]]]), `utf16 cmdBytes got ${JSON.stringify(cmds)}`);

  let threw = false;
  try {
    host.apply(f.subarray(0, f.byteLength - 1));
  } catch (e) {
    threw = String(e.message).includes("truncated cmd");
  }
  assert(threw, "truncated cmdBytes must throw");
  console.log("PASS FLAG_UTF16_OFFSETS (single decode, surrogate pair, BOM, trailing cmdBytes)");
}

// 2f3. SET_PROP_STR detaches custom prop when v.length >= 13 && strLen > 1024 (leaves value alone)
{
  const doc = makeDoc();
  const root = new FakeNode("div");
  const host = createHost(root, () => {}, doc);
  const pad = "x".repeat(1100);
  const customVal = "custom-prop-13+";
  const shortVal = "short-12char";
  const inputVal = "input-value-13+";
  const f = makeFrame([
    [1, 1, "input"],
    [2, 2, pad],
    [15, 1, "customProp", customVal],
    [15, 1, "shortProp", shortVal],
    [15, 1, "value", inputVal],
    [6, 0, 1],
  ], 0);
  const origEncode = TextEncoder.prototype.encode;
  const encoded = [];
  TextEncoder.prototype.encode = function (s) {
    encoded.push(s);
    return origEncode.call(this, s);
  };
  try {
    host.apply(f);
  } finally {
    TextEncoder.prototype.encode = origEncode;
  }
  const el = host.nodes.get(1);
  assert(el.customProp === customVal, "customProp value preserved");
  assert(el.shortProp === shortVal, "shortProp value preserved");
  assert(el.value === inputVal, "input.value preserved");
  assert(JSON.stringify(encoded) === JSON.stringify([customVal]), `expected only customProp detached, got ${JSON.stringify(encoded)}`);
  console.log("PASS SET_PROP_STR detaches long custom prop from large arena");
}

// 2f4. OP_CLEAR_CHILDREN (30) on non-root element and on root
{
  const destroyed = [];
  const doc = makeDoc();
  doc.defaultView = {
    __bw_hooks: {
      h: { destroyed(el) { destroyed.push(el.getAttribute("id")); } },
    },
  };
  const root = new FakeNode("div");
  const host = createHost(root, () => {}, doc);
  host.apply(makeFrame([
    [1, 1, "ul"],
    [1, 2, "li"], [4, 2, "id", "c2"], [4, 2, "data-bw-hook", "h"],
    [1, 3, "span"], [4, 3, "id", "c3"], [4, 3, "data-bw-hook", "h"],
    [1, 4, "p"], [4, 4, "id", "sib"], [4, 4, "data-bw-hook", "h"],
    [6, 2, 3], [6, 1, 2], [6, 0, 1], [6, 0, 4],
    [9, 2, { u8: 1 }, 5],
  ]));
  const ul = host.nodes.get(1);
  const li = host.nodes.get(2);
  const sib = host.nodes.get(4);
  assert(host.slotOf(li, 1) === 5, "li bound before CLEAR_CHILDREN");

  // Clear non-root (ul): removes 2 & 3, destroys their hooks, keeps 1 (ul) and 4 (sib).
  host.apply(makeFrame([[30, 1]]));
  assert(ul.children.length === 0, "ul children cleared");
  assert(!host.nodes.has(2) && !host.nodes.has(3), "cleared descendants dropped from nodes");
  assert(host.slotOf(li, 1) === undefined, "cleared descendant binding invalidated");
  assert(host.nodes.get(1) === ul && host.nodes.get(4) === sib, "parent and sibling stay in nodes");
  assert(root.children.length === 2, "root still holds ul and sibling");
  assert(JSON.stringify(destroyed) === '["c2","c3"]', `expected c2,c3 destroyed, got ${JSON.stringify(destroyed)}`);

  // Clear root (0): destroys remaining hook, clears root and nodes except 0.
  host.apply(makeFrame([[30, 0]]));
  assert(root.children.length === 0, "root children cleared");
  assert(host.nodes.size === 1 && host.nodes.get(0) === root, "only root remains in nodes");
  assert(JSON.stringify(destroyed) === '["c2","c3","sib"]', `expected sib destroyed, got ${JSON.stringify(destroyed)}`);
  console.log("PASS OP_CLEAR_CHILDREN (non-root + root, hooks destroyed, siblings intact)");
}

// 2f5. OP_DEF_SLOTS (32) + detached empty OP_SPAWN_SLOTS (34) + leaf __bspan fast-drop
{
  const makeRow = (withHook = false) => {
    const tr = new FakeNode("tr");
    const tdId = new FakeNode("td"); tdId.appendChild(new FakeNode("#text", " "));
    const tdLbl = new FakeNode("td");
    const aLbl = new FakeNode("a"); aLbl.appendChild(new FakeNode("#text", " "));
    tdLbl.appendChild(aLbl);
    const tdRm = new FakeNode("td");
    const aRm = new FakeNode("a");
    const span = new FakeNode("span");
    if (withHook) { span.setAttribute("data-bw-hook", "h"); span.setAttribute("id", "hk"); }
    aRm.appendChild(span);
    tdRm.appendChild(aRm);
    const tdPad = new FakeNode("td");
    tr.appendChild(tdId); tr.appendChild(tdLbl); tr.appendChild(tdRm); tr.appendChild(tdPad);
    tr.cloneNode = () => makeRow(withHook);
    return tr;
  };
  const destroyed = [];
  const doc = makeDoc();
  doc.defaultView = { __bw_hooks: { h: { destroyed(el) { destroyed.push(el.getAttribute("id")); } } } };
  const origCreate = doc.createElement.bind(doc);
  doc.createElement = (t) => {
    if (t !== "template") return origCreate(t);
    const tpl = { content: { firstChild: null } };
    Object.defineProperty(tpl, "innerHTML", {
      set(html) { tpl.content.firstChild = makeRow(html.includes("data-bw-hook")); },
    });
    return tpl;
  };

  const root = new FakeNode("div");
  const clicks = [];
  const host = createHost(root, (slot, kind) => clicks.push([slot, kind]), doc);
  host.apply(makeFrame([
    [1, 1, "tbody"], [6, 0, 1],
    [28, 1, "<tr></tr>"],
    [32, 1, { u8: 1 }, 4, { u8: 2 }, 0, 0, { u8: 2 }, 1, 0, { u8: 3 }, 1, 0, 0, { u8: 2 }, 2, 0],
    [34, 1, 0, 10, { u8: 0 }, { u8: 0 }],
    [3, 11, "7"],
    [3, 13, "row-7"],
    [9, 12, { u8: 1 }, 301],
    [9, 14, { u8: 1 }, 302],
    [6, 1, 10],
  ]));
  const tr = host.nodes.get(10);
  const aLbl = host.nodes.get(12);
  const span = tr.children[2].children[0].children[0];
  assert(tr.__bid === 10 && tr.__bspan === 4, "leaf clone sets __bid and __bspan");
  assert(host.nodes.size === 7, `expected 7 nodes (0,1,10..14), got ${host.nodes.size}`);
  for (const st of [tr.children[0], tr.children[1], tr.children[2], tr.children[3], span]) {
    assert(st.__bid === undefined, `static ${st.tag} must not have __bid`);
  }
  assert(host.nodes.get(11).textContent === "7" && host.nodes.get(13).textContent === "row-7", "SET_TEXT hit slots");
  root.dispatch("click", aLbl);
  root.dispatch("click", span);
  assert(JSON.stringify(clicks) === "[[301,1],[302,1]]", `unexpected clicks: ${JSON.stringify(clicks)}`);

  // Verify fast-drop skips walking tr.children when activeHooks.size === 0.
  let walked = false;
  const savedKids = tr.children;
  Object.defineProperty(tr, "children", { get() { walked = true; return savedKids; } });
  host.apply(makeFrame([[30, 1]]));
  assert(!walked, "leaf __bspan fast-drop must skip subtree walk");
  for (let d = 10; d <= 14; d++) assert(!host.nodes.has(d), `did ${d} should be deleted`);
  root.dispatch("click", aLbl);
  assert(clicks.length === 2, "stale click after CLEAR_CHILDREN must not fire");

  // Non-leaf (flags=0) omits __bspan; hooked leaf falls through so destroyHook runs.
  host.apply(makeFrame([
    [28, 2, '<tr data-bw-hook="h"></tr>'],
    [32, 2, { u8: 1 }, 1, { u8: 2 }, 0, 0],
    [34, 2, 0, 20, { u8: 0 }, { u8: 0 }],
    [6, 1, 20],
    [28, 3, "<tr></tr>"],
    [32, 3, { u8: 0 }, 0],
    [34, 3, 0, 30, { u8: 0 }, { u8: 0 }],
    [6, 1, 30],
  ]));
  assert(host.nodes.get(30).__bspan === undefined, "non-leaf clone must not set __bspan");
  host.apply(makeFrame([[30, 1]]));
  assert(JSON.stringify(destroyed) === '["hk"]', `expected hooked descendant destroyed, got ${JSON.stringify(destroyed)}`);
  assert(!host.nodes.has(20) && !host.nodes.has(21) && !host.nodes.has(30), "all rows removed");
  console.log("PASS OP_DEF_SLOTS + detached OP_SPAWN_SLOTS + leaf __bspan fast-drop");
}

// 2f6. OP_SPAWN_SLOTS (34) + relative-prefix slot walk + refs cleared + single-binding __bk/__bs
{
  let tdLblReads = 0;
  const makeRow = () => {
    const tr = new FakeNode("tr");
    const tdId = new FakeNode("td"); tdId.appendChild(new FakeNode("#text", " "));
    const tdLbl = new FakeNode("td");
    const aLbl = new FakeNode("a"); aLbl.appendChild(new FakeNode("#text", " "));
    tdLbl.appendChild(aLbl);
    const tdLblKids = tdLbl.children;
    Object.defineProperty(tdLbl, "children", { get() { tdLblReads++; return tdLblKids; } });
    const tdRm = new FakeNode("td");
    const aRm = new FakeNode("a");
    aRm.appendChild(new FakeNode("span"));
    tdRm.appendChild(aRm);
    const tdPad = new FakeNode("td");
    tr.appendChild(tdId); tr.appendChild(tdLbl); tr.appendChild(tdRm); tr.appendChild(tdPad);
    tr.cloneNode = () => makeRow();
    return tr;
  };
  const doc = makeDoc();
  const origCreate = doc.createElement.bind(doc);
  doc.createElement = (t) => {
    if (t !== "template") return origCreate(t);
    const tpl = { content: { firstChild: null } };
    Object.defineProperty(tpl, "innerHTML", { set() { tpl.content.firstChild = makeRow(); } });
    return tpl;
  };

  const root = new FakeNode("div");
  const events = [];
  const host = createHost(root, (slot, kind) => events.push([slot, kind]), doc);
  const u8 = (v) => ({ u8: v });
  const spawn = (tplId, attach, base, texts, binds) => [
    34, tplId, attach, base,
    u8(texts.length), ...texts.flatMap(([off, s]) => [u8(off), s]),
    u8(binds.length), ...binds.flatMap(([off, k, sl]) => [u8(off), u8(k), sl]),
  ];

  host.apply(makeFrame([
    [1, 1, "tbody"], [6, 0, 1],
    [28, 1, "<tr></tr>"],
    // [0,0], [1,0], [1,0,0] (relative to slot 2 = [1,0]!), [2,0]
    [32, 1, u8(1), 4, u8(2), 0, 0, u8(2), 1, 0, u8(3), 1, 0, 0, u8(2), 2, 0],
  ]));

  // Attached to tbody (pid=1 -> attach=2), detached (attach=0), attached to root (pid=0 -> attach=1),
  // plus a missing template (99) to verify stream alignment when !clone.
  tdLblReads = 0;
  const opCount = host.apply(makeFrame([
    spawn(1, 2, 10, [[1, "1"], [3, "alpha"]], [[2, 1, 401], [4, 1, 402]]),
    spawn(99, 2, 900, [[1, "skip"]], [[2, 1, 999]]),
    spawn(1, 0, 20, [[1, "2"], [3, "beta"]], [[2, 1, 403]]),
    spawn(1, 1, 30, [[1, "3"], [3, "gamma"]], [[2, 1, 404]]),
  ]));
  assert(opCount === 4, `expected 4 ops, got ${opCount}`);
  // Each of the 3 spawned rows should traverse tdLbl.children once (for [1,0]), NOT twice (for [1,0,0]).
  assert(tdLblReads === 3, `expected relative prefix walk (3 tdLbl.children reads), got ${tdLblReads}`);

  const tbody = host.nodes.get(1);
  const r1 = host.nodes.get(10), r2 = host.nodes.get(20), r3 = host.nodes.get(30);
  assert(r1.parentNode === tbody && tbody.children.length === 1, "attach=pid+1 appends to tbody");
  assert(r2.parentNode === null, "attach=0 leaves clone detached");
  assert(r3.parentNode === root && root.children.includes(r3), "attach=1 appends to ROOT_ID (0)");
  assert(r1.__bspan === 4 && r2.__bspan === 4 && r3.__bspan === 4, "leaf __bspan set on spawned rows");
  assert(host.nodes.get(11).textContent === "1" && host.nodes.get(13).textContent === "alpha", "r1 texts");
  assert(host.nodes.get(21).textContent === "2" && host.nodes.get(23).textContent === "beta", "r2 texts");
  assert(host.nodes.get(31).textContent === "3" && host.nodes.get(33).textContent === "gamma", "r3 texts");
  assert(!host.nodes.has(900), "missing template must not register nodes");

  // Single-binding fast path: __bk/__bs without allocating __bl.
  const a1 = host.nodes.get(12);
  assert(a1.__bk === 1 && a1.__bs === 401 && a1.__bl === undefined, "single binding uses __bk/__bs");
  root.dispatch("click", a1);
  root.dispatch("click", r1.children[2].children[0].children[0]);
  root.dispatch("click", host.nodes.get(32));
  assert(JSON.stringify(events) === "[[401,1],[402,1],[404,1]]", `unexpected events: ${JSON.stringify(events)}`);

  // Rebind same kind stays on __bk/__bs; unbind clears it.
  host.apply(makeFrame([[9, 12, u8(1), 411]]));
  assert(a1.__bk === 1 && a1.__bs === 411 && a1.__bl === undefined, "rebind same kind avoids __bl");
  assert(host.slotOf(a1, 1) === 411, "slotOf returns rebound slot");
  host.apply(makeFrame([[10, 12, u8(1)]]));
  assert(a1.__bk === undefined && a1.__bs === undefined && a1.__bl === undefined, "unbind clears __bk/__bs");
  assert(host.slotOf(a1, 1) === undefined, "slotOf undefined after single unbind");

  // Bind kind 1 then kind 5 (keydown) -> promotes to __bl; unbind each independently.
  host.apply(makeFrame([
    [9, 12, u8(1), 501],
    [9, 12, u8(5), 505],
  ]));
  assert(a1.__bl && a1.__bl[1] === 501 && a1.__bl[5] === 505, "2nd event kind promotes to __bl");
  assert(a1.__bk === undefined && a1.__bs === undefined, "promotion clears __bk/__bs");
  assert(host.slotOf(a1, 1) === 501 && host.slotOf(a1, 5) === 505, "slotOf reads promoted __bl");
  host.apply(makeFrame([[10, 12, u8(1)]]));
  assert(host.slotOf(a1, 1) === undefined && host.slotOf(a1, 5) === 505, "unbind removes only kind 1");
  host.apply(makeFrame([[9, 12, u8(5), 555]]));
  assert(host.slotOf(a1, 5) === 555, "rebind on promoted __bl updates slot");
  host.apply(makeFrame([[10, 12, u8(5)]]));
  assert(host.slotOf(a1, 5) === undefined, "unbind removes kind 5");

  // Root single-binding cleared on CLEAR_ROOT and CLEAR_CHILDREN(0).
  host.apply(makeFrame([[9, 0, u8(1), 777]]));
  assert(root.__bk === 1 && root.__bs === 777, "root single bind");
  host.apply(makeFrame([[30, 0]]));
  assert(root.__bk === undefined && root.__bs === undefined && root.__bl === undefined, "CLEAR_CHILDREN(0) clears root binds");
  host.apply(makeFrame([[9, 0, u8(1), 778], [12]]));
  assert(root.__bk === undefined && root.__bs === undefined && root.__bl === undefined, "CLEAR_ROOT clears root binds");

  // Verify entry.refs is cleared at the end of apply() (does not retain last spawned row
  // after either CLEAR_CHILDREN or a single OP_REMOVE).
  let wr, wrRemove;
  {
    host.apply(makeFrame([
      [1, 2, "tbody"], [6, 0, 2],
      spawn(1, 3, 100, [[1, "x"]], []),
    ]));
    wr = new WeakRef(host.nodes.get(100));
    host.apply(makeFrame([[30, 2]]));
    assert(!host.nodes.has(100) && !host.nodes.has(104), "CLEAR_CHILDREN dropped spawned row");

    host.apply(makeFrame([
      spawn(1, 3, 110, [[1, "y"]], []),
    ]));
    wrRemove = new WeakRef(host.nodes.get(110));
    host.apply(makeFrame([[8, 110]]));
    assert(!host.nodes.has(110) && !host.nodes.has(114), "OP_REMOVE dropped spawned row");
  }
  if (typeof globalThis.Bun?.gc === "function") {
    await new Promise((r) => setTimeout(r, 0));
    globalThis.Bun.gc(true);
    assert(wr.deref() === undefined, "CLEAR_CHILDREN must clear template entry.refs so last row is GC-able");
    assert(wrRemove.deref() === undefined, "apply() must clear template entry.refs so a single OP_REMOVE row is GC-able");
  }
  console.log("PASS OP_SPAWN_SLOTS + relative prefix walk + refs clear + __bk/__bs fast path");
}

// 2g. data-bw-hook lifecycle (mounted / updated / destroyed / ctx.push / CMD_PORT)
{
  const log = [];
  const win = {
    __bw_hooks: {
      chart: {
        mounted(el, ctx) { log.push(`mount:${el.getAttribute("data-v")}`); ctx.push("ready", "1"); },
        updated(el) { log.push(`update:${el.getAttribute("data-v")}:${el.value}:${el.checked}`); },
        destroyed(el) { log.push(`destroy:${el.getAttribute("id")}`); },
        onPort(_el, data) { log.push(`port:${data}`); },
      },
    },
  };
  const doc = makeDoc();
  doc.defaultView = win;
  const root = new FakeNode("div");
  const pushed = [];
  const host = createHost(root, () => {}, doc, null, (k, r, p) => pushed.push([k, r, p]));
  // Create element with id, data-v, data-bw-hook -> mounted once (not updated in same frame).
  host.apply(makeFrame([
    [1, 1, "div"],
    [4, 1, "id", "c1"],
    [4, 1, "data-v", "a"],
    [4, 1, "data-bw-hook", "chart"],
    [6, 0, 1],
  ]));
  const el = host.nodes.get(1);
  el.id = "c1";
  // Multiple attr/prop updates in one frame -> single updated() call; re-setting same hook name doesn't remount.
  host.apply(makeFrame([
    [4, 1, "data-bw-hook", "chart"],
    [4, 1, "data-v", "b"],
    [15, 1, "value", "v2"],
    [11, 1, "checked", { u8: 1 }],
  ]));
  // Remove -> destroyed() called and removed from activeHooks.
  host.apply(makeFrame([[8, 1]]));
  assert(!host.activeHooks.has(el), "hook should be removed on REMOVE");
  // Mount another and verify detach() destroys it.
  host.apply(makeFrame([[1, 2, "div"], [4, 2, "id", "c2"], [4, 2, "data-v", "z"], [4, 2, "data-bw-hook", "chart"], [6, 0, 2]]));
  host.detach();
  assert(
    JSON.stringify(log) === '["mount:a","update:b:v2:true","destroy:c1","mount:z","destroy:c2"]',
    `hook lifecycle got ${JSON.stringify(log)}`,
  );
  assert(pushed.length === 2 && pushed[0][0] === 20 && pushed[0][2] === "\nready\n1", `hook push got ${JSON.stringify(pushed)}`);
  console.log("PASS data-bw-hook lifecycle (mounted/updated/destroyed/push)");
}

// 2h. on_scroll target-only + KeyEvent isComposing (element + CMD_SUBSCRIBE)
{
  const doc = makeDoc();
  const root = new FakeNode("div");
  const outer = new FakeNode("div"); outer.setAttribute("data-b", "1"); outer.scrollTop = 10; outer.scrollHeight = 100; outer.clientHeight = 50;
  const inner = new FakeNode("div"); inner.setAttribute("data-b", "2"); inner.scrollTop = 25; inner.scrollHeight = 200; inner.clientHeight = 40;
  outer.appendChild(inner);
  root.appendChild(outer);
  const got = [];
  const host = createHost(root, (slot, kind, value) => got.push([slot, kind, value]), doc);
  host.apply(makeFrame([
    [13, 1], [13, 2],
    [9, 1, { u8: 17 }, 0], // scroll on outer
    [9, 1, { u8: 5 }, 1],  // keydown on outer
    [9, 1, { u8: 8 }, 2],  // keyup on outer
  ]));
  root.dispatch("scroll", inner);
  root.dispatch("scroll", outer);
  root.dispatch("keydown", outer, { key: "Enter", code: "Enter", isComposing: true });
  root.dispatch("keyup", outer, { key: "a", code: "KeyA", shiftKey: true, repeat: true, isComposing: false });
  assert(
    JSON.stringify(got) === '[[0,17,"10,0,100,50"],[1,5,"Enter\\tEnter\\t0\\t0\\t1"],[2,8,"a\\tKeyA\\t1\\t1\\t0"]]',
    `scroll/key got ${JSON.stringify(got)}`,
  );

  // CMD_SUBSCRIBE keydown -> HOST_WINDOW_KEY includes isComposing 5th field.
  const winHandlers = new Map();
  const doc2 = makeDoc();
  doc2.defaultView = {
    addEventListener(n, fn) { winHandlers.set(n, fn); },
    removeEventListener(n) { winHandlers.delete(n); },
  };
  const root2 = new FakeNode("div");
  const app = await mountWasm(await WebAssembly.compile(stickyWasm()), root2, { doc: doc2 });
  app.host.apply(makeFrame([[27, { u8: 22 }, 0, "keydown"]]));
  winHandlers.get("keydown")({ key: "Process", code: "KeyK", isComposing: true });
  assert(root2.textContent === "Process\tKeyK\t0\t0\t1\t0\t0\t", `window key got ${JSON.stringify(root2.textContent)}`);
  app.close();
  console.log("PASS on_scroll target-only + KeyEvent isComposing");
}

// 2i. loadModule retries after a failed WASM fetch
{
  const origFetch = globalThis.fetch;
  const url = "https://blood-web.invalid/retry-test.wasm";
  let calls = 0;
  const wasmBytes = stickyWasm();
  globalThis.fetch = async (u, ...rest) => {
    if (u === url) {
      calls++;
      if (calls === 1) throw new Error("transient network error");
      return new Response(wasmBytes, { headers: { "content-type": "application/wasm" } });
    }
    return origFetch(u, ...rest);
  };
  try {
    let failed = false;
    try {
      await mountWasm(url, new FakeNode("div"), { doc: makeDoc() });
    } catch {
      failed = true;
    }
    assert(failed && calls === 1, "first mountWasm should fail");
    const app = await mountWasm(url, new FakeNode("div"), { doc: makeDoc() });
    assert(calls === 2, `expected retry fetch (calls=2), got ${calls}`);
    app.close();
  } finally {
    globalThis.fetch = origFetch;
  }
  console.log("PASS loadModule retry after failed fetch");
}

// 2j. Readable WASM trap diagnostics via __blood_last_trap_ptr
{
  const emptyMod = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
  const origInst = WebAssembly.instantiate;
  const origErr = console.error;
  const logged = [];
  console.error = (...a) => logged.push(String(a[0]));
  WebAssembly.instantiate = async (m, imports) => {
    if (m !== emptyMod) return origInst.call(WebAssembly, m, imports);
    const memory = new WebAssembly.Memory({ initial: 1 });
    const fnBytes = new TextEncoder().encode("app.boom");
    new Uint8Array(memory.buffer, 128, fnBytes.length).set(fnBytes);
    const dv = new DataView(memory.buffer, 64, 16);
    dv.setUint32(0, 4, true); // bounds_check
    dv.setInt32(4, 42, true);
    dv.setUint32(8, 128, true);
    dv.setUint32(12, fnBytes.length, true);
    let top = 1024;
    return {
      exports: {
        memory,
        __blood_last_trap_ptr: () => 64,
        blood_alloc(n) { const p = top; top += (n + 15) & ~15; return p; },
        blood_free() {},
        bw_open: () => 1,
        bw_mount: () => { throw new WebAssembly.RuntimeError("unreachable"); },
      },
    };
  };
  try {
    const root = new FakeNode("div");
    root.setAttribute("data-bw-island", "demo");
    let caught = null;
    try {
      await mountWasm(emptyMod, root, { doc: makeDoc() });
    } catch (e) {
      caught = e;
    }
    assert(caught && caught.message.includes("[demo:bw_mount]") && caught.message.includes("bounds_check (kind=4)") && caught.message.includes("expr=42") && caught.message.includes("in app.boom"), `trap msg got ${caught?.message}`);
    assert(caught.cause instanceof WebAssembly.RuntimeError, "trap error should preserve cause");
    assert(logged.length === 1 && logged[0] === caught.message, "trap should log via console.error");
  } finally {
    WebAssembly.instantiate = origInst;
    console.error = origErr;
  }
  console.log("PASS readable WASM trap diagnostics");
}
// 3. Todo WASM: input, submit, toggle, keyed delete preserving DOM node identity, filter
{
  const doc = makeDoc();
  const root = new FakeNode("div");
  const app = await mountWasm(readFileSync("target/todo.wasm"), root, { doc });
  const todoEl = root.children[0];
  const [form, ul, foot] = todoEl.children;
  assert(ul.children.length === 3, `expected 3 seeded todos, got ${ul.children.length}`);
  const li1 = ul.children[0];
  const li2 = ul.children[1];
  const li3 = ul.children[2];

  // Delete middle item (li2) -> li1 and li3 MUST be the exact same JS object references!
  const del2 = li2.children[1];
  root.dispatch("click", del2);
  assert(ul.children.length === 2, "expected 2 todos after delete");
  assert(ul.children[0] === li1 && ul.children[1] === li3, "keyed diff lost sibling DOM identity!");

  // Type into input and submit form.
  const input = form.children[0];
  input.value = "Ship blood-web";
  root.dispatch("input", input);
  root.dispatch("submit", form);
  assert(ul.children.length === 3, `expected 3 todos after add, got ${ul.children.length}`);
  assert(ul.children[2].textContent.includes("Ship blood-web"), "new todo missing");
  assert(input.value === "", `expected draft cleared, got "${input.value}"`);
  assert(foot.textContent.includes("2 left"), `expected 2 left, got ${foot.textContent}`);

  // Toggle li3 checkbox (done -> true).
  const cb3 = li3.children[0].children[0];
  cb3.checked = true;
  root.dispatch("change", cb3);
  assert(foot.textContent.includes("1 left"), `expected 1 left after toggle, got ${foot.textContent}`);

  // Click "Active" filter button (composed via View.scope!).
  const activeBtn = foot.children[1].children[1];
  root.dispatch("click", activeBtn);
  assert(ul.children.length === 1 && ul.children[0].textContent.includes("Ship blood-web"), "Active filter failed");

  app.close();
  console.log("PASS todo WASM (keyed identity, input/submit, toggle, View.scope filter)");
}

// 4. Tier 1 helpers + base64 BWOP decode
{
  assert(guessPlatform("Mozilla/5.0 (X11; Linux x86_64)") === "linux", "linux detect");
  assert(guessPlatform("Windows NT 10.0") === "windows", "win detect");
  assert(guessPlatform("Macintosh; Intel Mac OS X") === "mac", "mac detect");
  const root = new FakeNode("div");
  const t1 = new FakeNode("button"); t1.setAttribute("data-bw-tab", "os:mac");
  const t2 = new FakeNode("button"); t2.setAttribute("data-bw-tab", "os:linux");
  const p1 = new FakeNode("div"); p1.setAttribute("data-bw-panel", "os:mac");
  const p2 = new FakeNode("div"); p2.setAttribute("data-bw-panel", "os:linux"); p2.setAttribute("hidden", "");
  root.appendChild(t1); root.appendChild(t2); root.appendChild(p1); root.appendChild(p2);
  selectTab(root, "os", "linux");
  assert(t2.getAttribute("aria-selected") === "true" && p1.hasAttribute("hidden") && !p2.hasAttribute("hidden"), "selectTab");
  const raw = decodeBase64("QldPUA==");
  assert(String.fromCharCode(...raw) === "BWOP", "decodeBase64");
  console.log("PASS Tier 1 helpers + base64 BWOP");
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
  assert(home.includes(manifest.runtime), "/ must load hashed blood-dom.js");
  assert(!home.includes(".wasm"), "/ must ship 0 KB WASM");
  assert(home.includes("application/ld+json"), "/ must include JSON-LD");
  assert(demo.includes("data-bw-island=\"counter\"") && demo.includes("data-bw-island=\"todo\""), "/demo must have both islands");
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
  console.log("PASS serve.mjs path safety + 127.0.0.1 HTTP smoke");
}

// 7. blood-dom.js new host commands + keydown preventDefault/stopPropagation
{
  const emptyMod = await WebAssembly.compile(new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));
  const origInst = WebAssembly.instantiate;
  const te = new TextEncoder();
  const td = new TextDecoder();
  const notifications = [];
  let nextReplyFrame = null;
  const mem = new WebAssembly.Memory({ initial: 2 });
  let bump = 1024;
  const fakeExports = {
    memory: mem,
    blood_alloc(cap) { const p = bump; bump += (cap + 15) & ~15; return p; },
    blood_free() {},
    bw_open() { return 1; },
    bw_mount() { return 0; },
    bw_resume() { return 0; },
    bw_close() { return 1; },
    bw_notify(_h, kind, reqId, inPtr, inLen, outPtr, outCap) {
      notifications.push([kind, reqId, td.decode(new Uint8Array(mem.buffer, inPtr, inLen))]);
      if (nextReplyFrame) {
        const f = nextReplyFrame;
        nextReplyFrame = null;
        if (f.byteLength <= outCap) new Uint8Array(mem.buffer, outPtr, f.byteLength).set(f);
        return f.byteLength;
      }
      return 0;
    },
  };
  const winListeners = [];
  const doc = makeDoc();
  doc.documentElement = { scrollHeight: 2400 };
  const docItems = [];
  doc.querySelectorAll = (sel) => {
    if (sel === ".sec") return docItems;
    if (sel === ".tag") return docItems;
    return [];
  };
  doc.defaultView = {
    scrollX: 12,
    scrollY: 340,
    innerWidth: 1280,
    innerHeight: 720,
    location: { pathname: "/docs", search: "?v=2", hash: "#top" },
    addEventListener(name, fn, opts) { winListeners.push({ name, fn, opts }); },
    removeEventListener(name, fn) {
      const i = winListeners.findIndex((x) => x.name === name && x.fn === fn);
      if (i >= 0) winListeners.splice(i, 1);
    },
  };
  const root = new FakeNode("div");
  const s1 = new FakeNode("section");
  s1.id = "one";
  s1.setAttribute("data-sec", "1");
  s1.getBoundingClientRect = () => ({ left: 0, top: 10, width: 100, height: 50 });
  const styles1 = new Map();
  s1.style = { setProperty: (k, v) => styles1.set(k, v), removeProperty: (k) => styles1.delete(k) };
  const focuses = [];
  s1.focus = (opts) => focuses.push(opts);
  const s2 = new FakeNode("section");
  s2.id = "two";
  s2.getBoundingClientRect = () => ({ left: 5, top: 60, width: 200, height: 80 });
  const styles2 = new Map();
  s2.style = { setProperty: (k, v) => styles2.set(k, v), removeProperty: (k) => styles2.delete(k) };
  root.appendChild(s1);
  docItems.push(s1, s2);

  WebAssembly.instantiate = async () => ({ exports: fakeExports });
  let app;
  try {
    app = await mountWasm(emptyMod, root, { doc });
  } finally {
    WebAssembly.instantiate = origInst;
  }

  // CMD_CLOCK (31)
  app.host.apply(makeFrame([[27, { u8: 31 }, 1, ""]]));
  const clk = notifications.pop();
  assert(clk[0] === 21 && clk[1] === 1 && clk[2].split(",").length === 6, `CMD_CLOCK got ${JSON.stringify(clk)}`);

  // CMD_LOCATION (32)
  app.host.apply(makeFrame([[27, { u8: 32 }, 2, ""]]));
  assert(JSON.stringify(notifications.pop()) === '[9,2,"/docs?v=2#top"]', "CMD_LOCATION mismatch");

  // CMD_MEASURE "window" (8)
  app.host.apply(makeFrame([[27, { u8: 8 }, 3, "window"]]));
  assert(JSON.stringify(notifications.pop()) === '[11,3,"12,340,1280,720,2400"]', "CMD_MEASURE window mismatch");

  // CMD_MEASURE_ALL (33): root, doc:, and empty
  app.host.apply(makeFrame([[27, { u8: 33 }, 4, "[data-sec]"]]));
  assert(JSON.stringify(notifications.pop()) === '[22,4,"0,10,100,50,one"]', "CMD_MEASURE_ALL root mismatch");
  app.host.apply(makeFrame([[27, { u8: 33 }, 5, "doc:.sec"]]));
  assert(JSON.stringify(notifications.pop()) === '[22,5,"0,10,100,50,one\\n5,60,200,80,two"]', "CMD_MEASURE_ALL doc mismatch");
  app.host.apply(makeFrame([[27, { u8: 33 }, 6, "doc:.none"]]));
  assert(JSON.stringify(notifications.pop()) === '[22,6,""]', "CMD_MEASURE_ALL empty mismatch");

  // CMD_SET_ATTR_SEL (34) + CMD_SET_STYLE_SEL (21) with all:
  app.host.apply(makeFrame([[27, { u8: 34 }, 0, "all:.tag\ndata-on\nyes"]]));
  assert(s1.getAttribute("data-on") === "yes" && s2.getAttribute("data-on") === "yes", "CMD_SET_ATTR_SEL all: set");
  app.host.apply(makeFrame([[27, { u8: 34 }, 0, "[data-sec]\ndata-on"]]));
  assert(!s1.hasAttribute("data-on") && s2.getAttribute("data-on") === "yes", "CMD_SET_ATTR_SEL remove");
  app.host.apply(makeFrame([[27, { u8: 21 }, 0, "all:.tag\n--x\n1"]]));
  assert(styles1.get("--x") === "1" && styles2.get("--x") === "1", "CMD_SET_STYLE_SEL all:");

  // CMD_FOCUS_SEL (20) modes 1 and 2
  app.host.apply(makeFrame([[27, { u8: 20 }, 0, "[data-sec]\n1"]]));
  assert(focuses.length === 1 && focuses[0]?.preventScroll === true && s1.tabIndex === undefined, "focus mode 1");
  app.host.apply(makeFrame([[27, { u8: 20 }, 0, "[data-sec]\n2"]]));
  assert(focuses.length === 2 && focuses[1]?.preventScroll === true && s1.tabIndex === -1, "focus mode 2");

  // CMD_EVENT_SOURCE (37): events, backoff after CLOSED, and no reconnect after close
  const sources = [], timers = [];
  doc.defaultView.EventSource = class {
    constructor(url) { this.url = url; this.readyState = 0; this.on = {}; sources.push(this); }
    addEventListener(name, fn) { (this.on[name] ||= []).push(fn); }
    close() { this.readyState = 2; this.closed = true; }
    fire(name, data) { for (const fn of this.on[name] || []) fn({ data }); }
    fail(state) { this.readyState = state; this.fire("error"); }
  };
  doc.defaultView.setTimeout = (fn, ms) => timers.push({ fn, ms });
  doc.defaultView.clearTimeout = (id) => { timers[id - 1].cleared = true; };
  app.host.apply(makeFrame([[27, { u8: 37 }, 20, "/events\nfill"]]));
  sources[0].fire("open");
  sources[0].fire("fill", "a\nb");
  sources[0].fire("other", "x");
  assert(JSON.stringify(notifications.splice(0)) === '[[25,20,"open\\n"],[25,20,"fill\\na\\nb"]]', "CMD_EVENT_SOURCE events");
  sources[0].fail(0);
  assert(timers.length === 0, "the browser itself retries while CONNECTING");
  sources[0].fail(2);
  for (let i = 0; i < 6; i++) { timers.at(-1).fn(); sources.at(-1).fail(2); }
  assert(timers.map((t) => t.ms).join() === "1000,2000,4000,8000,16000,30000,30000", `backoff got ${timers.map((t) => t.ms)}`);
  timers.at(-1).fn();
  sources.at(-1).fire("open");
  sources.at(-1).fail(2);
  assert(timers.at(-1).ms === 1000 && sources.every((s) => s.url === "/events"), "open resets the backoff");
  const pendingReconnect = timers.at(-1);
  app.host.apply(makeFrame([[27, { u8: 37 }, 21, "/live"]]));
  const liveSource = sources.at(-1);
  // The same id replaces its stream and the reconnect it waits for; an empty payload ends it.
  app.host.apply(makeFrame([[27, { u8: 37 }, 22, "/a?pass=1"]]));
  const old = sources.at(-1);
  old.fail(2);
  const oldRetry = timers.at(-1);
  app.host.apply(makeFrame([[27, { u8: 37 }, 22, "/a?pass=2\nfill"]]));
  const renewed = sources.at(-1);
  assert(old.closed && oldRetry.cleared && renewed !== old && renewed.url === "/a?pass=2" && !renewed.closed, "the same id replaces its stream");
  notifications.length = 0;
  renewed.fire("fill", "c");
  assert(JSON.stringify(notifications.splice(0)) === '[[25,22,"fill\\nc"]]', "the new stream's events");
  renewed.fail(2);
  const renewedRetry = timers.at(-1);
  const opened = sources.length;
  app.host.apply(makeFrame([[27, { u8: 37 }, 22, ""]]));
  assert(renewed.closed && renewedRetry.cleared && sources.length === opened, "an empty payload ends the stream and its reconnect");
  notifications.length = 0;

  // CMD_SUBSCRIBE keydown-capture + synchronous preventDefault/stopPropagation + interact channels
  app.host.apply(makeFrame([
    [27, { u8: 22 }, 10, "keydown-capture"],
    [27, { u8: 22 }, 11, "wheel"],
    [27, { u8: 22 }, 12, "pointerdown"],
    [27, { u8: 22 }, 13, "touchstart"],
  ]));
  const kd = winListeners.find((x) => x.name === "keydown");
  assert(kd && kd.opts?.capture === true, "keydown-capture must use capture: true");
  let prevented = false, stopped = false;
  nextReplyFrame = makeFrame([[25], [26]]); // OP_PREVENT_DEFAULT, OP_STOP_PROPAGATION
  kd.fn({
    key: "ArrowDown",
    code: "ArrowDown",
    target: { tagName: "BUTTON" },
    preventDefault() { prevented = true; },
    stopPropagation() { stopped = true; },
  });
  assert(prevented && stopped, "keydown-capture must forward ev for preventDefault/stopPropagation");
  assert(JSON.stringify(notifications.pop()) === '[14,10,"ArrowDown\\tArrowDown\\t0\\t0\\t0\\t0\\t0\\tbutton"]', "HOST_WINDOW_KEY extra fields (plain button)");
  kd.fn({
    key: "ArrowRight",
    code: "ArrowRight",
    target: { tagName: "DIV", closest: (s) => (s.includes("[role=slider]") ? {} : null) },
    preventDefault() {},
    stopPropagation() {},
  });
  assert(JSON.stringify(notifications.pop()) === '[14,10,"ArrowRight\\tArrowRight\\t0\\t0\\t0\\t0\\t1\\tdiv"]', "HOST_WINDOW_KEY extra fields (slider)");

  const pd = winListeners.find((x) => x.name === "pointerdown");
  assert(pd && pd.opts?.capture === true && pd.opts?.passive === true, "pointerdown opts");
  pd.fn();
  assert(JSON.stringify(notifications.pop()) === '[23,12,"pointerdown"]', "HOST_WINDOW_INTERACT pointerdown");
  winListeners.find((x) => x.name === "wheel").fn();
  assert(JSON.stringify(notifications.pop()) === '[23,11,"wheel"]', "HOST_WINDOW_INTERACT wheel");
  winListeners.find((x) => x.name === "touchstart").fn();
  assert(JSON.stringify(notifications.pop()) === '[23,13,"touchstart"]', "HOST_WINDOW_INTERACT touchstart");

  app.close();
  assert(winListeners.length === 0, "close removes window listeners");
  assert(liveSource.closed && pendingReconnect.cleared, "close ends event sources and pending reconnects");
  console.log("PASS blood-dom.js new commands + keydown preventDefault");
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

// 9. blood-worker.js bounded bodies (413), alloc failure (503), and cached FETCH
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

  // 9a. 413 with Content-Length and without Content-Length (stream)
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

  // 9b. blood_alloc returning 0: initial inBuf (1), callOut initial (2), callOut resize (3)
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

  // 9c. blood_alloc returning 0 in callResume: body (2), out ptr (3), out resize (4)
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

  // 9d. Cached FETCH: 200 fresh, bearer, include-meta, inflight dedup, 304 ETag, 203 stale-on-error + backoff, SWR, 502 too large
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
    for (let i = 0; i < 20 && !releaseSlow; i++) await Promise.resolve();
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
