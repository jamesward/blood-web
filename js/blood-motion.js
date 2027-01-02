// blood-motion.js — pre-paint layout measurement (`v.follow`), resize re-measure, and `rAF` spring stepping.
const ZERO_KF = { translate: "0px 0px" };
function supportsLinear() {
  return typeof CSS !== "undefined" && !!CSS.supports?.("animation-timing-function", "linear(0, 0.5, 1)");
}

export function createMotion(host) {
  let rafId = 0;
  let resizeRafId = 0;
  let lastTs = 0;
  let active = false;
  let lastAims = [];
  let listeningResize = false;
  let observed = new Set();
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => scheduleRemeasure()) : null;
  const frameBuf = new Uint8Array(4);
  const frameDv = new DataView(frameBuf.buffer);
  let layoutBuf = new Uint8Array(0);
  let layoutDv = null;
  const setS = (el, p, v) => el?.style?.setProperty?.(p, v);

  function readEdge(el, container, edge, rectOf) {
    const r = rectOf(el);
    const c = container ? rectOf(container) : { left: 0, top: 0 };
    const cl = c.left + (container?.clientLeft || 0);
    const ct = c.top + (container?.clientTop || 0);
    switch (edge) {
      case 0: case 4: return r.left - cl;
      case 1: return r.top - ct;
      case 2: case 5: return r.right - cl;
      case 3: return r.bottom - ct;
      case 6: return r.width;
      case 7: return r.height;
      case 8: return r.left - cl + r.width / 2;
      case 9: return r.top - ct + r.height / 2;
      default: return 0;
    }
  }

  function measureNow(aims) {
    if (!aims.length) return;
    const rects = new Map();
    const rectOf = (el) => {
      let r = rects.get(el);
      if (!r) rects.set(el, r = el.getBoundingClientRect());
      return r;
    };
    const need = 4 + aims.length * 12;
    if (layoutBuf.byteLength < need) {
      layoutBuf = new Uint8Array(need);
      layoutDv = new DataView(layoutBuf.buffer);
    }
    let n = 0;
    for (const a of aims) {
      const target = host.nodeByKey(a.targetKey);
      if (!target || typeof target.getBoundingClientRect !== "function") continue;
      const container = a.containerKey !== 0n ? host.nodeByKey(a.containerKey) : null;
      const off = 4 + n++ * 12;
      layoutDv.setBigUint64(off, a.springId, true);
      layoutDv.setFloat32(off + 8, readEdge(target, container, a.edge, rectOf), true);
    }
    if (!n) return;
    layoutDv.setUint32(0, n, true);
    host.sendLayout(layoutBuf.subarray(0, 4 + n * 12));
  }

  function scheduleRemeasure() {
    if (!lastAims.length || resizeRafId || typeof requestAnimationFrame !== "function") return;
    resizeRafId = requestAnimationFrame(() => {
      resizeRafId = 0;
      if (lastAims.length) measureNow(lastAims);
    });
  }

  function syncObservers(aims) {
    if (ro) {
      const next = new Set();
      for (const a of aims) {
        const t = host.nodeByKey(a.targetKey);
        if (t && t.nodeType === 1) next.add(t);
        if (a.containerKey !== 0n) {
          const c = host.nodeByKey(a.containerKey);
          if (c && c.nodeType === 1) next.add(c);
        }
      }
      for (const el of observed) {
        if (!next.has(el)) ro.unobserve(el);
      }
      for (const el of next) {
        if (!observed.has(el)) ro.observe(el);
      }
      observed = next;
    }
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      if (aims.length && !listeningResize) {
        window.addEventListener("resize", scheduleRemeasure, { passive: true });
        listeningResize = true;
      } else if (!aims.length && listeningResize) {
        window.removeEventListener("resize", scheduleRemeasure);
        listeningResize = false;
      }
    }
  }

  function measure(aims) {
    lastAims = aims.slice();
    syncObservers(lastAims);
    measureNow(lastAims);
  }

  function clearAims() {
    if (!lastAims.length && !listeningResize && observed.size === 0) return;
    lastAims = [];
    if (resizeRafId && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(resizeRafId);
      resizeRafId = 0;
    }
    if (ro) { ro.disconnect(); observed.clear(); }
    if (listeningResize && typeof window !== "undefined") {
      window.removeEventListener("resize", scheduleRemeasure);
      listeningResize = false;
    }
  }

  function tick(ts) {
    rafId = 0;
    if (!active) return;
    const dt = lastTs ? Math.min(0.064, Math.max(0.001, (ts - lastTs) / 1000)) : 0.016;
    lastTs = ts;
    frameDv.setFloat32(0, dt, true);
    const ran = host.sendFrame(frameBuf);
    if (!ran) {
      active = false;
      lastTs = 0;
    }
  }

  function setNeedFrame(on) {
    active = !!on;
    if (active && !rafId) {
      rafId = requestAnimationFrame(tick);
    } else if (!active) {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      lastTs = 0;
    }
  }

  const hasLinear = supportsLinear();
  const easingCache = new Map();
  const flipState = new Map();
  const enterAnims = new Map();
  const ownedBy = new Map();
  const exitGhosts = new Set();
  const pinnedParents = new Map();

  function trackOwned(owner, t) {
    let set = ownedBy.get(owner);
    if (!set) { set = new Set(); ownedBy.set(owner, set); }
    set.add(t);
  }

  function untrackOwned(owner, t) {
    if (flipState.get(t)?.owner === owner || enterAnims.get(t)?.owner === owner) return;
    const set = ownedBy.get(owner);
    if (!set) return;
    set.delete(t);
    if (!set.size) ownedBy.delete(owner);
  }

  function isReduced() {
    return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  }

  function clampDur(dur) {
    return !Number.isFinite(dur) || !(dur > 0.01) ? 0.01 : dur > 1e6 ? 1e6 : dur;
  }

  function omega(dur) {
    return 6.2831855 / clampDur(dur);
  }

  function zeta(bounce) {
    const b = bounce !== bounce ? 0 : bounce > 0.999 ? 0.999 : bounce < -0.999 ? -0.999 : bounce;
    return b >= 0 ? 1 - b : 1 / (1 + b);
  }

  // Exact closed-form spring step toward target 0 without rest snap (matches pkg/motion/spring.blood).
  function evalSpring(x, v, dur, bounce, dt) {
    if (!Number.isFinite(dur) || !Number.isFinite(x) || !Number.isFinite(v) || (x === 0 && v === 0)) {
      return [0, 0];
    }
    if (dt <= 0) return [x, v];
    const w = omega(dur);
    const z = zeta(bounce);
    if (!(w > 0) || !Number.isFinite(w) || !(z > 0) || !Number.isFinite(z)) return [0, 0];
    let nx, nv;
    if (Math.abs(z - 1) < 1e-4) {
      const b = v + w * x;
      const e = Math.exp(-w * dt);
      nx = (x + b * dt) * e;
      nv = (v - w * b * dt) * e;
    } else if (z < 1) {
      const sigma = z * w;
      const wd = w * Math.sqrt(1 - z * z);
      if (!(sigma > 0) || !(wd > 0)) return [0, 0];
      const b = (v + sigma * x) / wd;
      const vs = -(x * wd) - sigma * b;
      const e = Math.exp(-sigma * dt);
      const s = Math.sin(wd * dt);
      const c = Math.cos(wd * dt);
      nx = e * (x * c + b * s);
      nv = e * (v * c + vs * s);
    } else {
      const root = Math.sqrt(z * z - 1);
      const sum = z + root;
      const slow = -w / sum;
      const fast = -(w * sum);
      const gap = slow - fast;
      if (!(slow < 0) || !(gap > 0) || !Number.isFinite(fast)) return [0, 0];
      const xSlow = (v - fast * x) / gap;
      const xFast = (slow * x - v) / gap;
      const dx1 = xSlow * Math.exp(slow * dt);
      const dx2 = xFast * Math.exp(fast * dt);
      nx = dx1 + dx2;
      nv = dx1 * slow + dx2 * fast;
    }
    if (!Number.isFinite(nx) || !Number.isFinite(nv)) return [0, 0];
    return [nx, nv];
  }

  function stepSpring(x, v, dur, bounce, dt) {
    const res = evalSpring(x, v, dur, bounce, dt);
    if (dt <= 0 || (res[0] === 0 && res[1] === 0)) return res;
    const w = omega(dur);
    if (Math.abs(res[0]) < 0.25 && Math.abs(res[1]) < 0.25 * w) return [0, 0];
    return res;
  }

  function buildLinearEasing(q0, qv0, dur, bounce, totalS) {
    let s = "linear(0";
    for (let i = 1; i < 20; i++) {
      const e = 1 - evalSpring(q0, qv0, dur, bounce, (i / 20) * totalS)[0] / q0;
      if (!Number.isFinite(e) || Math.abs(e) > 50) return null;
      s += `, ${+e.toFixed(4)}`;
    }
    return s + ", 1)";
  }

  function springMaxS(dur, bounce) {
    return Math.min(3.0, Math.max(0.12, clampDur(dur) * (zeta(bounce) < 0.5 ? 6 : 3)));
  }

  function settleS(maxS, done) {
    for (let k = 1; k <= 48; k++) {
      const t = (k / 48) * maxS;
      if (done(t)) return Math.max(0.032, t);
    }
    return Math.max(0.032, maxS);
  }

  function cachedLinear(q0, v0, dur, bounce, totalS, duration) {
    if (v0 !== 0) return buildLinearEasing(q0, v0, dur, bounce, totalS);
    const ek = `${dur},${bounce},${duration}`;
    let easing = easingCache.get(ek);
    if (easing === undefined) {
      easing = buildLinearEasing(1, 0, dur, bounce, totalS);
      if (easing !== null) {
        if (easingCache.size >= 64) easingCache.clear();
        easingCache.set(ek, easing);
      }
    }
    return easing;
  }

  function sampleFlip(x0, y0, vx0, vy0, dur, bounce, cache) {
    const key = `${x0.toFixed(2)},${y0.toFixed(2)},${vx0.toFixed(1)},${vy0.toFixed(1)},${dur},${bounce}`;
    const hit = cache.get(key);
    if (hit) return hit;
    const maxS = springMaxS(dur, bounce);
    if (hasLinear) {
      const collinear =
        (vx0 === 0 && vy0 === 0) ||
        (x0 === 0 && vx0 === 0) ||
        (y0 === 0 && vy0 === 0) ||
        Math.abs(x0 * vy0 - y0 * vx0) <= 1e-3 * Math.hypot(x0, y0) * Math.hypot(vx0, vy0);
      if (collinear) {
        const useX = Math.abs(x0) >= Math.abs(y0);
        const q0 = useX ? x0 : y0;
        const qv0 = useX ? vx0 : vy0;
        if (Math.abs(q0) >= 0.25) {
          const totalS = settleS(maxS, (t) => {
            const [sq, svq] = stepSpring(q0, qv0, dur, bounce, t);
            return sq === 0 && svq === 0;
          });
          const duration = Math.round(totalS * 1000);
          const easing = cachedLinear(q0, qv0, dur, bounce, totalS, duration);
          if (easing !== null) {
            const res = {
              keyframes: [{ translate: `${x0.toFixed(2)}px ${y0.toFixed(2)}px` }, ZERO_KF],
              duration,
              easing,
            };
            cache.set(key, res);
            return res;
          }
        }
      }
    }
    const totalS = settleS(maxS, (t) => {
      const [sx, svx] = stepSpring(x0, vx0, dur, bounce, t);
      const [sy, svy] = stepSpring(y0, vy0, dur, bounce, t);
      return sx === 0 && svx === 0 && sy === 0 && svy === 0;
    });
    const keyframes = new Array(33);
    keyframes[0] = { translate: `${x0.toFixed(2)}px ${y0.toFixed(2)}px` };
    for (let i = 1; i < 32; i++) {
      const t = (i / 32) * totalS;
      const [sx] = evalSpring(x0, vx0, dur, bounce, t);
      const [sy] = evalSpring(y0, vy0, dur, bounce, t);
      keyframes[i] = { translate: `${sx.toFixed(2)}px ${sy.toFixed(2)}px` };
    }
    keyframes[32] = ZERO_KF;
    const res = { keyframes, duration: Math.round(totalS * 1000), easing: "linear" };
    cache.set(key, res);
    return res;
  }

  function elementChildren(parent) {
    if (!parent) return null;
    if (parent.children !== undefined) return parent.children;
    return parent.childNodes ? Array.prototype.filter.call(parent.childNodes, (n) => n.nodeType === 1) : null;
  }

  function targetsOf(ch, sel) {
    if (!sel) return [ch];
    try {
      const list = ch.querySelectorAll ? Array.from(ch.querySelectorAll(sel)) : [];
      if (list.length <= 1) return list;
      const set = new Set(list);
      const out = [];
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        let p = el.parentNode;
        let nested = false;
        while (p && p !== ch) {
          if (set.has(p)) { nested = true; break; }
          p = p.parentNode;
        }
        if (!nested) out.push(el);
      }
      return out;
    } catch { return []; }
  }

  function clearFlip(t) {
    const st = flipState.get(t);
    if (!st) return;
    flipState.delete(t);
    untrackOwned(st.owner, t);
    st.anim?.cancel?.();
  }

  function currentPose(st) {
    const elapsed = Math.max(0, (Number(st.anim?.currentTime) || 0) / 1000);
    const [cx, cvx] = stepSpring(st.x0, st.vx0, st.dur, st.bounce, elapsed);
    const [cy, cvy] = stepSpring(st.y0, st.vy0, st.dur, st.bounce, elapsed);
    return [cx, cvx, cy, cvy];
  }

  function cancelEnter(t) {
    const rec = enterAnims.get(t);
    if (!rec) return;
    enterAnims.delete(t);
    untrackOwned(rec.owner, t);
    rec.anim.cancel?.();
  }

  function clearNode(t) {
    if (flipState.has(t)) clearFlip(t);
    if (enterAnims.has(t)) cancelEnter(t);
  }

  function collectOwned(out, owner, keep) {
    const set = ownedBy.get(owner);
    if (!set) return;
    const isArr = Array.isArray(keep);
    for (const t of set) {
      if (!keep || (isArr ? !keep.includes(t) : t !== keep)) out.push(t);
    }
  }

  function queueUpdate(updates, t, owner, dx, dy, dur, bounce, axis) {
    const prev = flipState.get(t);
    const running = !!(prev && (!prev.anim || prev.anim.playState === "running" || prev.anim.playState === undefined));
    if (running && Math.abs(axis === 1 ? 0 : dx) < 0.25 && Math.abs(axis === 2 ? 0 : dy) < 0.25 && prev.axis === axis && prev.dur === dur && prev.bounce === bounce) {
      return;
    }
    let cx = 0, cvx = 0, cy = 0, cvy = 0;
    if (running) [cx, cvx, cy, cvy] = currentPose(prev);
    const nx = axis === 1 ? 0 : cx - dx;
    const ny = axis === 2 ? 0 : cy - dy;
    const vx = axis === 1 ? 0 : cvx;
    const vy = axis === 2 ? 0 : cvy;
    if (prev || Math.abs(nx) >= 0.25 || Math.abs(ny) >= 0.25) {
      updates.push({ t, owner, nx, ny, vx, vy, dur, bounce, axis });
    }
  }

  function restoreParentPos(parent, pp) {
    const st = parent.style;
    if (!st) return;
    if (st.getPropertyValue && st.getPropertyValue("position") !== "relative") return;
    if (pp.orig) st.setProperty?.("position", pp.orig, pp.pri);
    else st.removeProperty?.("position");
  }

  function scrubControl(el) {
    el.removeAttribute?.("name");
    el.removeAttribute?.("form");
    el.disabled = true;
  }

  function scrubGhost(ghost) {
    ghost.removeAttribute?.("id");
    const tag = ghost.tagName;
    if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA" || tag === "BUTTON") scrubControl(ghost);
    if (ghost.querySelectorAll) {
      for (const el of ghost.querySelectorAll("[id]")) el.removeAttribute?.("id");
      for (const el of ghost.querySelectorAll("input,select,textarea,button")) scrubControl(el);
    }
  }

  function removeGhost(rec) {
    if (!exitGhosts.delete(rec)) return;
    rec.anim?.cancel?.();
    rec.ghost.parentNode?.removeChild?.(rec.ghost);
    const pp = pinnedParents.get(rec.parent);
    if (pp && --pp.count <= 0) {
      pinnedParents.delete(rec.parent);
      restoreParentPos(rec.parent, pp);
    }
  }

  function clearParentGhosts(parent) {
    for (const rec of [...exitGhosts]) {
      if (rec.parent === parent) removeGhost(rec);
    }
  }

  function flipCapture(parent, dur, bounce, flags, sel = "") {
    const axis = flags & 3;
    const respectReduced = (flags & 4) !== 0;
    const fadeEnter = (flags & 8) !== 0;
    const fadeExit = (flags & 32) !== 0;
    if (respectReduced && isReduced()) {
      const kids = elementChildren(parent);
      if (kids) {
        const drop = [];
        for (let i = 0; i < kids.length; i++) {
          if (!kids[i].__bwGhost) collectOwned(drop, kids[i], null);
        }
        for (let i = 0; i < drop.length; i++) clearNode(drop[i]);
      }
      clearParentGhosts(parent);
      return null;
    }
    if (!parent || parent.isConnected === false || typeof parent.getBoundingClientRect !== "function") return null;
    const kids = elementChildren(parent);
    if (!kids || !kids.length) return null;
    const pr = parent.getBoundingClientRect();
    const ox = pr.left - (parent.scrollLeft || 0);
    const oy = pr.top - (parent.scrollTop || 0);
    const rects = new Map();
    for (let i = 0; i < kids.length; i++) {
      const ch = kids[i];
      if (ch.__bwGhost || typeof ch.getBoundingClientRect !== "function") continue;
      const r = ch.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      const cellWidths = fadeExit && ch.tagName === "TR" && ch.children
        ? Array.from(ch.children, (td) => td.getBoundingClientRect?.().width ?? td.offsetWidth ?? 0)
        : null;
      const poses = fadeExit && sel && flipState.size
        ? targetsOf(ch, sel).map((t) => { const p = flipState.get(t); return p ? currentPose(p) : null; })
        : null;
      rects.set(ch, [r.left - ox, r.top - oy, r.width, r.height, cellWidths, poses]);
    }
    if (!rects.size) return null;
    return { parent, rects, dur, bounce, axis, fadeEnter, fadeExit, sel };
  }

  function flipPlay(captures) {
    const cache = new Map();
    const cleanup = [];
    const updates = [];
    const enters = [];
    const exits = [];
    const deadParents = [];
    const pinParents = [];
    // Pass 1: reads only across all captured containers (zero layout thrashing).
    for (const { parent, rects, dur, bounce, axis, fadeEnter, fadeExit, sel } of captures) {
      if (parent.isConnected === false) {
        for (const ch of rects.keys()) collectOwned(cleanup, ch, null);
        deadParents.push(parent);
        continue;
      }
      const pr = parent.getBoundingClientRect();
      const ox = pr.left - (parent.scrollLeft || 0);
      const oy = pr.top - (parent.scrollTop || 0);
      const cl = parent.clientLeft || 0;
      const ct = parent.clientTop || 0;
      let needRel = false;
      for (const [ch, [x0, y0, w0, h0, cellWidths, poses]] of rects) {
        if (ch.parentNode !== parent || ch.isConnected === false) {
          if (fadeExit && ch.isConnected === false && typeof ch.cloneNode === "function" && typeof parent.appendChild === "function") {
            exits.push({ parent, ch, x: x0 - cl, y: y0 - ct, w: w0, h: h0, cellWidths, sel, poses });
            needRel = true;
          }
          collectOwned(cleanup, ch, null);
          continue;
        }
        const r = ch.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) {
          collectOwned(cleanup, ch, null);
          continue;
        }
        const dx = (r.left - ox) - x0;
        const dy = (r.top - oy) - y0;
        if (!sel) {
          collectOwned(cleanup, ch, ch);
          queueUpdate(updates, ch, ch, dx, dy, dur, bounce, axis);
        } else {
          const ts = targetsOf(ch, sel);
          collectOwned(cleanup, ch, ts);
          for (let i = 0; i < ts.length; i++) {
            queueUpdate(updates, ts[i], ch, dx, dy, dur, bounce, axis);
          }
        }
      }
      if (needRel && !pinnedParents.has(parent)) {
        const pos = typeof getComputedStyle === "function" ? getComputedStyle(parent)?.position : "";
        if (pos === "static") pinParents.push({ parent, orig: parent.style?.getPropertyValue?.("position") || "", pri: parent.style?.getPropertyPriority?.("position") || "" });
      }
      if (fadeEnter) {
        const kids = elementChildren(parent);
        if (kids) {
          for (let i = 0; i < kids.length; i++) {
            const ch = kids[i];
            if (ch.__bwGhost || rects.has(ch)) continue;
            if (typeof ch.getBoundingClientRect === "function") {
              const r = ch.getBoundingClientRect();
              if (r.width === 0 && r.height === 0) continue;
            }
            if (!sel) {
              enters.push([ch, ch]);
            } else {
              const ts = targetsOf(ch, sel);
              for (let j = 0; j < ts.length; j++) enters.push([ts[j], ch]);
            }
          }
        }
      }
    }
    // Pass 2: writes only.
    for (const p of deadParents) clearParentGhosts(p);
    for (const t of cleanup) clearNode(t);
    for (const { parent, orig, pri } of pinParents) {
      if (!pinnedParents.has(parent)) {
        setS(parent, "position", "relative");
        pinnedParents.set(parent, { count: 0, orig, pri });
      }
    }
    for (const { t, owner, nx, ny, vx, vy, dur, bounce, axis } of updates) {
      clearFlip(t);
      const w = omega(dur);
      if (Math.abs(nx) < 0.25 && Math.abs(ny) < 0.25 && Math.abs(vx) < 0.25 * w && Math.abs(vy) < 0.25 * w) continue;
      if (typeof t.animate !== "function") continue;
      const { keyframes, duration, easing } = sampleFlip(nx, ny, vx, vy, dur, bounce, cache);
      const anim = t.animate(keyframes, animCtrls.has(t) ? { duration, easing, composite: "add" } : { duration, easing });
      if (anim) {
        const rec = { anim, x0: nx, y0: ny, vx0: vx, vy0: vy, dur, bounce, axis, owner };
        flipState.set(t, rec);
        trackOwned(owner, t);
        const done = () => {
          if (flipState.get(t) === rec) {
            flipState.delete(t);
            untrackOwned(owner, t);
          }
        };
        anim.onfinish = done;
        anim.oncancel = done;
      }
    }
    for (const [t, owner] of enters) {
      cancelEnter(t);
      const anim = t.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 180, easing: "ease-out" });
      if (anim) {
        const rec = { anim, owner };
        enterAnims.set(t, rec);
        trackOwned(owner, t);
        const done = () => {
          if (enterAnims.get(t) === rec) {
            enterAnims.delete(t);
            untrackOwned(owner, t);
          }
        };
        anim.onfinish = done;
        anim.oncancel = done;
      }
    }
    for (const { parent, ch, x, y, w, h, cellWidths, sel, poses } of exits) {
      const ghost = ch.cloneNode(true);
      if (!ghost || typeof ghost.animate !== "function") continue;
      scrubGhost(ghost);
      ghost.__bwGhost = true;
      ghost.inert = true;
      ghost.setAttribute?.("aria-hidden", "true");
      if (!sel) {
        setS(ghost, "translate", "none");
        setS(ghost, "transform", "none");
      }
      setS(ghost, "position", "absolute");
      setS(ghost, "left", `${x.toFixed(2)}px`);
      setS(ghost, "top", `${y.toFixed(2)}px`);
      setS(ghost, "width", `${w.toFixed(2)}px`);
      setS(ghost, "height", `${h.toFixed(2)}px`);
      setS(ghost, "margin", "0");
      setS(ghost, "box-sizing", "border-box");
      setS(ghost, "pointer-events", "none");
      if (cellWidths && ghost.children) {
        setS(ghost, "display", "table");
        setS(ghost, "table-layout", "fixed");
        const n = Math.min(cellWidths.length, ghost.children.length);
        for (let k = 0; k < n; k++) {
          const c = ghost.children[k];
          setS(c, "width", `${cellWidths[k].toFixed(2)}px`);
          setS(c, "box-sizing", "border-box");
        }
      }
      if (sel && poses) {
        const gts = targetsOf(ghost, sel);
        for (let k = 0; k < gts.length; k++) {
          if (poses[k]) setS(gts[k], "translate", `${poses[k][0].toFixed(2)}px ${poses[k][2].toFixed(2)}px`);
        }
      }
      parent.appendChild(ghost);
      const anim = ghost.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 180, easing: "ease-out", fill: "forwards" });
      if (!anim) { ghost.parentNode?.removeChild?.(ghost); continue; }
      const pp = pinnedParents.get(parent);
      if (pp) pp.count++;
      const rec = { ghost, anim, parent };
      exitGhosts.add(rec);
      const done = () => { if (exitGhosts.has(rec)) removeGhost(rec); };
      anim.onfinish = done;
      anim.oncancel = done;
    }
    for (const { parent } of pinParents) {
      const pp = pinnedParents.get(parent);
      if (pp && pp.count === 0) {
        pinnedParents.delete(parent);
        restoreParentPos(parent, pp);
      }
    }
  }

  // ── Compositor-first View.animate (OP_ANIMATE = 51) ────────────────────────
  const UNITS = ["px", "em", "rem", "ch", "%", "deg", "vw", "vh", ""];
  const SCALAR_EPS = 0.002;
  const animCtrls = new Map();

  function supportsComposite() {
    return typeof KeyframeEffect !== "undefined" && !!KeyframeEffect?.prototype && "composite" in KeyframeEffect.prototype;
  }

  function sampleScalar(q0, v0, dur, bounce) {
    const w = omega(dur);
    const totalS = settleS(springMaxS(dur, bounce), (t) => {
      const [sq, sv] = evalSpring(q0, v0, dur, bounce, t);
      return Math.abs(sq) < SCALAR_EPS && Math.abs(sv) < SCALAR_EPS * w;
    });
    const duration = Math.round(totalS * 1000);
    if (supportsLinear() && Math.abs(q0) >= SCALAR_EPS) {
      const easing = cachedLinear(q0, v0, dur, bounce, totalS, duration);
      if (easing !== null) return { values: [q0, 0], duration, easing };
    }
    const values = new Array(33);
    values[0] = q0;
    for (let i = 1; i < 32; i++) {
      values[i] = evalSpring(q0, v0, dur, bounce, (i / 32) * totalS)[0];
    }
    values[32] = 0;
    return { values, duration, easing: "linear" };
  }

  function restOf(spec) {
    if (spec.flags & 1) return spec.from;
    return spec.prop === 2 || spec.prop === 4 ? 1 : 0;
  }

  function shouldSnap(spec) {
    if (!isReduced()) return false;
    if (spec.lane === 2) return false; // Essential
    if (spec.lane === 1) return spec.prop !== 4; // Fade: opacity only
    return true; // Geometry
  }

  function makeKeyframe(spec, val, base) {
    const u = UNITS[spec.unit] ?? "";
    const v = Number.isFinite(val) ? val : (Number.isFinite(base) ? base : (spec.prop === 2 || spec.prop === 4 ? 1 : 0));
    const b = Number.isFinite(base) ? base : 0;
    switch (spec.prop) {
      case 0: { const d = v - b; return { translate: `${+(Number.isFinite(d) ? d : 0).toFixed(3)}${u} 0px` }; }
      case 1: { const d = v - b; return { translate: `0px ${+(Number.isFinite(d) ? d : 0).toFixed(3)}${u}` }; }
      case 2: return { scale: `${+v.toFixed(4)}` };
      case 3: return { rotate: `${+v.toFixed(3)}${u}` };
      default: return { opacity: +Math.max(0, Math.min(1, v)).toFixed(4) };
    }
  }

  function slotPose(slot) {
    const a = slot.anim;
    if (!a || a.playState === "finished" || a.playState === "idle") return [slot.target, 0];
    const elapsed = Math.max(0, (Number(a.currentTime) || 0) / 1000);
    const [q, v] = evalSpring(slot.q0, slot.v0, slot.dur, slot.bounce, elapsed);
    return [slot.target + q, v];
  }

  function cancelSlot(slot) {
    const a = slot.anim;
    if (!a) return;
    slot.anim = null;
    a.onfinish = null;
    a.oncancel = null;
    a.cancel?.();
  }

  function driveSlot(el, slot, cur, curV, target, base, dur, bounce, mode) {
    cancelSlot(slot);
    slot.target = target;
    slot.base = base;
    slot.dur = dur;
    slot.bounce = bounce;
    const isAdd = slot.spec.prop === 0 || slot.spec.prop === 1;
    const hold = () => {
      slot.q0 = 0;
      slot.v0 = 0;
      if (mode === "enter" && target !== base) {
        const kf = makeKeyframe(slot.spec, target, base);
        const opts = isAdd ? { duration: 0, fill: "forwards", composite: "add" } : { duration: 0, fill: "forwards" };
        const a = el.animate([kf, kf], opts) || null;
        // Prevent WAAPI from auto-removing sibling fill:forwards slots on the same property (e.g. X + Y translate).
        a?.persist?.();
        slot.anim = a;
      }
    };
    if (shouldSnap(slot.spec)) { hold(); return; }
    const q0 = cur - target;
    const v0 = curV;
    const w = omega(dur);
    if (Math.abs(q0) < SCALAR_EPS && Math.abs(v0) < SCALAR_EPS * w) { hold(); return; }
    const { values, duration, easing } = sampleScalar(q0, v0, dur, bounce);
    const keyframes = new Array(values.length);
    for (let i = 0; i < values.length; i++) keyframes[i] = makeKeyframe(slot.spec, target + values[i], base);
    const fill = mode === "always" ? "none" : "forwards";
    const opts = isAdd ? { duration, easing, fill, composite: "add" } : { duration, easing, fill };
    const anim = el.animate(keyframes, opts);
    slot.q0 = q0;
    slot.v0 = v0;
    slot.anim = anim || null;
    if (!anim) return;
    if (fill === "forwards") anim.persist?.();
    anim.onfinish = () => {
      if (slot.anim !== anim) return;
      slot.q0 = 0;
      slot.v0 = 0;
      if (mode === "exit") {
        slot.anim = null;
        anim.oncancel = null;
        anim.cancel?.();
      } else if (mode === "always") {
        slot.anim = null;
      }
    };
    anim.oncancel = () => {
      if (slot.anim !== anim) return;
      slot.anim = null;
      slot.q0 = 0;
      slot.v0 = 0;
    };
  }

  function triggerWhen(el, ctrl, when, on) {
    const bit = 1 << (when - 1);
    if (on) ctrl.active |= bit;
    else ctrl.active &= ~bit;
    for (const slot of ctrl.slots.values()) {
      const s = slot.spec;
      if (s.when !== when) continue;
      const base = restOf(s);
      const [cur, curV] = slotPose(slot);
      if (on) driveSlot(el, slot, cur, curV, s.to, base, s.enterDur, s.enterBounce, "enter");
      else driveSlot(el, slot, cur, curV, base, base, s.exitDur, s.exitBounce, "exit");
    }
  }

  const TRIGGER_EVENTS = [
    [1, [["pointerenter", true], ["pointerleave", false]]],
    [2, [["pointerdown", true], ["pointerup", false], ["pointercancel", false]]],
    [3, [["focusin", true], ["focusout", false]]],
  ];

  function clearWinRelease(ctrl) {
    const fn = ctrl.releaseWin;
    if (!fn) return;
    ctrl.releaseWin = null;
    if (typeof window !== "undefined") {
      window.removeEventListener?.("pointerup", fn, { capture: true });
      window.removeEventListener?.("pointercancel", fn, { capture: true });
    }
  }

  function syncListeners(el, ctrl, nextMask) {
    if (ctrl.mask === nextMask) return;
    for (const [when, evs] of TRIGGER_EVENTS) {
      const bit = 1 << (when - 1);
      const had = (ctrl.mask & bit) !== 0;
      const want = (nextMask & bit) !== 0;
      if (had === want) continue;
      if (want) {
        const list = [];
        for (const [name, on] of evs) {
          const fn = when === 2
            ? (on
              ? () => {
                  if (!ctrl.releaseWin && typeof window !== "undefined" && typeof window.addEventListener === "function") {
                    const up = () => {
                      clearWinRelease(ctrl);
                      if (ctrl.active & 2) triggerWhen(el, ctrl, 2, false);
                    };
                    ctrl.releaseWin = up;
                    window.addEventListener("pointerup", up, { passive: true, capture: true });
                    window.addEventListener("pointercancel", up, { passive: true, capture: true });
                  }
                  triggerWhen(el, ctrl, 2, true);
                }
              : () => {
                  clearWinRelease(ctrl);
                  if (ctrl.active & 2) triggerWhen(el, ctrl, 2, false);
                })
            : () => triggerWhen(el, ctrl, when, on);
          el.addEventListener?.(name, fn, { passive: true });
          list.push([name, fn]);
        }
        ctrl.listeners.set(when, list);
      } else {
        if (when === 2) clearWinRelease(ctrl);
        const list = ctrl.listeners.get(when);
        if (list) {
          for (const [name, fn] of list) el.removeEventListener?.(name, fn);
          ctrl.listeners.delete(when);
        }
        ctrl.active &= ~bit;
        ctrl.owned &= ~bit;
      }
    }
    ctrl.mask = nextMask;
  }

  function dropAnim(el) {
    const ctrl = animCtrls.get(el);
    if (!ctrl) return;
    animCtrls.delete(el);
    syncListeners(el, ctrl, 0);
    for (const slot of ctrl.slots.values()) cancelSlot(slot);
    ctrl.slots.clear();
  }

  function drop(el) {
    if (!el) {
      for (const k of [...animCtrls.keys()]) dropAnim(k);
      for (const t of [...flipState.keys()]) clearFlip(t);
      for (const t of [...enterAnims.keys()]) cancelEnter(t);
      ownedBy.clear();
      for (const rec of [...exitGhosts]) removeGhost(rec);
      for (const [parent, pp] of pinnedParents) restoreParentPos(parent, pp);
      pinnedParents.clear();
      return;
    }
    dropAnim(el);
    clearNode(el);
    const owned = ownedBy.get(el);
    if (owned) {
      for (const t of [...owned]) clearNode(t);
      ownedBy.delete(el);
    }
  }

  function setAnims(entries) {
    const compOk = supportsComposite();
    for (let i = 0; i < entries.length; i++) {
      const [el, specs] = entries[i];
      if (!el) continue;
      if (!specs.length || !compOk || typeof el.animate !== "function") {
        dropAnim(el);
        continue;
      }
      let ctrl = animCtrls.get(el);
      if (!ctrl) {
        ctrl = { slots: new Map(), listeners: new Map(), mask: 0, active: 0, owned: 0, releaseWin: null };
        animCtrls.set(el, ctrl);
      }
      const nextSlots = new Map();
      let nextMask = 0;
      for (let j = 0; j < specs.length; j++) {
        const s = specs[j];
        if (s.when >= 1 && s.when <= 3) nextMask |= 1 << (s.when - 1);
        const prev = ctrl.slots.get(s.sid);
        if (prev) {
          ctrl.slots.delete(s.sid);
          const [cur, curV] = slotPose(prev);
          const prevSpec = prev.spec;
          prev.spec = s;
          nextSlots.set(s.sid, prev);
          const whenChanged = prevSpec.when !== s.when;
          if (s.when === 0) {
            if (whenChanged || prevSpec.to !== s.to || prev.target !== s.to || prev.base !== s.to) {
              const dur = s.to === 0 ? s.exitDur : s.enterDur;
              const bounce = s.to === 0 ? s.exitBounce : s.enterBounce;
              driveSlot(el, prev, cur, curV, s.to, s.to, dur, bounce, "always");
            }
          } else {
            const base = restOf(s);
            const isOn = (ctrl.active & (1 << (s.when - 1))) !== 0;
            if (isOn && (whenChanged || prevSpec.to !== s.to || prev.base !== base)) {
              driveSlot(el, prev, cur, curV, s.to, base, s.enterDur, s.enterBounce, "enter");
            } else if (!isOn && (whenChanged || prev.base !== base)) {
              driveSlot(el, prev, cur, curV, base, base, s.exitDur, s.exitBounce, "exit");
            }
          }
        } else {
          const base = s.when === 0 ? s.to : restOf(s);
          const slot = { spec: s, target: base, base, q0: 0, v0: 0, dur: 0, bounce: 0, anim: null };
          nextSlots.set(s.sid, slot);
          if (s.when === 0 && (s.flags & 1)) {
            const dur = s.to === 0 ? s.exitDur : s.enterDur;
            const bounce = s.to === 0 ? s.exitBounce : s.enterBounce;
            driveSlot(el, slot, s.from, 0, s.to, s.to, dur, bounce, "always");
          } else if (s.when >= 1 && (ctrl.active & (1 << (s.when - 1))) !== 0) {
            driveSlot(el, slot, base, 0, s.to, base, s.enterDur, s.enterBounce, "enter");
          }
        }
      }
      for (const old of ctrl.slots.values()) cancelSlot(old);
      ctrl.slots = nextSlots;
      syncListeners(el, ctrl, nextMask);
    }
  }

  function handles(el, evCode) {
    const c = animCtrls.get(el);
    if (!c) return false;
    const bit = (evCode === 6 || evCode === 7) ? 1
      : (evCode === 2 || evCode === 4 || evCode === 5) ? 2
      : (evCode === 14 || evCode === 15) ? 4 : 0;
    if ((c.mask & bit) === 0) return false;
    if (evCode === 6 || evCode === 2 || evCode === 14) { c.owned |= bit; return true; }
    // Let an exit event fall through to Wasm if its matching enter fired before motion loaded.
    return (c.owned & bit) !== 0;
  }

  function stop() {
    setNeedFrame(false);
    clearAims();
    drop();
  }

  return { measure, clearAims, setNeedFrame, flipCapture, flipPlay, setAnims, handles, drop, stop };
}
