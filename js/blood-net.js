// blood-net.js — fetch, SSE (EventSource), timers, client-side routing, and Web Workers for blood-web v4.
const te = new TextEncoder();

export function createNet(host, emitTrace) {
  const MAX_RESP_HEADERS = 64;
  const MAX_RESP_HEADER_BYTES = 16384;
  const fetches = new Map(); // reqId (BigInt) -> { ac, timer, timedOut }
  const streams = new Map(); // key -> { es, timer, closed }
  const timers = new Map();  // key -> timeoutId
  const workers = new Map(); // id (BigInt) -> Worker
  let routeOn = false;
  let visibleOn = false;
  let onlineOn = false;
  let shortcuts = [];
  let shortcutGen = 0;
  let keyDownOn = false;
  let keyUpOn = false;

  function isEditableTarget(t) {
    if (!t || t.nodeType !== 1) return false;
    const tag = t.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    return !!t.isContentEditable;
  }

  function matchShortcuts(e, isUp) {
    if (!shortcuts.length || !host.isCurrentGen(shortcutGen)) return;
    if (e.isComposing || e.keyCode === 229) return;
    const rawKey = typeof e.key === "string" ? e.key : "";
    const ek = rawKey.length === 1 ? rawKey.toLowerCase() : rawKey;
    const editable = isEditableTarget(e.target);
    for (const s of shortcuts) {
      const f = s.flags;
      if (!!(f & 128) !== isUp) continue;
      if (e.repeat && !(f & 64)) continue;
      if ((f & 32) && editable) continue;
      if (!!e.shiftKey !== !!(f & 1)) continue;
      if (!!e.ctrlKey !== !!(f & 2)) continue;
      if (!!e.altKey !== !!(f & 4)) continue;
      if (!!e.metaKey !== !!(f & 8)) continue;
      const sk = s.key.length === 1 ? s.key.toLowerCase() : s.key;
      if (ek !== sk) continue;
      if (f & 16) e.preventDefault?.();
      host.sendShortcut(s.id, e);
      return;
    }
  }

  const onKeyDown = (e) => matchShortcuts(e, false);
  const onKeyUp = (e) => matchShortcuts(e, true);

  function setShortcuts(list, gen) {
    shortcuts = Array.isArray(list) ? list : [];
    shortcutGen = gen;
    const wantDown = shortcuts.some((s) => !(s.flags & 128));
    const wantUp = shortcuts.some((s) => !!(s.flags & 128));
    if (typeof window === "undefined") return;
    if (wantDown !== keyDownOn) {
      keyDownOn = wantDown;
      if (wantDown) window.addEventListener("keydown", onKeyDown);
      else window.removeEventListener("keydown", onKeyDown);
    }
    if (wantUp !== keyUpOn) {
      keyUpOn = wantUp;
      if (wantUp) window.addEventListener("keyup", onKeyUp);
      else window.removeEventListener("keyup", onKeyUp);
    }
  }

  function onPopState() {
    if (!routeOn) return;
    host.sendRoute(location.pathname + location.search);
  }

  function onDocClick(e) {
    if (!routeOn || e.defaultPrevented || e.button !== 0) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target?.closest?.("a[href]");
    if (!a || !host.root.contains(a)) return;
    if (a.hasAttribute("data-native") || a.hasAttribute("download") || a.target) return;
    const href = a.getAttribute("href") || "";
    if (!href.startsWith("/") || href.startsWith("//")) return;
    const url = new URL(href, location.origin);
    if (url.origin !== location.origin) return;
    if (url.searchParams.get("nojs") === "1") return;
    const next = url.pathname + url.search;
    const cur = location.pathname + location.search;
    if (next === cur && url.hash) return;
    e.preventDefault();
    if (next !== cur) {
      history.pushState(null, "", next + url.hash);
      host.sendRoute(next);
    }
  }

  function setRouteSub(on) {
    if (on === routeOn) return;
    routeOn = on;
    if (on) {
      window.addEventListener("popstate", onPopState);
      document.addEventListener("click", onDocClick);
    } else {
      window.removeEventListener("popstate", onPopState);
      document.removeEventListener("click", onDocClick);
    }
  }

  function onVisibilityChange() {
    if (!visibleOn || typeof document === "undefined") return;
    host.sendVisible(document.visibilityState === "visible");
  }

  function setVisibleSub(on) {
    if (on === visibleOn) return;
    visibleOn = on;
    if (typeof document === "undefined") return;
    if (on) document.addEventListener("visibilitychange", onVisibilityChange);
    else document.removeEventListener("visibilitychange", onVisibilityChange);
  }

  function onOnlineChange() {
    if (!onlineOn) return;
    host.sendOnline(typeof navigator !== "undefined" ? !!navigator.onLine : true);
  }

  function setOnlineSub(on) {
    if (on === onlineOn) return;
    onlineOn = on;
    if (typeof window === "undefined") return;
    if (on) {
      window.addEventListener("online", onOnlineChange);
      window.addEventListener("offline", onOnlineChange);
    } else {
      window.removeEventListener("online", onOnlineChange);
      window.removeEventListener("offline", onOnlineChange);
    }
  }

  function clearFetchEntry(entry) {
    if (entry.timer !== null) { clearTimeout(entry.timer); entry.timer = null; }
  }

  function setFetchTimeout(reqId, ms) {
    const id = typeof reqId === "bigint" ? reqId : BigInt(reqId);
    const entry = fetches.get(id);
    if (!entry || !(ms > 0)) return;
    clearFetchEntry(entry);
    entry.timer = setTimeout(() => {
      entry.timer = null;
      entry.timedOut = true;
      entry.ac.abort();
    }, ms);
  }

  function collectHeaders(resp) {
    const out = [];
    if (!resp.headers || typeof resp.headers.forEach !== "function") return out;
    let used = 0;
    resp.headers.forEach((v, k) => {
      if (out.length >= MAX_RESP_HEADERS) return;
      const name = String(k).toLowerCase();
      const val = String(v);
      const sz = name.length + val.length;
      if (used + sz > MAX_RESP_HEADER_BYTES) return;
      used += sz;
      out.push([name, val]);
    });
    return out;
  }

  async function runFetch(reqId, method, url, contentType, bodyBytes, extraHeaders, timeoutMs = 0) {
    const id = typeof reqId === "bigint" ? reqId : BigInt(reqId);
    const prev = fetches.get(id);
    if (prev) { clearFetchEntry(prev); prev.ac.abort(); }
    const entry = { ac: new AbortController(), timer: null, timedOut: false };
    fetches.set(id, entry);
    if (timeoutMs > 0) setFetchTimeout(id, timeoutMs);
    const release = () => {
      clearFetchEntry(entry);
      if (fetches.get(id) === entry) fetches.delete(id);
    };
    const isAlive = () => (host.isMounted ? host.isMounted() : true);
    const t0 = performance.now();
    const headers = {};
    if (contentType) headers["Content-Type"] = contentType;
    if (Array.isArray(extraHeaders)) {
      for (const [k, v] of extraHeaders) headers[k] = v;
    }
    const init = { method, headers, signal: entry.ac.signal, cache: "no-store" };
    if (bodyBytes && bodyBytes.byteLength > 0 && method !== "GET" && method !== "HEAD") {
      init.body = bodyBytes;
    }
    try {
      const resp = await fetch(url, init);
      const buf = new Uint8Array(await resp.arrayBuffer());
      const respHeaders = collectHeaders(resp);
      const ms = Math.round(performance.now() - t0);
      release();
      if (!isAlive()) return;
      emitTrace("http", () => ({
        method, url, status: resp.status, bytes: buf.byteLength, ms,
        kind: "c.fetch",
        preview: new TextDecoder().decode(buf.subarray(0, 180)),
      }));
      host.sendFetch(id, 1, resp.status, buf, respHeaders);
    } catch (err) {
      const timedOut = entry.timedOut;
      release();
      if (!isAlive()) return;
      if (timedOut) {
        const ms = Math.round(performance.now() - t0);
        emitTrace("http", { method, url, status: 0, bytes: 0, ms, kind: "timeout", preview: "timeout" });
        host.sendFetch(id, 3, 0, new Uint8Array(0));
        return;
      }
      if (err?.name === "AbortError") return;
      const ms = Math.round(performance.now() - t0);
      emitTrace("http", { method, url, status: 0, bytes: 0, ms, kind: "error", preview: String(err) });
      host.sendFetch(id, 0, 0, new Uint8Array(0));
    } finally {
      clearFetchEntry(entry);
    }
  }

  function abortFetch(reqId) {
    const id = typeof reqId === "bigint" ? reqId : BigInt(reqId);
    const entry = fetches.get(id);
    if (entry) {
      fetches.delete(id);
      clearFetchEntry(entry);
      entry.ac.abort();
    }
  }

  function liveFetchIds() {
    return Array.from(fetches.keys());
  }

  function closeStreamEntry(entry) {
    entry.closed = true;
    if (entry.timer !== null) { clearTimeout(entry.timer); entry.timer = null; }
    if (entry.es) { entry.es.close(); entry.es = null; }
  }

  function openSse(key, url, events, gen) {
    closeSse(key);
    const names = [...new Set(Array.isArray(events) && events.length > 0 ? events : ["message"])];
    const entry = { es: null, timer: null, closed: false };
    let retries = 0;
    const connect = () => {
      if (entry.closed || !host.isCurrentGen(gen)) return;
      const es = new EventSource(url);
      entry.es = es;
      es.addEventListener("open", () => {
        if (entry.closed || !host.isCurrentGen(gen)) return;
        retries = 0;
        emitTrace("sse", { name: "open", url, data: "connected" });
        host.sendSse(key, 0, "", "", "");
      });
      for (const name of names) {
        es.addEventListener(name, (ev) => {
          if (entry.closed || !host.isCurrentGen(gen)) return;
          const id = ev.lastEventId || "";
          const data = typeof ev.data === "string" ? ev.data : "";
          emitTrace("sse", () => ({ name, id, data: data.slice(0, 200) }));
          host.sendSse(key, 1, id, name, data);
        });
      }
      es.addEventListener("error", () => {
        if (entry.closed || !host.isCurrentGen(gen)) return;
        retries += 1;
        const closedState = typeof EventSource.CLOSED === "number" ? EventSource.CLOSED : 2;
        if (es.readyState === closedState) {
          es.close();
          if (entry.es === es) entry.es = null;
          host.sendSse(key, 3, "", "", "", 0);
          if (entry.closed || !host.isCurrentGen(gen)) return;
          const delay = Math.min(30000, 1000 * (2 ** Math.min(retries - 1, 5)));
          entry.timer = setTimeout(() => {
            entry.timer = null;
            connect();
          }, delay);
        } else {
          host.sendSse(key, 2, "", "", "", retries);
        }
      });
    };
    streams.set(key, entry);
    connect();
  }

  function closeSse(key) {
    const entry = streams.get(key);
    if (entry) { streams.delete(key); closeStreamEntry(entry); }
  }

  function setTimer(key, ms, gen) {
    cancelTimer(key);
    const id = setTimeout(() => {
      timers.delete(key);
      if (host.isCurrentGen(gen)) host.sendTimer(key);
    }, ms);
    timers.set(key, id);
  }

  function cancelTimer(key) {
    const id = timers.get(key);
    if (id !== undefined) { clearTimeout(id); timers.delete(key); }
  }

  function navigate(url, replace) {
    const parsed = new URL(url, location.origin);
    if (replace) history.replaceState(null, "", url);
    else history.pushState(null, "", url);
    host.sendRoute(parsed.pathname + parsed.search);
  }

  // A worker's message: its JSON with each ArrayBuffer or typed array as {"at", "len"} in the
  // bytes that follow, and each Blob as an object URL, {"url", "size"}.
  function workerMessage(data) {
    const parts = [];
    let total = 0;
    const walk = (v) => {
      if (v instanceof ArrayBuffer || ArrayBuffer.isView(v)) {
        const b = v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
        const at = total;
        parts.push(b);
        total += b.byteLength;
        return { at, len: b.byteLength };
      }
      if (typeof Blob !== "undefined" && v instanceof Blob) return { url: URL.createObjectURL(v), size: v.size };
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === "object") { const o = {}; for (const k of Object.keys(v)) o[k] = walk(v[k]); return o; }
      return v;
    };
    const json = JSON.stringify(walk(data) ?? null);
    const out = new Uint8Array(total);
    let at = 0;
    for (const b of parts) { out.set(b, at); at += b.byteLength; }
    return [json, out];
  }

  function sendWorker(id, w, data) {
    if (workers.get(id) !== w || !host.isMounted()) return;
    const [json, bytes] = workerMessage(data);
    host.sendWorker(id, json, bytes);
  }

  function startWorker(id, url) {
    stopWorker(id);
    const W = typeof Worker !== "undefined" ? Worker : undefined;
    if (!W) { host.sendWorker(id, JSON.stringify({ error: "Workers are unavailable here." }), new Uint8Array(0)); return; }
    let w;
    try { w = new W(url); } catch (err) {
      host.sendWorker(id, JSON.stringify({ error: String(err?.message || err) }), new Uint8Array(0));
      return;
    }
    workers.set(id, w);
    w.onmessage = (e) => sendWorker(id, w, e.data);
    w.onerror = (e) => {
      e?.preventDefault?.();
      sendWorker(id, w, { error: String(e?.message || "The worker failed.") });
    };
  }

  function postWorker(id, field, json, data) {
    const w = workers.get(id);
    if (!w) return;
    let msg;
    try { msg = JSON.parse(json); } catch { return; }
    if (field && msg && typeof msg === "object") {
      msg[field] = data.buffer;
      w.postMessage(msg, [data.buffer]);
    } else w.postMessage(msg);
  }

  function stopWorker(id) {
    const w = workers.get(id);
    if (w) { workers.delete(id); try { w.terminate(); } catch {} }
  }

  // ── Browser subscriptions (pkg/web/browser.blood): kind, a key, and a payload each ──
  const IN_STORED = 32, IN_MEDIA = 33, IN_FRAME = 34, IN_LAYOUT = 35;
  let stored = []; // [key, listener]
  let media = []; // [query, mql, listener]
  let frame = null; // { ids, raf }
  let layout = null; // { ids, ro, onResize, raf }

  function writer(n) {
    const buf = new Uint8Array(n), dv = new DataView(buf.buffer);
    let p = 0;
    return {
      f32(v) { dv.setFloat32(p, v, true); p += 4; return this; },
      u16(v) { dv.setUint16(p, v, true); p += 2; return this; },
      u64(v) { dv.setBigUint64(p, v, true); p += 8; return this; },
      done: () => buf.subarray(0, p),
    };
  }

  function measure(ids) {
    const w = writer(14 + ids.length * 24);
    const win = typeof window !== "undefined" ? window : null;
    w.f32(win?.innerWidth || 0).f32(win?.innerHeight || 0).f32(win?.devicePixelRatio || 1).u16(ids.length);
    for (const id of ids) {
      const r = host.nodeByKey(id)?.getBoundingClientRect?.();
      w.u64(id).f32(r?.left || 0).f32(r?.top || 0).f32(r?.width || 0).f32(r?.height || 0);
    }
    return w.done();
  }

  function sendStored(key) {
    let v = null;
    try { v = localStorage.getItem(key); } catch {}
    const bytes = te.encode(v ?? "");
    const out = new Uint8Array(5 + bytes.byteLength);
    out[0] = v === null ? 0 : 1;
    new DataView(out.buffer).setUint32(1, bytes.byteLength, true);
    out.set(bytes, 5);
    host.sendBrowser(IN_STORED, key, out);
  }

  function setStored(keys, gen) {
    for (const [, fn] of stored) window.removeEventListener("storage", fn);
    stored = [];
    for (const key of keys) {
      const fn = (e) => { if (e.key === key && host.isCurrentGen(gen)) sendStored(key); };
      window.addEventListener("storage", fn);
      stored.push([key, fn]);
      sendStored(key);
    }
  }

  function setMedia(queries, gen) {
    for (const [, mql, fn] of media) mql.removeEventListener?.("change", fn);
    media = [];
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    for (const q of queries) {
      const mql = window.matchMedia(q);
      const send = () => { if (host.isCurrentGen(gen)) host.sendBrowser(IN_MEDIA, q, new Uint8Array([mql.matches ? 1 : 0])); };
      mql.addEventListener?.("change", send);
      media.push([q, mql, send]);
      send();
    }
  }

  function setFrame(on, ids, gen) {
    if (frame) { cancelAnimationFrame(frame.raf); frame = null; }
    if (!on || typeof requestAnimationFrame !== "function") return;
    const f = { ids, raf: 0 };
    const tick = () => {
      if (frame !== f || !host.isMounted() || !host.isCurrentGen(gen)) return;
      f.raf = requestAnimationFrame(tick);
      host.sendBrowser(IN_FRAME, "", measure(f.ids));
    };
    f.raf = requestAnimationFrame(tick);
    frame = f;
  }

  function setLayout(on, ids, gen) {
    if (layout) {
      layout.ro?.disconnect();
      window.removeEventListener("resize", layout.onResize);
      if (layout.raf) cancelAnimationFrame(layout.raf);
      layout = null;
    }
    if (!on || typeof window === "undefined") return;
    const l = { ids, ro: null, onResize: null, raf: 0 };
    const send = () => { l.raf = 0; if (layout === l && host.isMounted() && host.isCurrentGen(gen)) host.sendBrowser(IN_LAYOUT, "", measure(l.ids)); };
    l.onResize = () => { if (!l.raf) l.raf = requestAnimationFrame(send); };
    window.addEventListener("resize", l.onResize);
    if (typeof ResizeObserver === "function") {
      l.ro = new ResizeObserver(l.onResize);
      for (const id of ids) { const el = host.nodeByKey(id); if (el) l.ro.observe(el); }
    }
    layout = l;
    l.onResize();
  }

  function stopSubs() {
    setStored([], 0);
    setMedia([], 0);
    setFrame(false, [], 0);
    setLayout(false, [], 0);
    for (const entry of streams.values()) closeStreamEntry(entry);
    streams.clear();
    for (const id of timers.values()) clearTimeout(id);
    timers.clear();
    setRouteSub(false);
    setVisibleSub(false);
    setOnlineSub(false);
    setShortcuts([], 0);
  }

  function stopAll() {
    for (const entry of fetches.values()) { clearFetchEntry(entry); entry.ac.abort(); }
    fetches.clear();
    for (const w of workers.values()) { try { w.terminate(); } catch {} }
    workers.clear();
    stopSubs();
  }

  return { runFetch, setFetchTimeout, abortFetch, liveFetchIds, openSse, closeSse, setTimer, cancelTimer, navigate, setRouteSub, setVisibleSub, setOnlineSub, setShortcuts, setStored, setMedia, setFrame, setLayout, startWorker, postWorker, stopWorker, stopSubs, stopAll, te };
}