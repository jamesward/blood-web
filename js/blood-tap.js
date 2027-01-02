// blood-tap.js — Tier 1 declarative page actions (zero WASM).
// Copy buttons receive `data-bw-copied="1"` for 1400 ms after a successful clipboard write.
// The label swaps to `data-bw-done` only on text-only buttons; child elements and empty buttons are left alone.
const d = document;
if (!d._bwTap) {
  d._bwTap = 1;
  let pending;
  const w = globalThis;
  const TAB = '[data-bw-tap="tab"]';
  const on = (t, e, f) => t.addEventListener?.(e, f);
  const get = (el, k) => el.getAttribute("data-bw-" + k) || "";
  const set = (el, k, v) => el.setAttribute(k, v);
  const qsa = (s) => [...(d.querySelectorAll?.(s) || [])];
  const by = (k, a, v) => qsa(`[data-bw-tap="${k}"][data-bw-${a}="${CSS.escape(v)}"]`);

  const selectTab = (el, push) => {
    pending = 0;
    const g = get(el, "group"), p = get(el, "panel");
    if (!g || !p || el.disabled) return;
    for (const t of by("tab", "group", g)) {
      set(t, "aria-selected", t == el);
      set(t, "tabindex", (t == el) - 1);
    }
    for (const x of qsa(`[data-bw-panel-group="${CSS.escape(g)}"]`)) x.hidden = get(x, "panel-id") != p;
    const q = push && get(el, "query");
    if (q) try {
      const u = new URL(location.href), s = u.searchParams;
      if (s.get(q) != p) s.set(q, p), history.replaceState(null, "", u);
    } catch {}
  };

  const setDocAttr = (el, save) => {
    const n = get(el, "name"), v = get(el, "value");
    if (/^data-[a-z0-9-]+$/i.test(n)) try {
      if (!save && localStorage.getItem("bw:" + n) != v) return;
      set(d.documentElement, n, v);
      for (const b of by("doc-attr", "name", n)) set(b, "aria-pressed", get(b, "value") == v);
      if (save && get(el, "remember") == "1") localStorage.setItem("bw:" + n, v);
    } catch {}
  };

  const syncTabs = () => {
    pending = 0;
    const sp = new URLSearchParams(w.location?.search);
    for (const el of qsa(TAB)) {
      const q = get(el, "query"), v = sp.get(q);
      if (q && (v ? v == get(el, "panel") : el._bw0)) selectTab(el);
    }
  };

  for (const el of qsa('[data-bw-tap="doc-attr"][data-bw-remember="1"]')) setDocAttr(el);
  for (const el of qsa(TAB + '[aria-selected="true"]')) el._bw0 = 1, selectTab(el);
  syncTabs();

  on(w, "popstate", syncTabs);
  on(w, "pageshow", syncTabs);
  on(d, "prerenderingchange", syncTabs);

  on(d, "click", (e) => {
    const el = !e.defaultPrevented && e.target?.closest?.("[data-bw-tap]");
    if (!el) return;
    const k = get(el, "tap");
    if (k == "tab") selectTab(el, 1);
    if (k == "copy") {
      const swap = !el.firstElementChild && el.textContent.trim();
      navigator.clipboard?.writeText?.(get(el, k))?.then(() => {
        if (swap) el._bwO ||= el.textContent, el.textContent = get(el, "done") || "Copied";
        set(el, "data-bw-copied", 1);
        clearTimeout(el._bwT);
        el._bwT = setTimeout(() => {
          if (swap) el.textContent = el._bwO;
          el.removeAttribute("data-bw-copied");
        }, 1400);
      }, () => {});
    }
    if (k == "toggle") {
      const t = d.getElementById?.(get(el, "target"));
      if (t) set(el, "aria-expanded", !(t.hidden = !t.hidden));
    }
    if (k == "doc-attr") setDocAttr(el, 1);
  });

  on(d, "keydown", (e) => {
    const k = e.key, step = (k == "ArrowRight") - (k == "ArrowLeft");
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || (!step && k != "Home" && k != "End")) return;
    const el = e.target?.closest?.(TAB), g = el && get(el, "group");
    if (!g) return;
    const tabs = by("tab", "group", g).filter((t) => !t.disabled), n = tabs.length, i = tabs.indexOf(el);
    if (!n || (step && i < 0)) return;
    const next = tabs.at(step ? (i + step) % n : k == "Home" ? 0 : -1);
    e.preventDefault();
    next.focus?.();
    selectTab(next, !e.repeat);
    pending = e.repeat && next;
  });

  on(d, "keyup", () => pending && selectTab(pending, 1));
}
