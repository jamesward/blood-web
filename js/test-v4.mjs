// Fast zero-dependency unit tests for the blood-web v4 JS runtime (blood-net.js, blood-core.js).
import assert from "node:assert/strict";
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
  const mkValuePatch = (val) => {
    u8(10); u32(3); v32(0); v32(5); v32(5); v32(val.length);
    return mkPatch(2, 1, new Uint8Array(bytes.splice(0)), `value${val}`);
  };
  const valuePatch = mkValuePatch("NIHON");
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
    nextReply = valuePatch;
    fire("compositionend");
    assert.equal(inp.value, "NIHON");
    assert.deepEqual(take(), [both("nihon", false)[0], both("NIHON", false)[1]]);
    fire("input", trailing);
    assert.deepEqual(take(), []);

    // A value write during composition waits for compositionend, when WASM may see no change and send no patch.
    const composeHeld = () => {
      fire("compositionstart");
      inp.value = "nihon";
      nextReply = valuePatch;
      fire("input", { isComposing: true, inputType: "insertCompositionText" });
      assert.equal(inp.value, "nihon");
      take();
    };
    composeHeld();
    fire("compositionend");
    assert.equal(inp.value, "NIHON");
    assert.deepEqual(take(), both("nihon", false));
    fire("input", trailing);
    assert.deepEqual(take(), []);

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
    const userAgent = rStr();
    const touchPoints = dv.getUint32(p, true); p += 4;
    return { name, reduced, nowMs, dark, path, query, hash, seedHi, seedLo, userAgent, touchPoints };
  };
  const origNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Mozilla/5.0 (iPad)", maxTouchPoints: 5 }, configurable: true });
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
    assert.equal(o1.userAgent, "Mozilla/5.0 (iPad)");
    assert.equal(o1.touchPoints, 5);
    i1.unmount();
    i2.unmount();
  } finally {
    globalThis.window = origWin;
    globalThis.location = origLoc;
    if (origNav) Object.defineProperty(globalThis, "navigator", origNav);
    else delete globalThis.navigator;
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

    // Interact starts once, keeps focusin/click capture while booting, and removes all 3 on settle.
    assert.equal(rInt.listeners.size, 3);
    rInt.listeners.get("focusin")();
    assert.equal(rInt.listeners.has("pointerenter"), false);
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

  for (const tok of ["integer_overflow", "bw:trace", "hmr-swap"]) {
    assert.equal(prodCode.includes(tok), false, `prod bundle must strip ${tok}`);
    assert.equal(pureCode.includes(tok), false, `slots-pure bundle must strip ${tok}`);
  }
  assert.equal(prodCode.includes("./blood-motion.min.js"), true);
  assert.equal(prodCode.includes("./blood-net.min.js"), true);
  assert.equal(prodCode.includes("__bwReplayed"), true, "prod bundle must keep interact replay");
  for (const tok of ["blood-motion", "blood-net", "canvas2d", "sendFetch", "createMotion", "createNet", "__bwReplayed"]) {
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

// 24. blood-tap.js sets and clears data-bw-copied="1" on copy buttons.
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
  globalThis.document = {
    createElement: (tag) => ({ nodeType: 1, tagName: tag.toUpperCase(), parentNode: null, childNodes: [] }),
    createTextNode: (s) => mkText(s, withAppend),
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

    // Prefix growth preserves selection via appendData.
    tn.selection = [0, 5];
    step("hello world", 3);
    assert.equal(tn.nodeValue, "hello world");
    assert.deepEqual(tn.appends, [" world"]);
    assert.deepEqual(tn.sets, ["hello"]);
    assert.deepEqual(tn.selection, [0, 5]);

    // Identical text is a no-op.
    step("hello world", 4);
    assert.deepEqual(tn.appends, [" world"]);
    assert.deepEqual(tn.sets, ["hello"]);

    // Shrink and replace fall back to nodeValue setter.
    step("hello", 5);
    step("bye", 6);
    assert.equal(tn.nodeValue, "bye");
    assert.deepEqual(tn.sets, ["hello", "hello", "bye"]);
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
    const extra = [];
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
          assert.equal(plen, 16);
          seen.push(inp[18 + 9]);
          // Then pointerId (u32), buttons and the modifier keys.
          extra.push([dv.getUint32(18 + 10, true), inp[18 + 14], inp[18 + 15]]);
        }
        return new Uint8Array(0);
      },
    }, 1, "ptr");
    const pad = root.childNodes[0];
    const fire = root.listeners.get("pointerdown");
    for (const pt of ["mouse", undefined, "touch", "pen", "", "stylus-x"]) {
      fire({ target: pad, button: 0, clientX: 1, clientY: 2, pointerType: pt });
    }
    assert.deepEqual(seen, [0, 0, 1, 2, 3, 3]);
    fire({ target: pad, button: 0, buttons: 3, pointerId: 7, shiftKey: true, metaKey: true, clientX: 1, clientY: 2, pointerType: "pen" });
    assert.deepEqual(extra.at(-1), [7, 3, 9]);
    inst.unmount();
  } finally {
    if (origDoc === undefined) delete globalThis.document;
    else globalThis.document = origDoc;
  }
}

// 28. blood-net: Web Workers start, post bytes, answer with their bytes and Blobs, and stop.
{
  const origWorker = globalThis.Worker;
  const made = [];
  globalThis.Worker = class {
    constructor(url) { this.url = url; this.posted = []; made.push(this); }
    postMessage(msg, transfer) { this.posted.push([msg, transfer]); }
    terminate() { this.terminated = true; }
  };
  const heard = [];
  const net = createNet({
    isMounted: () => true,
    isCurrentGen: () => true,
    sendWorker: (id, json, bytes) => heard.push([id, json, Array.from(bytes)]),
  }, () => {});
  try {
    net.startWorker(5n, "/slicer.js");
    assert.equal(made[0].url, "/slicer.js");
    net.postWorker(5n, "file", '{"plate":0}', new Uint8Array([1, 2, 3]));
    const [msg, transfer] = made[0].posted[0];
    assert.equal(msg.plate, 0);
    assert.deepEqual(Array.from(new Uint8Array(msg.file)), [1, 2, 3]);
    assert.equal(transfer[0], msg.file);
    net.postWorker(5n, "", "{}", new Uint8Array(0));
    assert.deepEqual(made[0].posted[1], [{}, undefined]);
    made[0].onmessage({ data: { segments: new Uint8Array([7, 9]), more: [new ArrayBuffer(1)], file: new Blob(["abc"]) } });
    const [id, json, bytes] = heard[0];
    const got = JSON.parse(json);
    assert.equal(id, 5n);
    assert.deepEqual(got.segments, { at: 0, len: 2 });
    assert.deepEqual(got.more, [{ at: 2, len: 1 }]);
    assert.equal(got.file.size, 3);
    assert.ok(got.file.url.startsWith("blob:"));
    URL.revokeObjectURL(got.file.url);
    assert.deepEqual(bytes, [7, 9, 0]);
    let prevented = false;
    made[0].onerror({ message: "boom", preventDefault: () => { prevented = true; } });
    assert.ok(prevented);
    assert.equal(JSON.parse(heard[1][1]).error, "boom");
    // The same id replaces its worker; the old one's late messages are dropped.
    net.startWorker(5n, "/slicer2.js");
    assert.ok(made[0].terminated);
    made[0].onmessage({ data: { late: true } });
    assert.equal(heard.length, 2);
    // HMR that keeps the state keeps workers; stopAll ends them.
    net.stopSubs();
    assert.ok(!made[1].terminated);
    net.stopWorker(6n);
    net.stopAll();
    assert.ok(made[1].terminated);
    net.postWorker(5n, "", "{}", new Uint8Array(0));
    assert.equal(made[1].posted.length, 0);
  } finally {
    if (origWorker === undefined) delete globalThis.Worker;
    else globalThis.Worker = origWorker;
  }
}

// 29. blood-core: OP_CREATE_EL_NS (46) SVG/MathML namespaces, SVGAnimatedString className, and SVG adoption.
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

// 30. blood-core: wheel payloads, pointer capture, Cmds.prevent_default while the event is
// dispatched, the title, and the GPU context; blood-net: media, storage, frames and layouts.
{
  const origDoc = globalThis.document, origWin = globalThis.window, origLs = globalThis.localStorage;
  const origRaf = globalThis.requestAnimationFrame, origCaf = globalThis.cancelAnimationFrame;
  const te = new TextEncoder();
  const frameOf = (ops, strs = "") => {
    const sb = te.encode(strs);
    const f = new Uint8Array(24 + ops.length + sb.length);
    const dv = new DataView(f.buffer);
    dv.setUint32(0, 0x504f5742, true); dv.setUint16(4, 4, true); dv.setUint16(6, 1, true);
    dv.setUint32(8, 1, true); dv.setUint32(12, ops.count, true);
    dv.setUint32(16, ops.length, true); dv.setUint32(20, sb.length, true);
    f.set(ops, 24); f.set(sb, 24 + ops.length);
    return f;
  };
  const withCount = (bytes, count) => Object.assign(Uint8Array.from(bytes), { count });
  globalThis.document = {
    title: "",
    createElement: (tag) => ({ nodeType: 1, tagName: tag.toUpperCase(), parentNode: null, childNodes: [] }),
  };
  try {
    const sb = "div";
    const mount = withCount([
      1, 1, 0, 0, 0, 0, 3, 8, 0, 0, 0, 0, 0, 0, 0, // CREATE_EL 1 "div", key 8
      12, 1, 0, 0, 0, 2, 0, 2, 4, 9, 0, 0, 0, 0, 0, 0, 0, 40, 0, 8, 0, 0, 0, 0, 0, 0, 0, // pointerdown (capture), wheel
      4, 0, 0, 0, 0, 1, 0, 0, 0, // APPEND 0 1
    ], 3);
    // The wheel's answer: CMD_PREVENT, CMD_TITLE "T", and CMD_STYLE of key 8 (the div): "color" "red".
    const answer = frameOf(withCount([64, 66, 0, 1, 74, 8, 0, 0, 0, 0, 0, 0, 0, 1, 5, 6, 3], 3), "Tcolorred");
    // The pointer's answer: CMD_CAP gpu "#v" with no bytes, whose canvas loses its context.
    const gpuAnswer = frameOf(withCount([38, 2, 0, 2, 0, 0], 1), "#v");
    const payloads = [];
    let lost = null;
    const root = {
      childNodes: [], listeners: new Map(),
      appendChild(c) { c.parentNode = this; this.childNodes.push(c); },
      setAttribute() {}, removeAttribute() {},
      addEventListener(k, fn) { this.listeners.set(k, fn); }, removeEventListener(k) { this.listeners.delete(k); },
    };
    const inst = mountIsland(root, {
      wasmBytes: 0,
      call(op, _id, inp) {
        if (op === 3) return frameOf(mount, sb);
        if (op === 2 && inp[0] === 1) {
          payloads.push(inp.slice(18));
          return inp[5] === 40 ? answer : gpuAnswer;
        }
        if (op === 2 && inp[0] === 36) lost = inp.at(-1);
        return new Uint8Array(0);
      },
    }, 1, "browser");
    const pad = root.childNodes[0];
    const styled = [];
    pad.style = { setProperty: (k, v) => styled.push(k, v), removeProperty() {} };
    globalThis.window = { __bw_caps: { gpu: (_el, _data, onContext) => onContext?.(true) } };
    root.querySelector = () => pad;
    let captured = null;
    pad.setPointerCapture = (id) => { captured = id; };
    root.listeners.get("pointerdown")({ target: pad, button: 0, pointerId: 4, clientX: 1, clientY: 2, pointerType: "mouse" });
    assert.equal(captured, 4);
    let prevented = false;
    root.listeners.get("wheel")({ target: pad, deltaX: 0, deltaY: -3, deltaMode: 1, clientX: 5, clientY: 6, ctrlKey: true, preventDefault() { prevented = true; } });
    assert.ok(prevented, "CMD_PREVENT cancels the event being dispatched");
    assert.equal(document.title, "T");
    assert.deepEqual(styled, ["color", "red"]);
    const w = payloads.at(-1), wdv = new DataView(w.buffer, w.byteOffset, w.byteLength);
    assert.equal(w.byteLength, 18);
    assert.deepEqual([wdv.getFloat32(4, true), w[8], wdv.getFloat32(9, true), wdv.getFloat32(13, true), w[17]], [-3, 1, 5, 6, 2]);
    // The GPU's context callback reaches the island as IN_GPU_CONTEXT.
    assert.equal(lost, 1);
    inst.unmount();
  } finally {
    globalThis.document = origDoc;
    globalThis.window = origWin;
  }

  // blood-net: media queries, localStorage, frames and layouts.
  const sent = [];
  const listeners = new Map();
  const mqls = new Map();
  globalThis.window = {
    innerWidth: 800, innerHeight: 600, devicePixelRatio: 2,
    matchMedia(q) {
      const m = { matches: q.includes("dark"), fns: [], addEventListener(_k, fn) { this.fns.push(fn); }, removeEventListener(_k, fn) { this.fns = this.fns.filter((f) => f !== fn); } };
      mqls.set(q, m);
      return m;
    },
    addEventListener(k, fn) { listeners.set(k, [...(listeners.get(k) || []), fn]); },
    removeEventListener(k, fn) { listeners.set(k, (listeners.get(k) || []).filter((f) => f !== fn)); },
  };
  const store = new Map([["kept", "{\"a\":1}"]]);
  globalThis.localStorage = { getItem: (k) => store.get(k) ?? null };
  const rafs = [];
  globalThis.requestAnimationFrame = (fn) => { rafs.push(fn); return rafs.length; };
  globalThis.cancelAnimationFrame = (id) => { rafs[id - 1] = null; };
  const box = { getBoundingClientRect: () => ({ left: 10, top: 20, width: 300, height: 200 }) };
  const net = createNet({
    isMounted: () => true, isCurrentGen: () => true,
    nodeByKey: (k) => (k === 5n ? box : null),
    sendBrowser: (kind, key, inner) => sent.push([kind, key, Array.from(inner)]),
  }, () => {});
  try {
    net.setMedia(["(prefers-color-scheme: dark)"], 0);
    net.setStored(["kept", "gone"], 0);
    assert.deepEqual(sent.splice(0).map(([k, key, b]) => [k, key, b[0]]), [[33, "(prefers-color-scheme: dark)", 1], [32, "kept", 1], [32, "gone", 0]]);
    mqls.get("(prefers-color-scheme: dark)").matches = false;
    mqls.get("(prefers-color-scheme: dark)").fns[0]();
    store.set("kept", "x");
    for (const fn of listeners.get("storage")) fn({ key: "kept" });
    assert.deepEqual(sent.splice(0).map(([k, key, b]) => [k, key, b[0]]), [[33, "(prefers-color-scheme: dark)", 0], [32, "kept", 1]]);
    net.setFrame(true, [5n, 6n], 0);
    rafs.shift()();
    const [kind, , layout] = sent.pop();
    const ldv = new DataView(Uint8Array.from(layout).buffer);
    assert.equal(kind, 34);
    assert.deepEqual([ldv.getFloat32(0, true), ldv.getFloat32(4, true), ldv.getFloat32(8, true), ldv.getUint16(12, true)], [800, 600, 2, 2]);
    assert.deepEqual([ldv.getBigUint64(14, true), ldv.getFloat32(22, true), ldv.getFloat32(34, true)], [5n, 10, 200]);
    assert.equal(rafs.filter(Boolean).length, 1, "a frame asks for the next");
    net.setFrame(false, [], 0);
    assert.equal(rafs.filter(Boolean).length, 0);
    net.setLayout(true, [5n], 0);
    rafs.pop()();
    assert.equal(sent.pop()[0], 35);
    for (const fn of listeners.get("resize")) fn();
    for (const fn of listeners.get("resize")) fn();
    assert.equal(rafs.filter(Boolean).length, 1, "resizes wait for one frame");
    net.stopSubs();
    assert.equal((listeners.get("resize") || []).length + (listeners.get("storage") || []).length, 0);
    assert.equal(mqls.get("(prefers-color-scheme: dark)").fns.length, 0);
  } finally {
    globalThis.window = origWin;
    if (origLs === undefined) delete globalThis.localStorage; else globalThis.localStorage = origLs;
    if (origRaf === undefined) delete globalThis.requestAnimationFrame; else globalThis.requestAnimationFrame = origRaf;
    if (origCaf === undefined) delete globalThis.cancelAnimationFrame; else globalThis.cancelAnimationFrame = origCaf;
  }
}

console.log("ok: test-v4.mjs (30/30 groups passed)");
