// blood-boot.js — discovers `[data-bw-island]` roots and hydrates zero-import WASM islands.
import { loadWasmInstance, mountIsland, hexToBytes, preloadFeatures } from "./blood-core.js";

// Compile-time feature flags rewritten by scripts/build-js.mjs (all false in blood-boot-slots-pure.min.js,
// where `data-bw-boot="interact"` still wakes on first pointerenter/focusin/click without replaying it).
const BW_DEV = true;
const BW_EXT = true;
const BW_REPLAY = true;

const rtCache = new Map();
let nextId = 1;
const attr = (el, k) => el?.getAttribute?.(k);
const isHyd = (el) => attr(el, "data-bw-hydrated") === "1";
const dropRt = (src, p) => { if (rtCache.get(src) === p) rtCache.delete(src); };
const tagOf = (el) => String(el?.tagName || "").toUpperCase();

function getRuntime(src, noStore) {
  let p = rtCache.get(src);
  if (!p) {
    p = (BW_DEV ? loadWasmInstance(src, { noStore }) : loadWasmInstance(src)).catch((err) => {
      dropRt(src, p);
      throw err;
    });
    rtCache.set(src, p);
  }
  return p;
}

function getRegistry() {
  if (typeof window === "undefined") return [];
  return (window.__bwIslands ||= []);
}

export async function bootIsland(root) {
  if (!root || isHyd(root) || root.isConnected === false) return null;
  if (root.__bwBooting) return root.__bwBootP;
  const name = attr(root, "data-bw-island");
  const src = attr(root, "data-bw-src");
  if (!src) {
    console.error(`blood-boot: missing data-bw-src on island "${name}"`);
    return null;
  }
  root.__bwBooting = true;
  return (root.__bwBootP = (async () => {
    const props = hexToBytes(attr(root, "data-bw-props") || "");
    try {
      let p = BW_DEV ? getRuntime(src, root.hasAttribute("data-bw-dev")) : getRuntime(src);
      let rt;
      if (BW_EXT) {
        let feat = attr(root, "data-bw-feat") || "";
        if (BW_REPLAY && !feat.includes("net") && (attr(root, "data-bw-key") || "").trim()) {
          feat += ",net";
        }
        rt = (await Promise.all([p, preloadFeatures(feat)]))[0];
      } else {
        rt = await p;
      }
      if (rt.retired) {
        dropRt(src, p);
        p = BW_DEV ? getRuntime(src, root.hasAttribute("data-bw-dev")) : getRuntime(src);
        rt = await p;
      }
      if (root.isConnected === false) return null;
      let handle;
      try {
        handle = BW_REPLAY
          ? mountWithSync(root, rt, nextId++, name, props)
          : mountIsland(root, rt, nextId++, name, props);
      } catch (err) {
        if (rt.retired) dropRt(src, p);
        throw err;
      }
      if (!BW_REPLAY) getRegistry().push(handle);
      return handle;
    } catch (err) {
      console.error(`blood-boot: failed to hydrate "${name}"`, err);
      return null;
    } finally {
      root.__bwBooting = false;
      root.__bwBootP = null;
    }
  })());
}

function isInside(root, node) {
  if (!root || !node) return false;
  if (typeof root.contains === "function") return root.contains(node);
  for (let cur = node; cur; cur = cur.parentNode) {
    if (cur === root) return true;
  }
  return false;
}

function captureTarget(root, el) {
  if (!el || !isInside(root, el)) return null;
  const path = [], tag = el.tagName || "";
  for (let cur = el; cur && cur !== root; ) {
    const par = cur.parentNode, kids = par?.childNodes;
    const idx = kids ? Array.prototype.indexOf.call(kids, cur) : -1;
    if (idx < 0) return { el, path: null, tag };
    path.push(idx);
    cur = par;
  }
  return { el, path: path.reverse(), tag };
}

function resolveOwned(root, snap) {
  if (!snap) return null;
  const { el, path, tag } = snap;
  let cur = el && el.isConnected !== false && isInside(root, el) ? el : null;
  if (!cur) {
    if (!path) return null;
    cur = root;
    for (const i of path) if (!(cur = cur?.childNodes?.[i])) return null;
    if (tag && cur.tagName !== tag) return null;
  }
  return isOwned(root, cur) ? cur : null;
}

function isOwned(root, el) {
  if (!isInside(root, el)) return false;
  for (let cur = el; cur && cur !== root; cur = cur.parentNode) {
    if (attr(cur, "data-bw-island") != null) return false;
  }
  return true;
}

const inputType = (el) => String(el.type || attr(el, "type") || "text").toLowerCase();
const isCheckType = (type) => type === "checkbox" || type === "radio";

function sameControl(a, b) {
  if (a === b) return true;
  const tag = tagOf(a);
  if (tag !== tagOf(b) || (a.id || "") !== (b.id || "") || (a.name || "") !== (b.name || "")) return false;
  return tag === "INPUT" ? inputType(a) === inputType(b) : tag !== "SELECT" || !a.multiple === !b.multiple;
}

function isSelectDirty(el, opts) {
  if (!el.multiple) {
    let def = -1;
    for (let i = 0; i < opts.length; i++) if (opts[i].defaultSelected) def = i;
    if (def < 0 && !(el.size > 1)) def = opts.findIndex((o) => !o.disabled && !(o.parentElement !== el && o.parentElement?.disabled));
    return opts.some((o, i) => !!o.selected !== (i === def));
  }
  return opts.some((o) => !!o.selected !== !!o.defaultSelected);
}

function defaultInputValue(el, t) {
  if ((t === "color" || t === "range") && typeof document !== "undefined" && document.createElement) {
    const tmp = document.createElement("input");
    // Copy constraints/value before setting type so range sanitizes to the real midpoint, not clamped 50.
    for (const a of ["min", "max", "step", "value"]) {
      if (el.hasAttribute?.(a)) tmp.setAttribute?.(a, attr(el, a));
    }
    tmp.setAttribute?.("type", t);
    if (typeof tmp.value === "string") return tmp.value;
  }
  return el.defaultValue;
}

// Snapshots dirty owned form controls (typing/autofill before hydration) and focus/selection,
// mounts the island, then restores/dispatches before bootIsland resolves (ahead of click/submit replay).
function mountWithSync(root, rt, id, name, props) {
  const dirty = [];
  let focus;
  if (root.childNodes?.length) {
    for (const el of root.querySelectorAll?.("input,textarea,select") || []) {
      if (!isOwned(root, el)) continue;
      const tag = tagOf(el);
      if (tag === "SELECT") {
        const opts = Array.from(el.options || []);
        if (isSelectDirty(el, opts)) {
          dirty.push([captureTarget(root, el), 2, "", el.value, [opts.map((o) => o.value), opts.map((o) => !!o.selected)]]);
        }
      } else {
        const t = tag === "INPUT" ? inputType(el) : "";
        if (/^(file|button|submit|reset|image|hidden)$/.test(t)) continue;
        if (isCheckType(t)) {
          if (typeof el.defaultChecked === "boolean" && el.checked !== el.defaultChecked) {
            dirty.push([captureTarget(root, el), 1, t, el.checked]);
          }
        } else if (typeof el.defaultValue === "string" && el.value !== defaultInputValue(el, t)) {
          dirty.push([captureTarget(root, el), 0, t, el.value]);
        }
      }
    }
    const a = typeof document !== "undefined" ? document.activeElement : null;
    if (a && isOwned(root, a)) {
      let s = null, e = null, d;
      try {
        if (typeof a.selectionStart === "number") {
          s = a.selectionStart; e = a.selectionEnd; d = a.selectionDirection;
        }
      } catch {}
      focus = [captureTarget(root, a), s, e, d];
    }
  }
  const handle = mountIsland(root, rt, id, name, props);
  getRegistry().push(handle);
  if (!isHyd(root)) return handle;
  for (const [snap, k, t, v, sel] of dirty) {
    const el = resolveOwned(root, snap);
    if (!el || !sameControl(snap.el, el)) continue;
    if (!k) {
      if (el.value !== v) el.value = v;
    } else if (k === 1) {
      if (el.checked !== v) el.checked = v;
      if (t === "radio" && !v) continue;
    } else if (el !== snap.el) {
      if (!el.options) continue;
      const [oldVals, oldSel] = sel;
      const nopts = Array.from(el.options);
      const newVals = nopts.map((o) => o.value);
      if (oldVals.length === newVals.length && oldVals.every((x, i) => x === newVals[i])) {
        nopts.forEach((o, i) => { o.selected = oldSel[i]; });
      } else {
        const vals = oldVals.filter((_, i) => oldSel[i]);
        const count = (arr, x) => arr.filter((y) => y === x).length;
        if (vals.some((x) => count(newVals, x) !== 1 || count(oldVals, x) !== 1)) continue;
        const want = new Set(vals);
        nopts.forEach((o) => { o.selected = want.has(o.value); });
      }
      if (!el.multiple && el.value !== v) el.value = v;
    }
    el.dispatchEvent?.(makeReplayEvent("input"));
    if (k) el.dispatchEvent?.(makeReplayEvent("change"));
  }
  if (focus) {
    const [snap, s, e, d] = focus;
    const ft = resolveOwned(root, snap);
    if (ft && sameControl(snap.el, ft)) {
      const rep = ft !== snap.el;
      if (rep) {
        ft.focus?.({ preventScroll: true });
        if (typeof document !== "undefined" && document.activeElement === ft) root.__bwRestoredFocus = ft;
      }
      if (s !== null && e != null && ft.value?.length >= e) {
        try {
          if (rep || ft.selectionStart !== s || ft.selectionEnd !== e) ft.setSelectionRange?.(s, e, d);
        } catch {}
      }
    }
  }
  return handle;
}

function isNativeSubmit(form, submitter) {
  return !!(attr(submitter, "formaction") || attr(form, "action")) ||
    String(attr(submitter, "formmethod") || attr(form, "method") || "").toLowerCase() === "dialog";
}

// 0 = ignore (let browser handle), 1 = capture, 2 = capture + preventDefault (action-less owned form submit).
function classifyClick(root, ev) {
  if (!ev || ev.__bwReplayed || ev.defaultPrevented ||
      (ev.button != null && ev.button !== 0) ||
      ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return 0;
  const t = ev.target;
  if (!t || !isOwned(root, t)) return 0;
  let submitEl = null;
  for (let cur = t; cur; cur = cur.parentNode) {
    const tag = tagOf(cur);
    if (tag === "A" && (cur.hasAttribute?.("href") || attr(cur, "href") != null)) return 0;
    if (!submitEl && (tag === "BUTTON" || tag === "INPUT")) {
      const isIn = tag === "INPUT";
      const type = isIn ? inputType(cur) : String(attr(cur, "type") ?? "").toLowerCase();
      // Browser already toggled checkbox/radio natively; mountWithSync syncs it without double-toggling.
      if (isIn && isCheckType(type)) return 0;
      if (type === "submit" || (isIn ? type === "image" : !type)) submitEl = cur;
    }
    if (!submitEl && tag === "LABEL" && cur.control && isCheckType(inputType(cur.control))) return 0;
    if (tag === "FORM" && submitEl && (!submitEl.form || submitEl.form === cur)) {
      // Progressive-enhancement and dialog forms submit natively once; otherwise suppress premature GET reload.
      return isNativeSubmit(cur, submitEl) ? 0 : 2;
    }
    if (cur === root) break;
  }
  const own = submitEl?.form;
  return own ? (isOwned(root, own) && !isNativeSubmit(own, submitEl) ? 2 : 0) : 1;
}

const REPLAY_CTORS = { click: "MouseEvent", submit: "SubmitEvent", keydown: "KeyboardEvent", focusin: "FocusEvent" };
function makeReplayEvent(type, init) {
  const cancelable = type !== "focusin" && type !== "input" && type !== "change";
  const opts = { bubbles: true, cancelable, ...init };
  let ev;
  for (const E of [type === "click" && init?.pointerType != null && globalThis.PointerEvent, globalThis[REPLAY_CTORS[type]]]) {
    if (!ev && typeof E === "function") try { ev = new E(type, opts); } catch {}
  }
  if (!ev) {
    if (typeof Event === "function") {
      ev = new Event(type, { bubbles: true, cancelable });
      if (type === "submit") { if (init?.submitter) ev.submitter = init.submitter; }
      else if (init) Object.assign(ev, init);
    } else {
      ev = { type, ...opts };
    }
  }
  ev.__bwReplayed = true;
  return ev;
}

function actionlessForm(root, ev) {
  const form = ev && !ev.__bwReplayed && !ev.defaultPrevented && ev.target;
  return form && isOwned(root, form) && tagOf(form) === "FORM" && !isNativeSubmit(form, ev.submitter) ? form : null;
}

let wakeFns;
let wakeReg;
function watchWakeKey(doc, root, fn) {
  if (!wakeFns) {
    wakeFns = new WeakMap();
    wakeReg = typeof FinalizationRegistry === "function"
      ? new FinalizationRegistry((off) => off())
      : null;
  }
  const ref = new WeakRef(root);
  let active = true;
  const off = () => {
    if (!active) return;
    active = false;
    doc.removeEventListener?.("keydown", onKey);
    wakeReg?.unregister(ref);
    const el = ref.deref();
    if (el) wakeFns.delete(el);
  };
  const onKey = (ev) => {
    const el = ref.deref();
    const cb = el && el.isConnected !== false ? wakeFns.get(el) : null;
    if (!cb) return off();
    cb(ev);
  };
  wakeFns.set(root, fn);
  wakeReg?.register(root, off, ref);
  doc.addEventListener?.("keydown", onKey);
  return off;
}

function scheduleBootReplay(root, mode, start) {
  const isInteract = mode === "interact";
  let started = false;
  let bootP = null;
  let io = null;
  let pendingClick = null;
  let pendingFocus = null;
  let pendingSubmit = null;
  let pendingKey = null;
  const isHydrated = () => isHyd(root);
  const keySpecs = isInteract && typeof document !== "undefined" && !isHydrated()
    ? (attr(root, "data-bw-key") || "").trim() : "";
  let removeKey = () => {};
  const stopWake = () => {
    if (io) { io.disconnect(); io = null; }
    if (isInteract) {
      root.removeEventListener("pointerenter", onPointer);
      root.removeEventListener("input", onPointer);
    }
  };
  const reset = () => {
    delete root.__bwRestoredFocus;
    pendingClick = pendingFocus = pendingSubmit = pendingKey = null;
    stopWake();
    for (const [k, fn] of [["submit", onSubmit], ["focusin", onFocus], ["click", onClick]]) {
      root.removeEventListener?.(k, fn);
    }
    if (isInteract) removeKey();
  };
  const replay = (handle) => {
    const fc = pendingFocus, ck = pendingClick, sb = pendingSubmit, ky = pendingKey;
    const rf = root.__bwRestoredFocus;
    reset();
    if (handle === null || handle === false || root.isConnected === false) return;
    if (handle && typeof handle.unmount === "function" && !isHydrated()) return;
    if (fc && typeof document !== "undefined") {
      const ft = resolveOwned(root, fc);
      const active = document.activeElement;
      if (ft && ft !== rf && sameControl(fc.el, ft) &&
          (active === ft || (ft !== fc.el && active === fc.el))) {
        ft.dispatchEvent?.(makeReplayEvent("focusin"));
      }
    }
    if (ck) resolveOwned(root, ck.snap)?.dispatchEvent?.(makeReplayEvent("click", ck.init));
    if (sb && isHydrated()) {
      const st = resolveOwned(root, sb.snap);
      if (st && typeof st.dispatchEvent === "function") {
        const sub = resolveOwned(root, sb.sub);
        st.dispatchEvent(makeReplayEvent("submit", { submitter: sub?.form === st ? sub : null }));
      }
    }
    if (ky && typeof window !== "undefined") window.dispatchEvent?.(makeReplayEvent("keydown", ky));
  };
  const begin = () => {
    if (started) return bootP;
    started = true;
    stopWake();
    try {
      bootP = start(root);
    } catch (err) {
      reset();
      if (isInteract) return null;
      throw err;
    }
    Promise.resolve(bootP).then(replay, reset);
    return bootP;
  };
  const onSubmit = (ev) => {
    if (isHydrated()) return;
    const form = actionlessForm(root, ev);
    if (!form) return;
    ev.preventDefault?.();
    const snap = captureTarget(root, form);
    if (snap) {
      const sub = ev.submitter && isOwned(root, ev.submitter) ? captureTarget(root, ev.submitter) : null;
      pendingSubmit = { snap, sub };
      if (pendingClick?.isSubmit) pendingClick = null;
    }
    begin();
  };
  const isIgnored = (ev) => ev?.__bwReplayed || (ev?.target && !isOwned(root, ev.target));
  const onPointer = (ev) => { if (!isIgnored(ev)) begin(); };
  const onFocus = (ev) => {
    if (isIgnored(ev)) return;
    if (ev && !isHydrated()) {
      const snap = captureTarget(root, ev.target);
      if (snap) pendingFocus = snap;
    }
    begin();
  };
  const onClick = (ev) => {
    if (isIgnored(ev)) return;
    if (ev && !isHydrated()) {
      const kind = classifyClick(root, ev);
      if (kind > 0) {
        if (kind === 2) ev.preventDefault?.();
        if (!(kind === 2 && pendingSubmit)) {
          const snap = captureTarget(root, ev.target);
          if (snap) {
            const init = { button: ev.button || 0, clientX: ev.clientX || 0, clientY: ev.clientY || 0 };
            if (ev.buttons != null) init.buttons = ev.buttons;
            if (ev.pointerType != null) init.pointerType = ev.pointerType;
            if (ev.pointerId != null) init.pointerId = ev.pointerId;
            pendingClick = { snap, isSubmit: kind === 2, init };
          }
        }
      }
    }
    begin();
  };
  if (!isHydrated() && typeof root.addEventListener === "function") {
    root.addEventListener("submit", onSubmit);
    root.addEventListener("focusin", onFocus, { passive: true });
    // Non-passive so an action-less island-owned <form> submit can call preventDefault() until hydrated.
    root.addEventListener("click", onClick);
  }
  if (mode === "idle") {
    if (typeof requestIdleCallback === "function") requestIdleCallback(() => begin());
    else setTimeout(() => begin(), 200);
    return null;
  }
  if (mode === "visible") {
    if (typeof IntersectionObserver === "function") {
      io = new IntersectionObserver((entries) => {
        if (entries.some((e) => e.isIntersecting)) begin();
      });
      io.observe(root);
      return null;
    }
    return begin();
  }
  const onKey = (ev) => {
    if (isHydrated()) return removeKey();
    if (!ev || ev.__bwReplayed || ev.defaultPrevented || ev.repeat || ev.isComposing) return;
    const k = ev.key?.toLowerCase?.();
    if (!k) return;
    const s = !!ev.shiftKey, c = !!ev.ctrlKey, a = !!ev.altKey, g = !!ev.metaKey, t = ev.target;
    if (!keySpecs.split(",").some((raw) => {
      const ps = raw.trim().toLowerCase().split("+");
      if (ps.pop() !== k) return false;
      let m = 0;
      for (const p of ps) {
        const i = ["shift", "ctrl", "alt", "meta", "mod"].indexOf(p);
        if (i < 0) return false;
        m |= 1 << i;
      }
      return s === !!(m & 1) && a === !!(m & 4) &&
        (m & 16 ? g !== c : c === !!(m & 2) && g === !!(m & 8)) &&
        (m || !(t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/i.test(t.tagName))));
    })) return;
    ev.preventDefault?.();
    ev.stopPropagation?.();
    removeKey();
    pendingKey = { key: ev.key, code: ev.code || "", ctrlKey: c, metaKey: g, altKey: a, shiftKey: s };
    begin();
  };
  if (isInteract) {
    root.addEventListener("pointerenter", onPointer, { once: true, passive: true });
    root.addEventListener("input", onPointer, { passive: true });
    if (keySpecs) removeKey = watchWakeKey(document, root, onKey);
    return null;
  }
  return begin();
}

/// Schedules `start(root)` according to `data-bw-boot` (`eager`, `visible`, `idle`, `interact`, `manual`).
/// Returns a Promise for `eager` (or unsupported-API fallback) starts so `bootAll` can await them in parallel.
export function scheduleBoot(root, start = bootIsland) {
  const mode = (attr(root, "data-bw-boot") || "eager").toLowerCase();
  if (mode === "manual") return null;
  if (BW_REPLAY) return scheduleBootReplay(root, mode, start);
  if (mode === "idle") {
    if (typeof requestIdleCallback === "function") requestIdleCallback(() => start(root));
    else setTimeout(() => start(root), 200);
    return null;
  }
  if (mode === "visible") {
    if (typeof IntersectionObserver === "function") {
      const io = new IntersectionObserver((entries) => {
        if (entries.some((e) => e.isIntersecting)) { io.disconnect(); start(root); }
      });
      io.observe(root);
      return null;
    }
    return start(root);
  }
  if (mode === "interact") {
    const evs = ["pointerenter", "focusin", "click"];
    const wake = () => {
      for (const k of evs) root.removeEventListener(k, wake);
      start(root);
    };
    const opt = { once: true, passive: true };
    for (const k of evs) root.addEventListener(k, wake, opt);
    return null;
  }
  return start(root);
}

export async function bootAll(doc = document, start = bootIsland) {
  const eager = [];
  for (const root of doc.querySelectorAll("[data-bw-island]")) {
    if (isHyd(root) || root.__bwBooting || root.__bwScheduled) continue;
    root.__bwScheduled = true;
    const p = scheduleBoot(root, start);
    if (p) eager.push(p);
  }
  if (eager.length) await Promise.all(eager);
}

if (typeof window !== "undefined") {
  getRegistry();
  window.__bwBoot = bootIsland;
}
if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => bootAll(), { once: true });
  } else {
    bootAll();
  }
}
