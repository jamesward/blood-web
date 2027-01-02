// blood-core.js — BWOP v4 microkernel, zero-create SSR adoption, delegated events,
// lazy motion/net chunks, and atomic HMR swap.

// Build-time feature flags (all true when imported unbundled; folded by scripts/build-js.mjs).
const BW_DEV = true;
const BW_VDOM = true;
const BW_EXT = true;

const MAGIC = 0x504f5742; // "BWOP"
const td = new TextDecoder("utf-8", { ignoreBOM: true });
const te = new TextEncoder();
const EMPTY = new Uint8Array(0);
const LOAD_CTRL_RE = BW_EXT ? /[\x00-\x1f\x7f]/ : null;
const LOAD_SCHEME_RE = BW_EXT ? /^([^/?#]*):/ : null;

// Mirrors pkg/web/safe.blood is_safe_load_url: http(s) or non-protocol-relative URLs, no ASCII controls.
const isSafeLoadUrl = BW_EXT ? (raw) => {
  if (typeof raw !== "string" || LOAD_CTRL_RE.test(raw)) return false;
  const s = raw.trim();
  if (!s || s[0] === "\\") return false;
  if (s[0] === "/") return s.length < 2 || (s[1] !== "/" && s[1] !== "\\");
  if (s[0] === "#" || s[0] === "?" || s[0] === ".") return true;
  const m = LOAD_SCHEME_RE.exec(s);
  if (!m) return true;
  const sc = m[1].toLowerCase();
  return sc === "https" || sc === "http";
} : null;

const ABI_INIT = 0, ABI_OPEN = 1, ABI_EVENT = 2, ABI_COMMIT = 3, ABI_FRAME = 4, ABI_LAYOUT = 5,
  ABI_ADOPT = 6, ABI_SNAPSHOT = 7, ABI_RESTORE = 8, ABI_CLOSE = 9, ABI_READ = 10;

const EV_NAMES = BW_EXT ? {
  1: "click", 2: "pointerdown", 3: "pointermove", 4: "pointerup", 5: "pointercancel",
  6: "pointerover", 7: "pointerout", 8: "lostpointercapture",
  10: "keydown", 11: "keyup", 12: "input", 13: "change",
  14: "focusin", 15: "focusout", 36: "submit", 37: "dblclick",
  38: "close", 39: "toggle", 40: "scroll", 41: "contextmenu", 42: "load", 43: "error",
  64: "wheel", // the fork's
} : BW_VDOM ? {
  1: "click", 2: "pointerdown", 3: "pointermove", 4: "pointerup", 5: "pointercancel",
  6: "pointerover", 7: "pointerout",
  10: "keydown", 11: "keyup", 12: "input", 13: "change",
  14: "focusin", 15: "focusout", 36: "submit", 37: "dblclick",
} : {
  1: "click", 10: "keydown", 11: "keyup", 12: "input", 13: "change",
  14: "focusin", 15: "focusout", 36: "submit", 37: "dblclick",
};

const TRAP_NAMES = [
  "", "integer_overflow", "division_by_zero", "shift_out_of_bounds", "bounds_check",
  "requires_violation", "ensures_violation", "arena_out_of_memory", "step_budget_exceeded",
  "assertion_failed", "utf8_boundary", "heap_budget_exceeded",
];

let motionMod = null;
let netMod = null;
let hostMod = null;

const mkModLoader = BW_EXT ? (imp, set) => {
  let p = null;
  return () => p || (p = imp().then(set, (e) => { p = null; throw e; }));
} : null;
const loadMotionMod = BW_EXT ? mkModLoader(() => import("./blood-motion.js"), (m) => (motionMod = m)) : null;
const loadNetMod = BW_EXT ? mkModLoader(() => import("./blood-net.js"), (m) => (netMod = m)) : null;
const loadHostMod = BW_EXT ? mkModLoader(() => import("./blood-host.js"), (m) => (hostMod = m)) : null;

/** Preloads optional runtime chunks named by a comma-separated `data-bw-feat` attribute. */
export function preloadFeatures(feat) {
  if (BW_EXT && feat) {
    const ps = [];
    if (feat.includes("motion")) ps.push(loadMotionMod());
    if (feat.includes("net")) ps.push(loadNetMod());
    if (feat.includes("host")) ps.push(loadHostMod());
    if (ps.length) return Promise.all(ps);
  }
  return Promise.resolve();
}

export function isTracing() {
  return BW_DEV && typeof window !== "undefined" && !!window.__bwTrace;
}

export function emitTrace(kind, detail) {
  if (!BW_DEV || !isTracing()) return;
  const payload = typeof detail === "function" ? detail() : detail;
  window.dispatchEvent(new CustomEvent("bw:trace", { detail: { kind, ts: Date.now(), ...payload } }));
}

export function hexToBytes(hex) {
  if (!hex || hex.length % 2 !== 0) return EMPTY;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

class Writer {
  constructor(cap = 128) { this.buf = new Uint8Array(cap); this.dv = new DataView(this.buf.buffer); this.p = 0; }
  grow(n) {
    if (this.p + n <= this.buf.length) return;
    let c = this.buf.length * 2;
    while (c < this.p + n) c *= 2;
    const nb = new Uint8Array(c);
    nb.set(this.buf.subarray(0, this.p));
    this.buf = nb;
    this.dv = new DataView(nb.buffer);
  }
  u8(v) { this.grow(1); this.buf[this.p++] = v & 255; return this; }
  u32(v) { this.grow(4); this.dv.setUint32(this.p, v >>> 0, true); this.p += 4; return this; }
  u64(v) { this.grow(8); this.dv.setBigUint64(this.p, typeof v === "bigint" ? v : BigInt(v), true); this.p += 8; return this; }
  f32(v) { this.grow(4); this.dv.setFloat32(this.p, v, true); this.p += 4; return this; }
  bytes(b) { this.u32(b.byteLength); this.grow(b.byteLength); this.buf.set(b, this.p); this.p += b.byteLength; return this; }
  str(s) { return this.bytes(te.encode(s)); }
  done() { return this.buf.subarray(0, this.p); }
}
if (BW_EXT) Writer.prototype.u16 = function (v) { this.grow(2); this.dv.setUint16(this.p, v, true); this.p += 2; return this; };

function writeEnv(w) {
  const now = BigInt(Math.trunc(Date.now()));
  const dark = typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? (window.matchMedia("(prefers-color-scheme: dark)").matches ? 1 : 0)
    : 1;
  const loc = typeof location !== "undefined" ? location : null;
  const seed = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(seed);
  }
  const sdv = new DataView(seed.buffer);
  return w.u64(now).u8(dark)
    .str(loc?.pathname || "/")
    .str(loc?.search || "")
    .str(loc?.hash || "")
    .u64(sdv.getBigUint64(0, true))
    .u64(sdv.getBigUint64(8, true))
    // The fork's: what the browser is, and its time zone.
    .str(typeof navigator !== "undefined" ? String(navigator.userAgent || "") : "")
    .u32(typeof navigator !== "undefined" ? (navigator.maxTouchPoints >>> 0) : 0)
    .u32(new Date().getTimezoneOffset() | 0);
}

const FORM_VAL_RE = /^(INPUT|TEXTAREA|SELECT|OPTION)$/i;
const CAP_NAMES = ["", "canvas2d", "gpu", "audio"];

class Reader {
  constructor(u8, strs, bins) {
    if (BW_DEV) this.u8a = u8;
    this.dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    this.p = 0;
    this.strs = strs;
    if (BW_DEV || BW_EXT) this.bins = bins;
  }
  u8() { return this.dv.getUint8(this.p++); }
  u32() { const v = this.dv.getUint32(this.p, true); this.p += 4; return v; }
  v32() {
    let v = 0, sh = 0, b;
    do { b = this.u8(); if (sh > 21 && b > 15) throw new RangeError(); v |= (b & 127) << sh; sh += 7; } while (b >= 128);
    return v >>> 0;
  }
  str() {
    if (BW_DEV && this.strs == null) return td.decode(this.bytes());
    const off = this.v32(), n = this.v32();
    return n === 0 ? "" : this.strs.slice(off, off + n);
  }
}
if (BW_VDOM || BW_EXT) {
  Object.assign(Reader.prototype, {
    u16() { const v = this.dv.getUint16(this.p, true); this.p += 2; return v; },
    u64() { const v = this.dv.getBigUint64(this.p, true); this.p += 8; return v; },
  });
}
if (BW_EXT) Reader.prototype.f32 = function () { const v = this.dv.getFloat32(this.p, true); this.p += 4; return v; };
if (BW_DEV || BW_EXT) Reader.prototype.bytes = function () {
  if (BW_DEV && this.bins == null) {
    const n = this.u32(); const s = this.u8a.subarray(this.p, this.p + n); this.p += n; return s;
  }
  const off = this.v32(), n = this.v32();
  return n === 0 ? EMPTY : this.bins.subarray(off, off + n);
};

export async function loadWasmInstance(url, opts = {}) {
  const init = BW_DEV && opts.noStore ? { cache: "no-store" } : undefined;
  const resp = await (BW_DEV ? fetch(url, init) : fetch(url));
  if (!resp.ok) throw new Error(`WASM fetch failed: HTTP ${resp.status} (${url})`);
  const ct = resp.headers?.get?.("content-type") || "";
  let wasmBytes = BW_DEV ? (Number(resp.headers?.get?.("content-length")) || 0) : 0;
  let mod;
  if (typeof WebAssembly.compileStreaming === "function" && ct.includes("application/wasm")) {
    try {
      mod = await WebAssembly.compileStreaming(resp);
    } catch {
      const retry = await (BW_DEV ? fetch(url, init) : fetch(url));
      const bytes = await retry.arrayBuffer();
      if (BW_DEV) wasmBytes = bytes.byteLength;
      mod = await WebAssembly.compile(bytes);
    }
  } else {
    const bytes = await resp.arrayBuffer();
    if (BW_DEV) wasmBytes = bytes.byteLength;
    mod = await WebAssembly.compile(bytes);
  }
  const imports = WebAssembly.Module.imports(mod);
  if (imports.length !== 0) {
    throw new Error(`blood-web: expected 0 WASM imports, got ${imports.length}`);
  }
  const inst = await WebAssembly.instantiate(mod, {});
  const ex = inst.exports;
  if (typeof ex.__wasm_call_ctors === "function") ex.__wasm_call_ctors();
  if (typeof ex.bw_call !== "function") throw new Error("blood-web: missing bw_call export");
  return BW_DEV ? createRuntime(ex, wasmBytes) : createRuntime(ex);
}

export function createRuntime(ex, wasmBytes = 0) {
  let retired = false;
  let inCap = 1024;
  let inPtr = 0;
  let outCap = 16384;
  let outPtr = 0;

  function retiredError(label) {
    return new Error(BW_DEV
      ? `blood-web: WASM instance retired after trap [${label}]`
      : "blood-web: WASM instance retired after trap");
  }

  function guard(label, fn) {
    if (retired) throw retiredError(label);
    try {
      return fn();
    } catch (err) {
      retired = true;
      if (BW_DEV && typeof ex.__blood_last_trap_ptr === "function" && ex.memory) {
        let ptr = 0;
        try { ptr = ex.__blood_last_trap_ptr() >>> 0; } catch {}
        const buf = ex.memory.buffer;
        if (ptr && ptr + 16 <= buf.byteLength) {
          const dv = new DataView(buf, ptr, 16);
          const kind = dv.getUint32(0, true);
          const exprId = dv.getInt32(4, true);
          const name = kind === 255 ? "unhandled_fail" : (TRAP_NAMES[kind] || `trap_${kind}`);
          throw new Error(`WASM trap [${label}] ${name} (expr=${exprId})`, { cause: err });
        }
      }
      throw err;
    }
  }

  const alloc = (n) => guard(BW_DEV && "ALLOC", () => ex.blood_alloc(n, 16) >>> 0);
  const freeBuf = (p, n) => guard(BW_DEV && "FREE", () => ex.blood_free(p, n));
  inPtr = alloc(inCap);
  outPtr = alloc(outCap);

  function ensureIn(n) {
    if (n <= inCap) return;
    if (inPtr) { const p = inPtr; inPtr = 0; freeBuf(p, inCap); }
    inPtr = alloc(inCap = Math.max(n, inCap * 2));
  }

  function ensureOut(n) {
    if (n <= outCap) return;
    if (outPtr) { const p = outPtr; outPtr = 0; freeBuf(p, outCap); }
    outPtr = alloc(outCap = Math.max(n, outCap * 2));
  }

  const initHandle = () => guard(BW_DEV && "INIT", () => ex.bw_call(ABI_INIT, 0n, 0, 0, 0, 0, 0));
  // `dispatch_bare` and `web.slots.dispatch` keep one island per handle, so each open island owns
  // its own; closed islands return theirs to `free` for the next OPEN.
  const free = [initHandle()];
  const handles = new Map(); // islandId -> handle

  function call(op, arg, input = EMPTY, label, copy) {
    if (BW_DEV && label === undefined) label = `op_${op}`;
    if (retired) throw retiredError(label);
    let h = handles.get(arg);
    if (h === undefined) {
      if (op === ABI_OPEN || (BW_DEV && op === ABI_RESTORE)) handles.set(arg, h = free.pop() ?? initHandle());
      else h = 0n; // Not open: Wasm ignores the null handle and returns 0.
    }
    ensureIn(input.byteLength);
    if (input.byteLength > 0) new Uint8Array(ex.memory.buffer, inPtr, input.byteLength).set(input);
    let need = Number(guard(label, () => ex.bw_call(op, h, arg, inPtr, input.byteLength, outPtr, outCap)));
    if (need > outCap) {
      ensureOut(need);
      need = Number(guard(BW_DEV && "READ", () => ex.bw_call(ABI_READ, h, arg, 0, 0, outPtr, outCap)));
    }
    if (op === ABI_CLOSE && handles.delete(arg)) free.push(h);
    if (need === 0) return EMPTY;
    const view = new Uint8Array(ex.memory.buffer, outPtr, need);
    return BW_DEV && copy ? view.slice() : view;
  }

  return BW_DEV
    ? { ex, wasmBytes, call, get retired() { return retired; } }
    : { ex, call, get retired() { return retired; } };
}

export function mountIsland(root, runtime, islandId, partName, propBytes = EMPTY) {
  let rt = runtime;
  let gen = 1;
  let epoch = 1;
  let nodes = [root];
  root.__bh = 0;
  const keys = (BW_VDOM || BW_EXT) ? new Map() : null; // BigInt -> Node
  const assignSeq = BW_VDOM ? function assignSeq(node, did) {
    nodes[did] = node;
    node.__bh = did++;
    let ch = node.firstChild;
    while (ch) {
      did = assignSeq(ch, did);
      ch = ch.nextSibling;
    }
    return did;
  } : null;
  const trackNode = BW_VDOM ? (h, node) => {
    nodes[h] = node;
    node.__bh = h;
  } : null;
  const setKey = BW_VDOM ? (node, keyId) => {
    if (keyId && keyId !== 0n) {
      const old = node.__bkey;
      if (old !== undefined && old !== keyId && keys.get(old) === node) keys.delete(old);
      keys.set(keyId, node);
      node.__bkey = keyId;
    }
  } : null;
  const templates = new Map(); // tplId -> { proto, steps, refs, leaf }
  const attached = new Map(); // evCode -> [name, fn]

  function bindOne(el, evCode, flags, id) {
    const bl = el.__bl;
    if (bl) {
      for (let i = 0; i < bl.length; i += 3) {
        if (bl[i] === evCode) { bl[i + 1] = flags; bl[i + 2] = id; return; }
      }
      bl.push(evCode, flags, id);
    } else if (el.__bk === undefined || el.__bk === evCode) {
      el.__bk = evCode; el.__bf = flags; el.__bs = id;
    } else {
      el.__bl = [el.__bk, el.__bf, el.__bs, evCode, flags, id];
      el.__bk = undefined; el.__bf = 0; el.__bs = undefined;
    }
  }
  let compAttached = false;
  let onCompStart = null;
  let onCompEnd = null;

  function dropSubtree(el) {
    if (!el) return;
    const span = el.__bspan;
    if (span !== undefined) {
      const b = el.__bh;
      if (b !== undefined && nodes[b] === el) {
        const end = b + span;
        for (let i = b; i <= end; i++) {
          if (BW_EXT && motion && nodes[i]) motion.drop(nodes[i]);
          nodes[i] = undefined;
        }
        el.__bh = undefined;
      } else if (BW_EXT && motion) {
        motion.drop(el);
      }
      if (BW_VDOM || BW_EXT) {
        const k = el.__bkey;
        if (k !== undefined && keys.get(k) === el) keys.delete(k);
      }
      return;
    }
    let ch = el.firstChild;
    while (ch) {
      dropSubtree(ch);
      ch = ch.nextSibling;
    }
    const h = el.__bh;
    if (h !== undefined && nodes[h] === el) {
      nodes[h] = undefined;
      el.__bh = undefined;
    }
    if (BW_VDOM || BW_EXT) {
      const k = el.__bkey;
      if (k !== undefined && keys.get(k) === el) keys.delete(k);
    }
    if (BW_EXT && motion) motion.drop(el);
  }

  const reduced = (BW_VDOM || BW_EXT) && typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ? 1 : 0;

  function writeKeyPayload(w, e) {
    const composing = !!(e.isComposing || e.keyCode === 229);
    const m = (e.shiftKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.altKey ? 4 : 0)
      | (e.metaKey ? 8 : 0) | (composing ? 16 : 0) | (e.repeat ? 32 : 0);
    w.str(e.key || "").u8(m);
  }

  function writeDomPayload(w, evCode, e, el, rect) {
    if ((BW_VDOM ? evCode >= 1 && evCode <= 7 : evCode === 1) || evCode === 37 || (BW_EXT && (evCode === 8 || evCode === 41))) {
      const pt = e.pointerType;
      const pk = pt === "touch" ? 1 : pt === "pen" ? 2 : pt === "mouse" || pt === undefined ? 0 : 3;
      if (!BW_EXT) { w.u8(e.button || 0).f32(e.clientX || 0).f32(e.clientY || 0).u8(pk); return; }
      const cx = e.clientX || 0, cy = e.clientY || 0;
      const mods = (e.shiftKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.altKey ? 4 : 0) | (e.metaKey ? 8 : 0)
        | (e.target === el ? 16 : 0);
      const rc = rect !== undefined ? rect : el?.getBoundingClientRect?.();
      w.u8(e.button || 0).f32(cx).f32(cy).u8(pk)
        .u16(e.buttons || 0).u32(e.pointerId | 0).u8(mods)
        .f32(rc ? cx - rc.left : 0).f32(rc ? cy - rc.top : 0)
        .f32(rc ? rc.width : 0).f32(rc ? rc.height : 0);
    } else if (evCode === 10 || evCode === 11) {
      writeKeyPayload(w, e);
    } else if (evCode === 12 || evCode === 13) {
      // The edited control, which is not `el` when the handler sits on an ancestor.
      const t = e.target || el;
      const composing = !!(e.isComposing || t._bwComposing);
      w.str(String(t.value ?? "")).u8(t.checked ? 1 : 0).u8(composing ? 1 : 0);
    } else if (evCode === 36) {
      const fd = new FormData(el, e.submitter || undefined);
      const params = new URLSearchParams();
      for (const [k, v] of fd.entries()) {
        if (typeof v === "string") params.append(k, v);
      }
      // Rewind over the reserved u32 length slot so `str` writes the raw form bytes with no extra prefix.
      w.p -= 4;
      w.str(params.toString());
    } else if (BW_EXT) {
      if (evCode === 38) w.str(String(el?.returnValue ?? ""));
      else if (evCode === 39) w.u8((typeof e.newState === "string" ? e.newState === "open" : !!el?.open) ? 1 : 0);
      else if (evCode === 40) {
        w.f32(el?.scrollTop || 0).f32(el?.scrollLeft || 0)
          .f32(el?.scrollHeight || 0).f32(el?.clientHeight || 0);
      } else if (evCode === 64) { // the fork's WHEEL
        const cx = e.clientX || 0, cy = e.clientY || 0;
        const rc = rect !== undefined ? rect : el?.getBoundingClientRect?.();
        const mods = (e.shiftKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.altKey ? 4 : 0) | (e.metaKey ? 8 : 0);
        w.f32(e.deltaX || 0).f32(e.deltaY || 0).u8(e.deltaMode || 0)
          .f32(cx).f32(cy).u8(mods).f32(rc ? cx - rc.left : 0).f32(rc ? cy - rc.top : 0);
      }
    }
  }

  let activeEv = null, activeStopped = false;
  let evW = null; // Scratch Writer for dispatchDom; null while in use so reentrant events allocate fresh.
  let domEvents = 0; // DOM events sent to a handler; tells `compositionend` whether one got the text.

  function dispatchDom(evCode, name, e, el, id, rect) {
    domEvents++;
    const w = evW || new Writer(64);
    evW = null;
    w.p = 0;
    try {
      w.u8(1).u32(epoch).u8(evCode).u64(id).u32(0);
      writeDomPayload(w, evCode, e, el, rect);
      w.dv.setUint32(14, w.p - 18, true);
      const msg = w.done();
      if (BW_EXT) {
        const prevEv = activeEv, prevStop = activeStopped;
        activeEv = e; activeStopped = false;
        try {
          callEv(msg, BW_DEV && `EVENT:${name}`, BW_DEV && `event:${name}`);
          return activeStopped;
        } finally {
          activeEv = prevEv; activeStopped = prevStop;
        }
      }
      const patch = rt.call(ABI_EVENT, islandId, msg, BW_DEV && `EVENT:${name}`);
      if (patch.byteLength) applyPatch(patch, BW_DEV && `event:${name}`);
    } finally {
      if (!evW && w.buf.length <= 65536) evW = w;
    }
  }

  function fireOn(cur, evCode, name, e) {
    if (!BW_VDOM && !BW_EXT) {
      // web.slots only ever emits event flag 1 (preventDefault on submit), never stopPropagation (2).
      if (cur.__bk === evCode) {
        if (cur.__bf & 1) e.preventDefault?.();
        dispatchDom(evCode, name, e, cur, cur.__bs);
      } else {
        const bl = cur.__bl;
        if (bl) for (let i = 0; i < bl.length; i += 3) {
          if (bl[i] === evCode) {
            if (bl[i + 1] & 1) e.preventDefault?.();
            dispatchDom(evCode, name, e, cur, bl[i + 2]);
          }
        }
      }
      return;
    }
    // Delegated pointerover/pointerout: ignore internal descendant transitions so they act like pointerenter/pointerleave.
    if (BW_VDOM && (evCode === 6 || evCode === 7) && e.relatedTarget && (cur === e.relatedTarget || cur.contains?.(e.relatedTarget))) {
      return false;
    }
    let stopped = false;
    if (cur.__bk === evCode) {
      const flags = cur.__bf;
      if (BW_EXT && (flags & 4) && motion?.handles(cur, evCode)) return false;
      if (flags & 1) e.preventDefault?.();
      if (flags & 2) { e.stopPropagation?.(); stopped = true; }
      if (BW_EXT) {
        if (dispatchDom(evCode, name, e, cur, cur.__bs)) stopped = true;
      } else {
        dispatchDom(evCode, name, e, cur, cur.__bs);
      }
    } else {
      const bl = cur.__bl;
      if (bl) {
        let rc;
        for (let i = 0; i < bl.length; i += 3) {
          if (bl[i] === evCode) {
            const flags = bl[i + 1];
            if (BW_EXT && (flags & 4) && motion?.handles(cur, evCode)) continue;
            if (flags & 1) e.preventDefault?.();
            if (flags & 2) { e.stopPropagation?.(); stopped = true; }
            if (BW_EXT) {
              if (rc === undefined && (evCode <= 8 || evCode === 37 || evCode === 41)) rc = cur.getBoundingClientRect?.() || null;
              if (dispatchDom(evCode, name, e, cur, bl[i + 2], rc)) stopped = true;
            } else {
              dispatchDom(evCode, name, e, cur, bl[i + 2]);
            }
          }
        }
      }
    }
    return stopped;
  }

  function bubble(evCode, name, e, target) {
    let cur = target;
    const stopAt = root.parentNode;
    while (cur && cur !== stopAt) {
      const h = cur.__bh;
      if (h !== undefined && nodes[h] === cur) {
        if (BW_VDOM || BW_EXT) {
          if (fireOn(cur, evCode, name, e)) return;
        } else {
          fireOn(cur, evCode, name, e);
        }
      }
      if (cur === root) return;
      cur = cur.parentNode;
    }
  }

  // Firefox repeats the committed text in one more `input` after `compositionend`, which already sent it.
  function isRepeatedCommit(e) {
    const t = e.target;
    if (!t) return false;
    if (e._bwRepeat) return true;
    const committed = t._bwCommitted ?? null;
    t._bwCommitted = null;
    if (committed === null || e.isComposing || t._bwComposing) return false;
    if (!e.inputType?.includes("Composition") || committed !== String(t.value ?? "")) return false;
    e._bwRepeat = true; // An enclosing island's root sees the same event next.
    return true;
  }

  function ensureDelegated(evCode) {
    if (attached.has(evCode)) return;
    const name = EV_NAMES[evCode];
    if (!name) return;
    const cap = BW_EXT && (evCode === 38 || evCode === 39 || evCode === 40 || evCode === 42 || evCode === 43);
    const fn = (e) => {
      if (evCode === 12 && isRepeatedCommit(e)) return;
      if (BW_EXT && cap) {
        const t = e.target;
        if (t && t.__bh !== undefined && nodes[t.__bh] === t) fireOn(t, evCode, name, e);
        return;
      }
      bubble(evCode, name, e, e.target);
    };
    if (BW_EXT && cap) {
      root.addEventListener(name, fn, true);
      attached.set(evCode, [name, fn, true]);
    } else {
      root.addEventListener(name, fn);
      attached.set(evCode, [name, fn]);
    }
    if (evCode === 12 && !compAttached) {
      compAttached = true;
      onCompStart = (e) => {
        if (!e.target) return;
        e.target._bwComposing = true;
        e.target._bwCommitted = null;
        e.target._bwHeld = null;
      };
      onCompEnd = (e) => {
        const el = e.target;
        if (!el) return;
        el._bwComposing = false;
        const sent = domEvents, drawn = epoch;
        bubble(12, "input", (BW_VDOM || BW_EXT)
          ? { target: el, isComposing: false, stopPropagation: () => e.stopPropagation?.() }
          : { target: el, isComposing: false }, el);
        const held = el._bwHeld ?? null;
        el._bwHeld = null;
        // Every draw raises `epoch`. A handler that took the text without one (`skip_draw`) has newer state than `held`.
        const stale = domEvents !== sent && epoch === drawn;
        if (held !== null && !stale && el.value !== held) el.value = held;
        // Read after dispatch, so a value the app wrote back still counts as the committed one.
        el._bwCommitted = String(el.value ?? "");
      };
      root.addEventListener("compositionstart", onCompStart);
      root.addEventListener("compositionend", onCompEnd);
    }
  }

  function detachDelegated() {
    if (BW_EXT) {
      for (const [name, fn, cap] of attached.values()) {
        if (cap) root.removeEventListener(name, fn, true);
        else root.removeEventListener(name, fn);
      }
    } else {
      for (const [name, fn] of attached.values()) root.removeEventListener(name, fn);
    }
    attached.clear();
    if (compAttached) {
      root.removeEventListener("compositionstart", onCompStart);
      root.removeEventListener("compositionend", onCompEnd);
      compAttached = false;
    }
  }

  const callEv = BW_EXT ? (msg, lbl, rsn) => {
    const patch = rt.call(ABI_EVENT, islandId, msg, lbl);
    if (patch.byteLength) applyPatch(patch, rsn);
  } : null;
  const host = BW_EXT ? {
    root,
    isMounted: () => mounted,
    isCurrentGen: (g) => g === gen,
    nodeByKey: (k) => keys.get(k) || null,
    sendLayout(buf) {
      const patch = rt.call(ABI_LAYOUT, islandId, buf, BW_DEV && "LAYOUT");
      if (patch.byteLength) applyPatch(patch, BW_DEV && "layout", true);
    },
    sendFrame(buf) {
      const patch = rt.call(ABI_FRAME, islandId, buf, BW_DEV && "FRAME");
      if (!patch.byteLength) return false;
      applyPatch(patch, BW_DEV && "frame", true);
      return true;
    },
    sendFetch(reqId, ok, status, body, headers) {
      const iw = new Writer(12 + body.byteLength).u8(ok).u16(status).bytes(body);
      if (Array.isArray(headers) && headers.length > 0) {
        const n = Math.min(headers.length, 64);
        iw.u16(n);
        for (let i = 0; i < n; i++) iw.str(headers[i][0]).str(headers[i][1]);
      }
      const inner = iw.done();
      callEv(new Writer(16 + inner.byteLength).u8(2).u64(reqId).bytes(inner).done(), BW_DEV && `FETCH:${reqId}`, BW_DEV && `fetch:${reqId}`);
    },
    sendSse(key, tag, id, name, data, retry = 0) {
      const iw = new Writer(64).u8(tag);
      if (tag === 1) iw.str(id).str(name).str(data);
      else if (tag === 2) iw.u32(retry);
      else if (tag === 3) iw.u16(retry);
      const inner = iw.done();
      callEv(new Writer(16 + key.length + inner.byteLength).u8(4).str(key).bytes(inner).done(), BW_DEV && `SSE:${key}`, BW_DEV && `sse:${name || tag}`);
    },
    sendTimer(key) {
      callEv(new Writer(16 + key.length).u8(5).str(key).done(), BW_DEV && `TIMER:${key}`, BW_DEV && `timer:${key}`);
    },
    sendRoute(path) {
      callEv(new Writer(16 + path.length).u8(6).str(path).done(), BW_DEV && "ROUTE", BW_DEV && "route");
    },
    sendShortcut(id, e) {
      const w = new Writer(48 + id.length).u8(8).str(id);
      const lp = w.p;
      writeKeyPayload(w.u32(0), e);
      w.dv.setUint32(lp, w.p - lp - 4, true);
      callEv(w.done(), BW_DEV && `SHORTCUT:${id}`, BW_DEV && `shortcut:${id}`);
    },
    sendVisible(on) {
      callEv(new Uint8Array([9, on ? 1 : 0]), BW_DEV && "VISIBLE", BW_DEV && "visible");
    },
    sendOnline(on) {
      callEv(new Uint8Array([10, on ? 1 : 0]), BW_DEV && "ONLINE", BW_DEV && "online");
    },
    sendHost(kind, key, payload = EMPTY, ev = null) {
      const msg = new Writer(16 + key.length * 3 + payload.byteLength).u8(11).u8(kind).str(key).bytes(payload).done();
      if (ev) {
        const prevEv = activeEv, prevStop = activeStopped;
        activeEv = ev; activeStopped = false;
        try { callEv(msg, BW_DEV && `HOST:${kind}`, BW_DEV && `host:${kind}`); }
        finally { activeEv = prevEv; activeStopped = prevStop; }
        return;
      }
      callEv(msg, BW_DEV && `HOST:${kind}`, BW_DEV && `host:${kind}`);
    },
  } : null;

  const mkLazy = BW_EXT ? (load, get, getMod, make, name) => {
    const s = (curGen, fn) => {
      if (!s.l) {
        const cur = get() || (getMod() && make(getMod()));
        if (cur) { fn(cur); return; }
      }
      const p = load();
      if (s.l !== p) {
        s.l = p;
        s.q = [];
        p.then((m) => {
          if (s.l !== p) return;
          try {
            if (!mounted) return;
            const inst = get() || make(m);
            for (let i = 0; i < s.q.length; i++) {
              const [g, f] = s.q[i];
              if (g === gen && mounted) f(inst);
            }
          } finally {
            if (s.l === p) { s.l = null; s.q = []; }
          }
        }, (err) => {
          if (s.l !== p) return;
          s.l = null; s.q = [];
          if (BW_DEV) console.warn(`blood-web: failed to load ${name}`, err);
        });
      }
      s.q.push([curGen, fn]);
    };
    s.q = []; s.l = null;
    return s;
  } : null;

  const withMotion = BW_EXT ? mkLazy(loadMotionMod, () => motion, () => motionMod, (m) => (motion = m.createMotion(host)), BW_DEV && "motion") : null;
  const withNet = BW_EXT ? mkLazy(loadNetMod, () => net, () => netMod, (m) => (net = m.createNet(host, emitTrace)), BW_DEV && "net") : null;
  const withHost = BW_EXT ? mkLazy(loadHostMod, () => hostExt, () => hostMod, (m) => (hostExt = m.createHost(host)), BW_DEV && "host") : null;
  const capQ = BW_EXT ? new Map() : null;
  const runCap = BW_EXT ? (name, curGen, run) => {
    if (!name || typeof window === "undefined") return;
    let q = capQ.get(name);
    if (q) { q.push([curGen, run]); return; }
    const fn = window.__bw_caps?.[name];
    if (fn) { run(fn); return; }
    const raw = root.getAttribute?.("data-bw-cap-" + name)
      || globalThis.document?.querySelector?.(`meta[name="bw-cap-${name}"]`)?.getAttribute?.("content");
    let url = `./blood-${name}.min.js`;
    if (raw) {
      if (LOAD_CTRL_RE.test(raw) || !/^(\/(?![/\\])|\.\/)/.test(raw)) {
        if (BW_DEV) console.warn(`blood-web: rejected cap URL for ${name}`);
        return;
      }
      url = raw;
    }
    q = [[curGen, run]];
    capQ.set(name, q);
    import(url).then(() => {
      if (capQ.get(name) !== q) return;
      const loaded = typeof window !== "undefined" && window.__bw_caps?.[name];
      try {
        if (loaded) for (let i = 0; i < q.length; i++) {
          const [g, f] = q[i];
          if (g === gen && mounted) try { f(loaded); } catch (e) { if (BW_DEV) console.warn(`blood-web: cap ${name} failed`, e); }
        }
      } finally {
        if (capQ.get(name) === q) capQ.delete(name);
      }
    }, (err) => {
      if (capQ.get(name) === q) capQ.delete(name);
      if (BW_DEV) console.warn(`blood-web: failed to load cap ${name}`, err);
    });
  } : null;
  let mounted = true;
  let motion = BW_EXT && motionMod ? motionMod.createMotion(host) : null;
  let net = BW_EXT && netMod ? netMod.createNet(host, emitTrace) : null;
  let hostExt = BW_EXT && hostMod ? hostMod.createHost(host) : null;

  function applyPatch(bytes, reason, quiet = false, pre = null) {
    const byteLen = bytes.byteLength;
    if (byteLen < 24) {
      if (BW_VDOM && pre) for (const fn of pre) fn();
      return BW_DEV ? { ok: true, adopted: 0, created: 0, ops: 0 } : { ok: true };
    }
    const hdv = new DataView(bytes.buffer, bytes.byteOffset, 24);
    const magic = hdv.getUint32(0, true);
    const ver = hdv.getUint16(4, true);
    const flags = hdv.getUint16(6, true);
    if (magic !== MAGIC || ver !== 4 || (flags & 1) === 0) {
      throw new Error(`bad BWOP header (${magic.toString(16)} v${ver} f${flags})`);
    }
    epoch = hdv.getUint32(8, true);
    const count = hdv.getUint32(12, true);
    const opsLen = hdv.getUint32(16, true);
    const strLen = hdv.getUint32(20, true);
    const opsEnd = 24 + opsLen;
    const strEnd = opsEnd + strLen;
    if (strEnd > byteLen) throw new Error("truncated BWOP frame");
    const pushCmd = BW_EXT ? (fn) => { (postCmds || (postCmds = [])).push(fn); } : 0;
    const pushNet = BW_EXT ? (fn, cond = 1) => { if (cond || net || withNet.l || r.net || pre) { r.net = 1; pushCmd(() => withNet(curGen, fn)); } } : 0;
    const curGen = (BW_VDOM || BW_EXT) ? gen : 0;
    const decodedAll = strLen > 0 ? td.decode(bytes.subarray(opsEnd, strEnd)) : "";
    const r = (BW_DEV || BW_EXT)
      ? new Reader(bytes.subarray(24, opsEnd), decodedAll, strEnd < byteLen ? bytes.subarray(strEnd, byteLen) : EMPTY)
      : new Reader(bytes.subarray(24, opsEnd), decodedAll);
    if (BW_DEV) { r.ad = 0; r.cr = 0; r.rm = null; }
    let aims = null;
    let postCmds = BW_VDOM && pre ? [...pre] : null;
    let needFrame = null;
    let needCommit = false;
    let mismatch = false;
    let adoptCursors = null;
    let lastTplId = -1;
    let lastTpl = null;
    let frag = null;
    let fragPar = null;
    let hasSel = null;
    let fragParId = -1;
    const flushFrag = () => {
      if (frag && fragPar) fragPar.appendChild(frag);
      frag = null; fragPar = null; fragParId = -1;
    };

    for (let i = 0; i < count; i++) {
      const op = r.u8();
      if (frag && op !== 36 && op !== 7 && op !== 8 && op !== 9 && op !== 37) {
        if (!BW_VDOM || op !== 12) flushFrag();
      }
      switch (op) {
        case 1:
        case 46: if (BW_VDOM) { // CREATE_EL / CREATE_EL_NS (ns: 1=SVG, 2=MathML)
          const h = r.u32(), ns = op === 46 ? r.u8() : 0, tag = r.str(), keyId = r.u64();
          const el = ns
            ? document.createElementNS(ns === 1 ? "http://www.w3.org/2000/svg" : "http://www.w3.org/1998/Math/MathML", tag)
            : document.createElement(tag);
          trackNode(h, el);
          if (keyId !== 0n) setKey(el, keyId);
          if (BW_DEV) r.cr++;
        } break;
        case 2: if (BW_VDOM) { // CREATE_TEXT
          const h = r.u32(), text = r.str();
          trackNode(h, document.createTextNode(text));
          if (BW_DEV) r.cr++;
        } break;
        case 3: if (BW_VDOM) { // CREATE_HTML
          const h = r.u32(), html = r.str();
          const span = document.createElement("span");
          span.innerHTML = html;
          trackNode(h, span);
          if (BW_DEV) r.cr++;
        } break;
        case 4: { // APPEND
          const p = nodes[r.u32()], c = nodes[r.u32()];
          if (p && c) p.appendChild(c);
          break;
        }
        case 5: { // INSERT_BEFORE
          const p = nodes[r.u32()], c = nodes[r.u32()], b = nodes[r.u32()];
          if (p && c) p.insertBefore(c, b || null);
          break;
        }
        case 6: { // REMOVE
          const h = r.u32();
          const el = nodes[h];
          if (el) {
            el.parentNode?.removeChild(el);
            dropSubtree(el);
            nodes[h] = undefined;
          }
          break;
        }
        case 7: { // SET_TEXT
          const el = nodes[r.u32()], text = r.str();
          if (el) {
            const old = el.nodeValue;
            if (old !== text) {
              if (old && el.appendData && text.startsWith(old) && (hasSel ??= globalThis.document?.getSelection?.()?.isCollapsed === false)) el.appendData(text.slice(old.length));
              else el.nodeValue = text;
            }
          }
          break;
        }
        case 8: { // SET_ATTR
          const el = nodes[r.u32()], name = r.str(), val = r.str();
          if (el) {
            if (name === "class" && typeof el.className === "string") el.className = val;
            else el.setAttribute(name, val);
          }
          break;
        }
        case 9: { // DEL_ATTR
          const el = nodes[r.u32()], name = r.str();
          if (el) el.removeAttribute(name);
          break;
        }
        case 10: { // SET_PROP_STR
          const el = nodes[r.u32()], name = r.str();
          let val = r.str();
          if (el && name === "value") {
            // Writing now would break the composition, but WASM won't resend it: hold it for `compositionend`.
            el._bwHeld = el._bwComposing ? val : null;
            if (el._bwComposing) break;
          }
          if (el && el[name] !== val) {
            // Detach V8 SlicedString so non-form JS properties do not pin the frame arena.
            if (val.length >= 13 && strLen > 1024 && !(name === "value" && FORM_VAL_RE.test(el.tagName || ""))) {
              val = td.decode(te.encode(val));
            }
            el[name] = val;
          }
          break;
        }
        case 11: { // SET_PROP_BOOL
          const el = nodes[r.u32()], name = r.str(), val = r.u8() === 1;
          if (el && el[name] !== val) el[name] = val;
          break;
        }
        case 12: if (BW_VDOM) { // SET_HANDLERS
          const el = nodes[r.u32()], n = r.u16();
          if (n === 0) {
            if (el) { el.__bk = undefined; el.__bf = 0; el.__bs = undefined; el.__bl = undefined; }
          } else if (n === 1) {
            const evCode = r.u8(), flags = r.u8(), id = r.u64();
            if (el) {
              el.__bk = evCode; el.__bf = flags; el.__bs = id; el.__bl = undefined;
              if (!attached.has(evCode)) ensureDelegated(evCode);
            }
          } else {
            const bl = [];
            for (let j = 0; j < n; j++) {
              const evCode = r.u8(), flags = r.u8(), id = r.u64();
              bl[j * 3] = evCode; bl[j * 3 + 1] = flags; bl[j * 3 + 2] = id;
              if (el && !attached.has(evCode)) ensureDelegated(evCode);
            }
            if (el) { el.__bk = undefined; el.__bf = 0; el.__bs = undefined; el.__bl = bl; }
          }
        } break;
        case 13: if (BW_VDOM) { // ADOPT_EL
          const h = r.u32(), p = nodes[r.u32()], ci = r.u32(), tag = r.str(), keyId = r.u64();
          const el = p?.childNodes?.[ci];
          if (el && el.nodeType === 1 && el.tagName.toLowerCase() === tag.toLowerCase()) {
            trackNode(h, el);
            if (keyId !== 0n) setKey(el, keyId);
            if (BW_DEV) r.ad++;
          } else {
            mismatch = true;
          }
        } break;
        case 14: if (BW_VDOM) { // ADOPT_TEXT
          const h = r.u32(), p = nodes[r.u32()], ci = r.u32(), text = r.str();
          let el = p?.childNodes?.[ci];
          if (!el && text === "" && p) {
            el = document.createTextNode("");
            p.appendChild(el);
            trackNode(h, el);
            if (BW_DEV) r.ad++;
          } else if (el && el.nodeType === 3) {
            trackNode(h, el);
            if (BW_DEV) r.ad++;
          } else {
            mismatch = true;
          }
        } break;
        case 15: { // SET_STYLE
          const el = nodes[r.u32()], prop = r.str(), val = r.str();
          if (el?.style) {
            const cur = el.style.getPropertyValue(prop);
            if (val === "") {
              if (cur !== "") el.style.removeProperty(prop);
            } else if (cur !== val) {
              el.style.setProperty(prop, val);
            }
          }
          break;
        }
        case 16: if (BW_EXT) { // MEASURE_AIM
          (aims || (aims = [])).push({ springId: r.u64(), targetKey: r.u64(), containerKey: r.u64(), edge: r.u8() });
        } break;
        case 45: if (BW_EXT) { // SET_PATH (mode: 0=set, 1=clear, 2=restore_initial)
          const el = nodes[r.u32()], mode = r.u8();
          const d = mode === 0 ? r.str() : "";
          if (el) {
            if (el.__bd === undefined) el.__bd = el.getAttribute?.("d") ?? null;
            if (mode === 2) {
              if (el.__bd === null) el.removeAttribute?.("d");
              else if (el.getAttribute?.("d") !== el.__bd) el.setAttribute("d", el.__bd);
            } else if (el.getAttribute?.("d") !== d) {
              el.setAttribute("d", d);
            }
          }
        } break;
        case 17: if (BW_EXT) { // NEED_FRAME
          needFrame = r.u8() === 1;
        } break;
        case 18: if (BW_EXT) { // CMD_FETCH
          const reqId = r.u64(), method = r.str(), url = r.str(), ct = r.str(), body = r.bytes().slice();
          const nh = r.u16(), hdrs = [];
          for (let j = 0; j < nh; j++) hdrs.push([r.str(), r.str()]);
          pushNet((n) => n.runFetch(reqId, method, url, ct, body, hdrs));
        } break;
        case 19: if (BW_EXT) { const reqId = r.u64(); pushNet((n) => n.abortFetch(reqId), 0); } break;
        case 20: if (BW_EXT) {
          const key = r.str(), url = r.str(), n = r.u16(), events = [];
          for (let j = 0; j < n; j++) events.push(r.str());
          pushNet((nm) => nm.openSse(key, url, events, curGen));
        } break;
        case 21: if (BW_EXT) { const key = r.str(); pushNet((n) => n.closeSse(key), 0); } break;
        case 22: if (BW_EXT) { const key = r.str(), ms = r.u32(); pushNet((n) => n.setTimer(key, ms, curGen)); } break;
        case 23: if (BW_EXT) { const key = r.str(); pushNet((n) => n.cancelTimer(key), 0); } break;
        case 24: if (BW_EXT) { const keyId = r.u64(); pushCmd(() => keys.get(keyId)?.focus?.()); } break;
        case 25: if (BW_EXT) { const url = r.str(), rep = r.u8() === 1; pushNet((n) => n.navigate(url, rep)); } break;
        case 26: if (BW_EXT) { const on = r.u8() === 1; pushNet((n) => n.setRouteSub(on), on); } break;
        case 40: if (BW_EXT) { // CMD_LOAD
          const url = r.str();
          if (isSafeLoadUrl(url)) {
            const target = url.trim();
            pushCmd(() => { if (typeof location !== "undefined" && typeof location.assign === "function") location.assign(target); });
          }
        } break;
        case 41: if (BW_EXT) { // CMD_RELOAD
          pushCmd(() => { if (typeof location !== "undefined" && typeof location.reload === "function") location.reload(); });
        } break;
        case 42: if (BW_EXT) { const on = r.u8() === 1; pushNet((n) => n.setVisibleSub(on), on); } break;
        case 43: if (BW_EXT) { const on = r.u8() === 1; pushNet((n) => n.setOnlineSub(on), on); } break;
        case 44: if (BW_EXT) { const reqId = r.u64(), ms = r.u32(); pushNet((n) => n.setFetchTimeout(reqId, ms)); } break;
        case 47: if (BW_EXT) { // CMD_HOST (lazy blood-host.js)
          const sub = r.u8(), data = r.bytes().slice();
          if (sub !== 2 || hostExt || withHost.l || pre) pushCmd(() => withHost(curGen, (hx) => hx.exec(sub, data, curGen)));
        } break;
        case 48: if (BW_EXT) { // CMD_EVENT_CTRL (synchronous during active event dispatch)
          const fl = r.u8();
          if (activeEv) {
            if (fl & 1) activeEv.preventDefault?.();
            if (fl & 2) { activeEv.stopPropagation?.(); activeStopped = true; }
          }
        } break;
        case 28: if (BW_DEV) { // META_RESTORE
          r.rm = { status: r.u8(), note: r.str() };
        } break;
        case 29: if (BW_EXT) { // SET_COLLAPSE
          const el = nodes[r.u32()], p = r.f32();
          if (el?.style) {
            if (p >= 0.999) {
              if (el.style.height !== "") el.style.removeProperty("height");
              if (el.style.overflow !== "") el.style.removeProperty("overflow");
            } else {
              const inner = el.firstElementChild;
              const full = inner ? inner.offsetHeight : el.scrollHeight;
              const nextH = `${Math.max(0, full * p).toFixed(2)}px`;
              if (el.style.overflow !== "hidden") el.style.overflow = "hidden";
              if (el.style.height !== nextH) el.style.height = nextH;
            }
          }
        } break;
        case 30: if (BW_EXT) { // NEED_COMMIT
          needCommit = true;
        } break;
        case 31: if (BW_EXT) { // CMD_SHORTCUTS
          const n = r.u16(), list = [];
          for (let j = 0; j < n; j++) list.push({ id: r.str(), key: r.str(), flags: r.u8() });
          pushNet((nm) => nm.setShortcuts(list, curGen), n);
        } break;
        case 27: // CLEAR_ROOT
        case 32: { // CLEAR_CHILDREN
          const el = op === 27 ? root : nodes[r.u32()];
          if (!el) break;
          if (el === root) {
            nodes = [root];
            root.__bh = 0;
            root.__bk = root.__bs = root.__bl = undefined; root.__bf = 0;
            if (BW_VDOM || BW_EXT) keys.clear();
            if (BW_EXT) {
              r.anims = null;
              if (motion) motion.drop();
            }
          } else {
            let ch = el.firstChild;
            while (ch) { dropSubtree(ch); ch = ch.nextSibling; }
          }
          el.textContent = "";
          break;
        }
        case 33: { // DEF_TEMPLATE
          const id = r.u32(), html = r.str();
          const t = document.createElement("template");
          t.innerHTML = html;
          templates.set(id, {
            proto: t.content ? t.content.firstChild : t.firstChild,
            steps: null, refs: null, leaf: false,
            noTbody: html.includes("<table") && !/<tbody\b/i.test(html),
          });
          lastTplId = -1;
          break;
        }
        case 34: if (BW_VDOM) { // CLONE_SEQ
          const id = r.u32(), base = r.u32(), keyId = r.u64();
          const entry = id === lastTplId ? lastTpl : (lastTplId = id, lastTpl = templates.get(id));
          const clone = entry?.proto ? entry.proto.cloneNode(true) : null;
          if (clone) {
            assignSeq(clone, base);
            if (keyId !== 0n) setKey(clone, keyId);
            if (BW_DEV) r.cr++;
          }
        } break;
        case 35: { // DEF_SLOTS
          const id = r.u32(), sflags = r.u8(), n = r.u32();
          const paths = [];
          for (let j = 0; j < n; j++) {
            const d = r.u8(), path = new Uint32Array(d);
            for (let k = 0; k < d; k++) path[k] = r.v32();
            paths[j] = path;
          }
          const entry = templates.get(id);
          if (entry) {
            const steps = new Array(n);
            for (let j = 0; j < n; j++) {
              const pj = paths[j];
              let bestFrom = 0, bestLen = 0;
              for (let q = 0; q < j; q++) {
                const pq = paths[q];
                if (pq.length >= pj.length || pq.length <= bestLen) continue;
                let ok = true;
                for (let m = 0; m < pq.length; m++) if (pq[m] !== pj[m]) { ok = false; break; }
                if (ok) { bestFrom = q + 1; bestLen = pq.length; }
              }
              steps[j] = { from: bestFrom, rel: bestLen ? pj.subarray(bestLen) : pj };
            }
            entry.steps = steps;
            entry.refs = new Array(n + 1).fill(null);
            entry.leaf = (sflags & 1) !== 0;
          }
          lastTplId = -1;
          break;
        }
        case 36: { // SPAWN_SLOTS
          const id = r.u32(), attach = r.u32(), base = r.u32();
          const entry = id === lastTplId ? lastTpl : (lastTplId = id, lastTpl = templates.get(id));
          const clone = entry?.proto ? entry.proto.cloneNode(true) : null;
          if (!clone) {
            const nt = r.u8(); for (let j = 0; j < nt; j++) { r.u8(); r.v32(); r.v32(); }
            const nb = r.u8(); for (let j = 0; j < nb; j++) { r.u8(); r.u8(); r.u32(); }
            break;
          }
          const steps = entry.steps;
          const refs = entry.refs || (entry.refs = [null]);
          refs[0] = clone;
          clone.__bh = base;
          nodes[base] = clone;
          if (steps) {
            const sc = steps.length;
            for (let j = 0; j < sc; j++) {
              const st = steps[j];
              let cur = refs[st.from];
              const rel = st.rel;
              for (let k = 0; k < rel.length && cur; k++) {
                let idx = rel[k];
                cur = cur.firstChild;
                while (idx-- > 0 && cur) cur = cur.nextSibling;
              }
              refs[j + 1] = cur;
              if (cur) { const did = base + 1 + j; cur.__bh = did; nodes[did] = cur; }
            }
            if (entry.leaf) clone.__bspan = sc;
          } else if (entry.leaf) {
            clone.__bspan = 0;
          }
          const nt = r.u8();
          for (let j = 0; j < nt; j++) {
            const off = r.u8(), v = r.str(), tn = refs[off];
            if (tn) tn.nodeValue = v;
          }
          const nb = r.u8();
          for (let j = 0; j < nb; j++) {
            const off = r.u8(), ev = r.u8(), sl = r.u32(), el = refs[off];
            if (el) {
              bindOne(el, ev, ev === 36 ? 1 : 0, sl);
              if (!attached.has(ev)) ensureDelegated(ev);
            }
          }
          if (attach !== 0) {
            const pid = attach - 1;
            if (pid !== fragParId) {
              flushFrag();
              const par = nodes[pid];
              if (par) {
                if (typeof document.createDocumentFragment === "function") {
                  frag = document.createDocumentFragment();
                  fragPar = par;
                  fragParId = pid;
                  frag.appendChild(clone);
                } else {
                  par.appendChild(clone);
                }
              }
            } else {
              frag.appendChild(clone);
            }
          }
          if (BW_DEV) r.cr++;
          break;
        }
        case 37: { // BIND_EVENT (slots single-binding, u32 slot)
          const el = nodes[r.u32()], ev = r.u8(), fl = r.u8(), sl = r.u32();
          if (el) {
            bindOne(el, ev, fl, sl);
            if (!attached.has(ev)) ensureDelegated(ev);
          }
          break;
        }
        case 38: if (BW_EXT) { // CMD_CAP (opt-in canvas2d / gpu / audio; lazy-loaded on first use)
          const kind = r.u8(), sel = r.str(), data = r.bytes().slice();
          pushCmd(() => runCap(CAP_NAMES[kind], curGen, (fn) => {
            if (kind === 3) {
              capQ.a = fn;
              fn(data, (msg) => { if (mounted) host.sendHost(38, "", te.encode(String(msg ?? ""))); }, root);
            } else {
              const el = sel ? (root.querySelector?.(sel) || document.querySelector?.(sel)) : null;
              if (!el) return;
              if (kind === 2) fn(el, data, (lost) => { if (mounted) host.sendHost(39, sel, new Uint8Array([lost ? 1 : 0])); });
              else fn(el, data);
            }
          }));
        } break;
        case 39: { // ADOPT_SLOTS (markerless in-place SSR adoption; same wire layout as SPAWN_SLOTS)
          const id = r.u32(), attach = r.u32(), base = r.u32();
          const nt = r.u8();
          const textMap = nt ? new Map() : null;
          for (let j = 0; j < nt; j++) { const off = r.u8(); textMap.set(off, r.str()); }
          const nb = r.u8();
          const binds = nb ? new Array(nb * 3) : null;
          for (let j = 0; j < nb; j++) {
            binds[j * 3] = r.u8(); binds[j * 3 + 1] = r.u8(); binds[j * 3 + 2] = r.u32();
          }
          if (mismatch || attach === 0) { mismatch = true; break; }
          const entry = id === lastTplId ? lastTpl : (lastTplId = id, lastTpl = templates.get(id));
          const proto = entry?.proto;
          let par = nodes[attach - 1];
          if (!proto || !par) { mismatch = true; break; }
          if (!adoptCursors) adoptCursors = new Map();
          // Unwrap implicit <tbody> when adopting <tr> rows directly into a <table> ChildSlot.
          if (par.tagName === "TABLE" && proto.tagName === "TR") {
            const fc = par.childNodes?.[0];
            if (fc && fc.nodeType === 1 && fc.tagName === "TBODY") { adoptCursors.set(par, 1); par = fc; }
          }
          const ci = adoptCursors.get(par) || 0;
          const live = par.childNodes?.[ci];
          if (!live || live.nodeType !== 1 || live.tagName.toLowerCase() !== proto.tagName.toLowerCase()) {
            mismatch = true; break;
          }
          const stepChild = (cur, idx, pcur) => {
            if (!cur) return null;
            if (cur.tagName === "TABLE") {
              const fc = cur.childNodes?.[0], pfc = pcur?.childNodes?.[0];
              if (fc && fc.nodeType === 1 && fc.tagName === "TBODY" &&
                  (entry.noTbody || (pfc && pfc.nodeType === 1 && pfc.tagName === "TR"))) {
                cur = fc;
              }
            }
            return cur.childNodes?.[idx] || null;
          };
          const steps = entry.steps;
          const sc = steps ? steps.length : 0;
          const refs = entry.refs || (entry.refs = [null]);
          const pRefs = new Array(sc + 1);
          refs[0] = live;
          pRefs[0] = proto;
          const hasNextTextSib = (j, st, lastIdx) => {
            if (!textMap) return false;
            const rl = st.rel.length;
            for (let q = j + 1; q < sc; q++) {
              const sq = steps[q];
              if (sq.from !== st.from || sq.rel.length !== rl || sq.rel[rl - 1] !== lastIdx + 1) continue;
              let same = true;
              for (let m = 0; m < rl - 1; m++) if (sq.rel[m] !== st.rel[m]) { same = false; break; }
              if (same && textMap.has(q + 1)) return true;
            }
            return false;
          };
          let ok = true;
          for (let j = 0; j < sc; j++) {
            const st = steps[j], rel = st.rel, rl = rel.length;
            if (rl === 0) { ok = false; break; }
            let cur = refs[st.from], pcur = pRefs[st.from];
            for (let k = 0; k < rl - 1; k++) {
              const nc = stepChild(cur, rel[k], pcur);
              const np = stepChild(pcur, rel[k], null);
              if (!nc || nc.nodeType !== 1 || (np && np.nodeType === 1 && nc.tagName.toLowerCase() !== np.tagName.toLowerCase())) {
                cur = null; break;
              }
              cur = nc; pcur = np;
            }
            if (!cur) { ok = false; break; }
            const lastIdx = rel[rl - 1], off = j + 1;
            const pNode = stepChild(pcur, lastIdx, null);
            let node = stepChild(cur, lastIdx, pcur);
            const hasExp = textMap !== null && textMap.has(off);
            const expText = hasExp ? textMap.get(off) : null;
            if (hasExp || (pNode && pNode.nodeType === 3)) {
              if (!hasExp) {
                if (!node || node.nodeType !== 3) {
                  const tn = document.createTextNode("");
                  node ? cur.insertBefore(tn, node) : cur.appendChild(tn);
                  node = tn;
                }
              } else {
                const nextSib = hasNextTextSib(j, st, lastIdx);
                let want = expText;
                // HTML5 parsers strip one leading '\n' right after <textarea>, <pre>, or <listing>.
                if (lastIdx === 0 && expText.startsWith("\n") && /^(TEXTAREA|PRE|LISTING)$/.test(cur.tagName)) {
                  const raw = node && node.nodeType === 3 ? node.nodeValue : null;
                  if (!(raw !== null && (raw === expText || (nextSib && raw.startsWith(expText))))) {
                    want = expText.slice(1);
                  }
                }
                if (want === "") {
                  if (!node || node.nodeType !== 3) {
                    const tn = document.createTextNode(expText);
                    node ? cur.insertBefore(tn, node) : cur.appendChild(tn);
                    node = tn;
                  } else if (node.nodeValue.length > 0) {
                    if (nextSib && typeof node.splitText === "function") {
                      node.splitText(0);
                      if (expText !== "") node.nodeValue = expText;
                    } else { ok = false; break; }
                  } else if (expText !== "") {
                    node.nodeValue = expText;
                  }
                } else if (node && node.nodeType === 3 && node.nodeValue === want) {
                  if (want !== expText) node.nodeValue = expText;
                } else if (node && node.nodeType === 3 && nextSib && node.nodeValue.length > want.length &&
                           node.nodeValue.startsWith(want) && typeof node.splitText === "function") {
                  node.splitText(want.length);
                  if (want !== expText) node.nodeValue = expText;
                } else {
                  ok = false; break;
                }
              }
            } else if (!node || node.nodeType !== 1 || (pNode && pNode.nodeType === 1 && node.tagName.toLowerCase() !== pNode.tagName.toLowerCase())) {
              ok = false; break;
            }
            refs[off] = node;
            pRefs[off] = pNode;
          }
          if (!ok) { mismatch = true; break; }
          live.__bh = base;
          nodes[base] = live;
          for (let j = 0; j < sc; j++) {
            const nd = refs[j + 1], did = base + 1 + j;
            nd.__bh = did;
            nodes[did] = nd;
          }
          if (entry.leaf) live.__bspan = sc;
          else for (let j = 0; j <= sc; j++) {
            const pn = pRefs[j];
            if (pn && pn.nodeType === 1 && !pn.childNodes?.length && pn.tagName !== "TEXTAREA") adoptCursors.set(refs[j], 0);
          }
          for (let j = 0; j < nb; j++) {
            const el = refs[binds[j * 3]], ev = binds[j * 3 + 1], sl = binds[j * 3 + 2];
            if (el) {
              bindOne(el, ev, ev === 36 ? 1 : 0, sl);
              if (!attached.has(ev)) ensureDelegated(ev);
            }
          }
          adoptCursors.set(par, ci + 1);
          if (BW_DEV) r.ad++;
          break;
        }
        default:
          // Kept under default so BW_EXT=false drops it completely without a dead `case 49:break;`.
          if (BW_EXT && op === 49) { // CMD_FETCH_CACHE (emitted before CMD_FETCH)
            const reqId = r.u64(), mode = r.u8();
            pushNet((n) => n.setFetchCache(reqId, mode));
            break;
          }
          if (BW_EXT && op === 50) { // FLIP (emitted before container attr/child mutations)
            const el = nodes[r.u32()], dur = r.f32(), bounce = r.f32(), fl = r.u8();
            const sel = (fl & 16) ? r.str() : "";
            if (!motion && motionMod) motion = motionMod.createMotion(host);
            if (motion) {
              const cap = motion.flipCapture(el, dur, bounce, fl, sel);
              // Stashed on `r` so BW_EXT=false drops it with no dead local in slots-pure.
              if (cap) (r.flips || (r.flips = [])).push(cap);
            } else {
              withMotion(curGen, () => {});
            }
            break;
          }
          if (BW_EXT && op === 51) { // ANIMATE (compositor WAAPI View.animate)
            const id = r.u32(), el = nodes[id], n = r.u16();
            const specs = [];
            for (let j = 0; j < n; j++) {
              specs[j] = {
                sid: r.u64(), prop: r.u8(), unit: r.u8(), when: r.u8(), lane: r.u8(), flags: r.u8(),
                to: r.f32(), from: r.f32(),
                enterDur: r.f32(), enterBounce: r.f32(), exitDur: r.f32(), exitBounce: r.f32(),
              };
            }
            if (el && (n || motion || withMotion.l || r.anims)) (r.anims || (r.anims = [])).push([id, el, specs]);
            break;
          }
          throw new Error(`unknown BWOP opcode ${op}`);
      }
    }
    flushFrag();
    if (lastTpl !== null) {
      for (const e of templates.values()) if (e.refs) e.refs.fill(null);
    }
    if (!mismatch && adoptCursors) {
      for (const [p, used] of adoptCursors) {
        if ((p.childNodes?.length || 0) !== used) { mismatch = true; break; }
      }
    }

    if (mismatch) return BW_DEV ? { ok: false, adopted: r.ad, created: r.cr, ops: count, restoreMeta: r.rm, postCmds } : BW_VDOM ? { ok: false, postCmds } : { ok: false };
    if (BW_EXT) {
      if (r.anims) {
        const a = r.anims;
        withMotion(curGen, (m) => {
          const live = [];
          for (let i = 0; i < a.length; i++) {
            if (nodes[a[i][0]] === a[i][1]) live.push([a[i][1], a[i][2]]);
          }
          if (live.length) m.setAnims(live);
        });
      }
      if (r.flips && motion) motion.flipPlay(r.flips);
      if (aims) withMotion(curGen, (m) => m.measure(aims));
      else if (motion && !quiet) motion.clearAims();
      if (needFrame === true) withMotion(curGen, (m) => m.setNeedFrame(true));
      else if (needFrame === false && (motion || withMotion.l)) withMotion(curGen, (m) => m.setNeedFrame(false));
      if (postCmds) {
        const prevEv = activeEv, prevStop = activeStopped;
        activeEv = null; activeStopped = false;
        try { for (const fn of postCmds) fn(); }
        finally { activeEv = prevEv; activeStopped = prevStop; }
      }
      if (needCommit && curGen === gen) {
        const cp = rt.call(ABI_COMMIT, islandId, EMPTY, BW_DEV && "COMMIT:exit");
        if (cp.byteLength) applyPatch(cp, BW_DEV && "exit-unmount", true);
      }
    }
    if (BW_DEV && !quiet) {
      emitTrace("bwop", () => ({ reason, ops: count, bytes: byteLen, adopted: r.ad, created: r.cr, epoch }));
    }
    if (BW_VDOM && (flags & 8) && curGen === gen) {
      const post = rt.call(ABI_COMMIT, islandId, EMPTY, BW_DEV && "COMMIT:mount");
      if (post.byteLength) applyPatch(post, BW_DEV && "post-mount");
    }
    return BW_DEV ? { ok: true, adopted: r.ad, created: r.cr, ops: count, restoreMeta: r.rm } : { ok: true };
  }

  // Open + adopt SSR HTML (falling back to clean remount on mismatch).
  const openW = new Writer(96 + propBytes.byteLength).str(partName).u8(reduced).bytes(propBytes);
  const openIn = (BW_EXT ? writeEnv(openW) : openW).done();
  rt.call(ABI_OPEN, islandId, openIn, BW_DEV && "OPEN");
  const hasSsr = root.childNodes.length > 0;
  let bootRes;
  try {
    if (hasSsr) {
      const adoptPatch = rt.call(ABI_ADOPT, islandId, EMPTY, BW_DEV && "ADOPT");
      bootRes = applyPatch(adoptPatch, BW_DEV && "adopt");
      if (!bootRes.ok) {
        console.warn("blood-web: SSR mismatch; remounting island", partName);
        const remount = rt.call(ABI_COMMIT, islandId, new Uint8Array([1]), BW_DEV && "COMMIT:remount");
        bootRes = BW_VDOM
          ? applyPatch(remount, BW_DEV && "remount", false, bootRes.postCmds)
          : applyPatch(remount, BW_DEV && "remount");
      }
    } else {
      const mountPatch = rt.call(ABI_COMMIT, islandId, EMPTY, BW_DEV && "COMMIT:mount");
      bootRes = applyPatch(mountPatch, BW_DEV && "mount");
    }
  } catch (e) {
    unmount();
    throw e;
  }
  root.setAttribute("data-bw-hydrated", "1");
  if (BW_DEV) emitTrace("hydrated", () => ({
    part: partName, adopted: bootRes.adopted, created: bootRes.created, wasmBytes: rt.wasmBytes,
  }));

  function unmount() {
    if (BW_VDOM || BW_EXT) gen += 1;
    if (BW_EXT) {
      mounted = false;
      withMotion.q = [];
      withNet.q = [];
      withHost.q = [];
      capQ.clear();
      motion?.stop();
      net?.stopAll();
      hostExt?.stop();
      capQ.a?.stop?.(root);
      capQ.a = null;
    }
    detachDelegated();
    nodes = [];
    if (BW_VDOM || BW_EXT) keys.clear();
    templates.clear();
    try { rt.call(ABI_CLOSE, islandId, EMPTY, BW_DEV && "CLOSE"); } catch {}
    root.removeAttribute("data-bw-hydrated");
  }

  // Atomic, rollback-safe WASM HMR swap: SNAPSHOT -> new instance -> RESTORE -> COMMIT.
  if (BW_DEV) return {
    partName, root, unmount,
    async swap(url, meta = {}) {
    const t0 = performance.now();
    const nextRt = await loadWasmInstance(url, { noStore: true });
    const instMs = Math.round(performance.now() - t0);

    const active = document.activeElement;
    const focusKey = active && root.contains(active) ? (active.__bkey || 0n) : 0n;
    const selStart = focusKey && typeof active.selectionStart === "number" ? active.selectionStart : null;
    const selEnd = focusKey && typeof active.selectionEnd === "number" ? active.selectionEnd : null;
    const scrollX = window.scrollX, scrollY = window.scrollY;

    const snap = rt.call(ABI_SNAPSHOT, islandId, EMPTY, "SNAPSHOT", true);
    const liveIds = net ? net.liveFetchIds() : [];
    const rw = new Writer(36 + propBytes.byteLength + snap.byteLength + liveIds.length * 8)
      .str(partName).u8(reduced).bytes(propBytes).bytes(snap).u32(liveIds.length);
    for (const id of liveIds) rw.u64(id);
    writeEnv(rw);
    const restoreIn = rw.done();

    let restoreOut, commitPatch;
    try {
      restoreOut = nextRt.call(ABI_RESTORE, islandId, restoreIn, "RESTORE", true);
      commitPatch = nextRt.call(ABI_COMMIT, islandId, EMPTY, "COMMIT:hmr", true);
    } catch (err) {
      try { nextRt.call(ABI_CLOSE, islandId, EMPTY, "CLOSE"); } catch {}
      throw err;
    }

    if (!restoreOut.byteLength) {
      // Production dispatchers (dispatch_prod / dispatch_bare) omit HOST_RESTORE and return 0 bytes
      // without inserting an island; keep the live runtime and ask the dev client to reload.
      try { nextRt.call(ABI_CLOSE, islandId, EMPTY, "CLOSE"); } catch {}
      return {
        status: 3, note: "hmr-unsupported", reload: true,
        snapBytes: snap.byteLength, patchBytes: 0, ops: 0, created: 0,
        instMs, swapMs: Math.round(performance.now() - t0), buildMs: meta.elapsed_ms ?? 0,
      };
    }
    const rr = new Reader(restoreOut);
    const status = rr.u8();
    const note = restoreOut.byteLength > 1 ? rr.str() : "restored";

    const oldRt = rt;
    gen += 1;
    withMotion.q = [];
    withNet.q = [];
    withHost.q = [];
    capQ.clear();
    motion?.stop();
    hostExt?.stopSubs();
    capQ.a?.stop?.(root);
    capQ.a = null;
    if (status === 2) net?.stopAll();
    else net?.stopSubs();
    templates.clear();
    rt = nextRt;
    try { oldRt.call(ABI_CLOSE, islandId, EMPTY, "CLOSE"); } catch {}

    const res = applyPatch(commitPatch, "hmr-swap");
    if (focusKey) {
      const target = keys.get(focusKey);
      if (target && typeof target.focus === "function") {
        target.focus({ preventScroll: true });
        if (selStart !== null && typeof target.setSelectionRange === "function") {
          try { target.setSelectionRange(selStart, selEnd ?? selStart); } catch {}
        }
      }
    }
    window.scrollTo(scrollX, scrollY);

    const swapMs = Math.round(performance.now() - t0);
    return {
      status, note, snapBytes: snap.byteLength, patchBytes: commitPatch.byteLength,
      ops: res.ops, created: res.created, instMs, swapMs, buildMs: meta.elapsed_ms ?? 0,
    };
    },
  };
  return { partName, root, unmount };
}
