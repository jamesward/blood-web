// Fast zero-dependency unit tests for the blood-web v4 JS runtime (blood-net.js, blood-core.js).
import assert from "node:assert/strict";
import { applyGpu } from "./blood-gpu.js";
import { createNet } from "./blood-net.js";
import { emitTrace, isTracing, loadWasmInstance, mountIsland, preloadFeatures } from "./blood-core.js";

// 1. emitTrace is gated behind window.__bwTrace and skips lazy payload factories when off.
{
  const events = [];
  globalThis.window = {
    __bwTrace: false,
    dispatchEvent(ev) { events.push(ev); },
    addEventListener() {},
    removeEventListener() {},
  };
  let called = 0;
  assert.equal(isTracing(), false);
  emitTrace("sse", () => { called++; return { name: "delta" }; });
  assert.equal(called, 0);
  assert.equal(events.length, 0);

  globalThis.window.__bwTrace = true;
  assert.equal(isTracing(), true);
  emitTrace("sse", () => { called++; return { name: "delta" }; });
  assert.equal(called, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.kind, "sse");
  assert.equal(events[0].detail.name, "delta");
}

// 2. loadWasmInstance omits cache: "no-store" by default and passes it when opts.noStore is true.
{
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push({ url, init });
    return { ok: false, status: 404 };
  };
  await assert.rejects(() => loadWasmInstance("/a.wasm"), /HTTP 404/);
  await assert.rejects(() => loadWasmInstance("/b.wasm", { noStore: true }), /HTTP 404/);
  assert.equal(seen[0].init, undefined);
  assert.deepEqual(seen[1].init, { cache: "no-store" });
}

// 3. blood-net: concurrent POSTs sharing a key do NOT abort each other; GETs are latest-wins.
{
  const calls = [];
  globalThis.fetch = (url, init) => new Promise((resolve, reject) => {
    const entry = { url, method: init.method, headers: init.headers, aborted: false, resolve };
    init.signal.addEventListener("abort", () => {
      entry.aborted = true;
      const err = new Error("aborted");
      err.name = "AbortError";
      reject(err);
    });
    calls.push(entry);
  });
  const replies = [];
  const net = createNet({
    isMounted: () => true,
    isCurrentGen: () => true,
    sendFetch: (id, ok, status) => replies.push({ id, ok, status }),
    sendSse() {},
    sendTimer() {},
    sendRoute() {},
  }, () => {});

  const p1 = net.runFetch(1n, "POST", "/api/todos", "", new Uint8Array(0), [["Content-Type", "application/json"], ["X-Req", "1"]]);
  const p2 = net.runFetch(2n, "POST", "/api/todos", "application/json", new Uint8Array([2]), []);
  assert.equal(calls[0].aborted, false);
  assert.equal(calls[1].aborted, false);
  assert.deepEqual(net.liveFetchIds(), [1n, 2n]);
  assert.equal(calls[0].headers["Content-Type"], "application/json");
  assert.equal(calls[0].headers["X-Req"], "1");
  // stopSubs() keeps in-flight fetches alive across HMR swaps.
  net.stopSubs();
  assert.deepEqual(net.liveFetchIds(), [1n, 2n]);
  calls[0].resolve({ status: 201, arrayBuffer: async () => new ArrayBuffer(0) });
  calls[1].resolve({ status: 201, arrayBuffer: async () => new ArrayBuffer(0) });
  await Promise.all([p1, p2]);
  assert.equal(replies.length, 2);
  assert.deepEqual(net.liveFetchIds(), []);

  // Explicit abortFetch cancels only the requested RequestId.
  const g1 = net.runFetch(3n, "GET", "/api/meta", "", new Uint8Array(0), []);
  const g2 = net.runFetch(4n, "GET", "/api/meta", "", new Uint8Array(0), []);
  net.abortFetch(3n);
  assert.equal(calls[2].aborted, true);
  assert.equal(calls[3].aborted, false);
  calls[3].resolve({ status: 200, arrayBuffer: async () => new ArrayBuffer(0) });
  await Promise.all([g1, g2]);
  assert.equal(replies.length, 3);
  assert.equal(replies[2].id, 4n);
}

// 4. blood-net: openSse subscribes only to requested event names (defaulting to ["message"]).
{
  const sources = [];
  globalThis.EventSource = class {
    constructor(url) { this.url = url; this.listeners = new Map(); sources.push(this); }
    addEventListener(name, fn) { this.listeners.set(name, fn); }
    close() { this.closed = true; }
  };
  const got = [];
  const net = createNet({
    isCurrentGen: () => true,
    sendSse: (key, tag, id, name, data) => got.push({ key, tag, id, name, data }),
  }, () => {});

  net.openSse("s1", "/e1", [], 1);
  assert.deepEqual([...sources[0].listeners.keys()].sort(), ["error", "message", "open"]);

  net.openSse("s2", "/e2", ["delta", "done", "delta"], 1);
  assert.deepEqual([...sources[1].listeners.keys()].sort(), ["delta", "done", "error", "open"]);
  assert.equal(sources[1].listeners.has("todo"), false);
  sources[1].listeners.get("delta")({ lastEventId: "7", data: "hi" });
  assert.deepEqual(got, [{ key: "s2", tag: 1, id: "7", name: "delta", data: "hi" }]);
  net.stopAll();
  assert.equal(sources[0].closed, true);
  assert.equal(sources[1].closed, true);
}

// 5. blood-net: setShortcuts filters synchronously, respects prevent/ignore_inputs/repeat/keyup/IME, and cleans up.
{
  const winListeners = new Map();
  globalThis.window = {
    __bwTrace: false,
    dispatchEvent() {},
    addEventListener(name, fn) { winListeners.set(name, fn); },
    removeEventListener(name, fn) { if (winListeners.get(name) === fn) winListeners.delete(name); },
  };
  const fired = [];
  const net = createNet({
    isCurrentGen: (g) => g === 1,
    sendShortcut: (id, e) => fired.push({ id, key: e.key }),
  }, () => {});

  // "/" -> prevent (16) | ignore_inputs (32) = 48
  // "k" -> meta (8) | prevent (16) = 24 (allowed inside inputs)
  // "Escape" -> keyup (128) = 128 (no prevent, allowed inside inputs)
  net.setShortcuts([
    { id: "find", key: "/", flags: 48 },
    { id: "pal", key: "k", flags: 24 },
    { id: "esc", key: "Escape", flags: 128 },
  ], 1);
  assert.equal(winListeners.has("keydown"), true);
  assert.equal(winListeners.has("keyup"), true);

  const mkEv = (over) => {
    let prevented = false;
    return {
      key: "", shiftKey: false, ctrlKey: false, altKey: false, metaKey: false,
      repeat: false, isComposing: false, keyCode: 0,
      target: { nodeType: 1, tagName: "DIV", isContentEditable: false },
      preventDefault() { prevented = true; },
      get prevented() { return prevented; },
      ...over,
    };
  };

  // Ignored while typing in INPUT
  const eIn = mkEv({ key: "/", target: { nodeType: 1, tagName: "INPUT" } });
  winListeners.get("keydown")(eIn);
  assert.equal(eIn.prevented, false);
  assert.equal(fired.length, 0);

  // Ignored during IME composition (isComposing or keyCode 229)
  winListeners.get("keydown")(mkEv({ key: "/", isComposing: true }));
  winListeners.get("keydown")(mkEv({ key: "/", keyCode: 229 }));
  assert.equal(fired.length, 0);

  // Ignored on repeat when repeat flag is off
  winListeners.get("keydown")(mkEv({ key: "/", repeat: true }));
  assert.equal(fired.length, 0);

  // Fires and calls preventDefault synchronously outside inputs
  const eOk = mkEv({ key: "/" });
  winListeners.get("keydown")(eOk);
  assert.equal(eOk.prevented, true);
  assert.deepEqual(fired, [{ id: "find", key: "/" }]);

  // Cmd+K fires even inside INPUT, case-insensitive
  const ePal = mkEv({ key: "K", metaKey: true, target: { nodeType: 1, tagName: "INPUT" } });
  winListeners.get("keydown")(ePal);
  assert.equal(ePal.prevented, true);
  assert.equal(fired.length, 2);

  // keyup shortcut fires on keyup without preventDefault
  const eEsc = mkEv({ key: "Escape" });
  winListeners.get("keyup")(eEsc);
  assert.equal(eEsc.prevented, false);
  assert.equal(fired.length, 3);

  // stopAll removes both listeners
  net.stopAll();
  assert.equal(winListeners.size, 0);
}

// 6. blood-core: delegated events (single/multi, stop/prevent, compositionend) and dropSubtree cleanup.
{
  const te = new TextEncoder();
  class FakeEl {
    constructor(tag, type = 1) {
      this.tagName = tag.toUpperCase();
      this.nodeType = type;
      this.className = "";
      this.childNodes = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.listeners = new Map();
      this.nodeValue = "";
      this.value = "";
    }
    get firstChild() { return this.childNodes[0] || null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 ? (this.parentNode.childNodes[i + 1] || null) : null;
    }
    appendChild(c) { c.parentNode = this; this.childNodes.push(c); return c; }
    removeChild(c) {
      const i = this.childNodes.indexOf(c);
      if (i >= 0) this.childNodes.splice(i, 1);
      c.parentNode = null;
    }
    setAttribute(k, v) { this.attrs.set(k, v); }
    removeAttribute(k) { this.attrs.delete(k); }
    addEventListener(n, fn) { this.listeners.set(n, fn); }
    removeEventListener(n, fn) { if (this.listeners.get(n) === fn) this.listeners.delete(n); }
    set textContent(v) { this.childNodes = []; this.nodeValue = v; }
  }
  const origDoc = globalThis.document;
  globalThis.document = {
    createElement: (t) => new FakeEl(t, 1),
    createTextNode: (s) => { const n = new FakeEl("#text", 3); n.nodeValue = s; return n; },
  };
  function mkPatch(epoch, count, body, strArena = "", bins = new Uint8Array(0)) {
    const sb = te.encode(strArena);
    const out = new Uint8Array(24 + body.length + sb.length + bins.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x504f5742, true);
    dv.setUint16(4, 4, true);
    dv.setUint16(6, 1, true); // FLAG_UTF16_OFFSETS
    dv.setUint32(8, epoch, true);
    dv.setUint32(12, count, true);
    dv.setUint32(16, body.length, true);
    dv.setUint32(20, sb.length, true);
    out.set(body, 24);
    out.set(sb, 24 + body.length);
    out.set(bins, 24 + body.length + sb.length);
    return out;
  }
  const bytes = [];
  let arena = "";
  const u8 = (v) => bytes.push(v & 255);
  const u16 = (v) => { u8(v); u8(v >> 8); };
  const u32 = (v) => { u8(v); u8(v >> 8); u8(v >> 16); u8(v >> 24); };
  const u64 = (v) => { u32(v); u32(0); };
  const v32 = (v) => { while (v >= 128) { u8((v & 127) | 128); v >>>= 7; } u8(v); };
  const str = (s) => { const off = arena.length; arena += s; v32(off); v32(s.length); };
  let epoch = 1;
  const mkValuePatch = (val) => {
    u8(10); u32(3); v32(0); v32(5); v32(5); v32(val.length);
    return mkPatch(++epoch, 1, new Uint8Array(bytes.splice(0)), `value${val}`);
  };
  const mkEmptyDraw = () => mkPatch(++epoch, 0, new Uint8Array(0)); // a draw that changed nothing
  // 1: div (h=1, click id=10 + input id=11), 2: button (h=2, click id=20, flags=3 prevent|stop), 3: input (h=3, input id=30)
  u8(1); u32(1); str("div"); u64(101);
  u8(8); u32(1); str("class"); str("box");
  u8(12); u32(1); u16(2); u8(1); u8(0); u64(10); u8(12); u8(0); u64(11);
  u8(1); u32(2); str("button"); u64(0);
  u8(12); u32(2); u16(1); u8(1); u8(3); u64(20);
  u8(4); u32(1); u32(2);
  u8(1); u32(3); str("input"); u64(103);
  u8(12); u32(3); u16(1); u8(12); u8(0); u64(30);
  u8(4); u32(1); u32(3);
  u8(4); u32(0); u32(1);
  const mountPatch = mkPatch(1, 10, new Uint8Array(bytes.splice(0)), arena);
  const rmPatch = mkPatch(2, 1, new Uint8Array([6, 1, 0, 0, 0]));

  const events = [];
  let nextReply = new Uint8Array(0);
  const rt = {
    wasmBytes: 0,
    call(op, _id, input) {
      if (op === 3) return mountPatch;
      if (op === 2) {
        const dv = new DataView(input.buffer, input.byteOffset, input.byteLength);
        const rec = { ev: input[5], hid: Number(dv.getBigUint64(6, true)) };
        if (rec.ev === 12) { // InputEv: str value, bool checked, bool composing
          const n = dv.getUint32(18, true);
          rec.value = new TextDecoder().decode(input.subarray(22, 22 + n));
          rec.composing = input[23 + n] === 1;
        }
        events.push(rec);
        const r = nextReply;
        nextReply = new Uint8Array(0);
        return r;
      }
      return new Uint8Array(0);
    },
  };
  try {
    const root = new FakeEl("div");
    const inst = mountIsland(root, rt, 1, "t");
    const div = root.childNodes[0];
    const btn = div.childNodes[0];
    const inp = div.childNodes[1];
    assert.equal(div.className, "box");
    // Only root holds listeners; children hold zero.
    assert.equal(btn.listeners.size, 0);
    assert.equal(inp.listeners.size, 0);

    // Click button with prevent|stop: does NOT bubble to div (id=10).
    let prev = false, stop = false;
    root.listeners.get("click")({ target: btn, preventDefault() { prev = true; }, stopPropagation() { stop = true; } });
    assert.equal(prev, true);
    assert.equal(stop, true);
    assert.deepEqual(events, [{ ev: 1, hid: 20 }]);

    // Input handlers on the input and its ancestors both get the edited control's value and composing flag.
    const fire = (name, props) => root.listeners.get(name)({ target: inp, ...props });
    const take = () => events.splice(0);
    const both = (value, composing) => [{ ev: 12, hid: 30, value, composing }, { ev: 12, hid: 11, value, composing }];
    take();
    fire("compositionstart");
    assert.equal(inp._bwComposing, true);
    inp.value = "に";
    fire("input", { isComposing: true, inputType: "insertCompositionText" });
    assert.deepEqual(take(), both("に", true));
    inp.value = "日本";
    fire("compositionend");
    assert.equal(inp._bwComposing, false);
    assert.deepEqual(take(), both("日本", false));

    // Firefox's trailing input repeats the commit and is dropped once, even after the app rewrote the value.
    const trailing = { isComposing: false, inputType: "insertCompositionText" };
    fire("input", trailing);
    assert.deepEqual(take(), []);
    fire("input", trailing);
    assert.deepEqual(take(), both("日本", false));
    inp.value = "nihon";
    fire("compositionstart");
    nextReply = mkValuePatch("NIHON");
    fire("compositionend");
    assert.equal(inp.value, "NIHON");
    assert.deepEqual(take(), [both("nihon", false)[0], both("NIHON", false)[1]]);
    fire("input", trailing);
    assert.deepEqual(take(), []);

    // A value write during composition waits for compositionend, when WASM may draw without a change.
    const composeHeld = () => {
      fire("compositionstart");
      inp.value = "nihon";
      nextReply = mkValuePatch("NIHON");
      fire("input", { isComposing: true, inputType: "insertCompositionText" });
      assert.equal(inp.value, "nihon");
      take();
    };
    composeHeld();
    nextReply = mkEmptyDraw();
    fire("compositionend");
    assert.equal(inp.value, "NIHON");
    assert.deepEqual(take(), both("nihon", false));
    fire("input", trailing);
    assert.deepEqual(take(), []);

    // `skip_draw` on compositionend: the held write is older than the text the app just took. Commands sent
    // without a draw reuse the current epoch.
    for (const mkReply of [() => new Uint8Array(0), () => mkPatch(epoch, 0, new Uint8Array(0))]) {
      composeHeld();
      inp.value = "日本";
      nextReply = mkReply();
      fire("compositionend");
      assert.equal(inp.value, "日本");
      assert.deepEqual(take(), both("日本", false));
      fire("input", trailing);
      assert.deepEqual(take(), []);
    }

    // No handler got the text, so no draw could answer it: the held write still applies.
    composeHeld();
    const { __bk: inpKind } = inp, { __bl: divList } = div;
    inp.__bk = 0;
    div.__bl = null;
    fire("compositionend");
    assert.equal(inp.value, "NIHON");
    assert.deepEqual(take(), []);
    inp.__bk = inpKind;
    div.__bl = divList;

    // A newer write on compositionend replaces the held one, even when the DOM already has that value.
    for (const newer of ["Nihon", "nihon"]) {
      composeHeld();
      nextReply = mkValuePatch(newer);
      fire("compositionend");
      assert.equal(inp.value, newer);
      take();
      fire("input", trailing);
      assert.deepEqual(take(), []);
    }

    // A held write does not leak into the next composition.
    composeHeld();
    fire("compositionstart");
    fire("compositionend");
    assert.equal(inp.value, "nihon");
    take();
    inp.value = "NIHON";

    // A normal edit or a new composition forgets the last commit.
    fire("compositionstart");
    fire("compositionend");
    take();
    fire("input", { isComposing: false, inputType: "insertText" });
    assert.deepEqual(take(), both("NIHON", false));
    assert.equal(inp._bwCommitted, null);
    fire("compositionend");
    fire("compositionstart");
    assert.equal(inp._bwCommitted, null);
    take();
    fire("input", trailing);
    assert.deepEqual(take(), both("NIHON", true));
    fire("compositionend");
    take();

    // Elements without `.value` (contenteditable) only match right after their own commit.
    inp.value = undefined;
    inp._bwCommitted = undefined;
    fire("input", trailing);
    assert.deepEqual(take(), both("", false));

    // A nested island and the island around it both drop the same trailing input.
    const innerRoot = div.appendChild(new FakeEl("div"));
    const inner = mountIsland(innerRoot, rt, 2, "inner");
    const innerInp = innerRoot.childNodes[0].childNodes[1];
    innerInp.value = "日本";
    const fireNested = (name, props) => {
      const e = { target: innerInp, ...props };
      innerRoot.listeners.get(name)(e);
      root.listeners.get(name)(e);
    };
    fireNested("compositionstart");
    fireNested("compositionend");
    assert.deepEqual(take(), [...both("日本", false), both("日本", false)[1]]);
    fireNested("input", trailing);
    assert.deepEqual(take(), []);
    inner.unmount();
    div.removeChild(innerRoot);

    // Remove div: clears descendant __bh handles (no stale dispatch).
    nextReply = rmPatch;
    root.listeners.get("click")({ target: div });
    assert.equal(div.__bh, undefined);
    assert.equal(btn.__bh, undefined);
    assert.equal(inp.__bh, undefined);
    const before = events.length;
    root.listeners.get("click")({ target: btn });
    assert.equal(events.length, before);

    inst.unmount();
    assert.equal(root.listeners.size, 0);
  } finally {
    globalThis.document = origDoc;
  }
}

// 7. blood-core: UTF-16 arena (BMP + surrogate pair), OP_CLEAR_CHILDREN, OP_DEF_SLOTS/OP_SPAWN_SLOTS,
//    SET_PROP_STR detach, and OP_CMD_CAP.
{
  const te = new TextEncoder();
  class FakeNode {
    constructor(tag, type = 1, val = "") {
      this.tagName = tag.toUpperCase();
      this.nodeType = type;
      this.className = "";
      this.nodeValue = val;
      this.childNodes = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.listeners = new Map();
    }
    get firstChild() { return this.childNodes[0] || null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 ? (this.parentNode.childNodes[i + 1] || null) : null;
    }
    appendChild(c) {
      if (c.nodeType === 11) {
        const kids = c.childNodes.slice();
        c.childNodes = [];
        for (const k of kids) this.appendChild(k);
        return c;
      }
      c.parentNode = this;
      this.childNodes.push(c);
      return c;
    }
    removeChild(c) {
      const i = this.childNodes.indexOf(c);
      if (i >= 0) this.childNodes.splice(i, 1);
      c.parentNode = null;
    }
    cloneNode(deep) {
      const n = new FakeNode(this.tagName, this.nodeType, this.nodeValue);
      n.className = this.className;
      if (deep) for (const k of this.childNodes) n.appendChild(k.cloneNode(true));
      return n;
    }
    set innerHTML(html) {
      // Minimal stub for `<tr><td> </td><td><a> </a></td></tr>`
      if (html.startsWith("<tr>")) {
        const tr = new FakeNode("tr");
        const td1 = new FakeNode("td"); td1.appendChild(new FakeNode("#text", 3, " "));
        const td2 = new FakeNode("td"); const a = new FakeNode("a"); a.appendChild(new FakeNode("#text", 3, " ")); td2.appendChild(a);
        tr.appendChild(td1); tr.appendChild(td2);
        this.content = { firstChild: tr };
      }
    }
    setAttribute(k, v) { this.attrs.set(k, v); }
    removeAttribute(k) { this.attrs.delete(k); }
    addEventListener(n, fn) { this.listeners.set(n, fn); }
    removeEventListener(n, fn) { if (this.listeners.get(n) === fn) this.listeners.delete(n); }
    set textContent(v) { this.childNodes = []; this.nodeValue = v; }
  }
  const origDoc = globalThis.document;
  globalThis.document = {
    createElement: (t) => new FakeNode(t, 1),
    createTextNode: (s) => new FakeNode("#text", 3, s),
    createDocumentFragment: () => new FakeNode("#frag", 11),
  };
  function makeEnc() {
    const ops = []; let arena = ""; const bins = []; let count = 0;
    const u8 = (v) => ops.push(v & 255);
    const u32 = (v) => { u8(v); u8(v >> 8); u8(v >> 16); u8(v >> 24); };
    const u64 = (v) => { u32(v); u32(0); };
    const v32 = (v) => { while (v >= 128) { u8((v & 127) | 128); v >>>= 7; } u8(v); };
    const str = (s) => { const off = arena.length; arena += s; v32(off); v32(s.length); };
    const bin = (arr) => { const off = bins.length; for (const b of arr) bins.push(b); v32(off); v32(arr.length); };
    return {
      u8, u32, u64, v32, str, bin, op(c) { count++; u8(c); },
      done(epoch = 1) {
        const sb = te.encode(arena);
        const out = new Uint8Array(24 + ops.length + sb.length + bins.length);
        const dv = new DataView(out.buffer);
        dv.setUint32(0, 0x504f5742, true);
        dv.setUint16(4, 4, true);
        dv.setUint16(6, 1, true);
        dv.setUint32(8, epoch, true);
        dv.setUint32(12, count, true);
        dv.setUint32(16, ops.length, true);
        dv.setUint32(20, sb.length, true);
        out.set(ops, 24);
        out.set(sb, 24 + ops.length);
        out.set(bins, 24 + ops.length + sb.length);
        return out;
      },
    };
  }
  const e = makeEnc();
  // tbody (h=1)
  e.op(1); e.u32(1); e.str("tbody"); e.u64(0);
  e.op(4); e.u32(0); e.u32(1);
  // DEF_TEMPLATE 7
  e.op(33); e.u32(7); e.str("<tr><td> </td><td><a> </a></td></tr>");
  // DEF_SLOTS 7 leaf=1, 3 paths: [0,0] (id text), [1,0] (a), [1,0,0] (lbl text, prefix of [1,0]!)
  e.op(35); e.u32(7); e.u8(1); e.u32(3);
  e.u8(2); e.v32(0); e.v32(0);
  e.u8(2); e.v32(1); e.v32(0);
  e.u8(3); e.v32(1); e.v32(0); e.v32(0);
  // SPAWN_SLOTS x2 attached to tbody (attach=2) with BMP + emoji surrogate pair!
  e.op(36); e.u32(7); e.u32(2); e.u32(10);
  e.u8(2); e.u8(1); e.str("1"); e.u8(3); e.str("a—b");
  e.u8(1); e.u8(2); e.u8(1); e.u32(77);
  e.op(36); e.u32(7); e.u32(2); e.u32(20);
  e.u8(2); e.u8(1); e.str("2"); e.u8(3); e.str("😀ok");
  e.u8(1); e.u8(2); e.u8(1); e.u32(88);
  // Large arena (>1 KiB) + SET_PROP_STR >= 13 chars on non-form element
  const pad = "x".repeat(1100);
  e.op(10); e.u32(1); e.str("customProp"); e.str("detached-value-12345");
  e.op(10); e.u32(1); e.str("padProp"); e.str(pad);
  // CMD_CAP audio with trailing binary payload
  e.op(38); e.u8(3); e.str(""); e.bin([0xde, 0xad, 0xbe, 0xef]);
  const mountP = e.done(1);

  const clr = makeEnc();
  clr.op(32); clr.u32(1);
  const clrP = clr.done(2);

  const audioSeen = [];
  globalThis.window.__bw_caps = { audio: (d) => audioSeen.push([...d]) };
  const clicks = [];
  let reply = new Uint8Array(0);
  const rt = {
    wasmBytes: 0,
    call(op, _id, input) {
      if (op === 3) return mountP;
      if (op === 2) {
        const dv = new DataView(input.buffer, input.byteOffset, input.byteLength);
        clicks.push(Number(dv.getBigUint64(6, true)));
        const r = reply; reply = new Uint8Array(0); return r;
      }
      return new Uint8Array(0);
    },
  };
  try {
    const root = new FakeNode("div");
    const inst = mountIsland(root, rt, 1, "s");
    const tbody = root.childNodes[0];
    assert.equal(tbody.childNodes.length, 2);
    const r1 = tbody.childNodes[0], r2 = tbody.childNodes[1];
    assert.equal(r1.childNodes[1].childNodes[0].childNodes[0].nodeValue, "a—b");
    assert.equal(r2.childNodes[1].childNodes[0].childNodes[0].nodeValue, "😀ok");
    assert.equal(r1.__bspan, 3);
    assert.equal(tbody.customProp, "detached-value-12345");
    assert.deepEqual(audioSeen, [[0xde, 0xad, 0xbe, 0xef]]);

    const a2 = r2.childNodes[1].childNodes[0];
    reply = clrP;
    root.listeners.get("click")({ target: a2 });
    assert.deepEqual(clicks, [88]);
    assert.equal(tbody.childNodes.length, 0);
    // Span-drop cleared nodes[20..23], so clicking detached a2 is ignored!
    root.listeners.get("click")({ target: a2 });
    assert.deepEqual(clicks, [88]);
    inst.unmount();
  } finally {
    delete globalThis.window.__bw_caps;
    globalThis.document = origDoc;
  }
}

// 8. blood-net: SSE CLOSED sends Stopped (tag 3), reopens with bounded exponential backoff,
//    resets backoff on open, and cancels cleanly on closeSse / stopSubs / sync close.
{
  const origSet = globalThis.setTimeout;
  const origClr = globalThis.clearTimeout;
  const origES = globalThis.EventSource;
  let nextTid = 1;
  const scheduled = new Map();
  globalThis.setTimeout = (fn, ms) => { const id = nextTid++; scheduled.set(id, { fn, ms }); return id; };
  globalThis.clearTimeout = (id) => { scheduled.delete(id); };
  const sources = [];
  globalThis.EventSource = class {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    constructor(url) { this.url = url; this.readyState = 0; this.closed = false; this.listeners = new Map(); sources.push(this); }
    addEventListener(name, fn) { this.listeners.set(name, fn); }
    close() { this.closed = true; this.readyState = 2; }
  };
  try {
    const got = [];
    let closeOnStop = false;
    let net;
    net = createNet({
      isCurrentGen: () => true,
      sendSse: (key, tag, _id, _name, _data, code) => {
        got.push({ key, tag, code });
        if (tag === 3 && closeOnStop) net.closeSse(key);
      },
    }, () => {});

    net.openSse("feed", "/events", ["delta"], 1);
    assert.equal(sources.length, 1);

    // Transient error (CONNECTING) -> Retrying (tag 2), no manual reopen timer.
    sources[0].readyState = 0;
    sources[0].listeners.get("error")();
    assert.deepEqual(got, [{ key: "feed", tag: 2, code: 1 }]);
    assert.equal(scheduled.size, 0);

    // Fatal error (CLOSED) -> Stopped (tag 3) + exponential backoff (retries=2 -> 2000ms).
    sources[0].readyState = 2;
    sources[0].listeners.get("error")();
    assert.equal(sources[0].closed, true);
    assert.deepEqual(got[1], { key: "feed", tag: 3, code: 0 });
    assert.equal(scheduled.size, 1);
    const [[t1, j1]] = [...scheduled.entries()];
    assert.equal(j1.ms, 2000);

    // Fire timer -> reopens with same event names.
    scheduled.delete(t1);
    j1.fn();
    assert.equal(sources.length, 2);
    assert.equal(sources[1].listeners.has("delta"), true);

    // Repeated CLOSED errors cap at 30_000 ms.
    const delays = [];
    for (let i = 0; i < 6; i++) {
      const cur = sources[sources.length - 1];
      cur.readyState = 2;
      cur.listeners.get("error")();
      const [[tid, job]] = [...scheduled.entries()];
      delays.push(job.ms);
      scheduled.delete(tid);
      job.fn();
    }
    assert.deepEqual(delays, [4000, 8000, 16000, 30000, 30000, 30000]);

    // Open resets retry counter back to 1000ms on next CLOSED.
    const latest = sources[sources.length - 1];
    latest.readyState = 1;
    latest.listeners.get("open")();
    latest.readyState = 2;
    latest.listeners.get("error")();
    const [[, jReset]] = [...scheduled.entries()];
    assert.equal(jReset.ms, 1000);

    // stopSubs cancels pending reopen timer and does not reopen.
    net.stopSubs();
    assert.equal(scheduled.size, 0);

    // Synchronous closeSse inside sendSse(Stopped) prevents scheduling a reopen timer.
    closeOnStop = true;
    net.openSse("feed2", "/events2", [], 1);
    const s2 = sources[sources.length - 1];
    s2.readyState = 2;
    s2.listeners.get("error")();
    assert.equal(scheduled.size, 0);
  } finally {
    globalThis.setTimeout = origSet;
    globalThis.clearTimeout = origClr;
    globalThis.EventSource = origES;
  }
}

// 9. blood-net: routing sends pathname + search and lets same-page #hash links pass through natively.
{
  const origWin = globalThis.window;
  const origDoc = globalThis.document;
  const origLoc = globalThis.location;
  const origHist = globalThis.history;
  const winL = new Map();
  const docL = new Map();
  const pushed = [];
  const loc = { origin: "https://example.test", pathname: "/items", search: "", hash: "" };
  globalThis.window = {
    __bwTrace: false,
    dispatchEvent() {},
    addEventListener(n, fn) { winL.set(n, fn); },
    removeEventListener(n, fn) { if (winL.get(n) === fn) winL.delete(n); },
  };
  globalThis.document = {
    addEventListener(n, fn) { docL.set(n, fn); },
    removeEventListener(n, fn) { if (docL.get(n) === fn) docL.delete(n); },
  };
  globalThis.location = loc;
  globalThis.history = {
    pushState(_s, _t, u) {
      pushed.push({ kind: "push", u });
      const p = new URL(u, loc.origin);
      loc.pathname = p.pathname; loc.search = p.search; loc.hash = p.hash;
    },
    replaceState(_s, _t, u) {
      pushed.push({ kind: "replace", u });
      const p = new URL(u, loc.origin);
      loc.pathname = p.pathname; loc.search = p.search; loc.hash = p.hash;
    },
  };
  try {
    const routes = [];
    const root = { contains: () => true };
    const net = createNet({
      root,
      isCurrentGen: () => true,
      sendRoute: (p) => routes.push(p),
    }, () => {});
    net.setRouteSub(true);
    const click = (href) => {
      let prevented = false;
      const a = { hasAttribute: () => false, getAttribute: (k) => (k === "href" ? href : null), target: "" };
      docL.get("click")({
        defaultPrevented: false, button: 0,
        metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
        target: { closest: () => a },
        preventDefault() { prevented = true; },
      });
      return prevented;
    };

    // Query-only transition: /items -> /items?page=2
    assert.equal(click("/items?page=2"), true);
    assert.deepEqual(routes, ["/items?page=2"]);
    assert.deepEqual(pushed, [{ kind: "push", u: "/items?page=2" }]);

    // Same-page #hash link passes through natively.
    assert.equal(click("/items?page=2#details"), false);
    assert.equal(routes.length, 1);
    assert.equal(pushed.length, 1);

    // Same-page link without hash prevents reload without duplicate push.
    assert.equal(click("/items?page=2"), true);
    assert.equal(routes.length, 1);

    // Cross-page link with query + hash preserves hash in URL and sends pathname + search.
    assert.equal(click("/other?tab=1#top"), true);
    assert.deepEqual(routes, ["/items?page=2", "/other?tab=1"]);
    assert.deepEqual(pushed[1], { kind: "push", u: "/other?tab=1#top" });

    // popstate and navigate also preserve search.
    loc.pathname = "/items"; loc.search = "?page=3";
    winL.get("popstate")();
    net.navigate("/items?page=4", true);
    assert.deepEqual(routes.slice(2), ["/items?page=3", "/items?page=4"]);
    assert.deepEqual(pushed[2], { kind: "replace", u: "/items?page=4" });
    net.stopAll();
  } finally {
    globalThis.window = origWin;
    globalThis.document = origDoc;
    globalThis.location = origLoc;
    globalThis.history = origHist;
  }
}

// 10. blood-core: SSR mismatch carries initial postCmds through and runs them after remount.
{
  const te = new TextEncoder();
  class FakeEl {
    constructor(tag, type = 1) {
      this.tagName = tag.toUpperCase();
      this.nodeType = type;
      this.childNodes = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.listeners = new Map();
      this.focused = false;
    }
    appendChild(c) { c.parentNode = this; this.childNodes.push(c); return c; }
    setAttribute(k, v) { this.attrs.set(k, v); }
    removeAttribute(k) { this.attrs.delete(k); }
    addEventListener(n, fn) { this.listeners.set(n, fn); }
    removeEventListener(n, fn) { if (this.listeners.get(n) === fn) this.listeners.delete(n); }
    focus() { this.focused = true; }
    set textContent(_v) { this.childNodes = []; }
  }
  const mkEnc = () => {
    const ops = []; let arena = ""; const bins = []; let count = 0;
    const u8 = (v) => ops.push(v & 255);
    const u16 = (v) => { u8(v); u8(v >> 8); };
    const u32 = (v) => { u8(v); u8(v >> 8); u8(v >> 16); u8(v >> 24); };
    const u64 = (v) => { u32(v); u32(0); };
    const v32 = (v) => { while (v >= 128) { u8((v & 127) | 128); v >>>= 7; } u8(v); };
    const str = (s) => { const off = arena.length; arena += s; v32(off); v32(s.length); };
    const bin = (arr) => { const off = bins.length; for (const b of arr) bins.push(b); v32(off); v32(arr.length); };
    return {
      u8, u16, u32, u64, str, bin, op(c) { count++; u8(c); },
      done(epoch = 1) {
        const sb = te.encode(arena);
        const out = new Uint8Array(24 + ops.length + sb.length + bins.length);
        const dv = new DataView(out.buffer);
        dv.setUint32(0, 0x504f5742, true);
        dv.setUint16(4, 4, true);
        dv.setUint16(6, 1, true);
        dv.setUint32(8, epoch, true);
        dv.setUint32(12, count, true);
        dv.setUint32(16, ops.length, true);
        dv.setUint32(20, sb.length, true);
        out.set(ops, 24);
        out.set(sb, 24 + ops.length);
        out.set(bins, 24 + ops.length + sb.length);
        return out;
      },
    };
  };
  // ADOPT expects <input> (SSR has <span> -> mismatch!) and queues CMD_FOCUS(55), CMD_CAP(audio), CMD_FETCH(1).
  const adopt = mkEnc();
  adopt.op(13); adopt.u32(1); adopt.u32(0); adopt.u32(0); adopt.str("input"); adopt.u64(55);
  adopt.op(24); adopt.u64(55);
  adopt.op(38); adopt.u8(3); adopt.str(""); adopt.bin([1, 2, 3]);
  adopt.op(18); adopt.u64(1); adopt.str("GET"); adopt.str("/api/boot"); adopt.str(""); adopt.bin([]); adopt.u16(0);
  const adoptPatch = adopt.done(1);

  // Remount clears root and creates <input> with key 55 (no postCmds re-emitted).
  const remount = mkEnc();
  remount.op(27);
  remount.op(1); remount.u32(1); remount.str("input"); remount.u64(55);
  remount.op(4); remount.u32(0); remount.u32(1);
  const remountPatch = remount.done(2);

  const origDoc = globalThis.document;
  const origWarn = console.warn;
  const origFetch = globalThis.fetch;
  globalThis.document = {
    createElement: (t) => new FakeEl(t, 1),
    createTextNode: () => new FakeEl("#text", 3),
  };
  const warns = [];
  console.warn = (...a) => warns.push(a.join(" "));
  const caps = [];
  globalThis.window.__bw_caps = { audio: (d) => caps.push([...d]) };
  const fetched = [];
  globalThis.fetch = async (url) => {
    fetched.push(url);
    return { status: 200, arrayBuffer: async () => new ArrayBuffer(0) };
  };
  try {
    const root = new FakeEl("div");
    root.appendChild(new FakeEl("span")); // stale SSR node
    const calls = [];
    const rt = {
      wasmBytes: 0,
      call(op, _id, input) {
        calls.push({ op, len: input.byteLength });
        if (op === 6) return adoptPatch;
        if (op === 3) return remountPatch;
        return new Uint8Array(0);
      },
    };
    const inst = mountIsland(root, rt, 1, "m");
    assert.equal(warns.length, 1);
    assert.equal(root.childNodes[0].tagName, "INPUT");
    assert.equal(root.childNodes[0].focused, true);
    assert.deepEqual(caps, [[1, 2, 3]]);
    // Allow lazy import("./blood-net.js") + runFetch microtasks to settle.
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(fetched, ["/api/boot"]);
    inst.unmount();
  } finally {
    delete globalThis.window.__bw_caps;
    globalThis.document = origDoc;
    console.warn = origWarn;
    globalThis.fetch = origFetch;
  }
}

// 11. blood-core: OP_ADOPT_SLOTS (39) markerless in-place SSR adoption & remount fallback.
{
  const te = new TextEncoder();
  class ANode {
    constructor(tag, type = 1, val = "") {
      this.tagName = tag.toUpperCase();
      this.nodeType = type;
      this.nodeValue = val;
      this.childNodes = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.listeners = new Map();
    }
    get firstChild() { return this.childNodes[0] || null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 ? (this.parentNode.childNodes[i + 1] || null) : null;
    }
    appendChild(c) {
      if (c.nodeType === 11) {
        const kids = c.childNodes.slice(); c.childNodes = [];
        for (const k of kids) this.appendChild(k);
        return c;
      }
      c.parentNode = this; this.childNodes.push(c); return c;
    }
    insertBefore(c, ref) {
      if (!ref) return this.appendChild(c);
      const i = this.childNodes.indexOf(ref);
      if (i < 0) return this.appendChild(c);
      c.parentNode = this; this.childNodes.splice(i, 0, c); return c;
    }
    removeChild(c) {
      const i = this.childNodes.indexOf(c);
      if (i >= 0) this.childNodes.splice(i, 1);
      c.parentNode = null;
    }
    splitText(off) {
      const head = this.nodeValue.slice(0, off);
      const tail = this.nodeValue.slice(off);
      this.nodeValue = head;
      const next = new ANode("#text", 3, tail);
      if (this.parentNode) this.parentNode.insertBefore(next, this.nextSibling);
      return next;
    }
    cloneNode(deep) {
      const n = new ANode(this.tagName, this.nodeType, this.nodeValue);
      if (deep) for (const k of this.childNodes) n.appendChild(k.cloneNode(true));
      return n;
    }
    set innerHTML(html) {
      const mk = (tag, ...kids) => { const e = new ANode(tag); for (const k of kids) e.appendChild(k); return e; };
      const tx = (s) => new ANode("#text", 3, s);
      let first = null;
      if (html === "<button> </button>") first = mk("button", tx(" "));
      else if (html === "<table></table>") first = mk("table");
      else if (html === "<tr><td> </td></tr>") first = mk("tr", mk("td", tx(" ")));
      // Simulate HTML5 parser inserting implicit <tbody> inside <template> too:
      else if (html === "<table><tr><td> </td></tr></table>") first = mk("table", mk("tbody", mk("tr", mk("td", tx(" ")))));
      else if (html === "<pre> </pre>") first = mk("pre", tx(" "));
      else if (html === "<textarea> </textarea>") first = mk("textarea", tx(" "));
      else if (html === "<listing> </listing>") first = mk("listing", tx(" "));
      else if (html === "<div>  </div>") first = mk("div", tx("  "));
      else if (html === "<div> <b></b></div>") first = mk("div", tx(" "), mk("b"));
      else if (html === "<div><section></section></div>") first = mk("div", mk("section"));
      else if (html === "<div></div>") first = mk("div");
      else if (html === "<span> </span>") first = mk("span", tx(" "));
      this.content = { firstChild: first };
    }
    setAttribute(k, v) { this.attrs.set(k, v); }
    removeAttribute(k) { this.attrs.delete(k); }
    addEventListener(n, fn) { this.listeners.set(n, fn); }
    removeEventListener(n, fn) { if (this.listeners.get(n) === fn) this.listeners.delete(n); }
    set textContent(v) { this.childNodes = []; this.nodeValue = v; }
  }
  const el = (tag, ...kids) => { const n = new ANode(tag); for (const k of kids) n.appendChild(k); return n; };
  const tx = (s) => new ANode("#text", 3, s);
  const mkEnc = () => {
    const ops = []; let arena = ""; let count = 0;
    const u8 = (v) => ops.push(v & 255);
    const u32 = (v) => { u8(v); u8(v >> 8); u8(v >> 16); u8(v >> 24); };
    const v32 = (v) => { while (v >= 128) { u8((v & 127) | 128); v >>>= 7; } u8(v); };
    const str = (s) => { const off = arena.length; arena += s; v32(off); v32(s.length); };
    const defTpl = (id, html, leaf, paths) => {
      count++; u8(33); u32(id); str(html);
      count++; u8(35); u32(id); u8(leaf ? 1 : 0); u32(paths.length);
      for (const p of paths) { u8(p.length); for (const x of p) v32(x); }
    };
    const slots = (code, id, attach, base, texts = [], binds = []) => {
      count++; u8(code); u32(id); u32(attach); u32(base);
      u8(texts.length); for (const [o, s] of texts) { u8(o); str(s); }
      u8(binds.length); for (const [o, ev, sl] of binds) { u8(o); u8(ev); u32(sl); }
    };
    return {
      u8, u32, str, defTpl, slots, op(c) { count++; u8(c); },
      done(epoch = 1) {
        const sb = te.encode(arena);
        const out = new Uint8Array(24 + ops.length + sb.length);
        const dv = new DataView(out.buffer);
        dv.setUint32(0, 0x504f5742, true); dv.setUint16(4, 4, true); dv.setUint16(6, 1, true);
        dv.setUint32(8, epoch, true); dv.setUint32(12, count, true);
        dv.setUint32(16, ops.length, true); dv.setUint32(20, sb.length, true);
        out.set(ops, 24); out.set(sb, 24 + ops.length);
        return out;
      },
    };
  };
  const origDoc = globalThis.document;
  const origWarn = console.warn;
  globalThis.document = {
    createElement: (t) => new ANode(t, 1),
    createTextNode: (s) => new ANode("#text", 3, s),
    createDocumentFragment: () => new ANode("#frag", 11),
  };
  const warns = [];
  console.warn = (...a) => warns.push(a.join(" "));
  const runAdopt = (root, adoptPatch, remountPatch, onEvent) => {
    let remounted = false;
    const rt = {
      wasmBytes: 0,
      call(op, _id, input) {
        if (op === 6) return adoptPatch;
        if (op === 3) { remounted = true; assert.equal(input[0], 1); return remountPatch; }
        if (op === 2 && onEvent) return onEvent(input);
        return new Uint8Array(0);
      },
    };
    const inst = mountIsland(root, rt, 1, "s");
    return { inst, remounted };
  };
  try {
    // 11a. Basic in-place adoption preserves DOM node identity, binds events, and updates text.
    {
      const ssrTxt = tx("5");
      const ssrBtn = el("button", ssrTxt);
      const root = el("div", ssrBtn);
      const e = mkEnc();
      e.defTpl(1, "<button> </button>", true, [[0]]);
      e.slots(39, 1, 1, 10, [[1, "5"]], [[0, 1, 7]]);
      const upd = mkEnc(); upd.op(7); upd.u32(11); upd.str("6");
      const seen = [];
      const { inst, remounted } = runAdopt(root, e.done(1), new Uint8Array(0), (inp) => {
        const dv = new DataView(inp.buffer, inp.byteOffset, inp.byteLength);
        seen.push(Number(dv.getBigUint64(6, true)));
        return upd.done(2);
      });
      assert.equal(remounted, false);
      assert.equal(root.childNodes[0], ssrBtn);
      assert.equal(ssrBtn.childNodes[0], ssrTxt);
      root.listeners.get("click")({ target: ssrBtn, button: 0, clientX: 0, clientY: 0, preventDefault() {}, stopPropagation() {} });
      assert.deepEqual(seen, [7]);
      assert.equal(ssrTxt.nodeValue, "6");
      inst.unmount();
    }

    // 11b. Implicit <tbody>: both inside-template and <tr> rows adopted into <table> ChildSlot.
    {
      const tdTxt = tx("cell");
      const ssrTable = el("table", el("tbody", el("tr", el("td", tdTxt))));
      const root = el("div", ssrTable);
      const e = mkEnc();
      e.defTpl(1, "<table><tr><td> </td></tr></table>", true, [[0, 0, 0]]);
      e.slots(39, 1, 1, 1, [[1, "cell"]]);
      const { inst, remounted } = runAdopt(root, e.done(1), new Uint8Array(0));
      assert.equal(remounted, false);
      assert.equal(root.childNodes[0], ssrTable);
      assert.equal(tdTxt.__bh, 2);
      inst.unmount();
    }
    {
      const r1 = el("tr", el("td", tx("a")));
      const r2 = el("tr", el("td", tx("b")));
      const ssrTable = el("table", el("tbody", r1, r2));
      const root = el("div", ssrTable);
      const e = mkEnc();
      e.defTpl(1, "<table></table>", false, []);
      e.defTpl(2, "<tr><td> </td></tr>", true, [[0, 0]]);
      e.slots(39, 1, 1, 1);
      e.slots(39, 2, 2, 10, [[1, "a"]]);
      e.slots(39, 2, 2, 20, [[1, "b"]]);
      const { inst, remounted } = runAdopt(root, e.done(1), new Uint8Array(0));
      assert.equal(remounted, false);
      assert.equal(r1.__bh, 10);
      assert.equal(r2.__bh, 20);
      inst.unmount();
    }

    // 11c. <pre>, <textarea>, <listing> stripped leading newline (including lone "\n").
    for (const tag of ["pre", "textarea", "listing"]) {
      const ssrEl = el(tag, tx("hi")); // browser stripped leading '\n'
      const root = el("div", ssrEl);
      const e = mkEnc();
      e.defTpl(1, `<${tag}> </${tag}>`, true, [[0]]);
      e.slots(39, 1, 1, 1, [[1, "\nhi"]]);
      const { inst, remounted } = runAdopt(root, e.done(1), new Uint8Array(0));
      assert.equal(remounted, false, tag);
      assert.equal(root.childNodes[0], ssrEl);
      assert.equal(ssrEl.childNodes[0].nodeValue, "\nhi");
      inst.unmount();
    }
    {
      const ssrPre = el("pre"); // lone "\n" stripped to empty element
      const root = el("div", ssrPre);
      const e = mkEnc();
      e.defTpl(1, "<pre> </pre>", true, [[0]]);
      e.slots(39, 1, 1, 1, [[1, "\n"]]);
      const { inst, remounted } = runAdopt(root, e.done(1), new Uint8Array(0));
      assert.equal(remounted, false);
      assert.equal(ssrPre.childNodes[0].nodeValue, "\n");
      inst.unmount();
    }

    // 11d. Empty and adjacent text slots via UTF-16 splitText (including surrogate pairs).
    for (const [ssr, a, b] of [["😀ok", "😀", "ok"], ["world", "", "world"], ["hello", "hello", ""], ["", "", ""]]) {
      const ssrDiv = ssr ? el("div", tx(ssr)) : el("div");
      const root = el("div", ssrDiv);
      const e = mkEnc();
      e.defTpl(1, "<div>  </div>", true, [[0], [1]]);
      e.slots(39, 1, 1, 1, [[1, a], [2, b]]);
      const { inst, remounted } = runAdopt(root, e.done(1), new Uint8Array(0));
      assert.equal(remounted, false, `${a}|${b}`);
      assert.equal(ssrDiv.childNodes.length, 2);
      assert.equal(ssrDiv.childNodes[0].nodeValue, a);
      assert.equal(ssrDiv.childNodes[1].nodeValue, b);
      assert.equal(ssrDiv.childNodes[0].__bh, 2);
      assert.equal(ssrDiv.childNodes[1].__bh, 3);
      inst.unmount();
    }
    {
      // Empty text slot before a sibling element inserts before <b>.
      const ssrB = el("b");
      const ssrDiv = el("div", ssrB);
      const root = el("div", ssrDiv);
      const e = mkEnc();
      e.defTpl(1, "<div> <b></b></div>", true, [[0], [1]]);
      e.slots(39, 1, 1, 1, [[1, ""]]);
      const { inst, remounted } = runAdopt(root, e.done(1), new Uint8Array(0));
      assert.equal(remounted, false);
      assert.equal(ssrDiv.childNodes[0].nodeType, 3);
      assert.equal(ssrDiv.childNodes[0].nodeValue, "");
      assert.equal(ssrDiv.childNodes[1], ssrB);
      inst.unmount();
    }

    // 11e. Mismatches (tag, text, trailing text, extra sibling, detached attach=0) cleanly remount.
    const mkRemount = () => {
      const rm = mkEnc();
      rm.op(27); // CLEAR_ROOT
      rm.defTpl(1, "<button> </button>", true, [[0]]);
      rm.slots(36, 1, 1, 1, [[1, "1"]]);
      return rm.done(2);
    };
    const mkAdoptBtn = (attach = 1) => {
      const e = mkEnc();
      e.defTpl(1, "<button> </button>", true, [[0]]);
      e.slots(39, 1, attach, 1, [[1, "1"]]);
      return e.done(1);
    };
    const badCases = [
      ["tag", el("div", el("span", tx("1"))), mkAdoptBtn(1)],
      ["text", el("div", el("button", tx("2"))), mkAdoptBtn(1)],
      ["trailing-text", el("div", el("button", tx("10"))), mkAdoptBtn(1)],
      ["extra-sibling", el("div", el("button", tx("1")), el("button", tx("2"))), mkAdoptBtn(1)],
      ["detached", el("div", el("button", tx("1"))), mkAdoptBtn(0)],
    ];
    warns.length = 0;
    for (const [label, root, patch] of badCases) {
      const { inst, remounted } = runAdopt(root, patch, mkRemount());
      assert.equal(remounted, true, label);
      assert.equal(root.childNodes.length, 1, label);
      assert.equal(root.childNodes[0].tagName, "BUTTON", label);
      assert.equal(root.childNodes[0].childNodes[0].nodeValue, "1", label);
      inst.unmount();
    }
    assert.equal(warns.length, badCases.length);

    // 11f. Generic empty/conditional ChildSlot (non-leaf template) rejects stale SSR DOM and adopts valid DOM.
    {
      const mkShellRemount = (withChild = false) => {
        const rm = mkEnc();
        rm.op(27); // CLEAR_ROOT
        rm.defTpl(1, "<div><section></section></div>", false, [[0]]);
        rm.slots(36, 1, 1, 1);
        if (withChild) {
          rm.defTpl(2, "<span> </span>", true, [[0]]);
          rm.slots(36, 2, 3, 10, [[1, "ok"]]);
        }
        return rm.done(2);
      };
      // Descendant empty ChildSlot with stale SSR child -> mismatch + clean remount.
      {
        const root = el("div", el("div", el("section", el("span", tx("stale")))));
        const e = mkEnc();
        e.defTpl(1, "<div><section></section></div>", false, [[0]]);
        e.slots(39, 1, 1, 1);
        const { inst, remounted } = runAdopt(root, e.done(1), mkShellRemount(false));
        assert.equal(remounted, true, "stale SSR inside empty descendant ChildSlot must remount");
        assert.equal(root.childNodes[0].childNodes[0].childNodes.length, 0);
        inst.unmount();
      }
      // Descendant empty ChildSlot with empty SSR -> adopts cleanly in place.
      {
        const ssrSec = el("section");
        const ssrShell = el("div", ssrSec);
        const root = el("div", ssrShell);
        const e = mkEnc();
        e.defTpl(1, "<div><section></section></div>", false, [[0]]);
        e.slots(39, 1, 1, 1);
        const { inst, remounted } = runAdopt(root, e.done(1), mkShellRemount(false));
        assert.equal(remounted, false, "empty descendant ChildSlot with empty SSR must adopt");
        assert.equal(root.childNodes[0], ssrShell);
        assert.equal(ssrShell.childNodes[0], ssrSec);
        inst.unmount();
      }
      // Descendant non-empty ChildSlot with matching child -> adopts cleanly in place.
      {
        const ssrSpan = el("span", tx("ok"));
        const ssrSec = el("section", ssrSpan);
        const ssrShell = el("div", ssrSec);
        const root = el("div", ssrShell);
        const e = mkEnc();
        e.defTpl(1, "<div><section></section></div>", false, [[0]]);
        e.defTpl(2, "<span> </span>", true, [[0]]);
        e.slots(39, 1, 1, 1);
        e.slots(39, 2, 3, 10, [[1, "ok"]]);
        const { inst, remounted } = runAdopt(root, e.done(1), mkShellRemount(true));
        assert.equal(remounted, false, "matching non-empty ChildSlot must adopt in place");
        assert.equal(root.childNodes[0], ssrShell);
        assert.equal(ssrSec.childNodes[0], ssrSpan);
        assert.equal(ssrSpan.__bh, 10);
        inst.unmount();
      }
      // Descendant non-empty ChildSlot with extra stale sibling -> mismatch + clean remount.
      {
        const root = el("div", el("div", el("section", el("span", tx("ok")), el("span", tx("stale")))));
        const e = mkEnc();
        e.defTpl(1, "<div><section></section></div>", false, [[0]]);
        e.defTpl(2, "<span> </span>", true, [[0]]);
        e.slots(39, 1, 1, 1);
        e.slots(39, 2, 3, 10, [[1, "ok"]]);
        const { inst, remounted } = runAdopt(root, e.done(1), mkShellRemount(true));
        assert.equal(remounted, true, "extra stale child in non-empty ChildSlot must remount");
        assert.equal(root.childNodes[0].childNodes[0].childNodes.length, 1);
        inst.unmount();
      }
      // Root empty ChildSlot with stale SSR child -> mismatch + clean remount.
      {
        const root = el("div", el("div", el("span", tx("stale"))));
        const e = mkEnc();
        e.defTpl(1, "<div></div>", false, []);
        e.slots(39, 1, 1, 1);
        const rm = mkEnc();
        rm.op(27);
        rm.defTpl(1, "<div></div>", false, []);
        rm.slots(36, 1, 1, 1);
        const { inst, remounted } = runAdopt(root, e.done(1), rm.done(2));
        assert.equal(remounted, true, "stale SSR inside empty root ChildSlot must remount");
        assert.equal(root.childNodes[0].childNodes.length, 0);
        inst.unmount();
      }
      // Root empty <table> ChildSlot with stale implicit <tbody><tr> -> mismatch + clean remount.
      {
        const root = el("div", el("table", el("tbody", el("tr", el("td", tx("stale"))))));
        const e = mkEnc();
        e.defTpl(1, "<table></table>", false, []);
        e.slots(39, 1, 1, 1);
        const rm = mkEnc();
        rm.op(27);
        rm.defTpl(1, "<table></table>", false, []);
        rm.slots(36, 1, 1, 1);
        const { inst, remounted } = runAdopt(root, e.done(1), rm.done(2));
        assert.equal(remounted, true, "stale implicit <tbody> inside empty <table> ChildSlot must remount");
        assert.equal(root.childNodes[0].childNodes.length, 0);
        inst.unmount();
      }
      // <table> ChildSlot with implicit <tbody> plus extra trailing <tfoot> -> mismatch.
      {
        const root = el("div", el("table", el("tbody", el("tr", el("td", tx("a")))), el("tfoot")));
        const e = mkEnc();
        e.defTpl(1, "<table></table>", false, []);
        e.defTpl(2, "<tr><td> </td></tr>", true, [[0, 0]]);
        e.slots(39, 1, 1, 1);
        e.slots(39, 2, 2, 10, [[1, "a"]]);
        const rm = mkEnc();
        rm.op(27);
        rm.defTpl(1, "<table></table>", false, []);
        rm.defTpl(2, "<tr><td> </td></tr>", true, [[0, 0]]);
        rm.slots(36, 1, 1, 1);
        rm.slots(36, 2, 2, 10, [[1, "a"]]);
        const { inst, remounted } = runAdopt(root, e.done(1), rm.done(2));
        assert.equal(remounted, true, "extra sibling after implicit <tbody> must remount");
        inst.unmount();
      }
    }
  } finally {
    globalThis.document = origDoc;
    console.warn = origWarn;
  }
}

// 12. blood-core: HOST_OPEN encodes real Env host facts and a fresh 128-bit random seed per mount.
{
  const origWin = globalThis.window;
  const origLoc = globalThis.location;
  globalThis.window = {
    __bwTrace: false,
    dispatchEvent() {},
    addEventListener() {},
    removeEventListener() {},
    matchMedia: (q) => ({ matches: q.includes("dark") ? false : false }),
  };
  globalThis.location = { origin: "https://example.test", pathname: "/docs", search: "?v=4", hash: "#env" };
  const td = new TextDecoder();
  const parseOpen = (buf) => {
    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let p = 0;
    const rStr = () => { const n = dv.getUint32(p, true); p += 4; const s = td.decode(buf.subarray(p, p + n)); p += n; return s; };
    const name = rStr();
    const reduced = buf[p++];
    const pLen = dv.getUint32(p, true); p += 4 + pLen;
    const nowMs = dv.getBigUint64(p, true); p += 8;
    const dark = buf[p++];
    const path = rStr(), query = rStr(), hash = rStr();
    const seedHi = dv.getBigUint64(p, true); p += 8;
    const seedLo = dv.getBigUint64(p, true); p += 8;
    return { name, reduced, nowMs, dark, path, query, hash, seedHi, seedLo };
  };
  try {
    const opens = [];
    const mkRoot = () => ({ childNodes: [], setAttribute() {}, removeAttribute() {}, addEventListener() {}, removeEventListener() {} });
    const rt = {
      wasmBytes: 0,
      call(op, _id, input) { if (op === 1) opens.push(input.slice()); return new Uint8Array(0); },
    };
    const t0 = BigInt(Date.now());
    const i1 = mountIsland(mkRoot(), rt, 1, "a");
    const i2 = mountIsland(mkRoot(), rt, 2, "a");
    const o1 = parseOpen(opens[0]);
    const o2 = parseOpen(opens[1]);
    assert.equal(o1.dark, 0);
    assert.equal(o1.path, "/docs");
    assert.equal(o1.query, "?v=4");
    assert.equal(o1.hash, "#env");
    assert.ok(o1.nowMs >= t0);
    assert.ok(o1.seedHi !== 0n || o1.seedLo !== 0n);
    assert.ok(o1.seedHi !== o2.seedHi || o1.seedLo !== o2.seedLo, "each mount gets a fresh 128-bit seed");
    i1.unmount();
    i2.unmount();
  } finally {
    globalThis.window = origWin;
    globalThis.location = origLoc;
  }
}

// 12. blood-net: Response.headers (lowercased + bounded) and Request timeout -> ok=3 (NetError.Timeout).
{
  const origFetch = globalThis.fetch;
  const origSet = globalThis.setTimeout;
  const origClr = globalThis.clearTimeout;
  let nextTid = 1;
  const timers = new Map();
  globalThis.setTimeout = (fn, ms) => { const id = nextTid++; timers.set(id, { fn, ms }); return id; };
  globalThis.clearTimeout = (id) => { timers.delete(id); };
  try {
    const replies = [];
    const net = createNet({
      isMounted: () => true,
      isCurrentGen: () => true,
      sendFetch: (id, ok, status, _body, headers) => replies.push({ id, ok, status, headers }),
    }, () => {});

    // 12a. Headers lowercased & capped at 64 entries / 16 KiB.
    const many = new Map();
    many.set("ETag", '"abc"');
    many.set("X-Huge", "z".repeat(20000)); // skipped (> 16 KiB)
    for (let i = 0; i < 80; i++) many.set(`X-H-${i}`, "1");
    globalThis.fetch = async () => ({
      status: 200,
      headers: { forEach(cb) { for (const [k, v] of many) cb(v, k); } },
      arrayBuffer: async () => new ArrayBuffer(0),
    });
    await net.runFetch(1n, "GET", "/h", "", new Uint8Array(0), [], 5000);
    assert.equal(timers.size, 0, "timeout timer cleared after resolve");
    assert.equal(replies[0].ok, 1);
    assert.equal(replies[0].headers.length, 64);
    assert.deepEqual(replies[0].headers[0], ["etag", '"abc"']);
    assert.equal(replies[0].headers.some(([k]) => k === "x-huge"), false);

    // 12b. Timeout via setFetchTimeout (OP_CMD_FETCH_TIMEOUT path) emits ok=3 (not silent abort).
    let rejectPending;
    globalThis.fetch = (_url, init) => new Promise((_res, rej) => {
      rejectPending = rej;
      init.signal.addEventListener("abort", () => {
        const err = new Error("aborted"); err.name = "AbortError"; rej(err);
      });
    });
    const pSlow = net.runFetch(2n, "GET", "/slow", "", new Uint8Array(0), []);
    net.setFetchTimeout(2n, 1500);
    assert.equal(timers.size, 1);
    const [[tid, job]] = [...timers.entries()];
    assert.equal(job.ms, 1500);
    timers.delete(tid);
    job.fn();
    await pSlow;
    assert.deepEqual(replies[1], { id: 2n, ok: 3, status: 0, headers: undefined });
    assert.equal(timers.size, 0);

    // 12c. Explicit abortFetch clears timeout timer and does NOT emit ok=3.
    const pAbort = net.runFetch(3n, "GET", "/abort", "", new Uint8Array(0), [], 2000);
    assert.equal(timers.size, 1);
    net.abortFetch(3n);
    assert.equal(timers.size, 0);
    await pAbort;
    assert.equal(replies.length, 2);
    void rejectPending;
  } finally {
    globalThis.fetch = origFetch;
    globalThis.setTimeout = origSet;
    globalThis.clearTimeout = origClr;
  }
}

// 13. blood-net: setVisibleSub and setOnlineSub deliver state and clean up on stopSubs.
{
  const origWin = globalThis.window;
  const origDoc = globalThis.document;
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const winL = new Map();
  const docL = new Map();
  const doc = {
    visibilityState: "visible",
    addEventListener(n, fn) { docL.set(n, fn); },
    removeEventListener(n, fn) { if (docL.get(n) === fn) docL.delete(n); },
  };
  const nav = { onLine: true };
  globalThis.window = {
    __bwTrace: false, dispatchEvent() {},
    addEventListener(n, fn) { winL.set(n, fn); },
    removeEventListener(n, fn) { if (winL.get(n) === fn) winL.delete(n); },
  };
  globalThis.document = doc;
  Object.defineProperty(globalThis, "navigator", { value: nav, configurable: true });
  try {
    const vis = [], onl = [];
    const net = createNet({
      isCurrentGen: () => true,
      sendVisible: (v) => vis.push(v),
      sendOnline: (v) => onl.push(v),
    }, () => {});
    net.setVisibleSub(true);
    net.setOnlineSub(true);
    assert.equal(docL.has("visibilitychange"), true);
    assert.equal(winL.has("online") && winL.has("offline"), true);

    doc.visibilityState = "hidden"; docL.get("visibilitychange")();
    doc.visibilityState = "visible"; docL.get("visibilitychange")();
    nav.onLine = false; winL.get("offline")();
    nav.onLine = true; winL.get("online")();
    assert.deepEqual(vis, [false, true]);
    assert.deepEqual(onl, [false, true]);

    net.stopSubs();
    assert.equal(docL.size, 0);
    assert.equal(winL.size, 0);
  } finally {
    globalThis.window = origWin;
    globalThis.document = origDoc;
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav);
    else delete globalThis.navigator;
  }
}

// 14. blood-boot: honors eager (parallel), idle, visible, interact, and manual boot modes.
{
  const { bootAll } = await import("./blood-boot.js");
  const origRIC = globalThis.requestIdleCallback;
  const origIO = globalThis.IntersectionObserver;
  const idleCbs = [];
  const ioList = [];
  globalThis.requestIdleCallback = (fn) => idleCbs.push(fn);
  globalThis.IntersectionObserver = class {
    constructor(cb) { this.cb = cb; this.disconnected = false; ioList.push(this); }
    observe(el) { this.el = el; }
    disconnect() { this.disconnected = true; }
  };
  const mk = (id, mode) => {
    const listeners = new Map();
    return {
      id,
      listeners,
      getAttribute(k) { return k === "data-bw-boot" ? mode : (k === "data-bw-island" ? id : null); },
      addEventListener(n, fn) { listeners.set(n, fn); },
      removeEventListener(n, fn) { if (listeners.get(n) === fn) listeners.delete(n); },
    };
  };
  try {
    const e1 = mk("e1", "eager"), e2 = mk("e2", "eager");
    const rIdle = mk("idle", "idle"), rVis = mk("vis", "visible");
    const rInt = mk("int", "interact"), rMan = mk("man", "manual");
    const started = [];
    const resolvers = {};
    const start = (root) => {
      started.push(root.id);
      return new Promise((res) => { resolvers[root.id] = res; });
    };
    const allP = bootAll({ querySelectorAll: () => [e1, e2, rIdle, rVis, rInt, rMan] }, start);
    // Both eager islands started in parallel before either resolved!
    assert.deepEqual(started, ["e1", "e2"]);
    resolvers.e1(); resolvers.e2();
    await allP;

    // Idle fires on requestIdleCallback.
    assert.equal(idleCbs.length, 1);
    idleCbs[0]();
    assert.deepEqual(started, ["e1", "e2", "idle"]);

    // Visible waits for isIntersecting, then disconnects.
    assert.equal(ioList.length, 1);
    ioList[0].cb([{ isIntersecting: false }]);
    assert.equal(started.length, 3);
    ioList[0].cb([{ isIntersecting: true }]);
    assert.equal(ioList[0].disconnected, true);
    assert.deepEqual(started, ["e1", "e2", "idle", "vis"]);

    // Interact starts once, keeps focusin/click/submit capture while booting, and removes all 5 on settle.
    assert.equal(rInt.listeners.size, 5);
    rInt.listeners.get("focusin")();
    assert.equal(rInt.listeners.has("pointerenter"), false);
    assert.equal(rInt.listeners.has("input"), false);
    assert.deepEqual(started, ["e1", "e2", "idle", "vis", "int"]);
    resolvers.int();
    await Promise.resolve();
    assert.equal(rInt.listeners.size, 0);

    // Manual never auto-starts.
    assert.equal(started.includes("man"), false);
  } finally {
    if (origRIC === undefined) delete globalThis.requestIdleCallback;
    else globalThis.requestIdleCallback = origRIC;
    if (origIO === undefined) delete globalThis.IntersectionObserver;
    else globalThis.IntersectionObserver = origIO;
  }
}

// 15. blood-core: delegated hover (pointerover/pointerout) ignores internal descendant transitions.
{
  const origDoc = globalThis.document;
  const te = new TextEncoder();
  const encPatch = (epoch, opsFn) => {
    const body = [];
    const strs = [];
    let u16 = 0, count = 0;
    const u8 = (v) => body.push(v & 255);
    const u16le = (v) => { u8(v); u8(v >> 8); };
    const u32le = (v) => { u8(v); u8(v >> 8); u8(v >> 16); u8(v >> 24); };
    const u64le = (v) => { const b = BigInt(v); for (let i = 0; i < 8; i++) u8(Number((b >> BigInt(i * 8)) & 255n)); };
    const v32 = (v) => { while (v >= 128) { u8((v & 127) | 128); v >>>= 7; } u8(v); };
    const sref = (s) => {
      if (!s) { u8(0); u8(0); return; }
      const b = te.encode(s);
      const off = u16;
      for (const x of b) strs.push(x);
      u16 += s.length;
      v32(off); v32(s.length);
    };
    opsFn({ u8, u16le, u32le, u64le, sref, inc: () => { count++; } });
    const out = new Uint8Array(24 + body.length + strs.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x504f5742, true);
    dv.setUint16(4, 4, true);
    dv.setUint16(6, 1, true);
    dv.setUint32(8, epoch, true);
    dv.setUint32(12, count, true);
    dv.setUint32(16, body.length, true);
    dv.setUint32(20, strs.length, true);
    out.set(body, 24);
    out.set(strs, 24 + body.length);
    return out;
  };
  const mkEl = (tag) => {
    const attrs = new Map();
    const styleMap = new Map();
    const listeners = new Map();
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      parentNode: null,
      childNodes: [],
      get firstChild() { return this.childNodes[0] || null; },
      nextSibling: null,
      listeners,
      style: {
        getPropertyValue: (k) => styleMap.get(k) ?? "",
        setProperty: (k, v) => { styleMap.set(k, v); },
        removeProperty: (k) => { styleMap.delete(k); },
      },
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => { attrs.set(k, String(v)); },
      removeAttribute: (k) => { attrs.delete(k); },
      appendChild(ch) {
        if (this.childNodes.length) this.childNodes[this.childNodes.length - 1].nextSibling = ch;
        ch.parentNode = this;
        ch.nextSibling = null;
        this.childNodes.push(ch);
        return ch;
      },
      removeChild(ch) {
        const i = this.childNodes.indexOf(ch);
        if (i >= 0) this.childNodes.splice(i, 1);
        ch.parentNode = null;
      },
      contains(other) {
        let cur = other;
        while (cur) { if (cur === this) return true; cur = cur.parentNode; }
        return false;
      },
      addEventListener(n, fn) { listeners.set(n, fn); },
      removeEventListener(n, fn) { if (listeners.get(n) === fn) listeners.delete(n); },
    };
    return el;
  };
  globalThis.document = {
    createElement: (t) => mkEl(t),
    createTextNode: (s) => ({ nodeType: 3, nodeValue: s, parentNode: null, nextSibling: null }),
  };
  try {
    const root = mkEl("div");
    const outside = mkEl("div");
    const events = [];
    const mountPatch = encPatch(1, (o) => {
      // 1 = outer (enter 101, leave 102), 2 = inner (enter 201, leave 202), 3 = leaf (no handler)
      o.u8(1); o.u32le(1); o.sref("div"); o.u64le(0); o.inc();
      o.u8(1); o.u32le(2); o.sref("span"); o.u64le(0); o.inc();
      o.u8(1); o.u32le(3); o.sref("b"); o.u64le(0); o.inc();
      o.u8(4); o.u32le(0); o.u32le(1); o.inc();
      o.u8(4); o.u32le(1); o.u32le(2); o.inc();
      o.u8(4); o.u32le(2); o.u32le(3); o.inc();
      o.u8(12); o.u32le(1); o.u16le(2);
      o.u8(6); o.u8(0); o.u64le(101);
      o.u8(7); o.u8(0); o.u64le(102);
      o.inc();
      o.u8(12); o.u32le(2); o.u16le(2);
      o.u8(6); o.u8(0); o.u64le(201);
      o.u8(7); o.u8(0); o.u64le(202);
      o.inc();
    });
    const rt = {
      wasmBytes: 0,
      call(op, _id, input) {
        if (op === 3) return mountPatch;
        if (op === 2) {
          const dv = new DataView(input.buffer, input.byteOffset, input.byteLength);
          events.push([input[5], dv.getBigUint64(6, true)]);
        }
        return new Uint8Array(0);
      },
    };
    const inst = mountIsland(root, rt, 1, "hover");
    const outer = root.childNodes[0];
    const inner = outer.childNodes[0];
    const leaf = inner.childNodes[0];
    const over = root.listeners.get("pointerover");
    const out = root.listeners.get("pointerout");
    assert.equal(typeof over, "function");
    assert.equal(typeof out, "function");

    // Outside -> leaf: both inner and outer enter.
    over({ target: leaf, relatedTarget: outside, clientX: 5, clientY: 6 });
    assert.deepEqual(events, [[6, 201n], [6, 101n]]);
    events.length = 0;

    // leaf -> inner (internal to both): neither fires.
    out({ target: leaf, relatedTarget: inner });
    over({ target: inner, relatedTarget: leaf });
    assert.deepEqual(events, []);

    // inner -> outer: inner leaves, outer stays hovered.
    out({ target: inner, relatedTarget: outer });
    over({ target: outer, relatedTarget: inner });
    assert.deepEqual(events, [[7, 202n]]);
    events.length = 0;

    // outer -> null (left viewport): outer leaves.
    out({ target: outer, relatedTarget: null });
    assert.deepEqual(events, [[7, 102n]]);

    inst.unmount();
    assert.equal(root.listeners.size, 0);

    // 16. OP_SET_PATH (45) set/clear/restore_initial + rAF idle stop & lastTs reset on wake.
    const origRaf = globalThis.requestAnimationFrame;
    const origCaf = globalThis.cancelAnimationFrame;
    let nextRaf = 1;
    const rafs = new Map();
    globalThis.requestAnimationFrame = (fn) => { const id = nextRaf++; rafs.set(id, fn); return id; };
    globalThis.cancelAnimationFrame = (id) => { rafs.delete(id); };
    try {
      const root2 = mkEl("div");
      const seenDts = [];
      let frameNo = 0;
      const pMount = encPatch(1, (o) => {
        o.u8(1); o.u32le(1); o.sref("path"); o.u64le(0); o.inc();
        o.u8(8); o.u32le(1); o.sref("d"); o.sref("M1 1Z"); o.inc();
        o.u8(1); o.u32le(2); o.sref("path"); o.u64le(0); o.inc(); // no initial d
        o.u8(2); o.u32le(3); o.sref("0"); o.inc();
        o.u8(4); o.u32le(0); o.u32le(1); o.inc();
        o.u8(4); o.u32le(0); o.u32le(2); o.inc();
        o.u8(4); o.u32le(0); o.u32le(3); o.inc();
        o.u8(12); o.u32le(1); o.u16le(1); o.u8(1); o.u8(0); o.u64le(55); o.inc();
        o.u8(17); o.u8(1); o.inc(); // NEED_FRAME(true)
      });
      const pF1 = encPatch(1, (o) => {
        o.u8(45); o.u32le(1); o.u8(0); o.sref("M0 0L9 9Z"); o.inc();
        o.u8(45); o.u32le(2); o.u8(0); o.sref("M2 2Z"); o.inc();
        o.u8(15); o.u32le(1); o.sref("opacity"); o.sref("0.500"); o.inc();
        o.u8(7); o.u32le(3); o.sref("1"); o.inc();
        o.u8(17); o.u8(1); o.inc();
      });
      const pF2 = encPatch(1, (o) => {
        o.u8(45); o.u32le(1); o.u8(1); o.inc(); // clear
        o.u8(17); o.u8(1); o.inc();
      });
      const pF3 = encPatch(1, (o) => {
        o.u8(45); o.u32le(1); o.u8(2); o.inc(); // restore_initial -> "M1 1Z"
        o.u8(45); o.u32le(2); o.u8(2); o.inc(); // restore_initial -> removed (null)
        o.u8(17); o.u8(0); o.inc(); // NEED_FRAME(false) -> stop rAF
      });
      const pWake = encPatch(1, (o) => { o.u8(17); o.u8(1); o.inc(); });
      const pF4 = encPatch(1, (o) => { o.u8(17); o.u8(0); o.inc(); });
      const rt2 = {
        wasmBytes: 0,
        call(op, _id, input) {
          if (op === 3) return pMount;
          if (op === 2) return pWake;
          if (op === 4) {
            seenDts.push(new DataView(input.buffer, input.byteOffset, input.byteLength).getFloat32(0, true));
            frameNo++;
            return [null, pF1, pF2, pF3, pF4][frameNo] || new Uint8Array(0);
          }
          return new Uint8Array(0);
        },
      };
      const inst2 = mountIsland(root2, rt2, 2, "path");
      await preloadFeatures("motion");
      for (let i = 0; i < 200 && rafs.size === 0; i++) await new Promise((r) => setTimeout(r, 10));
      const stepRaf = (ts) => {
        assert.equal(rafs.size, 1);
        const [[id, fn]] = [...rafs.entries()];
        rafs.delete(id);
        fn(ts);
      };
      const path1 = root2.childNodes[0];
      const path2 = root2.childNodes[1];
      const txt = root2.childNodes[2];

      stepRaf(100);
      assert.equal(path1.getAttribute("d"), "M0 0L9 9Z");
      assert.equal(path2.getAttribute("d"), "M2 2Z");
      assert.equal(path1.style.getPropertyValue("opacity"), "0.500");
      assert.equal(txt.nodeValue, "1");

      stepRaf(108);
      assert.equal(path1.getAttribute("d"), "");
      assert.ok(Math.abs(seenDts[1] - 0.008) < 1e-4);

      stepRaf(116);
      assert.equal(path1.getAttribute("d"), "M1 1Z");
      assert.equal(path2.getAttribute("d"), null);
      assert.equal(rafs.size, 0, "rAF stops cleanly when NEED_FRAME(false) arrives");

      // Wake 5 seconds later: lastTs must have been reset so dt is 0.016, not 0.064.
      root2.listeners.get("click")({ target: path1 });
      stepRaf(5116);
      assert.ok(Math.abs(seenDts[3] - 0.016) < 1e-4, `expected 0.016, got ${seenDts[3]}`);
      assert.equal(rafs.size, 0);
      inst2.unmount();
    } finally {
      if (origRaf === undefined) delete globalThis.requestAnimationFrame;
      else globalThis.requestAnimationFrame = origRaf;
      if (origCaf === undefined) delete globalThis.cancelAnimationFrame;
      else globalThis.cancelAnimationFrame = origCaf;
    }
  } finally {
    globalThis.document = origDoc;
  }
}

// 17. Slim production boot bundles: blood-boot-prod.min.js and blood-boot-slots-pure.min.js.
{
  const { existsSync, readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { dirname, join } = await import("node:path");
  const dir = dirname(fileURLToPath(import.meta.url));
  const prodCode = readFileSync(join(dir, "blood-boot-prod.min.js"), "utf8");
  const pureCode = readFileSync(join(dir, "blood-boot-slots-pure.min.js"), "utf8");

  for (const tok of ["integer_overflow", "bw:trace", "hmr-swap", "data-bw-dev", "no-store", "restoreMeta", "case 28:"]) {
    assert.equal(prodCode.includes(tok), false, `prod bundle must strip ${tok}`);
    assert.equal(pureCode.includes(tok), false, `slots-pure bundle must strip ${tok}`);
  }
  assert.equal(prodCode.includes("./blood-motion.min.js"), true);
  assert.equal(prodCode.includes("./blood-net.min.js"), true);
  assert.equal(prodCode.includes("__bwReplayed"), true, "prod bundle must keep interact replay");
  assert.equal(prodCode.includes("data-bw-key"), true, "prod bundle must keep data-bw-key wake");
  for (const tok of ["BWAU", "BWGL", "BWC2", "applyAudio", "stopAudio", "applyGpu", "applyCanvas2d", "rejected cap URL", "failed to load cap"]) {
    assert.equal(prodCode.includes(tok), false, `prod bundle must not inline/retain ${tok}`);
  }
  assert.equal(prodCode.includes("data-bw-cap-"), true, "prod bundle must keep lazy CMD_CAP loader");
  for (const tok of [
    "blood-motion", "blood-net", "canvas2d", "sendFetch", "createMotion", "createNet",
    "data-bw-cap-", "bw-cap-", "__bw_caps", "BWAU", "BWGL", "BWC2", "stopAudio", "?.stop",
    "__bwReplayed", "__bwRestoredFocus", "data-bw-key", "defaultValue", "defaultChecked", "defaultSelected",
    "setSelectionRange", "preventScroll", "input,textarea,select",
    "data-bw-feat", "pointerdown", "pointerover", "relatedTarget", "postCmds", "case 1:",
  ]) {
    assert.equal(pureCode.includes(tok), false, `slots-pure bundle must strip ${tok}`);
  }

  // Minimal DOM + HTML parser sufficient for counter / slots-counter mount, adopt, and clicks.
  class SNode {
    constructor(tag, nodeType = 1, text = "") {
      this.tagName = tag ? tag.toUpperCase() : "";
      this.nodeType = nodeType;
      this.nodeValue = text;
      this.childNodes = [];
      this.parentNode = null;
      this.attrs = new Map();
      this.listeners = new Map();
      this.className = "";
      this._content = tag && tag.toLowerCase() === "template" ? new SNode("#frag", 11) : null;
    }
    get content() { return this._content; }
    get firstChild() { return this.childNodes[0] || null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 ? (this.parentNode.childNodes[i + 1] || null) : null;
    }
    set textContent(v) {
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      if (v !== "") this.appendChild(new SNode("", 3, String(v)));
    }
    set innerHTML(html) {
      const target = this._content || this;
      target.childNodes = [];
      const stack = [target];
      const re = /<\/([a-zA-Z0-9]+)>|<([a-zA-Z0-9]+)([^>]*)>|([^<]+)/g;
      let m;
      while ((m = re.exec(html))) {
        if (m[1]) {
          if (stack.length > 1) stack.pop();
        } else if (m[2]) {
          const el = new SNode(m[2], 1);
          const ar = /([a-zA-Z0-9_-]+)="([^"]*)"/g;
          let am;
          while ((am = ar.exec(m[3] || ""))) el.setAttribute(am[1], am[2]);
          stack[stack.length - 1].appendChild(el);
          stack.push(el);
        } else if (m[4]) {
          stack[stack.length - 1].appendChild(new SNode("", 3, m[4]));
        }
      }
    }
    appendChild(ch) {
      if (ch.nodeType === 11) {
        const kids = ch.childNodes.slice();
        ch.childNodes = [];
        for (const k of kids) this.appendChild(k);
        return ch;
      }
      if (ch.parentNode) ch.parentNode.removeChild(ch);
      ch.parentNode = this;
      this.childNodes.push(ch);
      return ch;
    }
    insertBefore(ch, ref) {
      if (!ref) return this.appendChild(ch);
      const i = this.childNodes.indexOf(ref);
      if (i < 0) return this.appendChild(ch);
      if (ch.parentNode) ch.parentNode.removeChild(ch);
      ch.parentNode = this;
      this.childNodes.splice(i, 0, ch);
      return ch;
    }
    removeChild(ch) {
      const i = this.childNodes.indexOf(ch);
      if (i >= 0) { this.childNodes.splice(i, 1); ch.parentNode = null; }
      return ch;
    }
    cloneNode(deep) {
      const c = new SNode(this.tagName, this.nodeType, this.nodeValue);
      c.className = this.className;
      for (const [k, v] of this.attrs) c.attrs.set(k, v);
      if (deep) for (const k of this.childNodes) c.appendChild(k.cloneNode(true));
      return c;
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    setAttribute(k, v) { this.attrs.set(k, String(v)); if (k === "class") this.className = String(v); }
    removeAttribute(k) { this.attrs.delete(k); if (k === "class") this.className = ""; }
    hasAttribute(k) { return this.attrs.has(k); }
    addEventListener(n, fn) {
      const arr = this.listeners.get(n) || [];
      arr.push(fn);
      this.listeners.set(n, arr);
    }
    removeEventListener(n, fn) {
      const arr = this.listeners.get(n) || [];
      this.listeners.set(n, arr.filter((f) => f !== fn));
    }
    dispatch(name, target) {
      for (const fn of this.listeners.get(name) || []) fn({ target, button: 0, clientX: 0, clientY: 0 });
    }
  }

  const origWin = globalThis.window;
  const origDoc = globalThis.document;
  const origFetch = globalThis.fetch;
  const origWarn = console.warn;
  const warns = [];
  const wasmMap = new Map();
  const slotsWasm = join(dir, "..", "target", "slots-counter.wasm");
  const counterWasm = join(dir, "..", "target", "counter.wasm");
  if (existsSync(slotsWasm)) wasmMap.set("/slots-counter.wasm", readFileSync(slotsWasm));
  if (existsSync(counterWasm)) wasmMap.set("/counter.wasm", readFileSync(counterWasm));

  globalThis.window = { __bwTrace: true, dispatchEvent() { throw new Error("prod must not emit bw:trace"); } };
  globalThis.document = {
    readyState: "complete",
    querySelectorAll: () => [],
    createElement: (t) => new SNode(t, 1),
    createTextNode: (s) => new SNode("", 3, s),
    createDocumentFragment: () => new SNode("#frag", 11),
  };
  globalThis.fetch = async (url) => {
    const key = url.split("?")[0];
    const buf = wasmMap.get(key);
    if (!buf) return { ok: false, status: 404 };
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    return { ok: true, status: 200, headers: new Map([["content-type", "application/octet-stream"]]), arrayBuffer: async () => ab };
  };
  console.warn = (...a) => warns.push(a.join(" "));

  try {
    const prod = await import("./blood-boot-prod.min.js");
    const pure = await import("./blood-boot-slots-pure.min.js");
    assert.equal(typeof prod.bootIsland, "function");
    assert.equal(typeof pure.bootIsland, "function");

    if (wasmMap.has("/slots-counter.wasm")) {
      const mod = await WebAssembly.compile(wasmMap.get("/slots-counter.wasm"));
      assert.equal(WebAssembly.Module.imports(mod).length, 0);

      // (a) Fresh mount via OP_SPAWN_SLOTS + increment/decrement (incl. negative).
      const r1 = new SNode("div", 1);
      r1.setAttribute("data-bw-island", "slots-counter");
      r1.setAttribute("data-bw-src", "/slots-counter.wasm?fresh");
      const h1 = await pure.bootIsland(r1);
      assert.ok(h1);
      assert.equal(h1.swap, undefined);
      assert.equal(r1.getAttribute("data-bw-hydrated"), "1");
      const div1 = r1.childNodes[0];
      const [dec1, span1, inc1] = div1.childNodes;
      assert.equal(span1.childNodes[0].nodeValue, "0");
      r1.dispatch("click", inc1);
      assert.equal(span1.childNodes[0].nodeValue, "1");
      r1.dispatch("click", inc1);
      assert.equal(span1.childNodes[0].nodeValue, "2");
      r1.dispatch("click", dec1);
      r1.dispatch("click", dec1);
      r1.dispatch("click", dec1);
      assert.equal(span1.childNodes[0].nodeValue, "-1");
      h1.unmount();
      assert.equal(r1.getAttribute("data-bw-hydrated"), null);

      // (b) In-place SSR adoption via OP_ADOPT_SLOTS (39) preserves exact node identity.
      const r2 = new SNode("div", 1);
      r2.setAttribute("data-bw-island", "slots-counter");
      r2.setAttribute("data-bw-src", "/slots-counter.wasm?adopt");
      r2.innerHTML = '<div class="counter"><button class="counter__btn" aria-label="Decrement">-</button><span class="counter__val">0</span><button class="counter__btn" aria-label="Increment">+</button></div>';
      const origDiv = r2.childNodes[0];
      const [origDec, origSpan, origInc] = origDiv.childNodes;
      const origText = origSpan.childNodes[0];
      const h2 = await pure.bootIsland(r2);
      assert.ok(h2);
      assert.equal(warns.length, 0);
      assert.equal(r2.childNodes[0], origDiv);
      assert.equal(origDiv.childNodes[0], origDec);
      assert.equal(origDiv.childNodes[1], origSpan);
      assert.equal(origDiv.childNodes[2], origInc);
      assert.equal(origSpan.childNodes[0], origText);
      r2.dispatch("click", origInc);
      assert.equal(origText.nodeValue, "1");
      r2.dispatch("click", origDec);
      r2.dispatch("click", origDec);
      assert.equal(origText.nodeValue, "-1");
      h2.unmount();

      // (c) SSR mismatch cleanly falls back to remount.
      const r3 = new SNode("div", 1);
      r3.setAttribute("data-bw-island", "slots-counter");
      r3.setAttribute("data-bw-src", "/slots-counter.wasm?mismatch");
      r3.innerHTML = "<p>stale</p>";
      const h3 = await pure.bootIsland(r3);
      assert.ok(h3);
      assert.equal(warns.length, 1);
      assert.equal(r3.childNodes[0].tagName, "DIV");
      assert.equal(r3.childNodes[0].childNodes[1].childNodes[0].nodeValue, "0");
      h3.unmount();
    }

    if (wasmMap.has("/counter.wasm")) {
      const rc = new SNode("div", 1);
      rc.setAttribute("data-bw-island", "counter");
      rc.setAttribute("data-bw-src", "/counter.wasm?prod");
      const hc = await prod.bootIsland(rc);
      assert.ok(hc);
      assert.equal(hc.swap, undefined);
      assert.equal(rc.getAttribute("data-bw-hydrated"), "1");
      const [decC, spanC, incC] = rc.childNodes[0].childNodes;
      assert.equal(spanC.childNodes[0].nodeValue, "0");
      rc.dispatch("click", incC);
      assert.equal(spanC.childNodes[0].nodeValue, "1");
      rc.dispatch("click", decC);
      rc.dispatch("click", decC);
      assert.equal(spanC.childNodes[0].nodeValue, "-1");
      hc.unmount();
    }

    // (d) Roots sharing one data-bw-src (one cached Wasm instance) keep independent state, and a
    // root mounted after an unmount starts fresh (anomalyco/blood-web#137).
    for (const [boot, name] of [[pure, "slots-counter"], [prod, "slots-counter"], [prod, "counter"]]) {
      if (!wasmMap.has(`/${name}.wasm`)) continue;
      const mkShared = () => {
        const r = new SNode("div", 1);
        r.setAttribute("data-bw-island", name);
        r.setAttribute("data-bw-src", `/${name}.wasm?shared`);
        return r;
      };
      const val = (r) => r.childNodes[0]?.childNodes[1].childNodes[0].nodeValue;
      const inc = (r) => r.dispatch("click", r.childNodes[0].childNodes[2]);
      const a = mkShared(), b = mkShared();
      const [ha, hb] = await Promise.all([boot.bootIsland(a), boot.bootIsland(b)]);
      assert.deepEqual([val(a), val(b)], ["0", "0"], `${name}: both roots must render`);
      inc(b);
      assert.deepEqual([val(a), val(b)], ["0", "1"], `${name}: second root must not share state`);
      ha.unmount();
      ha.unmount();
      inc(b);
      assert.equal(val(b), "2", `${name}: unmounting one root must not affect the other`);
      const c = mkShared(), d = mkShared();
      const hc = await boot.bootIsland(c);
      const hd = await boot.bootIsland(d);
      assert.deepEqual([val(b), val(c), val(d)], ["2", "0", "0"], `${name}: later roots must start fresh`);
      inc(c);
      assert.deepEqual([val(b), val(c), val(d)], ["2", "1", "0"]);
      hb.unmount();
      hc.unmount();
      hd.unmount();
    }
  } finally {
    globalThis.window = origWin;
    globalThis.document = origDoc;
    globalThis.fetch = origFetch;
    console.warn = origWarn;
  }
}

// 18. blood-core: OP_CMD_LOAD (40) enforces URL safety and OP_CMD_RELOAD (41) calls location.reload.
{
  const te = new TextEncoder();
  const mkFrame = (build) => {
    const ops = []; let arena = ""; let count = 0;
    const u8 = (v) => ops.push(v & 255);
    const v32 = (v) => { while (v >= 128) { u8((v & 127) | 128); v >>>= 7; } u8(v); };
    const str = (s) => { const off = arena.length; arena += s; v32(off); v32(s.length); };
    build({ op(c) { count++; u8(c); }, str });
    const sb = te.encode(arena);
    const out = new Uint8Array(24 + ops.length + sb.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x504f5742, true);
    dv.setUint16(4, 4, true);
    dv.setUint16(6, 1, true);
    dv.setUint32(8, 1, true);
    dv.setUint32(12, count, true);
    dv.setUint32(16, ops.length, true);
    dv.setUint32(20, sb.length, true);
    out.set(ops, 24);
    out.set(sb, 24 + ops.length);
    return out;
  };
  const safeUrls = [
    "/", "/items/1?a=2#top", "  /trimmed ", "./next", "../up",
    "?page=2", "#frag", "items/42", "https://example.com/ok", "HTTP://127.0.0.1:8080/ok",
  ];
  const unsafeUrls = [
    "", "   ", "javascript:alert(1)", "JaVaScRiPt:alert(1)", "  javascript:alert(1)",
    "java\tscript:alert(1)", "java\nscript:alert(1)", "\x00/ok", "/ok\r\n", "/ok\x7f",
    "data:text/html,<script>", "vbscript:msgbox(1)", "blob:https://example.com/1",
    "file:///etc/passwd", "mailto:a@example.com", "tel:+15550100", "http ://example.com",
    "//evil.example/x", "/\\evil.example/x", "\\\\evil.example/x", "\\evil.example",
  ];
  const patch = mkFrame((e) => {
    for (const u of safeUrls) { e.op(40); e.str(u); }
    for (const u of unsafeUrls) { e.op(40); e.str(u); }
    e.op(41);
    e.op(41);
  });
  const origLoc = globalThis.location;
  const assigned = [];
  let reloads = 0;
  globalThis.location = {
    pathname: "/", search: "", hash: "",
    assign(u) { assigned.push(u); },
    reload() { reloads++; },
  };
  try {
    const root = {
      childNodes: [],
      attrs: new Map(),
      setAttribute(k, v) { this.attrs.set(k, v); },
      removeAttribute(k) { this.attrs.delete(k); },
      addEventListener() {},
      removeEventListener() {},
    };
    const rt = {
      wasmBytes: 0,
      call(op) { return op === 3 ? patch : new Uint8Array(0); },
    };
    mountIsland(root, rt, 1, "nav", new Uint8Array(0));
    assert.deepEqual(assigned, safeUrls.map((u) => u.trim()));
    assert.equal(reloads, 2);
  } finally {
    if (origLoc === undefined) delete globalThis.location;
    else globalThis.location = origLoc;
  }
}

// 19. blood-boot: .Interact replays waking/in-flight click & focusin safely without double-firing.
{
  const { scheduleBoot } = await import("./blood-boot.js");
  class Node {
    constructor(tag, attrs = {}) {
      this.tagName = tag.toUpperCase();
      this.attrs = new Map(Object.entries(attrs));
      this.childNodes = [];
      this.parentNode = null;
      this.isConnected = true;
      this.listeners = new Map();
      this.form = null;
    }
    appendChild(c) { c.parentNode = this; this.childNodes.push(c); return c; }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    removeAttribute(k) { this.attrs.delete(k); }
    addEventListener(n, fn) {
      let set = this.listeners.get(n);
      if (!set) { set = new Set(); this.listeners.set(n, set); }
      set.add(fn);
    }
    removeEventListener(n, fn) {
      const set = this.listeners.get(n);
      if (set) { set.delete(fn); if (set.size === 0) this.listeners.delete(n); }
    }
    dispatchEvent(ev) {
      if (!ev.target) {
        try { Object.defineProperty(ev, "target", { value: this, configurable: true }); } catch {}
      }
      for (let cur = this; cur; cur = ev.bubbles ? cur.parentNode : null) {
        const set = cur.listeners.get(ev.type);
        if (set) for (const fn of [...set]) fn(ev);
      }
      return !ev.defaultPrevented;
    }
  }
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const mkClick = (extra = {}) => {
    const ev = {
      type: "click", bubbles: true, cancelable: true,
      button: 0, clientX: 12, clientY: 34, defaultPrevented: false,
      metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
      preventDefault() { this.defaultPrevented = true; },
      ...extra,
    };
    return ev;
  };
  const mkDeferred = () => {
    let resolve, reject;
    const p = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { p, resolve, reject };
  };

  // 16a. Click wakes island and replays once on adopted target with coordinates + __bwReplayed flag.
  {
    const root = new Node("div", { "data-bw-boot": "interact" });
    const btn = root.appendChild(new Node("button"));
    const d = mkDeferred();
    const seen = [];
    let starts = 0;
    scheduleBoot(root, () => {
      starts++;
      return d.p.then(() => {
        root.setAttribute("data-bw-hydrated", "1");
        root.addEventListener("click", (e) => seen.push(e));
        return { unmount() { root.removeAttribute("data-bw-hydrated"); } };
      });
    });
    btn.dispatchEvent(mkClick({ clientX: 7, clientY: 9 }));
    assert.equal(starts, 1);
    assert.equal(seen.length, 0);
    d.resolve();
    await flush();
    assert.equal(starts, 1);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].target, btn);
    assert.equal(seen[0].__bwReplayed, true);
    assert.equal(seen[0].clientX, 7);
    assert.equal(seen[0].clientY, 9);
    // Only the hydrated island's own click listener remains.
    assert.equal(root.listeners.size, 1);
    assert.equal(root.listeners.get("click").size, 1);
  }

  // 16b. pointerenter wakes; click(s) during in-flight hydration replay once (latest target), no double-fire.
  {
    const root = new Node("div", { "data-bw-boot": "interact" });
    const b1 = root.appendChild(new Node("button"));
    const b2 = root.appendChild(new Node("button"));
    const d = mkDeferred();
    const seen = [];
    let starts = 0;
    scheduleBoot(root, () => {
      starts++;
      return d.p.then(() => {
        root.setAttribute("data-bw-hydrated", "1");
        root.addEventListener("click", (e) => seen.push(e.target));
        return { unmount() { root.removeAttribute("data-bw-hydrated"); } };
      });
    });
    root.dispatchEvent({ type: "pointerenter", bubbles: false });
    assert.equal(starts, 1);
    b1.dispatchEvent(mkClick());
    b2.dispatchEvent(mkClick());
    assert.equal(starts, 1);
    d.resolve();
    await flush();
    assert.deepEqual(seen, [b2]);
  }

  // 16c. Click arriving after data-bw-hydrated="1" (before settle microtask) is not replayed twice.
  {
    const root = new Node("div", { "data-bw-boot": "interact" });
    const btn = root.appendChild(new Node("button"));
    const d = mkDeferred();
    const seen = [];
    scheduleBoot(root, () => d.p);
    root.dispatchEvent({ type: "pointerenter", bubbles: false });
    root.setAttribute("data-bw-hydrated", "1");
    root.addEventListener("click", (e) => seen.push(!!e.__bwReplayed));
    btn.dispatchEvent(mkClick());
    d.resolve({ unmount() { root.removeAttribute("data-bw-hydrated"); } });
    await flush();
    assert.deepEqual(seen, [false]);
  }

  // 16d. Replayed event never loops into another boot.
  {
    const root = new Node("div", { "data-bw-boot": "interact" });
    const btn = root.appendChild(new Node("button"));
    let starts = 0;
    scheduleBoot(root, () => { starts++; return Promise.resolve({}); });
    btn.dispatchEvent(mkClick({ __bwReplayed: true }));
    assert.equal(starts, 0);
  }

  // 16e. Skips native <a href>, modifier clicks, non-primary button, defaultPrevented, and native <form action>.
  {
    const root = new Node("div", { "data-bw-boot": "interact" });
    const link = root.appendChild(new Node("a", { href: "/docs" }));
    const linkSpan = link.appendChild(new Node("span"));
    const btn = root.appendChild(new Node("button"));
    const nativeForm = root.appendChild(new Node("form", { action: "/todos" }));
    const nativeSubmit = nativeForm.appendChild(new Node("button", { type: "submit" }));
    const outerForm = new Node("form", { action: "/outer" });
    const outerSubmit = root.appendChild(new Node("button"));
    outerSubmit.form = outerForm;
    const d = mkDeferred();
    const seen = [];
    scheduleBoot(root, () => d.p.then(() => {
      root.setAttribute("data-bw-hydrated", "1");
      root.addEventListener("click", (e) => seen.push(e.target));
      return {};
    }));
    const evs = [
      [linkSpan, mkClick()],
      [btn, mkClick({ metaKey: true })],
      [btn, mkClick({ ctrlKey: true })],
      [btn, mkClick({ shiftKey: true })],
      [btn, mkClick({ altKey: true })],
      [btn, mkClick({ button: 1 })],
      [btn, mkClick({ defaultPrevented: true })],
      [nativeSubmit, mkClick()],
      [outerSubmit, mkClick()],
    ];
    for (const [el, ev] of evs) el.dispatchEvent(ev);
    assert.equal(evs[7][1].defaultPrevented, false);
    d.resolve();
    await flush();
    assert.equal(seen.length, 0);
  }

  // 16f. Action-less island-owned <form> submit calls preventDefault and replays once; type="button" replays without preventDefault.
  {
    const root = new Node("div", { "data-bw-boot": "interact" });
    const form = root.appendChild(new Node("form"));
    const submit = form.appendChild(new Node("button"));
    const d = mkDeferred();
    const seen = [];
    scheduleBoot(root, () => d.p.then(() => {
      root.setAttribute("data-bw-hydrated", "1");
      root.addEventListener("click", (e) => seen.push(e.target));
      return {};
    }));
    const ev = mkClick();
    submit.dispatchEvent(ev);
    assert.equal(ev.defaultPrevented, true);
    d.resolve();
    await flush();
    assert.deepEqual(seen, [submit]);

    const root2 = new Node("div", { "data-bw-boot": "interact" });
    const form2 = root2.appendChild(new Node("form", { action: "/todos" }));
    const plain = form2.appendChild(new Node("button", { type: "button" }));
    const d2 = mkDeferred();
    const seen2 = [];
    scheduleBoot(root2, () => d2.p.then(() => {
      root2.setAttribute("data-bw-hydrated", "1");
      root2.addEventListener("click", (e) => seen2.push(e.target));
      return {};
    }));
    const ev2 = mkClick();
    plain.dispatchEvent(ev2);
    assert.equal(ev2.defaultPrevented, false);
    d2.resolve();
    await flush();
    assert.deepEqual(seen2, [plain]);
  }

  // 16g. Disconnected/remounted target uses index-path fallback when tag matches, skips on tag mismatch.
  {
    const root = new Node("div", { "data-bw-boot": "interact" });
    const oldWrap = root.appendChild(new Node("div"));
    const oldBtn = oldWrap.appendChild(new Node("button"));
    const d = mkDeferred();
    const seen = [];
    let newBtn;
    scheduleBoot(root, () => d.p.then(() => {
      oldWrap.isConnected = false; oldBtn.isConnected = false; oldWrap.parentNode = null;
      root.childNodes = [];
      const nw = root.appendChild(new Node("div"));
      newBtn = nw.appendChild(new Node("button"));
      root.setAttribute("data-bw-hydrated", "1");
      root.addEventListener("click", (e) => seen.push(e.target));
      return {};
    }));
    oldBtn.dispatchEvent(mkClick());
    d.resolve();
    await flush();
    assert.deepEqual(seen, [newBtn]);

    const root2 = new Node("div", { "data-bw-boot": "interact" });
    const ob2 = root2.appendChild(new Node("button"));
    const d2 = mkDeferred();
    const seen2 = [];
    scheduleBoot(root2, () => d2.p.then(() => {
      ob2.isConnected = false; ob2.parentNode = null;
      root2.childNodes = [];
      root2.appendChild(new Node("span"));
      root2.setAttribute("data-bw-hydrated", "1");
      root2.addEventListener("click", (e) => seen2.push(e.target));
      return {};
    }));
    ob2.dispatchEvent(mkClick());
    d2.resolve();
    await flush();
    assert.equal(seen2.length, 0);
  }

  // 16h. focusin replays only if target is still focused.
  {
    const origDoc = globalThis.document;
    try {
      const root = new Node("div", { "data-bw-boot": "interact" });
      const inp = root.appendChild(new Node("input"));
      globalThis.document = { activeElement: inp };
      const d = mkDeferred();
      const seen = [];
      scheduleBoot(root, () => d.p.then(() => {
        root.setAttribute("data-bw-hydrated", "1");
        root.addEventListener("focusin", (e) => seen.push([e.target, !!e.__bwReplayed]));
        return {};
      }));
      inp.dispatchEvent({ type: "focusin", bubbles: true });
      d.resolve();
      await flush();
      assert.deepEqual(seen, [[inp, true]]);

      const root2 = new Node("div", { "data-bw-boot": "interact" });
      const inp2 = root2.appendChild(new Node("input"));
      globalThis.document = { activeElement: inp2 };
      const d2 = mkDeferred();
      const seen2 = [];
      scheduleBoot(root2, () => d2.p.then(() => {
        root2.setAttribute("data-bw-hydrated", "1");
        root2.addEventListener("focusin", (e) => seen2.push(e.target));
        return {};
      }));
      inp2.dispatchEvent({ type: "focusin", bubbles: true });
      globalThis.document.activeElement = null;
      d2.resolve();
      await flush();
      assert.equal(seen2.length, 0);
    } finally {
      if (origDoc === undefined) delete globalThis.document;
      else globalThis.document = origDoc;
    }
  }

  // 16i. Failed boot (null / reject), detached root, and unmounted handle cancel replay and clean up listeners.
  for (const mode of ["null", "reject", "detached", "unmounted"]) {
    const root = new Node("div", { "data-bw-boot": "interact" });
    const btn = root.appendChild(new Node("button"));
    const d = mkDeferred();
    let replayed = 0;
    const spy = (e) => { if (e.__bwReplayed) replayed++; };
    scheduleBoot(root, () => d.p.then(() => {
      if (mode === "null") return null;
      if (mode === "reject") throw new Error("boom");
      if (mode === "detached") { root.isConnected = false; return {}; }
      // unmounted: handle has unmount() and data-bw-hydrated was removed.
      return { unmount() {} };
    }));
    btn.dispatchEvent(mkClick());
    root.addEventListener("click", spy);
    d.resolve();
    await flush();
    assert.equal(replayed, 0, `expected no replay for ${mode}`);
    root.removeEventListener("click", spy);
    assert.equal(root.listeners.size, 0, `expected listeners cleaned up for ${mode}`);
  }
}

// 21. createRuntime retires the Wasm instance on any export trap and blocks all re-entry.
{
  const { createRuntime } = await import("./blood-core.js");
  const makeEx = ({ trapOnOp = -1, trapOnFree = false, trapPtrThrows = false } = {}) => {
    const memory = new WebAssembly.Memory({ initial: 2 });
    const dv = new DataView(memory.buffer, 64, 16);
    dv.setUint32(0, 255, true); // unhandled_fail
    dv.setInt32(4, 42, true);
    let bump = 256;
    const calls = { alloc: 0, free: 0, bw: 0, trapPtr: 0 };
    const ex = {
      memory,
      blood_alloc(cap) {
        calls.alloc++;
        const p = bump;
        bump += (cap + 15) & ~15;
        return p;
      },
      blood_free() {
        calls.free++;
        if (trapOnFree) throw new WebAssembly.RuntimeError("free trap");
      },
      bw_call(op) {
        calls.bw++;
        if (op === 0) return 1n; // INIT
        if (op === trapOnOp) throw new WebAssembly.RuntimeError("unreachable");
        return 0n;
      },
      __blood_last_trap_ptr() {
        calls.trapPtr++;
        if (trapPtrThrows) throw new WebAssembly.RuntimeError("trap ptr failed");
        return 64;
      },
    };
    return { ex, calls };
  };

  // 21a. Trap in bw_call sets retired, reads __blood_last_trap_ptr, and blocks subsequent calls (including CLOSE & big input).
  {
    const { ex, calls } = makeEx({ trapOnOp: 2 });
    const rt = createRuntime(ex, 0);
    assert.equal(rt.retired, false);
    assert.throws(() => rt.call(2, 1, new Uint8Array([1]), "EVENT"), /unhandled_fail \(expr=42\)/);
    assert.equal(rt.retired, true);
    assert.equal(calls.trapPtr, 1);
    const snap = { ...calls };
    assert.throws(() => rt.call(2, 1, new Uint8Array(4096), "EVENT"), /retired after trap/);
    assert.throws(() => rt.call(9, 1, new Uint8Array(0), "CLOSE"), /retired after trap/);
    assert.deepEqual(calls, snap, "no export (bw_call, blood_alloc, blood_free) may be called after retirement");
  }

  // 21b. Throwing __blood_last_trap_ptr does not mask the original trap error.
  {
    const { ex } = makeEx({ trapOnOp: 2, trapPtrThrows: true });
    const rt = createRuntime(ex, 0);
    assert.throws(() => rt.call(2, 1, new Uint8Array(0), "EVENT"), /unreachable/);
    assert.equal(rt.retired, true);
  }

  // 21c. Trap in blood_free during buffer growth retires without calling blood_alloc or bw_call.
  {
    const { ex, calls } = makeEx({ trapOnFree: true });
    const rt = createRuntime(ex, 0);
    const beforeAlloc = calls.alloc;
    const beforeBw = calls.bw;
    assert.throws(() => rt.call(2, 1, new Uint8Array(4096), "EVENT"), /unhandled_fail|free trap/);
    assert.equal(rt.retired, true);
    assert.equal(calls.alloc, beforeAlloc);
    assert.equal(calls.bw, beforeBw);
  }
}

// 22. blood-boot.js rtCache evicts rejected loads and retired runtimes so subsequent bootIsland recreates cleanly.
{
  const { bootIsland } = await import("./blood-boot.js");
  const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const origFetch = globalThis.fetch;
  const origInst = WebAssembly.instantiate;
  const origErr = console.error;
  console.error = () => {};
  const mkRoot = (src) => {
    const attrs = new Map([["data-bw-island", "demo"], ["data-bw-src", src]]);
    return {
      isConnected: true,
      firstChild: null,
      childNodes: [],
      getAttribute: (k) => attrs.get(k) ?? null,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
      hasAttribute: (k) => attrs.has(k),
      addEventListener() {},
      removeEventListener() {},
    };
  };
  const mkExports = (trapOnOpen) => {
    const memory = new WebAssembly.Memory({ initial: 2 });
    let bump = 256;
    let trapNextClose = false;
    return {
      memory,
      setTrapNextClose() { trapNextClose = true; },
      blood_alloc(cap) { const p = bump; bump += (cap + 15) & ~15; return p; },
      blood_free() {},
      bw_call(op) {
        if (op === 0) return 1n;
        if (op === 1 && trapOnOpen) throw new WebAssembly.RuntimeError("open trap");
        if (op === 9 && trapNextClose) throw new WebAssembly.RuntimeError("close trap");
        return 0n;
      },
    };
  };
  try {
    // 22a. Rejected fetch is evicted so retry succeeds.
    let fetches = 0;
    let insts = 0;
    globalThis.fetch = async () => {
      fetches++;
      if (fetches === 1) return { ok: false, status: 503 };
      return { ok: true, status: 200, headers: { get: () => "" }, arrayBuffer: async () => EMPTY_WASM.buffer.slice(0) };
    };
    WebAssembly.instantiate = async () => { insts++; return { exports: mkExports(false) }; };
    const rFail = mkRoot("/rt-cache-reject.wasm");
    assert.equal(await bootIsland(rFail), null);
    const hOk = await bootIsland(mkRoot("/rt-cache-reject.wasm"));
    assert.ok(hOk, "retry after rejected load must succeed");
    assert.equal(fetches, 2);
    assert.equal(insts, 1);

    // 22b. Runtime that traps during mount (OPEN) is evicted; next bootIsland gets a fresh instance.
    let mInsts = 0;
    globalThis.fetch = async () => ({
      ok: true, status: 200, headers: { get: () => "" }, arrayBuffer: async () => EMPTY_WASM.buffer.slice(0),
    });
    WebAssembly.instantiate = async () => {
      mInsts++;
      return { exports: mkExports(mInsts === 1) };
    };
    assert.equal(await bootIsland(mkRoot("/rt-cache-trap-open.wasm")), null);
    const hAfterOpenTrap = await bootIsland(mkRoot("/rt-cache-trap-open.wasm"));
    assert.ok(hAfterOpenTrap, "bootIsland after mount trap must recreate instance");
    assert.equal(mInsts, 2);

    // 22c. Runtime that traps after mount (e.g. during unmount CLOSE) is evicted on next bootIsland.
    let lInsts = 0;
    const created = [];
    WebAssembly.instantiate = async () => {
      lInsts++;
      const ex = mkExports(false);
      created.push(ex);
      return { exports: ex };
    };
    const h1 = await bootIsland(mkRoot("/rt-cache-trap-late.wasm"));
    assert.ok(h1);
    created[0].setTrapNextClose();
    h1.unmount(); // traps inside rt.call(ABI.CLOSE) -> marks rt.retired = true
    const h2 = await bootIsland(mkRoot("/rt-cache-trap-late.wasm"));
    assert.ok(h2);
    assert.equal(lInsts, 2, "retired cached runtime must be replaced with a fresh instance");
  } finally {
    globalThis.fetch = origFetch;
    WebAssembly.instantiate = origInst;
    console.error = origErr;
  }
}

// 23. blood-boot-slots-pure.min.js (BW_REPLAY: false) wakes once on interact without replaying.
{
  const pure = await import("./blood-boot-slots-pure.min.js");
  const listeners = new Map();
  const root = {
    getAttribute: (k) => (k === "data-bw-boot" ? "interact" : null),
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      const s = listeners.get(type);
      if (s) { s.delete(fn); if (s.size === 0) listeners.delete(type); }
    },
  };
  let starts = 0;
  let replayed = 0;
  const target = {
    parentNode: root,
    dispatchEvent() { replayed++; },
  };
  pure.scheduleBoot(root, () => { starts++; return Promise.resolve({}); });
  assert.equal(starts, 0);
  const clickFns = [...(listeners.get("click") || [])];
  assert.equal(clickFns.length, 1);
  clickFns[0]({ type: "click", button: 0, target });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(starts, 1);
  assert.equal(replayed, 0);
  assert.equal(listeners.size, 0, "all interact wake listeners must be removed after first wake");
}

// 24. blood-tap.js sets and clears data-bw-copied="1" on copy buttons and only swaps text-only labels.
{
  const origDoc = globalThis.document;
  const origNav = globalThis.navigator;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  let clickHandler = null;
  let copiedText = null;
  let timerFn = null;
  let timerMs = 0;
  try {
    globalThis.document = {
      addEventListener(type, fn) { if (type === "click") clickHandler = fn; },
    };
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: { clipboard: { writeText: async (t) => { copiedText = t; } } },
    });
    globalThis.setTimeout = (fn, ms) => { timerFn = fn; timerMs = ms; return 1; };
    globalThis.clearTimeout = () => {};
    await import(`./blood-tap.js?t=${Date.now()}`);
    assert.equal(typeof clickHandler, "function");

    const attrs = new Map([["data-bw-tap", "copy"], ["data-bw-copy", "hello"], ["data-bw-done", "Done"]]);
    const el = {
      textContent: "Copy",
      dataset: {},
      getAttribute: (k) => attrs.get(k) ?? null,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
      closest: () => el,
    };
    clickHandler({ target: el });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(copiedText, "hello");
    assert.equal(el.textContent, "Done");
    assert.equal(el.getAttribute("data-bw-copied"), "1");
    assert.equal(timerMs, 1400);
    timerFn();
    assert.equal(el.textContent, "Copy");
    assert.equal(el.getAttribute("data-bw-copied"), null);

    // Icon-only, icon + label, and empty buttons keep their content and still get data-bw-copied.
    for (const [firstElementChild, text] of [[{}, ""], [{}, "Copy"], [null, ""]]) {
      const iconAttrs = new Map([["data-bw-tap", "copy"], ["data-bw-copy", "icon"]]);
      let writes = 0;
      const icon = {
        firstElementChild,
        get textContent() { return text; },
        set textContent(_) { writes++; },
        dataset: {},
        getAttribute: (k) => iconAttrs.get(k) ?? null,
        setAttribute: (k, v) => iconAttrs.set(k, String(v)),
        removeAttribute: (k) => iconAttrs.delete(k),
        closest: () => icon,
      };
      clickHandler({ target: icon });
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(copiedText, "icon");
      assert.equal(icon.getAttribute("data-bw-copied"), "1");
      timerFn();
      assert.equal(icon.getAttribute("data-bw-copied"), null);
      assert.equal(writes, 0, "copy must not replace child elements or fill an empty button");
    }
  } finally {
    if (origDoc === undefined) delete globalThis.document;
    else globalThis.document = origDoc;
    if (origNav === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, "navigator", { configurable: true, value: origNav });
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
}

// 25. blood-core: removing or unmounting a nested web.slots leaf island does not corrupt outer nodes or events.
{
  const origDoc = globalThis.document;
  const te = new TextEncoder();
  const mkNode = (tag, nodeType = 1, val = null) => {
    const n = {
      nodeType,
      tagName: tag ? tag.toUpperCase() : undefined,
      nodeValue: val,
      parentNode: null,
      childNodes: [],
      attrs: new Map(),
      listeners: new Map(),
      get firstChild() { return this.childNodes[0] || null; },
      get nextSibling() {
        if (!this.parentNode) return null;
        const i = this.parentNode.childNodes.indexOf(this);
        return i >= 0 ? this.parentNode.childNodes[i + 1] || null : null;
      },
      set textContent(v) {
        if (v === "") {
          for (const c of this.childNodes) c.parentNode = null;
          this.childNodes = [];
        }
      },
      appendChild(c) {
        if (c.parentNode) c.parentNode.removeChild(c);
        c.parentNode = this;
        this.childNodes.push(c);
        return c;
      },
      removeChild(c) {
        const i = this.childNodes.indexOf(c);
        if (i >= 0) { this.childNodes.splice(i, 1); c.parentNode = null; }
        return c;
      },
      cloneNode(deep) {
        const cp = mkNode(this.tagName, this.nodeType, this.nodeValue);
        if (deep) for (const c of this.childNodes) cp.appendChild(c.cloneNode(true));
        return cp;
      },
      setAttribute(k, v) { this.attrs.set(k, String(v)); },
      getAttribute(k) { return this.attrs.get(k) ?? null; },
      removeAttribute(k) { this.attrs.delete(k); },
      addEventListener(k, fn) { this.listeners.set(k, fn); },
      removeEventListener(k, fn) { if (this.listeners.get(k) === fn) this.listeners.delete(k); },
    };
    return n;
  };
  const mkEnc = () => {
    const ops = [];
    let strs = "";
    let count = 0;
    const u8 = (v) => ops.push(v & 255);
    const u16 = (v) => { u8(v); u8(v >> 8); };
    const u32 = (v) => { u8(v); u8(v >> 8); u8(v >> 16); u8(v >> 24); };
    const u64 = (v) => { const b = BigInt(v); u32(Number(b & 0xffffffffn)); u32(Number(b >> 32n)); };
    const v32 = (v) => { do { let b = v & 127; v >>>= 7; if (v) b |= 128; u8(b); } while (v); };
    const str = (s) => { const off = strs.length; strs += s; v32(off); v32(s.length); };
    return {
      op(c) { count++; u8(c); }, u8, u16, u32, u64, v32, str,
      done(epoch = 1) {
        const sb = te.encode(strs);
        const out = new Uint8Array(24 + ops.length + sb.length);
        const dv = new DataView(out.buffer);
        dv.setUint32(0, 0x504f5742, true);
        dv.setUint16(4, 4, true);
        dv.setUint16(6, 1, true);
        dv.setUint32(8, epoch, true);
        dv.setUint32(12, count, true);
        dv.setUint32(16, ops.length, true);
        dv.setUint32(20, sb.length, true);
        out.set(ops, 24);
        out.set(sb, 24 + ops.length);
        return out;
      },
    };
  };
  globalThis.document = {
    createElement(tag) {
      if (tag === "template") {
        const t = { content: mkNode("frag", 11) };
        Object.defineProperty(t, "innerHTML", {
          set() {
            // <div><button></button><span> </span></div> -> root + 2 slots (span = 2)
            const d = mkNode("div");
            d.appendChild(mkNode("button"));
            const sp = mkNode("span");
            sp.appendChild(mkNode(null, 3, " "));
            d.appendChild(sp);
            t.content.appendChild(d);
          },
        });
        return t;
      }
      return mkNode(tag);
    },
    createTextNode(s) { return mkNode(null, 3, s); },
  };
  try {
    for (const mode of ["remove-live", "unmount-then-remove", "clear-children"]) {
      // Outer island owns nodes: 1=button(A), 2=button(B), 3=text("ok"), 4=div(host), 5=div(innerRoot).
      const om = mkEnc();
      om.op(1); om.u32(1); om.str("button"); om.u64(0);
      om.op(12); om.u32(1); om.u16(1); om.u8(1); om.u8(0); om.u64(101);
      om.op(4); om.u32(0); om.u32(1);
      om.op(1); om.u32(2); om.str("button"); om.u64(0);
      om.op(12); om.u32(2); om.u16(1); om.u8(1); om.u8(0); om.u64(102);
      om.op(4); om.u32(0); om.u32(2);
      om.op(2); om.u32(3); om.str("ok");
      om.op(4); om.u32(0); om.u32(3);
      om.op(1); om.u32(4); om.str("div"); om.u64(0);
      om.op(4); om.u32(0); om.u32(4);
      om.op(1); om.u32(5); om.str("div"); om.u64(0);
      om.op(4); om.u32(4); om.u32(5);

      const outerClicks = [];
      let nextOuterPatch = new Uint8Array(0);
      const outerRoot = mkNode("div");
      const outer = mountIsland(outerRoot, {
        wasmBytes: 0,
        call(op, _id, inp) {
          if (op === 3) return om.done(1);
          if (op === 2) {
            const dv = new DataView(inp.buffer, inp.byteOffset, inp.byteLength);
            outerClicks.push(dv.getBigUint64(6, true));
            const p = nextOuterPatch;
            nextOuterPatch = new Uint8Array(0);
            return p;
          }
          return new Uint8Array(0);
        },
      }, 1, "outer");

      const btnA = outerRoot.childNodes[0];
      const btnB = outerRoot.childNodes[1];
      const txt = outerRoot.childNodes[2];
      const innerRoot = outerRoot.childNodes[3].childNodes[0];

      // Inner web.slots island spawns a leaf template at base=1 with 2 descendant slots (1..3 overlap outer!).
      const im = mkEnc();
      im.op(33); im.u32(1); im.str("<div><button></button><span> </span></div>");
      im.op(35); im.u32(1); im.u8(1); im.u32(2);
      im.u8(1); im.v32(0);
      im.u8(2); im.v32(1); im.v32(0);
      im.op(36); im.u32(1); im.u32(1); im.u32(1);
      im.u8(1); im.u8(2); im.str("inner");
      im.u8(1); im.u8(1); im.u8(1); im.u32(7);
      const inner = mountIsland(innerRoot, {
        wasmBytes: 0,
        call(op) { return op === 3 ? im.done(1) : new Uint8Array(0); },
      }, 2, "inner");

      const innerLeaf = innerRoot.childNodes[0];
      assert.equal(innerLeaf.__bh, 1);
      assert.equal(innerLeaf.__bspan, 2);

      if (mode === "unmount-then-remove") inner.unmount();

      // Trigger outer patch that removes the container holding the nested slots island, then updates outer text (3).
      const rm = mkEnc();
      if (mode === "clear-children") { rm.op(32); rm.u32(4); }
      else { rm.op(6); rm.u32(4); }
      rm.op(7); rm.u32(3); rm.str("still-alive");
      nextOuterPatch = rm.done(2);
      outerRoot.listeners.get("click")({ target: btnA });

      assert.equal(outerRoot.getAttribute("data-bw-hydrated"), "1", mode);
      assert.equal(txt.nodeValue, "still-alive", `${mode}: outer text node 3 must survive`);
      assert.equal(innerLeaf.__bh, 1, `${mode}: outer dropSubtree must not clobber inner __bh`);

      // Both outer buttons (nodes 1 and 2) must still dispatch clicks.
      outerRoot.listeners.get("click")({ target: btnA });
      outerRoot.listeners.get("click")({ target: btnB });
      assert.deepEqual(outerClicks, [101n, 101n, 102n], mode);

      if (mode !== "unmount-then-remove") inner.unmount();
      outer.unmount();
    }
  } finally {
    if (origDoc === undefined) delete globalThis.document;
    else globalThis.document = origDoc;
  }
}

// 26. blood-core: OP_SET_TEXT uses appendData when growing a non-empty Text node to preserve selection.
{
  const origDoc = globalThis.document;
  const te = new TextEncoder();
  const mkFrame = (ops, strs, count, epoch) => {
    const sb = te.encode(strs);
    const out = new Uint8Array(24 + ops.length + sb.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x504f5742, true);
    dv.setUint16(4, 4, true);
    dv.setUint16(6, 1, true);
    dv.setUint32(8, epoch, true);
    dv.setUint32(12, count, true);
    dv.setUint32(16, ops.length, true);
    dv.setUint32(20, sb.length, true);
    out.set(ops, 24);
    out.set(sb, 24 + ops.length);
    return out;
  };
  const setTextFrame = (id, text, epoch) => {
    const ops = [7, id, 0, 0, 0, 0, text.length];
    return mkFrame(ops, text, 1, epoch);
  };
  const mkText = (initial, withAppend) => {
    let val = initial;
    const node = {
      nodeType: 3,
      parentNode: null,
      sets: [],
      appends: [],
      selection: null,
      get nodeValue() { return val; },
      set nodeValue(v) { this.sets.push(v); val = v; this.selection = null; },
    };
    if (withAppend) {
      node.appendData = (chunk) => { node.appends.push(chunk); val += chunk; };
    }
    return node;
  };
  let withAppend = true;
  let selCollapsed = true;
  globalThis.document = {
    createElement: (tag) => ({ nodeType: 1, tagName: tag.toUpperCase(), parentNode: null, childNodes: [] }),
    createTextNode: (s) => mkText(s, withAppend),
    getSelection: () => ({ isCollapsed: selCollapsed }),
  };
  try {
    const mkRoot = () => ({
      childNodes: [],
      listeners: new Map(),
      appendChild(c) { c.parentNode = this; this.childNodes.push(c); },
      setAttribute() {},
      removeAttribute() {},
      addEventListener(k, fn) { this.listeners.set(k, fn); },
      removeEventListener(k) { this.listeners.delete(k); },
    });
    // Mount: 1=button (click -> 1), 2=text("")
    const mountOps = [
      1, 1, 0, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0, 0, // CREATE_EL 1 "button"
      12, 1, 0, 0, 0, 1, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, // SET_HANDLERS click
      4, 0, 0, 0, 0, 1, 0, 0, 0, // APPEND 0 1
      2, 2, 0, 0, 0, 0, 0, // CREATE_TEXT 2 ""
      4, 0, 0, 0, 0, 2, 0, 0, 0, // APPEND 0 2
    ];
    let pending = new Uint8Array(0);
    const root = mkRoot();
    const inst = mountIsland(root, {
      wasmBytes: 0,
      call(op) { return op === 3 ? mkFrame(mountOps, "button", 5, 1) : (op === 2 ? pending : new Uint8Array(0)); },
    }, 1, "stream");
    const btn = root.childNodes[0];
    const tn = root.childNodes[1];
    const step = (text, ep) => { pending = setTextFrame(2, text, ep); root.listeners.get("click")({ target: btn }); };

    // Empty -> non-empty uses nodeValue setter.
    step("hello", 2);
    assert.deepEqual(tn.sets, ["hello"]);
    assert.deepEqual(tn.appends, []);

    // Prefix growth with NO active selection uses fast nodeValue setter (avoids Blink appendData cost).
    selCollapsed = true;
    step("hello!", 3);
    assert.equal(tn.nodeValue, "hello!");
    assert.deepEqual(tn.appends, []);
    assert.deepEqual(tn.sets, ["hello", "hello!"]);

    // Prefix growth WITH an active non-collapsed selection preserves selection via appendData.
    selCollapsed = false;
    tn.selection = [0, 5];
    step("hello! world", 4);
    assert.equal(tn.nodeValue, "hello! world");
    assert.deepEqual(tn.appends, [" world"]);
    assert.deepEqual(tn.sets, ["hello", "hello!"]);
    assert.deepEqual(tn.selection, [0, 5]);

    // Identical text is a no-op.
    step("hello! world", 5);
    assert.deepEqual(tn.appends, [" world"]);
    assert.deepEqual(tn.sets, ["hello", "hello!"]);

    // Shrink and replace fall back to nodeValue setter.
    step("hello", 6);
    step("bye", 7);
    assert.equal(tn.nodeValue, "bye");
    assert.deepEqual(tn.sets, ["hello", "hello!", "hello", "bye"]);
    assert.equal(tn.selection, null);
    inst.unmount();

    // Fake DOM node without appendData still updates via nodeValue.
    withAppend = false;
    const root2 = mkRoot();
    const inst2 = mountIsland(root2, {
      wasmBytes: 0,
      call(op) { return op === 3 ? mkFrame(mountOps, "button", 5, 1) : (op === 2 ? pending : new Uint8Array(0)); },
    }, 2, "stream2");
    const btn2 = root2.childNodes[0];
    const tn2 = root2.childNodes[1];
    pending = setTextFrame(2, "ab", 2); root2.listeners.get("click")({ target: btn2 });
    pending = setTextFrame(2, "abcd", 3); root2.listeners.get("click")({ target: btn2 });
    assert.equal(tn2.nodeValue, "abcd");
    assert.deepEqual(tn2.sets, ["ab", "abcd"]);
    inst2.unmount();
  } finally {
    if (origDoc === undefined) delete globalThis.document;
    else globalThis.document = origDoc;
  }
}

// 27. blood-core: pointer event payloads encode pointerType (0=mouse, 1=touch, 2=pen, 3=unknown).
{
  const origDoc = globalThis.document;
  const te = new TextEncoder();
  globalThis.document = {
    createElement: (tag) => ({ nodeType: 1, tagName: tag.toUpperCase(), parentNode: null, childNodes: [] }),
  };
  try {
    const sb = te.encode("div");
    const ops = [
      1, 1, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, // CREATE_EL 1 "div"
      12, 1, 0, 0, 0, 1, 0, 2, 0, 9, 0, 0, 0, 0, 0, 0, 0, // SET_HANDLERS pointerdown (2)
      4, 0, 0, 0, 0, 1, 0, 0, 0, // APPEND 0 1
    ];
    const frame = new Uint8Array(24 + ops.length + sb.length);
    const fdv = new DataView(frame.buffer);
    fdv.setUint32(0, 0x504f5742, true);
    fdv.setUint16(4, 4, true);
    fdv.setUint16(6, 1, true);
    fdv.setUint32(8, 1, true);
    fdv.setUint32(12, 3, true);
    fdv.setUint32(16, ops.length, true);
    fdv.setUint32(20, sb.length, true);
    frame.set(ops, 24);
    frame.set(sb, 24 + ops.length);

    const seen = [];
    const seenMods = [];
    const root = {
      childNodes: [],
      listeners: new Map(),
      appendChild(c) { c.parentNode = this; this.childNodes.push(c); },
      setAttribute() {},
      removeAttribute() {},
      addEventListener(k, fn) { this.listeners.set(k, fn); },
      removeEventListener(k) { this.listeners.delete(k); },
    };
    const inst = mountIsland(root, {
      wasmBytes: 0,
      call(op, _id, inp) {
        if (op === 3) return frame;
        if (op === 2) {
          const dv = new DataView(inp.buffer, inp.byteOffset, inp.byteLength);
          const plen = dv.getUint32(14, true);
          assert.equal(plen, 33);
          seen.push(inp[18 + 9]);
          seenMods.push(inp[18 + 16]);
        }
        return new Uint8Array(0);
      },
    }, 1, "ptr");
    const pad = root.childNodes[0];
    const child = { nodeType: 1, tagName: "SPAN", parentNode: pad, childNodes: [] };
    const fire = root.listeners.get("pointerdown");
    for (const pt of ["mouse", undefined, "touch", "pen", "", "stylus-x"]) {
      fire({ target: pad, button: 0, clientX: 1, clientY: 2, pointerType: pt });
    }
    assert.deepEqual(seen, [0, 0, 1, 2, 3, 3]);
    assert.deepEqual(seenMods, [16, 16, 16, 16, 16, 16]);
    seenMods.length = 0;
    // Direct hit sets is_self (bit 4 = 16) alongside modifier bits; bubbled child clears it.
    fire({ target: pad, button: 0, clientX: 1, clientY: 2, pointerType: "mouse", shiftKey: true, metaKey: true });
    fire({ target: child, button: 0, clientX: 1, clientY: 2, pointerType: "mouse", shiftKey: true, metaKey: true });
    assert.deepEqual(seenMods, [1 | 8 | 16, 1 | 8]);
    inst.unmount();
  } finally {
    if (origDoc === undefined) delete globalThis.document;
    else globalThis.document = origDoc;
  }
}

// ── 28. v4.2b lazy blood-host.js, OP_CMD_HOST (47), IN_HOST (11), and capture-phase events ──
{
  const { createHost } = await import("./blood-host.js");
  const { mountIsland, preloadFeatures } = await import("./blood-core.js");
  const te = new TextEncoder();
  const td = new TextDecoder();
  const mkW = () => {
    const a = [];
    const push = (b) => { for (const x of b) a.push(x); };
    const api = {
      u8(v) { a.push(v & 255); return api; },
      u32(v) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v >>> 0, true); push(b); return api; },
      i32(v) { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v | 0, true); push(b); return api; },
      u64(v) { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(v), true); push(b); return api; },
      f32(v) { const b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, v, true); push(b); return api; },
      bytes(b) { api.u32(b.byteLength); push(b); return api; },
      str(s) { return api.bytes(te.encode(s)); },
      done() { return new Uint8Array(a); },
    };
    return api;
  };
  const flush = () => new Promise((r) => queueMicrotask(() => queueMicrotask(r)));

  const origWin = globalThis.window;
  const origDoc = globalThis.document;
  const origNav = globalThis.navigator;
  const origRO = globalThis.ResizeObserver;
  const origIO = globalThis.IntersectionObserver;

  const winListeners = new Map();
  const mqlListeners = new Map();
  const roInstances = [];
  const ioInstances = [];
  const scrollCalls = [];
  const storeMap = new Map();
  const docAttrs = new Map();
  const docStyles = new Map();
  let clipText = null;
  let clipFail = false;
  let resolveFonts;

  globalThis.ResizeObserver = class {
    constructor(cb) { this.cb = cb; this.disconnected = false; roInstances.push(this); }
    observe(el) { this.el = el; }
    disconnect() { this.disconnected = true; }
  };
  globalThis.IntersectionObserver = class {
    constructor(cb, opts) { this.cb = cb; this.opts = opts; this.disconnected = false; ioInstances.push(this); }
    observe(el) { this.el = el; }
    disconnect() { this.disconnected = true; }
  };
  globalThis.window = {
    innerWidth: 1280, innerHeight: 720, scrollX: 5, scrollY: 40, devicePixelRatio: 2,
    scrollTo(o) { scrollCalls.push(o); },
    addEventListener(n, fn) { if (!winListeners.has(n)) winListeners.set(n, new Set()); winListeners.get(n).add(fn); },
    removeEventListener(n, fn) { winListeners.get(n)?.delete(fn); },
    matchMedia(q) {
      return {
        matches: q.includes("640"),
        addEventListener(_n, fn) { mqlListeners.set(q, fn); },
        removeEventListener() { mqlListeners.delete(q); },
      };
    },
    localStorage: {
      getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null),
      setItem: (k, v) => storeMap.set(k, String(v)),
      removeItem: (k) => storeMap.delete(k),
    },
    get sessionStorage() { throw new Error("SecurityError"); },
  };
  const docEl = {
    scrollHeight: 2000, clientHeight: 720,
    setAttribute: (k, v) => docAttrs.set(k, v),
    removeAttribute: (k) => docAttrs.delete(k),
    style: {
      setProperty: (k, v) => docStyles.set(k, v),
      removeProperty: (k) => docStyles.delete(k),
    },
  };
  const sectionEl = {
    id: "sec-1", attrs: new Map(), focused: null,
    hasAttribute(k) { return this.attrs.has(k); },
    setAttribute(k, v) { this.attrs.set(k, v); },
    focus(o) { this.focused = o || {}; },
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 300, height: 100 }),
  };
  globalThis.document = {
    title: "",
    documentElement: docEl,
    fonts: { ready: new Promise((r) => { resolveFonts = r; }) },
    querySelector: (s) => (s === "#sec-1" ? sectionEl : null),
    querySelectorAll: (s) => (s === ".item" ? [sectionEl] : []),
    createElement: (tag) => ({
      nodeType: 1, tagName: tag.toUpperCase(), parentNode: null, childNodes: [],
      appendChild(c) { c.parentNode = this; this.childNodes.push(c); },
    }),
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: async (t) => { if (clipFail) throw new Error("denied"); clipText = t; } } },
  });

  try {
    const calls = [];
    const dlg = {
      open: false,
      showModal() { this.open = true; calls.push("showModal"); },
      show() { this.open = true; calls.push("show"); },
      close(rv) { this.open = false; calls.push(`close:${rv ?? ""}`); },
      showPopover() { calls.push("showPop"); },
      hidePopover() { calls.push("hidePop"); },
      togglePopover() { calls.push("togglePop"); },
      scrollIntoView(o) { calls.push(["siv", o]); },
      setPointerCapture(id) { calls.push(`cap:${id}`); },
      releasePointerCapture(id) { calls.push(`rel:${id}`); },
      getBoundingClientRect: () => ({ left: 1, top: 2, width: 3, height: 4 }),
    };
    const sent = [];
    let gen = 1;
    const hx = createHost({
      root: { querySelector: () => dlg, querySelectorAll: () => [dlg] },
      isMounted: () => true,
      isCurrentGen: (g) => g === gen,
      nodeByKey: (k) => (k === 42n ? dlg : null),
      sendHost: (kind, key, pl) => sent.push({ kind, key, pl: pl.slice() }),
    });

    // Dialog (idempotent showModal when already open), popover, scroll, focus, pointer capture.
    hx.exec(3, mkW().u64(42n).u8(0).str("").done(), 1);
    hx.exec(3, mkW().u64(42n).u8(0).str("").done(), 1);
    hx.exec(3, mkW().u64(42n).u8(2).str("ok").done(), 1);
    hx.exec(4, mkW().u64(42n).u8(0).done(), 1);
    hx.exec(4, mkW().u64(42n).u8(1).done(), 1);
    hx.exec(4, mkW().u64(42n).u8(2).done(), 1);
    hx.exec(5, mkW().u8(0).u64(42n).u8(1).u8(3).u8(1).done(), 1);
    hx.exec(6, mkW().f32(0).f32(250).u8(0).done(), 1);
    hx.exec(7, mkW().u8(3).str("#sec-1").u8(3).done(), 1);
    hx.exec(8, mkW().u8(0).u64(42n).i32(-5).u8(1).done(), 1);
    hx.exec(8, mkW().u8(0).u64(42n).i32(-5).u8(0).done(), 1);
    assert.deepEqual(calls, [
      "showModal", "close:ok", "showPop", "hidePop", "togglePop",
      ["siv", { block: "center", inline: "nearest", behavior: "smooth" }],
      "cap:-5", "rel:-5",
    ]);
    assert.deepEqual(scrollCalls, [{ left: 0, top: 250, behavior: "instant" }]);
    assert.equal(sectionEl.attrs.get("tabindex"), "-1");
    assert.deepEqual(sectionEl.focused, { preventScroll: true });

    // Doc attrs (reject on* and srcdoc), doc styles, title.
    hx.exec(9, mkW().str("data-color-scheme").u8(1).str("dark").done(), 1);
    hx.exec(9, mkW().str("onload").u8(1).str("x").done(), 1);
    hx.exec(9, mkW().str("srcdoc").u8(1).str("x").done(), 1);
    hx.exec(10, mkW().str("--gap").str("8px").done(), 1);
    hx.exec(11, mkW().str("Title").done(), 1);
    assert.equal(docAttrs.get("data-color-scheme"), "dark");
    assert.equal(docAttrs.has("onload"), false);
    assert.equal(docAttrs.has("srcdoc"), false);
    assert.equal(docStyles.get("--gap"), "8px");
    assert.equal(globalThis.document.title, "Title");
    hx.exec(9, mkW().str("data-color-scheme").u8(0).str("").done(), 1);
    hx.exec(10, mkW().str("--gap").str("").done(), 1);
    assert.equal(docAttrs.has("data-color-scheme"), false);
    assert.equal(docStyles.has("--gap"), false);

    // Measure, viewport, measure_all, storage (incl. throwing sessionStorage), clipboard, clock.
    hx.exec(12, mkW().str("m").u8(0).u64(42n).done(), 1);
    hx.exec(13, mkW().str("vp").done(), 1);
    hx.exec(14, mkW().str("ma").str(".item").u8(1).done(), 1);
    hx.exec(16, mkW().u8(0).str("theme").str("dark").done(), 1);
    hx.exec(15, mkW().u8(0).str("theme").done(), 1);
    hx.exec(15, mkW().u8(1).str("blocked").done(), 1);
    hx.exec(18, mkW().str("cp1").str("copied!").done(), 1);
    hx.exec(19, mkW().str("ck").done(), 1);
    await flush();
    await flush();
    assert.equal(clipText, "copied!");
    assert.equal(sent.find((x) => x.kind === 32 && x.key === "m").pl[0], 1);
    assert.equal(sent.find((x) => x.kind === 33).pl.byteLength, 24);
    assert.equal(new DataView(sent.find((x) => x.kind === 34).pl.buffer).getUint32(0, true), 1);
    const stOk = sent.find((x) => x.kind === 35 && x.key === "theme").pl;
    assert.equal(stOk[0], 1);
    assert.equal(td.decode(stOk.subarray(5)), "dark");
    assert.equal(sent.find((x) => x.kind === 35 && x.key === "blocked").pl[0], 0);
    assert.equal(sent.find((x) => x.kind === 36 && x.key === "cp1").pl[0], 1);
    assert.equal(sent.find((x) => x.kind === 37).pl.byteLength, 15);
    clipFail = true;
    hx.exec(18, mkW().str("cp2").str("nope").done(), 1);
    await flush();
    await flush();
    assert.equal(sent.find((x) => x.kind === 36 && x.key === "cp2").pl[0], 0);

    // Declarative subs: resize, intersect, media (initial + change), fonts, window key/scroll/resize.
    hx.exec(1, mkW().u8(1).str("r").bytes(mkW().u8(0).u64(42n).done()).done(), 1);
    hx.exec(1, mkW().u8(2).str("i").bytes(mkW().u8(0).u64(42n).f32(0.5).str("10px").done()).done(), 1);
    hx.exec(1, mkW().u8(3).str("mq").bytes(mkW().str("(min-width: 640px)").done()).done(), 1);
    hx.exec(1, mkW().u8(4).str("fn").bytes(new Uint8Array(0)).done(), 1);
    hx.exec(1, mkW().u8(8).str("wk").bytes(new Uint8Array([0])).done(), 1);
    resolveFonts();
    await flush();
    roInstances[0].cb([{ contentRect: { width: 500, height: 200 } }]);
    ioInstances[0].cb([{ isIntersecting: true, intersectionRatio: 0.75 }]);
    mqlListeners.get("(min-width: 640px)")({ matches: false });
    for (const fn of winListeners.get("keydown")) {
      fn({ key: "Escape", target: { nodeType: 1, tagName: "INPUT", closest: (s) => s.includes("dialog") } });
    }
    assert.deepEqual(sent.filter((x) => x.kind === 3).map((x) => x.pl[0]), [1, 0]);
    assert.equal(sent.some((x) => x.kind === 4), true);
    assert.equal(new DataView(sent.find((x) => x.kind === 1).pl.buffer).getFloat32(0, true), 500);
    assert.equal(sent.find((x) => x.kind === 2).pl[0], 1);
    const wkPl = sent.find((x) => x.kind === 8).pl;
    assert.equal(wkPl[wkPl.length - 1], 15); // editable | control | dialog | widget

    // stopSubs disconnects observers and removes listeners.
    hx.stopSubs();
    assert.equal(roInstances[0].disconnected, true);
    assert.equal(ioInstances[0].disconnected, true);
    assert.equal(mqlListeners.size, 0);
    assert.equal(winListeners.get("keydown").size, 0);

    // Core integration: OP_CMD_HOST (47) + capture-phase non-bubbling close/toggle/scroll + contextmenu.
    await preloadFeatures("host");
    const sb = te.encode("dialog");
    const titleBin = mkW().str("ViaCore").done();
    const ops = [
      1, 1, 0, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0, 0, // CREATE_EL 1 "dialog"
      12, 1, 0, 0, 0, 4, 0,
        38, 0, 1, 0, 0, 0, 0, 0, 0, 0, // close
        39, 0, 2, 0, 0, 0, 0, 0, 0, 0, // toggle
        40, 0, 3, 0, 0, 0, 0, 0, 0, 0, // scroll
        41, 1, 4, 0, 0, 0, 0, 0, 0, 0, // contextmenu (prevent=1)
      4, 0, 0, 0, 0, 1, 0, 0, 0, // APPEND 0 1
      47, 11, 0, titleBin.byteLength, // OP_CMD_HOST HC_TITLE
    ];
    const frame = new Uint8Array(24 + ops.length + sb.length + titleBin.byteLength);
    const fdv = new DataView(frame.buffer);
    fdv.setUint32(0, 0x504f5742, true);
    fdv.setUint16(4, 4, true);
    fdv.setUint16(6, 5, true); // UTF16 | HAS_BIN
    fdv.setUint32(8, 1, true);
    fdv.setUint32(12, 4, true);
    fdv.setUint32(16, ops.length, true);
    fdv.setUint32(20, sb.length, true);
    frame.set(ops, 24);
    frame.set(sb, 24 + ops.length);
    frame.set(titleBin, 24 + ops.length + sb.length);

    const evs = [];
    const rootListeners = new Map();
    const root = {
      childNodes: [],
      appendChild(c) { c.parentNode = this; this.childNodes.push(c); },
      setAttribute() {}, removeAttribute() {},
      addEventListener(k, fn, cap) { rootListeners.set(k, { fn, cap: !!cap }); },
      removeEventListener(k, _fn, cap) {
        assert.equal(!!cap, rootListeners.get(k).cap);
        rootListeners.delete(k);
      },
    };
    const inst = mountIsland(root, {
      wasmBytes: 0,
      call(op, _id, inp) {
        if (op === 3) return frame;
        if (op === 2) evs.push(inp.slice());
        return new Uint8Array(0);
      },
    }, 1, "host-core");
    assert.equal(globalThis.document.title, "ViaCore");
    assert.equal(rootListeners.get("close").cap, true);
    assert.equal(rootListeners.get("toggle").cap, true);
    assert.equal(rootListeners.get("scroll").cap, true);
    assert.equal(rootListeners.get("contextmenu").cap, false);

    const el = root.childNodes[0];
    el.returnValue = "done";
    el.scrollTop = 12; el.scrollLeft = 3; el.scrollHeight = 400; el.clientHeight = 100;
    // Non-bubbling close on a child must NOT trigger parent's close handler.
    rootListeners.get("close").fn({ target: { parentNode: el } });
    assert.equal(evs.length, 0);
    rootListeners.get("close").fn({ target: el });
    rootListeners.get("toggle").fn({ target: el, newState: "open" });
    rootListeners.get("scroll").fn({ target: el });
    let prevented = false;
    rootListeners.get("contextmenu").fn({ target: el, button: 2, clientX: 5, clientY: 6, preventDefault() { prevented = true; } });
    assert.equal(prevented, true);
    assert.equal(evs.length, 4);
    assert.equal(td.decode(evs[0].subarray(22)), "done");
    assert.equal(evs[1][18], 1);
    assert.equal(new DataView(evs[2].buffer).getFloat32(18, true), 12);
    inst.unmount();
    assert.equal(rootListeners.size, 0);
  } finally {
    if (origWin === undefined) delete globalThis.window; else globalThis.window = origWin;
    if (origDoc === undefined) delete globalThis.document; else globalThis.document = origDoc;
    if (origNav === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, "navigator", { configurable: true, value: origNav });
    if (origRO === undefined) delete globalThis.ResizeObserver; else globalThis.ResizeObserver = origRO;
    if (origIO === undefined) delete globalThis.IntersectionObserver; else globalThis.IntersectionObserver = origIO;
  }
}

// ── 29. v4.2b Slice 2: rAF, broadcast/boot_island, DOM FX, text_words, CMD_CAP cb, OP_CMD_EVENT_CTRL ──
{
  const { createHost } = await import("./blood-host.js");
  const { mountIsland, preloadFeatures } = await import("./blood-core.js");
  const te = new TextEncoder();
  const td = new TextDecoder();
  const mkW = () => {
    const a = [];
    const push = (b) => { for (const x of b) a.push(x); };
    const api = {
      u8(v) { a.push(v & 255); return api; },
      u32(v) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, v >>> 0, true); push(b); return api; },
      u64(v) { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(v), true); push(b); return api; },
      bytes(b) { api.u32(b.byteLength); push(b); return api; },
      str(s) { return api.bytes(te.encode(s)); },
      done() { return new Uint8Array(a); },
    };
    return api;
  };
  const mkFrame = (ops, count, strs = new Uint8Array(0), bins = new Uint8Array(0)) => {
    const f = new Uint8Array(24 + ops.length + strs.byteLength + bins.byteLength);
    const dv = new DataView(f.buffer);
    dv.setUint32(0, 0x504f5742, true);
    dv.setUint16(4, 4, true);
    dv.setUint16(6, bins.byteLength ? 5 : 1, true);
    dv.setUint32(8, 1, true);
    dv.setUint32(12, count, true);
    dv.setUint32(16, ops.length, true);
    dv.setUint32(20, strs.byteLength, true);
    f.set(ops, 24);
    f.set(strs, 24 + ops.length);
    f.set(bins, 24 + ops.length + strs.byteLength);
    return f;
  };
  const mkEl = (tag = "DIV") => {
    const attrs = new Map();
    const styles = new Map();
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id: "",
      className: "",
      textContent: "",
      childNodes: [],
      parentNode: null,
      attrs,
      styles,
      style: {
        setProperty(k, v) { styles.set(k, v); },
        removeProperty(k) { styles.delete(k); },
        display: "", textIndent: "", transform: "", opacity: "",
      },
      setAttribute(k, v) {
        if (!/^[a-zA-Z_:]/.test(k)) throw new Error("InvalidCharacterError");
        attrs.set(k, String(v)); if (k === "id") el.id = String(v);
      },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) {
        if (!/^[a-zA-Z_:]/.test(k)) throw new Error("InvalidCharacterError");
        attrs.delete(k);
      },
      addEventListener() {},
      removeEventListener() {},
      appendChild(c) { c.parentNode = el; el.childNodes.push(c); return c; },
      insertBefore(n, ref) {
        const idx = ref ? el.childNodes.indexOf(ref) : -1;
        const kids = n.nodeType === 11 ? n.childNodes.splice(0) : [n];
        for (const k of kids) k.parentNode = el;
        if (idx >= 0) el.childNodes.splice(idx, 0, ...kids); else el.childNodes.push(...kids);
        return n;
      },
      replaceChild(frag, old) {
        const idx = el.childNodes.indexOf(old);
        if (idx < 0) return;
        old.parentNode = null;
        old.isConnected = false;
        const kids = frag.childNodes || [frag];
        for (const k of kids) k.parentNode = el;
        el.childNodes.splice(idx, 1, ...kids);
      },
      remove() {
        if (!el.parentNode) return;
        const idx = el.parentNode.childNodes.indexOf(el);
        if (idx >= 0) el.parentNode.childNodes.splice(idx, 1);
        el.parentNode = null;
      },
      closest(sel) { if (sel === "[bad") throw new Error("SyntaxError"); return null; },
      getBoundingClientRect() { return { left: 10, top: 20, width: 40, height: 16, bottom: 36 }; },
    };
    return el;
  };
  const flush = () => new Promise((r) => queueMicrotask(() => queueMicrotask(() => queueMicrotask(r))));

  const origWin = globalThis.window;
  const origDoc = globalThis.document;
  const origRaf = globalThis.requestAnimationFrame;
  const origCaf = globalThis.cancelAnimationFrame;

  let nextRafId = 1;
  const rafQ = new Map();
  const cancelled = [];
  globalThis.requestAnimationFrame = (cb) => { const id = nextRafId++; rafQ.set(id, cb); return id; };
  globalThis.cancelAnimationFrame = (id) => { cancelled.push(id); rafQ.delete(id); };

  const winListeners = new Map();
  const head = mkEl("HEAD");
  const byId = new Map();
  const origHeadAppend = head.appendChild.bind(head);
  head.appendChild = (c) => { if (c.id) byId.set(c.id, c); return origHeadAppend(c); };
  const nonLink = mkEl("DIV"); nonLink.id = "keep-div"; byId.set("keep-div", nonLink);
  const docItem = mkEl("SPAN");
  const trickyName = 'a"][x="1';
  const islandUnbooted = mkEl("DIV");
  islandUnbooted.setAttribute("data-bw-island", trickyName);
  const islandHydrated = mkEl("DIV");
  islandHydrated.setAttribute("data-bw-island", "ready");
  islandHydrated.setAttribute("data-bw-hydrated", "1");
  const islandSlow = mkEl("DIV");
  islandSlow.setAttribute("data-bw-island", "slow");
  islandSlow.setAttribute("data-bw-src", "/s2-slow-boot.wasm");
  islandSlow.isConnected = true;
  const booted = [];
  let bootShouldFail = false;

  const wordHost = mkEl("P");
  wordHost.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 20, bottom: 20 });
  const origTextNode = {
    nodeType: 3, data: "Hello world", parentElement: wordHost, parentNode: wordHost, isConnected: true,
    get nodeValue() { return this.data; },
    set nodeValue(v) { this.data = v == null ? "" : String(v); },
    get nextSibling() {
      if (!this.parentNode) return null;
      const i = this.parentNode.childNodes.indexOf(this);
      return i >= 0 && i + 1 < this.parentNode.childNodes.length ? this.parentNode.childNodes[i + 1] : null;
    },
    remove() {},
  };
  wordHost.childNodes.push(origTextNode);
  const wordRects = {
    "0:5": { left: 10, top: 20, width: 40, height: 16, bottom: 36 },
    "6:11": { left: 56, top: 20, width: 44, height: 16, bottom: 36 },
  };
  let curRangeKey = "";

  globalThis.window = {
    devicePixelRatio: 2, innerWidth: 1024, innerHeight: 768, scrollY: 50,
    __bw_caps: {},
    __bwBoot(el) {
      booted.push(el);
      if (bootShouldFail) return Promise.reject(new Error("boom"));
      el.setAttribute("data-bw-hydrated", "1");
      return Promise.resolve();
    },
    addEventListener(k, fn) { if (!winListeners.has(k)) winListeners.set(k, new Set()); winListeners.get(k).add(fn); },
    removeEventListener(k, fn) { winListeners.get(k)?.delete(fn); },
    getComputedStyle() { return { visibility: "visible", whiteSpace: "normal" }; },
  };
  const docEl = mkEl("HTML");
  globalThis.document = {
    documentElement: docEl,
    head,
    createElement(tag) {
      const e = mkEl(tag);
      const origRemove = e.remove.bind(e);
      e.remove = () => { if (e.id && byId.get(e.id) === e) byId.delete(e.id); origRemove(); };
      if (tag === "span") {
        e.getBoundingClientRect = () => e.textContent === "Hello" ? wordRects["0:5"] : wordRects["6:11"];
      }
      return e;
    },
    createTextNode(data) {
      const n = { nodeType: 3, data, parentNode: null, remove() {
        if (!n.parentNode) return;
        const i = n.parentNode.childNodes.indexOf(n);
        if (i >= 0) n.parentNode.childNodes.splice(i, 1);
        n.parentNode = null;
      } };
      return n;
    },
    createDocumentFragment() {
      return { nodeType: 11, childNodes: [], appendChild(c) { this.childNodes.push(c); return c; } };
    },
    createTreeWalker(root) {
      const list = root === wordHost ? [origTextNode] : [];
      let i = 0;
      return { nextNode() { return list[i++] || null; } };
    },
    createRange() {
      return {
        selectNodeContents() {},
        getBoundingClientRect() { return { left: 10, top: 20, width: 90, height: 16, bottom: 36 }; },
        setStart(_n, s) { curRangeKey = `${s}:`; },
        setEnd(_n, e) { curRangeKey += String(e); },
        getClientRects() { return wordRects[curRangeKey] ? [wordRects[curRangeKey]] : []; },
      };
    },
    getElementById(id) { return byId.get(id) || null; },
    querySelector(sel) { return sel === ".hero" ? wordHost : null; },
    querySelectorAll(sel) {
      if (sel === "[data-bw-island]") return [islandUnbooted, islandHydrated, islandSlow];
      if (sel === ".item") return [docItem];
      return [];
    },
  };

  try {
    const localItem = mkEl("A");
    const hostRoot = mkEl("DIV");
    hostRoot.querySelector = (s) => s === ".item" ? localItem : null;
    hostRoot.querySelectorAll = (s) => s === ".item" ? [localItem] : [];
    const sent = [];
    let unsubOnNextRaf = false;
    let hx;
    hx = createHost({
      root: hostRoot,
      nodeByKey: () => null,
      isMounted: () => true,
      isCurrentGen: (g) => g === 1,
      sendHost(kind, key, pl, ev) {
        sent.push({ kind, key, pl: pl.slice(), ev });
        if (kind === 12 && unsubOnNextRaf) hx.exec(2, mkW().u8(12).str("").done(), 1);
      },
    });

    // 1. HK_RAF (12) + HC_RAF_ONCE (28)
    hx.exec(1, mkW().u8(12).str("").bytes(new Uint8Array(0)).done(), 1);
    assert.equal(rafQ.size, 1);
    const [id1, cb1] = [...rafQ.entries()][0]; rafQ.delete(id1);
    cb1(1000);
    assert.equal(rafQ.size, 1); // re-scheduled after send
    const [id2, cb2] = [...rafQ.entries()][0]; rafQ.delete(id2);
    unsubOnNextRaf = true;
    cb2(1250); // dt = 250 -> clamped to 100; unsubscribes inside send -> no extra rAF!
    assert.equal(rafQ.size, 0);
    const rafMsgs = sent.filter((x) => x.kind === 12);
    assert.equal(rafMsgs.length, 2);
    assert.equal(rafMsgs[0].pl.byteLength, 28);
    const dv0 = new DataView(rafMsgs[0].pl.buffer);
    assert.equal(dv0.getFloat64(0, true), 1000);
    assert.ok(Math.abs(dv0.getFloat32(8, true) - 16.67) < 0.01);
    assert.equal(dv0.getFloat32(12, true), 2);
    assert.equal(dv0.getFloat32(16, true), 1024);
    assert.equal(dv0.getFloat32(20, true), 768);
    assert.equal(dv0.getFloat32(24, true), 50);
    assert.equal(new DataView(rafMsgs[1].pl.buffer).getFloat32(8, true), 100);

    // One-shot rAF fire + cancel on stopSubs
    hx.exec(28, mkW().str("once1").done(), 1);
    const [oid1, ocb1] = [...rafQ.entries()][0]; rafQ.delete(oid1);
    ocb1(2000);
    assert.equal(sent.filter((x) => x.kind === 41 && x.key === "once1").length, 1);
    hx.exec(28, mkW().str("once2").done(), 1);
    const [oid2] = [...rafQ.entries()][0];
    hx.stopSubs();
    assert.ok(cancelled.includes(oid2));
    assert.equal(rafQ.size, 0);

    // 2. Broadcast bus (sticky + microtask + all + boot_island)
    const sent2 = [];
    const hx2 = createHost({
      root: mkEl("DIV"), nodeByKey: () => null, isMounted: () => true, isCurrentGen: (g) => g === 1,
      sendHost(kind, key, pl) { sent2.push({ kind, key, pl: pl.slice() }); },
    });
    hx.exec(20, mkW().str("theme").str("dark").u8(1).done(), 1);
    hx2.exec(1, mkW().u8(13).str("theme").bytes(mkW().str("theme").done()).done(), 1);
    hx2.exec(1, mkW().u8(14).str("").bytes(new Uint8Array(0)).done(), 1);
    assert.equal(sent2.length, 0); // delivered via microtask, not sync
    await flush();
    // Same-turn sticky broadcast + subscribe must be delivered once (deduped against sticky replay).
    const t13 = sent2.filter((x) => x.kind === 13);
    const t14 = sent2.filter((x) => x.kind === 14);
    assert.equal(t13.length, 1);
    assert.equal(td.decode(t13[0].pl.subarray(4)), "dark");
    assert.equal(t14.length, 1);

    // Newer non-sticky broadcast queued before subscribe must not be overwritten by older sticky replay.
    const sentDedup = [];
    const hxDedup = createHost({
      root: mkEl("DIV"), nodeByKey: () => null, isMounted: () => true, isCurrentGen: (g) => g === 1,
      sendHost(kind, key, pl) { sentDedup.push({ kind, key, pl: pl.slice() }); },
    });
    hx.exec(20, mkW().str("theme").str("light").u8(0).done(), 1);
    hxDedup.exec(1, mkW().u8(13).str("theme").bytes(mkW().str("theme").done()).done(), 1);
    hxDedup.exec(1, mkW().u8(14).str("").bytes(new Uint8Array(0)).done(), 1);
    await flush();
    assert.deepEqual(sentDedup.filter((x) => x.kind === 13).map((x) => td.decode(x.pl.subarray(4))), ["light"]);
    assert.equal(sentDedup.filter((x) => x.kind === 14).length, 1);
    hxDedup.stop();

    // Throwing/trapped broadcast listener is isolated (live and sticky replay) and does not block later listeners.
    {
      const origErr = console.error;
      const errs = [];
      console.error = (...a) => errs.push(a);
      const good = [];
      const hxBad = createHost({
        root: mkEl("DIV"), nodeByKey: () => null, isMounted: () => true, isCurrentGen: (g) => g === 1,
        sendHost() { throw new Error("listener trap"); },
      });
      const hxGood = createHost({
        root: mkEl("DIV"), nodeByKey: () => null, isMounted: () => true, isCurrentGen: (g) => g === 1,
        sendHost(kind, key, pl) { good.push({ kind, key, val: td.decode(pl.subarray(4)) }); },
      });
      try {
        hxBad.exec(1, mkW().u8(13).str("theme").bytes(mkW().str("theme").done()).done(), 1);
        hxGood.exec(1, mkW().u8(13).str("theme").bytes(mkW().str("theme").done()).done(), 1);
        await flush();
        assert.deepEqual(good.map((x) => x.val), ["dark"]);
        assert.equal(errs.length, 1);
        good.length = 0;
        hx.exec(20, mkW().str("theme").str("solar").u8(0).done(), 1);
        await flush();
        assert.deepEqual(good.map((x) => x.val), ["solar"]);
        assert.equal(errs.length, 2);
      } finally {
        hxBad.stop();
        hxGood.stop();
        console.error = origErr;
      }
    }

    // Closed before sticky replay does not receive
    const sent3 = [];
    const hx3 = createHost({
      root: mkEl("DIV"), nodeByKey: () => null, isMounted: () => true, isCurrentGen: (g) => g === 1,
      sendHost(kind, key, pl) { sent3.push({ kind, key, pl }); },
    });
    hx3.exec(1, mkW().u8(13).str("theme").bytes(mkW().str("theme").done()).done(), 1);
    hx3.stopSubs();
    await flush();
    assert.equal(sent3.length, 0);

    // boot_island with selector-injection name + already-hydrated + rejected boot
    sent2.length = 0;
    hx2.exec(1, mkW().u8(13).str("open").bytes(mkW().str("open").done()).done(), 1);
    hx.exec(21, mkW().str(trickyName).str("open").str("hi").done(), 1);
    await flush();
    assert.deepEqual(booted, [islandUnbooted]);
    assert.ok(sent2.some((x) => x.kind === 13 && x.key === "open" && td.decode(x.pl.subarray(4)) === "hi"));

    sent2.length = 0;
    hx.exec(21, mkW().str("ready").str("open").str("again").done(), 1);
    await flush();
    assert.equal(booted.length, 1); // already hydrated
    assert.ok(sent2.some((x) => x.kind === 13 && x.key === "open" && td.decode(x.pl.subarray(4)) === "again"));

    islandUnbooted.removeAttribute("data-bw-hydrated");
    bootShouldFail = true;
    hx.exec(21, mkW().str(trickyName).str("open").str("after-err").done(), 1);
    await flush();
    assert.equal(booted.length, 2);

    // Concurrent boot_island calls share root.__bwBootP so both messages wait until boot finishes.
    {
      const { bootIsland } = await import("./blood-boot.js");
      const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
      const origBoot = globalThis.window.__bwBoot;
      const origFetch = globalThis.fetch;
      const origInst = WebAssembly.instantiate;
      let releaseFetch;
      let fetchCount = 0;
      globalThis.window.__bwBoot = bootIsland;
      globalThis.fetch = () => {
        fetchCount++;
        return new Promise((res) => {
          releaseFetch = () => res({
            ok: true, status: 200, headers: { get: () => "" },
            arrayBuffer: async () => EMPTY_WASM.buffer.slice(0),
          });
        });
      };
      WebAssembly.instantiate = async () => {
        const memory = new WebAssembly.Memory({ initial: 2 });
        let bump = 256;
        return {
          exports: {
            memory,
            blood_alloc(cap) { const p = bump; bump += (cap + 15) & ~15; return p; },
            blood_free() {},
            bw_call(op) { return op === 0 ? 1n : 0n; },
          },
        };
      };
      try {
        sent2.length = 0;
        hx.exec(21, mkW().str("slow").str("open").str("m1").done(), 1);
        hx.exec(21, mkW().str("slow").str("open").str("m2").done(), 1);
        await flush();
        assert.equal(fetchCount, 1);
        assert.equal(islandSlow.__bwBooting, true);
        assert.ok(islandSlow.__bwBootP);
        assert.equal(sent2.filter((x) => x.kind === 13 && x.key === "open").length, 0);
        releaseFetch();
        await new Promise((r) => setTimeout(r, 0));
        await flush();
        assert.equal(islandSlow.getAttribute("data-bw-hydrated"), "1");
        assert.equal(islandSlow.__bwBooting, false);
        assert.equal(islandSlow.__bwBootP, null);
        const got = sent2.filter((x) => x.kind === 13 && x.key === "open").map((x) => td.decode(x.pl.subarray(4)));
        assert.deepEqual(got, ["m1", "m2"]);
      } finally {
        globalThis.window.__bwBoot = origBoot;
        globalThis.fetch = origFetch;
        WebAssembly.instantiate = origInst;
      }
    }
    hx2.stop();

    // 3. DOM style/attr FX & dynamic stylesheets (with JS-side safety checks)
    hx.exec(22, mkW().u8(2).str(".item").str("--x").str("8px").done(), 1);
    assert.equal(localItem.styles.get("--x"), "8px");
    hx.exec(22, mkW().u8(2).str(".item").str("--x").str("").done(), 1);
    assert.equal(localItem.styles.has("--x"), false);
    hx.exec(23, mkW().str(".item").u8(1).str("opacity").str("0.5").done(), 1);
    assert.equal(docItem.styles.get("opacity"), "0.5");
    assert.equal(localItem.styles.has("opacity"), false);

    hx.exec(24, mkW().u8(2).str(".item").str("href").u8(1).str("https://example.com").done(), 1);
    hx.exec(24, mkW().u8(2).str(".item").str("href").u8(1).str("javascript:alert(1)").done(), 1);
    hx.exec(24, mkW().u8(2).str(".item").str("onclick").u8(1).str("x()").done(), 1);
    hx.exec(24, mkW().u8(2).str(".item").str("srcdoc").u8(1).str("<x>").done(), 1);
    assert.equal(localItem.getAttribute("href"), "https://example.com");
    assert.equal(localItem.getAttribute("onclick"), null);
    assert.equal(localItem.getAttribute("srcdoc"), null);
    hx.exec(25, mkW().str(".item").u8(1).str("data-ok").u8(1).str("1").done(), 1);
    hx.exec(25, mkW().str(".item").u8(1).str("src").u8(1).str("data:text/html,x").done(), 1);
    assert.equal(docItem.getAttribute("data-ok"), "1");
    assert.equal(docItem.getAttribute("src"), null);
    hx.exec(25, mkW().str(".item").u8(1).str("data-ok").u8(0).str("").done(), 1);
    assert.equal(docItem.getAttribute("data-ok"), null);
    // Invalid DOM attribute names must not throw in HC_SET_ATTR, HC_SET_ATTR_ALL, or HC_DOC_ATTR.
    hx.exec(24, mkW().u8(2).str(".item").str("1a").u8(1).str("x").done(), 1);
    hx.exec(24, mkW().u8(2).str(".item").str("1a").u8(0).str("").done(), 1);
    hx.exec(25, mkW().str(".item").u8(1).str("1a").u8(1).str("x").done(), 1);
    hx.exec(9, mkW().str("1a").u8(1).str("x").done(), 1);
    hx.exec(9, mkW().str("1a").u8(0).str("").done(), 1);
    assert.equal(localItem.getAttribute("1a"), null);
    assert.equal(docEl.getAttribute("1a"), null);

    hx.exec(26, mkW().str("s1").u8(1).str("//evil.example/a.css").done(), 1);
    hx.exec(26, mkW().str("s1").u8(1).str("javascript:x").done(), 1);
    hx.exec(26, mkW().str("s1").u8(1).str("/a\nb.css").done(), 1);
    assert.equal(byId.has("s1"), false);
    hx.exec(26, mkW().str("s1").u8(1).str(" /css/a.css ").done(), 1);
    assert.equal(byId.get("s1").getAttribute("href"), "/css/a.css");
    assert.equal(byId.get("s1").getAttribute("rel"), "stylesheet");
    hx.exec(26, mkW().str("s1").u8(1).str("/css/b.css").done(), 1);
    assert.equal(byId.get("s1").getAttribute("href"), "/css/b.css");
    assert.equal(head.childNodes.length, 1);
    hx.exec(26, mkW().str("keep-div").u8(0).str("").done(), 1);
    assert.equal(byId.has("keep-div"), true);
    hx.exec(26, mkW().str("s1").u8(0).str("").done(), 1);
    assert.equal(byId.has("s1"), false);

    // 4. text_words: invalid excludeSel, split (keeps original text node in place), pose, text, stopSubs keeps, stop restores
    hx.exec(27, mkW().str("bad-ex").str("split\n.hero\n[bad\n10\nw").done(), 1);
    await flush();
    const twBad = sent.find((x) => x.kind === 40 && x.key === "bad-ex");
    assert.ok(twBad);
    assert.equal(new DataView(twBad.pl.buffer).getUint32(0, true), 0);
    assert.equal(origTextNode.nodeValue, "Hello world");

    hx.exec(27, mkW().str("hero").str("split\n.hero\n\n10\nw").done(), 1);
    await flush();
    const tw = sent.find((x) => x.kind === 40 && x.key === "hero");
    assert.ok(tw);
    const twdv = new DataView(tw.pl.buffer);
    assert.equal(twdv.getUint32(0, true), 2);
    assert.equal(twdv.getUint32(4, true), 0);
    assert.equal(twdv.getFloat32(8, true), 10);
    assert.equal(wordHost.childNodes.length, 4); // origTextNode (""), span, " ", span
    assert.equal(wordHost.childNodes[0], origTextNode);
    assert.equal(origTextNode.parentNode, wordHost);
    assert.equal(origTextNode.nodeValue, "");
    hx.exec(27, mkW().str("hero").str("pose\n0,5,10,15,1,1,0.5").done(), 1);
    assert.equal(wordHost.childNodes[1].style.transform, "translate3d(5px,10px,0) rotate(15deg) scale(1,1)");
    assert.equal(wordHost.childNodes[1].style.opacity, "0.5");
    hx.exec(27, mkW().str("hero").str("text\n1\tBlood\thi").done(), 1);
    assert.equal(wordHost.childNodes[3].textContent, "Blood");
    assert.equal(wordHost.childNodes[3].className, "w hi");
    hx.stopSubs();
    assert.equal(wordHost.childNodes.length, 4); // preserved across stopSubs
    hx.stop();
    assert.equal(wordHost.childNodes.length, 1);
    assert.equal(wordHost.childNodes[0], origTextNode);
    assert.equal(origTextNode.nodeValue, "Hello world");

    // If the original text node was updated while split, restore does not overwrite it.
    hx.exec(27, mkW().str("hero2").str("split\n.hero\n\n10\nw").done(), 1);
    origTextNode.nodeValue = "Updated";
    hx.exec(27, mkW().str("hero2").str("restore").done(), 1);
    assert.equal(wordHost.childNodes.length, 1);
    assert.equal(origTextNode.nodeValue, "Updated");

    // 5. blood-core.js: CMD_CAP (38) two-way callbacks + OP_CMD_EVENT_CTRL (48) DOM & window_key
    await preloadFeatures("host");
    let audioCb = null, gpuCb = null, c2dArgs = null;
    const canvasEl = mkEl("CANVAS");
    globalThis.window.__bw_caps = {
      canvas2d(el, d) { c2dArgs = [el, d.byteLength]; },
      gpu(_el, _d, cb) { gpuCb = cb; },
      audio(_d, cb) { audioCb = cb; },
    };
    const strs = te.encode("div#gl"); // "div" 0..3, "#gl" 3..6
    const wkSubBin = mkW().u8(8).str("wk").bytes(new Uint8Array([0])).done();
    const capBin = new Uint8Array([9, 8]);
    const bins = new Uint8Array(wkSubBin.byteLength + capBin.byteLength);
    bins.set(wkSubBin, 0);
    bins.set(capBin, wkSubBin.byteLength);
    const mountOps = [
      1, 1, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, // CREATE_EL 1 "div" (parent)
      1, 2, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, // CREATE_EL 2 "div" (child)
      12, 1, 0, 0, 0, 1, 0, 1, 0, 10, 0, 0, 0, 0, 0, 0, 0, // click on parent -> id 10
      12, 2, 0, 0, 0, 1, 0, 1, 0, 20, 0, 0, 0, 0, 0, 0, 0, // click on child -> id 20
      4, 0, 0, 0, 0, 1, 0, 0, 0, // APPEND 0 1
      4, 1, 0, 0, 0, 2, 0, 0, 0, // APPEND 1 2
      38, 1, 3, 3, wkSubBin.byteLength, 2, // CMD_CAP canvas2d "#gl"
      38, 2, 3, 3, wkSubBin.byteLength, 2, // CMD_CAP gpu "#gl"
      38, 3, 0, 0, wkSubBin.byteLength, 2, // CMD_CAP audio
      47, 1, 0, wkSubBin.byteLength, // OP_CMD_HOST HC_SUB_SET HK_WIN_KEY
    ];
    const mountFrame = mkFrame(mountOps, 10, strs, bins);
    const ctrlFrame = mkFrame([48, 3], 1); // prevent + stop
    const seen = [];
    let stopChild = true;
    let emitSyncAudioOnClick = false;
    const syncAudioFrame = mkFrame([38, 3, 0, 0, 0, 2], 1, new Uint8Array(0), capBin);
    const rootListeners = new Map();
    const coreRoot = mkEl("DIV");
    coreRoot.querySelector = (s) => s === "#gl" ? canvasEl : null;
    coreRoot.addEventListener = (k, fn) => rootListeners.set(k, fn);
    coreRoot.removeEventListener = (k) => rootListeners.delete(k);

    const inst = mountIsland(coreRoot, {
      wasmBytes: 0,
      call(op, _id, inp) {
        if (op === 3) return mountFrame;
        if (op === 2) {
          seen.push(inp.slice());
          if (inp[0] === 1 && inp[6] === 20 && emitSyncAudioOnClick) return syncAudioFrame;
          if (inp[0] === 1 && inp[6] === 20 && stopChild) return ctrlFrame;
          if (inp[0] === 11 && inp[1] === 38 && emitSyncAudioOnClick) return ctrlFrame;
          if (inp[0] === 11 && inp[1] === 8) return mkFrame([48, 1], 1);
        }
        return new Uint8Array(0);
      },
    }, 1, "s2-core");

    assert.deepEqual(c2dArgs, [canvasEl, 2]);
    audioCb("r");
    gpuCb(true);
    gpuCb(false);
    const auEv = seen.find((b) => b[0] === 11 && b[1] === 38);
    assert.ok(auEv);
    assert.equal(td.decode(auEv.subarray(10)), "r");
    const gpuEvs = seen.filter((b) => b[0] === 11 && b[1] === 39);
    assert.equal(gpuEvs.length, 2);
    assert.equal(td.decode(gpuEvs[0].subarray(6, 9)), "#gl");
    assert.equal(gpuEvs[0][13], 1);
    assert.equal(gpuEvs[1][13], 0);

    // DOM click on child: OP_CMD_EVENT_CTRL stops delegated bubble to parent synchronously.
    seen.length = 0;
    const parentEl = coreRoot.childNodes[0];
    const childEl = parentEl.childNodes[0];
    let prev = false, stop = false;
    rootListeners.get("click")({
      target: childEl, button: 0,
      preventDefault() { prev = true; },
      stopPropagation() { stop = true; },
    });
    assert.equal(prev, true);
    assert.equal(stop, true);
    assert.equal(seen.length, 1); // parent did NOT fire

    // Without OP_CMD_EVENT_CTRL, click bubbles to parent and activeEv is clean.
    seen.length = 0; stopChild = false; prev = false; stop = false;
    rootListeners.get("click")({
      target: childEl, button: 0,
      preventDefault() { prev = true; },
      stopPropagation() { stop = true; },
    });
    assert.equal(prev, false);
    assert.equal(stop, false);
    assert.equal(seen.length, 2);

    // HK_WIN_KEY passes event through sendHost so OP_CMD_EVENT_CTRL calls preventDefault().
    let wkPrev = false;
    for (const fn of winListeners.get("keydown")) {
      fn({ key: "k", target: childEl, preventDefault() { wkPrev = true; } });
    }
    assert.equal(wkPrev, true);

    // Synchronous callback inside postCmds must NOT see the outer activeEv.
    seen.length = 0; emitSyncAudioOnClick = true; prev = false; stop = false;
    const prevAudioCap = globalThis.window.__bw_caps.audio;
    globalThis.window.__bw_caps.audio = (_d, cb) => { cb("x:no audio context"); };
    rootListeners.get("click")({
      target: childEl, button: 0,
      preventDefault() { prev = true; },
      stopPropagation() { stop = true; },
    });
    globalThis.window.__bw_caps.audio = prevAudioCap;
    emitSyncAudioOnClick = false;
    assert.equal(prev, false);
    assert.equal(stop, false);
    assert.ok(seen.some((b) => b[0] === 11 && b[1] === 38));
    assert.equal(seen.filter((b) => b[0] === 1).length, 2); // still bubbled to parent

    // CMD_CAP callbacks stay alive across HMR swap, then stop after unmount.
    const hmrEvents = [];
    {
      const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
      const origFetch = globalThis.fetch;
      const origInst = WebAssembly.instantiate;
      const origScrollTo = globalThis.window.scrollTo;
      globalThis.window.scrollTo = () => {};
      globalThis.fetch = async () => ({
        ok: true, status: 200, headers: { get: () => "" },
        arrayBuffer: async () => EMPTY_WASM.buffer.slice(0),
      });
      WebAssembly.instantiate = async () => {
        const memory = new WebAssembly.Memory({ initial: 2 });
        let bump = 256;
        return {
          exports: {
            memory,
            blood_alloc(cap) { const p = bump; bump += (cap + 15) & ~15; return p; },
            blood_free() {},
            bw_call(op, _h, _id, ptr, len, outPtr) {
              if (op === 0) return 1n;
              if (op === 8) { new Uint8Array(memory.buffer)[outPtr] = 0; return 1n; }
              if (op === 2) hmrEvents.push(new Uint8Array(memory.buffer, ptr, len).slice());
              return 0n;
            },
          },
        };
      };
      try {
        const prevInst = WebAssembly.instantiate;
        let closedUnsupported = false;
        WebAssembly.instantiate = async () => {
          const memory = new WebAssembly.Memory({ initial: 1 });
          let bump = 256;
          return {
            exports: {
              memory,
              blood_alloc(cap) { const p = bump; bump += (cap + 15) & ~15; return p; },
              blood_free() {},
              bw_call(op) {
                if (op === 0) return 1n;
                if (op === 9) closedUnsupported = true;
                return 0n; // empty HOST_RESTORE (dispatch_prod)
              },
            },
          };
        };
        const unsup = await inst.swap("/s2-prod.wasm");
        assert.equal(unsup.reload, true);
        assert.equal(unsup.status, 3);
        assert.equal(closedUnsupported, true);
        WebAssembly.instantiate = prevInst;
        const okSwap = await inst.swap("/s2-hmr.wasm");
        assert.equal(okSwap.status, 0);
      } finally {
        globalThis.fetch = origFetch;
        WebAssembly.instantiate = origInst;
        if (origScrollTo === undefined) delete globalThis.window.scrollTo; else globalThis.window.scrollTo = origScrollTo;
      }
    }
    audioCb("after-hmr");
    gpuCb(true);
    assert.ok(hmrEvents.some((b) => b[0] === 11 && b[1] === 38));
    assert.ok(hmrEvents.some((b) => b[0] === 11 && b[1] === 39));

    // After unmount, late audio/gpu callbacks are ignored.
    inst.unmount();
    const before = hmrEvents.length;
    audioCb("late");
    gpuCb(true);
    assert.equal(hmrEvents.length, before);
  } finally {
    if (origWin === undefined) delete globalThis.window; else globalThis.window = origWin;
    if (origDoc === undefined) delete globalThis.document; else globalThis.document = origDoc;
    if (origRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = origRaf;
    if (origCaf === undefined) delete globalThis.cancelAnimationFrame; else globalThis.cancelAnimationFrame = origCaf;
  }
}

// 30. blood-core: OP_CREATE_EL_NS (46) SVG/MathML namespaces, SVGAnimatedString className, and SVG adoption.
{
  const SVG_NS = "http://www.w3.org/2000/svg";
  const MATH_NS = "http://www.w3.org/1998/Math/MathML";
  const XHTML_NS = "http://www.w3.org/1999/xhtml";
  const origDoc = globalThis.document;
  const te = new TextEncoder();

  const mkEl = (tag, ns = XHTML_NS) => {
    const isHtml = ns === XHTML_NS;
    const el = {
      nodeType: 1,
      namespaceURI: ns,
      localName: isHtml ? tag.toLowerCase() : tag,
      tagName: isHtml ? tag.toUpperCase() : tag,
      parentNode: null,
      childNodes: [],
      attrs: new Map(),
      listeners: new Map(),
      appendChild(c) { c.parentNode = this; this.childNodes.push(c); return c; },
      insertBefore(c, b) {
        c.parentNode = this;
        const i = b ? this.childNodes.indexOf(b) : -1;
        if (i >= 0) this.childNodes.splice(i, 0, c);
        else this.childNodes.push(c);
        return c;
      },
      removeChild(c) {
        const i = this.childNodes.indexOf(c);
        if (i >= 0) this.childNodes.splice(i, 1);
        c.parentNode = null;
      },
      setAttribute(k, v) { this.attrs.set(k, String(v)); },
      getAttribute(k) { return this.attrs.get(k) ?? null; },
      removeAttribute(k) { this.attrs.delete(k); },
      addEventListener(k, fn) { this.listeners.set(k, fn); },
      removeEventListener(k, fn) { if (this.listeners.get(k) === fn) this.listeners.delete(k); },
    };
    if (ns === SVG_NS) {
      // Real SVGElement.className is a read-only SVGAnimatedString; assigning throws TypeError in strict mode.
      Object.defineProperty(el, "className", {
        get() { const v = this.attrs.get("class") ?? ""; return { baseVal: v, animVal: v }; },
        set() { throw new TypeError("Cannot set property className of #<SVGElement> which has only a getter"); },
      });
    } else {
      el.className = "";
    }
    return el;
  };

  const mkEnc = () => {
    const ops = [];
    let strs = "";
    let count = 0;
    const u8 = (v) => ops.push(v & 255);
    const u16 = (v) => { u8(v); u8(v >> 8); };
    const u32 = (v) => { u8(v); u8(v >> 8); u8(v >> 16); u8(v >> 24); };
    const u64 = (v) => { const b = BigInt(v); u32(Number(b & 0xffffffffn)); u32(Number((b >> 32n) & 0xffffffffn)); };
    const v32 = (v) => { let x = v >>> 0; while (x >= 128) { u8((x & 127) | 128); x >>>= 7; } u8(x); };
    const str = (s) => { const off = strs.length; strs += s; v32(off); v32(s.length); };
    return {
      op(c) { count++; u8(c); },
      u8, u16, u32, u64, str,
      el(h, tag, key = 0) { this.op(1); u32(h); str(tag); u64(key); },
      elNs(h, ns, tag, key = 0) { this.op(46); u32(h); u8(ns); str(tag); u64(key); },
      attr(h, k, v) { this.op(8); u32(h); str(k); str(v); },
      delAttr(h, k) { this.op(9); u32(h); str(k); },
      append(p, c) { this.op(4); u32(p); u32(c); },
      adoptEl(h, p, ci, tag, key = 0) { this.op(13); u32(h); u32(p); u32(ci); str(tag); u64(key); },
      done(epoch = 1) {
        const sb = te.encode(strs);
        const out = new Uint8Array(24 + ops.length + sb.length);
        const dv = new DataView(out.buffer);
        dv.setUint32(0, 0x504f5742, true);
        dv.setUint16(4, 4, true);
        dv.setUint16(6, 1, true);
        dv.setUint32(8, epoch, true);
        dv.setUint32(12, count, true);
        dv.setUint32(16, ops.length, true);
        dv.setUint32(20, sb.length, true);
        out.set(ops, 24);
        out.set(sb, 24 + ops.length);
        return out;
      },
    };
  };

  globalThis.document = {
    createElement: (tag) => mkEl(tag, XHTML_NS),
    createElementNS: (ns, tag) => mkEl(tag, ns),
    createTextNode: (s) => ({ nodeType: 3, nodeValue: s, parentNode: null }),
  };

  try {
    // (a) Fresh mount: SVG, SVG <title>, case-sensitive <linearGradient>, <foreignObject> -> HTML <div> -> nested <svg>, MathML.
    const m = mkEnc();
    m.elNs(1, 1, "svg", 42);
    m.attr(1, "class", "spark");
    m.attr(1, "viewBox", "0 0 80 20");
    m.attr(1, "preserveAspectRatio", "none");
    m.elNs(2, 1, "title");
    m.append(1, 2);
    m.elNs(3, 1, "linearGradient");
    m.attr(3, "gradientUnits", "userSpaceOnUse");
    m.append(1, 3);
    m.elNs(4, 1, "g");
    m.elNs(5, 1, "path");
    m.attr(5, "class", "line");
    m.attr(5, "d", "M0 10 L80 2");
    m.attr(5, "pathLength", "1");
    m.op(12); m.u32(5); m.u16(1); m.u8(1); m.u8(0); m.u64(7); // click handler on <path>
    m.append(4, 5);
    m.append(1, 4);
    m.elNs(6, 1, "foreignObject");
    m.el(7, "div");
    m.attr(7, "class", "tip");
    m.elNs(8, 1, "svg");
    m.append(7, 8);
    m.append(6, 7);
    m.append(1, 6);
    m.append(0, 1);
    m.elNs(9, 2, "math");
    m.elNs(10, 2, "mi");
    m.append(9, 10);
    m.append(0, 9);

    const p2 = mkEnc();
    p2.attr(1, "class", "spark active");
    p2.delAttr(5, "class");
    const patch2 = p2.done(2);

    const root = mkEl("div");
    const inst = mountIsland(root, {
      wasmBytes: 0,
      call(op) { return op === 3 ? m.done(1) : (op === 2 ? patch2 : new Uint8Array(0)); },
    }, 1, "svg-mount");

    const [svg, math] = root.childNodes;
    const [title, grad, g, fo] = svg.childNodes;
    const [path] = g.childNodes;
    const [htmlDiv] = fo.childNodes;
    const [nestedSvg] = htmlDiv.childNodes;
    const [mi] = math.childNodes;

    for (const n of [svg, title, grad, g, path, fo, nestedSvg]) {
      assert.equal(n.namespaceURI, SVG_NS, n.tagName);
    }
    assert.equal(grad.tagName, "linearGradient");
    assert.equal(fo.tagName, "foreignObject");
    assert.equal(htmlDiv.namespaceURI, XHTML_NS);
    assert.equal(htmlDiv.tagName, "DIV");
    assert.equal(htmlDiv.className, "tip");
    assert.equal(math.namespaceURI, MATH_NS);
    assert.equal(mi.namespaceURI, MATH_NS);

    assert.equal(svg.getAttribute("class"), "spark");
    assert.equal(svg.className.baseVal, "spark");
    assert.equal(svg.getAttribute("viewBox"), "0 0 80 20");
    assert.equal(svg.getAttribute("preserveAspectRatio"), "none");
    assert.equal(grad.getAttribute("gradientUnits"), "userSpaceOnUse");
    assert.equal(path.getAttribute("class"), "line");
    assert.equal(path.getAttribute("pathLength"), "1");

    // Updating and removing class on SVGElement uses setAttribute / removeAttribute without throwing.
    root.listeners.get("click")({ target: path });
    assert.equal(svg.getAttribute("class"), "spark active");
    assert.equal(path.getAttribute("class"), null);
    inst.unmount();

    // (b) Hydration adoption of case-sensitive SVG tags preserves exact node identity (no fallback COMMIT).
    const ssrRoot = mkEl("div");
    const ssrSvg = mkEl("svg", SVG_NS);
    const ssrGrad = mkEl("linearGradient", SVG_NS);
    const ssrClip = mkEl("clipPath", SVG_NS);
    const ssrFo = mkEl("foreignObject", SVG_NS);
    const ssrDiv = mkEl("div", XHTML_NS);
    ssrFo.appendChild(ssrDiv);
    ssrSvg.appendChild(ssrGrad);
    ssrSvg.appendChild(ssrClip);
    ssrSvg.appendChild(ssrFo);
    ssrRoot.appendChild(ssrSvg);

    const ad = mkEnc();
    ad.adoptEl(1, 0, 0, "svg");
    ad.adoptEl(2, 1, 0, "linearGradient");
    ad.adoptEl(3, 1, 1, "clipPath");
    ad.adoptEl(4, 1, 2, "foreignObject");
    ad.adoptEl(5, 4, 0, "div");
    ad.op(12); ad.u32(1); ad.u16(1); ad.u8(1); ad.u8(0); ad.u64(11);

    const addPath = mkEnc();
    addPath.elNs(6, 1, "path");
    addPath.attr(6, "class", "dyn");
    addPath.append(1, 6);
    const addPathFrame = addPath.done(2);

    let commitCalls = 0;
    const hInst = mountIsland(ssrRoot, {
      wasmBytes: 0,
      call(op) {
        if (op === 6) return ad.done(1);
        if (op === 3) { commitCalls++; return new Uint8Array(0); }
        if (op === 2) return addPathFrame;
        return new Uint8Array(0);
      },
    }, 2, "svg-adopt");

    assert.equal(commitCalls, 0);
    assert.equal(ssrRoot.childNodes[0], ssrSvg);
    assert.equal(ssrSvg.childNodes[0], ssrGrad);
    assert.equal(ssrSvg.childNodes[1], ssrClip);
    assert.equal(ssrSvg.childNodes[2], ssrFo);
    assert.equal(ssrFo.childNodes[0], ssrDiv);

    ssrRoot.listeners.get("click")({ target: ssrSvg });
    const dynPath = ssrSvg.childNodes[3];
    assert.equal(dynPath.namespaceURI, SVG_NS);
    assert.equal(dynPath.getAttribute("class"), "dyn");
    hInst.unmount();
  } finally {
    if (origDoc === undefined) delete globalThis.document;
    else globalThis.document = origDoc;
  }
}

// 31. blood-core: FLAG_POST_MOUNT (8) runs HOST_COMMIT after clean HOST_ADOPT (same DOM node, 0 remount)
//     and does not double-commit on SSR mismatch fallback.
{
  const { mountIsland } = await import("./blood-core.js");
  const te = new TextEncoder();
  const mkFrame = (flags, epoch, build) => {
    const body = [];
    let strs = "";
    let count = 0;
    const u8 = (v) => body.push(v & 255);
    const u16 = (v) => { body.push(v & 255, (v >>> 8) & 255); };
    const u32 = (v) => { body.push(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255); };
    const u64 = (v) => { const b = BigInt(v); for (let i = 0; i < 8; i++) body.push(Number((b >> BigInt(i * 8)) & 255n)); };
    const v32 = (v) => { while (v >= 128) { body.push((v & 127) | 128); v >>>= 7; } body.push(v); };
    const str = (s) => { const off = strs.length; strs += s; v32(off); v32(s.length); };
    const op = (c) => { count++; u8(c); };
    build({ op, u8, u16, u32, u64, str });
    const sb = te.encode(strs);
    const out = new Uint8Array(24 + body.length + sb.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x504f5742, true);
    dv.setUint16(4, 4, true);
    dv.setUint16(6, 1 | flags, true);
    dv.setUint32(8, epoch, true);
    dv.setUint32(12, count, true);
    dv.setUint32(16, body.length, true);
    dv.setUint32(20, sb.length, true);
    out.set(body, 24);
    out.set(sb, 24 + body.length);
    return out;
  };
  const mkEl = (tag) => {
    const attrs = new Map();
    return {
      nodeType: 1, tagName: tag.toUpperCase(), childNodes: [], parentNode: null, focused: 0,
      get firstChild() { return this.childNodes[0] || null; },
      appendChild(c) { c.parentNode = this; this.childNodes.push(c); return c; },
      removeChild(c) { const i = this.childNodes.indexOf(c); if (i >= 0) this.childNodes.splice(i, 1); c.parentNode = null; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener() {}, removeEventListener() {},
      focus() { this.focused++; },
    };
  };
  const mkText = (v) => ({ nodeType: 3, nodeValue: v, parentNode: null });

  // 31a. Clean adopt + FLAG_POST_MOUNT preserves DOM node identity, updates text, and executes post-mount CMD_FOCUS.
  {
    const root = mkEl("div");
    const ssrSpan = mkEl("span");
    const ssrText = mkText("ssr:0");
    ssrSpan.appendChild(ssrText);
    root.appendChild(ssrSpan);

    const adoptFrame = mkFrame(8, 1, ({ op, u32, u64, str }) => {
      op(13); u32(1); u32(0); u32(0); str("span"); u64(77n); // ADOPT_EL with key 77
      op(14); u32(2); u32(1); u32(0); str("ssr:0");          // ADOPT_TEXT
    });
    const postFrame = mkFrame(0, 2, ({ op, u32, u64, str }) => {
      op(7); u32(2); str("hydrated:42"); // SET_TEXT
      op(24); u64(77n);                  // CMD_FOCUS
    });
    const calls = [];
    const origWarn = console.warn;
    let warns = 0;
    console.warn = () => { warns++; };
    try {
      const h = mountIsland(root, {
        wasmBytes: 0,
        call(op, _id, input) {
          calls.push({ op, in: Array.from(input || []) });
          if (op === 6) return adoptFrame;
          if (op === 3) return postFrame;
          return new Uint8Array([1]);
        },
      }, 1, "pm");
      assert.equal(warns, 0);
      assert.deepEqual(calls.map((c) => c.op), [1, 6, 3]);
      assert.deepEqual(calls[2].in, []);
      assert.equal(root.childNodes[0], ssrSpan, "SSR span must be adopted in place");
      assert.equal(ssrSpan.childNodes[0], ssrText, "SSR text node must be adopted in place");
      assert.equal(ssrText.nodeValue, "hydrated:42");
      assert.equal(ssrSpan.focused, 1, "post-mount CMD_FOCUS must run");
      assert.equal(root.getAttribute("data-bw-hydrated"), "1");
      h.unmount();
    } finally {
      console.warn = origWarn;
    }
  }

  // 31b. Mismatch on adopt with FLAG_POST_MOUNT runs only the single force-clear COMMIT([1]), not a second COMMIT.
  {
    const root = mkEl("div");
    root.appendChild(mkEl("p")); // mismatches expected <span>
    const adoptFrame = mkFrame(8, 1, ({ op, u32, u64, str }) => {
      op(13); u32(1); u32(0); u32(0); str("span"); u64(0n);
    });
    const calls = [];
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      const h = mountIsland(root, {
        wasmBytes: 0,
        call(op, _id, input) {
          calls.push({ op, in: Array.from(input || []) });
          if (op === 6) return adoptFrame;
          return new Uint8Array(0);
        },
      }, 2, "pm-mis");
      assert.deepEqual(calls.map((c) => c.op), [1, 6, 3]);
      assert.deepEqual(calls[2].in, [1]);
      h.unmount();
    } finally {
      console.warn = origWarn;
    }
  }

  // 31c. Mismatch runs adopt postCmds BEFORE remount postCmds so on_mount updates/cancels win (even before net loads).
  {
    const { mountIsland: freshMount } = await import("./blood-core.js?mismatch-pre=1");
    const root = mkEl("div");
    root.appendChild(mkEl("p")); // mismatches expected <span>
    const adoptFrame = mkFrame(8, 1, ({ op, u8, u16, u32, u64, str }) => {
      op(13); u32(1); u32(0); u32(0); str("span"); u64(0n);
      op(22); str("t"); u32(5000); // CMD_SET_TIMER (canceled by remount)
      op(22); str("u"); u32(1000); // CMD_SET_TIMER (replaced by remount)
      op(31); u16(1); str("old"); str("k"); u8(0); // CMD_SHORTCUTS (cleared by remount)
    });
    const remountFrame = mkFrame(0, 2, ({ op, u16, u32, str }) => {
      op(23); str("t");            // CMD_CANCEL_TIMER
      op(22); str("u"); u32(2000); // CMD_SET_TIMER
      op(31); u16(0);              // CMD_SHORTCUTS clear
    });
    const origWarn = console.warn;
    const origST = globalThis.setTimeout;
    const origCT = globalThis.clearTimeout;
    const origWin = globalThis.window;
    const log = [];
    const active = new Map();
    const winListeners = new Map();
    let nextTimer = 100;
    console.warn = () => {};
    globalThis.setTimeout = (_fn, ms) => {
      const id = nextTimer++;
      active.set(id, ms);
      log.push(`set:${ms}`);
      return id;
    };
    globalThis.clearTimeout = (id) => {
      const ms = active.get(id);
      active.delete(id);
      log.push(`clear:${ms}`);
    };
    globalThis.window = {
      addEventListener(n, fn) { winListeners.set(n, fn); log.push(`on:${n}`); },
      removeEventListener(n, fn) { if (winListeners.get(n) === fn) { winListeners.delete(n); log.push(`off:${n}`); } },
    };
    let h;
    try {
      h = freshMount(root, {
        wasmBytes: 0,
        call(op) {
          if (op === 6) return adoptFrame;
          if (op === 3) return remountFrame;
          return new Uint8Array(0);
        },
      }, 3, "pm-order");
      for (let i = 0; i < 20 && log.length < 7; i++) {
        await new Promise((r) => origST(r, 5));
      }
      assert.deepEqual(log, [
        "set:5000", "set:1000", "on:keydown",
        "clear:5000", "clear:1000", "set:2000", "off:keydown",
      ]);
      assert.deepEqual([...active.values()], [2000]);
      assert.equal(winListeners.has("keydown"), false);
    } finally {
      h?.unmount();
      console.warn = origWarn;
      globalThis.setTimeout = origST;
      globalThis.clearTimeout = origCT;
      if (origWin === undefined) delete globalThis.window; else globalThis.window = origWin;
    }
  }

  // 31d. Trap in post-mount COMMIT unmounts cleanly (detaches delegated listeners, closes island, rethrows).
  {
    const root = mkEl("div");
    const listeners = new Map();
    root.addEventListener = (n, fn) => {
      if (!listeners.has(n)) listeners.set(n, new Set());
      listeners.get(n).add(fn);
    };
    root.removeEventListener = (n, fn) => {
      const s = listeners.get(n);
      if (s) { s.delete(fn); if (s.size === 0) listeners.delete(n); }
    };
    root.appendChild(mkEl("span"));
    const adoptFrame = mkFrame(8, 1, ({ op, u8, u16, u32, u64, str }) => {
      op(13); u32(1); u32(0); u32(0); str("span"); u64(0n);
      op(12); u32(1); u16(1); u8(1); u8(0); u64(1n); // SET_HANDLERS: click
    });
    const ops = [];
    assert.throws(() => mountIsland(root, {
      wasmBytes: 0,
      call(op) {
        ops.push(op);
        if (op === 6) return adoptFrame;
        if (op === 3) throw new Error("post-mount trap");
        return new Uint8Array(0);
      },
    }, 4, "pm-trap"), /post-mount trap/);
    assert.deepEqual(ops, [1, 6, 3, 9], "OPEN, ADOPT, COMMIT, then CLOSE on unmount");
    assert.equal(listeners.size, 0, "delegated listeners must be detached on trap");
    assert.equal(root.getAttribute("data-bw-hydrated"), null);
  }
}

// 32. blood-net: ignore_inputs ignores bare Enter/Space on <button>, <a href>, <summary>, and role=button|link.
{
  const origWin = globalThis.window;
  const origDoc = globalThis.document;
  const winListeners = new Map();
  globalThis.window = {
    addEventListener(n, fn) { winListeners.set(n, fn); },
    removeEventListener(n, fn) { if (winListeners.get(n) === fn) winListeners.delete(n); },
  };
  globalThis.document = { activeElement: null };
  try {
    const fired = [];
    const net = createNet({
      isCurrentGen: (g) => g === 1,
      sendShortcut: (id) => fired.push(id),
    }, () => {});
    // prevent (16) | ignore_inputs (32) = 48; ctrl (2) | 48 = 50; no ignore_inputs = 16
    net.setShortcuts([
      { id: "enter", key: "Enter", flags: 48 },
      { id: "space", key: " ", flags: 48 },
      { id: "ctrl-enter", key: "Enter", flags: 50 },
      { id: "slash", key: "/", flags: 48 },
    ], 1);
    const el = (tag, attrs = {}) => ({
      nodeType: 1, tagName: tag,
      hasAttribute: (k) => Object.prototype.hasOwnProperty.call(attrs, k),
      getAttribute: (k) => attrs[k] ?? null,
    });
    const fire = (key, target, extra = {}) => {
      let prevented = false;
      winListeners.get("keydown")({
        key, target, shiftKey: false, ctrlKey: false, altKey: false, metaKey: false,
        repeat: false, isComposing: false, keyCode: 0,
        preventDefault() { prevented = true; },
        ...extra,
      });
      return prevented;
    };
    const buttons = [
      el("BUTTON"),
      el("SUMMARY"),
      el("DIV", { role: "button" }),
    ];
    for (const c of buttons) {
      assert.equal(fire("Enter", c), false);
      assert.equal(fire(" ", c), false);
    }
    assert.equal(fired.length, 0);

    // Links suppress Enter only; Space is not link activation.
    const links = [
      el("A", { href: "/docs" }),
      el("SPAN", { role: "link" }),
    ];
    for (const l of links) {
      assert.equal(fire("Enter", l), false);
      assert.equal(fire(" ", l), true);
    }
    assert.deepEqual(fired, ["space", "space"]);
    fired.length = 0;

    // Shadow DOM: composedPath()[0] is checked instead of the retargeted host.
    const hostEl = el("DIV");
    assert.equal(fire("Enter", hostEl, { composedPath: () => [el("BUTTON"), hostEl] }), false);
    assert.equal(fire(" ", hostEl, { composedPath: () => [el("BUTTON"), hostEl] }), false);
    assert.equal(fire("Enter", hostEl, { composedPath: () => [el("A", { href: "/x" }), hostEl] }), false);
    assert.equal(fire(" ", hostEl, { composedPath: () => [el("A", { href: "/x" }), hostEl] }), true);
    assert.deepEqual(fired, ["space"]);
    fired.length = 0;

    // Also respects document.activeElement when event target is a generic wrapper.
    globalThis.document.activeElement = el("BUTTON");
    assert.equal(fire("Enter", el("DIV")), false);
    assert.equal(fired.length, 0);
    globalThis.document.activeElement = null;

    // <a> without href is NOT an activation target; Ctrl+Enter and "/" still fire on <button>.
    assert.equal(fire("Enter", el("A")), true);
    assert.equal(fire("Enter", el("BUTTON"), { ctrlKey: true }), true);
    assert.equal(fire("/", el("BUTTON")), true);
    assert.deepEqual(fired, ["enter", "ctrl-enter", "slash"]);

    // With ignore_inputs disabled (16), Enter fires on <button>.
    net.setShortcuts([{ id: "raw-enter", key: "Enter", flags: 16 }], 1);
    assert.equal(fire("Enter", el("BUTTON")), true);
    assert.equal(fired.at(-1), "raw-enter");
    net.stopAll();
  } finally {
    if (origWin === undefined) delete globalThis.window; else globalThis.window = origWin;
    if (origDoc === undefined) delete globalThis.document; else globalThis.document = origDoc;
  }
}

// 33. blood-boot: pre-hydration submit intercept & replay across eager/idle/visible/interact (BW_REPLAY).
{
  const { scheduleBoot } = await import("./blood-boot.js");
  const origRIC = globalThis.requestIdleCallback;
  const origIO = globalThis.IntersectionObserver;
  const idleCbs = [];
  const ios = [];
  globalThis.requestIdleCallback = (fn) => idleCbs.push(fn);
  globalThis.IntersectionObserver = class {
    constructor(cb) { this.cb = cb; this.disconnected = false; ios.push(this); }
    observe() {}
    disconnect() { this.disconnected = true; }
  };
  class Node {
    constructor(tag, attrs = {}) {
      this.tagName = tag.toUpperCase();
      this.attrs = new Map(Object.entries(attrs));
      this.childNodes = [];
      this.parentNode = null;
      this.isConnected = true;
      this.listeners = new Map();
    }
    appendChild(c) { c.parentNode = this; this.childNodes.push(c); return c; }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    setAttribute(k, v) { this.attrs.set(k, String(v)); }
    addEventListener(n, fn) {
      let s = this.listeners.get(n);
      if (!s) { s = new Set(); this.listeners.set(n, s); }
      s.add(fn);
    }
    removeEventListener(n, fn) {
      const s = this.listeners.get(n);
      if (s) { s.delete(fn); if (s.size === 0) this.listeners.delete(n); }
    }
    dispatchEvent(ev) {
      if (!ev.target) {
        try { Object.defineProperty(ev, "target", { value: this, configurable: true }); } catch {}
      }
      for (let cur = this; cur; cur = ev.bubbles ? cur.parentNode : null) {
        const s = cur.listeners.get(ev.type);
        if (s) for (const fn of [...s]) fn(ev);
      }
      return !ev.defaultPrevented;
    }
  }
  const flush = () => new Promise((r) => setTimeout(r, 0));
  const mkSubmit = (submitter = null) => ({
    type: "submit", bubbles: true, cancelable: true, defaultPrevented: false, submitter,
    preventDefault() { this.defaultPrevented = true; },
  });
  try {
    // 33a. Action-less form intercepted, kicks boot immediately, replays once after hydration, and cleans up.
    for (const mode of ["eager", "idle", "visible", "interact"]) {
      const root = new Node("div", { "data-bw-boot": mode });
      const form = root.appendChild(new Node("form", mode === "idle" ? { action: "" } : {}));
      const btn = form.appendChild(new Node("button", { type: "submit" }));
      btn.form = form;
      let starts = 0;
      let resolveBoot;
      const replayed = [];
      scheduleBoot(root, () => {
        starts++;
        return new Promise((res) => { resolveBoot = res; });
      });
      assert.equal(starts, mode === "eager" ? 1 : 0);
      const ev = mkSubmit(btn);
      form.dispatchEvent(ev);
      assert.equal(ev.defaultPrevented, true, `${mode}: action-less submit must be prevented`);
      assert.equal(starts, 1, `${mode}: submit must kick boot immediately`);

      // Simulate hydration attaching its submit handler and marking data-bw-hydrated="1".
      root.setAttribute("data-bw-hydrated", "1");
      root.addEventListener("submit", (e) => { if (e.__bwReplayed) replayed.push(e); });
      resolveBoot({ unmount() {} });
      await flush();
      assert.equal(replayed.length, 1, `${mode}: submit must replay exactly once`);
      assert.equal(replayed[0].submitter, btn);
      assert.equal(root.listeners.get("submit").size, 1, `${mode}: pre-hydration submit listener must be removed`);
    }
    // Deferred idle/visible callbacks firing later must not re-start boot.
    assert.equal(ios[0].disconnected, true);

    // 33b. Form with explicit action="/login" is left untouched and does not replay or kick idle boot.
    {
      const root = new Node("div", { "data-bw-boot": "idle" });
      const form = root.appendChild(new Node("form", { action: "/login" }));
      let starts = 0;
      scheduleBoot(root, () => { starts++; return Promise.resolve({}); });
      const ev = mkSubmit();
      form.dispatchEvent(ev);
      assert.equal(ev.defaultPrevented, false);
      assert.equal(starts, 0);
    }

    // 33c. Interact mode: click on submit button followed by submit does not double-replay.
    {
      const root = new Node("div", { "data-bw-boot": "interact" });
      const form = root.appendChild(new Node("form"));
      const btn = form.appendChild(new Node("button", { type: "submit" }));
      btn.form = form;
      let resolveBoot;
      scheduleBoot(root, () => new Promise((res) => { resolveBoot = res; }));
      btn.dispatchEvent({
        type: "click", bubbles: true, cancelable: true, button: 0, defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
      });
      form.dispatchEvent(mkSubmit(btn));
      let clicks = 0, submits = 0;
      root.setAttribute("data-bw-hydrated", "1");
      root.addEventListener("click", (e) => { if (e.__bwReplayed) clicks++; });
      root.addEventListener("submit", (e) => { if (e.__bwReplayed) submits++; });
      resolveBoot({ unmount() {} });
      await flush();
      assert.equal(clicks, 0);
      assert.equal(submits, 1);
    }

    // 33d. Failed boot removes submit listener without replaying.
    {
      const root = new Node("div", { "data-bw-boot": "eager" });
      const form = root.appendChild(new Node("form"));
      let rejectBoot;
      const p = scheduleBoot(root, () => new Promise((_res, rej) => { rejectBoot = rej; }));
      p.catch(() => {});
      form.dispatchEvent(mkSubmit());
      let submits = 0;
      form.addEventListener("submit", (e) => { if (e.__bwReplayed) submits++; });
      rejectBoot(new Error("boom"));
      await flush();
      assert.equal(submits, 0);
      assert.equal(root.listeners.size, 0);
    }

    // 33e. formaction, method="dialog", and formmethod="dialog" submit natively without intercept or replay.
    const mkClick = () => ({
      type: "click", bubbles: true, cancelable: true, button: 0, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
    });
    for (const [fAttrs, bAttrs] of [
      [{}, { type: "submit", formaction: "/alt" }],
      [{ method: "dialog" }, { type: "submit" }],
      [{ method: "DIALOG" }, { type: "submit" }],
      [{}, { type: "submit", formmethod: "dialog" }],
    ]) {
      const root = new Node("div", { "data-bw-boot": "idle" });
      const form = root.appendChild(new Node("form", fAttrs));
      const btn = form.appendChild(new Node("button", bAttrs));
      btn.form = form;
      let starts = 0;
      scheduleBoot(root, () => { starts++; return Promise.resolve({}); });
      const sev = mkSubmit(btn);
      form.dispatchEvent(sev);
      assert.equal(sev.defaultPrevented, false);
      assert.equal(starts, 0);

      const iRoot = new Node("div", { "data-bw-boot": "interact" });
      const iForm = iRoot.appendChild(new Node("form", fAttrs));
      const iBtn = iForm.appendChild(new Node("button", bAttrs));
      iBtn.form = iForm;
      let resolveBoot;
      scheduleBoot(iRoot, () => new Promise((res) => { resolveBoot = res; }));
      const cev = mkClick();
      iBtn.dispatchEvent(cev);
      assert.equal(cev.defaultPrevented, false);
      let replayed = 0;
      iRoot.setAttribute("data-bw-hydrated", "1");
      iRoot.addEventListener("click", (e) => { if (e.__bwReplayed) replayed++; });
      resolveBoot({ unmount() {} });
      await flush();
      assert.equal(replayed, 0);
    }

    // 33f. <button type="submit" form="id"> outside its <form> in interact mode.
    {
      // Owned by action-less form inside island -> prevented and replayed once.
      const root = new Node("div", { "data-bw-boot": "interact" });
      const form = root.appendChild(new Node("form", { id: "f1" }));
      const btn = root.appendChild(new Node("button", { type: "submit", form: "f1" }));
      btn.form = form;
      let resolveBoot;
      scheduleBoot(root, () => new Promise((res) => { resolveBoot = res; }));
      const cev = mkClick();
      btn.dispatchEvent(cev);
      assert.equal(cev.defaultPrevented, true);
      const seen = [];
      root.setAttribute("data-bw-hydrated", "1");
      root.addEventListener("click", (e) => { if (e.__bwReplayed) seen.push(e.target); });
      resolveBoot({ unmount() {} });
      await flush();
      assert.deepEqual(seen, [btn]);

      // Owned by native-submit form inside island or a form outside island -> ignored.
      for (const [inside, fAttrs, bAttrs] of [
        [true, { id: "f2", action: "/save" }, { type: "submit", form: "f2" }],
        [true, { id: "f2", method: "dialog" }, { type: "submit", form: "f2" }],
        [true, { id: "f2" }, { type: "submit", form: "f2", formaction: "/save" }],
        [false, { id: "ext" }, { type: "submit", form: "ext" }],
      ]) {
        const r2 = new Node("div", { "data-bw-boot": "interact" });
        const f2 = new Node("form", fAttrs);
        if (inside) r2.appendChild(f2);
        const b2 = r2.appendChild(new Node("button", bAttrs));
        b2.form = f2;
        let res2;
        scheduleBoot(r2, () => new Promise((res) => { res2 = res; }));
        const ev2 = mkClick();
        b2.dispatchEvent(ev2);
        assert.equal(ev2.defaultPrevented, false);
        let replayed = 0;
        r2.setAttribute("data-bw-hydrated", "1");
        r2.addEventListener("click", (e) => { if (e.__bwReplayed) replayed++; });
        res2({ unmount() {} });
        await flush();
        assert.equal(replayed, 0);
      }
    }

    // 33g. Replayed submit drops submitter when submitter.form !== resolved form.
    {
      const root = new Node("div", { "data-bw-boot": "eager" });
      const form = root.appendChild(new Node("form"));
      const otherForm = root.appendChild(new Node("form"));
      const btn = form.appendChild(new Node("button", { type: "submit" }));
      btn.form = form;
      let resolveBoot;
      scheduleBoot(root, () => new Promise((res) => { resolveBoot = res; }));
      form.dispatchEvent(mkSubmit(btn));
      // Simulate hydration replacing the button with one associated with a different form.
      btn.isConnected = false;
      const replacement = new Node("button", { type: "submit" });
      replacement.form = otherForm;
      replacement.parentNode = form;
      form.childNodes[0] = replacement;
      const replayed = [];
      root.setAttribute("data-bw-hydrated", "1");
      root.addEventListener("submit", (e) => { if (e.__bwReplayed) replayed.push(e); });
      resolveBoot({ unmount() {} });
      await flush();
      assert.equal(replayed.length, 1);
      assert.equal(replayed[0].submitter ?? null, null);
    }
  } finally {
    if (origRIC === undefined) delete globalThis.requestIdleCallback; else globalThis.requestIdleCallback = origRIC;
    if (origIO === undefined) delete globalThis.IntersectionObserver; else globalThis.IntersectionObserver = origIO;
  }
}

// 34. blood-host: HK_PAGE_RESTORE (15) fires only on window pageshow with persisted === true and cleans up.
{
  const { createHost } = await import("./blood-host.js");
  const origWin = globalThis.window;
  const winListeners = new Map();
  globalThis.window = {
    addEventListener(n, fn) { if (!winListeners.has(n)) winListeners.set(n, new Set()); winListeners.get(n).add(fn); },
    removeEventListener(n, fn) { winListeners.get(n)?.delete(fn); },
  };
  try {
    const sent = [];
    const h = createHost({
      isCurrentGen: (g) => g === 1,
      sendHost: (kind, key, payload) => sent.push({ kind, key, len: payload.byteLength }),
    });
    // HC_SUB_SET (1): kind=15 (u8), key="" (u32 0), spec=[] (u32 0)
    h.exec(1, new Uint8Array([15, 0, 0, 0, 0, 0, 0, 0, 0]), 1);
    assert.equal(winListeners.get("pageshow")?.size, 1);
    for (const fn of winListeners.get("pageshow")) fn({ persisted: false });
    for (const fn of winListeners.get("pageshow")) fn({});
    assert.equal(sent.length, 0);
    for (const fn of winListeners.get("pageshow")) fn({ persisted: true });
    assert.deepEqual(sent, [{ kind: 15, key: "", len: 0 }]);
    // HC_SUB_DEL (2): kind=15, key=""
    h.exec(2, new Uint8Array([15, 0, 0, 0, 0]), 1);
    assert.equal(winListeners.get("pageshow")?.size, 0);
  } finally {
    if (origWin === undefined) delete globalThis.window; else globalThis.window = origWin;
  }
}

// ── 35. Host parity: HK_WIN_KEY in_widget, HC_RAF_ONCE dt_ms, HK_WIN_POINTER_DOWN capture ──
{
  const { createHost } = await import("./blood-host.js");
  const te = new TextEncoder();
  const mkW = () => {
    const buf = [];
    const push = (u8) => { for (const b of u8) buf.push(b); };
    const api = {
      u8(v) { buf.push(v & 255); return api; },
      u32(v) { const a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, v >>> 0, true); push(a); return api; },
      bytes(u8) { api.u32(u8.byteLength); push(u8); return api; },
      str(s) { return api.bytes(te.encode(s)); },
      done() { return new Uint8Array(buf); },
    };
    return api;
  };

  // Minimal selector matcher supporting tag, [attr], [attr="val"], and single-space descendant.
  const matchSimple = (el, sel) => {
    const m = /^([a-z0-9]*)((?:\[[^\]]+\])*)$/i.exec(sel.trim());
    if (!m) return false;
    if (m[1] && el.tagName.toLowerCase() !== m[1].toLowerCase()) return false;
    const attrRe = /\[([^\]=]+)(?:="([^"]*)")?\]/g;
    let am;
    while ((am = attrRe.exec(m[2]))) {
      const k = am[1], v = am[2];
      if (!(k in el.attrs)) return false;
      if (v !== undefined && el.attrs[k] !== v) return false;
    }
    return true;
  };
  const matchOne = (el, sel) => {
    const parts = sel.trim().split(/\s+/);
    let cur = el;
    if (!matchSimple(cur, parts[parts.length - 1])) return false;
    for (let i = parts.length - 2; i >= 0; i--) {
      cur = cur.parentElement;
      while (cur && !matchSimple(cur, parts[i])) cur = cur.parentElement;
      if (!cur) return false;
    }
    return true;
  };
  const mkNode = (tag, attrs = {}, parentElement = null) => ({
    nodeType: 1,
    tagName: tag.toUpperCase(),
    attrs,
    parentElement,
    isContentEditable: attrs.contenteditable === "true",
    matches(list) {
      return list.split(",").some((s) => matchOne(this, s));
    },
    closest(list) {
      const sels = list.split(",");
      for (let cur = this; cur; cur = cur.parentElement) {
        if (sels.some((s) => matchOne(cur, s))) return cur;
      }
      return null;
    },
  });

  const origWin = globalThis.window;
  const origRaf = globalThis.requestAnimationFrame;
  const origCaf = globalThis.cancelAnimationFrame;
  const origPerf = globalThis.performance;

  const added = [];
  const removed = [];
  const captureMap = new Map();
  const bubbleMap = new Map();
  const isCap = (opts) => (typeof opts === "boolean" ? opts : !!opts?.capture);
  const rafQ = new Map();
  let nextRid = 1;
  let perfNow = 1000;

  globalThis.window = {
    devicePixelRatio: 1,
    innerWidth: 1024,
    innerHeight: 768,
    scrollY: 0,
    addEventListener(name, fn, opts) {
      added.push({ name, fn, opts });
      const m = isCap(opts) ? captureMap : bubbleMap;
      if (!m.has(name)) m.set(name, new Set());
      m.get(name).add(fn);
    },
    removeEventListener(name, fn, opts) {
      removed.push({ name, fn, opts });
      const m = isCap(opts) ? captureMap : bubbleMap;
      m.get(name)?.delete(fn);
    },
  };
  globalThis.requestAnimationFrame = (cb) => { const id = nextRid++; rafQ.set(id, cb); return id; };
  globalThis.cancelAnimationFrame = (id) => { rafQ.delete(id); };
  globalThis.performance = { now: () => perfNow };

  try {
    // 1. HK_WIN_KEY in_widget vs in_control
    const keyFlags = [];
    const hxKey = createHost({
      root: null, nodeByKey: () => null, isMounted: () => true, isCurrentGen: (g) => g === 1,
      sendHost(kind, _key, pl) { if (kind === 8) keyFlags.push(pl[pl.length - 1]); },
    });
    hxKey.exec(1, mkW().u8(8).str("wk").bytes(new Uint8Array([0])).done(), 1);
    const fireKey = (ev) => {
      keyFlags.length = 0;
      for (const fn of bubbleMap.get("keydown")) fn({ key: "ArrowRight", ...ev });
      assert.equal(keyFlags.length, 1);
      const cf = keyFlags[0];
      return { ed: !!(cf & 1), ctrl: !!(cf & 2), dlg: !!(cf & 4), widget: !!(cf & 8) };
    };

    for (const el of [
      mkNode("button"),
      mkNode("a", { href: "/docs" }),
      mkNode("summary"),
      mkNode("button", { role: "tab" }),
    ]) {
      const f = fireKey({ target: el });
      assert.equal(f.ctrl, true, `${el.tagName} should be in_control`);
      assert.equal(f.widget, false, `${el.tagName} should not be in_widget`);
    }
    assert.deepEqual(fireKey({ target: mkNode("div", { role: "tab" }) }), { ed: false, ctrl: false, dlg: false, widget: false });

    const svgRoot = mkNode("svg");
    const widgetTargets = [
      mkNode("div", { role: "slider" }),
      mkNode("div", { role: "radio" }),
      mkNode("div", { role: "listbox" }),
      mkNode("div", { role: "spinbutton" }),
      mkNode("div", { role: "treegrid" }),
      mkNode("div", { role: "separator", tabindex: "0" }),
      mkNode("video", { controls: "" }),
      mkNode("audio", { controls: "" }),
      mkNode("div", { role: "img" }),
      mkNode("svg", { role: "button" }),
      mkNode("canvas", { role: "button" }),
      mkNode("g", { role: "button" }, svgRoot),
      mkNode("div", { "data-bw-keys": "" }),
      mkNode("input"),
    ];
    for (const el of widgetTargets) {
      const f = fireKey({ target: el });
      assert.equal(f.widget, true, `${el.tagName} ${JSON.stringify(el.attrs)} should be in_widget`);
    }
    // Non-focusable separator and media without controls are not keyboard-owned widgets.
    assert.equal(fireKey({ target: mkNode("div", { role: "separator" }) }).widget, false);
    assert.equal(fireKey({ target: mkNode("video") }).widget, false);
    assert.equal(fireKey({ target: mkNode("audio") }).widget, false);

    // composedPath()[0] takes precedence over retargeted e.target, and Text nodes unwrap to parentElement.
    const slider = mkNode("div", { role: "slider" });
    assert.equal(fireKey({ target: mkNode("div"), composedPath: () => [slider] }).widget, true);
    assert.equal(fireKey({ target: { nodeType: 3, parentElement: slider } }).widget, true);

    // Shadow DOM: composedPath crosses shadow boundaries (inner node has no parentElement to host).
    const shadowRoot = { nodeType: 11 };
    const innerBtn = mkNode("button");
    const dlgEl = mkNode("dialog");
    const dlgHost = mkNode("x-card", {}, dlgEl);
    assert.deepEqual(
      fireKey({ target: dlgHost, composedPath: () => [innerBtn, shadowRoot, dlgHost, dlgEl] }),
      { ed: false, ctrl: true, dlg: true, widget: false },
    );
    const keysHost = mkNode("x-keys", { "data-bw-keys": "" });
    assert.deepEqual(
      fireKey({ target: keysHost, composedPath: () => [innerBtn, shadowRoot, keysHost] }),
      { ed: false, ctrl: true, dlg: false, widget: true },
    );
    const edHost = mkNode("x-editor", { contenteditable: "true" });
    const innerSpan = mkNode("span");
    assert.deepEqual(
      fireKey({ target: edHost, composedPath: () => [innerSpan, shadowRoot, edHost] }),
      { ed: true, ctrl: true, dlg: false, widget: true },
    );
    hxKey.stop();

    // 2. HC_RAF_ONCE consecutive-frame dt_ms, idle reset, HK_RAF handoff, and [0, 100] clamping
    const dts = [];
    let onFrame = null;
    let hxRaf;
    hxRaf = createHost({
      root: null, nodeByKey: () => null, isMounted: () => true, isCurrentGen: (g) => g === 1,
      sendHost(kind, key, pl) {
        const dt = new DataView(pl.buffer, pl.byteOffset, pl.byteLength).getFloat32(8, true);
        dts.push({ kind, key, dt });
        onFrame?.(kind, key, dt);
      },
    });
    const stepRaf = (now) => {
      assert.equal(rafQ.size, 1);
      const [id, cb] = [...rafQ.entries()][0];
      rafQ.delete(id);
      perfNow = now;
      cb(now);
    };

    // 3-frame HC_RAF_ONCE chain where each callback spends +8 ms before re-requesting.
    let chain = 0;
    onFrame = () => {
      chain++;
      perfNow += 8;
      if (chain < 3) hxRaf.exec(28, mkW().str(`f${chain + 1}`).done(), 1);
    };
    perfNow = 990;
    hxRaf.exec(28, mkW().str("f1").done(), 1);
    stepRaf(1000);
    stepRaf(1016.67);
    stepRaf(1033.34);
    assert.equal(dts[0].dt, 10);
    assert.equal(dts[1].dt, Math.fround(16.67));
    assert.equal(dts[2].dt, Math.fround(16.67));
    assert.equal(rafQ.size, 0);

    // After going idle, a later HC_RAF_ONCE resets to performance.now().
    onFrame = null;
    perfNow = 5000;
    hxRaf.exec(28, mkW().str("idle").done(), 1);
    stepRaf(5012);
    assert.equal(dts[3].dt, 12);

    // Clamping to [0, 100].
    perfNow = 6000;
    hxRaf.exec(28, mkW().str("neg").done(), 1);
    stepRaf(5995);
    assert.equal(dts[4].dt, 0);
    perfNow = 6000;
    hxRaf.exec(28, mkW().str("big").done(), 1);
    stepRaf(6500);
    assert.equal(dts[5].dt, 100);

    // HK_RAF -> HC_RAF_ONCE handoff uses HK_RAF's frame timestamp, not post-work performance.now().
    dts.length = 0;
    onFrame = (kind) => {
      if (kind === 12) {
        perfNow += 9;
        hxRaf.exec(2, mkW().u8(12).str("").done(), 1);
        hxRaf.exec(28, mkW().str("handoff").done(), 1);
      }
    };
    hxRaf.exec(1, mkW().u8(12).str("").bytes(new Uint8Array(0)).done(), 1);
    stepRaf(7000);
    onFrame = null;
    stepRaf(7016.67);
    assert.equal(dts.length, 2);
    assert.equal(dts[1].kind, 41);
    assert.equal(dts[1].key, "handoff");
    assert.equal(dts[1].dt, Math.fround(16.67));

    // Throwing inside sendHost restores activeRafTs to null so a later idle HC_RAF_ONCE uses performance.now().
    dts.length = 0;
    onFrame = () => { throw new Error("boom"); };
    perfNow = 7990;
    hxRaf.exec(28, mkW().str("thrower").done(), 1);
    assert.throws(() => stepRaf(8000), /boom/);
    onFrame = null;
    perfNow = 8500;
    hxRaf.exec(28, mkW().str("after-throw").done(), 1);
    stepRaf(8515);
    assert.equal(dts[1].key, "after-throw");
    assert.equal(dts[1].dt, 15);

    // Nested/re-entrant rAF callback restores the outer frame timestamp cleanly.
    dts.length = 0;
    onFrame = (_kind, key) => {
      if (key === "outer") {
        perfNow = 9015;
        hxRaf.exec(28, mkW().str("inner").done(), 1);
        const [innerId, innerCb] = [...rafQ.entries()][0];
        rafQ.delete(innerId);
        perfNow = 9020;
        innerCb(9020);
        // Back in outer: activeRafTs must be 9010 again (not 9020 or null).
        perfNow = 9028;
        hxRaf.exec(28, mkW().str("from-outer").done(), 1);
      } else if (key === "inner") {
        perfNow = 9024;
        hxRaf.exec(28, mkW().str("from-inner").done(), 1);
      }
    };
    perfNow = 9000;
    hxRaf.exec(28, mkW().str("outer").done(), 1);
    stepRaf(9010);
    onFrame = null;
    assert.equal(rafQ.size, 2);
    const pending = [...rafQ.entries()];
    rafQ.clear();
    perfNow = 9030;
    for (const [, cb] of pending) cb(9030);
    const byKey = Object.fromEntries(dts.map((d) => [d.key, d.dt]));
    assert.equal(byKey.outer, 10);
    assert.equal(byKey.inner, 10);
    assert.equal(byKey["from-inner"], 10);
    assert.equal(byKey["from-outer"], 20);
    // After outer exits, activeRafTs is null again.
    dts.length = 0;
    perfNow = 9500;
    hxRaf.exec(28, mkW().str("after-nested").done(), 1);
    stepRaf(9507);
    assert.equal(dts[0].dt, 7);

    // Module-level activeRafTs is shared across sibling createHost instances.
    const dtsB = [];
    const hxRafB = createHost({
      root: null, nodeByKey: () => null, isMounted: () => true, isCurrentGen: (g) => g === 1,
      sendHost(kind, key, pl) {
        const dt = new DataView(pl.buffer, pl.byteOffset, pl.byteLength).getFloat32(8, true);
        dtsB.push({ kind, key, dt });
      },
    });
    onFrame = () => {
      perfNow = 10006;
      hxRafB.exec(28, mkW().str("cross").done(), 1);
    };
    perfNow = 9990;
    hxRaf.exec(28, mkW().str("src").done(), 1);
    stepRaf(10000);
    onFrame = null;
    stepRaf(10016);
    assert.deepEqual(dtsB, [{ kind: 41, key: "cross", dt: 16 }]);
    hxRafB.stop();
    hxRaf.stop();

    // 3. HK_WIN_POINTER_DOWN uses capture + passive and survives target/bubble stopPropagation().
    added.length = 0;
    removed.length = 0;
    const ptrSeen = [];
    const hxPtr = createHost({
      root: null, nodeByKey: () => null, isMounted: () => true, isCurrentGen: (g) => g === 1,
      sendHost(kind, _key, pl) { if (kind === 9) ptrSeen.push(pl.slice()); },
    });
    hxPtr.exec(1, mkW().u8(9).str("").bytes(new Uint8Array(0)).done(), 1);
    assert.equal(added.length, 1);
    assert.equal(added[0].name, "pointerdown");
    assert.deepEqual(added[0].opts, { capture: true, passive: true });
    assert.equal(captureMap.get("pointerdown")?.size, 1);
    assert.equal(bubbleMap.get("pointerdown")?.size ?? 0, 0);

    // Simulate capture -> target (stopPropagation) -> bubble.
    let stopped = false;
    let bubbleRan = false;
    const ev = { button: 0, clientX: 12, clientY: 34, pointerType: "mouse", stopPropagation() { stopped = true; } };
    for (const fn of captureMap.get("pointerdown") || []) { if (!stopped) fn(ev); }
    ev.stopPropagation();
    for (const fn of bubbleMap.get("pointerdown") || []) { if (!stopped) { bubbleRan = true; fn(ev); } }
    assert.equal(ptrSeen.length, 1);
    assert.equal(bubbleRan, false);

    hxPtr.stopSubs();
    assert.equal(removed.length, 1);
    assert.equal(removed[0].name, "pointerdown");
    assert.equal(removed[0].fn, added[0].fn);
    assert.deepEqual(removed[0].opts, { capture: true });
    assert.equal(captureMap.get("pointerdown").size, 0);
    hxPtr.stop();
  } finally {
    if (origWin === undefined) delete globalThis.window; else globalThis.window = origWin;
    if (origRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = origRaf;
    if (origCaf === undefined) delete globalThis.cancelAnimationFrame; else globalThis.cancelAnimationFrame = origCaf;
    if (origPerf === undefined) delete globalThis.performance; else globalThis.performance = origPerf;
  }
}

// ── 38. blood-host: HC_READ_FILES (31), HC_DOWNLOAD (32), HC_SANDBOX_HTML (33) ──
{
  const { createHost } = await import("./blood-host.js");
  const te = new TextEncoder();
  const td = new TextDecoder();
  const mkW = () => {
    const buf = [];
    const push = (u8) => { for (const b of u8) buf.push(b); };
    const api = {
      u8(v) { buf.push(v & 255); return api; },
      u32(v) { const a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, v >>> 0, true); push(a); return api; },
      u64(v) { const a = new Uint8Array(8); new DataView(a.buffer).setBigUint64(0, BigInt(v), true); push(a); return api; },
      bytes(u8) { api.u32(u8.byteLength); push(u8); return api; },
      str(s) { return api.bytes(te.encode(s)); },
      done() { return new Uint8Array(buf); },
    };
    return api;
  };
  const mkR = (u8) => {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let p = 0;
    return {
      u8: () => u8[p++],
      u32: () => { const v = dv.getUint32(p, true); p += 4; return v; },
      u64: () => { const v = dv.getBigUint64(p, true); p += 8; return v; },
      i64: () => { const v = dv.getBigInt64(p, true); p += 8; return v; },
      bytes() { const n = this.u32(); const s = u8.subarray(p, p + n); p += n; return s; },
      str() { return td.decode(this.bytes()); },
      rem: () => u8.byteLength - p,
    };
  };
  const flush = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  };

  const origDoc = globalThis.document;
  const origURL = globalThis.URL;
  const origSetTimeout = globalThis.setTimeout;
  const origWin = globalThis.window;

  let readCalls = 0;
  const mkFile = (name, type, bytes, opts = {}) => ({
    name,
    type,
    size: opts.reportedSize ?? bytes.byteLength,
    lastModified: opts.lastModified ?? 1700000000000,
    async arrayBuffer() {
      readCalls++;
      if (opts.fail) throw new Error(opts.fail);
      return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    },
  });

  const fileInput = { tagName: "INPUT", type: "file", files: [] };
  const textInput = { tagName: "INPUT", type: "text", files: [mkFile("a", "text/plain", te.encode("x"))] };
  const divEl = { tagName: "DIV", files: [], attrs: new Map(), setAttribute(k, v) { this.attrs.set(k, v); } };

  const mkIframe = () => {
    const ops = [];
    const attrs = new Map();
    let srcdocVal = null;
    return {
      tagName: "IFRAME",
      ops,
      attrs,
      setAttribute(k, v) { ops.push(["attr", k, v]); attrs.set(k, v); },
      removeAttribute(k) { ops.push(["rm", k]); attrs.delete(k); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      get srcdoc() { return srcdocVal; },
      set srcdoc(v) { ops.push(["srcdoc", v]); srcdocVal = v; },
    };
  };
  const iframe = mkIframe();
  const outsideIframe = mkIframe();
  const insideSet = new Set([fileInput, textInput, divEl, iframe]);
  const root = {
    contains: (el) => insideSet.has(el),
    querySelector: (sel) => {
      if (sel === "#f") return fileInput;
      if (sel === "#t") return textInput;
      if (sel === "#d") return divEl;
      if (sel === "#fr") return iframe;
      return null;
    },
    querySelectorAll: (sel) => (sel === "iframe" ? [iframe] : []),
  };

  const createdAnchors = [];
  const createdBlobs = [];
  const revokedUrls = [];
  const timers = [];
  const navCalls = [];
  let blobSeq = 0;
  let supportDownload = true;

  globalThis.document = {
    querySelector: (sel) => (sel === "#outside" ? outsideIframe : null),
    createElement: (tag) => {
      const attrs = new Map();
      const a = {
        tagName: tag.toUpperCase(),
        attrs,
        clicks: 0,
        parentNode: null,
        setAttribute(k, v) { attrs.set(k, v); },
        getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
        click() { this.clicks++; },
      };
      if (supportDownload) a.download = "";
      createdAnchors.push(a);
      return a;
    },
  };
  globalThis.window = {
    location: { assign: (u) => navCalls.push(u), replace: (u) => navCalls.push(u) },
    open: (u) => navCalls.push(u),
  };
  globalThis.URL = Object.assign(function () {}, {
    createObjectURL(blob) {
      createdBlobs.push(blob);
      return `blob:test/${++blobSeq}`;
    },
    revokeObjectURL(u) { revokedUrls.push(u); },
  });
  globalThis.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };

  try {
    const sent = [];
    let gen = 1;
    const hx = createHost({
      root,
      nodeByKey: () => null,
      isMounted: () => true,
      isCurrentGen: (g) => g === gen,
      sendHost: (kind, key, pl) => sent.push({ kind, key, pl: pl.slice() }),
    });

    // 1. HC_READ_FILES: ok (2 files)
    fileInput.files = [
      mkFile("hello.txt", "text/plain", te.encode("hello"), { lastModified: 123456 }),
      mkFile("bin.dat", "application/octet-stream", new Uint8Array([1, 2, 3]), { lastModified: -5 }),
    ];
    hx.exec(31, mkW().str("k1").u8(2).str("#f").u64(1024n).u32(4).done(), 1);
    assert.equal(sent.length, 0); // always async
    await flush();
    assert.equal(sent.length, 1);
    assert.equal(sent[0].kind, 42);
    assert.equal(sent[0].key, "k1");
    {
      const r = mkR(sent[0].pl);
      assert.equal(r.u8(), 0);
      assert.equal(r.u32(), 2);
      assert.equal(r.str(), "hello.txt");
      assert.equal(r.str(), "text/plain");
      assert.equal(r.u64(), 5n);
      assert.equal(r.i64(), 123456n);
      assert.deepEqual(r.bytes(), te.encode("hello"));
      assert.equal(r.str(), "bin.dat");
      assert.equal(r.str(), "application/octet-stream");
      assert.equal(r.u64(), 3n);
      assert.equal(r.i64(), -5n);
      assert.deepEqual(r.bytes(), new Uint8Array([1, 2, 3]));
      assert.equal(r.rem(), 0);
    }

    // 2. HC_READ_FILES: TooMany (before arrayBuffer)
    sent.length = 0; readCalls = 0;
    hx.exec(31, mkW().str("k2").u8(2).str("#f").u64(1024n).u32(1).done(), 1);
    await flush();
    assert.equal(readCalls, 0);
    {
      const r = mkR(sent[0].pl);
      assert.equal(r.u8(), 3);
      assert.equal(r.u32(), 2);
      assert.equal(r.u32(), 1);
    }

    // 3. HC_READ_FILES: TooLarge (single & combined total, before arrayBuffer) + lying size re-check
    sent.length = 0; readCalls = 0;
    hx.exec(31, mkW().str("k3").u8(2).str("#f").u64(6n).u32(4).done(), 1);
    await flush();
    assert.equal(readCalls, 0);
    {
      const r = mkR(sent[0].pl);
      assert.equal(r.u8(), 2);
      assert.equal(r.str(), "bin.dat");
      assert.equal(r.u64(), 8n);
      assert.equal(r.u64(), 6n);
    }

    sent.length = 0; readCalls = 0;
    fileInput.files = [mkFile("lie.bin", "", new Uint8Array(10), { reportedSize: 2 })];
    hx.exec(31, mkW().str("k3b").u8(2).str("#f").u64(5n).u32(4).done(), 1);
    await flush();
    assert.equal(readCalls, 1);
    {
      const r = mkR(sent[0].pl);
      assert.equal(r.u8(), 2);
      assert.equal(r.str(), "lie.bin");
      assert.equal(r.u64(), 10n);
      assert.equal(r.u64(), 5n);
    }

    // 4. HC_READ_FILES: NotFound (missing, input[type=text], non-input)
    sent.length = 0;
    hx.exec(31, mkW().str("nf1").u8(2).str("#missing").u64(100n).u32(4).done(), 1);
    hx.exec(31, mkW().str("nf2").u8(2).str("#t").u64(100n).u32(4).done(), 1);
    hx.exec(31, mkW().str("nf3").u8(2).str("#d").u64(100n).u32(4).done(), 1);
    await flush();
    assert.equal(sent.length, 3);
    for (const s of sent) assert.deepEqual(s.pl, new Uint8Array([1]));

    // 5. HC_READ_FILES: ReadFailed + stale gen suppressed
    sent.length = 0;
    fileInput.files = [mkFile("bad.txt", "text/plain", new Uint8Array(0), { fail: "boom" })];
    hx.exec(31, mkW().str("rf").u8(2).str("#f").u64(100n).u32(4).done(), 1);
    await flush();
    {
      const r = mkR(sent[0].pl);
      assert.equal(r.u8(), 4);
      assert.equal(r.str(), "boom");
    }

    sent.length = 0;
    fileInput.files = [mkFile("ok.txt", "text/plain", te.encode("ok"))];
    hx.exec(31, mkW().str("stale").u8(2).str("#f").u64(100n).u32(4).done(), 1);
    gen = 2;
    await flush();
    assert.equal(sent.length, 0);

    // 5b. HC_READ_FILES: out-of-order replies on the same key drop the stale read
    {
      sent.length = 0;
      let resolveSlow;
      const slowFile = {
        name: "slow.txt", type: "text/plain", size: 4, lastModified: 0,
        arrayBuffer: () => new Promise((res) => { resolveSlow = res; }),
      };
      fileInput.files = [slowFile];
      hx.exec(31, mkW().str("ooo").u8(2).str("#f").u64(100n).u32(4).done(), 2);
      await flush();
      fileInput.files = [mkFile("fast.txt", "text/plain", te.encode("fast"))];
      hx.exec(31, mkW().str("ooo").u8(2).str("#f").u64(100n).u32(4).done(), 2);
      await flush();
      const slowBytes = te.encode("slow");
      resolveSlow(slowBytes.buffer.slice(slowBytes.byteOffset, slowBytes.byteOffset + slowBytes.byteLength));
      await flush();
      assert.equal(sent.length, 1);
      const r = mkR(sent[0].pl);
      assert.equal(r.u8(), 0);
      assert.equal(r.u32(), 1);
      assert.equal(r.str(), "fast.txt");
    }

    // 5c. HC_READ_FILES: throw inside sendHost does not emit a second ReadFailed reply
    {
      const calls = [];
      const caught = [];
      const onRej = (e) => caught.push(e);
      process.on("unhandledRejection", onRej);
      const hxThrow = createHost({
        root,
        nodeByKey: () => null,
        isMounted: () => true,
        isCurrentGen: () => true,
        sendHost: (kind, key, pl) => {
          calls.push({ kind, key, tag: pl[0] });
          throw new Error("applyPatch boom");
        },
      });
      try {
        fileInput.files = [mkFile("ok.txt", "text/plain", te.encode("ok"))];
        hxThrow.exec(31, mkW().str("once").u8(2).str("#f").u64(100n).u32(4).done(), 1);
        await flush();
        await new Promise((r) => origSetTimeout(r, 0));
        assert.deepEqual(calls, [{ kind: 42, key: "once", tag: 0 }]);
        assert.equal(caught.length, 1);
      } finally {
        process.off("unhandledRejection", onRej);
        hxThrow.stop();
      }
    }

    // 6. HC_DOWNLOAD: filename/bidi & MIME sanitization, detached <a download>, 40s revoke, no-download guard
    hx.exec(32, mkW().str("../../etc/passwd").str("text/plain;charset=utf-8").bytes(te.encode("data")).done(), 2);
    hx.exec(32, mkW().str("..\\..\\.secret\r\n.txt ").str("text/html\r\nX-Evil: 1").bytes(new Uint8Array([1])).done(), 2);
    hx.exec(32, mkW().str(".../").str("").bytes(new Uint8Array([2])).done(), 2);
    hx.exec(32, mkW().str("report\u202Efdp\u200F.exe").str("application/octet-stream").bytes(new Uint8Array([3])).done(), 2);
    supportDownload = false;
    hx.exec(32, mkW().str("skip.txt").str("text/plain").bytes(new Uint8Array([4])).done(), 2);
    supportDownload = true;
    assert.equal(createdAnchors.length, 5);
    assert.equal(createdAnchors[0].getAttribute("download"), "passwd");
    assert.equal(createdAnchors[0].getAttribute("href"), "blob:test/1");
    assert.equal(createdAnchors[0].parentNode, null);
    assert.equal(createdAnchors[0].clicks, 1);
    assert.equal(createdBlobs[0].type, "text/plain;charset=utf-8");
    assert.equal(createdAnchors[1].getAttribute("download"), "secret.txt");
    assert.equal(createdBlobs[1].type, "application/octet-stream");
    assert.equal(createdAnchors[2].getAttribute("download"), "download");
    assert.equal(createdBlobs[2].type, "application/octet-stream");
    assert.equal(createdAnchors[3].getAttribute("download"), "reportfdp.exe");
    assert.equal(createdAnchors[3].clicks, 1);
    assert.equal(createdAnchors[4].clicks, 0);
    assert.equal(navCalls.length, 0);
    assert.equal(timers.length, 5);
    for (const t of timers) { assert.equal(t.ms, 40000); t.fn(); }
    assert.deepEqual(revokedUrls, ["blob:test/1", "blob:test/2", "blob:test/3", "blob:test/4", "blob:test/5"]);

    // 7. HC_SANDBOX_HTML: sets sandbox + referrerpolicy BEFORE srcdoc, strict allowlist, ignores non-IFRAME & outside
    hx.exec(33, mkW().u8(2).str("#fr").u8(0).str("<p>safe</p>").done(), 2);
    assert.deepEqual(iframe.ops, [
      ["attr", "sandbox", ""],
      ["attr", "referrerpolicy", "no-referrer"],
      ["srcdoc", "<p>safe</p>"],
    ]);

    iframe.ops.length = 0;
    // Even with all 8 bits set (0xff), only the 4 allowlisted tokens are emitted; never allow-same-origin.
    hx.exec(33, mkW().u8(2).str("#fr").u8(0xff).str("<b>x</b>").done(), 2);
    assert.deepEqual(iframe.ops, [
      ["attr", "sandbox", "allow-scripts allow-forms allow-popups allow-modals"],
      ["attr", "referrerpolicy", "no-referrer"],
      ["srcdoc", "<b>x</b>"],
    ]);
    assert.equal(iframe.getAttribute("sandbox").includes("allow-same-origin"), false);

    // Non-IFRAME and iframe outside island root are ignored.
    hx.exec(33, mkW().u8(2).str("#d").u8(1).str("<p>no</p>").done(), 2);
    assert.equal(divEl.attrs.size, 0);
    assert.equal(divEl.srcdoc, undefined);
    hx.exec(33, mkW().u8(3).str("#outside").u8(1).str("<p>no</p>").done(), 2);
    assert.equal(outsideIframe.ops.length, 0);

    // HC_SET_ATTR (24) and HC_SET_ATTR_ALL (25) cannot overwrite or remove sandbox.
    const before = iframe.getAttribute("sandbox");
    hx.exec(24, mkW().u8(2).str("#fr").str("sandbox").u8(1).str("allow-same-origin allow-scripts").done(), 2);
    hx.exec(24, mkW().u8(2).str("#fr").str("SANDBOX").u8(0).str("").done(), 2);
    hx.exec(25, mkW().str("iframe").u8(0).str("sandbox").u8(1).str("allow-same-origin").done(), 2);
    assert.equal(iframe.getAttribute("sandbox"), before);

    hx.stop();
  } finally {
    if (origDoc === undefined) delete globalThis.document; else globalThis.document = origDoc;
    if (origURL === undefined) delete globalThis.URL; else globalThis.URL = origURL;
    if (origSetTimeout === undefined) delete globalThis.setTimeout; else globalThis.setTimeout = origSetTimeout;
    if (origWin === undefined) delete globalThis.window; else globalThis.window = origWin;
  }
}

// ── 36. blood-host: HK_SOCKET (16), HC_WS_SEND (29), HC_WS_CLOSE (30) ──
{
  const { createHost } = await import("./blood-host.js");
  const origWs = globalThis.WebSocket;
  const origLoc = globalThis.location;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;
  const te = new TextEncoder();
  const td = new TextDecoder();

  const mkW = () => {
    const out = [];
    const api = {
      u8(v) { out.push(v & 255); return api; },
      u16(v) { out.push(v & 255, (v >>> 8) & 255); return api; },
      u32(v) { out.push(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255); return api; },
      bytes(b) { api.u32(b.byteLength); for (const x of b) out.push(x); return api; },
      str(s) { return api.bytes(te.encode(s)); },
      done() { return new Uint8Array(out); },
    };
    return api;
  };
  const wsSpec = (sockKey, url, opts = {}) => {
    const protos = opts.protocols || [];
    const w = mkW().str(sockKey).str(url).u32(protos.length);
    for (const p of protos) w.str(p);
    return w
      .u8(opts.reconnect ? 1 : 0)
      .u32(opts.minMs ?? 500)
      .u32(opts.maxMs ?? 10000)
      .u32(opts.maxQueue ?? 64)
      .done();
  };
  const setSock = (hx, subKey, sockKey, url, opts, gen = 1) => {
    hx.exec(1, mkW().u8(16).str(subKey).bytes(wsSpec(sockKey, url, opts)).done(), gen);
  };
  const sendText = (hx, key, text, gen = 1) => {
    hx.exec(29, mkW().str(key).u8(0).str(text).done(), gen);
  };
  const sendBin = (hx, key, bytes, gen = 1) => {
    hx.exec(29, mkW().str(key).u8(1).bytes(bytes).done(), gen);
  };
  const closeSock = (hx, key, code, reason = "", gen = 1) => {
    hx.exec(30, mkW().str(key).u16(code).str(reason).done(), gen);
  };
  const decodeEv = (pl) => {
    const dv = new DataView(pl.buffer, pl.byteOffset, pl.byteLength);
    let p = 0;
    const u8 = () => pl[p++];
    const u16 = () => { const v = dv.getUint16(p, true); p += 2; return v; };
    const u32 = () => { const v = dv.getUint32(p, true); p += 4; return v; };
    const bytes = () => { const n = u32(); const s = pl.slice(p, p + n); p += n; return s; };
    const str = () => td.decode(bytes());
    const tag = u8();
    if (tag === 0) return { type: "open", protocol: str() };
    if (tag === 1) return { type: "text", data: str() };
    if (tag === 2) return { type: "binary", data: [...bytes()] };
    if (tag === 3) return { type: "error", msg: str() };
    if (tag === 4) return { type: "closed", code: u16(), reason: str(), clean: u8() === 1 };
    throw new Error(`unexpected tag ${tag}`);
  };
  const flushMicro = () => new Promise((r) => queueMicrotask(r));

  const created = [];
  class MockWebSocket {
    constructor(url, protocols) {
      this.url = url;
      this.protocols = protocols;
      this.binaryType = "blob";
      this.readyState = 0;
      this.protocol = "";
      this.sent = [];
      this.closes = [];
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      this.onclose = null;
      created.push(this);
    }
    send(data) {
      if (this.readyState !== 1) throw new Error("not open");
      this.sent.push(data);
    }
    close(code, reason) {
      this.closes.push({ code, reason });
      this.readyState = 3;
    }
  }

  let nextTimer = 1;
  const timers = new Map();
  globalThis.WebSocket = MockWebSocket;
  globalThis.location = { href: "https://app.example/room/1" };
  globalThis.setTimeout = (fn, ms) => { const id = nextTimer++; timers.set(id, { fn, ms }); return id; };
  globalThis.clearTimeout = (id) => { timers.delete(id); };

  try {
    let curGen = 1;
    const events = [];
    const hx = createHost({
      root: null,
      nodeByKey: () => null,
      isMounted: () => true,
      isCurrentGen: (g) => g === curGen,
      sendHost(kind, key, pl) {
        if (kind === 16) events.push({ key, ev: decodeEv(pl) });
      },
    });

    // 1. Unsafe URLs rejected without constructing WebSocket or throwing.
    for (const bad of ["javascript:alert(1)", "//evil.test/ws", "/\\evil.test/ws", "http://app.example/ws", "https://app.example/ws", "data:text/plain,x", "/ws\r\n", ""]) {
      setSock(hx, "bad", "bad", bad);
    }
    // Only the last "bad" remains unclosed before microtask; wait and confirm Error("invalid url").
    await flushMicro();
    assert.equal(created.length, 0);
    assert.deepEqual(events, [{ key: "bad", ev: { type: "error", msg: "invalid url" } }]);
    events.length = 0;
    hx.exec(2, mkW().u8(16).str("bad").done(), 1);

    // 2. Same-turn send before HK_SOCKET, relative https -> wss resolution, CONNECTING queue + max_queue cap.
    sendText(hx, "chat", "pre");
    setSock(hx, "4:chat", "chat", "/ws?room=1", { protocols: ["v1"], maxQueue: 2 });
    assert.equal(created.length, 1);
    const ws1 = created[0];
    assert.equal(ws1.url, "wss://app.example/ws?room=1");
    assert.deepEqual(ws1.protocols, ["v1"]);
    assert.equal(ws1.binaryType, "arraybuffer");

    const srcBuf = new Uint8Array([10, 20, 30]);
    sendBin(hx, "chat", srcBuf);
    srcBuf[0] = 99; // Ensure queued binary frame was copied.
    sendText(hx, "chat", "overflow"); // 3rd frame exceeds maxQueue=2.
    sendText(hx, "chat", "overflow2"); // Same overflow episode: must not re-emit error.
    await flushMicro();
    assert.deepEqual(events, [{ key: "4:chat", ev: { type: "error", msg: "send queue full" } }]);
    events.length = 0;

    // Open flushes queued frames in order and delivers Open with selected protocol.
    ws1.readyState = 1;
    ws1.protocol = "v1";
    ws1.onopen();
    assert.equal(ws1.sent.length, 2);
    assert.equal(ws1.sent[0], "pre");
    assert.deepEqual([...ws1.sent[1]], [10, 20, 30]);
    assert.deepEqual(events, [{ key: "4:chat", ev: { type: "open", protocol: "v1" } }]);
    events.length = 0;

    // Text, Binary, Error, and send while OPEN (flushed on microtask).
    sendText(hx, "chat", "live");
    await Promise.resolve();
    assert.equal(ws1.sent[2], "live");
    ws1.onmessage({ data: "pong" });
    ws1.onmessage({ data: new Uint8Array([7, 8, 9]).buffer });
    ws1.onerror(new Error("net"));
    assert.deepEqual(events, [
      { key: "4:chat", ev: { type: "text", data: "pong" } },
      { key: "4:chat", ev: { type: "binary", data: [7, 8, 9] } },
      { key: "4:chat", ev: { type: "error", msg: "socket error" } },
    ]);
    events.length = 0;

    // 3. Spec change (same subKey) closes old socket and opens new one (http -> ws).
    globalThis.location = { href: "http://localhost:3000/" };
    setSock(hx, "4:chat", "chat", "/ws2", { reconnect: true, minMs: 100, maxMs: 350 });
    assert.deepEqual(ws1.closes, [{ code: 1000, reason: undefined }]);
    assert.equal(ws1.onmessage, null);
    assert.equal(created.length, 2);
    const ws2 = created[1];
    assert.equal(ws2.url, "ws://localhost:3000/ws2");

    // 4. Exponential backoff reconnect (100 -> 200 -> 350 cap), reset on open, skipped on 1008.
    ws2.onclose({ code: 1006, reason: "lost", wasClean: false });
    assert.deepEqual(events, [{ key: "4:chat", ev: { type: "closed", code: 1006, reason: "lost", clean: false } }]);
    events.length = 0;
    assert.equal(timers.size, 1);
    let [tid, t] = [...timers.entries()][0];
    assert.equal(t.ms, 100);
    timers.delete(tid); t.fn();
    assert.equal(created.length, 3);

    created[2].onclose({ code: 1011, reason: "", wasClean: false });
    [tid, t] = [...timers.entries()][0];
    assert.equal(t.ms, 200);
    timers.delete(tid); t.fn();
    assert.equal(created.length, 4);

    created[3].onclose({ code: 1011, reason: "", wasClean: false });
    [tid, t] = [...timers.entries()][0];
    assert.equal(t.ms, 350);
    timers.delete(tid); t.fn();
    assert.equal(created.length, 5);

    // Opening resets backoff to minMs (100).
    created[4].readyState = 1;
    created[4].onopen();
    created[4].onclose({ code: 1006, reason: "", wasClean: false });
    [tid, t] = [...timers.entries()][0];
    assert.equal(t.ms, 100);
    timers.delete(tid); t.fn();
    assert.equal(created.length, 6);

    // 5. HC_WS_CLOSE clamps invalid code -> 1000, truncates reason <= 123 UTF-8 bytes on char boundary, suppresses reconnect.
    const ws6 = created[5];
    ws6.readyState = 1;
    const longReason = "a".repeat(122) + "é"; // 124 UTF-8 bytes -> "a".repeat(122)
    closeSock(hx, "chat", 1006, longReason);
    assert.equal(ws6.closes.length, 1);
    assert.equal(ws6.closes[0].code, 1000);
    assert.equal(ws6.closes[0].reason, "a".repeat(122));
    assert.ok(te.encode(ws6.closes[0].reason).byteLength <= 123);
    ws6.onclose({ code: 1006, reason: "", wasClean: false });
    assert.equal(timers.size, 0);

    // Valid app close code 4001 is preserved; 1008 does not reconnect.
    setSock(hx, "4:app", "app", "wss://example.com/s", { reconnect: true, minMs: 50, maxMs: 200 });
    const ws7 = created[6];
    ws7.readyState = 1;
    closeSock(hx, "app", 4001, "done");
    assert.deepEqual(ws7.closes, [{ code: 4001, reason: "done" }]);

    setSock(hx, "4:pol", "pol", "wss://example.com/p", { reconnect: true, minMs: 50, maxMs: 200 });
    created[7].onclose({ code: 1008, reason: "policy", wasClean: true });
    assert.equal(timers.size, 0);

    // 6. Stale pendingWs send without a same-turn HK_SOCKET is discarded on microtask.
    sendText(hx, "ghost", "stale");
    await flushMicro();
    setSock(hx, "5:ghost", "ghost", "wss://example.com/g", { reconnect: true, minMs: 75, maxMs: 200 });
    const ws9 = created[8];
    ws9.readyState = 1;
    ws9.onopen();
    assert.equal(ws9.sent.length, 0);

    // 7. Same-turn HC_WS_SEND + DEL old + SET new (room A -> room B) delivers only to B.
    setSock(hx, "4:room", "room", "wss://example.com/room-a");
    const wsRoomA = created[created.length - 1];
    wsRoomA.readyState = 1;
    wsRoomA.onopen();
    sendText(hx, "room", "hello-b");
    hx.exec(2, mkW().u8(16).str("4:room").done(), 1);
    setSock(hx, "4:room", "room", "wss://example.com/room-b");
    const wsRoomB = created[created.length - 1];
    await Promise.resolve();
    assert.equal(wsRoomA.sent.length, 0);
    assert.equal(wsRoomB.sent.length, 0);
    wsRoomB.readyState = 1;
    wsRoomB.onopen();
    assert.deepEqual(wsRoomB.sent, ["hello-b"]);

    // 8. Same-turn HC_WS_SEND("bye") + HC_WS_CLOSE(4001) sends "bye" before closing.
    sendText(hx, "room", "bye");
    closeSock(hx, "room", 4001, "leaving");
    assert.deepEqual(wsRoomB.sent, ["hello-b", "bye"]);
    assert.deepEqual(wsRoomB.closes, [{ code: 4001, reason: "leaving" }]);
    await Promise.resolve();
    assert.deepEqual(wsRoomB.sent, ["hello-b", "bye"]);

    // 9. reconnect_min_ms floor (100 ms), queuing during reconnect backoff, and overflow reset on open.
    events.length = 0;
    setSock(hx, "4:bo", "bo", "wss://example.com/bo", { reconnect: true, minMs: 0, maxMs: 50, maxQueue: 1 });
    const wsBo1 = created[created.length - 1];
    wsBo1.onclose({ code: 1006, reason: "", wasClean: false });
    events.length = 0;
    assert.equal(timers.size, 1);
    [tid, t] = [...timers.entries()][0];
    assert.equal(t.ms, 100);
    sendText(hx, "bo", "during-backoff");
    sendText(hx, "bo", "drop-1");
    sendText(hx, "bo", "drop-2");
    await flushMicro();
    assert.deepEqual(events, [{ key: "4:bo", ev: { type: "error", msg: "send queue full" } }]);
    events.length = 0;
    timers.delete(tid); t.fn();
    const wsBo2 = created[created.length - 1];
    wsBo2.readyState = 1;
    wsBo2.onopen();
    assert.deepEqual(wsBo2.sent, ["during-backoff"]);
    // After draining on open, a subsequent overflow episode emits again.
    wsBo2.onclose({ code: 1006, reason: "", wasClean: false });
    events.length = 0;
    [tid, t] = [...timers.entries()][0];
    assert.equal(t.ms, 100); // maxMs was also clamped to >= minMs (100).
    sendText(hx, "bo", "again-1");
    sendText(hx, "bo", "again-drop");
    await flushMicro();
    assert.deepEqual(events, [{ key: "4:bo", ev: { type: "error", msg: "send queue full" } }]);
    events.length = 0;
    hx.exec(2, mkW().u8(16).str("4:bo").done(), 1);
    assert.equal(timers.size, 0);

    // 10. new WebSocket(...) constructor throw reports "connect failed" (not "invalid url").
    globalThis.WebSocket = class { constructor() { throw new Error("blocked"); } };
    setSock(hx, "4:err", "err", "wss://example.com/blocked");
    await flushMicro();
    assert.deepEqual(events, [{ key: "4:err", ev: { type: "error", msg: "connect failed" } }]);
    events.length = 0;
    hx.exec(2, mkW().u8(16).str("4:err").done(), 1);
    globalThis.WebSocket = MockWebSocket;

    // 11. stopSubs() clears pending reconnect timers, pendingWs, and closes active sockets.
    ws9.onclose({ code: 1006, reason: "", wasClean: false });
    assert.equal(timers.size, 1);
    setSock(hx, "4:live", "live", "wss://example.com/l");
    const ws10 = created[created.length - 1];
    ws10.readyState = 1;
    sendText(hx, "live", "never-sent");
    hx.stopSubs();
    await flushMicro();
    assert.equal(ws10.sent.length, 0);
    assert.equal(timers.size, 0);
    assert.deepEqual(ws10.closes, [{ code: 1000, reason: undefined }]);
    hx.stop();
  } finally {
    if (origWs === undefined) delete globalThis.WebSocket; else globalThis.WebSocket = origWs;
    if (origLoc === undefined) delete globalThis.location; else globalThis.location = origLoc;
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
  }
}

// 37. blood-tap.js: doc-attr remember restore + aria-pressed + safety, tab query-param restore, and tab arrow keys.
{
  const origDoc = globalThis.document;
  const origCSS = globalThis.CSS;
  const origLoc = globalThis.location;
  const origHist = globalThis.history;
  const origAddEL = globalThis.addEventListener;
  const origStorageDesc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");

  const matchSel = (el, sel) => {
    const parts = [...sel.matchAll(/\[([a-z0-9-]+)(?:="((?:\\.|[^"\\])*)")?\]/gi)];
    if (!parts.length) return false;
    return parts.every(([, k, v]) => {
      const cur = el.getAttribute(k);
      if (v === undefined) return cur !== null;
      return cur === v.replace(/\\(.)/g, "$1");
    });
  };

  let focused = null;
  const mkEl = (initAttrs = {}, extra = {}) => {
    const attrs = new Map(Object.entries(initAttrs));
    const el = {
      hidden: false,
      disabled: false,
      dataset: {},
      ...extra,
      getAttribute: (k) => attrs.get(k) ?? null,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      removeAttribute: (k) => attrs.delete(k),
      closest: (sel) => (matchSel(el, sel) ? el : null),
      focus: () => { focused = el; },
    };
    return el;
  };

  let seq = 0;
  const loadTap = async ({ nodes, href, storage, throwStorage = false, throwReplace = false }) => {
    const listeners = new Map();
    const winListeners = new Map();
    let docAdds = 0;
    let winAdds = 0;
    const docEl = mkEl();
    const replaced = [];
    focused = null;
    globalThis.CSS = { escape: (s) => String(s).replace(/["\\]/g, "\\$&") };
    globalThis.addEventListener = (type, fn) => {
      winAdds++;
      winListeners.set(type, fn);
    };
    globalThis.document = {
      documentElement: docEl,
      addEventListener(type, fn) { docAdds++; listeners.set(type, fn); },
      querySelectorAll(sel) { return nodes.filter((n) => matchSel(n, sel)); },
    };
    const setHref = (nextHref) => {
      const u = new URL(nextHref);
      globalThis.location = { href: u.href, search: u.search };
    };
    if (href === undefined) {
      delete globalThis.location;
    } else {
      setHref(href);
    }
    globalThis.history = {
      replaceState(_s, _t, url) {
        if (throwReplace) throw new Error("SecurityError");
        const next = String(url);
        replaced.push(next);
        setHref(next);
      },
    };
    if (throwStorage) {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        get() { throw new Error("SecurityError"); },
      });
    } else {
      const map = storage ?? new Map();
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true,
        value: {
          getItem: (k) => (map.has(k) ? map.get(k) : null),
          setItem: (k, v) => { map.set(k, String(v)); },
        },
      });
    }
    await import(`./blood-tap.js?g36=${Date.now()}_${++seq}`);
    return {
      docEl,
      replaced,
      setHref,
      counts: () => ({ docAdds, winAdds }),
      fireDoc: (type, ev = {}) => listeners.get(type)?.(ev),
      fireWin: (type, ev = {}) => winListeners.get(type)?.(ev),
      reloadSameDoc: () => import(`./blood-tap.js?g36=${Date.now()}_${++seq}`),
      click: (target, extra = {}) => listeners.get("click")({ target, ...extra }),
      keydown: (target, key, mods = {}) => {
        let prevented = false;
        listeners.get("keydown")({ target, key, ...mods, preventDefault() { prevented = true; } });
        return prevented;
      },
    };
  };

  try {
    // 36a. doc-attr click + aria-pressed + remember persistence + restore across fresh init.
    const store = new Map([
      ["bw:data-density", "compact"],
      ["bw:onclick", "alert(1)"],
      ["bw:srcdoc", "<p>x</p>"],
    ]);
    const mkDocNodes = () => ({
      dark: mkEl({ "data-bw-tap": "doc-attr", "data-bw-name": "data-theme", "data-bw-value": "dark", "data-bw-remember": "1" }),
      light: mkEl({ "data-bw-tap": "doc-attr", "data-bw-name": "data-theme", "data-bw-value": "light", "data-bw-remember": "1" }),
      compact: mkEl({ "data-bw-tap": "doc-attr", "data-bw-name": "data-density", "data-bw-value": "compact" }),
      cozy: mkEl({ "data-bw-tap": "doc-attr", "data-bw-name": "data-density", "data-bw-value": "cozy" }),
      badClick: mkEl({ "data-bw-tap": "doc-attr", "data-bw-name": "onclick", "data-bw-value": "alert(1)", "data-bw-remember": "1" }),
      badSrcdoc: mkEl({ "data-bw-tap": "doc-attr", "data-bw-name": "srcdoc", "data-bw-value": "<p>x</p>", "data-bw-remember": "1" }),
    });

    const n1 = mkDocNodes();
    const s1 = await loadTap({ nodes: Object.values(n1), storage: store });
    assert.equal(s1.docEl.getAttribute("data-theme"), null);
    assert.equal(s1.docEl.getAttribute("data-density"), null, "non-remembered doc-attr must not restore");
    assert.equal(s1.docEl.getAttribute("onclick"), null, "unsafe onclick must not restore");
    assert.equal(s1.docEl.getAttribute("srcdoc"), null, "unsafe srcdoc must not restore");

    s1.click(n1.light);
    assert.equal(s1.docEl.getAttribute("data-theme"), "light");
    assert.equal(store.get("bw:data-theme"), "light");
    assert.equal(n1.light.getAttribute("aria-pressed"), "true");
    assert.equal(n1.dark.getAttribute("aria-pressed"), "false");

    s1.click(n1.cozy);
    assert.equal(s1.docEl.getAttribute("data-density"), "cozy");
    assert.equal(n1.cozy.getAttribute("aria-pressed"), "true");
    assert.equal(n1.compact.getAttribute("aria-pressed"), "false");
    assert.equal(store.get("bw:data-density"), "compact", "non-remembered click must not write localStorage");

    store.delete("bw:onclick");
    s1.click(n1.badClick);
    s1.click(n1.badSrcdoc);
    assert.equal(s1.docEl.getAttribute("onclick"), null, "unsafe onclick must not apply on click");
    assert.equal(s1.docEl.getAttribute("srcdoc"), null, "unsafe srcdoc must not apply on click");
    assert.equal(store.has("bw:onclick"), false, "unsafe attr must not persist on click");
    assert.equal(n1.badClick.getAttribute("aria-pressed"), null);

    // Fresh init restores saved "light" and syncs aria-pressed.
    const n2 = mkDocNodes();
    const s2 = await loadTap({ nodes: Object.values(n2), storage: store });
    assert.equal(s2.docEl.getAttribute("data-theme"), "light");
    assert.equal(n2.light.getAttribute("aria-pressed"), "true");
    assert.equal(n2.dark.getAttribute("aria-pressed"), "false");

    // Unknown saved value is ignored.
    const n3 = mkDocNodes();
    const s3 = await loadTap({ nodes: Object.values(n3), storage: new Map([["bw:data-theme", "unknown"]]) });
    assert.equal(s3.docEl.getAttribute("data-theme"), null);
    assert.equal(n3.light.getAttribute("aria-pressed"), null);
    assert.equal(n3.dark.getAttribute("aria-pressed"), null);

    // Throwing localStorage does not break init or click.
    const n4 = mkDocNodes();
    const s4 = await loadTap({ nodes: Object.values(n4), throwStorage: true });
    assert.equal(s4.docEl.getAttribute("data-theme"), null);
    s4.click(n4.dark);
    assert.equal(s4.docEl.getAttribute("data-theme"), "dark");
    assert.equal(n4.dark.getAttribute("aria-pressed"), "true");
    assert.equal(n4.light.getAttribute("aria-pressed"), "false");

    // 36b. tab query-param restore on init (matching vs unknown, no replaceState on restore).
    const mkTabs = () => {
      const mac = mkEl({ "data-bw-tap": "tab", "data-bw-group": "os", "data-bw-panel": "mac", "data-bw-query": "os", "aria-selected": "true" });
      const linux = mkEl({ "data-bw-tap": "tab", "data-bw-group": "os", "data-bw-panel": "linux", "data-bw-query": "os", "aria-selected": "false" });
      const win = mkEl({ "data-bw-tap": "tab", "data-bw-group": "os", "data-bw-panel": "win", "data-bw-query": "os", "aria-selected": "false" });
      const pMac = mkEl({ "data-bw-panel-group": "os", "data-bw-panel-id": "mac" }, { hidden: false });
      const pLinux = mkEl({ "data-bw-panel-group": "os", "data-bw-panel-id": "linux" }, { hidden: true });
      const pWin = mkEl({ "data-bw-panel-group": "os", "data-bw-panel-id": "win" }, { hidden: true });
      return { mac, linux, win, pMac, pLinux, pWin, all: [mac, linux, win, pMac, pLinux, pWin] };
    };

    const t1 = mkTabs();
    const ts1 = await loadTap({ nodes: t1.all, href: "https://example.com/docs?os=linux" });
    assert.equal(t1.mac.getAttribute("aria-selected"), "false");
    assert.equal(t1.linux.getAttribute("aria-selected"), "true");
    assert.equal(t1.win.getAttribute("aria-selected"), "false");
    assert.equal(t1.pMac.hidden, true);
    assert.equal(t1.pLinux.hidden, false);
    assert.equal(t1.pWin.hidden, true);
    assert.equal(ts1.replaced.length, 0, "init restore must not call history.replaceState");

    const t2 = mkTabs();
    const ts2 = await loadTap({ nodes: t2.all, href: "https://example.com/docs?os=plan9" });
    assert.equal(t2.mac.getAttribute("aria-selected"), "true");
    assert.equal(t2.linux.getAttribute("aria-selected"), "false");
    assert.equal(t2.pMac.hidden, false);
    assert.equal(t2.pLinux.hidden, true);
    assert.equal(ts2.replaced.length, 0);

    // 36c. tab keyboard navigation: ArrowRight/ArrowLeft (wrapping), Home/End, skip disabled, ignore modifiers.
    const t3 = mkTabs();
    const bsd = mkEl({ "data-bw-tap": "tab", "data-bw-group": "os", "data-bw-panel": "bsd", "data-bw-query": "os", "aria-selected": "false" });
    const pBsd = mkEl({ "data-bw-panel-group": "os", "data-bw-panel-id": "bsd" }, { hidden: true });
    t3.linux.disabled = true;
    const other = mkEl({ "data-bw-tap": "doc-attr", "data-bw-name": "data-theme", "data-bw-value": "dark" });
    const ts3 = await loadTap({ nodes: [t3.mac, t3.linux, t3.win, bsd, t3.pMac, t3.pLinux, t3.pWin, pBsd, other], href: "https://example.com/docs" });

    // Modifier keys and non-tab targets are ignored.
    assert.equal(ts3.keydown(t3.mac, "ArrowRight", { ctrlKey: true }), false);
    assert.equal(ts3.keydown(t3.mac, "ArrowRight", { metaKey: true }), false);
    assert.equal(ts3.keydown(t3.mac, "ArrowRight", { altKey: true }), false);
    assert.equal(ts3.keydown(other, "ArrowRight"), false);
    assert.equal(ts3.keydown(t3.mac, "Tab"), false);
    assert.equal(focused, null);
    assert.equal(t3.mac.getAttribute("aria-selected"), "true");
    assert.equal(ts3.replaced.length, 0);

    // ArrowRight skips disabled linux -> win, updates focus, panel, and query param.
    assert.equal(ts3.keydown(t3.mac, "ArrowRight"), true);
    assert.equal(focused, t3.win);
    assert.equal(t3.win.getAttribute("aria-selected"), "true");
    assert.equal(t3.mac.getAttribute("aria-selected"), "false");
    assert.equal(t3.pWin.hidden, false);
    assert.equal(t3.pMac.hidden, true);
    assert.equal(ts3.replaced.at(-1), "https://example.com/docs?os=win");

    // ArrowRight -> bsd -> wraps to mac.
    assert.equal(ts3.keydown(t3.win, "ArrowRight"), true);
    assert.equal(focused, bsd);
    assert.equal(bsd.getAttribute("aria-selected"), "true");
    assert.equal(ts3.keydown(bsd, "ArrowRight"), true);
    assert.equal(focused, t3.mac);
    assert.equal(t3.mac.getAttribute("aria-selected"), "true");

    // ArrowLeft wraps mac -> bsd, then win -> skips disabled linux -> mac.
    assert.equal(ts3.keydown(t3.mac, "ArrowLeft"), true);
    assert.equal(focused, bsd);
    assert.equal(ts3.keydown(t3.win, "ArrowLeft"), true);
    assert.equal(focused, t3.mac);

    // End and Home (also skipping disabled edge tabs).
    assert.equal(ts3.keydown(t3.mac, "End"), true);
    assert.equal(focused, bsd);
    assert.equal(pBsd.hidden, false);
    assert.equal(ts3.keydown(bsd, "Home"), true);
    assert.equal(focused, t3.mac);

    t3.mac.disabled = true;
    bsd.disabled = true;
    assert.equal(ts3.keydown(t3.win, "Home"), true);
    assert.equal(focused, t3.win);
    assert.equal(ts3.keydown(t3.win, "End"), true);
    assert.equal(focused, t3.win);

    // 37d. roving tabindex on init (query match, aria-selected="true", and unselected group left alone) + updates.
    assert.equal(t1.mac.getAttribute("tabindex"), "-1");
    assert.equal(t1.linux.getAttribute("tabindex"), "0");
    assert.equal(t1.win.getAttribute("tabindex"), "-1");
    assert.equal(t2.mac.getAttribute("tabindex"), "0");
    assert.equal(t2.linux.getAttribute("tabindex"), "-1");
    assert.equal(t2.win.getAttribute("tabindex"), "-1");

    const u1 = mkEl({ "data-bw-tap": "tab", "data-bw-group": "u", "data-bw-panel": "a" });
    const u2 = mkEl({ "data-bw-tap": "tab", "data-bw-group": "u", "data-bw-panel": "b", "aria-selected": "false" });
    await loadTap({ nodes: [u1, u2], href: "https://example.com/docs" });
    assert.equal(u1.getAttribute("tabindex"), null, "group without selected tab must not get tabindex");
    assert.equal(u2.getAttribute("tabindex"), null, "group without selected tab must not get tabindex");

    // 37e. replaceState safety: unchanged query skipped, e.repeat skipped, SecurityError swallowed.
    const t4 = mkTabs();
    const ts4 = await loadTap({ nodes: t4.all, href: "https://example.com/docs?os=mac" });
    assert.equal(t4.mac.getAttribute("tabindex"), "0");
    assert.equal(t4.linux.getAttribute("tabindex"), "-1");
    ts4.click(t4.mac);
    assert.equal(ts4.replaced.length, 0, "clicking tab matching current query must skip replaceState");
    assert.equal(ts4.keydown(t4.mac, "Home"), true);
    assert.equal(ts4.replaced.length, 0, "Home on tab matching current query must skip replaceState");

    assert.equal(ts4.keydown(t4.mac, "ArrowRight", { repeat: true }), true);
    assert.equal(focused, t4.linux);
    assert.equal(t4.linux.getAttribute("aria-selected"), "true");
    assert.equal(t4.linux.getAttribute("tabindex"), "0");
    assert.equal(t4.mac.getAttribute("tabindex"), "-1");
    assert.equal(t4.pLinux.hidden, false);
    assert.equal(t4.pMac.hidden, true);
    assert.equal(ts4.replaced.length, 0, "repeated keydown must skip replaceState");

    assert.equal(ts4.keydown(t4.linux, "ArrowRight", { repeat: false }), true);
    assert.equal(focused, t4.win);
    assert.equal(t4.win.getAttribute("tabindex"), "0");
    assert.equal(t4.linux.getAttribute("tabindex"), "-1");
    assert.equal(ts4.replaced.length, 1);
    assert.equal(ts4.replaced[0], "https://example.com/docs?os=win");

    // 37f. defaultPrevented ignored on click and keydown.
    ts4.click(t4.mac, { defaultPrevented: true });
    assert.equal(t4.win.getAttribute("aria-selected"), "true");
    assert.equal(t4.mac.getAttribute("aria-selected"), "false");
    assert.equal(ts4.replaced.length, 1);
    assert.equal(ts4.keydown(t4.win, "ArrowLeft", { defaultPrevented: true }), false);
    assert.equal(focused, t4.win);
    assert.equal(t4.win.getAttribute("aria-selected"), "true");
    assert.equal(ts4.replaced.length, 1);

    // 37g. popstate, pageshow, and prerenderingchange re-sync ?tab= without calling replaceState.
    ts4.setHref("https://example.com/docs?os=mac");
    ts4.fireWin("popstate");
    assert.equal(t4.mac.getAttribute("aria-selected"), "true");
    assert.equal(t4.mac.getAttribute("tabindex"), "0");
    assert.equal(t4.win.getAttribute("tabindex"), "-1");
    assert.equal(t4.pMac.hidden, false);
    assert.equal(t4.pWin.hidden, true);
    assert.equal(ts4.replaced.length, 1);

    ts4.setHref("https://example.com/docs?os=linux");
    ts4.fireWin("pageshow");
    assert.equal(t4.linux.getAttribute("aria-selected"), "true");
    assert.equal(t4.linux.getAttribute("tabindex"), "0");
    assert.equal(t4.mac.getAttribute("tabindex"), "-1");
    assert.equal(t4.pLinux.hidden, false);
    assert.equal(ts4.replaced.length, 1);

    ts4.setHref("https://example.com/docs?os=win");
    ts4.fireDoc("prerenderingchange");
    assert.equal(t4.win.getAttribute("aria-selected"), "true");
    assert.equal(t4.win.getAttribute("tabindex"), "0");
    assert.equal(t4.linux.getAttribute("tabindex"), "-1");
    assert.equal(t4.pWin.hidden, false);
    assert.equal(ts4.replaced.length, 1);

    // 37h. double-load guard skips re-registering listeners on the same document.
    const before = ts4.counts();
    assert.equal(before.docAdds, 4);
    assert.equal(before.winAdds, 2);
    await ts4.reloadSameDoc();
    assert.deepEqual(ts4.counts(), before, "re-importing blood-tap.js on the same document must not duplicate listeners");

    // 37i. throwing history.replaceState (Safari SecurityError) does not break tab switching.
    const t5 = mkTabs();
    const ts5 = await loadTap({ nodes: t5.all, href: "https://example.com/docs?os=mac", throwReplace: true });
    ts5.click(t5.linux);
    assert.equal(t5.linux.getAttribute("aria-selected"), "true");
    assert.equal(t5.linux.getAttribute("tabindex"), "0");
    assert.equal(t5.mac.getAttribute("tabindex"), "-1");
    assert.equal(t5.pLinux.hidden, false);

    // 37j. disabled tab guard: ?tab= on init/popstate and click must not select a disabled tab or steal tabindex="0".
    const t6 = mkTabs();
    t6.linux.disabled = true;
    const ts6 = await loadTap({ nodes: t6.all, href: "https://example.com/docs?os=linux" });
    assert.equal(t6.mac.getAttribute("aria-selected"), "true");
    assert.equal(t6.mac.getAttribute("tabindex"), "0");
    assert.equal(t6.linux.getAttribute("aria-selected"), "false");
    assert.equal(t6.linux.getAttribute("tabindex"), "-1");
    assert.equal(t6.pMac.hidden, false);
    assert.equal(t6.pLinux.hidden, true);
    ts6.click(t6.linux);
    assert.equal(t6.mac.getAttribute("tabindex"), "0");
    assert.equal(t6.linux.getAttribute("aria-selected"), "false");
    assert.equal(ts6.replaced.length, 0);
    ts6.setHref("https://example.com/docs?os=linux");
    ts6.fireWin("popstate");
    assert.equal(t6.mac.getAttribute("aria-selected"), "true");
    assert.equal(t6.mac.getAttribute("tabindex"), "0");
    assert.equal(t6.linux.getAttribute("tabindex"), "-1");

    // 37k. held-key repeat commits final tab URL once on keyup; cleared by non-repeat keydown, click, or sync.
    const t7 = mkTabs();
    const ts7 = await loadTap({ nodes: t7.all, href: "https://example.com/docs?os=mac" });
    assert.equal(ts7.keydown(t7.mac, "ArrowRight", { repeat: true }), true);
    assert.equal(ts7.keydown(t7.linux, "ArrowRight", { repeat: true }), true);
    assert.equal(t7.win.getAttribute("aria-selected"), "true");
    assert.equal(ts7.replaced.length, 0, "held-key repeats must defer replaceState until keyup");
    ts7.fireDoc("keyup", { key: "ArrowRight" });
    assert.equal(ts7.replaced.length, 1);
    assert.equal(ts7.replaced[0], "https://example.com/docs?os=win");
    ts7.fireDoc("keyup", { key: "ArrowRight" });
    assert.equal(ts7.replaced.length, 1, "subsequent keyup must be a no-op");

    // Non-repeat keydown clears pending repeat.
    assert.equal(ts7.keydown(t7.win, "ArrowLeft", { repeat: true }), true);
    assert.equal(ts7.keydown(t7.linux, "ArrowLeft", { repeat: false }), true);
    assert.equal(ts7.replaced.length, 2);
    assert.equal(ts7.replaced[1], "https://example.com/docs?os=mac");
    ts7.fireDoc("keyup", { key: "ArrowLeft" });
    assert.equal(t7.mac.getAttribute("aria-selected"), "true");
    assert.equal(ts7.replaced.length, 2);

    // Click clears pending repeat so keyup does not revert to the repeated tab.
    assert.equal(ts7.keydown(t7.mac, "ArrowRight", { repeat: true }), true);
    ts7.click(t7.win);
    assert.equal(ts7.replaced.length, 3);
    assert.equal(ts7.replaced[2], "https://example.com/docs?os=win");
    ts7.fireDoc("keyup", { key: "ArrowRight" });
    assert.equal(t7.win.getAttribute("aria-selected"), "true");
    assert.equal(ts7.replaced.length, 3);

    // popstate sync clears pending repeat (including when query is unknown).
    assert.equal(ts7.keydown(t7.win, "ArrowLeft", { repeat: true }), true);
    ts7.setHref("https://example.com/docs?os=mac");
    ts7.fireWin("popstate");
    ts7.fireDoc("keyup", { key: "ArrowLeft" });
    assert.equal(t7.mac.getAttribute("aria-selected"), "true");
    assert.equal(ts7.replaced.length, 3);

    assert.equal(ts7.keydown(t7.mac, "ArrowRight", { repeat: true }), true);
    ts7.setHref("https://example.com/docs?os=plan9");
    ts7.fireWin("popstate");
    ts7.fireDoc("keyup", { key: "ArrowRight" });
    assert.equal(ts7.replaced.length, 3, "keyup after popstate to unknown query must not overwrite URL");

    // 37l. popstate removing ?tab= restores the initially selected tab (and unknown value leaves current alone).
    const t8 = mkTabs();
    const ts8 = await loadTap({ nodes: t8.all, href: "https://example.com/docs?os=linux" });
    assert.equal(t8.linux.getAttribute("aria-selected"), "true");
    ts8.setHref("https://example.com/docs?os=plan9");
    ts8.fireWin("popstate");
    assert.equal(t8.linux.getAttribute("aria-selected"), "true", "unknown query leaves current tab selected");
    assert.equal(t8.linux.getAttribute("tabindex"), "0");
    ts8.setHref("https://example.com/docs");
    ts8.fireWin("popstate");
    assert.equal(t8.mac.getAttribute("aria-selected"), "true", "removing query restores initial aria-selected tab");
    assert.equal(t8.mac.getAttribute("tabindex"), "0");
    assert.equal(t8.linux.getAttribute("aria-selected"), "false");
    assert.equal(t8.linux.getAttribute("tabindex"), "-1");
    assert.equal(t8.pMac.hidden, false);
    assert.equal(t8.pLinux.hidden, true);
    assert.equal(ts8.replaced.length, 0);
  } finally {
    if (origDoc === undefined) delete globalThis.document; else globalThis.document = origDoc;
    if (origCSS === undefined) delete globalThis.CSS; else globalThis.CSS = origCSS;
    if (origLoc === undefined) delete globalThis.location; else globalThis.location = origLoc;
    if (origHist === undefined) delete globalThis.history; else globalThis.history = origHist;
    if (origAddEL === undefined) delete globalThis.addEventListener; else globalThis.addEventListener = origAddEL;
    if (origStorageDesc) Object.defineProperty(globalThis, "localStorage", origStorageDesc);
    else delete globalThis.localStorage;
  }
}

// ── 39. blood-host: HC_INTL (34) -> HK_INTL_REPLY (43) batched Intl formatting ──
{
  const { createHost } = await import("./blood-host.js");
  const te = new TextEncoder();
  const td = new TextDecoder();
  const mkW = () => {
    const buf = [];
    const push = (u8) => { for (const b of u8) buf.push(b); };
    const api = {
      u8(v) { buf.push(v & 255); return api; },
      u32(v) { const a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, v >>> 0, true); push(a); return api; },
      i64(v) { const a = new Uint8Array(8); new DataView(a.buffer).setBigInt64(0, BigInt(v), true); push(a); return api; },
      f64(v) { const a = new Uint8Array(8); new DataView(a.buffer).setFloat64(0, v, true); push(a); return api; },
      bytes(u8) { api.u32(u8.byteLength); push(u8); return api; },
      str(s) { return api.bytes(te.encode(s)); },
      done() { return new Uint8Array(buf); },
    };
    return api;
  };
  const decodeReply = (u8) => {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let p = 0;
    const u32 = () => { const v = dv.getUint32(p, true); p += 4; return v; };
    const str = () => { const n = u32(); const s = td.decode(u8.subarray(p, p + n)); p += n; return s; };
    const locale = str();
    const timeZone = str();
    const count = u32();
    const values = [];
    for (let i = 0; i < count; i++) values.push(str());
    assert.equal(p, u8.byteLength, "no trailing bytes in HK_INTL_REPLY");
    return { locale, timeZone, values };
  };
  const flush = async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve();
  };

  const sent = [];
  let gen = 1;
  let mounted = true;
  const hx = createHost({
    root: {},
    nodeByKey: () => null,
    isMounted: () => mounted,
    isCurrentGen: (g) => g === gen,
    sendHost: (kind, key, pl) => sent.push({ kind, key, pl: pl.slice() }),
  });

  // 39a. Mixed batch: DateTime (medium, both None, hour12 false/true), Number (decimal, percent, currency, compact, clamping),
  // RelativeTime, DisplayName, plus per-item errors (bad tz, bad currency, NaN, Infinity, bad locale, out-of-range epoch).
  const epoch = 1700000000000n; // 2023-11-14T22:13:20Z
  const w = mkW().str("b1").u32(16);
  // 0: DateTime medium UTC
  w.u8(0).i64(epoch).str("en-US").str("UTC").u8(2).u8(0).u8(0);
  // 1: DateTime both None (default) UTC
  w.u8(0).i64(epoch).str("en-US").str("UTC").u8(0).u8(0).u8(0);
  // 2: DateTime short time, hour12 = false
  w.u8(0).i64(epoch).str("en-US").str("UTC").u8(0).u8(1).u8(1);
  // 3: Number decimal no grouping, clamped min=25, max=2 -> min=20, max=20
  w.u8(1).f64(1234.5).str("en-US").u8(0).str("").u8(25).u8(2).u8(0);
  // 4: Number percent
  w.u8(1).f64(0.256).str("en-US").u8(1).str("").u8(1).u8(1).u8(1);
  // 5: Number currency
  w.u8(1).f64(1234.5).str("en-US").u8(2).str("USD").u8(2).u8(2).u8(1);
  // 6: Number compact
  w.u8(1).f64(1500000).str("en-US").u8(3).str("").u8(0).u8(1).u8(1);
  // 7: RelativeTime auto (-1 day -> yesterday)
  w.u8(2).f64(-1).u8(3).str("en-US").u8(0).u8(1);
  // 8: RelativeTime short always (2 hours)
  w.u8(2).f64(2).u8(2).str("en-US").u8(1).u8(0);
  // 9: DisplayName region
  w.u8(3).str("JP").u8(0).str("en-US");
  // 10: DisplayName language
  w.u8(3).str("fr").u8(1).str("en-US");
  // 11: Invalid IANA time_zone -> ""
  w.u8(0).i64(epoch).str("en-US").str("Mars/Olympus").u8(2).u8(0).u8(0);
  // 12: Invalid currency -> ""
  w.u8(1).f64(10).str("en-US").u8(2).str("NOPE").u8(2).u8(2).u8(1);
  // 13: NaN and 14: Infinity -> ""
  w.u8(1).f64(NaN).str("en-US").u8(0).str("").u8(0).u8(3).u8(1);
  w.u8(2).f64(Infinity).u8(0).str("en-US").u8(0).u8(1);
  // 15: Invalid locale -> "" (and does not fail batch)
  w.u8(1).f64(42).str("en_US_bad!").u8(0).str("").u8(0).u8(0).u8(1);

  hx.exec(34, w.done(), 1);
  assert.equal(sent.length, 0, "HK_INTL_REPLY must be delivered asynchronously via queueMicrotask");
  await flush();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, 43);
  assert.equal(sent[0].key, "b1");
  const r1 = decodeReply(sent[0].pl);
  assert.ok(r1.locale.length > 0, "resolved locale populated");
  assert.ok(r1.timeZone.length > 0, "resolved timeZone populated");
  assert.equal(r1.values.length, 16);
  assert.equal(r1.values[0], new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" }).format(Number(epoch)));
  assert.equal(r1.values[1], new Intl.DateTimeFormat("en-US", { timeZone: "UTC" }).format(Number(epoch)));
  assert.equal(r1.values[2], new Intl.DateTimeFormat("en-US", { timeStyle: "short", timeZone: "UTC", hour12: false }).format(Number(epoch)));
  assert.equal(r1.values[3], "1234.50000000000000000000");
  assert.equal(r1.values[4], "25.6%");
  assert.equal(r1.values[5], "$1,234.50");
  assert.equal(r1.values[6], "1.5M");
  assert.equal(r1.values[7], "yesterday");
  assert.equal(r1.values[8], new Intl.RelativeTimeFormat("en-US", { style: "short", numeric: "always" }).format(2, "hour"));
  assert.equal(r1.values[9], "Japan");
  assert.equal(r1.values[10], "French");
  assert.deepEqual(r1.values.slice(11), ["", "", "", "", ""]);

  // 39b. Stale generation and unmounted host are suppressed.
  sent.length = 0;
  hx.exec(34, mkW().str("stale").u32(0).done(), 1);
  gen = 2;
  await flush();
  assert.equal(sent.length, 0);

  hx.exec(34, mkW().str("unmounted").u32(0).done(), 2);
  mounted = false;
  await flush();
  assert.equal(sent.length, 0);
  mounted = true;

  // 39c. Batch size capped at 1024.
  const wb = mkW().str("cap").u32(1030);
  for (let i = 0; i < 1030; i++) wb.u8(1).f64(i).str("en-US").u8(0).str("").u8(0).u8(0).u8(0);
  hx.exec(34, wb.done(), 2);
  await flush();
  assert.equal(sent.length, 1);
  const rb = decodeReply(sent[0].pl);
  assert.equal(rb.values.length, 1024);
  assert.equal(rb.values[0], "0");
  assert.equal(rb.values[1023], "1023");

  // 39d. Formatter cache reuses instances and stays bounded (evicts oldest beyond 64).
  const OrigNF = Intl.NumberFormat;
  let nfConstructs = 0;
  Intl.NumberFormat = function (...args) {
    nfConstructs++;
    return new OrigNF(...args);
  };
  try {
    sent.length = 0;
    const wc = mkW().str("cache").u32(3);
    for (let i = 0; i < 3; i++) wc.u8(1).f64(i + 1).str("en-US").u8(0).str("").u8(4).u8(4).u8(1);
    hx.exec(34, wc.done(), 2);
    await flush();
    assert.equal(nfConstructs, 1, "repeated identical options reuse cached formatter");

    // Push 70 distinct (min, max) pairs to force eviction of the oldest entry (4, 4).
    const we = mkW().str("evict").u32(70);
    let added = 0;
    for (let mn = 0; mn <= 20 && added < 70; mn++) {
      for (let mx = mn; mx <= 20 && added < 70; mx++) {
        if (mn === 4 && mx === 4) continue;
        we.u8(1).f64(1).str("en-US").u8(0).str("").u8(mn).u8(mx).u8(1);
        added++;
      }
    }
    hx.exec(34, we.done(), 2);
    await flush();
    const before = nfConstructs;
    hx.exec(34, mkW().str("after").u32(1).u8(1).f64(1).str("en-US").u8(0).str("").u8(4).u8(4).u8(1).done(), 2);
    await flush();
    assert.equal(nfConstructs, before + 1, "evicted formatter is reconstructed");
  } finally {
    Intl.NumberFormat = OrigNF;
  }

  // 39e. Default fraction digits (255 = .None), one-sided min/max, grouping "auto",
  // out-of-range/negative epoch_ms, hour12: true, DisplayKind.Currency.
  sent.length = 0;
  const wd = mkW().str("defaults").u32(13);
  // 0: USD default -> $1,234.50
  wd.u8(1).f64(1234.5).str("en-US").u8(2).str("USD").u8(255).u8(255).u8(1);
  // 1: JPY default -> ¥1,235
  wd.u8(1).f64(1234.5).str("en-US").u8(2).str("JPY").u8(255).u8(255).u8(1);
  // 2: compact default -> 1.2M
  wd.u8(1).f64(1200000).str("en-US").u8(3).str("").u8(255).u8(255).u8(1);
  // 3: percent default -> 13%
  wd.u8(1).f64(0.125).str("en-US").u8(1).str("").u8(255).u8(255).u8(1);
  // 4: min-only (4) -> 1.5000
  wd.u8(1).f64(1.5).str("en-US").u8(0).str("").u8(4).u8(255).u8(1);
  // 5: max-only (0) on USD -> $1,235
  wd.u8(1).f64(1234.5).str("en-US").u8(2).str("USD").u8(255).u8(0).u8(1);
  // 6: es-ES grouping=true omits useGrouping so "auto" keeps 1234 ungrouped
  wd.u8(1).f64(1234).str("es-ES").u8(0).str("").u8(255).u8(255).u8(1);
  // 7: es-ES grouping=true on 5 digits
  wd.u8(1).f64(12345).str("es-ES").u8(0).str("").u8(255).u8(255).u8(1);
  // 8: es-ES grouping=false on 5 digits
  wd.u8(1).f64(12345).str("es-ES").u8(0).str("").u8(255).u8(255).u8(0);
  // 9: out-of-range epoch_ms -> ""
  wd.u8(0).i64(9_000_000_000_000_000n).str("en-US").str("UTC").u8(2).u8(0).u8(0);
  // 10: negative epoch_ms (1969-12-31T00:00:00Z)
  wd.u8(0).i64(-86_400_000n).str("en-US").str("UTC").u8(2).u8(0).u8(0);
  // 11: hour12 = true
  wd.u8(0).i64(epoch).str("en-US").str("UTC").u8(0).u8(1).u8(2);
  // 12: DisplayKind.Currency
  wd.u8(3).str("USD").u8(2).str("en-US");
  hx.exec(34, wd.done(), 2);
  await flush();
  assert.equal(sent.length, 1);
  const rd = decodeReply(sent[0].pl);
  assert.equal(rd.values[0], "$1,234.50");
  assert.equal(rd.values[1], "¥1,235");
  assert.equal(rd.values[2], "1.2M");
  assert.equal(rd.values[3], "13%");
  assert.equal(rd.values[4], "1.5000");
  assert.equal(rd.values[5], "$1,235");
  assert.equal(rd.values[6], new Intl.NumberFormat("es-ES").format(1234));
  assert.equal(rd.values[7], new Intl.NumberFormat("es-ES").format(12345));
  assert.equal(rd.values[8], "12345");
  assert.equal(rd.values[9], "");
  assert.equal(rd.values[10], new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" }).format(-86_400_000));
  assert.equal(rd.values[11], new Intl.DateTimeFormat("en-US", { timeStyle: "short", timeZone: "UTC", hour12: true }).format(Number(epoch)));
  assert.equal(rd.values[12], new Intl.DisplayNames("en-US", { type: "currency" }).of("USD"));

  // 39f. Unknown item tag and truncated payloads pad remaining slots with "".
  sent.length = 0;
  const wu = mkW().str("unk").u32(3)
    .u8(1).f64(7).str("en-US").u8(0).str("").u8(255).u8(255).u8(1)
    .u8(99)
    .u8(1).f64(8).str("en-US").u8(0).str("").u8(255).u8(255).u8(1);
  hx.exec(34, wu.done(), 2);
  await flush();
  assert.deepEqual(decodeReply(sent[0].pl).values, ["7", "", ""]);

  sent.length = 0;
  const wt1 = mkW().str("trunc1").u32(3)
    .u8(1).f64(9).str("en-US").u8(0).str("").u8(255).u8(255).u8(1)
    .u8(0).u8(1).u8(2).u8(3); // truncated i64
  hx.exec(34, wt1.done(), 2);
  await flush();
  assert.deepEqual(decodeReply(sent[0].pl).values, ["9", "", ""]);

  sent.length = 0;
  const wt2 = mkW().str("trunc2").u32(2)
    .u8(1).f64(5).str("en-US").u8(0).str("").u8(255).u8(255).u8(1); // missing 2nd item
  hx.exec(34, wt2.done(), 2);
  await flush();
  assert.deepEqual(decodeReply(sent[0].pl).values, ["5", ""]);

  // 39g. Default locale/timeZone are resolved fresh once per batch and keyed into the cache.
  const OrigDTF = Intl.DateTimeFormat;
  let fakeLoc = "en-US", fakeTz = "UTC", probeCalls = 0;
  Intl.DateTimeFormat = function (loc, opts) {
    if (loc === undefined && opts === undefined) {
      probeCalls++;
      return { resolvedOptions: () => ({ locale: fakeLoc, timeZone: fakeTz }) };
    }
    return new OrigDTF(loc ?? fakeLoc, { ...opts, timeZone: opts?.timeZone ?? fakeTz });
  };
  try {
    sent.length = 0;
    const wf1 = mkW().str("tz1").u32(2)
      .u8(0).i64(epoch).str("").str("").u8(0).u8(1).u8(1)
      .u8(0).i64(epoch).str("").str("").u8(0).u8(1).u8(1);
    hx.exec(34, wf1.done(), 2);
    await flush();
    assert.equal(probeCalls, 1, "resolvedOptions probed once per batch");
    const rf1 = decodeReply(sent[0].pl);
    assert.equal(rf1.locale, "en-US");
    assert.equal(rf1.timeZone, "UTC");

    fakeLoc = "de-DE";
    fakeTz = "Asia/Tokyo";
    sent.length = 0;
    const wf2 = mkW().str("tz2").u32(1)
      .u8(0).i64(epoch).str("").str("").u8(0).u8(1).u8(1);
    hx.exec(34, wf2.done(), 2);
    await flush();
    assert.equal(probeCalls, 2);
    const rf2 = decodeReply(sent[0].pl);
    assert.equal(rf2.locale, "de-DE");
    assert.equal(rf2.timeZone, "Asia/Tokyo");
    assert.equal(rf2.values[0], new OrigDTF("de-DE", { timeStyle: "short", timeZone: "Asia/Tokyo", hour12: false }).format(Number(epoch)));
    assert.notEqual(rf2.values[0], rf1.values[0]);
  } finally {
    Intl.DateTimeFormat = OrigDTF;
  }

  // 39h. Graceful fallback when global Intl is undefined.
  const origIntl = globalThis.Intl;
  try {
    globalThis.Intl = undefined;
    sent.length = 0;
    const wn = mkW().str("nointl").u32(2)
      .u8(0).i64(epoch).str("en-US").str("UTC").u8(2).u8(0).u8(0)
      .u8(1).f64(42).str("en-US").u8(0).str("").u8(0).u8(0).u8(1);
    hx.exec(34, wn.done(), 2);
    await flush();
    assert.equal(sent.length, 1);
    assert.deepEqual(decodeReply(sent[0].pl), { locale: "", timeZone: "", values: ["", ""] });
  } finally {
    globalThis.Intl = origIntl;
  }
}

// 40. blood-gpu.js: texture uploads leave every unit's binding alone, and a re-created id stays bound.
{
  const units = new Map();
  let active = 0, nextTex = 1;
  const key = (target) => target + ":" + active;
  const gl = new Proxy({
    TEXTURE0: 0,
    isContextLost: () => false,
    createTexture: () => ({ n: nextTex++, data: null }),
    deleteTexture(tex) { for (const [k, t] of units) if (t === tex) units.set(k, null); },
    activeTexture(unit) { active = unit; },
    bindTexture(target, tex) { units.set(key(target), tex); },
    getParameter: (name) => units.get(key(name.replace("_BINDING", ""))) ?? null,
    texImage2D(target, ...a) { units.get(key(target)).data = [...a.at(-1)]; },
    texImage3D(target, ...a) { units.get(key(target)).data = [...a.at(-1)]; },
    texSubImage2D(target, ...a) { units.get(key(target)).data = [...a.at(-1)]; },
  }, { get: (t, k) => k in t ? t[k] : /^[A-Z]/.test(k) ? k : () => null });
  const canvas = { addEventListener() {}, getContext: () => gl };
  // Every operand here is below 128, so each varint is one byte.
  const run = (...ops) => {
    const code = [], data = [];
    for (const [op, args, px, tail = []] of ops) {
      code.push(op, ...args);
      if (px) { code.push(data.length, px.length); data.push(...px); }
      code.push(...tail);
    }
    const f = new Uint8Array(16 + code.length + data.length), dv = new DataView(f.buffer);
    dv.setUint32(0, 0x4c475742, true);
    dv.setUint16(4, 1, true);
    dv.setUint32(8, code.length, true);
    dv.setUint32(12, data.length, true);
    f.set(code, 16);
    f.set(data, 16 + code.length);
    assert.equal(applyGpu(canvas, f), ops.length);
  };
  const create = (id, px) => [7, [id, 1, 1], px, [1, 0]];
  const update = (id, px) => [8, [id, 1, 1], px];
  const create3d = (id, px) => [31, [id, 1, 1, 1], px, [1]];
  const bind = (unit, id) => [20, [unit, id, 0, 0]];
  const bind3d = (unit, id) => [32, [unit, id, 0, 0]];
  const shown = (unit, target = "TEXTURE_2D") => units.get(target + ":" + unit)?.data;
  const red = [255, 0, 0, 255], blue = [0, 0, 255, 255], green = [0, 255, 0, 255];

  run(create(1, red), bind(0, 1), create(2, blue));
  assert.deepEqual(shown(0), red, "create_texture_rgba keeps the bound texture");
  run(update(2, green));
  assert.deepEqual(shown(0), red, "update_texture_rgba keeps the bound texture");
  run(bind(1, 2));
  assert.deepEqual(shown(1), green, "the upload reached its own texture");
  run(create(1, blue));
  assert.deepEqual([shown(0), shown(1)], [blue, green], "a re-created texture stays bound on its unit");

  run(create3d(1, [1]), bind3d(0, 1), create3d(2, [2]));
  assert.deepEqual(shown(0, "TEXTURE_3D"), [1], "create_texture_3d_r8 keeps the bound texture");
  run(bind3d(1, 2), create3d(1, [3]));
  assert.deepEqual([shown(0, "TEXTURE_3D"), shown(1, "TEXTURE_3D")], [[3], [2]], "a re-created 3D texture stays bound");
}

// ── 41. blood-host: HC_IDB (35) -> HK_IDB_REPLY (44) binary IndexedDB KV ──
{
  const { createHost } = await import("./blood-host.js");
  const te = new TextEncoder();
  const td = new TextDecoder();
  const mkW = () => {
    const buf = [];
    const push = (u8) => { for (const b of u8) buf.push(b); };
    const api = {
      u8(v) { buf.push(v & 255); return api; },
      u32(v) { const a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, v >>> 0, true); push(a); return api; },
      bytes(u8) { api.u32(u8.byteLength); push(u8); return api; },
      str(s) { return api.bytes(te.encode(s)); },
      done() { return new Uint8Array(buf); },
    };
    return api;
  };
  const decodeIdb = (u8) => {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let p = 0;
    const u8r = () => u8[p++];
    const u32 = () => { const v = dv.getUint32(p, true); p += 4; return v; };
    const bytes = () => { const n = u32(); const s = u8.slice(p, p + n); p += n; return s; };
    const str = () => td.decode(bytes());
    const tag = u8r();
    let out;
    if (tag === 0) out = { kind: "none" };
    else if (tag === 1) out = { kind: "some", bytes: bytes() };
    else if (tag === 2) out = { kind: "ok" };
    else if (tag === 3) {
      const n = u32();
      const keys = [];
      for (let i = 0; i < n; i++) keys.push(str());
      out = { kind: "keys", keys };
    }
    else if (tag === 4) out = { kind: "err", err: "Unavailable" };
    else if (tag === 5) out = { kind: "err", err: "QuotaExceeded" };
    else if (tag === 6) out = { kind: "err", err: "Blocked" };
    else if (tag === 7) out = { kind: "err", err: "Aborted" };
    else if (tag === 8) out = { kind: "err", err: "Invalid" };
    else if (tag === 9) out = { kind: "err", err: "Failed", msg: str() };
    else throw new Error(`unexpected HK_IDB_REPLY tag ${tag}`);
    assert.equal(p, u8.byteLength, "no trailing bytes in HK_IDB_REPLY");
    return out;
  };
  const flush = async (n = 12) => {
    for (let i = 0; i < n; i++) await Promise.resolve();
  };
  const domErr = (name, message = name) => Object.assign(new Error(message), { name });

  // Faithful minimal in-memory fake IndexedDB supporting transactional staging/rollback,
  // manual tx.oncomplete gating, UTF-16 code-unit cursor ordering, onblocked, and onversionchange.
  const makeFakeIdb = () => {
    const backing = new Map(); // dbName -> Map<storeName, Map<string, any>>
    const state = {
      openCount: 0,
      conns: [],
      holdCommits: false,
      pendingCommits: [],
      holdOpen: false,
      pendingOpens: [],
      failOpenSync: null,
      failOpenAsync: null,
      blockNextOpen: false,
      blockThenSucceed: false,
      failPutKey: null, // { key, err }
      abortNextTx: null,
    };
    const cmpUtf16 = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
    const factory = {
      open(name, _ver) {
        state.openCount++;
        if (state.failOpenSync) {
          const e = state.failOpenSync;
          state.failOpenSync = null;
          throw e;
        }
        const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
        const run = () => {
          if (state.failOpenAsync) {
            req.error = state.failOpenAsync;
            state.failOpenAsync = null;
            req.onerror?.({ target: req });
            return;
          }
          const makeConn = () => {
            let stores = backing.get(name);
            const isNew = !stores;
            if (!stores) { stores = new Map(); backing.set(name, stores); }
            const conn = {
              name,
              closed: false,
              onversionchange: null,
              onclose: null,
              objectStoreNames: { contains: (s) => stores.has(s) },
              createObjectStore(s) {
                if (!stores.has(s)) stores.set(s, new Map());
                return {};
              },
              close() { conn.closed = true; },
              transaction(storeName, mode) {
                if (conn.closed) throw domErr("InvalidStateError", "closed");
                const real = stores.get(storeName);
                if (!real) throw domErr("NotFoundError", "missing store");
                const stage = mode === "readwrite" ? new Map(real) : real;
                const tx = {
                  error: null,
                  oncomplete: null,
                  onabort: null,
                  onerror: null,
                  abort() { doAbort(tx.error || domErr("AbortError")); },
                  objectStore() { return os; },
                };
                let aborted = false, completed = false, pending = 0, scheduled = false;
                const doAbort = (err) => {
                  if (aborted || completed) return;
                  aborted = true;
                  tx.error = err;
                  queueMicrotask(() => tx.onabort?.({ target: tx }));
                };
                const maybeFinish = () => {
                  if (aborted || completed || pending > 0 || scheduled) return;
                  scheduled = true;
                  const commit = () => {
                    if (aborted || completed) return;
                    if (state.abortNextTx) {
                      const e = state.abortNextTx;
                      state.abortNextTx = null;
                      doAbort(e);
                      return;
                    }
                    completed = true;
                    if (mode === "readwrite") {
                      real.clear();
                      for (const [k, v] of stage) real.set(k, v);
                    }
                    tx.oncomplete?.({ target: tx });
                  };
                  if (mode === "readwrite" && state.holdCommits) {
                    state.pendingCommits.push(commit);
                  } else {
                    queueMicrotask(commit);
                  }
                };
                const enqueue = (fn) => {
                  const r = { result: undefined, error: null, onsuccess: null, onerror: null };
                  pending++;
                  queueMicrotask(() => {
                    pending--;
                    if (aborted) return;
                    try {
                      r.result = fn();
                      r.onsuccess?.({ target: r });
                    } catch (err) {
                      r.error = err;
                      r.onerror?.({ target: r });
                      tx.onerror?.({ target: r });
                      doAbort(err);
                      return;
                    }
                    maybeFinish();
                  });
                  return r;
                };
                const os = {
                  get(k) { return enqueue(() => stage.get(k)); },
                  put(v, k) {
                    return enqueue(() => {
                      if (state.failPutKey && state.failPutKey.key === k) {
                        const e = state.failPutKey.err;
                        state.failPutKey = null;
                        throw e;
                      }
                      stage.set(k, v instanceof Uint8Array ? v.slice() : v);
                      return k;
                    });
                  },
                  delete(k) { return enqueue(() => { stage.delete(k); return undefined; }); },
                  clear() { return enqueue(() => { stage.clear(); return undefined; }); },
                  openKeyCursor(range) {
                    const r = { result: null, error: null, onsuccess: null, onerror: null };
                    const keys = [...stage.keys()].sort((a, b) => {
                      if (typeof a === typeof b) return cmpUtf16(a, b);
                      return typeof a === "string" ? -1 : 1;
                    }).filter((k) => {
                      if (!range) return true;
                      if (range.lower !== undefined) {
                        if (typeof k !== "string") return true; // non-strings (e.g. arrays) sort after strings
                        return range.lowerOpen ? k > range.lower : k >= range.lower;
                      }
                      return true;
                    });
                    let idx = 0;
                    const step = () => {
                      pending++;
                      queueMicrotask(() => {
                        pending--;
                        if (aborted) return;
                        if (idx >= keys.length) {
                          r.result = null;
                          r.onsuccess?.({ target: r });
                          maybeFinish();
                          return;
                        }
                        const k = keys[idx++];
                        let continued = false;
                        r.result = { key: k, continue() { continued = true; step(); } };
                        r.onsuccess?.({ target: r });
                        if (!continued) maybeFinish();
                      });
                    };
                    step();
                    return r;
                  },
                };
                // Empty batch still commits on the next microtask.
                queueMicrotask(maybeFinish);
                return tx;
              },
            };
            state.conns.push(conn);
            return { conn, isNew };
          };
          if (state.blockNextOpen) {
            state.blockNextOpen = false;
            const thenOk = state.blockThenSucceed;
            state.blockThenSucceed = false;
            req.onblocked?.({ target: req });
            if (thenOk) {
              queueMicrotask(() => {
                const { conn, isNew } = makeConn();
                req.result = conn;
                if (isNew) req.onupgradeneeded?.({ target: req });
                req.onsuccess?.({ target: req });
              });
            }
            return;
          }
          const { conn, isNew } = makeConn();
          req.result = conn;
          if (isNew) req.onupgradeneeded?.({ target: req });
          req.onsuccess?.({ target: req });
        };
        if (state.holdOpen) state.pendingOpens.push(run);
        else queueMicrotask(run);
        return req;
      },
    };
    return { factory, state, backing };
  };

  const origIdbDesc = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  const origRangeDesc = Object.getOwnPropertyDescriptor(globalThis, "IDBKeyRange");
  const setGlobal = (k, desc) => Object.defineProperty(globalThis, k, { configurable: true, ...desc });
  const restoreGlobal = (k, desc) => {
    if (desc) Object.defineProperty(globalThis, k, desc);
    else delete globalThis[k];
  };

  const mkHost = () => {
    const sent = [];
    const ctrl = { gen: 1, mounted: true };
    const hx = createHost({
      root: {},
      nodeByKey: () => null,
      isMounted: () => ctrl.mounted,
      isCurrentGen: (g) => g === ctrl.gen,
      sendHost: (kind, key, pl) => sent.push({ kind, key, pl: pl.slice() }),
    });
    return { hx, sent, ctrl };
  };

  const MAX = 16_777_216;
  const cmdGet = (rk, db, key, store = "kv", max = MAX) => mkW().str(rk).u8(0).str(db).str(store).str(key).u32(max).done();
  const cmdPut = (rk, db, key, val, store = "kv") => mkW().str(rk).u8(1).str(db).str(store).str(key).bytes(val).done();
  const cmdDel = (rk, db, key, store = "kv") => mkW().str(rk).u8(2).str(db).str(store).str(key).done();
  const cmdBatch = (rk, db, ops, store = "kv") => {
    const w = mkW().str(rk).u8(3).str(db).str(store).u32(ops.length);
    for (const op of ops) {
      if (op[0] === "put") w.u8(0).str(op[1]).bytes(op[2]);
      else w.u8(1).str(op[1]);
    }
    return w.done();
  };
  const cmdKeys = (rk, db, prefix = "", limit = 4096, store = "kv") => mkW().str(rk).u8(4).str(db).str(store).str(prefix).u32(limit).done();
  const cmdClear = (rk, db, store = "kv") => mkW().str(rk).u8(5).str(db).str(store).done();

  try {
    const { factory, state, backing } = makeFakeIdb();
    setGlobal("indexedDB", { value: factory, writable: true });
    setGlobal("IDBKeyRange", { value: { lowerBound: (lower, lowerOpen = false) => ({ lower, lowerOpen }) }, writable: true });

    const { hx, sent } = mkHost();
    const run = async (frame) => {
      sent.length = 0;
      hx.exec(35, frame, 1);
      assert.equal(sent.length, 0, "HK_IDB_REPLY must never fire synchronously");
      await flush();
      assert.equal(sent.length, 1);
      assert.equal(sent[0].kind, 44);
      return { key: sent[0].key, res: decodeIdb(sent[0].pl) };
    };

    // 40a. Binary put/get (0x00 & 0xff), missing vs empty Uint8Array(0), max_bytes, delete.
    const bin = new Uint8Array([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff, 0x00]);
    assert.deepEqual((await run(cmdGet("g0", "db1", "missing"))).res, { kind: "none" });
    assert.deepEqual((await run(cmdPut("p1", "db1", "bin", bin))).res, { kind: "ok" });
    assert.deepEqual((await run(cmdPut("p2", "db1", "empty", new Uint8Array(0)))).res, { kind: "ok" });
    assert.deepEqual((await run(cmdGet("g1", "db1", "bin"))).res, { kind: "some", bytes: bin });
    assert.deepEqual((await run(cmdGet("g2", "db1", "empty"))).res, { kind: "some", bytes: new Uint8Array(0) });
    assert.deepEqual((await run(cmdGet("g3", "db1", "bin", "kv", 3))).res, { kind: "err", err: "Invalid" });
    assert.deepEqual((await run(cmdDel("d1", "db1", "bin"))).res, { kind: "ok" });
    assert.deepEqual((await run(cmdGet("g4", "db1", "bin"))).res, { kind: "none" });
    assert.equal(state.openCount, 1, "DB handle is cached across operations");

    // 40b. Fire-and-forget (empty reply_key) commits without emitting sendHost.
    sent.length = 0;
    hx.exec(35, cmdPut("", "db1", "ff", new Uint8Array([42])), 1);
    await flush();
    assert.equal(sent.length, 0);
    assert.deepEqual((await run(cmdGet("gff", "db1", "ff"))).res, { kind: "some", bytes: new Uint8Array([42]) });

    // 40c. Atomic batch commit and rollback on failure (QuotaExceededError).
    assert.deepEqual((await run(cmdBatch("b1", "db1", [
      ["put", "k1", new Uint8Array([1])],
      ["put", "k2", new Uint8Array([2])],
      ["del", "ff"],
    ]))).res, { kind: "ok" });
    assert.deepEqual((await run(cmdGet("gk1", "db1", "k1"))).res, { kind: "some", bytes: new Uint8Array([1]) });
    assert.deepEqual((await run(cmdGet("gff2", "db1", "ff"))).res, { kind: "none" });

    state.failPutKey = { key: "k_boom", err: domErr("QuotaExceededError") };
    assert.deepEqual((await run(cmdBatch("b2", "db1", [
      ["put", "k1", new Uint8Array([99])],
      ["del", "k2"],
      ["put", "k_boom", new Uint8Array([3])],
    ]))).res, { kind: "err", err: "QuotaExceeded" });
    // Rolled back completely!
    assert.deepEqual((await run(cmdGet("gk1b", "db1", "k1"))).res, { kind: "some", bytes: new Uint8Array([1]) });
    assert.deepEqual((await run(cmdGet("gk2b", "db1", "k2"))).res, { kind: "some", bytes: new Uint8Array([2]) });
    assert.deepEqual((await run(cmdGet("gkb", "db1", "k_boom"))).res, { kind: "none" });

    // Explicit tx abort -> Aborted.
    state.abortNextTx = domErr("AbortError");
    assert.deepEqual((await run(cmdPut("pa", "db1", "k1", new Uint8Array([77])))).res, { kind: "err", err: "Aborted" });
    assert.deepEqual((await run(cmdGet("gk1c", "db1", "k1"))).res, { kind: "some", bytes: new Uint8Array([1]) });

    // 40d. keys() with prefix, empty prefix, limit (incl. 0), and \uffff edge cases (with & without IDBKeyRange).
    assert.deepEqual((await run(cmdClear("cl0", "db1"))).res, { kind: "ok" });
    const keySet = ["a", "a\uffff", "a\uffff0", "a\uffff\uffff", "b", "room:1", "room:2", "\uffff", "\uffff\uffff"];
    assert.deepEqual((await run(cmdBatch("bk", "db1", keySet.map((k) => ["put", k, new Uint8Array([1])])))).res, { kind: "ok" });
    // Also inject a non-string key to ensure lowerBound("\uffff") stops cleanly before it.
    backing.get("db1").get("kv").set(["arr"], new Uint8Array([9]));

    for (const withRange of [true, false]) {
      setGlobal("IDBKeyRange", {
        value: withRange ? { lowerBound: (lower, lowerOpen = false) => ({ lower, lowerOpen }) } : undefined,
        writable: true,
      });
      assert.deepEqual((await run(cmdKeys("ka", "db1", ""))).res, { kind: "keys", keys: keySet });
      assert.deepEqual((await run(cmdKeys("kr", "db1", "room:"))).res, { kind: "keys", keys: ["room:1", "room:2"] });
      assert.deepEqual((await run(cmdKeys("kf1", "db1", "a"))).res, { kind: "keys", keys: ["a", "a\uffff", "a\uffff0", "a\uffff\uffff"] });
      assert.deepEqual((await run(cmdKeys("kf2", "db1", "a\uffff"))).res, { kind: "keys", keys: ["a\uffff", "a\uffff0", "a\uffff\uffff"] });
      assert.deepEqual((await run(cmdKeys("kf3", "db1", "\uffff"))).res, { kind: "keys", keys: ["\uffff", "\uffff\uffff"] });
      assert.deepEqual((await run(cmdKeys("kl", "db1", "a", 2))).res, { kind: "keys", keys: ["a", "a\uffff"] });
      assert.deepEqual((await run(cmdKeys("kl0", "db1", "a", 0))).res, { kind: "keys", keys: [] });
    }
    setGlobal("IDBKeyRange", { value: { lowerBound: (lower, lowerOpen = false) => ({ lower, lowerOpen }) }, writable: true });

    // 40e. tx.oncomplete gating: no reply until commit fires.
    state.holdCommits = true;
    sent.length = 0;
    hx.exec(35, cmdPut("gate", "db1", "gated", new Uint8Array([5])), 1);
    await flush();
    assert.equal(sent.length, 0, "must wait for tx.oncomplete, not req.onsuccess");
    assert.equal(state.pendingCommits.length, 1);
    state.holdCommits = false;
    state.pendingCommits.shift()();
    await flush();
    assert.equal(sent.length, 1);
    assert.deepEqual(decodeIdb(sent[0].pl), { kind: "ok" });

    // 40f. Wasm-buffer mutation AND ArrayBuffer detach before async open/tx completes.
    state.holdOpen = true;
    const rawFrame = cmdPut("mut", "db_mut", "k", new Uint8Array([0x11, 0x22, 0x33, 0xff]));
    const ab = new ArrayBuffer(rawFrame.byteLength);
    const view = new Uint8Array(ab);
    view.set(rawFrame);
    sent.length = 0;
    hx.exec(35, view, 1);
    view.fill(0xaa); // mutate immediately
    structuredClone(ab, { transfer: [ab] }); // detach immediately (simulates Wasm memory.grow)
    assert.equal(ab.byteLength, 0);
    state.holdOpen = false;
    while (state.pendingOpens.length) state.pendingOpens.shift()();
    await flush();
    assert.equal(sent.length, 1);
    assert.deepEqual(decodeIdb(sent[0].pl), { kind: "ok" });
    assert.deepEqual((await run(cmdGet("gmut", "db_mut", "k"))).res, {
      kind: "some",
      bytes: new Uint8Array([0x11, 0x22, 0x33, 0xff]),
    });

    // 40g. onblocked -> Blocked, late onsuccess closes dangling handle, retry succeeds.
    state.blockNextOpen = true;
    state.blockThenSucceed = true;
    const beforeConns = state.conns.length;
    assert.deepEqual((await run(cmdGet("blk", "db_blk", "k"))).res, { kind: "err", err: "Blocked" });
    await flush();
    assert.equal(state.conns.length, beforeConns + 1);
    assert.equal(state.conns[beforeConns].closed, true, "late onsuccess after onblocked must close connection");
    assert.deepEqual((await run(cmdGet("blk2", "db_blk", "k"))).res, { kind: "none" });

    // 40h. onversionchange closes & evicts, next op reopens; onclose also evicts.
    const db1Conn = state.conns.find((c) => c.name === "db1" && !c.closed);
    const opensBefore = state.openCount;
    db1Conn.onversionchange();
    assert.equal(db1Conn.closed, true);
    assert.deepEqual((await run(cmdGet("reopen", "db1", "gated"))).res, { kind: "some", bytes: new Uint8Array([5]) });
    assert.equal(state.openCount, opensBefore + 1);

    // 40i. SecurityError (sync throw, async error, throwing getter) and missing indexedDB -> Unavailable.
    state.failOpenSync = domErr("SecurityError");
    assert.deepEqual((await run(cmdGet("sec1", "db_sec", "k"))).res, { kind: "err", err: "Unavailable" });
    state.failOpenAsync = domErr("SecurityError");
    assert.deepEqual((await run(cmdGet("sec2", "db_sec", "k"))).res, { kind: "err", err: "Unavailable" });
    // Evicted after failure, so next open succeeds.
    assert.deepEqual((await run(cmdGet("sec3", "db_sec", "k"))).res, { kind: "none" });

    setGlobal("indexedDB", { get() { throw domErr("SecurityError"); } });
    assert.deepEqual((await run(cmdGet("sec4", "db1", "k"))).res, { kind: "err", err: "Unavailable" });
    setGlobal("indexedDB", { value: undefined, writable: true });
    assert.deepEqual((await run(cmdGet("sec5", "db1", "k"))).res, { kind: "err", err: "Unavailable" });
    setGlobal("indexedDB", { value: factory, writable: true });

    // 40j. Invalid frames: IDB_OP_INVALID (255), empty db/key, truncated, trailing, unknown op, missing store.
    assert.deepEqual((await run(mkW().str("i1").u8(255).done())).res, { kind: "err", err: "Invalid" });
    assert.deepEqual((await run(cmdGet("i2", "", "k"))).res, { kind: "err", err: "Invalid" });
    assert.deepEqual((await run(cmdPut("i3", "db1", "", new Uint8Array([1])))).res, { kind: "err", err: "Invalid" });
    assert.deepEqual((await run(mkW().str("i4").u8(99).str("db1").str("kv").done())).res, { kind: "err", err: "Invalid" });
    const withTrail = new Uint8Array([...cmdClear("i5", "db1"), 0]);
    assert.deepEqual((await run(withTrail)).res, { kind: "err", err: "Invalid" });
    const trunc = cmdClear("i6", "db1").slice(0, -1);
    assert.deepEqual((await run(trunc)).res, { kind: "err", err: "Invalid" });
    const missStore = (await run(cmdGet("i7", "db1", "k", "other_store"))).res;
    assert.equal(missStore.kind, "err");
    assert.equal(missStore.err, "Failed");

    // 40k. No reply after dispose (stop(), unmount, or gen bump); shared DB stays open for sibling island.
    const h2 = mkHost();
    state.holdCommits = true;
    h2.hx.exec(35, cmdPut("d_stop", "db1", "s1", new Uint8Array([1])), 1);
    await flush();
    h2.hx.stop();
    state.holdCommits = false;
    while (state.pendingCommits.length) state.pendingCommits.shift()();
    await flush();
    assert.equal(h2.sent.length, 0, "no reply after hx.stop()");

    const h3 = mkHost();
    state.holdCommits = true;
    h3.hx.exec(35, cmdPut("d_gen", "db1", "s2", new Uint8Array([2])), 1);
    await flush();
    h3.ctrl.gen = 2;
    state.holdCommits = false;
    while (state.pendingCommits.length) state.pendingCommits.shift()();
    await flush();
    assert.equal(h3.sent.length, 0, "no reply after gen bump");

    // Original island still reads from shared db1 without reopening.
    const opensAfterDispose = state.openCount;
    assert.deepEqual((await run(cmdGet("alive", "db1", "s1"))).res, { kind: "some", bytes: new Uint8Array([1]) });
    assert.equal(state.openCount, opensAfterDispose);

    // 40l. InvalidStateError on db.transaction (closing-connection race):
    // identity-checked cache eviction, reopen, and retry once; second failure returns error.
    const staleConn = state.conns.find((c) => c.name === "db1" && !c.closed);
    staleConn.closed = true; // closed without firing onversionchange/onclose yet
    const opensBeforeRace = state.openCount;
    // Two concurrent ops hit the same stale entry: first evicts & reopens, second must NOT evict
    // the freshly opened replacement entry (so only 1 reopen total, not 2!).
    sent.length = 0;
    hx.exec(35, cmdGet("race1", "db1", "s1"), 1);
    hx.exec(35, cmdGet("race2", "db1", "s1"), 1);
    await flush(20);
    assert.equal(sent.length, 2);
    assert.deepEqual(decodeIdb(sent[0].pl), { kind: "some", bytes: new Uint8Array([1]) });
    assert.deepEqual(decodeIdb(sent[1].pl), { kind: "some", bytes: new Uint8Array([1]) });
    assert.equal(state.openCount, opensBeforeRace + 1, "identity-checked eviction reopens only once");

    // If the reopened connection also throws InvalidStateError, retry stops after 1 retry.
    const origOpen = factory.open;
    let forceClosedOpens = 1;
    const curConn = state.conns.find((c) => c.name === "db1" && !c.closed);
    curConn.closed = true;
    factory.open = (name, ver) => {
      const req = origOpen(name, ver);
      if (name === "db1" && forceClosedOpens > 0) {
        forceClosedOpens--;
        let userOk = null;
        Object.defineProperty(req, "onsuccess", {
          configurable: true,
          get: () => userOk,
          set: (fn) => {
            userOk = (ev) => {
              req.result.closed = true;
              fn?.(ev);
            };
          },
        });
      }
      return req;
    };
    const opensBeforeDouble = state.openCount;
    const doubleFail = (await run(cmdGet("race_fail", "db1", "s1"))).res;
    factory.open = origOpen;
    assert.equal(doubleFail.kind, "err");
    assert.equal(doubleFail.err, "Failed");
    assert.equal(state.openCount, opensBeforeDouble + 1, "must retry at most once");

    // 40m. openIdb timeout (10_000 ms) rejects with Blocked, evicts by identity, and closes late onsuccess.
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    const capturedTimers = [];
    const clearedTimers = new Set();
    let nextTid = 9000;
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (ms === 10_000) {
        const id = ++nextTid;
        capturedTimers.push({ id, fn, ms });
        return id;
      }
      return origSetTimeout(fn, ms, ...args);
    };
    globalThis.clearTimeout = (id) => {
      if (typeof id === "number" && id > 9000) { clearedTimers.add(id); return; }
      return origClearTimeout(id);
    };
    try {
      state.holdOpen = true;
      const connsBeforeTo = state.conns.length;
      sent.length = 0;
      hx.exec(35, cmdGet("to1", "db_hung", "k"), 1);
      await flush();
      assert.equal(sent.length, 0);
      assert.equal(capturedTimers.length, 1);
      assert.equal(capturedTimers[0].ms, 10_000);
      // Fire the timeout synchronously without waiting 10 real seconds.
      capturedTimers[0].fn();
      await flush();
      assert.equal(sent.length, 1);
      assert.deepEqual(decodeIdb(sent[0].pl), { kind: "err", err: "Blocked" });

      // Start a fresh open for the same db BEFORE the hung open's late onsuccess arrives.
      const hungOpen = state.pendingOpens.shift();
      state.holdOpen = false;
      assert.deepEqual((await run(cmdGet("to2", "db_hung", "k"))).res, { kind: "none" });
      assert.equal(clearedTimers.has(capturedTimers[1].id), true, "successful open clears timeout");
      const opensAfterFresh = state.openCount;

      // Late onsuccess of the timed-out open must close its dangling handle and NOT evict the fresh one.
      hungOpen();
      await flush();
      const lateConn = state.conns[state.conns.length - 1];
      assert.equal(state.conns.length, connsBeforeTo + 2);
      assert.equal(lateConn.closed, true, "late onsuccess after timeout must close handle");
      assert.deepEqual((await run(cmdGet("to3", "db_hung", "k"))).res, { kind: "none" });
      assert.equal(state.openCount, opensAfterFresh, "late open must not evict fresh cached connection");
    } finally {
      state.holdOpen = false;
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  } finally {
    restoreGlobal("indexedDB", origIdbDesc);
    restoreGlobal("IDBKeyRange", origRangeDesc);
  }
}

// 42. blood-gpu: draws are skipped while no working program is active, never run with a previous one.
for (const file of ["./blood-gpu.js", "./blood-gpu.min.js"]) {
  const { applyGpu } = await import(file);

  // WebGL2 stub: sources containing "BROKEN" fail to compile, "UNLINKABLE" fail to link.
  // As in real WebGL, a deleted program stays active until useProgram replaces it.
  const mkCanvas = () => {
    const draws = [], uniforms = [];
    let active = null;
    const base = {
      COMPILE_STATUS: 1, LINK_STATUS: 2,
      isContextLost: () => false,
      createShader: () => ({ src: "" }),
      shaderSource(sh, src) { sh.src = src; },
      getShaderParameter: (sh) => !sh.src.includes("BROKEN"),
      getShaderInfoLog: () => "bad shader",
      createProgram: () => ({ shaders: [] }),
      attachShader(prog, sh) { prog.shaders.push(sh.src); },
      getProgramParameter: (prog) => !prog.shaders.some((src) => src.includes("UNLINKABLE")),
      getProgramInfoLog: () => "bad link",
      useProgram(prog) { active = prog; },
      drawArrays() { draws.push(frag()); },
      drawArraysInstanced() { draws.push(frag()); },
      getUniformLocation: (_prog, name) => name,
      uniform1f(loc, x) { uniforms.push([frag(), loc, x]); },
      uniform1i(loc, x) { uniforms.push([frag(), loc, x]); },
    };
    const frag = () => active && active.shaders[1];
    const gl = new Proxy(base, { get: (o, k) => (k in o ? o[k] : () => null) });
    return { draws, uniforms, frag, canvas: { width: 1, height: 1, addEventListener() {}, getContext: () => gl } };
  };

  const te = new TextEncoder();
  const mkFrame = (...cmds) => {
    const ops = [], data = [];
    for (const [op, ...args] of cmds) {
      ops.push(op);
      for (const a of args) {
        if (typeof a === "number") { ops.push(a); continue; }
        const raw = te.encode(a);
        ops.push(data.length, raw.length);
        data.push(...raw);
      }
    }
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
  const create = (id, src) => [3, id, src];
  const use = (id) => [4, id];
  const del = (id) => [24, id];
  const drawAll = [[22, 0, 0, 3], [23], [30, 0, 0, 3, 2]];
  const run = (...cmds) => {
    const { canvas, draws, uniforms, frag } = mkCanvas();
    assert.equal(applyGpu(canvas, mkFrame(...cmds)), cmds.length);
    return { active: frag(), draws, uniforms };
  };

  // uniform_1f "u" = 1.0, uniform_1i "i" = 5, bind_texture unit 2 "t", bind_texture_3d unit 3 "v".
  const setUniforms = [[14, "u", 0, 0, 128, 63], [18, "i", 5, 0, 0, 0], [20, 2, 1, "t"], [32, 3, 1, "v"]];
  const inactive = { active: null, draws: [], uniforms: [] };
  const drawnBy = (src) => ({
    active: src,
    draws: [src, src, src],
    uniforms: [[src, "u", 1], [src, "i", 5], [src, "t", 2], [src, "v", 3]],
  });

  const origError = console.error;
  const errors = [];
  console.error = (msg) => errors.push(msg);
  try {
    // Selecting a program that failed to compile or link, or was never created.
    assert.deepEqual(run(create(1, "A"), create(2, "BROKEN"), use(1), use(2), ...setUniforms, ...drawAll), inactive);
    assert.deepEqual(run(create(1, "A"), create(2, "UNLINKABLE"), use(1), use(2), ...setUniforms, ...drawAll), inactive);
    assert.deepEqual(run(create(1, "A"), use(1), use(9), ...setUniforms, ...drawAll), inactive);
    assert.equal(errors.length, 2);
    // Replacing the active program with one that fails, then with one that works.
    assert.deepEqual(run(create(1, "A"), use(1), create(1, "BROKEN"), ...setUniforms, ...drawAll), inactive);
    assert.deepEqual(run(create(1, "A"), use(1), create(1, "BROKEN"), create(1, "B"), use(1), ...setUniforms, ...drawAll), drawnBy("B"));
    // Deleting the active program.
    assert.deepEqual(run(create(1, "A"), use(1), del(1), ...setUniforms, ...drawAll), inactive);
    // A failed program that isn't active changes nothing, and id 0 is a valid program.
    assert.deepEqual(run(create(1, "A"), use(1), create(2, "BROKEN"), ...setUniforms, ...drawAll), drawnBy("A"));
    assert.deepEqual(run(create(0, "Z"), use(0), ...setUniforms, ...drawAll), drawnBy("Z"));
    // A later frame on the same canvas draws again once a working program is selected.
    const { canvas, draws } = mkCanvas();
    applyGpu(canvas, mkFrame(create(1, "A"), create(2, "BROKEN"), use(2), [23]));
    applyGpu(canvas, mkFrame(use(1), [23]));
    assert.deepEqual(draws, ["A"]);
  } finally {
    console.error = origError;
  }
}

// ── 43. blood-host: HC_WEBAUTHN (36) -> HK_WEBAUTHN_REPLY (45) passkeys ──
{
  const { createHost } = await import("./blood-host.js");
  const te = new TextEncoder();
  const td = new TextDecoder();
  const mkW = () => {
    const buf = [];
    const push = (u8) => { for (const b of u8) buf.push(b); };
    const api = {
      u8(v) { buf.push(v & 255); return api; },
      u32(v) { const a = new Uint8Array(4); new DataView(a.buffer).setUint32(0, v >>> 0, true); push(a); return api; },
      u64(v) { const a = new Uint8Array(8); new DataView(a.buffer).setBigUint64(0, BigInt(v), true); push(a); return api; },
      bytes(u8) { api.u32(u8.byteLength); push(u8); return api; },
      str(s) { return api.bytes(te.encode(s)); },
      done() { return new Uint8Array(buf); },
    };
    return api;
  };
  const decodePk = (u8) => {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let p = 0;
    const id = dv.getBigUint64(p, true); p += 8;
    const status = u8[p++];
    const readStr = () => {
      const n = dv.getUint32(p, true); p += 4;
      const s = td.decode(u8.subarray(p, p + n)); p += n;
      return s;
    };
    let out = { id, status };
    if (status === 0) out.json = readStr();
    else if (status === 6) out.msg = readStr();
    else if (status === 7) {
      const f = u8[p++];
      out.avail = { supported: !!(f & 1), platform: !!(f & 2), conditional: !!(f & 4), raw: f };
    } else if (status < 1 || status > 5) {
      throw new Error(`unexpected HK_WEBAUTHN_REPLY status ${status}`);
    }
    assert.equal(p, u8.byteLength, "no trailing bytes in HK_WEBAUTHN_REPLY");
    return out;
  };
  const flush = async (n = 12) => {
    for (let i = 0; i < n; i++) await Promise.resolve();
  };
  const domErr = (name, message = name) => Object.assign(new Error(message), { name });
  const cmdCreate = (id, json) => mkW().u8(1).u64(id).str(json).done();
  const cmdGet = (id, json, med = 0) => mkW().u8(2).u64(id).str(json).u8(med).done();
  const cmdAbort = (id) => mkW().u8(3).u64(id).done();
  const cmdAvail = (id) => mkW().u8(4).u64(id).done();
  const cmdInvalid = (id) => mkW().u8(255).u64(id).done();

  const origPkc = Object.getOwnPropertyDescriptor(globalThis, "PublicKeyCredential");
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const origSec = Object.getOwnPropertyDescriptor(globalThis, "isSecureContext");
  const setGlobal = (k, desc) => Object.defineProperty(globalThis, k, { configurable: true, ...desc });
  const restoreGlobal = (k, desc) => {
    if (desc) Object.defineProperty(globalThis, k, desc);
    else delete globalThis[k];
  };
  const mkHost = () => {
    const sent = [];
    const ctrl = { gen: 1, mounted: true };
    const hx = createHost({
      root: {},
      nodeByKey: () => null,
      isMounted: () => ctrl.mounted,
      isCurrentGen: (g) => g === ctrl.gen,
      sendHost: (kind, key, pl) => sent.push({ kind, key, pl: pl.slice() }),
    });
    return { hx, sent, ctrl };
  };

  try {
    // 43a. Missing PublicKeyCredential -> Unsupported (and available returns all-false).
    delete globalThis.PublicKeyCredential;
    setGlobal("navigator", { value: {}, writable: true });
    setGlobal("isSecureContext", { value: true, writable: true });
    {
      const { hx, sent } = mkHost();
      const run = async (frame) => {
        sent.length = 0;
        hx.exec(36, frame, 1);
        assert.equal(sent.length, 0, "HK_WEBAUTHN_REPLY must never fire synchronously");
        await flush();
        assert.equal(sent.length, 1);
        assert.equal(sent[0].kind, 45);
        assert.equal(sent[0].key, "");
        return decodePk(sent[0].pl);
      };
      assert.deepEqual(await run(cmdCreate(1n, '{"challenge":"AQ"}')), { id: 1n, status: 2 });
      assert.deepEqual(await run(cmdGet(2n, '{"challenge":"AQ"}', 1)), { id: 2n, status: 2 });
      assert.deepEqual(await run(cmdAvail(3n)), {
        id: 3n, status: 7, avail: { supported: false, platform: false, conditional: false, raw: 0 },
      });
    }

    // 43b. Native WebAuthn L3 (parse*FromJSON + toJSON), mediation, available, errors, and caps.
    const calls = [];
    let nextCreate = null;
    let nextGet = null;
    let platAvail = true;
    let condAvail = true;
    const l3Pkc = {
      parseCreationOptionsFromJSON(raw) { calls.push(["parseCreate", raw]); return { parsed: "create", raw }; },
      parseRequestOptionsFromJSON(raw) { calls.push(["parseGet", raw]); return { parsed: "get", raw }; },
      isUserVerifyingPlatformAuthenticatorAvailable() { return Promise.resolve(platAvail); },
      isConditionalMediationAvailable() { return Promise.resolve(condAvail); },
    };
    const creds = {
      create(opts) { calls.push(["create", opts]); return nextCreate(opts); },
      get(opts) { calls.push(["get", opts]); return nextGet(opts); },
    };
    setGlobal("PublicKeyCredential", { value: l3Pkc, writable: true });
    setGlobal("navigator", { value: { credentials: creds }, writable: true });

    {
      const { hx, sent } = mkHost();
      const run = async (frame) => {
        sent.length = 0;
        hx.exec(36, frame, 1);
        assert.equal(sent.length, 0, "HK_WEBAUTHN_REPLY must never fire synchronously");
        await flush();
        assert.equal(sent.length, 1);
        assert.equal(sent[0].kind, 45);
        assert.equal(sent[0].key, "");
        return decodePk(sent[0].pl);
      };

      // Insecure context -> Unsupported even when globals exist.
      setGlobal("isSecureContext", { value: false, writable: true });
      assert.deepEqual(await run(cmdCreate(10n, '{"challenge":"AQ"}')), { id: 10n, status: 2 });
      assert.deepEqual(await run(cmdAvail(11n)), {
        id: 11n, status: 7, avail: { supported: false, platform: false, conditional: false, raw: 0 },
      });
      setGlobal("isSecureContext", { value: true, writable: true });

      // available: both true, then platform-only.
      assert.deepEqual(await run(cmdAvail(12n)), {
        id: 12n, status: 7, avail: { supported: true, platform: true, conditional: true, raw: 7 },
      });
      condAvail = false;
      assert.deepEqual(await run(cmdAvail(13n)), {
        id: 13n, status: 7, avail: { supported: true, platform: true, conditional: false, raw: 3 },
      });

      // Native L3 create (with > MAX_SAFE_INTEGER u64 reqId).
      const bigId = 0xffff_ffff_ffff_ff01n;
      const l3Reg = { id: "AQID", rawId: "AQID", type: "public-key", response: { clientDataJSON: "e30", attestationObject: "oA" } };
      nextCreate = async () => ({ toJSON: () => l3Reg });
      calls.length = 0;
      const rCreate = await run(cmdCreate(bigId, '{"challenge":"AQ","rp":{"id":"example.com","name":"Ex"}}'));
      assert.equal(rCreate.id, bigId);
      assert.equal(rCreate.status, 0);
      assert.deepEqual(JSON.parse(rCreate.json), l3Reg);
      assert.equal(calls[0][0], "parseCreate");
      assert.equal(calls[1][0], "create");
      assert.equal(calls[1][1].publicKey.parsed, "create");
      assert.ok(calls[1][1].signal instanceof AbortSignal);

      // Native L3 get with all mediation modes (including "conditional").
      const l3Auth = { id: "AQID", rawId: "AQID", type: "public-key", response: { clientDataJSON: "e30", authenticatorData: "AA", signature: "BB" } };
      nextGet = async () => ({ toJSON: () => l3Auth });
      for (const [code, label] of [[0, "optional"], [1, "conditional"], [2, "required"], [3, "silent"]]) {
        calls.length = 0;
        const rg = await run(cmdGet(20n + BigInt(code), '{"challenge":"Ag"}', code));
        assert.equal(rg.status, 0);
        assert.deepEqual(JSON.parse(rg.json), l3Auth);
        assert.equal(calls[0][0], "parseGet");
        assert.equal(calls[1][1].mediation, label);
      }

      // null credential (e.g. silent mediation miss) -> Cancelled.
      nextGet = async () => null;
      assert.deepEqual(await run(cmdGet(30n, '{"challenge":"Ag"}', 3)), { id: 30n, status: 1 });

      // Error mapping.
      for (const [name, want] of [
        ["NotAllowedError", 1],
        ["AbortError", 1],
        ["InvalidStateError", 3],
        ["SecurityError", 4],
        ["TypeError", 5],
        ["EncodingError", 5],
      ]) {
        nextCreate = async () => { throw domErr(name, "boom"); };
        assert.deepEqual(await run(cmdCreate(40n, '{"challenge":"AQ"}')), { id: 40n, status: 0 + want });
      }
      nextCreate = async () => { throw domErr("NotSupportedError", "no alg"); };
      assert.deepEqual(await run(cmdCreate(41n, '{"challenge":"AQ"}')), {
        id: 41n, status: 6, msg: "NotSupportedError: no alg",
      });

      // Bad JSON, PK_OP_INVALID, invalid mediation, oversized options (> 64 KiB), oversized response (> 128 KiB).
      assert.deepEqual(await run(cmdCreate(50n, "{bad")), { id: 50n, status: 5 });
      assert.deepEqual(await run(cmdCreate(51n, "[]")), { id: 51n, status: 5 });
      assert.deepEqual(await run(cmdInvalid(52n)), { id: 52n, status: 5 });
      assert.deepEqual(await run(cmdGet(53n, '{"challenge":"AQ"}', 9)), { id: 53n, status: 5 });
      assert.deepEqual(await run(cmdCreate(54n, "x".repeat(65_537))), { id: 54n, status: 5 });
      nextCreate = async () => ({ toJSON: () => ({ id: "a".repeat(131_072), response: { clientDataJSON: "e30", attestationObject: "oA" } }) });
      const rBig = await run(cmdCreate(55n, '{"challenge":"AQ"}'));
      assert.equal(rBig.status, 6);
      assert.match(rBig.msg, /too large/);

      // Throwing or incomplete toJSON() (e.g. password-manager extension wrapper) falls back to manual encoder.
      nextCreate = async () => ({
        id: "YQ",
        rawId: new Uint8Array([97]).buffer,
        type: "public-key",
        toJSON() { throw new TypeError("Illegal invocation"); },
        response: {
          clientDataJSON: new Uint8Array([97]).buffer,
          attestationObject: new Uint8Array([1, 2, 3, 4]).buffer,
          getTransports: () => ["internal"],
        },
      });
      const rThrow = await run(cmdCreate(56n, '{"challenge":"AQ"}'));
      assert.equal(rThrow.status, 0);
      assert.deepEqual(JSON.parse(rThrow.json), {
        id: "YQ", rawId: "YQ", type: "public-key",
        response: { clientDataJSON: "YQ", attestationObject: "AQIDBA", transports: ["internal"] },
        clientExtensionResults: {},
      });

      // Post-ceremony serialization failure reports status 6 (Failed), never 5 (InvalidOptions).
      nextCreate = async () => ({
        id: "YQ",
        toJSON() { throw new TypeError("Illegal invocation"); },
        response: {},
      });
      const rSerFail = await run(cmdCreate(57n, '{"challenge":"AQ"}'));
      assert.equal(rSerFail.status, 6);

      // L3 parseCreationOptionsFromJSON throwing EncodingError maps to status 5 (InvalidOptions).
      const origParse = globalThis.PublicKeyCredential.parseCreationOptionsFromJSON;
      globalThis.PublicKeyCredential.parseCreationOptionsFromJSON = () => { throw domErr("EncodingError", "bad b64"); };
      try {
        assert.deepEqual(await run(cmdCreate(58n, '{"challenge":"!!!"}')), { id: 58n, status: 5 });
      } finally {
        globalThis.PublicKeyCredential.parseCreationOptionsFromJSON = origParse;
      }

      // User-initiated abort cancels in-flight conditional get via AbortController.
      let seenSignal = null;
      nextGet = (opts) => new Promise((_resolve, reject) => {
        seenSignal = opts.signal;
        opts.signal.addEventListener("abort", () => reject(domErr("AbortError", "aborted")));
      });
      sent.length = 0;
      hx.exec(36, cmdGet(60n, '{"challenge":"AQ"}', 1), 1);
      assert.equal(seenSignal.aborted, false);
      hx.exec(36, cmdAbort(60n), 1);
      assert.equal(seenSignal.aborted, true);
      await flush();
      assert.equal(sent.length, 1);
      assert.deepEqual(decodePk(sent[0].pl), { id: 60n, status: 1 });
      // Aborting an unknown id is a safe no-op.
      sent.length = 0;
      hx.exec(36, cmdAbort(999n), 1);
      await flush();
      assert.equal(sent.length, 0);
    }

    // 43c. L2 base64url fallback (no parse*FromJSON, no cred.toJSON) matching web.auth JSON shapes.
    setGlobal("PublicKeyCredential", { value: {}, writable: true });
    {
      const { hx, sent } = mkHost();
      const run = async (frame) => {
        sent.length = 0;
        hx.exec(36, frame, 1);
        await flush();
        assert.equal(sent.length, 1);
        return decodePk(sent[0].pl);
      };

      // Bytes [0xfb, 0xff, 0xfe] -> unpadded base64url "-__-" (tests '-', '_', and no '=' padding).
      const special = new Uint8Array([0xfb, 0xff, 0xfe]);
      const oneByte = new Uint8Array([0x61]); // "YQ" (would be "YQ==" if padded)
      const regOpts = {
        rp: { id: "example.com", name: "Example" },
        user: { id: "YQ", name: "alice", displayName: "Alice" },
        challenge: "-__-",
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
        timeout: 60000,
        excludeCredentials: [{ type: "public-key", id: "AQID", transports: ["internal"] }],
        authenticatorSelection: { residentKey: "preferred", requireResidentKey: false, userVerification: "preferred" },
        attestation: "none",
      };
      let gotCreateOpts = null;
      nextCreate = async (opts) => {
        gotCreateOpts = opts;
        return {
          id: "-__-",
          rawId: special.buffer,
          type: "public-key",
          authenticatorAttachment: "platform",
          response: {
            clientDataJSON: oneByte.buffer,
            attestationObject: new Uint8Array([1, 2, 3, 4]).buffer, // "AQIDBA"
            getTransports: () => ["internal", "hybrid"],
          },
        };
      };
      const rc = await run(cmdCreate(70n, JSON.stringify(regOpts)));
      assert.equal(rc.status, 0);
      assert.deepEqual(gotCreateOpts.publicKey.challenge, special);
      assert.deepEqual(gotCreateOpts.publicKey.user.id, oneByte);
      assert.deepEqual(gotCreateOpts.publicKey.excludeCredentials[0].id, new Uint8Array([1, 2, 3]));
      assert.deepEqual(JSON.parse(rc.json), {
        id: "-__-",
        rawId: "-__-",
        type: "public-key",
        authenticatorAttachment: "platform",
        response: {
          clientDataJSON: "YQ",
          attestationObject: "AQIDBA",
          transports: ["internal", "hybrid"],
        },
        clientExtensionResults: {},
      });

      const authOpts = {
        challenge: "YQ",
        timeout: 60000,
        rpId: "example.com",
        allowCredentials: [{ type: "public-key", id: "-__-" }],
        userVerification: "preferred",
      };
      let gotGetOpts = null;
      nextGet = async (opts) => {
        gotGetOpts = opts;
        return {
          id: "-__-",
          rawId: special.buffer,
          type: "public-key",
          authenticatorAttachment: null,
          response: {
            clientDataJSON: oneByte.buffer,
            authenticatorData: new Uint8Array([1, 2]).buffer, // "AQI"
            signature: special.buffer,
            userHandle: oneByte.buffer,
          },
        };
      };
      const rg = await run(cmdGet(71n, JSON.stringify(authOpts), 0));
      assert.equal(rg.status, 0);
      assert.deepEqual(gotGetOpts.publicKey.challenge, oneByte);
      assert.deepEqual(gotGetOpts.publicKey.allowCredentials[0].id, special);
      assert.deepEqual(JSON.parse(rg.json), {
        id: "-__-",
        rawId: "-__-",
        type: "public-key",
        response: {
          clientDataJSON: "YQ",
          authenticatorData: "AQI",
          signature: "-__-",
          userHandle: "YQ",
        },
        clientExtensionResults: {},
      });

      // userHandle: null is omitted; padded/invalid base64url in options -> InvalidOptions.
      nextGet = async () => ({
        id: "YQ",
        rawId: oneByte.buffer,
        type: "public-key",
        response: {
          clientDataJSON: oneByte.buffer,
          authenticatorData: oneByte.buffer,
          signature: oneByte.buffer,
          userHandle: null,
        },
      });
      const rg2 = await run(cmdGet(72n, '{"challenge":"YQ"}', 0));
      assert.equal("userHandle" in JSON.parse(rg2.json).response, false);
      assert.deepEqual(await run(cmdGet(73n, '{"challenge":"YQ=="}', 0)), { id: 73n, status: 5 });
      assert.deepEqual(await run(cmdGet(74n, '{"challenge":"a"}', 0)), { id: 74n, status: 5 });
      assert.deepEqual(await run(cmdCreate(75n, '{"challenge":"YQ"}')), { id: 75n, status: 5 });

      // L2 available with missing static probe methods -> supported: true, platform/conditional: false.
      assert.deepEqual(await run(cmdAvail(76n)), {
        id: 76n, status: 7, avail: { supported: true, platform: false, conditional: false, raw: 1 },
      });
    }

    // 43d. Island close (stop), HMR teardown (stopSubs), and stale gen abort pending & suppress replies.
    {
      const { hx, sent } = mkHost();
      const signals = [];
      let resolveLate;
      nextGet = (opts) => new Promise((resolve, reject) => {
        signals.push(opts.signal);
        resolveLate = resolve;
        opts.signal.addEventListener("abort", () => reject(domErr("AbortError")));
      });
      hx.exec(36, cmdGet(80n, '{"challenge":"YQ"}', 1), 1);
      hx.stopSubs(); // HMR teardown (even without bumping gen)
      assert.equal(signals[0].aborted, true);
      resolveLate?.(null);
      await flush();
      assert.equal(sent.length, 0, "no reply delivered after stopSubs()");

      hx.exec(36, cmdGet(81n, '{"challenge":"YQ"}', 1), 1);
      hx.stop(); // island close
      assert.equal(signals[1].aborted, true);
      await flush();
      assert.equal(sent.length, 0, "no reply delivered after stop()");
    }
    {
      const { hx, sent, ctrl } = mkHost();
      let resolveGet;
      nextGet = () => new Promise((resolve) => { resolveGet = resolve; });
      hx.exec(36, cmdGet(82n, '{"challenge":"YQ"}', 0), 1);
      ctrl.gen = 2;
      resolveGet({ toJSON: () => ({ id: "YQ" }) });
      await flush();
      assert.equal(sent.length, 0, "no reply delivered for stale gen");
      hx.stop();
    }
  } finally {
    restoreGlobal("PublicKeyCredential", origPkc);
    restoreGlobal("navigator", origNav);
    restoreGlobal("isSecureContext", origSec);
  }
}

// 44. blood-boot: data-bw-key lazy shortcut-wake for .Interact islands (BW_REPLAY only).
{
  const { scheduleBoot } = await import("./blood-boot.js");
  const { createNet } = await import("./blood-net.js");
  const pure = await import("./blood-boot-slots-pure.min.js");

  const mkTarget = () => {
    const listeners = new Map();
    return {
      listeners,
      addEventListener(type, fn) {
        let s = listeners.get(type);
        if (!s) { s = new Set(); listeners.set(type, s); }
        s.add(fn);
      },
      removeEventListener(type, fn) {
        const s = listeners.get(type);
        if (s) { s.delete(fn); if (!s.size) listeners.delete(type); }
      },
      dispatchEvent(ev) {
        const s = listeners.get(ev.type);
        if (s) for (const fn of [...s]) fn(ev);
        return !ev.defaultPrevented;
      },
    };
  };
  const mkRoot = (attrs = {}) => {
    const t = mkTarget();
    const map = new Map(Object.entries({ "data-bw-boot": "interact", ...attrs }));
    return Object.assign(t, {
      tagName: "DIV",
      childNodes: [],
      parentNode: null,
      isConnected: true,
      getAttribute: (k) => (map.has(k) ? map.get(k) : null),
      hasAttribute: (k) => map.has(k),
      setAttribute: (k, v) => map.set(k, String(v)),
      removeAttribute: (k) => map.delete(k),
    });
  };
  const mkKey = (key, extra = {}) => ({
    type: "keydown",
    key,
    code: extra.code ?? (key.length === 1 ? `Key${key.toUpperCase()}` : key),
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    defaultPrevented: false,
    propagationStopped: false,
    target: { nodeType: 1, tagName: "BODY" },
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this.propagationStopped = true; },
    ...extra,
  });
  const flush = () => new Promise((r) => setTimeout(r, 0));

  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origWin = Object.getOwnPropertyDescriptor(globalThis, "window");
  const origKb = Object.getOwnPropertyDescriptor(globalThis, "KeyboardEvent");
  const restore = (k, d) => {
    if (d) Object.defineProperty(globalThis, k, d);
    else delete globalThis[k];
  };

  class FakeKeyboardEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.bubbles = !!init.bubbles;
      this.cancelable = !!init.cancelable;
      this.key = init.key ?? "";
      this.code = init.code ?? "";
      this.ctrlKey = !!init.ctrlKey;
      this.metaKey = !!init.metaKey;
      this.altKey = !!init.altKey;
      this.shiftKey = !!init.shiftKey;
      this.defaultPrevented = false;
    }
    preventDefault() { if (this.cancelable) this.defaultPrevented = true; }
  }

  try {
    Object.defineProperty(globalThis, "KeyboardEvent", { value: FakeKeyboardEvent, configurable: true, writable: true });

    // 44a. mod+k (metaKey and ctrlKey) wakes, calls preventDefault, removes listener, and replays on window into blood-net setShortcuts.
    for (const mod of ["metaKey", "ctrlKey"]) {
      const doc = mkTarget();
      const win = mkTarget();
      Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });
      Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });

      const root = mkRoot({ "data-bw-key": "mod+k" });
      const fired = [];
      const replayed = [];
      win.addEventListener("keydown", (e) => replayed.push(e));
      const net = createNet({
        root,
        isCurrentGen: () => true,
        sendShortcut: (id, e) => fired.push({ id, key: e.key, meta: e.metaKey, ctrl: e.ctrlKey }),
      }, () => {});

      let resolveBoot;
      let starts = 0;
      scheduleBoot(root, () => {
        starts++;
        return new Promise((r) => { resolveBoot = r; });
      });
      assert.equal(doc.listeners.get("keydown")?.size, 1);

      // Extra modifiers (including Ctrl+Meta+K) do not match mod+k.
      doc.dispatchEvent(mkKey("k", { [mod]: true, shiftKey: true }));
      doc.dispatchEvent(mkKey("k", { [mod]: true, altKey: true }));
      const both = mkKey("k", { ctrlKey: true, metaKey: true });
      doc.dispatchEvent(both);
      assert.equal(both.defaultPrevented, false, "Ctrl+Meta+K must not preventDefault for mod+k");
      assert.equal(both.propagationStopped, false, "Ctrl+Meta+K must not stopPropagation for mod+k");
      assert.equal(starts, 0);

      // mod+k works even while focused inside an <input>.
      const ev = mkKey("k", { [mod]: true, code: "KeyK", target: { nodeType: 1, tagName: "INPUT" } });
      doc.dispatchEvent(ev);
      assert.equal(ev.defaultPrevented, true, "wake key must preventDefault");
      assert.equal(starts, 1, "wake key must trigger boot");
      assert.equal(doc.listeners.get("keydown")?.size ?? 0, 0, "listener removed immediately on match");
      assert.equal(replayed.length, 0, "not replayed before hydration");

      // Simulate mountIsland registering sub.shortcut synchronously (data-bw-feat="net" preloaded).
      // flags: 8 = meta, 2 = ctrl, 16 = preventDefault, ignore_inputs: false (no 32).
      net.setShortcuts([
        { id: "k:24", key: "k", flags: 8 | 16 },
        { id: "k:18", key: "k", flags: 2 | 16 },
      ], 1);
      root.setAttribute("data-bw-hydrated", "1");
      resolveBoot({ unmount() {} });
      await flush();

      assert.equal(replayed.length, 1);
      assert.equal(replayed[0] instanceof FakeKeyboardEvent, true);
      assert.equal(replayed[0].bubbles, true);
      assert.equal(replayed[0].cancelable, true);
      assert.equal(replayed[0].code, "KeyK");
      assert.equal(replayed[0].__bwReplayed, true);
      assert.equal(fired.length, 1, "blood-net shortcut listener must receive synthetic replay");
      assert.equal(fired[0].id, mod === "metaKey" ? "k:24" : "k:18");
      net.setShortcuts([], 1);
    }

    // 44b. Bare "/" and comma-separated specs; ignored in editable elements and with modifiers.
    {
      const doc = mkTarget();
      const win = mkTarget();
      Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });
      Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });

      const root = mkRoot({ "data-bw-key": " Mod+K , / " });
      let starts = 0;
      scheduleBoot(root, () => { starts++; root.setAttribute("data-bw-hydrated", "1"); return Promise.resolve({}); });

      for (const target of [
        { nodeType: 1, tagName: "INPUT" },
        { nodeType: 1, tagName: "TEXTAREA" },
        { nodeType: 1, tagName: "SELECT" },
        { nodeType: 1, tagName: "DIV", isContentEditable: true },
      ]) {
        const ev = mkKey("/", { code: "Slash", target });
        doc.dispatchEvent(ev);
        assert.equal(ev.defaultPrevented, false);
        assert.equal(starts, 0, `bare / must be ignored in ${target.tagName}`);
      }
      for (const extra of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }, { shiftKey: true }]) {
        const ev = mkKey("/", { code: "Slash", ...extra });
        doc.dispatchEvent(ev);
        assert.equal(starts, 0, "bare / must be ignored with modifiers");
      }
      // defaultPrevented, repeat, isComposing ignored.
      for (const extra of [{ defaultPrevented: true }, { repeat: true }, { isComposing: true }]) {
        doc.dispatchEvent(mkKey("k", { metaKey: true, ...extra }));
        assert.equal(starts, 0);
      }
      // Plain "/" on non-editable target wakes.
      const ok = mkKey("/", { code: "Slash" });
      doc.dispatchEvent(ok);
      assert.equal(ok.defaultPrevented, true);
      assert.equal(starts, 1);
      await flush();
    }

    // 44c. Explicit ctrl+, meta+, alt+, shift+ modifiers and unknown modifier rejection.
    {
      const cases = [
        ["ctrl+p", { ctrlKey: true }, { metaKey: true }],
        ["meta+p", { metaKey: true }, { ctrlKey: true }],
        ["alt+p", { altKey: true }, { ctrlKey: true }],
        ["shift+p", { shiftKey: true }, { altKey: true }],
        ["mod+shift+p", { metaKey: true, shiftKey: true }, { metaKey: true }],
      ];
      for (const [spec, good, bad] of cases) {
        const doc = mkTarget();
        const win = mkTarget();
        Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });
        Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
        const root = mkRoot({ "data-bw-key": `bogus+p,${spec}` });
        let starts = 0;
        scheduleBoot(root, () => { starts++; return Promise.resolve({}); });
        doc.dispatchEvent(mkKey("p", bad));
        doc.dispatchEvent(mkKey("p", {}));
        assert.equal(starts, 0, `${spec} rejected mismatch`);
        doc.dispatchEvent(mkKey("P", good));
        assert.equal(starts, 1, `${spec} matched`);
        await flush();
      }
    }

    // 44d. Booting via click, pointerenter, or focusin cleans up the document keydown listener.
    for (const evType of ["click", "pointerenter", "focusin"]) {
      const doc = mkTarget();
      const win = mkTarget();
      Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });
      Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
      const root = mkRoot({ "data-bw-key": "mod+k" });
      let starts = 0;
      scheduleBoot(root, () => { starts++; root.setAttribute("data-bw-hydrated", "1"); return Promise.resolve({}); });
      assert.equal(doc.listeners.get("keydown")?.size, 1);
      root.dispatchEvent({ type: evType, target: root, button: 0, bubbles: true });
      await flush();
      assert.equal(starts, 1);
      assert.equal(doc.listeners.get("keydown")?.size ?? 0, 0, `${evType} must clean up keydown listener`);
    }

    // 44e. Disconnected root cleans up without booting; disconnecting during boot skips replay.
    {
      const doc = mkTarget();
      const win = mkTarget();
      Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });
      Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
      const root = mkRoot({ "data-bw-key": "mod+k" });
      let starts = 0;
      scheduleBoot(root, () => { starts++; return Promise.resolve({}); });
      root.isConnected = false;
      const ev = mkKey("k", { metaKey: true });
      doc.dispatchEvent(ev);
      assert.equal(starts, 0);
      assert.equal(ev.defaultPrevented, false);
      assert.equal(doc.listeners.get("keydown")?.size ?? 0, 0);

      const root2 = mkRoot({ "data-bw-key": "mod+k" });
      let resolve2;
      let replayed = 0;
      win.addEventListener("keydown", () => replayed++);
      scheduleBoot(root2, () => new Promise((r) => { resolve2 = r; }));
      doc.dispatchEvent(mkKey("k", { metaKey: true }));
      root2.isConnected = false;
      resolve2({});
      await flush();
      assert.equal(replayed, 0, "disconnected root must not replay keydown");
    }

    // 44f. blood-boot-slots-pure.min.js (BW_REPLAY: false) ignores data-bw-key completely.
    {
      const doc = mkTarget();
      Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });
      const root = mkRoot({ "data-bw-key": "mod+k" });
      let starts = 0;
      pure.scheduleBoot(root, () => { starts++; return Promise.resolve({}); });
      assert.equal(doc.listeners.get("keydown")?.size ?? 0, 0);
      doc.dispatchEvent(mkKey("k", { metaKey: true }));
      assert.equal(starts, 0);
    }

    // 44g. Matching wake key calls stopPropagation() so existing window listeners see it once (on replay).
    {
      const doc = mkTarget();
      const win = mkTarget();
      const dispatchBubbling = (ev) => {
        doc.dispatchEvent(ev);
        if (!ev.propagationStopped) win.dispatchEvent(ev);
      };
      Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });
      Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });

      const seen = [];
      win.addEventListener("keydown", (e) => seen.push({ key: e.key, replayed: !!e.__bwReplayed }));

      const root = mkRoot({ "data-bw-key": "mod+k" });
      let resolveBoot;
      scheduleBoot(root, () => new Promise((r) => { resolveBoot = r; }));

      // Non-matching key still bubbles to window.
      const other = mkKey("j", { metaKey: true });
      dispatchBubbling(other);
      assert.equal(other.propagationStopped, false);
      assert.deepEqual(seen, [{ key: "j", replayed: false }]);
      seen.length = 0;

      // Matching key stops propagation before reaching window, then replays once on window.
      const ev = mkKey("k", { metaKey: true });
      dispatchBubbling(ev);
      assert.equal(ev.defaultPrevented, true);
      assert.equal(ev.propagationStopped, true);
      assert.equal(seen.length, 0, "original keydown must not bubble to window");

      root.setAttribute("data-bw-hydrated", "1");
      resolveBoot({ unmount() {} });
      await flush();
      assert.deepEqual(seen, [{ key: "k", replayed: true }], "window listener must see shortcut once on replay");
    }

    // 44h. Detached island root is not strongly retained by the document keydown listener.
    if (typeof Bun !== "undefined" && typeof Bun.gc === "function") {
      const doc = mkTarget();
      const win = mkTarget();
      Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });
      Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });

      const attachAndDrop = (n) => {
        const refs = [];
        for (let i = 0; i < n; i++) {
          const root = mkRoot({ "data-bw-key": "mod+k" });
          scheduleBoot(root, () => Promise.resolve({}));
          root.isConnected = false;
          refs.push(new WeakRef(root));
        }
        return refs;
      };
      const refs = attachAndDrop(16);
      assert.equal(doc.listeners.get("keydown")?.size, 16);
      // Run GC inside fresh timer turns without calling deref() first (TC39 WeakRef kept-alive-during-job
      // and JSC conservative stack scanning can pin a single slot in a large async module frame).
      for (let i = 0; i < 4; i++) {
        await new Promise((r) => setTimeout(() => { Bun.gc(true); r(); }, 10));
      }
      await flush();
      const alive = refs.filter((wr) => wr.deref() !== undefined).length;
      assert.ok(alive < refs.length, `detached roots must be garbage-collectable (alive=${alive}/${refs.length})`);
      assert.equal(doc.listeners.get("keydown")?.size ?? 0, alive, "FinalizationRegistry must remove collected wake listeners");
      if (alive > 0) {
        doc.dispatchEvent(mkKey("k", { metaKey: true }));
        assert.equal(doc.listeners.get("keydown")?.size ?? 0, 0);
      }
    }

    // 44i. data-bw-key preloads blood-net before mountIsland even when data-bw-feat omits "net".
    {
      const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
      // BWOP v4 OPEN frame with CMD_SHORTCUTS (31): [{ id: "k:24", key: "k", flags: 8 | 16 }].
      const strs = new TextEncoder().encode("k:24k");
      const body = new Uint8Array([31, 1, 0, 0, 4, 4, 1, 8 | 16]);
      const openFrame = new Uint8Array(24 + body.length + strs.length);
      const dv = new DataView(openFrame.buffer);
      dv.setUint32(0, 0x504f5742, true);
      dv.setUint16(4, 4, true);
      dv.setUint16(6, 1, true);
      dv.setUint32(8, 1, true);
      dv.setUint32(12, 1, true);
      dv.setUint32(16, body.length, true);
      dv.setUint32(20, strs.length, true);
      openFrame.set(body, 24);
      openFrame.set(strs, 24 + body.length);

      const mkWasmExports = (events) => {
        const memory = new WebAssembly.Memory({ initial: 2 });
        let bump = 256;
        return {
          memory,
          blood_alloc(cap) { const p = bump; bump += (cap + 15) & ~15; return p; },
          blood_free() {},
          bw_call(op, _h, _arg, _inPtr, _inLen, outPtr) {
            if (op === 0) return 1n;
            if (op === 3) {
              new Uint8Array(memory.buffer, outPtr, openFrame.length).set(openFrame);
              return BigInt(openFrame.length);
            }
            if (op === 2) events.push(op);
            return 0n;
          },
        };
      };

      const origFetch = globalThis.fetch;
      const origInst = WebAssembly.instantiate;
      try {
        // Fresh bundle instances so module-scoped netMod starts null in each case.
        for (const [tag, extraAttrs, viaPointerFirst] of [
          ["no-feat", {}, false],
          ["motion-only", { "data-bw-feat": "motion" }, false],
          ["pointer-first", {}, true],
        ]) {
          delete globalThis.document;
          delete globalThis.window;
          const fresh = await import(`./blood-boot-prod.min.js?wake-net=${tag}`);
          const doc = mkTarget();
          const win = mkTarget();
          Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });
          Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });

          const events = [];
          let releaseFetch;
          globalThis.fetch = () => new Promise((resolve) => {
            const resp = {
              ok: true, status: 200, headers: { get: () => "" },
              arrayBuffer: async () => EMPTY_WASM.buffer.slice(0),
            };
            if (viaPointerFirst) releaseFetch = () => resolve(resp);
            else resolve(resp);
          });
          WebAssembly.instantiate = async () => ({ exports: mkWasmExports(events) });

          const root = mkRoot({
            "data-bw-island": "search",
            "data-bw-src": `/wake-${tag}.wasm`,
            "data-bw-key": "mod+k",
            ...extraAttrs,
          });
          fresh.scheduleBoot(root);
          if (viaPointerFirst) {
            root.dispatchEvent({ type: "pointerenter", target: root, bubbles: true });
            doc.dispatchEvent(mkKey("k", { metaKey: true }));
            releaseFetch();
          } else {
            doc.dispatchEvent(mkKey("k", { metaKey: true }));
          }
          for (let i = 0; i < 20 && root.getAttribute("data-bw-hydrated") !== "1"; i++) {
            await flush();
          }
          await flush();
          assert.equal(root.getAttribute("data-bw-hydrated"), "1", `${tag}: island must hydrate`);
          assert.equal(events.length, 1, `${tag}: first mod+k must reach setShortcuts without data-bw-feat="net"`);
        }

        // Control: without data-bw-key or data-bw-feat, net is NOT preloaded before mountIsland returns.
        {
          delete globalThis.document;
          delete globalThis.window;
          const fresh = await import("./blood-boot-prod.min.js?wake-net=ctrl");
          const doc = mkTarget();
          const win = mkTarget();
          Object.defineProperty(globalThis, "document", { value: doc, configurable: true, writable: true });
          Object.defineProperty(globalThis, "window", { value: win, configurable: true, writable: true });
          globalThis.fetch = async () => ({
            ok: true, status: 200, headers: { get: () => "" },
            arrayBuffer: async () => EMPTY_WASM.buffer.slice(0),
          });
          WebAssembly.instantiate = async () => ({ exports: mkWasmExports([]) });
          const root = mkRoot({ "data-bw-island": "search", "data-bw-src": "/wake-ctrl.wasm" });
          const h = await fresh.bootIsland(root);
          assert.ok(h);
          assert.equal(win.listeners.get("keydown")?.size ?? 0, 0, "control: net loads lazily without data-bw-key");
          await flush();
          h.unmount();
        }
      } finally {
        globalThis.fetch = origFetch;
        WebAssembly.instantiate = origInst;
      }
    }
  } finally {
    restore("document", origDoc);
    restore("window", origWin);
    restore("KeyboardEvent", origKb);
  }
}

// 45. blood-boot: pre-hydration dirty form-control sync, mismatch restore, all-mode click/focusin replay, and autofocus input wake.
{
  const { bootIsland, scheduleBoot } = await import("./blood-boot.js");
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { dirname, join } = await import("node:path");
  const te = new TextEncoder();
  const td = new TextDecoder();
  const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
  const flush = () => new Promise((r) => setTimeout(r, 0));

  const encPatch = (epoch, opsFn) => {
    const body = [];
    const strs = [];
    let u16 = 0, count = 0;
    const u8 = (v) => body.push(v & 255);
    const u16le = (v) => { u8(v); u8(v >> 8); };
    const u32le = (v) => { u8(v); u8(v >> 8); u8(v >> 16); u8(v >> 24); };
    const u64le = (v) => { const b = BigInt(v); for (let i = 0; i < 8; i++) u8(Number((b >> BigInt(i * 8)) & 255n)); };
    const v32 = (v) => { while (v >= 128) { u8((v & 127) | 128); v >>>= 7; } u8(v); };
    const sref = (s) => {
      if (!s) { u8(0); u8(0); return; }
      const b = te.encode(s);
      const off = u16;
      for (const x of b) strs.push(x);
      u16 += s.length;
      v32(off); v32(s.length);
    };
    opsFn({
      adoptEl(h, parent, ci, tag, key = 0n) { count++; u8(13); u32le(h); u32le(parent); u32le(ci); sref(tag); u64le(key); },
      createEl(h, tag, key = 0n) { count++; u8(1); u32le(h); sref(tag); u64le(key); },
      append(p, c) { count++; u8(4); u32le(p); u32le(c); },
      setAttr(h, k, v) { count++; u8(8); u32le(h); sref(k); sref(v); },
      setHandlers(h, list) {
        count++; u8(12); u32le(h); u16le(list.length);
        for (const [evCode, flags, id] of list) { u8(evCode); u8(flags); u64le(id); }
      },
      clearRoot() { count++; u8(27); },
    });
    const out = new Uint8Array(24 + body.length + strs.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x504f5742, true);
    dv.setUint16(4, 4, true);
    dv.setUint16(6, 1, true); // FLAG_UTF16_OFFSETS
    dv.setUint32(8, epoch, true);
    dv.setUint32(12, count, true);
    dv.setUint32(16, body.length, true);
    dv.setUint32(20, strs.length, true);
    out.set(body, 24);
    out.set(strs, 24 + body.length);
    return out;
  };

  class FNode {
    constructor(tag, attrs = {}) {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this.attrs = new Map(Object.entries(attrs));
      this.childNodes = [];
      this.parentNode = null;
      this.isConnected = true;
      this.listeners = new Map();
      this.focusCalls = [];
      this.selCalls = [];
      this.id = attrs.id != null ? String(attrs.id) : "";
      this.name = attrs.name != null ? String(attrs.name) : "";
      this.disabled = Boolean(attrs.disabled);
      if (this.tagName === "INPUT" || this.tagName === "TEXTAREA") {
        this.defaultValue = attrs.value != null ? String(attrs.value) : "";
        this.value = this.defaultValue;
        this.selectionStart = 0;
        this.selectionEnd = 0;
        this.selectionDirection = "none";
      }
      if (this.tagName === "INPUT") {
        this.type = String(attrs.type || "text").toLowerCase();
        this.defaultChecked = Boolean(attrs.checked);
        this.checked = this.defaultChecked;
        this._sanitizeInput();
      }
      if (this.tagName === "SELECT") {
        this.options = [];
        this.value = "";
        this.multiple = Boolean(attrs.multiple);
        this.size = attrs.size != null ? Number(attrs.size) : 0;
      }
      if (this.tagName === "OPTION") {
        this.value = attrs.value != null ? String(attrs.value) : "";
        this.defaultSelected = Boolean(attrs.selected);
        this.selected = this.defaultSelected;
      }
    }
    get parentElement() { return this.parentNode; }
    get firstChild() { return this.childNodes[0] || null; }
    _sanitizeInput() {
      if (this.tagName !== "INPUT") return;
      if (this.type === "color") {
        this.value = /^#[0-9a-f]{6}$/i.test(this.value) ? this.value.toLowerCase() : "#000000";
      } else if (this.type === "range") {
        const minAttr = this.getAttribute("min");
        const maxAttr = this.getAttribute("max");
        const stepAttr = this.getAttribute("step");
        const min = minAttr != null && minAttr !== "" && !Number.isNaN(Number(minAttr)) ? Number(minAttr) : 0;
        const rawMax = maxAttr != null && maxAttr !== "" && !Number.isNaN(Number(maxAttr)) ? Number(maxAttr) : 100;
        const max = Math.max(min, rawMax);
        const step = stepAttr === "any" ? null : (stepAttr != null && Number(stepAttr) > 0 ? Number(stepAttr) : 1);
        const raw = this.value;
        let n = raw !== "" && !Number.isNaN(Number(raw)) ? Number(raw) : min + (max - min) / 2;
        if (n < min) n = min;
        if (n > max) n = max;
        if (step !== null) {
          const snapped = min + Math.floor((n - min) / step + 0.5) * step;
          n = snapped <= max ? snapped : min + Math.floor((max - min) / step) * step;
        }
        this.value = String(n);
      }
    }
    set textContent(v) {
      if (v === "") {
        const detach = (n) => {
          n.isConnected = false;
          for (const c of n.childNodes) detach(c);
        };
        for (const c of this.childNodes) { c.parentNode = null; detach(c); }
        this.childNodes = [];
      }
    }
    appendChild(c) {
      c.parentNode = this;
      c.isConnected = true;
      this.childNodes.push(c);
      if (this.tagName === "SELECT" && c.tagName === "OPTION") this.options.push(c);
      return c;
    }
    getAttribute(k) { return this.attrs.has(k) ? this.attrs.get(k) : null; }
    hasAttribute(k) { return this.attrs.has(k); }
    setAttribute(k, v) {
      const s = String(v);
      this.attrs.set(k, s);
      if (k === "id") this.id = s;
      else if (k === "name") this.name = s;
      else if (k === "disabled") this.disabled = true;
      if (this.tagName === "INPUT") {
        if (k === "type") { this.type = s.toLowerCase(); this._sanitizeInput(); }
        else if (k === "value") { this.defaultValue = s; this.value = s; this._sanitizeInput(); }
        else if (k === "min" || k === "max" || k === "step") this._sanitizeInput();
      } else if (this.tagName === "SELECT") {
        if (k === "multiple") this.multiple = true;
        else if (k === "size") this.size = Number(s) || 0;
      } else if (this.tagName === "OPTION") {
        if (k === "value") this.value = s;
        else if (k === "selected") { this.defaultSelected = true; this.selected = true; }
      }
    }
    removeAttribute(k) { this.attrs.delete(k); }
    querySelectorAll(sel) {
      const want = new Set(sel.split(",").map((s) => s.trim().toUpperCase()));
      const out = [];
      const walk = (n) => {
        for (const c of n.childNodes) {
          if (want.has(c.tagName)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    focus(opts) {
      this.focusCalls.push(opts);
      const prev = globalThis.document?.activeElement;
      if (globalThis.document) globalThis.document.activeElement = this;
      if (prev !== this) this.dispatchEvent({ type: "focusin", bubbles: true, cancelable: false });
    }
    setSelectionRange(s, e, d) {
      this.selCalls.push([s, e, d]);
      this.selectionStart = s;
      this.selectionEnd = e;
      this.selectionDirection = d;
    }
    addEventListener(n, fn) {
      let set = this.listeners.get(n);
      if (!set) { set = new Set(); this.listeners.set(n, set); }
      set.add(fn);
    }
    removeEventListener(n, fn) {
      const set = this.listeners.get(n);
      if (set) { set.delete(fn); if (set.size === 0) this.listeners.delete(n); }
    }
    dispatchEvent(ev) {
      if (!ev.target) {
        try { Object.defineProperty(ev, "target", { value: this, configurable: true }); } catch {}
      }
      for (let cur = this; cur; cur = ev.bubbles ? cur.parentNode : null) {
        const set = cur.listeners.get(ev.type);
        if (set) for (const fn of [...set]) fn(ev);
      }
      return !ev.defaultPrevented;
    }
  }

  const mkExports = ({ adopt = null, remount = null, onEvent = null } = {}) => {
    const memory = new WebAssembly.Memory({ initial: 2 });
    let bump = 256;
    const write = (outPtr, buf) => {
      if (!buf) return 0n;
      new Uint8Array(memory.buffer, outPtr, buf.length).set(buf);
      return BigInt(buf.length);
    };
    return {
      memory,
      blood_alloc(cap) { const p = bump; bump += (cap + 15) & ~15; return p; },
      blood_free() {},
      bw_call(op, _h, _arg, inPtr, inLen, outPtr) {
        if (op === 0) return 1n;
        if (op === 6) return write(outPtr, adopt);
        if (op === 3) return write(outPtr, remount);
        if (op === 2 && onEvent) {
          onEvent(new Uint8Array(memory.buffer, inPtr, inLen).slice());
        }
        return 0n;
      },
    };
  };

  const origFetch = globalThis.fetch;
  const origInst = WebAssembly.instantiate;
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  const origRIC = globalThis.requestIdleCallback;
  const origIO = globalThis.IntersectionObserver;
  const origWarn = console.warn;
  let seq = 0;
  const nextSrc = (tag) => `/hyd-sync-${tag}-${++seq}.wasm`;
  const fakeDoc = {
    activeElement: null,
    createElement: (tag) => new FNode(tag),
  };
  const setWasm = (opts, gate = null) => {
    globalThis.fetch = async () => {
      if (gate) await gate;
      return { ok: true, status: 200, headers: { get: () => "" }, arrayBuffer: async () => EMPTY_WASM.buffer.slice(0) };
    };
    WebAssembly.instantiate = async () => ({ exports: mkExports(opts) });
  };

  try {
    Object.defineProperty(globalThis, "document", { value: fakeDoc, configurable: true, writable: true });
    console.warn = () => {};

    // 45a. Dirty <input> + <textarea> (typed/autofilled before listeners attach) sync once into Wasm BEFORE queued submit replay;
    //      cursor is untouched on normal adopt when selection did not move.
    {
      const root = new FNode("div", { "data-bw-island": "search", "data-bw-src": nextSrc("a"), "data-bw-boot": "eager" });
      const form = root.appendChild(new FNode("form"));
      const inp = form.appendChild(new FNode("input", { type: "text", value: "" }));
      const ta = form.appendChild(new FNode("textarea", { value: "init" }));
      const btn = form.appendChild(new FNode("button", { type: "submit" }));
      btn.form = form;

      // Simulate typing/autofill BEFORE scheduleBoot/bootIsland runs.
      inp.value = "blood-lang.org";
      inp.selectionStart = 5;
      inp.selectionEnd = 5;
      ta.value = "hello\nworld";
      fakeDoc.activeElement = inp;

      const order = [];
      const wasmEvents = [];
      const adopt = encPatch(1, (o) => {
        o.adoptEl(1, 0, 0, "form");
        o.adoptEl(2, 1, 0, "input");
        o.setHandlers(2, [[12, 0, 101n]]);
        o.adoptEl(3, 1, 1, "textarea");
        o.setHandlers(3, [[12, 0, 102n]]);
        o.adoptEl(4, 1, 2, "button");
      });
      let release;
      const gate = new Promise((r) => { release = r; });
      setWasm({
        adopt,
        onEvent(bytes) {
          const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          const evCode = dv.getUint8(5);
          const id = dv.getBigUint64(6, true);
          wasmEvents.push({ evCode, id, raw: td.decode(bytes.subarray(14)) });
          order.push(`wasm:${evCode}:${id}`);
        },
      }, gate);

      root.addEventListener("input", (e) => {
        if (e.__bwReplayed) {
          assert.equal(e.bubbles, true);
          assert.equal(e.cancelable, false);
          order.push(`dom:input:${e.target.tagName}:${e.target.value}`);
        }
      });
      root.addEventListener("submit", (e) => {
        if (e.__bwReplayed) order.push("dom:submit");
      });

      const p = scheduleBoot(root);
      // Queue a submit while Wasm is still fetching.
      const sev = {
        type: "submit", bubbles: true, cancelable: true, defaultPrevented: false, submitter: btn,
        preventDefault() { this.defaultPrevented = true; },
      };
      form.dispatchEvent(sev);
      assert.equal(sev.defaultPrevented, true);

      release();
      await p;
      await flush();

      assert.equal(inp.value, "blood-lang.org");
      assert.equal(ta.value, "hello\nworld");
      assert.equal(inp.selCalls.length, 0, "normal adopt must not call setSelectionRange when selection is unchanged");
      assert.equal(wasmEvents.length, 2);
      assert.equal(wasmEvents[0].evCode, 12);
      assert.equal(wasmEvents[0].id, 101n);
      assert.ok(wasmEvents[0].raw.includes("blood-lang.org"));
      assert.equal(wasmEvents[1].evCode, 12);
      assert.equal(wasmEvents[1].id, 102n);
      assert.ok(wasmEvents[1].raw.includes("hello\nworld"));
      const subIdx = order.indexOf("dom:submit");
      assert.ok(subIdx > 0, "queued submit must replay");
      assert.ok(order.indexOf("wasm:12:101") < subIdx, "input sync must run strictly before submit replay");
      assert.ok(order.indexOf("wasm:12:102") < subIdx, "textarea sync must run strictly before submit replay");
      assert.equal(order.filter((x) => x.startsWith("dom:input:INPUT:")).length, 1);
      assert.equal(order.filter((x) => x.startsWith("dom:input:TEXTAREA:")).length, 1);
      fakeDoc.activeElement = null;
    }

    // 45b. Clean <input value="abc"> does NOT fire a spurious input; cleared input ("" vs "abc") DOES fire.
    {
      const root = new FNode("div", { "data-bw-island": "clean", "data-bw-src": nextSrc("b") });
      const clean = root.appendChild(new FNode("input", { type: "text", value: "abc" }));
      const cleared = root.appendChild(new FNode("input", { type: "text", value: "abc" }));
      cleared.value = "";
      const seen = [];
      root.addEventListener("input", (e) => seen.push([e.target, e.target.value]));
      setWasm({
        adopt: encPatch(1, (o) => {
          o.adoptEl(1, 0, 0, "input");
          o.adoptEl(2, 0, 1, "input");
        }),
      });
      await bootIsland(root);
      assert.deepEqual(seen, [[cleared, ""]]);
      assert.equal(clean.value, "abc");
    }

    // 45c. Dirty checkbox (check & uncheck), radio group (only newly checked fires), and <select> fire input + change.
    {
      const root = new FNode("div", { "data-bw-island": "controls", "data-bw-src": nextSrc("c") });
      const cbOn = root.appendChild(new FNode("input", { type: "checkbox" }));
      cbOn.checked = true;
      const cbOff = root.appendChild(new FNode("input", { type: "checkbox", checked: true }));
      cbOff.checked = false;
      const cbClean = root.appendChild(new FNode("input", { type: "checkbox", checked: true }));
      // Newly checked radio placed BEFORE previously checked radio to verify no trailing spurious event.
      const rNew = root.appendChild(new FNode("input", { type: "radio", value: "new" }));
      rNew.checked = true;
      const rOld = root.appendChild(new FNode("input", { type: "radio", value: "old", checked: true }));
      rOld.checked = false;
      const sel = root.appendChild(new FNode("select"));
      sel.options = [
        { value: "a", selected: false, defaultSelected: true },
        { value: "b", selected: true, defaultSelected: false },
      ];
      sel.value = "b";
      const selClean = root.appendChild(new FNode("select"));
      selClean.options = [
        { value: "a", selected: true, defaultSelected: true },
        { value: "b", selected: false, defaultSelected: false },
      ];
      selClean.value = "a";

      const seen = [];
      for (const type of ["input", "change"]) {
        root.addEventListener(type, (e) => {
          assert.equal(e.bubbles, true);
          assert.equal(e.cancelable, false);
          assert.equal(e.__bwReplayed, true);
          seen.push([type, e.target, e.target.tagName === "SELECT" ? e.target.value : e.target.checked]);
        });
      }
      setWasm({
        adopt: encPatch(1, (o) => {
          for (let i = 0; i < 5; i++) o.adoptEl(i + 1, 0, i, "input");
          o.adoptEl(6, 0, 5, "select");
          o.adoptEl(7, 0, 6, "select");
        }),
      });
      await bootIsland(root);
      assert.equal(cbClean.checked, true);
      assert.deepEqual(seen, [
        ["input", cbOn, true], ["change", cbOn, true],
        ["input", cbOff, false], ["change", cbOff, false],
        ["input", rNew, true], ["change", rNew, true],
        ["input", sel, "b"], ["change", sel, "b"],
      ]);
    }

    // 45d. Skips file/hidden/submit/button/reset/image and controls inside a nested [data-bw-island].
    {
      const root = new FNode("div", { "data-bw-island": "outer", "data-bw-src": nextSrc("d") });
      for (const type of ["file", "hidden", "submit", "button", "reset", "image"]) {
        const el = root.appendChild(new FNode("input", { type, value: "orig" }));
        el.value = "changed";
      }
      const nested = root.appendChild(new FNode("div", { "data-bw-island": "inner" }));
      const nestedInp = nested.appendChild(new FNode("input", { type: "text", value: "" }));
      nestedInp.value = "inner-typed";
      fakeDoc.activeElement = nestedInp;

      const seen = [];
      root.addEventListener("input", (e) => seen.push(e.target));
      root.addEventListener("change", (e) => seen.push(e.target));
      setWasm({
        adopt: encPatch(1, (o) => {
          for (let i = 0; i < 6; i++) o.adoptEl(i + 1, 0, i, "input");
          o.adoptEl(7, 0, 6, "div");
        }),
      });
      await bootIsland(root);
      assert.equal(seen.length, 0);
      assert.equal(nestedInp.focusCalls.length, 0);
      fakeDoc.activeElement = null;
    }

    // 45e. <input type="email"> throwing InvalidStateError on selectionStart does not break hydration.
    {
      const root = new FNode("div", { "data-bw-island": "email", "data-bw-src": nextSrc("e") });
      const email = root.appendChild(new FNode("input", { type: "email", value: "" }));
      email.value = "user@example.com";
      Object.defineProperty(email, "selectionStart", {
        get() { const err = new Error("not supported"); err.name = "InvalidStateError"; throw err; },
      });
      fakeDoc.activeElement = email;
      const seen = [];
      root.addEventListener("input", (e) => seen.push(e.target.value));
      setWasm({ adopt: encPatch(1, (o) => o.adoptEl(1, 0, 0, "input")) });
      const h = await bootIsland(root);
      assert.ok(h, "hydration must succeed when selectionStart throws");
      assert.deepEqual(seen, ["user@example.com"]);
      assert.equal(email.selCalls.length, 0);
      fakeDoc.activeElement = null;
    }

    // 45f. SSR-mismatch remount restores dirty <input> value, focus (preventScroll: true), selection, and dispatches input;
    //      skips restoring when remounted <input> changed type.
    {
      const root = new FNode("div", { "data-bw-island": "mismatch", "data-bw-src": nextSrc("f") });
      const oldInp = root.appendChild(new FNode("input", { type: "text", value: "" }));
      const oldType = root.appendChild(new FNode("input", { type: "text", value: "" }));
      root.appendChild(new FNode("span")); // causes mismatch when adopt expects <p>
      oldInp.value = "hello world";
      oldInp.selectionStart = 2;
      oldInp.selectionEnd = 5;
      oldInp.selectionDirection = "forward";
      oldType.value = "secret-text";
      fakeDoc.activeElement = oldInp;

      const seen = [];
      root.addEventListener("input", (e) => seen.push([e.target, e.target.value, !!e.__bwReplayed]));
      setWasm({
        adopt: encPatch(1, (o) => {
          o.adoptEl(1, 0, 0, "input");
          o.adoptEl(2, 0, 1, "input");
          o.adoptEl(3, 0, 2, "p"); // mismatch!
        }),
        remount: encPatch(2, (o) => {
          o.clearRoot();
          o.createEl(1, "input");
          o.setAttr(1, "type", "text");
          o.append(0, 1);
          o.createEl(2, "input");
          o.setAttr(2, "type", "password"); // changed type -> must not copy text value
          o.append(0, 2);
          o.createEl(3, "p");
          o.append(0, 3);
        }),
      });
      const h = await bootIsland(root);
      assert.ok(h);
      const newInp = root.childNodes[0];
      const newType = root.childNodes[1];
      assert.notEqual(newInp, oldInp);
      assert.equal(newInp.value, "hello world");
      assert.equal(newType.value, "", "must not restore value into an <input> of a different type");
      assert.deepEqual(newInp.focusCalls, [{ preventScroll: true }]);
      assert.deepEqual(newInp.selCalls, [[2, 5, "forward"]]);
      assert.equal(newInp.selectionStart, 2);
      assert.equal(newInp.selectionEnd, 5);
      assert.deepEqual(seen, [[newInp, "hello world", true]]);
      fakeDoc.activeElement = null;
    }

    // 45g. load/eager, idle, and visible capture & replay pre-hydration click + focusin, wake immediately, and clean up;
    //      checkbox/radio/label-for-checkbox clicks wake without replaying click (no double-toggle).
    {
      const idleCbs = [];
      const ios = [];
      globalThis.requestIdleCallback = (fn) => idleCbs.push(fn);
      globalThis.IntersectionObserver = class {
        constructor(cb) { this.cb = cb; this.disconnected = false; ios.push(this); }
        observe() {}
        disconnect() { this.disconnected = true; }
      };
      const mkClick = () => ({
        type: "click", bubbles: true, cancelable: true, button: 0, clientX: 3, clientY: 4,
        defaultPrevented: false, preventDefault() { this.defaultPrevented = true; },
      });

      for (const mode of ["load", "eager", "idle", "visible"]) {
        const root = new FNode("div", { "data-bw-boot": mode });
        const inp = root.appendChild(new FNode("input"));
        const btn = root.appendChild(new FNode("button", { type: "button" }));
        let starts = 0;
        let resolveBoot;
        const seen = [];
        scheduleBoot(root, () => {
          starts++;
          return new Promise((res) => { resolveBoot = res; });
        });
        assert.equal(starts, mode === "idle" || mode === "visible" ? 0 : 1, `${mode}: initial start`);
        assert.equal(root.listeners.has("pointerenter"), false, `${mode}: must not attach pointerenter`);
        assert.equal(root.listeners.has("input"), false, `${mode}: must not attach interact input wake`);
        fakeDoc.activeElement = inp;
        inp.dispatchEvent({ type: "focusin", bubbles: true });
        assert.equal(starts, 1, `${mode}: focusin must wake immediately`);
        btn.dispatchEvent(mkClick());
        assert.equal(starts, 1);

        root.setAttribute("data-bw-hydrated", "1");
        const onF = (e) => { if (e.__bwReplayed) seen.push(["focusin", e.target]); };
        const onC = (e) => { if (e.__bwReplayed) seen.push(["click", e.target]); };
        root.addEventListener("focusin", onF);
        root.addEventListener("click", onC);
        resolveBoot({ unmount() {} });
        await flush();
        assert.deepEqual(seen, [["focusin", inp], ["click", btn]], `${mode}: must replay focusin + click once`);
        root.removeEventListener("focusin", onF);
        root.removeEventListener("click", onC);
        assert.equal(root.listeners.size, 0, `${mode}: all pre-hydration listeners must be removed`);
        fakeDoc.activeElement = null;
      }
      assert.equal(ios[0].disconnected, true, "visible IO must disconnect once woken early");

      // Clicking an idle island's button directly (without prior focusin) wakes immediately.
      {
        const root = new FNode("div", { "data-bw-boot": "idle" });
        const btn = root.appendChild(new FNode("button", { type: "button" }));
        let starts = 0, resolveBoot;
        scheduleBoot(root, () => { starts++; return new Promise((r) => { resolveBoot = r; }); });
        assert.equal(starts, 0);
        btn.dispatchEvent(mkClick());
        assert.equal(starts, 1);
        root.setAttribute("data-bw-hydrated", "1");
        const seen = [];
        root.addEventListener("click", (e) => { if (e.__bwReplayed) seen.push(e.target); });
        resolveBoot({ unmount() {} });
        await flush();
        assert.deepEqual(seen, [btn]);
      }

      // Checkbox, radio, and <label> controlling a checkbox do NOT replay click (avoids double-toggle), but still wake.
      for (const kind of ["checkbox", "radio", "label"]) {
        const root = new FNode("div", { "data-bw-boot": "idle" });
        const cb = root.appendChild(new FNode("input", { type: kind === "radio" ? "radio" : "checkbox" }));
        const target = kind === "label" ? root.appendChild(new FNode("label")) : cb;
        if (kind === "label") target.control = cb;
        let starts = 0, resolveBoot;
        scheduleBoot(root, () => { starts++; return new Promise((r) => { resolveBoot = r; }); });
        target.dispatchEvent(mkClick());
        assert.equal(starts, 1, `${kind}: click must still wake island`);
        root.setAttribute("data-bw-hydrated", "1");
        let replayed = 0;
        root.addEventListener("click", (e) => { if (e.__bwReplayed) replayed++; });
        resolveBoot({ unmount() {} });
        await flush();
        assert.equal(replayed, 0, `${kind}: click must not replay and double-toggle`);
      }
    }

    // 45h. Autofocused interact island wakes on input even without a prior focusin, ignoring __bwReplayed.
    {
      const root = new FNode("div", { "data-bw-boot": "interact" });
      const inp = root.appendChild(new FNode("input", { type: "search" }));
      let starts = 0, resolveBoot;
      scheduleBoot(root, () => { starts++; return new Promise((r) => { resolveBoot = r; }); });
      inp.dispatchEvent({ type: "input", bubbles: true, __bwReplayed: true });
      assert.equal(starts, 0, "replayed input must not wake interact island");
      inp.dispatchEvent({ type: "input", bubbles: true });
      assert.equal(starts, 1, "input on autofocused interact island must wake immediately");
      assert.equal(root.listeners.has("input"), false);
      root.setAttribute("data-bw-hydrated", "1");
      resolveBoot({ unmount() {} });
      await flush();
      assert.equal(root.listeners.size, 0);
    }

    // 45i. P1-1: remount identity check skips restoring dirty value or focus when id, name, type, or select.multiple differs.
    {
      const root = new FNode("div", { "data-bw-island": "ident", "data-bw-src": nextSrc("i") });
      const ok = root.appendChild(new FNode("input", { type: "text", id: "q", name: "q" }));
      const diffId = root.appendChild(new FNode("input", { type: "text", id: "a", name: "x" }));
      const diffName = root.appendChild(new FNode("input", { type: "text", id: "b", name: "old" }));
      const diffSel = root.appendChild(new FNode("select", { id: "s", name: "s" }));
      diffSel.appendChild(new FNode("option", { value: "1", selected: true }));
      diffSel.appendChild(new FNode("option", { value: "2" }));
      diffSel.options[0].selected = false;
      diffSel.options[1].selected = true;
      diffSel.value = "2";
      root.appendChild(new FNode("span")); // mismatch trigger

      ok.value = "keep";
      diffId.value = "drop-id";
      diffName.value = "drop-name";
      fakeDoc.activeElement = diffName; // focus on control whose name changes -> must NOT refocus replacement

      const seen = [];
      root.addEventListener("input", (e) => seen.push([e.target.id, e.target.value]));
      setWasm({
        adopt: encPatch(1, (o) => {
          o.adoptEl(1, 0, 0, "input");
          o.adoptEl(2, 0, 1, "input");
          o.adoptEl(3, 0, 2, "input");
          o.adoptEl(4, 0, 3, "select");
          o.adoptEl(5, 0, 4, "p");
        }),
        remount: encPatch(2, (o) => {
          o.clearRoot();
          o.createEl(1, "input"); o.setAttr(1, "type", "text"); o.setAttr(1, "id", "q"); o.setAttr(1, "name", "q"); o.append(0, 1);
          o.createEl(2, "input"); o.setAttr(2, "type", "text"); o.setAttr(2, "id", "a2"); o.setAttr(2, "name", "x"); o.append(0, 2);
          o.createEl(3, "input"); o.setAttr(3, "type", "text"); o.setAttr(3, "id", "b"); o.setAttr(3, "name", "new"); o.append(0, 3);
          o.createEl(4, "select"); o.setAttr(4, "id", "s"); o.setAttr(4, "name", "s"); o.setAttr(4, "multiple", "");
          o.createEl(6, "option"); o.setAttr(6, "value", "1"); o.append(4, 6);
          o.createEl(7, "option"); o.setAttr(7, "value", "2"); o.append(4, 7);
          o.append(0, 4);
          o.createEl(5, "p"); o.append(0, 5);
        }),
      });
      await bootIsland(root);
      const [nOk, nId, nName, nSel] = root.childNodes;
      assert.equal(nOk.value, "keep");
      assert.equal(nId.value, "", "must skip restore when id differs");
      assert.equal(nName.value, "", "must skip restore when name differs");
      assert.equal(nName.focusCalls.length, 0, "must skip focus restore when name differs");
      assert.equal(nSel.options[1].selected, false, "must skip select restore when multiple differs");
      assert.deepEqual(seen, [["q", "keep"]]);
      fakeDoc.activeElement = null;
    }

    // 45j. P1-2: browser-normalized initial defaults for <select>, <input type="color">, and <input type="range">.
    {
      const root = new FNode("div", { "data-bw-island": "defaults", "data-bw-src": nextSrc("j") });
      // Single-select without defaultSelected: browser implicitly selects first non-disabled option.
      const sImplicitClean = root.appendChild(new FNode("select"));
      sImplicitClean.options = [
        { value: "d1", disabled: true, selected: false, defaultSelected: false },
        { value: "d2", parentElement: { tagName: "OPTGROUP", disabled: true }, selected: false, defaultSelected: false },
        { value: "ok", selected: true, defaultSelected: false },
        { value: "other", selected: false, defaultSelected: false },
      ];
      sImplicitClean.value = "ok";

      // Disabled <select> itself must NOT mark its own first option as disabled.
      const sDisabledClean = root.appendChild(new FNode("select", { disabled: true }));
      sDisabledClean.options = [
        { value: "a", parentElement: sDisabledClean, selected: true, defaultSelected: false },
        { value: "b", parentElement: sDisabledClean, selected: false, defaultSelected: false },
      ];
      sDisabledClean.value = "a";

      // Single-select without defaultSelected where user picked the second enabled option -> dirty!
      const sImplicitDirty = root.appendChild(new FNode("select"));
      sImplicitDirty.options = [
        { value: "a", selected: false, defaultSelected: false },
        { value: "b", selected: true, defaultSelected: false },
      ];
      sImplicitDirty.value = "b";

      // Single-select with multiple defaultSelected options: browser picks the LAST one.
      const sLastDefClean = root.appendChild(new FNode("select"));
      sLastDefClean.options = [
        { value: "a", selected: false, defaultSelected: true },
        { value: "b", selected: true, defaultSelected: true },
      ];
      sLastDefClean.value = "b";

      const sLastDefDirty = root.appendChild(new FNode("select"));
      sLastDefDirty.options = [
        { value: "a", selected: true, defaultSelected: true },
        { value: "b", selected: false, defaultSelected: true },
      ];
      sLastDefDirty.value = "a";

      // Listbox (size > 1) and multiple compare every option against defaultSelected (no implicit first).
      const sSizeDirty = root.appendChild(new FNode("select", { size: 3 }));
      sSizeDirty.options = [
        { value: "a", selected: true, defaultSelected: false },
        { value: "b", selected: false, defaultSelected: false },
      ];
      sSizeDirty.value = "a";

      // Color: unset -> "#000000", uppercase -> lowercased, changed -> dirty.
      const cDefault = root.appendChild(new FNode("input", { type: "color" }));
      assert.equal(cDefault.defaultValue, "");
      assert.equal(cDefault.value, "#000000");
      const cUpper = root.appendChild(new FNode("input", { type: "color", value: "#FF00AA" }));
      assert.equal(cUpper.value, "#ff00aa");
      const cDirty = root.appendChild(new FNode("input", { type: "color" }));
      cDirty.value = "#123456";

      // Range: unset -> "50", min=10 max=20 step=2 -> "16" (not clamped 20!), out-of-range value -> clamped, changed -> dirty.
      const rDefault = root.appendChild(new FNode("input", { type: "range" }));
      assert.equal(rDefault.defaultValue, "");
      assert.equal(rDefault.value, "50");
      const rStep = root.appendChild(new FNode("input", { type: "range", min: "10", max: "20", step: "2" }));
      assert.equal(rStep.value, "16");
      const rClamped = root.appendChild(new FNode("input", { type: "range", min: "0", max: "10", value: "99" }));
      assert.equal(rClamped.value, "10");
      const rDirty = root.appendChild(new FNode("input", { type: "range", min: "10", max: "20", step: "2" }));
      rDirty.value = "18";

      const seen = [];
      root.addEventListener("input", (e) => seen.push([e.target, e.target.value]));
      setWasm({
        adopt: encPatch(1, (o) => {
          for (let i = 0; i < 6; i++) o.adoptEl(i + 1, 0, i, "select");
          for (let i = 6; i < 13; i++) o.adoptEl(i + 1, 0, i, "input");
        }),
      });
      await bootIsland(root);
      assert.deepEqual(seen, [
        [sImplicitDirty, "b"],
        [sLastDefDirty, "a"],
        [sSizeDirty, "a"],
        [cDirty, "#123456"],
        [rDirty, "18"],
      ]);
    }

    // 45k. P1-3: nested-island ownership blocks capture, wake (including input), and replay of focusin/click/submit on outer island.
    {
      const outer = new FNode("div", { "data-bw-island": "outer", "data-bw-boot": "interact" });
      const inner = outer.appendChild(new FNode("div", { "data-bw-island": "inner" }));
      const iForm = inner.appendChild(new FNode("form"));
      const iInp = iForm.appendChild(new FNode("input", { type: "text" }));
      const iBtn = iForm.appendChild(new FNode("button", { type: "button" }));
      const iSub = iForm.appendChild(new FNode("button", { type: "submit" }));
      iSub.form = iForm;
      const oBtn = outer.appendChild(new FNode("button", { type: "button" }));

      let starts = 0, resolveBoot;
      scheduleBoot(outer, () => { starts++; return new Promise((r) => { resolveBoot = r; }); });

      // Events inside nested island must NOT wake or queue on outer, nor preventDefault inner's submit.
      fakeDoc.activeElement = iInp;
      iInp.dispatchEvent({ type: "focusin", bubbles: true });
      iInp.dispatchEvent({ type: "input", bubbles: true });
      const cEv = { type: "click", bubbles: true, cancelable: true, button: 0, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      iBtn.dispatchEvent(cEv);
      const sEv = { type: "submit", bubbles: true, cancelable: true, submitter: iSub, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      iForm.dispatchEvent(sEv);
      assert.equal(starts, 0, "nested-island events must not wake outer interact island");
      assert.equal(sEv.defaultPrevented, false, "outer island must not preventDefault nested-island form submit");

      // Now wake outer via its own button; while booting, fire nested events again and confirm only oBtn replays.
      oBtn.dispatchEvent({ type: "click", bubbles: true, cancelable: true, button: 0, defaultPrevented: false, preventDefault() {} });
      assert.equal(starts, 1);
      iBtn.dispatchEvent({ type: "click", bubbles: true, cancelable: true, button: 0, defaultPrevented: false, preventDefault() {} });
      iInp.dispatchEvent({ type: "focusin", bubbles: true });
      iForm.dispatchEvent({ type: "submit", bubbles: true, cancelable: true, submitter: iSub, defaultPrevented: false, preventDefault() {} });

      const replayed = [];
      for (const t of ["focusin", "click", "submit"]) {
        outer.addEventListener(t, (e) => { if (e.__bwReplayed) replayed.push([t, e.target]); });
      }
      outer.setAttribute("data-bw-hydrated", "1");
      resolveBoot({ unmount() {} });
      await flush();
      assert.deepEqual(replayed, [["click", oBtn]]);

      // Replay-time ownership guard: if a queued target ends up inside a nested [data-bw-island] before settle, skip replay.
      const outer2 = new FNode("div", { "data-bw-island": "outer2", "data-bw-boot": "eager" });
      const wrap = outer2.appendChild(new FNode("div"));
      const form2 = wrap.appendChild(new FNode("form"));
      const inp2 = form2.appendChild(new FNode("input"));
      const btn2 = form2.appendChild(new FNode("button", { type: "button" }));
      let res2;
      scheduleBoot(outer2, () => new Promise((r) => { res2 = r; }));
      fakeDoc.activeElement = inp2;
      inp2.dispatchEvent({ type: "focusin", bubbles: true });
      btn2.dispatchEvent({ type: "click", bubbles: true, cancelable: true, button: 0, defaultPrevented: false, preventDefault() {} });
      form2.dispatchEvent({ type: "submit", bubbles: true, cancelable: true, defaultPrevented: false, preventDefault() {} });
      // Wrap becomes a nested island before replay runs.
      wrap.setAttribute("data-bw-island", "late-inner");
      const replayed2 = [];
      for (const t of ["focusin", "click", "submit"]) {
        outer2.addEventListener(t, (e) => { if (e.__bwReplayed) replayed2.push(t); });
      }
      outer2.setAttribute("data-bw-hydrated", "1");
      res2({ unmount() {} });
      await flush();
      assert.deepEqual(replayed2, [], "must not replay into a node now owned by a nested island");
      fakeDoc.activeElement = null;
    }

    // 45l. P2-1: SSR-mismatch remount focus() fires focusin once; scheduleBoot replay does NOT dispatch a duplicate focusin.
    {
      const root = new FNode("div", { "data-bw-island": "nofocusdup", "data-bw-src": nextSrc("l"), "data-bw-boot": "eager" });
      const oldInp = root.appendChild(new FNode("input", { type: "text", id: "q" }));
      root.appendChild(new FNode("span")); // mismatch trigger
      let release;
      const gate = new Promise((r) => { release = r; });
      setWasm({
        adopt: encPatch(1, (o) => {
          o.adoptEl(1, 0, 0, "input");
          o.adoptEl(2, 0, 1, "p");
        }),
        remount: encPatch(2, (o) => {
          o.clearRoot();
          o.createEl(1, "input"); o.setAttr(1, "type", "text"); o.setAttr(1, "id", "q"); o.append(0, 1);
          o.createEl(2, "p"); o.append(0, 2);
        }),
      }, gate);

      const postHydrationFocusin = [];
      root.addEventListener("focusin", (e) => {
        if (root.getAttribute("data-bw-hydrated") === "1") {
          postHydrationFocusin.push([e.target, !!e.__bwReplayed]);
        }
      });

      const p = scheduleBoot(root);
      fakeDoc.activeElement = oldInp;
      oldInp.dispatchEvent({ type: "focusin", bubbles: true });
      release();
      await p;
      await flush();

      const newInp = root.childNodes[0];
      assert.notEqual(newInp, oldInp);
      assert.equal(fakeDoc.activeElement, newInp);
      assert.deepEqual(postHydrationFocusin, [[newInp, false]], "focusin must be delivered exactly once after remount focus()");
      assert.equal("__bwRestoredFocus" in root, false, "__bwRestoredFocus must be cleared after replay");
      fakeDoc.activeElement = null;
    }

    // 45m. P2-2: <select> remount matches options by value (reordered multiple), skips when a selected option is removed
    //      or when duplicate values become ambiguous after the option-value list changes.
    {
      const root = new FNode("div", { "data-bw-island": "selremount", "data-bw-src": nextSrc("m") });
      const mkSel = (id, vals, selIdx, multiple = true) => {
        const s = new FNode("select", multiple ? { id, multiple: true } : { id });
        vals.forEach((v, i) => {
          const o = new FNode("option", { value: v });
          o.selected = selIdx.includes(i);
          s.appendChild(o);
        });
        if (!multiple && selIdx.length) s.value = vals[selIdx[0]];
        return s;
      };
      // 1) Reordered <select multiple>: "a" and "c" selected from [a, b, c] -> remounted as [c, b, a].
      root.appendChild(mkSel("reord", ["a", "b", "c"], [0, 2]));
      // 2) Removed option: "a" and "c" selected from [a, b, c] -> remounted as [a, b] -> skip!
      root.appendChild(mkSel("removed", ["a", "b", "c"], [0, 2]));
      // 3) Duplicate selected value with changed option list: [a, a, b] (idx 1) -> [b, a, a] -> skip!
      root.appendChild(mkSel("dupchg", ["a", "a", "b"], [1]));
      // 4) Duplicate selected value with unchanged option list: [a, a, b] (idx 1) -> [a, a, b] -> exact index!
      root.appendChild(mkSel("dupsame", ["a", "a", "b"], [1]));
      root.appendChild(new FNode("span")); // mismatch trigger

      const seen = [];
      root.addEventListener("change", (e) => seen.push(e.target.id));
      setWasm({
        adopt: encPatch(1, (o) => {
          for (let i = 0; i < 4; i++) o.adoptEl(i + 1, 0, i, "select");
          o.adoptEl(5, 0, 4, "p");
        }),
        remount: encPatch(2, (o) => {
          o.clearRoot();
          let h = 1;
          const addSel = (id, vals) => {
            const sh = h++;
            o.createEl(sh, "select"); o.setAttr(sh, "id", id); o.setAttr(sh, "multiple", "");
            for (const v of vals) {
              const oh = h++;
              o.createEl(oh, "option"); o.setAttr(oh, "value", v); o.append(sh, oh);
            }
            o.append(0, sh);
          };
          addSel("reord", ["c", "b", "a"]);
          addSel("removed", ["a", "b"]);
          addSel("dupchg", ["b", "a", "a"]);
          addSel("dupsame", ["a", "a", "b"]);
          const ph = h++;
          o.createEl(ph, "p"); o.append(0, ph);
        }),
      });
      await bootIsland(root);
      const [nReord, nRemoved, nDupChg, nDupSame] = root.childNodes;
      assert.deepEqual(nReord.options.map((o) => [o.value, o.selected]), [["c", true], ["b", false], ["a", true]]);
      assert.deepEqual(nRemoved.options.map((o) => o.selected), [false, false], "removed selected option must skip restore");
      assert.deepEqual(nDupChg.options.map((o) => o.selected), [false, false, false], "ambiguous duplicate on changed list must skip restore");
      assert.deepEqual(nDupSame.options.map((o) => o.selected), [false, true, false], "unchanged list preserves exact selected index");
      assert.deepEqual(seen, ["reord", "dupsame"]);
    }

    // 45n. blood-boot-slots-pure.min.js stays 16,129 B raw with zero replay/dirty-sync code.
    {
      const dir = dirname(fileURLToPath(import.meta.url));
      const pureBuf = readFileSync(join(dir, "blood-boot-slots-pure.min.js"));
      assert.equal(pureBuf.byteLength, 16129, `expected slots-pure 16129 B raw, got ${pureBuf.byteLength}`);
    }
  } finally {
    globalThis.fetch = origFetch;
    WebAssembly.instantiate = origInst;
    console.warn = origWarn;
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc);
    else delete globalThis.document;
    if (origRIC === undefined) delete globalThis.requestIdleCallback;
    else globalThis.requestIdleCallback = origRIC;
    if (origIO === undefined) delete globalThis.IntersectionObserver;
    else globalThis.IntersectionObserver = origIO;
  }
}

// ── 46. Capture-phase LOAD/ERROR (42/43) and OP_CMD_FETCH_CACHE (49) ──
{
  const { readFileSync } = await import("node:fs");
  const { dirname, join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const te = new TextEncoder();

  function mkBwop(ops, count, strBuf = new Uint8Array(0)) {
    const out = new Uint8Array(24 + ops.length + strBuf.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x504f5742, true);
    dv.setUint16(4, 4, true);
    dv.setUint16(6, 1, true); // FLAG_UTF16_OFFSETS
    dv.setUint32(8, 1, true);
    dv.setUint32(12, count, true);
    dv.setUint32(16, ops.length, true);
    dv.setUint32(20, strBuf.length, true);
    out.set(ops, 24);
    out.set(strBuf, 24 + ops.length);
    return out;
  }

  function mkNode(tag) {
    return {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      childNodes: [],
      parentNode: null,
      appendChild(c) { c.parentNode = this; this.childNodes.push(c); return c; },
      setAttribute() {},
      removeAttribute() {},
    };
  }

  // 46a. Capture-phase load (42) and error (43): owned target only, empty payload, no bubble/leak.
  const origDoc = Object.getOwnPropertyDescriptor(globalThis, "document");
  try {
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: { createElement: (t) => mkNode(t), getSelection: () => null },
    });
    const sb = te.encode("divimg"); // "div" @ (0,3), "img" @ (3,3)
    const ops = [
      1, 1, 0, 0, 0, 0, 3, 0, 0, 0, 0, 0, 0, 0, 0, // CREATE_EL 1 "div"
      12, 1, 0, 0, 0, 2, 0,
        42, 0, 10, 0, 0, 0, 0, 0, 0, 0, // ancestor load
        43, 0, 11, 0, 0, 0, 0, 0, 0, 0, // ancestor error
      1, 2, 0, 0, 0, 3, 3, 0, 0, 0, 0, 0, 0, 0, 0, // CREATE_EL 2 "img" (with handlers)
      12, 2, 0, 0, 0, 2, 0,
        42, 0, 20, 0, 0, 0, 0, 0, 0, 0, // img load
        43, 0, 21, 0, 0, 0, 0, 0, 0, 0, // img error
      1, 3, 0, 0, 0, 3, 3, 0, 0, 0, 0, 0, 0, 0, 0, // CREATE_EL 3 "img" (no handlers)
      4, 0, 0, 0, 0, 1, 0, 0, 0, // APPEND 0 1
      4, 1, 0, 0, 0, 2, 0, 0, 0, // APPEND 1 2
      4, 1, 0, 0, 0, 3, 0, 0, 0, // APPEND 1 3
    ];
    const frame = mkBwop(ops, 8, sb);
    const evs = [];
    const rootListeners = new Map();
    const root = {
      ...mkNode("div"),
      addEventListener(k, fn, cap) { rootListeners.set(k, { fn, cap: !!cap }); },
      removeEventListener(k, _fn, cap) {
        assert.equal(!!cap, rootListeners.get(k).cap);
        rootListeners.delete(k);
      },
    };
    const inst = mountIsland(root, {
      wasmBytes: 0,
      call(op, _id, inp) {
        if (op === 3) return frame;
        if (op === 2) evs.push(inp.slice());
        return new Uint8Array(0);
      },
    }, 1, "le");

    assert.equal(rootListeners.get("load").cap, true);
    assert.equal(rootListeners.get("error").cap, true);

    const div = root.childNodes[0];
    const img = div.childNodes[0];
    const plainImg = div.childNodes[1];
    // Owned child without handler must NOT trigger ancestor div's load/error.
    rootListeners.get("load").fn({ target: plainImg });
    rootListeners.get("error").fn({ target: plainImg });
    // Unowned child must NOT trigger ancestor.
    rootListeners.get("load").fn({ target: { parentNode: div } });
    // Nested island node sharing handle index __bh=2 must NOT trigger outer island's handler.
    const nestedImg = { ...mkNode("img"), parentNode: div, __bh: 2, __bk: 42, __bf: 0, __bs: 99n };
    rootListeners.get("load").fn({ target: nestedImg });
    rootListeners.get("error").fn({ target: nestedImg });
    assert.equal(evs.length, 0);

    // Owned <img> fires strictly its own handler with an empty payload (18-byte IN_DOM frame).
    rootListeners.get("load").fn({ target: img });
    rootListeners.get("error").fn({ target: img });
    assert.equal(evs.length, 2);
    for (const [idx, code, hid] of [[0, 42, 20n], [1, 43, 21n]]) {
      const m = evs[idx];
      const dv = new DataView(m.buffer, m.byteOffset, m.byteLength);
      assert.equal(m.byteLength, 18);
      assert.equal(m[0], 1); // IN_DOM
      assert.equal(m[5], code);
      assert.equal(dv.getBigUint64(6, true), hid);
      assert.equal(dv.getUint32(14, true), 0); // empty payload
    }

    inst.unmount();
    assert.equal(rootListeners.size, 0);
  } finally {
    if (origDoc) Object.defineProperty(globalThis, "document", origDoc);
    else delete globalThis.document;
  }

  // 46b. slots-pure bundle strips load/error event names, setFetchCache, and opcode 49.
  {
    const dir = dirname(fileURLToPath(import.meta.url));
    const pureCode = readFileSync(join(dir, "blood-boot-slots-pure.min.js"), "utf8");
    for (const tok of ['42:"load"', '43:"error"', "setFetchCache", "case 49"]) {
      assert.equal(pureCode.includes(tok), false, `slots-pure bundle must strip ${tok}`);
    }
  }

  // 46c. blood-net: cache modes, only-if-cached -> same-origin, unknown fallback, no leak.
  const origFetch = globalThis.fetch;
  try {
    const seen = [];
    globalThis.fetch = async (url, init) => {
      seen.push({ url, cache: init.cache, mode: init.mode });
      return { status: 200, headers: { forEach() {} }, arrayBuffer: async () => new ArrayBuffer(0) };
    };
    const net = createNet({ sendFetch() {}, isMounted: () => true, isCurrentGen: () => true }, () => {});

    await net.runFetch(1n, "GET", "/def", "", new Uint8Array(0), []);
    const cases = [
      [2n, 0, "no-store", undefined],
      [3n, 1, "default", undefined],
      [4n, 2, "reload", undefined],
      [5n, 3, "no-cache", undefined],
      [6n, 4, "force-cache", undefined],
      [7n, 5, "only-if-cached", "same-origin"],
      [8n, 99, "no-store", undefined],
    ];
    for (const [id, code] of cases) {
      net.setFetchCache(id, code);
      await net.runFetch(id, "GET", `/m${code}`, "", new Uint8Array(0), []);
    }
    assert.deepEqual(seen[0], { url: "/def", cache: "no-store", mode: undefined });
    cases.forEach(([, code, cache, mode], i) => {
      assert.deepEqual(seen[i + 1], { url: `/m${code}`, cache, mode });
    });

    // Consumed on runFetch (reusing id falls back to no-store).
    await net.runFetch(6n, "GET", "/reuse", "", new Uint8Array(0), []);
    assert.deepEqual(seen.at(-1), { url: "/reuse", cache: "no-store", mode: undefined });

    // abortFetch clears pending cache mode without leaking.
    net.setFetchCache(10n, 4);
    net.abortFetch(10n);
    await net.runFetch(10n, "GET", "/after-abort", "", new Uint8Array(0), []);
    assert.deepEqual(seen.at(-1), { url: "/after-abort", cache: "no-store", mode: undefined });

    // stopAll clears pending cache mode without leaking.
    net.setFetchCache(11n, 5);
    net.stopAll();
    await net.runFetch(11n, "GET", "/after-stop", "", new Uint8Array(0), []);
    assert.deepEqual(seen.at(-1), { url: "/after-stop", cache: "no-store", mode: undefined });

    // 46d. blood-core OP_CMD_FETCH_CACHE (49) before OP_CMD_FETCH (18): pre-loaded and lazy blood-net.
    function mkFetchFrame(reqIdByte, mode, url) {
      const sb = te.encode("GET" + url);
      const ops = [
        49, reqIdByte, 0, 0, 0, 0, 0, 0, 0, mode, // OP_CMD_FETCH_CACHE
        18, reqIdByte, 0, 0, 0, 0, 0, 0, 0,       // OP_CMD_FETCH reqId
          0, 3,                                   // method "GET"
          3, url.length,                          // url
          0, 0,                                   // content-type ""
          0, 0,                                   // body (empty bin)
          0, 0,                                   // 0 headers
      ];
      return mkBwop(ops, 2, sb);
    }

    const mkRoot = () => ({
      ...mkNode("div"),
      addEventListener() {},
      removeEventListener() {},
    });

    // Pre-loaded blood-net.
    await preloadFeatures("net");
    seen.length = 0;
    const preInst = mountIsland(mkRoot(), {
      wasmBytes: 0,
      call(op) { return op === 3 ? mkFetchFrame(21, 4, "/pre") : new Uint8Array(0); },
    }, 1, "fc-pre");
    assert.deepEqual(seen, [{ url: "/pre", cache: "force-cache", mode: undefined }]);
    preInst.unmount();

    // Lazily-loaded blood-net (fresh blood-core module instance where netMod is null).
    const { mountIsland: lazyMount } = await import("./blood-core.js?fetch-cache-lazy=1");
    seen.length = 0;
    let resolveLazy;
    const lazyDone = new Promise((r) => { resolveLazy = r; });
    globalThis.fetch = async (url, init) => {
      seen.push({ url, cache: init.cache, mode: init.mode });
      resolveLazy();
      return { status: 200, headers: { forEach() {} }, arrayBuffer: async () => new ArrayBuffer(0) };
    };
    const lazyInst = lazyMount(mkRoot(), {
      wasmBytes: 0,
      call(op) { return op === 3 ? mkFetchFrame(22, 5, "/lazy") : new Uint8Array(0); },
    }, 1, "fc-lazy");
    await lazyDone;
    assert.deepEqual(seen, [{ url: "/lazy", cache: "only-if-cached", mode: "same-origin" }]);
    lazyInst.unmount();
  } finally {
    globalThis.fetch = origFetch;
  }
}

// 47. OP_FLIP (50): compositor WAAPI sampled-spring FLIP layout animation + fade_exit.
{
  const { createMotion } = await import("./blood-motion.js");
  const te = new TextEncoder();
  const origDoc = globalThis.document;
  const origWin = globalThis.window;
  const origRaf = globalThis.requestAnimationFrame;
  const origCaf = globalThis.cancelAnimationFrame;
  const origGcs = globalThis.getComputedStyle;

  let nextRaf = 1;
  let rafCalls = 0;
  const rafs = new Map();
  let reducedMotion = false;
  let rwLog = null;

  globalThis.requestAnimationFrame = (fn) => { rafCalls++; const id = nextRaf++; rafs.set(id, fn); return id; };
  globalThis.cancelAnimationFrame = (id) => { rafs.delete(id); };
  globalThis.getComputedStyle = (el) => ({
    position: el?.style?.getPropertyValue?.("position") || el?._computedPos || "static",
  });
  globalThis.window = {
    ...(origWin || {}),
    matchMedia: (q) => ({ matches: q === "(prefers-reduced-motion: reduce)" && reducedMotion }),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {},
  };

  function parseTranslate(val) {
    if (!val) return [0, 0];
    const parts = val.trim().split(/\s+/);
    return [parseFloat(parts[0]) || 0, parseFloat(parts[1]) || 0];
  }

  function flipAnims(el) {
    return el._anims.filter((a) => a.keyframes[0] && "translate" in a.keyframes[0]);
  }
  function opacityAnims(el) {
    return el._anims.filter((a) => a.keyframes[0] && "opacity" in a.keyframes[0]);
  }
  function activeFlip(el) {
    const list = flipAnims(el);
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].playState === "running") return list[i];
    }
    return null;
  }
  function sampleAnimTranslate(anim) {
    const kfs = anim.keyframes;
    const dur = anim.options?.duration || 1;
    const p = Math.min(1, Math.max(0, (Number(anim.currentTime) || 0) / dur));
    const f = p * (kfs.length - 1);
    const i = Math.min(kfs.length - 2, Math.floor(f));
    const frac = f - i;
    const [x0, y0] = parseTranslate(kfs[i].translate);
    const [x1, y1] = parseTranslate(kfs[i + 1].translate);
    return [x0 + (x1 - x0) * frac, y0 + (y1 - y0) * frac];
  }
  // Exact critically-damped spring position (matches blood-motion.js omega/stepSpring for bounce=0).
  function critPos(x0, v0, dur, t) {
    const w = 6.2831855 / dur;
    return (x0 + (v0 + w * x0) * t) * Math.exp(-w * t);
  }

  function mkFlipEl(tag, opts = {}) {
    const styleMap = new Map();
    const attrs = new Map();
    const listeners = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      nodeType: 1,
      parentNode: null,
      childNodes: [],
      isConnected: opts.connected ?? true,
      scrollLeft: 0,
      scrollTop: 0,
      clientLeft: opts.clientLeft ?? 0,
      clientTop: opts.clientTop ?? 0,
      _left: opts.left ?? 0,
      _top: opts.top ?? 0,
      _w: opts.w ?? 100,
      _h: opts.h ?? 40,
      _stepX: opts.stepX ?? 0,
      _stepY: opts.stepY ?? 40,
      _label: opts.label ?? tag,
      _computedPos: opts.computedPos ?? "static",
      _translateWrites: 0,
      listeners,
      get children() { return this.childNodes.filter((c) => c.nodeType === 1); },
      style: {
        getPropertyValue(k) { return styleMap.get(k) || ""; },
        setProperty(k, v) {
          if (k === "translate") el._translateWrites++;
          if (rwLog && (k === "translate" || k === "position")) rwLog.push(`W:${el._label}`);
          styleMap.set(k, String(v));
        },
        removeProperty(k) {
          if (k === "translate") el._translateWrites++;
          if (rwLog && (k === "translate" || k === "position")) rwLog.push(`W:${el._label}`);
          styleMap.delete(k);
        },
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === "style") styleMap.clear();
      },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); if (k === "style") styleMap.clear(); },
      hasAttribute(k) { return attrs.has(k); },
      addEventListener(k, fn) { listeners.set(k, fn); },
      removeEventListener(k) { listeners.delete(k); },
      contains(other) {
        let cur = other;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      cloneNode(deep) {
        const copy = mkFlipEl(this.tagName, {
          connected: false,
          w: this._w,
          h: this._h,
          label: `${this._label}:clone`,
        });
        for (const [k, v] of attrs) copy.setAttribute(k, v);
        for (const [k, v] of styleMap) copy.style.setProperty(k, v);
        copy._translateWrites = 0;
        if (this._noCloneAnimate) copy.animate = undefined;
        if (deep) {
          for (const c of this.childNodes) {
            if (c.nodeType === 1) copy.appendChild(c.cloneNode(true));
            else copy.childNodes.push({ nodeType: c.nodeType, nodeValue: c.nodeValue, parentNode: copy });
          }
        }
        return copy;
      },
      appendChild(c) {
        if (c.parentNode) c.parentNode.removeChild(c);
        c.parentNode = this;
        c.isConnected = this.isConnected;
        this.childNodes.push(c);
        return c;
      },
      insertBefore(c, ref) {
        if (c.parentNode) c.parentNode.removeChild(c);
        c.parentNode = this;
        c.isConnected = this.isConnected;
        const idx = ref ? this.childNodes.indexOf(ref) : -1;
        if (idx < 0) this.childNodes.push(c);
        else this.childNodes.splice(idx, 0, c);
        return c;
      },
      removeChild(c) {
        const idx = this.childNodes.indexOf(c);
        if (idx >= 0) this.childNodes.splice(idx, 1);
        c.parentNode = null;
        c.isConnected = false;
        return c;
      },
      _anims: [],
      animate(keyframes, options) {
        if (rwLog) rwLog.push(`W:${this._label}`);
        const anim = {
          keyframes,
          options,
          currentTime: 0,
          playState: "running",
          cancelled: false,
          cancelCount: 0,
          onfinish: null,
          oncancel: null,
          cancel() {
            this.cancelled = true;
            this.cancelCount++;
            this.playState = "idle";
            this.oncancel?.();
          },
          finish() {
            this.playState = "finished";
            this.currentTime = this.options?.duration ?? 0;
            this.onfinish?.();
          },
        };
        this._anims.push(anim);
        return anim;
      },
      querySelectorAll(sel) {
        const parts = sel.split(",").map((s) => s.trim());
        for (const p of parts) {
          if (!/^(\.?[a-zA-Z0-9_-]+|\[[a-zA-Z0-9_-]+\])$/.test(p)) throw new SyntaxError(`Invalid selector: ${sel}`);
        }
        const matches = (c, p) => {
          if (p.startsWith("[")) return c.getAttribute(p.slice(1, -1)) != null;
          if (p.startsWith(".")) return (c.getAttribute("class") || "").split(/\s+/).includes(p.slice(1));
          return c.tagName === p.toUpperCase();
        };
        const out = [];
        const visit = (node) => {
          for (const c of node.childNodes) {
            if (c.nodeType !== 1) continue;
            if (parts.some((p) => matches(c, p))) out.push(c);
            visit(c);
          }
        };
        visit(this);
        return out;
      },
      getBoundingClientRect() {
        if (rwLog) rwLog.push(`R:${this._label}`);
        if (this._w === 0 && this._h === 0) return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
        const af = activeFlip(this);
        const [tx, ty] = af ? sampleAnimTranslate(af) : parseTranslate(styleMap.get("translate"));
        let lx = this._left, ly = this._top;
        if (this.parentNode && this.parentNode._isList) {
          const p = this.parentNode;
          const idx = p.children.filter((c) => !c.__bwGhost).indexOf(this);
          lx = p._left - (p.scrollLeft || 0) + idx * p._stepX;
          ly = p._top - (p.scrollTop || 0) + idx * p._stepY;
        }
        return { left: lx + tx, top: ly + ty, right: lx + tx + this._w, bottom: ly + ty + this._h, width: this._w, height: this._h };
      },
    };
    if (opts.cls) attrs.set("class", opts.cls);
    if (opts.isList) el._isList = true;
    return el;
  }

  function encFlipPatch(build) {
    const ops = [];
    const strs = [];
    let strLen = 0;
    let count = 0;
    const fbuf = new ArrayBuffer(4);
    const fdv = new DataView(fbuf);
    const fu8 = new Uint8Array(fbuf);
    const pushVar = (n) => {
      while (n >= 128) { ops.push((n & 127) | 128); n >>>= 7; }
      ops.push(n);
    };
    const o = {
      u8(v) { ops.push(v & 255); },
      u16(v) { ops.push(v & 255, (v >>> 8) & 255); },
      u32(v) { ops.push(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255); },
      u64(v) { o.u32(v); o.u32(0); },
      f32(v) { fdv.setFloat32(0, v, true); ops.push(fu8[0], fu8[1], fu8[2], fu8[3]); },
      str(s) {
        const b = te.encode(s);
        pushVar(strLen); pushVar(s.length);
        strs.push(b); strLen += b.length;
      },
      inc() { count++; },
      flip(parent, dur, bounce, flags, sel = "") {
        const fl = sel ? (flags | 16) : flags;
        o.u8(50); o.u32(parent); o.f32(dur); o.f32(bounce); o.u8(fl);
        if (fl & 16) o.str(sel);
        o.inc();
      },
    };
    build(o);
    const out = new Uint8Array(24 + ops.length + strLen);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x504f5742, true);
    dv.setUint16(4, 4, true);
    dv.setUint16(6, 1, true);
    dv.setUint32(8, 1, true);
    dv.setUint32(12, count, true);
    dv.setUint32(16, ops.length, true);
    dv.setUint32(20, strLen, true);
    out.set(ops, 24);
    let off = 24 + ops.length;
    for (const b of strs) { out.set(b, off); off += b.length; }
    return out;
  }

  globalThis.document = {
    createElement: (tag) => mkFlipEl(tag, { connected: false, isList: tag === "ul" || tag === "tbody" }),
    createTextNode: (t) => ({ nodeType: 3, nodeValue: t, parentNode: null }),
    getSelection: () => null,
  };

  try {
    await preloadFeatures("motion");

    // 47a. Synchronous pre-paint WAAPI invert via OP_FLIP (50), 0 rAFs, 0 inline style.translate writes.
    {
      const root = mkFlipEl("div", { connected: true });
      let nextPatch = new Uint8Array(0);
      const pMount = encFlipPatch((o) => {
        o.u8(1); o.u32(1); o.str("ul"); o.u64(0); o.inc();
        // Detached 0-child warm-up OP_FLIP must not animate or schedule rAF.
        o.flip(1, 0.3, 0, 4);
        o.u8(1); o.u32(2); o.str("li"); o.u64(1); o.inc();
        o.u8(1); o.u32(3); o.str("li"); o.u64(2); o.inc();
        o.u8(4); o.u32(1); o.u32(2); o.inc();
        o.u8(4); o.u32(1); o.u32(3); o.inc();
        o.u8(4); o.u32(0); o.u32(1); o.inc();
        o.u8(12); o.u32(1); o.u16(1); o.u8(1); o.u8(0); o.u64(10); o.inc();
      });
      const inst = mountIsland(root, {
        wasmBytes: 0,
        call(op) {
          if (op === 3) return pMount;
          if (op === 2) return nextPatch;
          return new Uint8Array(0);
        },
      }, 1, "flip-a");
      const ul = root.children[0];
      const [a, b] = ul.children;
      a.isConnected = true; b.isConnected = true;
      assert.equal(rafCalls, 0, "detached mount warm-up schedules 0 rAFs");
      assert.equal(a._anims.length, 0);
      assert.equal(b._anims.length, 0);

      // Author inline style.translate must never be touched by FLIP.
      b.style.setProperty("translate", "3px 0px");
      b._translateWrites = 0;

      // Move b (y=40) before a (y=0) -> b is now y=0 (invert +40), a is now y=40 (invert -40).
      nextPatch = encFlipPatch((o) => {
        o.flip(1, 0.3, 0, 4);
        o.u8(5); o.u32(1); o.u32(3); o.u32(2); o.inc();
      });
      root.listeners.get("click")({ target: ul });
      // Synchronously before applyPatch returns:
      const a0 = activeFlip(a);
      const b0 = activeFlip(b);
      assert.ok(a0 && b0, "t.animate called synchronously");
      assert.equal(a0.keyframes.length, 33);
      assert.equal(a0.keyframes[0].translate, "0.00px -40.00px");
      assert.equal(a0.keyframes[32].translate, "0px 0px");
      assert.equal(a0.options.easing, "linear");
      assert.ok(a0.options.duration > 0);
      assert.equal(b0.keyframes[0].translate, "0.00px 40.00px");
      assert.equal(b0.keyframes[32].translate, "0px 0px");
      assert.equal(rafCalls, 0, "0 rAFs scheduled");
      assert.equal(a._translateWrites, 0, "0 inline style.translate writes on a");
      assert.equal(b._translateWrites, 0, "0 inline style.translate writes on b");
      assert.equal(b.style.getPropertyValue("translate"), "3px 0px", "author inline translate untouched");

      // Finishing cleans up flipState without calling cancel() on the finished animation.
      a0.finish();
      b0.finish();
      assert.equal(activeFlip(a), null);
      assert.equal(activeFlip(b), null);
      assert.equal(b.style.getPropertyValue("translate"), "3px 0px");
      b.style.removeProperty("translate");
      b._translateWrites = 0;

      // 47b. Mid-flight interruption & reversal at currentTime = 80: exact cx - dx + velocity carry-over.
      nextPatch = encFlipPatch((o) => {
        o.flip(1, 0.3, 0, 4);
        o.u8(5); o.u32(1); o.u32(2); o.u32(3); o.inc(); // a back to 0, b to 40
      });
      root.listeners.get("click")({ target: ul });
      assert.equal(a0.cancelCount, 0, "already-finished anim was cleaned up from flipState");
      const a1 = activeFlip(a);
      const b1 = activeFlip(b);
      assert.equal(a1.keyframes[0].translate, "0.00px 40.00px");
      a1.currentTime = 80;
      b1.currentTime = 80;
      const aVisBefore = a.getBoundingClientRect().top;
      const durF32 = Math.fround(0.3);
      const wantCy = critPos(40, 0, durF32, 0.08);
      assert.ok(wantCy > 0 && wantCy < 40);

      // Reverse back: b before a (a goes 0 -> 40, dy = +40) while a is mid-flight with negative vy.
      nextPatch = encFlipPatch((o) => {
        o.flip(1, 0.3, 0, 4);
        o.u8(5); o.u32(1); o.u32(3); o.u32(2); o.inc();
      });
      root.listeners.get("click")({ target: ul });
      assert.equal(a1.cancelled, true, "old anim cancelled on interruption");
      const a2 = activeFlip(a);
      assert.ok(a2 && a2 !== a1);
      const [, a2StartY] = parseTranslate(a2.keyframes[0].translate);
      assert.ok(Math.abs(a2StartY - (wantCy - 40)) < 0.01, `expected exact cy - dy (${wantCy - 40}), got ${a2StartY}`);
      const aVisAfter = a.getBoundingClientRect().top;
      assert.ok(Math.abs(aVisAfter - aVisBefore) < 0.25, `visual jump: ${aVisBefore} -> ${aVisAfter}`);
      // Because a had upward (negative) velocity, keyframe 1 continues moving upward (more negative).
      const [, a2NextY] = parseTranslate(a2.keyframes[1].translate);
      assert.ok(a2NextY < a2StartY, `expected velocity carry-over (upward): ${a2StartY} -> ${a2NextY}`);

      // 47c. Mid-flight style attribute overwrite does not disturb WAAPI animation or cause a jump.
      a2.currentTime = 0;
      const aVisPreWipe = a.getBoundingClientRect().top;
      nextPatch = encFlipPatch((o) => {
        o.flip(1, 0.3, 0, 4);
        o.u8(8); o.u32(2); o.str("style"); o.str("color:red"); o.inc();
        o.u8(5); o.u32(1); o.u32(2); o.u32(3); o.inc();
      });
      root.listeners.get("click")({ target: ul });
      const a3 = activeFlip(a);
      const aVisPostWipe = a.getBoundingClientRect().top;
      assert.ok(Math.abs(aVisPostWipe - aVisPreWipe) < 0.02, `style-wipe jump: ${aVisPreWipe} -> ${aVisPostWipe}`);

      // 47d. setNeedFrame(false) does NOT cancel active FLIP; unmount() cancels active FLIP anims.
      nextPatch = encFlipPatch((o) => {
        o.u8(17); o.u8(0); o.inc(); // NEED_FRAME(false)
      });
      root.listeners.get("click")({ target: ul });
      assert.equal(a3.playState, "running", "NEED_FRAME(false) must not cancel active FLIP");
      inst.unmount();
      assert.equal(a3.cancelled, true, "unmount cancels active FLIP anim");
      assert.equal(activeFlip(b), null);
      assert.equal(rafCalls, 0);
      assert.equal(a._translateWrites, 0);
      assert.equal(b._translateWrites, 0);
    }

    // 47e. Unchanged-slot fast path, axis locking (Y=1, X=2), reduced motion, insert/remove/hidden/scrollTop, damping regimes.
    {
      const m = createMotion({ nodeByKey: () => null, sendLayout() {}, sendFrame: () => false });
      const list = mkFlipEl("ul", { isList: true, stepX: 50, stepY: 40 });
      const c1 = mkFlipEl("li");
      const c2 = mkFlipEl("li");
      const c3 = mkFlipEl("li");
      list.appendChild(c1);
      list.appendChild(c2);
      list.appendChild(c3);

      // Axis Y (1): locks X to 0. Swap c1 and c2; c3 stays at index 2.
      let cap = m.flipCapture(list, 0.3, 0, 1 | 4);
      list.insertBefore(c2, c1); // [c2, c1, c3]
      m.flipPlay([cap]);
      const c1Anim = activeFlip(c1);
      const c2Anim = activeFlip(c2);
      assert.equal(c1Anim.keyframes[0].translate, "0.00px -40.00px");
      assert.equal(c2Anim.keyframes[0].translate, "0.00px 40.00px");
      assert.equal(activeFlip(c3), null);

      // Unchanged-slot fast path: swap c1 and c3 while c2 stays at index 0 mid-flight.
      c2Anim.currentTime = 50;
      c1Anim.currentTime = 50;
      cap = m.flipCapture(list, 0.3, 0, 1 | 4);
      list.insertBefore(c3, c1); // [c2, c3, c1]
      m.flipPlay([cap]);
      assert.equal(c2Anim.cancelled, false, "unchanged-slot mid-flight anim must NOT be cancelled");
      assert.strictEqual(activeFlip(c2), c2Anim, "same anim instance stays running");
      assert.equal(c1Anim.cancelled, true, "moved row anim is replaced");
      m.stop();
      list.removeChild(c3); // [c2, c1]

      // Axis X (2): locks Y to 0.
      cap = m.flipCapture(list, 0.3, 0, 2 | 4);
      list.insertBefore(c1, c2);
      m.flipPlay([cap]);
      const x1 = activeFlip(c1);
      const x2 = activeFlip(c2);
      assert.equal(x1.keyframes[0].translate, "50.00px 0.00px");
      assert.equal(x2.keyframes[0].translate, "-50.00px 0.00px");

      // prefers-reduced-motion: reduce cancels active FLIP and skips when flags & 4 (.Geometry).
      reducedMotion = true;
      assert.equal(m.flipCapture(list, 0.3, 0, 4), null);
      assert.equal(x1.cancelled, true);
      assert.equal(x2.cancelled, true);

      // Still animates under reduced motion when !(flags & 4) (.Essential).
      cap = m.flipCapture(list, 0.3, 0, 0);
      list.insertBefore(c2, c1);
      m.flipPlay([cap]);
      assert.equal(activeFlip(c1).keyframes[0].translate, "-50.00px -40.00px");
      reducedMotion = false;
      m.stop();

      // Newly inserted child, removed child, hidden (0x0) child, and scrollTop offset.
      list._stepX = 0;
      list.scrollTop = 100;
      const hidden = mkFlipEl("li", { w: 0, h: 0 });
      list.appendChild(hidden);
      cap = m.flipCapture(list, 0.3, 0, 4);
      list.scrollTop = 160; // scroll change alone must not produce a fake delta
      const fresh = mkFlipEl("li");
      list.insertBefore(fresh, c2); // [fresh, c2, c1, hidden]
      list.removeChild(c1);         // [fresh, c2, hidden]
      m.flipPlay([cap]);
      assert.equal(activeFlip(fresh), null, "new child not inverted");
      assert.equal(activeFlip(hidden), null, "hidden 0x0 child skipped");
      assert.equal(activeFlip(c1), null, "removed child cleared");
      const c2Scroll = activeFlip(c2);
      assert.equal(c2Scroll.keyframes[0].translate, "0.00px -40.00px", "scrollTop-invariant delta");
      // Hiding an in-flight child cancels its FLIP anim on next FLIP.
      cap = m.flipCapture(list, 0.3, 0, 4);
      c2._w = 0; c2._h = 0;
      m.flipPlay([cap]);
      assert.equal(c2Scroll.cancelled, true);
      m.stop();

      // Underdamped (0.4), critically damped (0), and overdamped (-0.4) stay finite and settle to 0px 0px.
      for (const bounce of [0.4, 0, -0.4]) {
        const l = mkFlipEl("ul", { isList: true, stepX: 0, stepY: 100 });
        const x = mkFlipEl("li");
        const y = mkFlipEl("li");
        l.appendChild(x); l.appendChild(y);
        const cp = m.flipCapture(l, 0.25, bounce, 4);
        l.insertBefore(y, x);
        m.flipPlay([cp]);
        const xa = activeFlip(x);
        assert.ok(xa, `expected anim for bounce=${bounce}`);
        assert.equal(xa.keyframes.length, 33);
        assert.equal(xa.keyframes[32].translate, "0px 0px");
        let sawOvershoot = false;
        for (const kf of xa.keyframes) {
          const [tx, ty] = parseTranslate(kf.translate);
          assert.ok(Number.isFinite(tx) && Number.isFinite(ty), `non-finite for bounce=${bounce}`);
          if (ty > 0.25) sawOvershoot = true;
        }
        if (bounce === 0.4) assert.equal(sawOvershoot, true, "underdamped spring should overshoot");
        else assert.equal(sawOvershoot, false, `bounce=${bounce} should not overshoot`);
        xa.finish();
      }
      assert.equal(rafCalls, 0);
      m.stop();
    }

    // 47f. Multiple OP_FLIP containers in one patch batch all post-mutation reads before writes.
    {
      const root = mkFlipEl("div", { connected: true });
      let nextPatch = new Uint8Array(0);
      const pMount = encFlipPatch((o) => {
        o.u8(1); o.u32(1); o.str("ul"); o.u64(0); o.inc();
        o.u8(1); o.u32(2); o.str("li"); o.u64(1); o.inc();
        o.u8(1); o.u32(3); o.str("li"); o.u64(2); o.inc();
        o.u8(4); o.u32(1); o.u32(2); o.inc();
        o.u8(4); o.u32(1); o.u32(3); o.inc();
        o.u8(4); o.u32(0); o.u32(1); o.inc();
        o.u8(1); o.u32(4); o.str("ul"); o.u64(0); o.inc();
        o.u8(1); o.u32(5); o.str("li"); o.u64(3); o.inc();
        o.u8(1); o.u32(6); o.str("li"); o.u64(4); o.inc();
        o.u8(4); o.u32(4); o.u32(5); o.inc();
        o.u8(4); o.u32(4); o.u32(6); o.inc();
        o.u8(4); o.u32(0); o.u32(4); o.inc();
        o.u8(12); o.u32(1); o.u16(1); o.u8(1); o.u8(0); o.u64(11); o.inc();
      });
      const inst = mountIsland(root, {
        wasmBytes: 0,
        call(op) { return op === 3 ? pMount : op === 2 ? nextPatch : new Uint8Array(0); },
      }, 2, "flip-batch");
      const [u1, u2] = root.children;
      u1._label = "u1"; u2._label = "u2";
      u1.children.forEach((c, i) => { c.isConnected = true; c._label = `u1c${i}`; });
      u2.children.forEach((c, i) => { c.isConnected = true; c._label = `u2c${i}`; });
      nextPatch = encFlipPatch((o) => {
        o.flip(1, 0.3, 0, 4);
        o.flip(4, 0.3, 0, 4);
        o.u8(5); o.u32(1); o.u32(3); o.u32(2); o.inc();
        o.u8(5); o.u32(4); o.u32(6); o.u32(5); o.inc();
      });
      rwLog = [];
      root.listeners.get("click")({ target: u1 });
      const log = rwLog;
      rwLog = null;
      const firstWrite = log.findIndex((e) => e.startsWith("W:"));
      assert.ok(firstWrite > 0, `expected writes in log: ${log.join(",")}`);
      assert.equal(log.slice(firstWrite).some((e) => e.startsWith("R:")), false, `read after write: ${log.join(",")}`);
      inst.unmount();
    }

    // 47g. OP_FLIP when motion is not yet preloaded does not throw and triggers lazy load.
    {
      const { mountIsland: lazyMount } = await import("./blood-core.js?flip-lazy=1");
      const root = mkFlipEl("div", { connected: true });
      let nextPatch = new Uint8Array(0);
      const pMount = encFlipPatch((o) => {
        o.u8(1); o.u32(1); o.str("ul"); o.u64(0); o.inc();
        o.flip(1, 0.3, 0, 4); // triggers lazy load of blood-motion.js without throwing
        o.u8(1); o.u32(2); o.str("li"); o.u64(1); o.inc();
        o.u8(1); o.u32(3); o.str("li"); o.u64(2); o.inc();
        o.u8(4); o.u32(1); o.u32(2); o.inc();
        o.u8(4); o.u32(1); o.u32(3); o.inc();
        o.u8(4); o.u32(0); o.u32(1); o.inc();
        o.u8(12); o.u32(1); o.u16(1); o.u8(1); o.u8(0); o.u64(12); o.inc();
      });
      const inst = lazyMount(root, {
        wasmBytes: 0,
        call(op) { return op === 3 ? pMount : op === 2 ? nextPatch : new Uint8Array(0); },
      }, 3, "flip-lazy");
      const ul = root.children[0];
      const [a, b] = ul.children;
      a.isConnected = true; b.isConnected = true;
      await new Promise((r) => setTimeout(r, 20));
      nextPatch = encFlipPatch((o) => {
        o.flip(1, 0.3, 0, 4);
        o.u8(5); o.u32(1); o.u32(3); o.u32(2); o.inc();
      });
      root.listeners.get("click")({ target: ul });
      assert.equal(activeFlip(a)?.keyframes[0].translate, "0.00px -40.00px");
      inst.unmount();
    }

    // 47h. fade_enter (flags & 8): WAAPI opacity fade on newly inserted rows only, cleanup & cancellation.
    {
      const m = createMotion({ nodeByKey: () => null, sendLayout() {}, sendFrame: () => false });
      const list = mkFlipEl("ul", { isList: true, stepX: 0, stepY: 40 });
      const a = mkFlipEl("li");
      const b = mkFlipEl("li");
      list.appendChild(a);
      list.appendChild(b);

      let cap = m.flipCapture(list, 0.3, 0, 4 | 8);
      const fresh = mkFlipEl("li");
      const freshDone = mkFlipEl("li");
      const hidden = mkFlipEl("li", { w: 0, h: 0 });
      list.insertBefore(b, a);
      list.insertBefore(fresh, b);
      list.appendChild(freshDone);
      list.appendChild(hidden);
      m.flipPlay([cap]);

      assert.equal(opacityAnims(a).length, 0, "reordered row must not fade in");
      assert.equal(opacityAnims(b).length, 0, "reordered row must not fade in");
      assert.equal(opacityAnims(hidden).length, 0, "hidden 0x0 entering row must not fade in");
      assert.equal(opacityAnims(fresh).length, 1, "newly inserted row fades in");
      assert.deepEqual(opacityAnims(fresh)[0].keyframes, [{ opacity: 0 }, { opacity: 1 }]);
      assert.deepEqual(opacityAnims(fresh)[0].options, { duration: 180, easing: "ease-out" });
      assert.equal(opacityAnims(freshDone).length, 1);

      opacityAnims(freshDone)[0].finish();
      m.stop();
      assert.equal(opacityAnims(fresh)[0].cancelled, true, "stop() cancels running enter animation");
      assert.equal(opacityAnims(freshDone)[0].cancelCount, 0, "finished enter animation already cleaned up");

      cap = m.flipCapture(list, 0.3, 0, 4 | 8);
      const transient = mkFlipEl("li");
      list.appendChild(transient);
      m.flipPlay([cap]);
      assert.equal(opacityAnims(transient).length, 1);
      cap = m.flipCapture(list, 0.3, 0, 4 | 8);
      list.removeChild(transient);
      m.flipPlay([cap]);
      assert.equal(opacityAnims(transient)[0].cancelled, true, "removing row cancels its enter animation");

      cap = m.flipCapture(list, 0.3, 0, 4);
      const noFade = mkFlipEl("li");
      list.appendChild(noFade);
      m.flipPlay([cap]);
      assert.equal(opacityAnims(noFade).length, 0, "fade_enter: false skips animate");

      cap = m.flipCapture(list, 0.3, 0, 4 | 8);
      const inFlight = mkFlipEl("li");
      list.appendChild(inFlight);
      m.flipPlay([cap]);
      assert.equal(opacityAnims(inFlight).length, 1);
      reducedMotion = true;
      assert.equal(m.flipCapture(list, 0.3, 0, 4 | 8), null);
      assert.equal(opacityAnims(inFlight)[0].cancelled, true, "reduced motion cancels running enter animation");
      reducedMotion = false;
      m.stop();
    }

    // 47i. target selector (flags & 16): shared keyframe cache, overlapping, selector change, mid-flight interrupt, invalid.
    {
      const root = mkFlipEl("div", { connected: true });
      let nextPatch = new Uint8Array(0);
      const pMount = encFlipPatch((o) => {
        o.u8(1); o.u32(1); o.str("tbody"); o.u64(0); o.inc();
        o.flip(1, 0.3, 0, 1 | 4 | 8, ".cell-inner");
        o.u8(1); o.u32(2); o.str("tr"); o.u64(1); o.inc();
        o.u8(1); o.u32(3); o.str("tr"); o.u64(2); o.inc();
        o.u8(4); o.u32(1); o.u32(2); o.inc();
        o.u8(4); o.u32(1); o.u32(3); o.inc();
        o.u8(4); o.u32(0); o.u32(1); o.inc();
        o.u8(12); o.u32(1); o.u16(1); o.u8(1); o.u8(0); o.u64(13); o.inc();
      });
      const inst = mountIsland(root, {
        wasmBytes: 0,
        call(op) { return op === 3 ? pMount : op === 2 ? nextPatch : new Uint8Array(0); },
      }, 4, "flip-target");
      const tbody = root.children[0];
      const [tr1, tr2] = tbody.children;
      const populateRow = (tr) => {
        tr.isConnected = true;
        const rank = mkFlipEl("td", { cls: "rank", w: 40 });
        const tdA = mkFlipEl("td", { w: 120 });
        const cA = mkFlipEl("span", { cls: "cell-inner" });
        const nested = mkFlipEl("span", { cls: "cell-inner" });
        cA.appendChild(nested);
        tdA.appendChild(cA);
        const tdB = mkFlipEl("td", { w: 80 });
        const cB = mkFlipEl("span", { cls: "cell-inner" });
        tdB.appendChild(cB);
        tr.appendChild(rank); tr.appendChild(tdA); tr.appendChild(tdB);
        return { rank, cA, cB, nested };
      };
      const r1 = populateRow(tr1);
      const r2 = populateRow(tr2);

      // Move tr2 (y=40) before tr1 (y=0) via OP_FLIP with target ".cell-inner".
      nextPatch = encFlipPatch((o) => {
        o.flip(1, 0.3, 0, 1 | 4 | 8, ".cell-inner");
        o.u8(5); o.u32(1); o.u32(3); o.u32(2); o.inc();
      });
      root.listeners.get("click")({ target: tbody });
      assert.equal(activeFlip(tr1), null, "<tr> itself stays untranslated");
      assert.equal(activeFlip(tr2), null, "<tr> itself stays untranslated");
      assert.equal(activeFlip(r1.rank), null, "unmatched cell stays pinned");
      assert.equal(activeFlip(r1.nested), null, "overlapping nested match is excluded");
      const r1A0 = activeFlip(r1.cA);
      const r1B0 = activeFlip(r1.cB);
      assert.equal(r1A0.keyframes[0].translate, "0.00px -40.00px");
      assert.strictEqual(r1A0.keyframes, r1B0.keyframes, "cells in same <tr> share one cached keyframes array");
      assert.equal(activeFlip(r2.cA).keyframes[0].translate, "0.00px 40.00px");
      assert.strictEqual(activeFlip(r2.cA).keyframes, activeFlip(r2.cB).keyframes);

      // Mid-flight interruption & reversal at currentTime = 80 (plus inline style overwrite on r1.cB).
      r1A0.currentTime = 80;
      r1B0.currentTime = 80;
      const wantR1Cy = critPos(-40, 0, Math.fround(0.3), 0.08);
      r1.cB.setAttribute("style", "color:red");

      nextPatch = encFlipPatch((o) => {
        o.flip(1, 0.3, 0, 1 | 4 | 8, ".cell-inner");
        o.u8(5); o.u32(1); o.u32(2); o.u32(3); o.inc(); // tr1 back to 0 (dy = -40)
      });
      root.listeners.get("click")({ target: tbody });
      assert.equal(r1A0.cancelled, true);
      assert.equal(r1B0.cancelled, true);
      const r1A1 = activeFlip(r1.cA);
      const r1B1 = activeFlip(r1.cB);
      const [, r1AStartY] = parseTranslate(r1A1.keyframes[0].translate);
      const [, r1BStartY] = parseTranslate(r1B1.keyframes[0].translate);
      assert.ok(Math.abs(r1AStartY - (wantR1Cy + 40)) < 0.01);
      assert.ok(Math.abs(r1BStartY - (wantR1Cy + 40)) < 0.01);
      const [, r1ANextY] = parseTranslate(r1A1.keyframes[1].translate);
      assert.ok(r1ANextY > r1AStartY, `expected downward velocity carry-over: ${r1AStartY} -> ${r1ANextY}`);
      inst.unmount();
      assert.equal(r1A1.cancelled, true);
      assert.equal(r1B1.cancelled, true);

      // Direct createMotion checks: fade_enter on target descendants, selector change, remove/hide/reduced-motion, invalid.
      const m = createMotion({ nodeByKey: () => null, sendLayout() {}, sendFrame: () => false });
      const tb = mkFlipEl("tbody", { isList: true, stepX: 0, stepY: 40 });
      const rowA = mkFlipEl("tr"); const pA = populateRow(rowA);
      const rowB = mkFlipEl("tr"); const pB = populateRow(rowB);
      tb.appendChild(rowA); tb.appendChild(rowB);

      let cap = m.flipCapture(tb, 0.3, 0, 4 | 8 | 16, ".cell-inner");
      const rowC = mkFlipEl("tr"); const pC = populateRow(rowC);
      tb.insertBefore(rowB, rowA);
      tb.appendChild(rowC);
      m.flipPlay([cap]);
      assert.equal(opacityAnims(rowC).length, 0, "<tr> itself does not fade when target is set");
      assert.equal(opacityAnims(pC.cA).length, 1);
      assert.equal(opacityAnims(pC.cB).length, 1);
      assert.equal(opacityAnims(pC.nested).length, 0);

      // Selector change cancels previously matched descendants and animates the new target.
      const prevAC = activeFlip(pA.cA);
      cap = m.flipCapture(tb, 0.3, 0, 4 | 16, ".rank");
      tb.insertBefore(rowA, rowB);
      m.flipPlay([cap]);
      assert.equal(prevAC.cancelled, true, "selector change cancels old target anim");
      assert.ok(activeFlip(pA.rank), "new target animates");

      // Removing rowA and hiding rowB cancels their active descendant anims.
      const prevARank = activeFlip(pA.rank);
      const prevBRank = activeFlip(pB.rank);
      cap = m.flipCapture(tb, 0.3, 0, 4 | 8 | 16, ".rank");
      tb.removeChild(rowA);
      rowB._w = 0; rowB._h = 0;
      m.flipPlay([cap]);
      assert.equal(prevARank.cancelled, true);
      assert.equal(prevBRank.cancelled, true);

      // Reduced motion cancels active enter anims on matched descendants.
      cap = m.flipCapture(tb, 0.3, 0, 4 | 8 | 16, ".cell-inner");
      const rowD = mkFlipEl("tr"); const pD = populateRow(rowD);
      tb.appendChild(rowD);
      m.flipPlay([cap]);
      assert.equal(opacityAnims(pD.cA).length, 1);
      reducedMotion = true;
      assert.equal(m.flipCapture(tb, 0.3, 0, 4 | 8 | 16, ".cell-inner"), null);
      assert.equal(opacityAnims(pD.cA)[0].cancelled, true);
      assert.equal(opacityAnims(pD.cB)[0].cancelled, true);
      reducedMotion = false;
      m.stop();

      // 0-match selector and invalid CSS selector: no throw, no anim, no rAF.
      rowB._w = 100; rowB._h = 40;
      for (const badSel of [".does-not-match", "[invalid"]) {
        cap = m.flipCapture(tb, 0.3, 0, 4 | 8 | 16, badSel);
        tb.insertBefore(rowC, rowB);
        m.flipPlay([cap]);
        assert.equal(activeFlip(rowB), null);
        assert.equal(activeFlip(rowC), null);
        assert.equal(activeFlip(pB.cA), null);
        assert.equal(activeFlip(pC.cA), null);
        assert.equal(rafCalls, 0);
        tb.insertBefore(rowB, rowC);
      }
      m.stop();
    }

    // 47j. fade_exit (flags & 32): inert ghost clone, TR cell widths, static parent pinning, skip, cleanup, reduced motion.
    {
      const m = createMotion({ nodeByKey: () => null, sendLayout() {}, sendFrame: () => false });
      const list = mkFlipEl("ul", { isList: true, stepX: 0, stepY: 40, computedPos: "static", clientLeft: 2, clientTop: 4 });
      const a = mkFlipEl("li", { w: 200, h: 40, label: "a" });
      const b = mkFlipEl("li", { w: 200, h: 40, label: "b" });
      const c = mkFlipEl("li", { w: 200, h: 40, label: "c" });
      list.appendChild(a); list.appendChild(b); list.appendChild(c);

      // Remove b with fade_exit: false -> no ghost, no position mutation.
      let cap = m.flipCapture(list, 0.3, 0, 4);
      list.removeChild(b);
      m.flipPlay([cap]);
      assert.equal(list.children.some((n) => n.__bwGhost), false, "fade_exit: false spawns no ghost");
      assert.equal(list.style.getPropertyValue("position"), "");
      m.stop();

      // Remove c (at y=40) with fade_exit: true -> pinned inert ghost + parent position: relative.
      cap = m.flipCapture(list, 0.3, 0, 4 | 8 | 32);
      list.removeChild(c);
      m.flipPlay([cap]);
      const ghosts = list.children.filter((n) => n.__bwGhost);
      assert.equal(ghosts.length, 1);
      const g = ghosts[0];
      assert.equal(g.inert, true);
      assert.equal(g.getAttribute("aria-hidden"), "true");
      assert.equal(g.style.getPropertyValue("position"), "absolute");
      assert.equal(g.style.getPropertyValue("left"), "-2.00px");
      assert.equal(g.style.getPropertyValue("top"), "36.00px");
      assert.equal(g.style.getPropertyValue("width"), "200.00px");
      assert.equal(g.style.getPropertyValue("height"), "40.00px");
      assert.equal(g.style.getPropertyValue("pointer-events"), "none");
      assert.equal(list.style.getPropertyValue("position"), "relative");
      const gAnim = opacityAnims(g)[0];
      assert.deepEqual(gAnim.keyframes, [{ opacity: 1 }, { opacity: 0 }]);
      assert.deepEqual(gAnim.options, { duration: 180, easing: "ease-out", fill: "forwards" });

      // Subsequent flipCapture/flipPlay skips the ghost (does not capture or fade_enter it).
      const d = mkFlipEl("li", { w: 200, h: 40, label: "d" });
      cap = m.flipCapture(list, 0.3, 0, 4 | 8 | 32);
      assert.equal(cap.rects.has(g), false, "ghost skipped by flipCapture");
      list.appendChild(d);
      m.flipPlay([cap]);
      assert.equal(g._anims.length, 1, "ghost skipped by fade_enter/flipPlay");
      assert.equal(opacityAnims(d).length, 1);

      // Finishing the exit animation removes the ghost and restores parent position.
      gAnim.finish();
      assert.equal(g.parentNode, null, "ghost removed on onfinish");
      assert.equal(list.style.getPropertyValue("position"), "", "static parent position restored");

      // stop() removes active ghosts and restores parent position.
      cap = m.flipCapture(list, 0.3, 0, 4 | 32);
      list.removeChild(d);
      m.flipPlay([cap]);
      const g2 = list.children.find((n) => n.__bwGhost);
      assert.ok(g2);
      assert.equal(list.style.getPropertyValue("position"), "relative");
      m.stop();
      assert.equal(g2.parentNode, null, "ghost removed on stop()");
      assert.equal(opacityAnims(g2)[0].cancelled, true);
      assert.equal(list.style.getPropertyValue("position"), "");

      // No-arg drop() (called by OP_CLEAR_ROOT) also removes active ghosts and restores pinned parent position.
      const d2 = mkFlipEl("li", { w: 200, h: 40, label: "d2" });
      list.appendChild(d2);
      cap = m.flipCapture(list, 0.3, 0, 4 | 32);
      list.removeChild(d2);
      m.flipPlay([cap]);
      const g3 = list.children.find((n) => n.__bwGhost);
      assert.ok(g3);
      assert.equal(list.style.getPropertyValue("position"), "relative");
      m.drop();
      assert.equal(g3.parentNode, null, "ghost removed on no-arg drop()");
      assert.equal(opacityAnims(g3)[0].cancelled, true);
      assert.equal(list.style.getPropertyValue("position"), "", "pinned parent restored on no-arg drop()");

      // Unavailable ghost.animate restores pinned parent position cleanly.
      const e = mkFlipEl("li", { w: 200, h: 40, label: "e" });
      e._noCloneAnimate = true;
      list.appendChild(e);
      cap = m.flipCapture(list, 0.3, 0, 4 | 32);
      list.removeChild(e);
      m.flipPlay([cap]);
      assert.equal(list.children.some((n) => n.__bwGhost), false);
      assert.equal(list.style.getPropertyValue("position"), "", "position restored when ghost.animate missing");

      // TR ghost copies cell widths and sets display: table / table-layout: fixed, and snapshots mid-flight target pose.
      const tb = mkFlipEl("tbody", { isList: true, stepX: 0, stepY: 40, computedPos: "relative" });
      const mkTr = (lbl) => {
        const tr = mkFlipEl("tr", { w: 240, h: 40, label: lbl });
        const td1 = mkFlipEl("td", { w: 60 });
        const s1 = mkFlipEl("span", { cls: "ci" });
        td1.appendChild(s1);
        const td2 = mkFlipEl("td", { w: 180 });
        tr.appendChild(td1); tr.appendChild(td2);
        return { tr, s1 };
      };
      const t1 = mkTr("t1");
      const t2 = mkTr("t2");
      tb.appendChild(t1.tr); tb.appendChild(t2.tr);
      cap = m.flipCapture(tb, 0.3, 0, 4 | 16 | 32, ".ci");
      tb.insertBefore(t2.tr, t1.tr); // t1 moves 0 -> 40, s1 inverted to -40
      m.flipPlay([cap]);
      cap = m.flipCapture(tb, 0.3, 0, 4 | 16 | 32, ".ci");
      tb.removeChild(t1.tr);
      m.flipPlay([cap]);
      const tg = tb.children.find((n) => n.__bwGhost);
      assert.ok(tg);
      assert.equal(tg.style.getPropertyValue("display"), "table");
      assert.equal(tg.style.getPropertyValue("table-layout"), "fixed");
      assert.equal(tg.children[0].style.getPropertyValue("width"), "60.00px");
      assert.equal(tg.children[1].style.getPropertyValue("width"), "180.00px");
      assert.equal(tg.children[0].style.getPropertyValue("box-sizing"), "border-box");
      assert.equal(tg.querySelectorAll(".ci")[0].style.getPropertyValue("translate"), "0.00px -40.00px");
      assert.equal(tb.style.getPropertyValue("position"), "", "already-relative parent left untouched");

      // prefers-reduced-motion: reduce clears active ghosts and skips creating new ones.
      reducedMotion = true;
      assert.equal(m.flipCapture(tb, 0.3, 0, 4 | 32), null);
      assert.equal(tg.parentNode, null, "reduced motion clears active exit ghost");
      reducedMotion = false;
      m.stop();
      assert.equal(rafCalls, 0);
    }

    // 47k. 2-keyframe WAAPI + CSS linear(...) easing when CSS.supports accepts linear(), plus fallbacks.
    {
      const origCSS = globalThis.CSS;
      const parseLinear = (easing) => {
        assert.ok(easing.startsWith("linear(0, ") && easing.endsWith(", 1)"), `unexpected easing: ${easing}`);
        return easing.slice("linear(".length, -1).split(",").map((s) => Number(s.trim()));
      };
      const underdampedPos = (x0, v0, dur, bounce, t) => {
        const w = 6.2831855 / dur;
        const z = 1 - bounce;
        const sigma = z * w;
        const wd = w * Math.sqrt(1 - z * z);
        const b = (v0 + sigma * x0) / wd;
        return Math.exp(-sigma * t) * (x0 * Math.cos(wd * t) + b * Math.sin(wd * t));
      };
      try {
        globalThis.CSS = {
          supports: (p, v) => p === "animation-timing-function" && v.startsWith("linear("),
        };
        const m = createMotion({ nodeByKey: () => null, sendLayout() {}, sendFrame: () => false });
        const box = mkFlipEl("div", { w: 400, h: 400 });
        const el1 = mkFlipEl("div", { left: 0, top: 0, w: 40, h: 40 });
        const el2 = mkFlipEl("div", { left: 0, top: 0, w: 40, h: 40 });
        box.appendChild(el1);
        box.appendChild(el2);

        // Zero-velocity 1D and 2D moves (dur = 0.48 -> maxS = 1.44, step = 30ms exact integer).
        let cap = m.flipCapture(box, 0.48, 0, 4);
        el1._top = 80;
        el2._left = 60; el2._top = 80;
        m.flipPlay([cap]);
        const a1 = activeFlip(el1);
        const a2 = activeFlip(el2);
        assert.deepEqual(a1.keyframes, [{ translate: "0.00px -80.00px" }, { translate: "0px 0px" }]);
        assert.deepEqual(a2.keyframes, [{ translate: "-60.00px -80.00px" }, { translate: "0px 0px" }]);
        assert.equal(a1.keyframes[1], a2.keyframes[1], "shared ZERO_KF sentinel");
        const stops1 = parseLinear(a1.options.easing);
        assert.equal(stops1.length, 21);
        const totalS1 = a1.options.duration / 1000;
        for (let i = 1; i < 20; i++) {
          const want = 1 - critPos(1, 0, 0.48, (i / 20) * totalS1);
          assert.ok(Math.abs(stops1[i] - want) <= 1e-4, `stop ${i}: got ${stops1[i]}, want ${want}`);
        }
        assert.equal(a1.options.easing, a2.options.easing, "1D and 2D with same dominant axis share cached easing");
        m.stop();

        // Overshoot (> 1) for bounce: 0.4 (dur = 0.48 -> z = 0.6, maxS = 1.44, step = 30ms exact).
        cap = m.flipCapture(box, 0.48, 0.4, 4);
        el1._top = 0;
        m.flipPlay([cap]);
        const ab = activeFlip(el1);
        assert.equal(ab.keyframes.length, 2);
        const stopsB = parseLinear(ab.options.easing);
        assert.equal(stopsB.length, 21);
        assert.ok(stopsB.some((v) => v > 1), `expected overshoot > 1 in ${ab.options.easing}`);
        const totalSB = ab.options.duration / 1000;
        for (let i = 1; i < 20; i++) {
          const want = 1 - underdampedPos(1, 0, 0.48, 0.4, (i / 20) * totalSB);
          assert.ok(Math.abs(stopsB[i] - want) <= 1e-4, `bounce stop ${i}: got ${stopsB[i]}, want ${want}`);
        }
        m.stop();

        // Reversal (< 0) for 1D velocity pointing away from target (opposite direction of return).
        el1._left = 0; el1._top = 0;
        cap = m.flipCapture(box, 0.3, 0, 4);
        el1._top = 100; // y0 = -100, moving toward 0 (vy > 0)
        m.flipPlay([cap]);
        activeFlip(el1).currentTime = 40;
        cap = m.flipCapture(box, 0.3, 0, 4);
        el1._top = 10; // dy = -90 -> ny = cy + 90 > 0 while vy > 0 (moves further away first)
        m.flipPlay([cap]);
        const ar = activeFlip(el1);
        assert.equal(ar.keyframes.length, 2);
        const stopsR = parseLinear(ar.options.easing);
        assert.equal(stopsR.length, 21);
        assert.ok(stopsR.some((v) => v < 0), `expected reversal < 0 in ${ar.options.easing}`);
        m.stop();

        // Same-row cells share exact keyframes array & easing; different-amplitude rows with same duration share easing.
        const tb = mkFlipEl("tbody", { w: 400, h: 400 });
        const mkRow = (top) => {
          const tr = mkFlipEl("tr", { left: 0, top, w: 400, h: 40 });
          const c1 = mkFlipEl("td", { cls: "cell", w: 100, h: 40 });
          const c2 = mkFlipEl("td", { cls: "cell", w: 100, h: 40 });
          tr.appendChild(c1); tr.appendChild(c2);
          tb.appendChild(tr);
          return { tr, c1, c2 };
        };
        const rA = mkRow(0);
        const rB = mkRow(200);
        cap = m.flipCapture(tb, 0.48, 0, 1 | 4 | 16, ".cell");
        rA.tr._top = 100; // dy = 100
        rB.tr._top = 302; // dy = 102 (different amplitude, same settle duration)
        m.flipPlay([cap]);
        const aA1 = activeFlip(rA.c1), aA2 = activeFlip(rA.c2), aB1 = activeFlip(rB.c1);
        assert.equal(aA1.keyframes, aA2.keyframes, "same-row cells share exact keyframes array");
        assert.equal(aA1.options.easing, aA2.options.easing, "same-row cells share exact easing string");
        assert.notEqual(aA1.keyframes, aB1.keyframes, "different-amplitude rows have distinct keyframes");
        assert.equal(aA1.options.duration, aB1.options.duration);
        assert.equal(aA1.options.easing, aB1.options.easing, "different-amplitude rows share cached easing");
        m.stop();

        // Non-collinear 2D (x0 = 100, y0 = 0, vx0 = 0, vy0 != 0) falls back to 33 keyframes + "linear".
        el1._left = 0; el1._top = 0;
        cap = m.flipCapture(box, 0.3, 0, 4);
        el1._top = 100;
        m.flipPlay([cap]);
        activeFlip(el1).currentTime = 40;
        const cy40 = critPos(-100, 0, 0.3, 0.04);
        cap = m.flipCapture(box, 0.3, 0, 4);
        el1._left = -100; // nx = +100
        el1._top = 100 + cy40; // ny = 0, vy > 0
        m.flipPlay([cap]);
        const anc = activeFlip(el1);
        assert.equal(anc.keyframes.length, 33);
        assert.equal(anc.options.easing, "linear");
        m.stop();

        // Near-zero q0 with non-zero velocity (x0 = 0.1, vx0 != 0) falls back to 33 keyframes + "linear".
        el1._left = 0; el1._top = 0;
        cap = m.flipCapture(box, 0.3, 0, 4);
        el1._left = 100;
        m.flipPlay([cap]);
        activeFlip(el1).currentTime = 40;
        const cx40 = critPos(-100, 0, 0.3, 0.04);
        cap = m.flipCapture(box, 0.3, 0, 4);
        el1._left = 100 + cx40 - 0.1; // nx = 0.1, vx > 0
        m.flipPlay([cap]);
        const anz = activeFlip(el1);
        assert.equal(anz.keyframes.length, 33);
        assert.equal(anz.options.easing, "linear");
        m.stop();

        // Extreme velocity on tiny q0 = 0.25 (|e| > 50) falls back to 33 keyframes + "linear".
        el1._left = 0; el1._top = 0;
        cap = m.flipCapture(box, 0.3, 0, 4);
        el1._left = 5000;
        m.flipPlay([cap]);
        activeFlip(el1).currentTime = 40;
        const cxBig = critPos(-5000, 0, 0.3, 0.04);
        cap = m.flipCapture(box, 0.3, 0, 4);
        el1._left = 5000 + cxBig - 0.25; // nx = 0.25, huge vx
        m.flipPlay([cap]);
        const aex = activeFlip(el1);
        assert.equal(aex.keyframes.length, 33);
        assert.equal(aex.options.easing, "linear");
        m.stop();

        // CSS.supports returning false uses 33 keyframes + "linear".
        globalThis.CSS = { supports: () => false };
        const mNo = createMotion({ nodeByKey: () => null, sendLayout() {}, sendFrame: () => false });
        el1._left = 0; el1._top = 0;
        cap = mNo.flipCapture(box, 0.3, 0, 4);
        el1._top = 80;
        mNo.flipPlay([cap]);
        assert.equal(activeFlip(el1).keyframes.length, 33);
        assert.equal(activeFlip(el1).options.easing, "linear");
        mNo.stop();
      } finally {
        if (origCSS === undefined) delete globalThis.CSS;
        else globalThis.CSS = origCSS;
      }
    }

    // 47l. ownedBy index leaves zero stale entries after onfinish, oncancel, selector change, and stop().
    {
      const OrigMap = globalThis.Map;
      const maps = [];
      globalThis.Map = class extends OrigMap { constructor(...a) { super(...a); maps.push(this); } };
      let m;
      try {
        m = createMotion({ nodeByKey: () => null, sendLayout() {}, sendFrame: () => false });
      } finally {
        globalThis.Map = OrigMap;
      }
      const tb = mkFlipEl("tbody", { isList: true, stepX: 0, stepY: 40 });
      const mkRow = () => {
        const tr = mkFlipEl("tr");
        const c = mkFlipEl("td", { cls: "c" });
        const r = mkFlipEl("td", { cls: "r" });
        tr.appendChild(c); tr.appendChild(r);
        return { tr, c, r };
      };
      const r1 = mkRow(), r2 = mkRow();
      tb.appendChild(r1.tr); tb.appendChild(r2.tr);

      // onfinish & oncancel clear ownedBy completely.
      let cap = m.flipCapture(tb, 0.3, 0, 4 | 8 | 16, ".c");
      tb.insertBefore(r2.tr, r1.tr);
      const r3 = mkRow();
      tb.appendChild(r3.tr);
      m.flipPlay([cap]);
      const ownedBy = maps.find((mp) => [...mp.values()].some((v) => v instanceof Set));
      assert.ok(ownedBy, "located ownedBy Map");
      assert.equal(ownedBy.size, 3);
      activeFlip(r1.c).finish();
      activeFlip(r2.c).cancel();
      assert.equal(ownedBy.size, 1, "only r3 enter anim remains");
      opacityAnims(r3.c)[0].finish();
      assert.equal(ownedBy.size, 0, "zero stale entries after onfinish/oncancel");

      // Selector change replaces old target with new target (no stale old target in Set).
      cap = m.flipCapture(tb, 0.3, 0, 4 | 16, ".c");
      tb.insertBefore(r1.tr, r2.tr);
      m.flipPlay([cap]);
      assert.deepEqual([...ownedBy.get(r1.tr)], [r1.c]);
      cap = m.flipCapture(tb, 0.3, 0, 4 | 16, ".r");
      tb.insertBefore(r2.tr, r1.tr);
      m.flipPlay([cap]);
      assert.deepEqual([...ownedBy.get(r1.tr)], [r1.r]);
      assert.deepEqual([...ownedBy.get(r2.tr)], [r2.r]);

      // Target with BOTH active enter and flip stays tracked until both complete.
      cap = m.flipCapture(tb, 0.3, 0, 4 | 8 | 16, ".r");
      const r4 = mkRow();
      tb.appendChild(r4.tr);
      m.flipPlay([cap]);
      const r4Enter = opacityAnims(r4.r)[0];
      cap = m.flipCapture(tb, 0.3, 0, 4 | 16, ".r");
      tb.insertBefore(r4.tr, r2.tr);
      m.flipPlay([cap]);
      const r4Flip = activeFlip(r4.r);
      r4Flip.finish();
      assert.equal(ownedBy.get(r4.tr)?.has(r4.r), true, "still tracked while enter anim is active");
      r4Enter.finish();
      assert.equal(ownedBy.has(r4.tr), false, "removed once both flip and enter finish");

      // stop() clears all remaining ownedBy entries.
      assert.ok(ownedBy.size > 0);
      m.stop();
      assert.equal(ownedBy.size, 0, "zero stale entries after stop()");
    }
  } finally {
    rwLog = null;
    globalThis.document = origDoc;
    globalThis.window = origWin;
    if (origRaf === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = origRaf;
    if (origCaf === undefined) delete globalThis.cancelAnimationFrame;
    else globalThis.cancelAnimationFrame = origCaf;
    if (origGcs === undefined) delete globalThis.getComputedStyle;
    else globalThis.getComputedStyle = origGcs;
  }
}

// ── 48. blood-core: OP_CMD_CAP (38) lazy-load on first use ──
{
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { basename, join } = await import("node:path");

  // Keep temp modules under js/ so cap URLs start with "./" on Windows as well as POSIX.
  const tmp = mkdtempSync(join(import.meta.dir, ".tmp-bw-cap-"));
  const capUrl = (name) => `./${basename(tmp)}/${name}`;
  const origWin = globalThis.window;
  const origDoc = globalThis.document;
  const origWarn = console.warn;
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);

  const mkFrame = (ops, count, strs = new Uint8Array(0), bins = new Uint8Array(0), epoch = 1) => {
    const opBytes = new Uint8Array(ops);
    const out = new Uint8Array(24 + opBytes.byteLength + strs.byteLength + bins.byteLength);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x504f5742, true);
    dv.setUint16(4, 4, true);
    dv.setUint16(6, 1, true);
    dv.setUint32(8, epoch, true);
    dv.setUint32(12, count, true);
    dv.setUint32(16, opBytes.byteLength, true);
    dv.setUint32(20, strs.byteLength, true);
    out.set(opBytes, 24);
    out.set(strs, 24 + opBytes.byteLength);
    out.set(bins, 24 + opBytes.byteLength + strs.byteLength);
    return out;
  };
  const mkAudioFrame = (payloads, epoch = 1) => {
    const ops = [];
    const bin = [];
    for (const p of payloads) {
      const off = bin.length;
      for (const b of p) bin.push(b);
      ops.push(38, 3, 0, 0, off, p.length);
    }
    return mkFrame(ops, payloads.length, new Uint8Array(0), new Uint8Array(bin), epoch);
  };
  const mkRoot = (attrs = {}) => {
    const map = new Map(Object.entries(attrs));
    const listeners = new Map();
    return {
      tagName: "DIV",
      nodeType: 1,
      childNodes: [],
      parentNode: null,
      listeners,
      getAttribute: (k) => (map.has(k) ? map.get(k) : null),
      setAttribute: (k, v) => map.set(k, String(v)),
      removeAttribute: (k) => map.delete(k),
      addEventListener: (k, fn) => listeners.set(k, fn),
      removeEventListener: (k) => listeners.delete(k),
      contains: () => false,
    };
  };
  const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
  const waitFor = async (pred, tries = 50) => {
    for (let i = 0; i < tries && !pred(); i++) await tick(5);
  };

  try {
    const warns = [];
    console.warn = (...a) => warns.push(a.join(" "));
    globalThis.window = {
      __bwTrace: false,
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {},
      scrollX: 0,
      scrollY: 0,
      scrollTo() {},
    };
    let metaMap = new Map();
    globalThis.document = {
      activeElement: null,
      querySelector: (sel) => {
        const m = /^meta\[name="([^"]+)"\]$/.exec(sel);
        if (!m || !metaMap.has(m[1])) return null;
        return { getAttribute: (k) => (k === "content" ? metaMap.get(m[1]) : null) };
      },
      createElement: (tag) => mkRoot({ _tag: tag }),
    };

    // 48a. Sync fast path when window.__bw_caps.audio is already registered.
    {
      const seen = [];
      globalThis.window.__bw_caps = { audio: (d) => seen.push([...d]) };
      const root = mkRoot({ "data-bw-cap-audio": "/should-not-be-imported.mjs" });
      const inst = mountIsland(root, {
        wasmBytes: 0,
        call: (op) => (op === 3 ? mkAudioFrame([[10, 20]]) : new Uint8Array(0)),
      }, 1, "cap-sync");
      assert.deepEqual(seen, [[10, 20]], "registered cap must run synchronously");
      inst.unmount();
      delete globalThis.window.__bw_caps;
    }

    // 48b. Lazy-load via data-bw-cap-audio preserves FIFO order across in-flight commands and wires callback.
    {
      let release;
      const gate = new Promise((r) => { release = r; });
      const seen = [];
      const hostEvents = [];
      globalThis.__bwCapTestB = { gate, loads: 0, seen };
      const modPath = join(tmp, "cap-b.mjs");
      writeFileSync(modPath, [
        "globalThis.__bwCapTestB.loads++;",
        "await globalThis.__bwCapTestB.gate;",
        "window.__bw_caps = window.__bw_caps || {};",
        "window.__bw_caps.audio = (d, cb) => { globalThis.__bwCapTestB.seen.push([...d]); if (d[0] === 3) cb('done'); };",
      ].join("\n"));

      const root = mkRoot({ "data-bw-cap-audio": capUrl("cap-b.mjs") });
      // Bind click on root (handle 0) + emit 2 audio commands on mount.
      const mountOps = [
        12, 0, 0, 0, 0, 1, 0, 1, 0, 7, 0, 0, 0, 0, 0, 0, 0,
        38, 3, 0, 0, 0, 1,
        38, 3, 0, 0, 1, 1,
      ];
      const mountFrame = mkFrame(mountOps, 3, new Uint8Array(0), new Uint8Array([1, 2]), 1);
      const inst = mountIsland(root, {
        wasmBytes: 0,
        call(op, _id, inp) {
          if (op === 3) return mountFrame;
          if (op === 2) {
            if (inp[0] === 1) return mkAudioFrame([[3]], 2);
            if (inp[0] === 11 && inp[1] === 38) hostEvents.push(new TextDecoder().decode(inp.subarray(10)));
          }
          return new Uint8Array(0);
        },
      }, 2, "cap-fifo");

      await waitFor(() => globalThis.__bwCapTestB.loads === 1);
      // Emit a 3rd command while the single import() is still in flight.
      root.listeners.get("click")({ target: root, button: 0 });
      assert.deepEqual(seen, [], "commands stay queued until import resolves");
      assert.equal(globalThis.__bwCapTestB.loads, 1, "single import() while in flight");

      release();
      await waitFor(() => seen.length === 3);
      assert.deepEqual(seen, [[1], [2], [3]], "queued commands drain in FIFO order");
      assert.deepEqual(hostEvents, ["done"], "lazy-loaded audio callback reaches sendHost(38)");
      inst.unmount();
      delete globalThis.window.__bw_caps;
      delete globalThis.__bwCapTestB;
    }

    // 48c. Lazy-load via <meta name="bw-cap-audio"> when data-bw-cap-audio is absent.
    {
      const seen = [];
      globalThis.__bwCapTestC = { seen };
      const modPath = join(tmp, "cap-c.mjs");
      writeFileSync(modPath, "window.__bw_caps = { audio: (d) => globalThis.__bwCapTestC.seen.push([...d]) };\n");
      metaMap.set("bw-cap-audio", capUrl("cap-c.mjs"));
      const root = mkRoot();
      const inst = mountIsland(root, {
        wasmBytes: 0,
        call: (op) => (op === 3 ? mkAudioFrame([[42]]) : new Uint8Array(0)),
      }, 3, "cap-meta");
      await waitFor(() => seen.length === 1);
      assert.deepEqual(seen, [[42]]);
      inst.unmount();
      metaMap.clear();
      delete globalThis.window.__bw_caps;
      delete globalThis.__bwCapTestC;
    }

    // 48d. Fallback URL ./blood-audio.min.js loads the sibling bundle and accepts a 0-op BWAU v1 frame.
    {
      const emptyBwau = [0x42, 0x57, 0x41, 0x55, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      const root = mkRoot();
      const inst = mountIsland(root, {
        wasmBytes: 0,
        call: (op) => (op === 3 ? mkAudioFrame([emptyBwau]) : new Uint8Array(0)),
      }, 4, "cap-fallback");
      await waitFor(() => typeof globalThis.window.__bw_caps?.audio === "function");
      assert.equal(typeof globalThis.window.__bw_caps?.audio, "function", "fallback ./blood-audio.min.js registers cap");
      inst.unmount();
      delete globalThis.window.__bw_caps;
    }

    // 48e. Reject protocol-relative, cross-origin, scheme, bare, and control-char URLs (fail closed).
    {
      const badUrls = [
        "//evil.example/audio.js",
        "/\\evil.example/audio.js",
        "https://evil.example/audio.js",
        "http://evil.example/audio.js",
        "data:text/javascript,globalThis.__bwCapPwn=1",
        "javascript:void 0",
        "file:///nonexistent.mjs",
        "bare-module.js",
        "./bad\nurl.js",
        " /leading-space.js",
      ];
      warns.length = 0;
      for (const bad of badUrls) {
        const root = mkRoot({ "data-bw-cap-audio": bad });
        const inst = mountIsland(root, {
          wasmBytes: 0,
          call: (op) => (op === 3 ? mkAudioFrame([[1]]) : new Uint8Array(0)),
        }, 5, "cap-bad");
        inst.unmount();
      }
      // Also via <meta>.
      metaMap.set("bw-cap-audio", "https://evil.example/meta.js");
      {
        const root = mkRoot();
        const inst = mountIsland(root, {
          wasmBytes: 0,
          call: (op) => (op === 3 ? mkAudioFrame([[1]]) : new Uint8Array(0)),
        }, 6, "cap-bad-meta");
        inst.unmount();
      }
      metaMap.clear();
      await tick(20);
      assert.equal(globalThis.__bwCapPwn, undefined);
      assert.equal(globalThis.window.__bw_caps?.audio, undefined, "rejected URL must not import or fall back");
      assert.equal(warns.filter((w) => w.includes("rejected cap URL")).length, badUrls.length + 1);
    }

    // 48f. Queued commands are dropped on unmount().
    {
      let release;
      const gate = new Promise((r) => { release = r; });
      const seen = [];
      globalThis.__bwCapTestF = { gate, loads: 0, seen };
      const modPath = join(tmp, "cap-f.mjs");
      writeFileSync(modPath, [
        "globalThis.__bwCapTestF.loads++;",
        "await globalThis.__bwCapTestF.gate;",
        "window.__bw_caps = { audio: (d) => globalThis.__bwCapTestF.seen.push([...d]) };",
      ].join("\n"));
      const root = mkRoot({ "data-bw-cap-audio": capUrl("cap-f.mjs") });
      const inst = mountIsland(root, {
        wasmBytes: 0,
        call: (op) => (op === 3 ? mkAudioFrame([[1], [2]]) : new Uint8Array(0)),
      }, 7, "cap-unmount");
      await waitFor(() => globalThis.__bwCapTestF.loads === 1);
      inst.unmount();
      release();
      await waitFor(() => typeof globalThis.window.__bw_caps?.audio === "function");
      await tick(10);
      assert.deepEqual(seen, [], "unmount must drop queued cap commands");
      delete globalThis.window.__bw_caps;
      delete globalThis.__bwCapTestF;
    }

    // 48g. Queued commands are dropped on HMR swap().
    {
      let release;
      const gate = new Promise((r) => { release = r; });
      const seen = [];
      globalThis.__bwCapTestG = { gate, loads: 0, seen };
      const modPath = join(tmp, "cap-g.mjs");
      writeFileSync(modPath, [
        "globalThis.__bwCapTestG.loads++;",
        "await globalThis.__bwCapTestG.gate;",
        "window.__bw_caps = { audio: (d) => globalThis.__bwCapTestG.seen.push([...d]) };",
      ].join("\n"));
      const root = mkRoot({ "data-bw-cap-audio": capUrl("cap-g.mjs") });
      const inst = mountIsland(root, {
        wasmBytes: 0,
        call: (op) => (op === 3 ? mkAudioFrame([[99]]) : new Uint8Array(0)),
      }, 8, "cap-swap");
      await waitFor(() => globalThis.__bwCapTestG.loads === 1);

      const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
      const origFetch = globalThis.fetch;
      const origInst = WebAssembly.instantiate;
      globalThis.fetch = async () => ({
        ok: true, status: 200, headers: { get: () => "" },
        arrayBuffer: async () => EMPTY_WASM.buffer.slice(0),
      });
      WebAssembly.instantiate = async () => {
        const memory = new WebAssembly.Memory({ initial: 2 });
        let bump = 64;
        return {
          exports: {
            memory,
            blood_alloc: (n) => { const p = bump; bump += (n + 15) & ~15; return p; },
            blood_free: () => {},
            bw_call: (op, _st, _id, _ip, _il, op_, _oc) => {
              if (op === 8) { new Uint8Array(memory.buffer, op_, 1)[0] = 0; return 1n; }
              return 0n;
            },
          },
        };
      };
      try {
        await inst.swap("/next.wasm");
      } finally {
        globalThis.fetch = origFetch;
        WebAssembly.instantiate = origInst;
      }
      release();
      await waitFor(() => typeof globalThis.window.__bw_caps?.audio === "function");
      await tick(10);
      assert.deepEqual(seen, [], "HMR swap must drop pre-swap queued cap commands");
      inst.unmount();
      delete globalThis.window.__bw_caps;
      delete globalThis.__bwCapTestG;
    }

    // 48h. Failed import() produces no unhandled rejection and clears the queue for later retry.
    {
      warns.length = 0;
      const missing = capUrl("does-not-exist.mjs");
      const seen = [];
      globalThis.__bwCapTestH = { seen };
      writeFileSync(join(tmp, "cap-h.mjs"), "window.__bw_caps = { audio: (d) => globalThis.__bwCapTestH.seen.push([...d]) };\n");
      const good = capUrl("cap-h.mjs");

      const root = mkRoot({ "data-bw-cap-audio": missing });
      const mountOps = [
        12, 0, 0, 0, 0, 1, 0, 1, 0, 9, 0, 0, 0, 0, 0, 0, 0,
        38, 3, 0, 0, 0, 1,
      ];
      const inst = mountIsland(root, {
        wasmBytes: 0,
        call(op, _id, inp) {
          if (op === 3) return mkFrame(mountOps, 2, new Uint8Array(0), new Uint8Array([1]), 1);
          if (op === 2 && inp[0] === 1) return mkAudioFrame([[2]], 2);
          return new Uint8Array(0);
        },
      }, 9, "cap-fail");
      await waitFor(() => warns.some((w) => w.includes("failed to load cap audio")));
      assert.equal(unhandled.length, 0, "failed cap import must not cause unhandledRejection");

      // Subsequent command after fixing the URL succeeds (queue entry was dropped on failure).
      root.setAttribute("data-bw-cap-audio", good);
      root.listeners.get("click")({ target: root, button: 0 });
      await waitFor(() => seen.length === 1);
      assert.deepEqual(seen, [[2]]);
      inst.unmount();
      delete globalThis.window.__bw_caps;
      delete globalThis.__bwCapTestH;
    }

    // 48i. Audio teardown hook runs on unmount and HMR swap only for islands that used audio.
    {
      let stops = 0;
      const cbs = [];
      const fakeAudio = (_d, cb) => { cbs.push(cb); };
      fakeAudio.stop = () => { stops++; };
      globalThis.window.__bw_caps = { audio: fakeAudio };

      // Island that never emits CMD_CAP(audio) must not stop another island's audio.
      const silent = mountIsland(mkRoot(), {
        wasmBytes: 0,
        call: () => new Uint8Array(0),
      }, 10, "cap-silent");
      silent.unmount();
      assert.equal(stops, 0, "non-audio island unmount must not call audio.stop()");

      // Island that emits CMD_CAP(audio) stops on HMR swap and on unmount.
      const hostMsgs = [];
      const inst = mountIsland(mkRoot(), {
        wasmBytes: 0,
        call: (op, _id, inp) => {
          if (op === 3) return mkAudioFrame([[1]], 1);
          if (op === 2 && inp[0] === 11 && inp[1] === 38) hostMsgs.push("old");
          return new Uint8Array(0);
        },
      }, 11, "cap-audio-stop");
      assert.equal(cbs.length, 1);

      const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
      const nextAudioFrame = mkAudioFrame([[2]], 2);
      const origFetch = globalThis.fetch;
      const origInst = WebAssembly.instantiate;
      globalThis.fetch = async () => ({
        ok: true, status: 200, headers: { get: () => "" },
        arrayBuffer: async () => EMPTY_WASM.buffer.slice(0),
      });
      WebAssembly.instantiate = async () => {
        const memory = new WebAssembly.Memory({ initial: 2 });
        let bump = 64;
        return {
          exports: {
            memory,
            blood_alloc: (n) => { const p = bump; bump += (n + 15) & ~15; return p; },
            blood_free: () => {},
            bw_call: (op, _st, _id, _ip, _il, op_, _oc) => {
              if (op === 8) { new Uint8Array(memory.buffer, op_, 1)[0] = 0; return 1n; }
              if (op === 3) {
                new Uint8Array(memory.buffer, op_, nextAudioFrame.byteLength).set(nextAudioFrame);
                return BigInt(nextAudioFrame.byteLength);
              }
              if (op === 2) hostMsgs.push("new");
              return 0n;
            },
          },
        };
      };
      try {
        await inst.swap("/next-audio.wasm");
      } finally {
        globalThis.fetch = origFetch;
        WebAssembly.instantiate = origInst;
      }
      assert.equal(stops, 1, "HMR swap must stop pre-swap audio");
      assert.equal(cbs.length, 2, "post-swap commit may start audio again");
      cbs[1]("fresh");
      assert.deepEqual(hostMsgs, ["new"], "post-swap audio callback must reach new runtime");

      inst.unmount();
      assert.equal(stops, 2, "unmount must stop active audio");
      inst.unmount();
      assert.equal(stops, 2, "repeated unmount must not double-stop audio");
      delete globalThis.window.__bw_caps;
    }

    // 48j. Real blood-audio.js stopAudio() stops voices, stops worklet, closes AudioContext, and unhooks visibility.
    {
      const ctxs = [];
      const visListeners = new Set();
      const workletMsgs = [];
      let workletDisconnected = 0;
      const prevAC = globalThis.window.AudioContext;
      const prevAWN = globalThis.AudioWorkletNode;
      const prevFetch = globalThis.fetch;
      const prevAdd = globalThis.document.addEventListener;
      const prevRem = globalThis.document.removeEventListener;
      globalThis.document.addEventListener = (ev, fn) => { if (ev === "visibilitychange") visListeners.add(fn); };
      globalThis.document.removeEventListener = (ev, fn) => { if (ev === "visibilitychange") visListeners.delete(fn); };
      class FakeAudioContext {
        constructor() {
          this.state = "running";
          this.sampleRate = 48000;
          this.currentTime = 0;
          this.destination = {};
          this.closed = 0;
          this.gains = [];
          this.sources = [];
          this.audioWorklet = { addModule: async () => {} };
          ctxs.push(this);
        }
        createGain() {
          const g = { gain: { value: 1 }, disconnected: 0, connect() {}, disconnect() { g.disconnected++; } };
          this.gains.push(g);
          return g;
        }
        createBuffer(ch, frames, sr) {
          const data = Array.from({ length: ch }, () => new Float32Array(frames));
          return { sampleRate: sr, getChannelData: (i) => data[i] };
        }
        createBufferSource() {
          const s = {
            buffer: null, loop: false, playbackRate: { value: 1 }, onended: null,
            stopped: 0, disconnected: 0,
            connect() {}, disconnect() { s.disconnected++; }, start() {}, stop() { s.stopped++; },
          };
          this.sources.push(s);
          return s;
        }
        close() { this.closed++; this.state = "closed"; return Promise.resolve(); }
      }
      class FakeWorkletNode {
        constructor() {
          this.port = { onmessage: null, postMessage: (m) => workletMsgs.push(m) };
          this.onprocessorerror = null;
        }
        connect() {}
        disconnect() { workletDisconnected++; }
      }
      const EMPTY_WASM = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
      globalThis.window.AudioContext = FakeAudioContext;
      globalThis.AudioWorkletNode = FakeWorkletNode;
      globalThis.fetch = async () => ({ ok: true, arrayBuffer: async () => EMPTY_WASM.buffer.slice(0) });
      const mkBwau = (ops, data = []) => {
        const out = new Uint8Array(16 + ops.length + data.length);
        const dv = new DataView(out.buffer);
        dv.setUint32(0, 0x55415742, true);
        dv.setUint16(4, 1, true);
        dv.setUint32(8, ops.length, true);
        dv.setUint32(12, data.length, true);
        out.set(ops, 16);
        out.set(data, 16 + ops.length);
        return out;
      };
      const f32 = (v) => { const b = new Uint8Array(4); new DataView(b.buffer).setFloat32(0, v, true); return [...b]; };
      try {
        const { applyAudio, stopAudio } = await import(`./blood-audio.js?stop=${Date.now()}`);
        assert.equal(applyAudio.stop, stopAudio, "applyAudio.stop must expose stopAudio");
        // load_pcm_f32(id=1, sr=8000 (varint 0xc0,0x3e), ch=1, n=1, off=0) + play(id=1, vid=7, 1, 1, 0, loop=1, 0)
        const wUrl = [...new TextEncoder().encode("/w.js")];
        const mUrl = [...new TextEncoder().encode("/s.wasm")];
        const data = [...f32(0.5), ...wUrl, ...mUrl];
        const ops = [
          4, 1, 0xc0, 0x3e, 1, 1, 0,
          5, 1, 7, ...f32(1), ...f32(1), ...f32(0), 1, ...f32(0),
          11, 4, wUrl.length, 4 + wUrl.length, mUrl.length, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, ...f32(1),
        ];
        applyAudio(mkBwau(ops, data));
        await waitFor(() => ctxs[0]?.gains.length === 3); // master + voice + worklet
        assert.equal(ctxs.length, 1);
        assert.equal(ctxs[0].sources.length, 1);
        assert.equal(visListeners.size, 1);

        stopAudio();
        assert.equal(ctxs[0].sources[0].stopped, 1, "active voice must be stopped");
        assert.equal(ctxs[0].sources[0].disconnected, 1, "active voice must be disconnected");
        assert.deepEqual(workletMsgs, [{ type: "stop" }], "active worklet must receive stop");
        assert.equal(workletDisconnected, 1, "active worklet must be disconnected");
        assert.equal(ctxs[0].gains[0].disconnected, 1, "master gain must be disconnected");
        assert.equal(ctxs[0].closed, 1, "AudioContext must be closed");
        assert.equal(visListeners.size, 0, "visibilitychange listener must be removed");

        // Subsequent unlock creates a fresh AudioContext cleanly.
        applyAudio(mkBwau([1]));
        assert.equal(ctxs.length, 2, "applyAudio after stopAudio creates a fresh AudioContext");
        stopAudio();
        assert.equal(ctxs[1].closed, 1);
      } finally {
        if (prevAC === undefined) delete globalThis.window.AudioContext;
        else globalThis.window.AudioContext = prevAC;
        if (prevAWN === undefined) delete globalThis.AudioWorkletNode;
        else globalThis.AudioWorkletNode = prevAWN;
        globalThis.fetch = prevFetch;
        if (prevAdd === undefined) delete globalThis.document.addEventListener;
        else globalThis.document.addEventListener = prevAdd;
        if (prevRem === undefined) delete globalThis.document.removeEventListener;
        else globalThis.document.removeEventListener = prevRem;
        delete globalThis.window.__bw_caps;
      }
    }

    assert.equal(unhandled.length, 0, `unexpected unhandled rejections: ${unhandled.join("; ")}`);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    console.warn = origWarn;
    globalThis.window = origWin;
    globalThis.document = origDoc;
    delete globalThis.__bwCapPwn;
    rmSync(tmp, { recursive: true, force: true });
  }
}

// 49. OP_ANIMATE (51): compositor-first WAAPI View.animate (0 Wasm rAF, 0 Wasm round-trips on triggers).
{
  const { readFileSync } = await import("node:fs");
  const { dirname, join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { mountIsland, preloadFeatures } = await import("./blood-core.js");
  const { createMotion } = await import("./blood-motion.js");
  const dir = dirname(fileURLToPath(import.meta.url));

  const origWin = globalThis.window;
  const origDoc = globalThis.document;
  const origCSS = globalThis.CSS;
  const origKFE = globalThis.KeyframeEffect;
  const origRaf = globalThis.requestAnimationFrame;
  const origCaf = globalThis.cancelAnimationFrame;

  let reduced = false;
  let linearOk = true;
  let rafCalls = 0;

  function FakeKeyframeEffect() {}
  FakeKeyframeEffect.prototype.composite = "replace";

  globalThis.KeyframeEffect = FakeKeyframeEffect;
  globalThis.CSS = {
    supports: (_p, v) => linearOk && String(v).startsWith("linear("),
  };
  globalThis.requestAnimationFrame = () => { rafCalls++; return rafCalls; };
  globalThis.cancelAnimationFrame = () => {};
  const winListeners = new Map();
  const winListenerOpts = [];
  globalThis.window = {
    matchMedia: () => ({ matches: reduced }),
    addEventListener(name, fn, o) {
      let set = winListeners.get(name);
      if (!set) { set = new Set(); winListeners.set(name, set); }
      set.add(fn);
      winListenerOpts.push([name, o]);
    },
    removeEventListener(name, fn) {
      const set = winListeners.get(name);
      if (set) { set.delete(fn); if (!set.size) winListeners.delete(name); }
    },
    emit(name, ev = {}) {
      const set = winListeners.get(name);
      if (!set) return;
      for (const fn of [...set]) fn(ev);
    },
  };

  function mkEl(tag = "div", opts = {}) {
    const attrs = new Map();
    const styleMap = new Map();
    const listeners = new Map();
    const el = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      parentNode: null,
      childNodes: [],
      isConnected: opts.connected ?? true,
      scrollLeft: 0,
      scrollTop: 0,
      clientLeft: 0,
      clientTop: 0,
      _left: opts.left ?? 0,
      _top: opts.top ?? 0,
      _w: opts.w ?? 100,
      _h: opts.h ?? 40,
      _anims: [],
      _listeners: listeners,
      _listenerOpts: [],
      get children() { return this.childNodes.filter((c) => c.nodeType === 1); },
      get firstChild() { return this.childNodes[0] || null; },
      get nextSibling() {
        if (!this.parentNode) return null;
        const i = this.parentNode.childNodes.indexOf(this);
        return i >= 0 ? this.parentNode.childNodes[i + 1] || null : null;
      },
      set textContent(v) {
        if (v === "") {
          for (const c of this.childNodes) { c.parentNode = null; c.isConnected = false; }
          this.childNodes = [];
        }
      },
      style: {
        setProperty(k, v) { if (v === "") styleMap.delete(k); else styleMap.set(k, String(v)); },
        removeProperty(k) { styleMap.delete(k); },
        getPropertyValue(k) { return styleMap.get(k) || ""; },
        getPropertyPriority() { return ""; },
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      contains(node) {
        let cur = node;
        while (cur) { if (cur === this) return true; cur = cur.parentNode; }
        return false;
      },
      addEventListener(name, fn, o) {
        let set = listeners.get(name);
        if (!set) { set = new Set(); listeners.set(name, set); }
        set.add(fn);
        this._listenerOpts.push([name, o]);
      },
      removeEventListener(name, fn) {
        const set = listeners.get(name);
        if (set) { set.delete(fn); if (!set.size) listeners.delete(name); }
      },
      emit(name, ev = {}) {
        const set = listeners.get(name);
        if (!set) return;
        for (const fn of [...set]) fn({ target: this, ...ev });
      },
      appendChild(c) {
        if (c.parentNode) c.parentNode.removeChild(c);
        c.parentNode = this;
        c.isConnected = this.isConnected;
        this.childNodes.push(c);
        return c;
      },
      insertBefore(c, ref) {
        if (c.parentNode) c.parentNode.removeChild(c);
        c.parentNode = this;
        c.isConnected = this.isConnected;
        const idx = ref ? this.childNodes.indexOf(ref) : -1;
        if (idx < 0) this.childNodes.push(c);
        else this.childNodes.splice(idx, 0, c);
        return c;
      },
      removeChild(c) {
        const idx = this.childNodes.indexOf(c);
        if (idx >= 0) this.childNodes.splice(idx, 1);
        c.parentNode = null;
        c.isConnected = false;
        return c;
      },
      animate(keyframes, options) {
        const anim = {
          keyframes,
          options,
          currentTime: 0,
          playState: "running",
          cancelled: false,
          persisted: false,
          onfinish: null,
          oncancel: null,
          persist() { this.persisted = true; },
          cancel() { this.cancelled = true; this.playState = "idle"; this.oncancel?.(); },
          finish() { this.playState = "finished"; this.currentTime = this.options?.duration ?? 0; this.onfinish?.(); },
        };
        this._anims.push(anim);
        return anim;
      },
      getBoundingClientRect() {
        return { left: this._left, top: this._top, right: this._left + this._w, bottom: this._top + this._h, width: this._w, height: this._h };
      },
    };
    return el;
  }

  const te = new TextEncoder();
  function mkPatch(build) {
    const ops = [];
    const strs = [];
    let strLen = 0;
    let count = 0;
    const fbuf = new ArrayBuffer(4);
    const fdv = new DataView(fbuf);
    const fu8 = new Uint8Array(fbuf);
    const pushVar = (n) => {
      while (n >= 128) { ops.push((n & 127) | 128); n >>>= 7; }
      ops.push(n);
    };
    const o = {
      u8(v) { ops.push(v & 255); },
      u16(v) { ops.push(v & 255, (v >>> 8) & 255); },
      u32(v) { ops.push(v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255); },
      u64(v) {
        const b = BigInt(v);
        o.u32(Number(b & 0xffffffffn));
        o.u32(Number((b >> 32n) & 0xffffffffn));
      },
      f32(v) { fdv.setFloat32(0, v, true); ops.push(fu8[0], fu8[1], fu8[2], fu8[3]); },
      str(s) {
        const b = te.encode(s);
        pushVar(strLen); pushVar(s.length);
        strs.push(b); strLen += b.length;
      },
      inc() { count++; },
      createEl(h, tag) { o.u8(1); o.u32(h); o.str(tag); o.u64(0); o.inc(); },
      append(p, c) { o.u8(4); o.u32(p); o.u32(c); o.inc(); },
      remove(h) { o.u8(6); o.u32(h); o.inc(); },
      clearRoot() { o.u8(27); o.inc(); },
      flip(h, dur = 0.3, bounce = 0, flags = 0) { o.u8(50); o.u32(h); o.f32(dur); o.f32(bounce); o.u8(flags); o.inc(); },
      setAttr(h, k, v) { o.u8(8); o.u32(h); o.str(k); o.str(v); o.inc(); },
      handlers(h, list) {
        o.u8(12); o.u32(h); o.u16(list.length);
        for (const [ev, fl, id] of list) { o.u8(ev); o.u8(fl); o.u64(id); }
        o.inc();
      },
      animate(h, specs) {
        o.u8(51); o.u32(h); o.u16(specs.length);
        for (const s of specs) {
          o.u64(s.sid);
          o.u8(s.prop); o.u8(s.unit ?? 0); o.u8(s.when ?? 0); o.u8(s.lane ?? 0); o.u8(s.flags ?? 0);
          o.f32(s.to); o.f32(s.from ?? 0);
          o.f32(s.enterDur ?? 0.3); o.f32(s.enterBounce ?? 0);
          o.f32(s.exitDur ?? 0.2); o.f32(s.exitBounce ?? 0);
        }
        o.inc();
      },
    };
    build(o);
    const out = new Uint8Array(24 + ops.length + strLen);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x504f5742, true);
    dv.setUint16(4, 4, true);
    dv.setUint16(6, 1, true);
    dv.setUint32(8, 1, true);
    dv.setUint32(12, count, true);
    dv.setUint32(16, ops.length, true);
    dv.setUint32(20, strLen, true);
    out.set(ops, 24);
    let off = 24 + ops.length;
    for (const b of strs) { out.set(b, off); off += b.length; }
    return out;
  }

  globalThis.document = {
    createElement: (tag) => mkEl(tag, { connected: false }),
    createTextNode: (t) => ({ nodeType: 3, nodeValue: t, parentNode: null }),
    getSelection: () => null,
  };

  try {
    await preloadFeatures("motion");

    // 49a. OP_ANIMATE parse/apply, bit-4 skip with sibling on_hover coexistence (__bl and __bk),
    //      no stopPropagation to ancestor, count==0 clear, OP_REMOVE drop(), and OP_CLEAR_ROOT drop().
    {
      const root = mkEl("div", { connected: true });
      const seen = [];
      let nextPatch = new Uint8Array(0);
      const mountPatch = mkPatch((o) => {
        o.createEl(1, "div"); // parent with user pointerenter (id=100)
        o.handlers(1, [[6, 0, 100]]);
        o.append(0, 1);
        o.createEl(2, "button"); // __bl: sibling on_hover (id=10, flags=0) + motion (id=11, flags=4) + click (id=12)
        o.handlers(2, [[6, 0, 10], [6, 4, 11], [7, 4, 13], [1, 0, 12]]);
        o.animate(2, [{ sid: 1n, prop: 2, unit: 8, when: 1, lane: 0, flags: 0, to: 1.1 }]);
        o.append(1, 2);
        o.createEl(3, "span"); // __bk: single bit-4 handler (id=20, flags=4)
        o.handlers(3, [[6, 4, 20]]);
        o.animate(3, [{ sid: 2n, prop: 0, unit: 0, when: 1, lane: 0, flags: 0, to: 8 }]);
        o.append(1, 3);
      });
      const inst = mountIsland(root, {
        call(op, _id, inp) {
          if (op === 1) return new Uint8Array([1]);
          if (op === 3) return mountPatch;
          if (op === 2 && inp[0] === 1) {
            const dv = new DataView(inp.buffer, inp.byteOffset, inp.byteLength);
            seen.push(Number(dv.getBigUint64(6, true)));
            const p = nextPatch;
            nextPatch = new Uint8Array(0);
            return p;
          }
          return new Uint8Array(0);
        },
      }, 1, "anim-test");

      const parent = root.children[0];
      const btn = parent.children[0];
      const span = parent.children[1];

      // Passive listeners installed on btn and span.
      assert.ok(btn._listeners.has("pointerenter") && btn._listeners.has("pointerleave"));
      assert.ok(btn._listenerOpts.every(([, o]) => o?.passive === true), "trigger listeners must be passive");

      // Delegated pointerover on btn: sibling on_hover (10) and ancestor (100) fire; bit-4 (11) is skipped!
      root.emit("pointerover", { target: btn, relatedTarget: null });
      assert.deepEqual(seen, [10, 100], "bit-4 handler skipped, sibling and ancestor still route to Wasm");

      // Delegated pointerover on span (__bk path): bit-4 (20) skipped, ancestor (100) still fires!
      seen.length = 0;
      root.emit("pointerover", { target: span, relatedTarget: null });
      assert.deepEqual(seen, [100], "__bk bit-4 skipped without stopping propagation");

      // Trigger hover directly: WAAPI runs, 0 Wasm calls, 0 rAF!
      seen.length = 0;
      btn.emit("pointerenter");
      assert.equal(seen.length, 0);
      assert.equal(rafCalls, 0);
      assert.equal(btn._anims.length, 1);
      assert.equal(btn._anims[0].options.fill, "forwards");
      assert.equal(btn._anims[0].options.composite, undefined, "Scale uses replace on individual scale property");
      assert.equal(btn._anims[0].keyframes.length, 2, "2-keyframe linear() when supported");
      assert.ok(btn._anims[0].options.easing.startsWith("linear("));
      assert.deepEqual(btn._anims[0].keyframes[0], { scale: "1" });
      assert.deepEqual(btn._anims[0].keyframes[1], { scale: "1.1" });

      // count == 0 clears btn's controller, cancels active fill:forwards anim, removes listeners,
      // and lets bit-4 fall back to Wasm!
      nextPatch = mkPatch((o) => { o.animate(2, []); });
      root.emit("click", { target: btn });
      assert.equal(btn._anims[0].cancelled, true, "count==0 cancels active animation");
      assert.equal(btn._listeners.size, 0, "count==0 removes all listeners");
      seen.length = 0;
      root.emit("pointerover", { target: btn, relatedTarget: null });
      assert.deepEqual(seen, [10, 11, 100], "after count==0, bit-4 handler routes to Wasm");

      // OP_REMOVE drops span's controller and cancels its active animation.
      span.emit("pointerenter");
      assert.equal(span._anims.length, 1);
      nextPatch = mkPatch((o) => { o.remove(3); });
      root.emit("click", { target: btn });
      assert.equal(span._anims[0].cancelled, true, "OP_REMOVE cancels detached element animation");
      assert.equal(span._listeners.size, 0, "OP_REMOVE removes detached element listeners");

      // Re-attach anim on btn, then OP_CLEAR_ROOT cleans it up.
      nextPatch = mkPatch((o) => { o.animate(2, [{ sid: 9n, prop: 1, unit: 0, when: 2, to: 5 }]); });
      root.emit("click", { target: btn });
      btn.emit("pointerdown");
      const pressAnim = btn._anims[btn._anims.length - 1];
      assert.equal(pressAnim.cancelled, false);
      nextPatch = mkPatch((o) => { o.clearRoot(); });
      root.emit("click", { target: btn });
      assert.equal(pressAnim.cancelled, true, "OP_CLEAR_ROOT cancels active animations");
      assert.equal(btn._listeners.size, 0);
      assert.equal(winListeners.size, 0, "OP_CLEAR_ROOT removes active window press-release listeners");

      inst.unmount();
    }

    // 49b. Capability gate: missing KeyframeEffect.prototype.composite falls through to Wasm.
    {
      globalThis.KeyframeEffect = undefined;
      const m = createMotion({ sendFrame: () => { throw new Error("no sendFrame"); } });
      const el = mkEl("div");
      m.setAnims([[el, [{ sid: 1n, prop: 0, unit: 0, when: 1, lane: 0, flags: 0, to: 10, from: 0, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 }]]]);
      assert.equal(m.handles(el, 6), false, "no controller installed without KeyframeEffect.prototype.composite");
      assert.equal(el._listeners.size, 0);
      globalThis.KeyframeEffect = FakeKeyframeEffect;

      const noAnimEl = mkEl("div");
      noAnimEl.animate = undefined;
      m.setAnims([[noAnimEl, [{ sid: 1n, prop: 0, unit: 0, when: 1, lane: 0, flags: 0, to: 10, from: 0, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 }]]]);
      assert.equal(m.handles(noAnimEl, 6), false, "no controller installed without el.animate");
      m.stop();
    }

    // 49c. Additive X + Y + Scale (base != 1) + Rotate + Opacity (replace), plus 33-keyframe fallback.
    {
      linearOk = false;
      let frameCalls = 0;
      const m = createMotion({ sendFrame: () => { frameCalls++; return false; } });
      const el = mkEl("div");
      m.setAnims([[el, [
        { sid: 1n, prop: 0, unit: 0, when: 1, lane: 0, flags: 0, to: 12, from: 0, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
        { sid: 2n, prop: 1, unit: 2, when: 1, lane: 0, flags: 0, to: -1.5, from: 0, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
        { sid: 3n, prop: 2, unit: 8, when: 1, lane: 0, flags: 1, to: 1.2, from: 0.8, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
        { sid: 4n, prop: 3, unit: 5, when: 1, lane: 0, flags: 0, to: 15, from: 0, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
        { sid: 5n, prop: 4, unit: 8, when: 1, lane: 0, flags: 0, to: 0.6, from: 0, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
      ]]]);
      el.emit("pointerenter");
      assert.equal(el._anims.length, 5);
      assert.equal(frameCalls, 0);
      assert.equal(el._anims[0].keyframes.length, 33, "33-keyframe fallback when linear() unsupported");
      assert.equal(el._anims[0].options.easing, "linear");
      assert.equal(el._anims[0].options.composite, "add");
      assert.equal(el._anims[0].persisted, true, "fill:forwards enter calls persist() so sibling translate slots are not auto-removed");
      assert.deepEqual(el._anims[0].keyframes[32], { translate: "12px 0px" });
      assert.equal(el._anims[1].options.composite, "add");
      assert.equal(el._anims[1].persisted, true);
      assert.deepEqual(el._anims[1].keyframes[32], { translate: "0px -1.5rem" });
      assert.equal(el._anims[2].options.composite, undefined, "Scale uses replace, not add");
      assert.deepEqual(el._anims[2].keyframes[0], { scale: "0.8" });
      assert.deepEqual(el._anims[2].keyframes[32], { scale: "1.2" });
      assert.equal(el._anims[3].options.composite, undefined, "Rotate uses replace, not add");
      assert.deepEqual(el._anims[3].keyframes[32], { rotate: "15deg" });
      assert.equal(el._anims[4].options.composite, undefined, "Opacity uses replace, not add");
      assert.deepEqual(el._anims[4].keyframes[0], { opacity: 1 });
      assert.deepEqual(el._anims[4].keyframes[32], { opacity: 0.6 });

      // Exit cancels on finish (revealing base).
      el._anims[0].finish();
      el.emit("pointerleave");
      const exitX = el._anims[5];
      assert.deepEqual(exitX.keyframes[32], { translate: "0px 0px" });
      assert.equal(exitX.cancelled, false);
      exitX.finish();
      assert.equal(exitX.cancelled, true, "exit animation cancels on finish to reveal base");
      m.stop();
      linearOk = true;
    }

    // 49d. Reduced-motion Lane matrix (checked live on every trigger).
    {
      const m = createMotion({ sendFrame: () => false });
      const el = mkEl("div");
      m.setAnims([[el, [
        { sid: 1n, prop: 0, unit: 0, when: 1, lane: 0, flags: 0, to: 20, from: 0, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 }, // Geometry X -> snap
        { sid: 2n, prop: 4, unit: 8, when: 1, lane: 0, flags: 0, to: 0.5, from: 0, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 }, // Geometry Opacity -> snap
        { sid: 3n, prop: 1, unit: 0, when: 1, lane: 1, flags: 0, to: 20, from: 0, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 }, // Fade Y -> snap
        { sid: 4n, prop: 4, unit: 8, when: 3, lane: 1, flags: 0, to: 0.5, from: 0, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 }, // Fade Opacity -> animate
        { sid: 5n, prop: 2, unit: 8, when: 2, lane: 2, flags: 0, to: 1.2, from: 0, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 }, // Essential Scale -> animate
      ]]]);
      reduced = true;
      el.emit("pointerenter");
      assert.equal(el._anims[0].options.duration, 0, "Geometry X snaps");
      assert.equal(el._anims[0].options.fill, "forwards");
      assert.equal(el._anims[0].persisted, true, "snapped fill:forwards hold calls persist()");
      assert.equal(el._anims[1].options.duration, 0, "Geometry Opacity snaps");
      assert.equal(el._anims[2].options.duration, 0, "Fade Y snaps");
      assert.equal(el._anims[2].persisted, true);
      el.emit("pointerleave");
      assert.equal(el._anims[0].cancelled, true, "snapped Geometry cancels on exit");
      assert.equal(el._anims[1].cancelled, true);
      assert.equal(el._anims[2].cancelled, true);
      assert.equal(el._anims.length, 3, "no exit animation created when snapped");

      el.emit("focusin");
      assert.ok(el._anims[3].options.duration > 0, "Fade Opacity still animates under reduced motion");
      el.emit("pointerdown");
      assert.ok(el._anims[4].options.duration > 0, "Essential Scale still animates under reduced motion");

      // Flipping reduced motion back to false takes effect live.
      reduced = false;
      el.emit("pointerenter");
      assert.ok(el._anims[5].options.duration > 0, "live toggle back to non-reduced animates Geometry");
      m.stop();
    }

    // 49e. Interruption/retarget + Always (with from, without from, and to update on existing sid).
    {
      linearOk = false;
      const m = createMotion({ sendFrame: () => false });
      const el = mkEl("div");
      const parseTx = (kf) => parseFloat(kf.translate);

      // Always with from=0 -> to=100 (base=100, so delta -100 -> 0, fill: "none").
      m.setAnims([[el, [
        { sid: 10n, prop: 0, unit: 0, when: 0, lane: 0, flags: 1, to: 100, from: 0, enterDur: 0.4, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
        { sid: 11n, prop: 1, unit: 0, when: 0, lane: 0, flags: 0, to: 50, from: 0, enterDur: 0.4, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
      ]]]);
      assert.equal(el._anims.length, 1, "Always without from does not animate on mount");
      const a0 = el._anims[0];
      assert.equal(a0.options.fill, "none");
      assert.equal(parseTx(a0.keyframes[0]), -100);
      assert.equal(parseTx(a0.keyframes[32]), 0);

      // Re-emit unchanged -> does not replay.
      m.setAnims([[el, [
        { sid: 10n, prop: 0, unit: 0, when: 0, lane: 0, flags: 1, to: 100, from: 0, enterDur: 0.4, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
        { sid: 11n, prop: 1, unit: 0, when: 0, lane: 0, flags: 0, to: 50, from: 0, enterDur: 0.4, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
      ]]]);
      assert.equal(el._anims.length, 1);

      // Interrupt mid-flight at 100ms and retarget to=200 (and update sid 11 from 50 -> 80).
      a0.currentTime = 100;
      m.setAnims([[el, [
        { sid: 10n, prop: 0, unit: 0, when: 0, lane: 0, flags: 1, to: 200, from: 0, enterDur: 0.4, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
        { sid: 11n, prop: 1, unit: 0, when: 0, lane: 0, flags: 0, to: 80, from: 0, enterDur: 0.4, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
      ]]]);
      assert.equal(a0.cancelled, true, "previous Always anim canceled on retarget");
      const a1 = el._anims[1];
      const startDelta = parseTx(a1.keyframes[0]);
      // At t=0.1s of a 0.4s critically damped spring from 0->100, cur is strictly between 0 and 100,
      // so delta relative to new base 200 is strictly between -200 and -100!
      assert.ok(startDelta > -200 && startDelta < -100, `expected mid-flight delta in (-200,-100), got ${startDelta}`);
      assert.equal(parseTx(a1.keyframes[32]), 0);
      assert.equal(a1.options.fill, "none");
      // sid 11 animated from 50 -> 80 (delta -30 -> 0).
      assert.deepEqual(el._anims[2].keyframes[0], { translate: "0px -30px" });
      assert.deepEqual(el._anims[2].keyframes[32], { translate: "0px 0px" });
      m.stop();
      linearOk = true;
    }

    // 49f. FLIP + animate coexistence on the same element: flipPlay uses composite: "add".
    {
      const m = createMotion({ sendFrame: () => false });
      const list = mkEl("ul");
      const a = mkEl("li", { top: 0 });
      const b = mkEl("li", { top: 40 });
      list.appendChild(a);
      list.appendChild(b);
      m.setAnims([[a, [{ sid: 1n, prop: 0, unit: 0, when: 1, lane: 0, flags: 0, to: 6, from: 0, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 }]]]);
      const cap = m.flipCapture(list, 0.3, 0, 0);
      assert.ok(cap);
      a._top = 40;
      b._top = 0;
      m.flipPlay([cap]);
      assert.equal(a._anims.length, 1);
      assert.equal(a._anims[0].options.composite, "add", "FLIP uses composite:add when element has animate controller");
      assert.equal(b._anims.length, 1);
      assert.equal(b._anims[0].options.composite, undefined, "FLIP omits composite when element has no animate controller");
      m.stop();
    }

    // 49g. slots-pure stays exact 16,129 B raw and strips OP_ANIMATE glue.
    {
      const pureBuf = readFileSync(join(dir, "blood-boot-slots-pure.min.js"));
      assert.equal(pureBuf.byteLength, 16129, `expected slots-pure 16129 B raw, got ${pureBuf.byteLength}`);
      const pureCode = pureBuf.toString("utf8");
      for (const tok of ["setAnims", "enterDur", "exitBounce"]) {
        assert.equal(pureCode.includes(tok), false, `slots-pure must strip ${tok}`);
      }
    }

    // 49h. Order-independent X + Scale via individual CSS properties (translate/scale),
    //      Scale with base === 0 (0 -> 1 and 1 -> 0), % unit translate, and non-finite guard.
    {
      const m = createMotion({ sendFrame: () => false });
      const el = mkEl("div");
      m.setAnims([[el, [
        { sid: 1n, prop: 2, unit: 8, when: 1, lane: 0, flags: 0, to: 2, from: 0, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
        { sid: 2n, prop: 0, unit: 0, when: 2, lane: 0, flags: 0, to: 10, from: 0, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
      ]]]);
      el.emit("pointerenter"); // Scale starts first
      el.emit("pointerdown");  // X starts after Scale
      el.emit("pointerup");
      el.emit("pointerdown");  // X restarts after Scale
      const scaleAnim = el._anims[0];
      const xAnim = el._anims[el._anims.length - 1];
      assert.deepEqual(scaleAnim.keyframes[1], { scale: "2" });
      assert.equal(scaleAnim.options.composite, undefined);
      assert.deepEqual(xAnim.keyframes[xAnim.keyframes.length - 1], { translate: "10px 0px" });
      assert.equal(xAnim.options.composite, "add");
      assert.ok(el._anims.every((a) => a.keyframes.every((kf) => !("transform" in kf))), "never animates shorthand transform");

      // Scale base === 0: Always 0 -> 1, then 1 -> 0, plus Hover 0 -> 1 and % translate.
      const sEl = mkEl("div");
      m.setAnims([[sEl, [
        { sid: 10n, prop: 2, unit: 8, when: 0, lane: 0, flags: 1, to: 1, from: 0, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
        { sid: 11n, prop: 0, unit: 4, when: 1, lane: 0, flags: 0, to: 10, from: 0, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
      ]]]);
      assert.deepEqual(sEl._anims[0].keyframes, [{ scale: "0" }, { scale: "1" }]);
      assert.equal(sEl._anims[0].options.fill, "none");
      assert.equal(sEl._anims[0].options.composite, undefined);
      sEl._anims[0].finish();
      m.setAnims([[sEl, [
        { sid: 10n, prop: 2, unit: 8, when: 0, lane: 0, flags: 1, to: 0, from: 0, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
        { sid: 11n, prop: 0, unit: 4, when: 1, lane: 0, flags: 0, to: 10, from: 0, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
      ]]]);
      assert.deepEqual(sEl._anims[1].keyframes, [{ scale: "1" }, { scale: "0" }]);
      assert.equal(sEl._anims[1].options.fill, "none");
      sEl.emit("pointerenter");
      assert.deepEqual(sEl._anims[2].keyframes, [{ translate: "0% 0px" }, { translate: "10% 0px" }]);

      const hEl = mkEl("div");
      m.setAnims([[hEl, [
        { sid: 12n, prop: 2, unit: 8, when: 1, lane: 0, flags: 1, to: 1, from: 0, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
      ]]]);
      hEl.emit("pointerenter");
      assert.deepEqual(hEl._anims[0].keyframes, [{ scale: "0" }, { scale: "1" }]);
      hEl._anims[0].finish();
      hEl.emit("pointerleave");
      assert.deepEqual(hEl._anims[1].keyframes, [{ scale: "1" }, { scale: "0" }]);

      // Defensive non-finite guard in makeKeyframe.
      const nfEl = mkEl("div");
      m.setAnims([[nfEl, [
        { sid: 13n, prop: 2, unit: 8, when: 0, lane: 0, flags: 1, to: NaN, from: 0, enterDur: 0.3, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
      ]]]);
      for (const a of nfEl._anims) {
        for (const kf of a.keyframes) {
          assert.ok(Number.isFinite(Number(kf.scale)), `expected finite scale, got ${kf.scale}`);
        }
      }
      m.stop();
    }

    // 49i. When.Press outside-release on window (pointerup + pointercancel) and zero-leak cleanup.
    {
      winListeners.clear();
      winListenerOpts.length = 0;
      const m = createMotion({ sendFrame: () => false });
      const el = mkEl("button");
      m.setAnims([[el, [
        { sid: 1n, prop: 2, unit: 8, when: 2, lane: 0, flags: 0, to: 0.9, from: 0, enterDur: 0.2, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
      ]]]);
      assert.equal(winListeners.size, 0, "no window listeners before pointerdown");

      // Outside pointerup releases press and detaches window listeners.
      el.emit("pointerdown");
      assert.ok(winListeners.has("pointerup") && winListeners.has("pointercancel"));
      assert.ok(winListenerOpts.every(([, o]) => o?.passive === true), "window release listeners must be passive");
      assert.equal(el._anims.length, 1);
      el._anims[0].finish();
      globalThis.window.emit("pointerup");
      assert.equal(el._anims.length, 2, "outside pointerup triggers exit animation");
      assert.deepEqual(el._anims[1].keyframes[1], { scale: "1" });
      assert.equal(winListeners.size, 0, "window listeners removed on outside pointerup");

      // Outside pointercancel releases press and detaches window listeners.
      el.emit("pointerdown");
      assert.equal(winListeners.size, 2);
      globalThis.window.emit("pointercancel");
      assert.equal(winListeners.size, 0, "window listeners removed on outside pointercancel");

      // Inside pointerup detaches window listeners without double-firing.
      el.emit("pointerdown");
      const beforeUp = el._anims.length;
      el._anims[beforeUp - 1].finish();
      el.emit("pointerup");
      assert.equal(winListeners.size, 0, "window listeners removed on inside pointerup");
      assert.equal(el._anims.length, beforeUp + 1);
      globalThis.window.emit("pointerup");
      assert.equal(el._anims.length, beforeUp + 1, "no duplicate exit after inside release");

      // drop() and stop() while pressed detach window listeners.
      el.emit("pointerdown");
      assert.equal(winListeners.size, 2);
      m.drop(el);
      assert.equal(winListeners.size, 0, "drop() removes window listeners");

      m.setAnims([[el, [
        { sid: 1n, prop: 2, unit: 8, when: 2, lane: 0, flags: 0, to: 0.9, from: 0, enterDur: 0.2, enterBounce: 0, exitDur: 0.2, exitBounce: 0 },
      ]]]);
      el.emit("pointerdown");
      assert.equal(winListeners.size, 2);
      m.stop();
      assert.equal(winListeners.size, 0, "stop() removes window listeners");
    }

    // 49j. Same-batch OP_ANIMATE then count === 0 before motion loads must NOT discard the clear.
    {
      const fresh = await import(`./blood-core.js?fresh-anim-49=${Date.now()}`);
      const root = mkEl("div", { connected: true });
      const mountPatch = mkPatch((o) => {
        o.createEl(1, "button");
        o.append(0, 1);
        o.animate(1, [{ sid: 1n, prop: 0, unit: 0, when: 1, to: 10 }]);
        o.animate(1, []);
        o.createEl(2, "span");
        o.append(0, 2);
        o.animate(2, [{ sid: 2n, prop: 0, unit: 0, when: 1, to: 10 }]);
      });
      const inst = fresh.mountIsland(root, {
        call(op) {
          if (op === 1) return new Uint8Array([1]);
          if (op === 3) return mountPatch;
          return new Uint8Array(0);
        },
      }, 1, "anim-fresh");
      const cleared = root.children[0];
      const kept = root.children[1];
      assert.equal(kept._listeners.size, 0, "motion not loaded synchronously in fresh module");
      await fresh.preloadFeatures("motion");
      await Promise.resolve();
      await Promise.resolve();
      assert.ok(kept._listeners.has("pointerenter"), "sibling received controller once motion loaded");
      assert.equal(cleared._listeners.size, 0, "same-batch count==0 cleared controller before motion loaded");
      inst.unmount();
    }

    // 49k. Same-batch OP_FLIP + first OP_ANIMATE applies setAnims before flipPlay (composite: "add").
    {
      const root = mkEl("div", { connected: true });
      let nextPatch = new Uint8Array(0);
      const mountPatch = mkPatch((o) => {
        o.createEl(1, "ul");
        o.append(0, 1);
        o.createEl(2, "li");
        o.handlers(2, [[1, 0, 1]]);
        o.append(1, 2);
        o.createEl(3, "li");
        o.append(1, 3);
      });
      const inst = mountIsland(root, {
        call(op) {
          if (op === 1) return new Uint8Array([1]);
          if (op === 3) return mountPatch;
          if (op === 2) { const p = nextPatch; nextPatch = new Uint8Array(0); return p; }
          return new Uint8Array(0);
        },
      }, 1, "anim-flip-order");
      const list = root.children[0];
      const a = list.children[0];
      const b = list.children[1];
      a._top = 0;
      b._top = 40;
      // Simulate layout move triggered by a DOM mutation after OP_FLIP capture in the same batch.
      const origSetAttr = a.setAttribute.bind(a);
      a.setAttribute = (k, v) => { origSetAttr(k, v); if (k === "data-moved") { a._top = 40; b._top = 0; } };
      nextPatch = mkPatch((o) => {
        o.flip(1, 0.3, 0, 0);
        o.setAttr(2, "data-moved", "1");
        o.animate(2, [{ sid: 1n, prop: 0, unit: 0, when: 1, to: 6 }]);
      });
      root.emit("click", { target: a });
      assert.equal(a._anims.length, 1);
      assert.equal(a._anims[0].options.composite, "add", "first-time OP_ANIMATE in same batch gives FLIP composite:add");
      assert.equal(b._anims.length, 1);
      assert.equal(b._anims[0].options.composite, undefined);
      inst.unmount();
    }

    // 49l. Same-batch OP_ANIMATE + OP_REMOVE (and OP_CLEAR_ROOT) does not install controller/listeners.
    {
      const root = mkEl("div", { connected: true });
      let nextPatch = new Uint8Array(0);
      const mountPatch = mkPatch((o) => {
        o.createEl(1, "button");
        o.handlers(1, [[1, 0, 1]]);
        o.append(0, 1);
        o.createEl(2, "span");
        o.append(0, 2);
        o.createEl(3, "span");
        o.append(0, 3);
      });
      const inst = mountIsland(root, {
        call(op) {
          if (op === 1) return new Uint8Array([1]);
          if (op === 3) return mountPatch;
          if (op === 2) { const p = nextPatch; nextPatch = new Uint8Array(0); return p; }
          return new Uint8Array(0);
        },
      }, 1, "anim-detached");
      const btn = root.children[0];
      const s2 = root.children[1];
      const s3 = root.children[2];
      nextPatch = mkPatch((o) => {
        o.animate(2, [{ sid: 1n, prop: 0, unit: 0, when: 1, to: 12 }]);
        o.remove(2);
      });
      root.emit("click", { target: btn });
      assert.equal(s2._listeners.size, 0, "removed element must not get animate listeners");
      assert.equal(s2._anims.length, 0);

      nextPatch = mkPatch((o) => {
        o.animate(3, [{ sid: 2n, prop: 0, unit: 0, when: 1, to: 12 }]);
        o.clearRoot();
      });
      root.emit("click", { target: btn });
      assert.equal(s3._listeners.size, 0, "cleared-root element must not get animate listeners");
      assert.equal(s3._anims.length, 0);
      inst.unmount();
    }

    assert.equal(rafCalls, 0, "zero rAF calls across all compositor View.animate tests");
  } finally {
    globalThis.window = origWin;
    globalThis.document = origDoc;
    globalThis.CSS = origCSS;
    globalThis.KeyframeEffect = origKFE;
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCaf;
  }
}

// 50. Runtime leaks/races & hot-path reuse: lazy chunk retry, same-patch lazy-net abort/close,
//     dispatchDom scratch Writer reuse/reentrancy/cap, and per-event getBoundingClientRect reuse.
{
  const { readFileSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { dirname, join } = await import("node:path");
  const dir = dirname(fileURLToPath(import.meta.url));
  const te = new TextEncoder();

  function mkFrame(ops, count, strBytes = new Uint8Array(0), binBytes = new Uint8Array(0)) {
    const out = new Uint8Array(24 + ops.length + strBytes.length + binBytes.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x504f5742, true);
    dv.setUint16(4, 4, true);
    dv.setUint16(6, 1, true);
    dv.setUint32(8, 1, true);
    dv.setUint32(12, count, true);
    dv.setUint32(16, ops.length, true);
    dv.setUint32(20, strBytes.length, true);
    out.set(ops, 24);
    out.set(strBytes, 24 + ops.length);
    out.set(binBytes, 24 + ops.length + strBytes.length);
    return out;
  }

  function mkRoot() {
    const listeners = new Map();
    return {
      tagName: "DIV",
      nodeType: 1,
      childNodes: [],
      parentNode: null,
      setAttribute() {},
      removeAttribute() {},
      addEventListener(name, fn) { listeners.set(name, fn); },
      removeEventListener(name) { listeners.delete(name); },
      emit(name, ev) { listeners.get(name)?.(ev); },
    };
  }

  const flush = () => new Promise((r) => setTimeout(r, 0));

  async function loadCoreWithHook(hookKey, file = "blood-core.js", ext = "js") {
    const src = readFileSync(join(dir, file), "utf8")
      .replaceAll(`import("./blood-motion.${ext}")`, `globalThis.${hookKey}("motion")`)
      .replaceAll(`import("./blood-net.${ext}")`, `globalThis.${hookKey}("net")`)
      .replaceAll(`import("./blood-host.${ext}")`, `globalThis.${hookKey}("host")`);
    const url = `data:text/javascript;base64,${Buffer.from(src, "utf8").toString("base64")}`;
    return import(url);
  }

  // 50a. Failed lazy chunk loads reset cached promise & loading flag, drop stale queued callbacks,
  //      emit zero unhandled rejections, warn in dev only, and succeed on retry.
  {
    const hookKey = "__bwTestLazyImport50a";
    const unhandled = [];
    const onUnhandled = (e) => unhandled.push(e);
    const origWarn = console.warn;
    const warns = [];
    console.warn = (...args) => warns.push(args);
    process.on("unhandledRejection", onUnhandled);
    try {
      const calls = { motion: 0, net: 0, host: 0 };
      const log = [];
      let fail = true;
      const fakeMods = {
        motion: {
          createMotion: () => ({
            setNeedFrame(on) { log.push(["motion", on]); },
            clearAims() {},
            drop() {},
            stop() {},
          }),
        },
        net: {
          createNet: () => ({
            setTimer(k, ms) { log.push(["net", k, ms]); },
            cancelTimer(k) { log.push(["cancelTimer", k]); },
            stopAll() {},
            stopSubs() {},
          }),
        },
        host: {
          createHost: () => ({
            exec(sub) { log.push(["host", sub]); },
            stop() {},
            stopSubs() {},
          }),
        },
      };
      globalThis[hookKey] = (name) => {
        calls[name]++;
        return fail ? Promise.reject(new Error(`boom:${name}`)) : Promise.resolve(fakeMods[name]);
      };

      const core = await loadCoreWithHook(hookKey);

      // preloadFeatures rejects on failure and clears the cached promise so retry works.
      await assert.rejects(() => core.preloadFeatures("motion,net,host"), /boom:/);
      assert.deepEqual(calls, { motion: 1, net: 1, host: 1 });

      // Mount an island that binds click on root (handle 0) and triggers all 3 lazy chunks.
      const sb = te.encode("t1t2");
      const mountPatch = mkFrame([
        12, 0, 0, 0, 0, 1, 0, 1, 0, 1, 0, 0, 0, 0, 0, 0, 0, // SET_HANDLERS root click id=1
        17, 1,                                              // NEED_FRAME true (motion)
        22, 0, 2, 10, 0, 0, 0,                              // setTimer("t1", 10) (net)
        47, 1, 0, 0,                                        // CMD_HOST sub=1 (host)
      ], 4, sb);
      const retryPatch = mkFrame([
        17, 1,                                              // NEED_FRAME true (motion)
        22, 2, 2, 20, 0, 0, 0,                              // setTimer("t2", 20) (net)
        47, 3, 0, 0,                                        // CMD_HOST sub=3 (host)
      ], 3, sb);

      const root = mkRoot();
      let nextEv = retryPatch;
      const inst = core.mountIsland(root, {
        wasmBytes: 0,
        call(op) {
          if (op === 3) return mountPatch;
          if (op === 2) return nextEv;
          return new Uint8Array(0);
        },
      }, 1, "lazy-retry");

      await flush();
      assert.deepEqual(calls, { motion: 2, net: 2, host: 2 });
      assert.equal(log.length, 0, "failed attempt must not invoke callbacks");
      assert.equal(warns.length, 3, "dev build warns once per failed lazy chunk");
      assert.equal(unhandled.length, 0, "failed lazy chunk must not cause unhandledRejection");

      // Retry succeeds and must NOT replay the dropped callbacks from the failed attempt (t1 / sub=1).
      fail = false;
      root.emit("click", { target: root });
      await flush();
      assert.deepEqual(calls, { motion: 3, net: 3, host: 3 });
      assert.deepEqual(log, [["motion", true], ["net", "t2", 20], ["host", 3]]);
      assert.equal(unhandled.length, 0);
      inst.unmount();

      // Prod bundle strips the warning string.
      const prodCode = readFileSync(join(dir, "blood-boot-prod.min.js"), "utf8");
      assert.equal(prodCode.includes("failed to load"), false, "prod bundle must strip lazy-load warn");
    } finally {
      delete globalThis[hookKey];
      console.warn = origWarn;
      process.off("unhandledRejection", onUnhandled);
    }
  }

  // 50b. First lazy-net patch preserves same-patch abort/close/cancel ops;
  //      standalone abort when net is unloaded does not trigger loading blood-net.
  {
    const hookKey = "__bwTestLazyImport50b";
    try {
      let loads = 0;
      const events = [];
      let resolveNet;
      globalThis[hookKey] = (name) => {
        assert.equal(name, "net");
        loads++;
        return new Promise((r) => { resolveNet = r; });
      };
      const core = await loadCoreWithHook(hookKey);

      // Standalone CMD_ABORT (19) must not load blood-net.
      const abortOnly = mkFrame([19, 9, 0, 0, 0, 0, 0, 0, 0], 1);
      const i0 = core.mountIsland(mkRoot(), {
        wasmBytes: 0,
        call(op) { return op === 3 ? abortOnly : new Uint8Array(0); },
      }, 1, "net-noop");
      await flush();
      assert.equal(loads, 0, "standalone CMD_ABORT must not trigger lazy blood-net load");
      i0.unmount();

      // Same-patch FETCH+ABORT, openSse+closeSse, setTimer+cancelTimer while net is still unloaded.
      const sb = te.encode("GET/a" + "s1/e" + "k1");
      const samePatch = mkFrame([
        18, 7, 0, 0, 0, 0, 0, 0, 0, 0, 3, 3, 2, 0, 0, 0, 0, 0, 0, // CMD_FETCH 7 GET /a
        19, 7, 0, 0, 0, 0, 0, 0, 0,                               // CMD_ABORT 7
        20, 5, 2, 7, 2, 0, 0,                                     // openSse("s1", "/e", [])
        21, 5, 2,                                                 // closeSse("s1")
        22, 9, 2, 50, 0, 0, 0,                                    // setTimer("k1", 50)
        23, 9, 2,                                                 // cancelTimer("k1")
      ], 6, sb);
      const i1 = core.mountIsland(mkRoot(), {
        wasmBytes: 0,
        call(op) { return op === 3 ? samePatch : new Uint8Array(0); },
      }, 2, "net-same-patch");
      assert.equal(loads, 1);
      resolveNet({
        createNet: () => ({
          runFetch(id) { events.push(["fetch", id]); },
          abortFetch(id) { events.push(["abort", id]); },
          openSse(k) { events.push(["openSse", k]); },
          closeSse(k) { events.push(["closeSse", k]); },
          setTimer(k) { events.push(["setTimer", k]); },
          cancelTimer(k) { events.push(["cancelTimer", k]); },
          stopAll() {},
          stopSubs() {},
        }),
      });
      await flush();
      assert.deepEqual(events, [
        ["fetch", 7n],
        ["abort", 7n],
        ["openSse", "s1"],
        ["closeSse", "s1"],
        ["setTimer", "k1"],
        ["cancelTimer", "k1"],
      ]);
      i1.unmount();
    } finally {
      delete globalThis[hookKey];
    }
  }

  // 50c. dispatchDom reuses per-island scratch Writer, stays safe on reentrancy,
  //      and discards buffers grown past 64 KB.
  {
    const root = mkRoot();
    const bindInput = mkFrame([
      12, 0, 0, 0, 0, 1, 0, 12, 0, 5, 0, 0, 0, 0, 0, 0, 0, // SET_HANDLERS root input id=5
    ], 1);
    const bufs = [];
    const caps = [];
    let reenter = false;
    let outerBefore = null;
    let outerAfter = null;
    const inst = mountIsland(root, {
      wasmBytes: 0,
      call(op, _id, inp) {
        if (op === 3) return bindInput;
        if (op === 2) {
          bufs.push(inp.buffer);
          caps.push(inp.buffer.byteLength);
          if (reenter) {
            reenter = false;
            outerBefore = inp.slice();
            root.emit("input", { target: Object.assign(root, { value: "inner-value" }) });
            outerAfter = inp.slice();
          }
        }
        return new Uint8Array(0);
      },
    }, 1, "scratch-writer");

    root.value = "a";
    root.emit("input", { target: root });
    root.value = "b";
    root.emit("input", { target: root });
    assert.equal(bufs[0], bufs[1], "sequential DOM events reuse the same scratch Writer buffer");

    // Reentrant dispatch must allocate a distinct buffer and not clobber the outer slice.
    reenter = true;
    root.value = "outer";
    root.emit("input", { target: root });
    assert.notEqual(bufs[2], bufs[3], "reentrant dispatchDom allocates a fresh Writer");
    assert.deepEqual(outerAfter, outerBefore, "reentrant dispatchDom must not clobber outer payload");

    // Huge input (> 64 KB) must not be retained for subsequent small events.
    root.value = "x".repeat(70_000);
    root.emit("input", { target: root });
    assert.ok(caps[4] > 65536, "huge input grows Writer past 64 KB");
    root.value = "tiny";
    root.emit("input", { target: root });
    assert.notEqual(bufs[4], bufs[5], "oversized Writer buffer is discarded");
    assert.ok(caps[5] <= 65536, `expected fresh small buffer, got ${caps[5]}`);
    inst.unmount();
  }

  // 50d. fireOn calls getBoundingClientRect() once per element+event across multiple matching
  //      pointer bindings, and refreshes on the next event.
  {
    const root = mkRoot();
    let rectCalls = 0;
    let curLeft = 10;
    root.getBoundingClientRect = () => {
      rectCalls++;
      return { left: curLeft, top: 20, width: 100, height: 50 };
    };
    const bindTwo = mkFrame([
      12, 0, 0, 0, 0, 2, 0,
      3, 0, 11, 0, 0, 0, 0, 0, 0, 0, // pointermove id=11
      3, 0, 12, 0, 0, 0, 0, 0, 0, 0, // pointermove id=12
    ], 1);
    const localXs = [];
    const inst = mountIsland(root, {
      wasmBytes: 0,
      call(op, _id, inp) {
        if (op === 3) return bindTwo;
        if (op === 2) {
          // Header: 18 B; payload: button(1) cx(4) cy(4) pk(1) buttons(2) pid(4) mods(1) -> localX at 18+17=35
          const dv = new DataView(inp.buffer, inp.byteOffset, inp.byteLength);
          localXs.push(dv.getFloat32(35, true));
        }
        return new Uint8Array(0);
      },
    }, 1, "rect-memo");

    root.emit("pointermove", { target: root, clientX: 25, clientY: 30, pointerType: "mouse" });
    assert.equal(rectCalls, 1, "two pointermove bindings on the same element share one getBoundingClientRect()");
    assert.deepEqual(localXs, [15, 15]);

    curLeft = 40;
    root.emit("pointermove", { target: root, clientX: 50, clientY: 30, pointerType: "mouse" });
    assert.equal(rectCalls, 2, "next event reads a fresh getBoundingClientRect()");
    assert.deepEqual(localXs, [15, 15, 10, 10]);
    inst.unmount();
  }
}

// 51. Regression tests: tap missing clipboard, net timeout/SSE/navigate, motion drop/measureNow, boot detached, core setKey, prod label stripping.
{
  const { readFileSync } = await import("node:fs");
  const { dirname, join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const dir = dirname(fileURLToPath(import.meta.url));

  // 51a. Prod and slots-pure strip ABI object, debug labels/reasons, and unused Reader/Writer helpers.
  {
    const prodCode = readFileSync(join(dir, "blood-boot-prod.min.js"), "utf8");
    const pureCode = readFileSync(join(dir, "blood-boot-slots-pure.min.js"), "utf8");
    for (const tok of ["SNAPSHOT", "RESTORE", "ALLOC", "FREE", "COMMIT:", "EVENT:", "FETCH:", "SSE:", "TIMER:", "SHORTCUT:", "HOST:", "LAYOUT", "FRAME", "op_"]) {
      assert.equal(prodCode.includes(tok), false, `boot-prod must strip ${tok}`);
      assert.equal(pureCode.includes(tok), false, `slots-pure must strip ${tok}`);
    }
    for (const tok of ["setUint16", "getBigUint64", "getFloat32"]) {
      assert.equal(pureCode.includes(tok), false, `slots-pure must strip ${tok}`);
    }
  }

  // 51b. blood-tap.js copy does not throw synchronously when navigator.clipboard or writeText is missing.
  {
    const origDoc = globalThis.document, origWin = globalThis.window;
    const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
    const listeners = new Map();
    const doc = {
      querySelectorAll: () => [],
      addEventListener: (k, fn) => listeners.set(k, fn),
    };
    const win = { addEventListener() {}, location: { search: "" } };
    globalThis.document = doc;
    globalThis.window = win;
    try {
      await import(`./blood-tap.js?g51=${Date.now()}`);
      const btn = {
        textContent: "Copy",
        firstElementChild: null,
        getAttribute: (k) => (k === "data-bw-tap" ? "copy" : k === "data-bw-copy" ? "hi" : null),
        setAttribute() {},
        removeAttribute() {},
        closest: () => btn,
      };
      Object.defineProperty(globalThis, "navigator", { value: {}, configurable: true });
      assert.doesNotThrow(() => listeners.get("click")({ defaultPrevented: false, target: btn }));
      Object.defineProperty(globalThis, "navigator", { value: { clipboard: {} }, configurable: true });
      assert.doesNotThrow(() => listeners.get("click")({ defaultPrevented: false, target: btn }));
    } finally {
      globalThis.document = origDoc;
      globalThis.window = origWin;
      if (origNav) Object.defineProperty(globalThis, "navigator", origNav);
    }
  }

  // 51c. blood-net.js: setFetchTimeout(id, 0) clears existing timer; openSse guards sync throw & stale gen; navigate rejects cross-origin/javascript:/malformed.
  {
    const origFetch = globalThis.fetch, origES = globalThis.EventSource;
    const origLoc = globalThis.location, origHist = globalThis.history;
    const origST = globalThis.setTimeout, origCT = globalThis.clearTimeout;
    const activeTimers = new Map();
    let tid = 1;
    globalThis.setTimeout = (fn, ms) => { const id = tid++; activeTimers.set(id, { fn, ms }); return id; };
    globalThis.clearTimeout = (id) => { activeTimers.delete(id); };
    let resolveFetch;
    globalThis.fetch = (_u, init) => new Promise((res, rej) => {
      resolveFetch = res;
      init.signal.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })));
    });
    let esCalls = 0;
    globalThis.EventSource = function () { esCalls++; throw new Error("bad sse url"); };
    const pushed = [];
    globalThis.location = { origin: "https://example.test", pathname: "/", search: "" };
    globalThis.history = {
      pushState: (_s, _t, u) => { if (u === "/throw") throw new Error("SecurityError"); pushed.push(["push", u]); },
      replaceState: (_s, _t, u) => pushed.push(["replace", u]),
    };
    try {
      const routes = [];
      const fetches = [];
      const net = createNet({
        root: { contains: () => true },
        isCurrentGen: (g) => g === 2,
        sendFetch: (...a) => fetches.push(a),
        sendSse() {},
        sendRoute: (p) => routes.push(p),
      }, () => {});

      const fp = net.runFetch(9n, "GET", "/slow", "", new Uint8Array(0), [], 500);
      assert.equal(activeTimers.size, 1, "initial timeout scheduled");
      net.setFetchTimeout(9n, 0);
      assert.equal(activeTimers.size, 0, "setFetchTimeout(0) must clear existing timer");
      resolveFetch({ ok: true, status: 200, arrayBuffer: async () => new ArrayBuffer(0) });
      await fp;
      assert.equal(fetches.length, 1);
      assert.equal(fetches[0][1], 1, "fetch completes cleanly after clearing timeout");

      // Stale gen does not construct EventSource; sync throw does not escape.
      assert.doesNotThrow(() => net.openSse("stale", "/e", [], 1));
      assert.equal(esCalls, 0);
      assert.doesNotThrow(() => net.openSse("bad", "http://[bad", [], 2));
      assert.equal(esCalls, 1);
      // Re-opening same key after failure works and stopAll does not throw.
      let closed = 0;
      globalThis.EventSource = function () { this.addEventListener = () => {}; this.close = () => { closed++; }; };
      net.openSse("bad", "/ok", [], 2);
      net.closeSse("bad");
      assert.equal(closed, 1);

      // navigate: blocks cross-origin, javascript:, malformed, and throwing pushState.
      for (const bad of ["https://evil.test/x", "//evil.test/x", "javascript:alert(1)", "data:text/html,hi", "http://[bad", "/throw"]) {
        assert.doesNotThrow(() => net.navigate(bad, false));
      }
      assert.deepEqual(pushed, []);
      assert.deepEqual(routes, []);
      net.navigate("/ok?a=1#frag", false);
      assert.deepEqual(pushed, [["push", "/ok?a=1#frag"]]);
      assert.deepEqual(routes, ["/ok?a=1"]);
      // Opaque origin ("null") must also reject javascript:.
      globalThis.location = { origin: "null", pathname: "/", search: "" };
      assert.doesNotThrow(() => net.navigate("javascript:alert(1)", false));
      assert.equal(routes.length, 1);

      // setTimer and setFetchTimeout never pass > 0x7fffffff to setTimeout and re-arm for the remainder.
      const MAX_MS = 0x7fffffff;
      const firedTimers = [];
      const net2 = createNet({
        root: { contains: () => true },
        isCurrentGen: (g) => g === 2,
        sendFetch: (...a) => fetches.push(a),
        sendSse() {},
        sendRoute() {},
        sendTimer: (k) => firedTimers.push(k),
      }, () => {});
      net2.setTimer("long", MAX_MS + 500, 2);
      assert.equal(activeTimers.size, 1);
      let [ltId, lt] = [...activeTimers.entries()][0];
      assert.equal(lt.ms, MAX_MS, "first hop clamped to 0x7fffffff");
      activeTimers.delete(ltId);
      lt.fn();
      assert.deepEqual(firedTimers, [], "must not fire before remainder elapses");
      assert.equal(activeTimers.size, 1);
      [ltId, lt] = [...activeTimers.entries()][0];
      assert.equal(lt.ms, 500, "second hop arms exact remainder");
      activeTimers.delete(ltId);
      lt.fn();
      assert.deepEqual(firedTimers, ["long"]);
      assert.equal(activeTimers.size, 0);

      // Cancelling mid-way through a multi-hop timer clears the re-armed handle.
      net2.setTimer("u32max", 0xffffffff, 2);
      [ltId, lt] = [...activeTimers.entries()][0];
      assert.equal(lt.ms, MAX_MS);
      activeTimers.delete(ltId);
      lt.fn();
      assert.equal(activeTimers.size, 1);
      assert.equal([...activeTimers.values()][0].ms, MAX_MS);
      net2.cancelTimer("u32max");
      assert.equal(activeTimers.size, 0);

      // setFetchTimeout also clamps and re-arms without overflowing 32-bit signed delay.
      const fp2 = net2.runFetch(10n, "GET", "/very-slow", "", new Uint8Array(0), [], MAX_MS + 250);
      assert.equal(activeTimers.size, 1);
      [ltId, lt] = [...activeTimers.entries()][0];
      assert.equal(lt.ms, MAX_MS);
      activeTimers.delete(ltId);
      lt.fn();
      assert.equal(fetches.length, 1, "fetch must not time out after first hop");
      [ltId, lt] = [...activeTimers.entries()][0];
      assert.equal(lt.ms, 250);
      activeTimers.delete(ltId);
      lt.fn();
      await fp2;
      assert.equal(fetches.length, 2);
      assert.equal(fetches[1][1], 3, "fetch times out (ok=3) once remainder elapses");
      assert.equal(activeTimers.size, 0);
      net2.stopAll();
      net.stopAll();
    } finally {
      globalThis.fetch = origFetch;
      globalThis.EventSource = origES;
      globalThis.location = origLoc;
      globalThis.history = origHist;
      globalThis.setTimeout = origST;
      globalThis.clearTimeout = origCT;
    }
  }

  // 51d. blood-motion.js: drop(el) cancels FLIP/enter/ownedBy animations; drop() clears all; measureNow caches rects.
  {
    const { createMotion } = await import("./blood-motion.js");
    const mkAnimEl = (y) => {
      const el = {
        nodeType: 1, tagName: "DIV", isConnected: true, parentNode: null, _y: y, _anims: [],
        getBoundingClientRect() { return { left: 0, top: this._y, right: 100, bottom: this._y + 20, width: 100, height: 20 }; },
        animate() {
          const a = { currentTime: 0, canceled: false, cancel() { this.canceled = true; } };
          this._anims.push(a);
          return a;
        },
      };
      return el;
    };
    const a = mkAnimEl(0), b = mkAnimEl(20), c = mkAnimEl(40);
    const list = {
      nodeType: 1, tagName: "DIV", isConnected: true, children: [a, b],
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 100, bottom: 100, width: 100, height: 100 }),
    };
    a.parentNode = list; b.parentNode = list; c.parentNode = list;
    let rectReads = 0;
    const target = { getBoundingClientRect() { rectReads++; return { left: 10, top: 20, right: 60, bottom: 40, width: 50, height: 20 }; } };
    const layouts = [];
    const m = createMotion({
      nodeByKey: (k) => (k === 1n ? target : null),
      sendLayout: (buf) => layouts.push(new Uint8Array(buf)),
      sendFrame: () => false,
    });
    // Two aims referencing the same element in one measure() call read getBoundingClientRect once.
    m.measure([
      { springId: 1n, targetKey: 1n, containerKey: 0n, edge: 0 },
      { springId: 2n, targetKey: 1n, containerKey: 0n, edge: 6 },
    ]);
    assert.equal(rectReads, 1, "measureNow must cache getBoundingClientRect per element");
    assert.equal(layouts.length, 1);
    assert.equal(new DataView(layouts[0].buffer).getUint32(0, true), 2);

    const cap = m.flipCapture(list, 0.3, 0, 8);
    a._y = 20; b._y = 0;
    list.children = [b, a, c];
    m.flipPlay([cap]);
    assert.equal(a._anims.length, 1);
    assert.equal(b._anims.length, 1);
    assert.equal(c._anims.length, 1);
    // setAnims with empty specs on a live element must NOT cancel its FLIP animation.
    m.setAnims([[a, []]]);
    assert.equal(a._anims[0].canceled, false, "setAnims([]) must preserve live FLIP");
    m.drop(a);
    assert.equal(a._anims[0].canceled, true, "drop(el) must cancel FLIP");
    assert.equal(b._anims[0].canceled, false);
    m.drop();
    assert.equal(b._anims[0].canceled, true, "drop() must cancel remaining FLIP");
    assert.equal(c._anims[0].canceled, true, "drop() must cancel enter animations");
    m.stop();
  }

  // 51e. blood-boot.js: bootIsland skips fetch/compile when root.isConnected === false.
  {
    const { bootIsland } = await import("./blood-boot.js");
    const origFetch = globalThis.fetch;
    let fetches = 0;
    globalThis.fetch = () => { fetches++; throw new Error("should not fetch detached island"); };
    try {
      const root = {
        isConnected: false,
        getAttribute: (k) => (k === "data-bw-island" ? "x" : k === "data-bw-src" ? "/detached-51e.wasm" : null),
        hasAttribute: () => false,
      };
      const res = await bootIsland(root);
      assert.equal(res, null);
      assert.equal(fetches, 0, "detached island must not trigger Wasm fetch");
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // 51f. blood-core.js: re-keying a node deletes its old key mapping only if it still points to that node.
  {
    const mkFrame = (ops, count, strs = "") => {
      const sb = new TextEncoder().encode(strs);
      const out = new Uint8Array(24 + ops.length + sb.length);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, 0x504f5742, true);
      dv.setUint16(4, 4, true);
      dv.setUint16(6, 1, true);
      dv.setUint32(8, 1, true);
      dv.setUint32(12, count, true);
      dv.setUint32(16, ops.length, true);
      dv.setUint32(20, sb.length, true);
      out.set(ops, 24);
      out.set(sb, 24 + ops.length);
      return out;
    };
    const u32 = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
    const u64 = (v) => [...u32(v), 0, 0, 0, 0];
    let focused = 0;
    const child = { nodeType: 1, tagName: "INPUT", childNodes: [], focus() { focused++; } };
    const root = {
      nodeType: 1, tagName: "DIV", childNodes: [child],
      setAttribute() {}, removeAttribute() {},
      addEventListener() {}, removeEventListener() {},
    };
    child.parentNode = root;
    // Adopt child with key 10, then re-adopt same child with key 20, then focus(10) -> must be a no-op, focus(20) -> focuses.
    const adopt = mkFrame([
      13, ...u32(1), ...u32(0), ...u32(0), 0, 5, ...u64(10),
      13, ...u32(1), ...u32(0), ...u32(0), 0, 5, ...u64(20),
      24, ...u64(10),
    ], 3, "input");
    const inst = mountIsland(root, {
      wasmBytes: 0,
      call(op) { return op === 6 ? adopt : new Uint8Array(0); },
    }, 1, "rekey");
    assert.equal(focused, 0, "old key 10 must be deleted when node is re-keyed to 20");
    inst.unmount();

    const adopt2 = mkFrame([
      13, ...u32(1), ...u32(0), ...u32(0), 0, 5, ...u64(10),
      13, ...u32(1), ...u32(0), ...u32(0), 0, 5, ...u64(20),
      24, ...u64(20),
    ], 3, "input");
    const inst2 = mountIsland(root, {
      wasmBytes: 0,
      call(op) { return op === 6 ? adopt2 : new Uint8Array(0); },
    }, 2, "rekey2");
    assert.equal(focused, 1, "new key 20 must resolve to the re-keyed node");
    inst2.unmount();
  }
}

// 52. BWOP v4 bounds regressions (DEF_SLOTS/SET_HANDLERS/CMD_FETCH/ANIMATE), empty ChildSlot adoption clear,
//     and deterministic xorshift32 fuzz test (1,000 frames).
{
  const mkFrame = (ops, count, strs = new Uint8Array(0), bins = new Uint8Array(0), flags = 1) => {
    const out = new Uint8Array(24 + ops.length + strs.length + bins.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, 0x504f5742, true);
    dv.setUint16(4, 4, true);
    dv.setUint16(6, flags, true);
    dv.setUint32(8, 1, true);
    dv.setUint32(12, count, true);
    dv.setUint32(16, ops.length, true);
    dv.setUint32(20, strs.length, true);
    out.set(ops, 24);
    out.set(strs, 24 + ops.length);
    out.set(bins, 24 + ops.length + strs.length);
    return out;
  };
  const u32 = (v) => [v & 255, (v >>> 8) & 255, (v >>> 16) & 255, (v >>> 24) & 255];
  const noop = () => {};
  const mkNode = (tag = "DIV", nodeType = 1, text = "") => {
    const attrs = new Map();
    const styles = new Map();
    const n = {
      nodeType,
      tagName: nodeType === 1 ? String(tag || "DIV").toUpperCase() : undefined,
      nodeValue: nodeType === 3 ? text : null,
      className: "",
      parentNode: null,
      childNodes: [],
      offsetHeight: 10,
      scrollHeight: 10,
      get firstChild() { return this.childNodes[0] || null; },
      get firstElementChild() { return this.childNodes.find((c) => c.nodeType === 1) || null; },
      get nextSibling() {
        if (!this.parentNode) return null;
        const idx = this.parentNode.childNodes.indexOf(this);
        return idx >= 0 ? (this.parentNode.childNodes[idx + 1] || null) : null;
      },
      set textContent(v) {
        for (const c of this.childNodes) c.parentNode = null;
        this.childNodes = v ? [mkNode("", 3, String(v))] : [];
        for (const c of this.childNodes) c.parentNode = this;
      },
      set innerHTML(html) {
        this.childNodes = [];
        const s = String(html || "");
        if (s.startsWith("<")) {
          const m = /^<([a-zA-Z][a-zA-Z0-9-]*)/.exec(s);
          const el = mkNode(m ? m[1] : "DIV", 1);
          el.parentNode = this;
          this.childNodes.push(el);
        }
      },
      style: {
        height: "", overflow: "",
        getPropertyValue: (k) => styles.get(k) || "",
        setProperty: (k, v) => { styles.set(k, v); },
        removeProperty: (k) => { styles.delete(k); },
      },
      appendChild(c) {
        if (!c || c === this) return c;
        if (c.nodeType === 11) {
          for (const ch of [...c.childNodes]) this.appendChild(ch);
          c.childNodes = [];
          return c;
        }
        if (c.parentNode) c.parentNode.removeChild(c);
        c.parentNode = this;
        this.childNodes.push(c);
        return c;
      },
      insertBefore(c, ref) {
        if (!c || c === this || c === ref) return c;
        if (c.parentNode) c.parentNode.removeChild(c);
        const idx = ref ? this.childNodes.indexOf(ref) : -1;
        c.parentNode = this;
        if (idx >= 0) this.childNodes.splice(idx, 0, c);
        else this.childNodes.push(c);
        return c;
      },
      removeChild(c) {
        const idx = this.childNodes.indexOf(c);
        if (idx >= 0) { this.childNodes.splice(idx, 1); c.parentNode = null; }
        return c;
      },
      cloneNode(deep) {
        const cp = mkNode(this.tagName || "DIV", this.nodeType, this.nodeValue || "");
        if (deep) for (const ch of this.childNodes) cp.appendChild(ch.cloneNode(true));
        return cp;
      },
      setAttribute: (k, v) => { attrs.set(k, String(v)); },
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: (k) => { attrs.delete(k); },
      addEventListener: noop,
      removeEventListener: noop,
      querySelector: () => null,
      focus: noop,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10, right: 10, bottom: 10 }),
    };
    return n;
  };

  // 52a. Truncated count-prefixed ops throw RangeError immediately (no 4B-iter DEF_SLOTS hang/OOM).
  for (const [label, ops] of [
    ["DEF_SLOTS n=0xffffffff", [35, ...u32(1), 0, 0xff, 0xff, 0xff, 0xff]],
    ["SET_HANDLERS n=65535", [12, ...u32(0), 0xff, 0xff]],
    ["CMD_FETCH nh=65535", [18, ...u32(1), ...u32(0), 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff]],
    ["CMD_SHORTCUTS n=65535", [31, 0xff, 0xff]],
    ["ANIMATE n=65535", [51, ...u32(0), 0xff, 0xff]],
  ]) {
    const frame = mkFrame(ops, 1);
    assert.throws(
      () => mountIsland(mkNode("DIV"), {
        wasmBytes: 0,
        call(op) { return op === 3 ? frame : new Uint8Array(0); },
      }, 1, "trunc"),
      (e) => e instanceof RangeError,
      `${label} must throw RangeError`,
    );
  }

  // 52b. OP_CLEAR_CHILDREN during HOST_ADOPT clears stale SSR rows inside an adopted ChildSlot without mismatch.
  {
    const origDoc = globalThis.document;
    const origWarn = console.warn;
    let warns = 0;
    console.warn = () => { warns++; };
    globalThis.document = {
      createElement: (t) => {
        const el = mkNode(t);
        if (String(t).toLowerCase() === "template") {
          const shell = mkNode("DIV");
          shell.appendChild(mkNode("UL"));
          el.content = { firstChild: shell };
        }
        return el;
      },
      createTextNode: (s) => mkNode("", 3, s),
    };
    try {
      const root = mkNode("DIV");
      const liveShell = mkNode("DIV");
      const liveUl = mkNode("UL");
      liveUl.appendChild(mkNode("LI"));
      liveUl.appendChild(mkNode("LI"));
      liveShell.appendChild(liveUl);
      root.appendChild(liveShell);

      const html = new TextEncoder().encode("<div><ul></ul></div>");
      const adopt = mkFrame([
        33, ...u32(1), 0, html.length, // DEF_TEMPLATE 1
        35, ...u32(1), 0, ...u32(1), 1, 0, // DEF_SLOTS 1 (non-leaf, 1 slot at [0])
        39, ...u32(1), ...u32(1), ...u32(1), 0, 0, // ADOPT_SLOTS tpl=1 attach=root+1 base=1
        32, ...u32(2), // CLEAR_CHILDREN on slot 1 (base+1 = 2, the <ul>)
      ], 4, html);
      let remounts = 0;
      const inst = mountIsland(root, {
        wasmBytes: 0,
        call(op) {
          if (op === 6) return adopt;
          if (op === 3) { remounts++; return new Uint8Array(0); }
          return new Uint8Array(0);
        },
      }, 1, "empty-list-adopt");
      assert.equal(remounts, 0, "empty ChildSlot clear must not trigger SSR mismatch remount");
      assert.equal(warns, 0, "no mismatch warning");
      assert.equal(liveUl.childNodes.length, 0, "stale SSR <li> rows must be cleared");
      assert.equal(root.childNodes[0], liveShell, "shell element stays adopted in place");
      inst.unmount();
    } finally {
      globalThis.document = origDoc;
      console.warn = origWarn;
    }
  }

  // 52c. Deterministic xorshift32 fuzz test (1,000 BWOP v4 frames).
  {
    const origDoc = globalThis.document;
    const origWin = globalThis.window;
    const origFetch = globalThis.fetch;
    const origES = globalThis.EventSource;
    const origLoc = globalThis.location;
    const origWarn = console.warn;
    const origST = globalThis.setTimeout;
    const origCT = globalThis.clearTimeout;
    const rejections = [];
    const onRej = (r) => rejections.push(r);
    process.on("unhandledRejection", onRej);
    console.warn = noop;
    globalThis.setTimeout = () => 1;
    globalThis.clearTimeout = noop;
    globalThis.fetch = () => Promise.resolve({ ok: false, status: 500, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) });
    globalThis.EventSource = function () { this.addEventListener = noop; this.close = noop; };
    globalThis.location = { pathname: "/", search: "", hash: "", href: "http://localhost/", assign: noop, reload: noop };
    globalThis.document = {
      createElement: (t) => mkNode(t),
      createElementNS: (_ns, t) => mkNode(t),
      createTextNode: (s) => mkNode("", 3, s),
      createDocumentFragment: () => mkNode("", 11),
      querySelector: () => null,
      addEventListener: noop,
      removeEventListener: noop,
      getSelection: () => null,
    };
    globalThis.window = {
      __bw_caps: { canvas2d: noop, gpu: noop, audio: noop },
      addEventListener: noop,
      removeEventListener: noop,
      matchMedia: () => ({ matches: false }),
      history: { pushState: noop, replaceState: noop },
      location: globalThis.location,
    };
    try {
      let seed = 0x13579bdf;
      const rnd = () => {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        return seed >>> 0;
      };
      const t0 = performance.now();
      for (let i = 0; i < 1000; i++) {
        const mode = i % 6;
        let frame;
        if (mode === 0) {
          const len = rnd() % 32;
          frame = new Uint8Array(len);
          for (let k = 0; k < len; k++) frame[k] = rnd() & 255;
        } else {
          const opsLen = rnd() % 64;
          const strLen = rnd() % 32;
          const binLen = (rnd() & 1) ? (rnd() % 24) : 0;
          frame = new Uint8Array(24 + opsLen + strLen + binLen);
          const dv = new DataView(frame.buffer);
          dv.setUint32(0, mode === 1 && (rnd() & 3) === 0 ? rnd() : 0x504f5742, true);
          dv.setUint16(4, mode === 1 && (rnd() & 3) === 0 ? (rnd() & 7) : 4, true);
          dv.setUint16(6, mode === 1 ? (rnd() & 0x1f) : (1 | (rnd() & 0x0e)), true);
          dv.setUint32(8, rnd(), true);
          dv.setUint32(12, mode === 2 ? (0xffffffff - (rnd() % 8)) : (rnd() % 12), true);
          if (mode === 3) {
            dv.setUint32(16, (rnd() & 1) ? 0xffffffff : (rnd() % 128), true);
            dv.setUint32(20, (rnd() & 1) ? 0xffffffff : (rnd() % 128), true);
          } else {
            dv.setUint32(16, opsLen, true);
            dv.setUint32(20, strLen, true);
          }
          for (let k = 24; k < frame.length; k++) {
            const r = rnd();
            frame[k] = (mode === 4 && (r & 3) === 0) ? 0xff : (mode === 5 && (r & 1) === 0) ? (r % 6) : (r & 255);
          }
          if (opsLen > 0) frame[24] = rnd() % 61;
        }
        const root = mkNode("DIV");
        if (i & 1) root.appendChild(mkNode("SPAN"));
        let served = false;
        try {
          const inst = mountIsland(root, {
            wasmBytes: 0,
            call(op) {
              if (!served && (op === 3 || op === 6)) { served = true; return frame; }
              return new Uint8Array(0);
            },
          }, i + 1, "fuzz");
          inst.unmount();
        } catch (e) {
          const ok = e instanceof RangeError ||
            (e && e.constructor === Error && /^(bad BWOP header|truncated BWOP frame|unknown BWOP opcode )/.test(e.message));
          assert.equal(ok, true, `BWOP fuzz #${i}: unexpected error: ${e?.stack || e}`);
        }
      }
      for (let i = 0; i < 12; i++) await Promise.resolve();
      const ms = performance.now() - t0;
      assert.equal(rejections.length, 0, `BWOP fuzz produced unhandled rejections: ${rejections}`);
      assert.ok(ms < 5000, `BWOP fuzz too slow: ${ms.toFixed(1)} ms`);
    } finally {
      process.off("unhandledRejection", onRej);
      console.warn = origWarn;
      globalThis.setTimeout = origST;
      globalThis.clearTimeout = origCT;
      globalThis.document = origDoc;
      globalThis.window = origWin;
      globalThis.fetch = origFetch;
      globalThis.EventSource = origES;
      globalThis.location = origLoc;
    }
  }
}

console.log("ok: test-v4.mjs (52/52 groups passed)");
