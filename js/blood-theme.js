// blood-theme.js — CSP-safe synchronous pre-paint bootstrap for remembered `data-*` attributes.
// Load as a classic blocking <script> in <head> (never type="module", defer, or async).
(() => {
  const d = document;
  const raw = d.currentScript?.getAttribute("data-bw-theme");
  if (raw) try {
    const root = d.documentElement;
    for (const part of raw.split(",")) {
      const n = part.trim();
      if (/^data-[a-z0-9-]+$/i.test(n)) {
        const v = localStorage.getItem("bw:" + n);
        if (v != null) {
          root.setAttribute(n, v);
          if (n.toLowerCase() == "data-theme" && (v == "dark" || v == "light")) {
            root.style.colorScheme = v;
          }
        }
      }
    }
  } catch {}
})();
