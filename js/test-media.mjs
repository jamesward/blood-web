// Real-browser tests for js/blood-media.js: a Bun server plus headless Chrome over CDP, with Chrome's fake
// microphone and camera, no npm packages.
// Usage: bun js/test-media.mjs   (CHROME_BIN overrides the Chrome path)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const CHROME = process.env.CHROME_BIN || "/usr/bin/google-chrome-stable";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── In-page harness: createMedia with a host that keeps what it sends ───────────────────────────────

const HARNESS = String.raw`
import { createMedia } from "/blood-media.js";
const td = new TextDecoder();
export const events = [];
const waiters = [];
const host = {
  isMounted: () => true,
  nodeByKey: (id) => document.querySelector('[data-k="' + id + '"]'),
  sendBrowser(kind, key, p) {
    const dv = new DataView(p.buffer, p.byteOffset, p.byteLength);
    const n = dv.getUint32(0, true);
    const json = JSON.parse(td.decode(p.subarray(4, 4 + n)));
    const raw = p.slice(8 + n, 8 + n + dv.getUint32(4 + n, true));
    const ev = { input: kind, key, ...json, raw };
    events.push(ev);
    for (const w of waiters.splice(0)) if (!w(ev)) waiters.push(w);
  },
};
export const media = createMedia(host);
export const run = (sub, key, json = {}, bytes = new Uint8Array(0)) => media.run(sub, key, JSON.stringify(json), bytes);
export const MD = { DEVICES: 1, OPEN: 2, CLOSE: 3, SHOW: 4, LEVELS: 5, MIX: 6, RECORD: 7, STOP: 8, TYPES: 9,
  PUT: 10, GET: 11, DROP: 12, LIST: 13, UPLOAD: 14, LOCK: 15, UNLOCK: 16,
  STOP_UPLOAD: 17, PEER: 20, PEER_CLOSE: 21, PEER_SEND: 22, OFFER: 23, ANSWER: 24, ACCEPT: 25, STATS: 26,
  PING: 33, TAB_PUT: 35, TAB_GET: 36, CLOCK: 38, DROP_TRACKS: 39, DECODE: 40, STORE_URL: 42 };
export const chunk = (prefix, at) => prefix + String(at).padStart(16, "0");

/** The first event not yet taken for key whose kind is kind (or "failed", which throws). */
const taken = new Set();
export function next(key, kind, ms = 5000) {
  const hit = (ev) => !taken.has(ev) && ev.key === key && (ev.kind === kind || ev.kind === "failed");
  const take = (ev) => { taken.add(ev); if (ev.kind === "failed") throw new Error(key + ": " + ev.name + ": " + ev.message); return ev; };
  const seen = events.find(hit);
  if (seen) return Promise.resolve().then(() => take(seen));
  return new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error("timed out waiting for " + key + " " + kind)), ms);
    waiters.push((ev) => { if (!hit(ev)) return false; clearTimeout(t); try { res(take(ev)); } catch (e) { rej(e); } return true; });
  });
}
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export function eq(got, want, what) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w) throw new Error(what + ": expected " + w + ", got " + g);
}
`;

// ── Server ──────────────────────────────────────────────────────────────────────────────────────────

const puts = [];
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    const js = { headers: { "content-type": "text/javascript" } };
    if (url.pathname === "/blood-media.js") return new Response(Bun.file(join(here, process.env.MEDIA_JS || "blood-media.js")), js);
    if (url.pathname === "/harness.js") return new Response(HARNESS, js);
    if (url.pathname === "/put" && req.method === "PUT") {
      puts.push([...new Uint8Array(await req.arrayBuffer())]);
      return new Response(null, { status: 200 });
    }
    if (url.pathname === "/slow" && req.method === "PUT") {
      await sleep(3000);
      return new Response(null, { status: 200 });
    }
    if (url.pathname === "/ping") return new Response("pong");
    if (url.pathname === "/blank") {
      return new Response(`<!doctype html><meta charset="utf-8"><body><video data-k="7" muted playsinline></video><video data-k="8" muted playsinline></video>`,
        { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    return new Response("not found", { status: 404 });
  },
});
const base = `http://127.0.0.1:${server.port}`;

// ── Chrome over CDP ─────────────────────────────────────────────────────────────────────────────────

const profile = mkdtempSync(join(tmpdir(), "cdp-blood-media-"));
const chrome = Bun.spawn([CHROME, "--headless=new", "--no-sandbox", "--no-first-run", "--remote-debugging-port=0",
  `--user-data-dir=${profile}`, "--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream",
  "--autoplay-policy=no-user-gesture-required", "about:blank"], { stdout: "ignore", stderr: "ignore" });

async function connect() {
  const portFile = Bun.file(join(profile, "DevToolsActivePort"));
  let port, path;
  for (let i = 0; i < 150 && !path; i++) {
    await sleep(100);
    [port, path] = (await portFile.text().catch(() => "")).split("\n");
  }
  if (!path) throw new Error("Chrome did not start");
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("CDP connection failed")); });
  let nextId = 0;
  const waiting = new Map();
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    const w = waiting.get(msg.id);
    if (!w) return;
    waiting.delete(msg.id);
    if (msg.error) w.rej(new Error(msg.error.message)); else w.res(msg.result);
  };
  return (method, params = {}, sessionId) => new Promise((res, rej) => {
    const id = ++nextId;
    waiting.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params, sessionId }));
  });
}

async function openPage(send) {
  const { targetId } = await send("Target.createTarget", { url: `${base}/blank` });
  const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
  const cdp = (method, params) => send(method, params, sessionId);
  const evaluate = async (expression) => {
    const r = await cdp("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  for (let i = 0; i < 100 && !(await evaluate(`location.href.endsWith("/blank") && document.readyState === "complete"`).catch(() => false)); i++) await sleep(50);
  // `fn` runs in the page with the harness exports in scope as `h`.
  const run = (fn) => evaluate(`(async () => { const h = await import("/harness.js"); return (${fn})(h); })()`);
  return { run, close: () => send("Target.closeTarget", { targetId }) };
}

function h_eq(got, want, what) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g !== w) throw new Error(`${what}: expected ${w}, got ${g}`);
}

// ── Tests ───────────────────────────────────────────────────────────────────────────────────────────

const tests = [
  ["devices, open, show and close", async (p) => {
    await p.run(async (h) => {
      h.run(h.MD.DEVICES, "d");
      const list = (await h.next("d", "devices")).devices.map((d) => d.kind);
      if (!list.includes("audioinput") || !list.includes("videoinput")) throw new Error("devices: " + list);
      h.run(h.MD.OPEN, "mic", { audio: { channels: 1 } });
      h.eq((await h.next("mic", "opened")).tracks.map((t) => t.kind), ["audio"], "mic tracks");
      h.run(h.MD.OPEN, "cam", { video: { width: 320, height: 240, fps: 15 } });
      const cam = (await h.next("cam", "opened")).tracks[0];
      h.eq([cam.kind, cam.width, cam.height], ["video", 320, 240], "camera");
      h.run(h.MD.OPEN, "both", { audio: {}, video: { width: 320, height: 240 } });
      h.eq((await h.next("both", "opened")).tracks.map((t) => t.kind).sort(), ["audio", "video"], "both");
      h.run(h.MD.SHOW, "both", { id: "8" });
      h.run(h.MD.DROP_TRACKS, "both", { kind: "audio" });
      const both = document.querySelector('[data-k="8"]').srcObject;
      h.eq(both.getTracks().map((t) => t.kind), ["video"], "only the camera is left");
      h.run(h.MD.SHOW, "cam", { id: "7" });
      const v = document.querySelector('[data-k="7"]');
      for (let i = 0; i < 60 && !v.videoWidth; i++) await h.sleep(50);
      h.eq(v.videoWidth, 320, "shown camera");
      const track = v.srcObject.getVideoTracks()[0];
      h.run(h.MD.CLOSE, "cam");
      h.eq([v.srcObject, track.readyState], [null, "ended"], "closed camera");
    });
  }],
  ["levels and a mix", async (p) => {
    await p.run(async (h) => {
      h.run(h.MD.OPEN, "mic", { audio: {} });
      await h.next("mic", "opened");
      h.run(h.MD.LEVELS, "lv", { streams: ["mic", "nothing"] });
      let loud = 0;
      for (let i = 0; i < 40 && !loud; i++) {
        const ev = await h.next("lv", "levels");
        h.eq(ev.levels.map((l) => l.stream), ["mic"], "measured streams");
        loud = ev.levels[0].peak;
      }
      if (!(loud > 0)) throw new Error("the fake microphone's beep never showed");
      h.run(h.MD.LEVELS, "lv", { streams: [] });
      h.run(h.MD.MIX, "mixed", { streams: ["mic"] });
      h.run(h.MD.RECORD, "rm", { stream: "mixed", tracks: "audio", types: ["audio/webm;codecs=opus"], slice_ms: 100 });
      await h.next("rm", "started");
      await h.next("rm", "chunk");
      h.run(h.MD.STOP, "rm");
      await h.next("rm", "stopped");
    });
  }],
  ["recording: types, chunks in order, then stopped", async (p) => {
    await p.run(async (h) => {
      h.run(h.MD.TYPES, "t", { types: ["audio/webm;codecs=opus", "audio/x-nothing"] });
      h.eq((await h.next("t", "types")).types, ["audio/webm;codecs=opus"], "types");
      h.run(h.MD.OPEN, "mic", { audio: {} });
      await h.next("mic", "opened");
      h.run(h.MD.RECORD, "bad", { stream: "mic", tracks: "video", types: ["video/webm"] });
      await h.next("bad", "never").then(() => { throw new Error("recorded a missing track"); }, (e) => h.eq(e.message.includes("NotSupportedError"), true, e.message));
      h.run(h.MD.RECORD, "r", { stream: "mic", tracks: "audio", types: ["audio/x-nothing", "audio/webm;codecs=opus"], audio_bps: 256000, slice_ms: 100 });
      h.eq((await h.next("r", "started")).mime, "audio/webm;codecs=opus", "started");
      await h.sleep(600);
      h.run(h.MD.STOP, "r");
      await h.next("r", "stopped");
      const evs = h.events.filter((e) => e.key === "r");
      const chunks = evs.filter((e) => e.kind === "chunk");
      if (chunks.length < 3) throw new Error("chunks: " + chunks.length);
      h.eq(evs.at(-1).kind, "stopped", "stopped comes last");
      h.eq([...chunks[0].raw.subarray(0, 4)], [0x1a, 0x45, 0xdf, 0xa3], "a WebM header first");
      for (let i = 1; i < evs.length; i++) if (evs[i].now < evs[i - 1].now) throw new Error("the clock went back");
    });
  }],
  ["the store: put, list, get, upload a range across chunks, drop", async (p) => {
    const r = await p.run(async (h) => {
      h.run(h.MD.DROP, "s", { prefix: "take/" });
      await h.next("s", "dropped");
      h.run(h.MD.PUT, "s", { name: h.chunk("take/", 0) }, new Uint8Array([1, 2, 3, 4]));
      await h.next("s", "stored");
      h.run(h.MD.PUT, "s", { name: h.chunk("take/", 4) }, new Uint8Array([5, 6, 7, 8, 9]));
      await h.next("s", "stored");
      h.run(h.MD.PUT, "s", { name: h.chunk("take/", 9) }, new Uint8Array([10, 11]));
      await h.next("s", "stored");
      h.run(h.MD.PUT, "s", { name: "takeX" }, new Uint8Array([0]));
      await h.next("s", "stored");
      h.run(h.MD.LIST, "s", { prefix: "take/" });
      h.eq((await h.next("s", "listed")).items.map((i) => i.size), [4, 5, 2], "listed");
      h.run(h.MD.GET, "s", { name: h.chunk("take/", 4) });
      const got = await h.next("s", "got");
      h.eq([got.found, [...got.raw]], [true, [5, 6, 7, 8, 9]], "got");
      h.run(h.MD.GET, "s", { name: "take/none" });
      h.eq((await h.next("s", "got")).found, false, "missing");
      h.run(h.MD.UPLOAD, "s", { prefix: "take/", from: 6, to: 10, url: "/put" });
      const up = await h.next("s", "uploaded");
      h.run(h.MD.UPLOAD, "s", { prefix: "take/", from: 0, to: 3, url: "/put" });
      await h.next("s", "uploaded");
      h.run(h.MD.UPLOAD, "s", { prefix: "take/", from: 0, to: 9, url: "http://127.0.0.1:1/put", timeout_ms: 2000 });
      const down = await h.next("s", "uploaded");
      h.run(h.MD.UPLOAD, "u", { prefix: "take/", from: 0, to: 11, url: "/slow" });
      await h.sleep(300);
      h.run(h.MD.STOP_UPLOAD, "u");
      const stopped = await h.next("u", "uploaded");
      h.run(h.MD.DROP, "s", { prefix: "take/" });
      await h.next("s", "dropped");
      h.run(h.MD.LIST, "s", { prefix: "take" });
      return { up: [up.status, up.bytes], down: down.status, stopped: [stopped.status, stopped.stopped], left: (await h.next("s", "listed")).items };
    });
    h_eq(r, { up: [200, 4], down: 0, stopped: [0, true], left: [{ name: "takeX", size: 1 }] }, "store");
    h_eq(puts, [[7, 8, 9, 10], [1, 2, 3]], "uploaded");
  }],
  ["recording into the store, then uploading it whole", async (p) => {
    const r = await p.run(async (h) => {
      h.run(h.MD.DROP, "s", { prefix: "rec/" });
      await h.next("s", "dropped");
      h.run(h.MD.OPEN, "mic", { audio: {} });
      await h.next("mic", "opened");
      const asked = performance.timeOrigin * 1000 + performance.now() * 1000;
      h.run(h.MD.RECORD, "r", { stream: "mic", tracks: "audio", types: ["audio/webm;codecs=opus"], slice_ms: 100, store: "rec/" });
      const started = await h.next("r", "started");
      await h.sleep(700);
      h.run(h.MD.STOP, "r");
      await h.next("r", "stopped");
      const chunks = h.events.filter((e) => e.key === "r" && e.kind === "chunk");
      let at = 0;
      for (const c of chunks) { h.eq([c.name, c.at, c.raw.length], [h.chunk("rec/", at), at, 0], "a chunk is named by where it starts"); at += c.size; }
      h.run(h.MD.LIST, "s", { prefix: "rec/" });
      const sizes = (await h.next("s", "listed")).items.reduce((n, i) => n + i.size, 0);
      h.run(h.MD.UPLOAD, "s", { prefix: "rec/", from: 0, to: at, url: "/put" });
      const up = await h.next("s", "uploaded");
      return { early: started.now - asked, total: at, sizes, sent: up.bytes, chunks: chunks.length };
    });
    if (!(r.early >= 0 && r.early < 50000)) throw new Error("started at " + r.early);
    if (r.chunks < 3 || r.sizes !== r.total || r.sent !== r.total) throw new Error(JSON.stringify(r));
    h_eq(puts.at(-1).slice(0, 4), [0x1a, 0x45, 0xdf, 0xa3], "a WebM file");
  }],
  ["values kept for the tab", async (p) => {
    await p.run(async (h) => {
      h.run(h.MD.TAB_PUT, "", { name: "knock", value: "{\"id\":1}" });
      h.run(h.MD.TAB_GET, "t", { name: "knock" });
      const got = await h.next("t", "tab");
      h.eq([got.found, got.value, sessionStorage.getItem("knock")], [true, "{\"id\":1}", "{\"id\":1}"], "kept");
      h.run(h.MD.TAB_PUT, "", { name: "knock", value: null });
      h.run(h.MD.TAB_GET, "t", { name: "knock" });
      h.eq((await h.next("t", "tab")).found, false, "removed");
    });
  }],
  ["a clock that ticks with the page's time", async (p) => {
    await p.run(async (h) => {
      h.run(h.MD.CLOCK, "c", { every_ms: 50 });
      const a = await h.next("c", "tick");
      const b = await h.next("c", "tick");
      h.run(h.MD.CLOCK, "c", { every_ms: 0 });
      await h.sleep(200);
      const n = h.events.filter((e) => e.key === "c").length;
      await h.sleep(200);
      h.eq([b.now - a.now >= 30000, h.events.filter((e) => e.key === "c").length], [true, n], "ticks, then stops");
    });
  }],
  ["decoding Opus a batch at a time, and a file made from the store", async (p) => {
    await p.run(async (h) => {
      // A second of a 440 Hz tone, as Opus packets.
      const packets = [];
      const enc = new AudioEncoder({ output: (c) => { const b = new Uint8Array(c.byteLength); c.copyTo(b); packets.push({ at: c.timestamp, data: b }); }, error: (e) => { throw e; } });
      enc.configure({ codec: "opus", sampleRate: 48000, numberOfChannels: 1, bitrate: 128000 });
      const all = new Float32Array(48000);
      for (let i = 0; i < all.length; i++) all[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / 48000);
      enc.encode(new AudioData({ format: "f32", sampleRate: 48000, numberOfFrames: all.length, numberOfChannels: 1, timestamp: 0, data: all }));
      await enc.flush();
      const wire = (list) => {
        const n = list.reduce((k, q) => k + 12 + q.data.length, 0), out = new Uint8Array(n), dv = new DataView(out.buffer);
        let at = 0;
        for (const q of list) { dv.setUint32(at, q.data.length, true); dv.setBigInt64(at + 4, BigInt(q.at), true); out.set(q.data, at + 12); at += 12 + q.data.length; }
        return out;
      };
      const half = Math.floor(packets.length / 2);
      h.run(40, "d", { codec: "opus", sample_rate: 48000, channels: 1, last: false }, wire(packets.slice(0, half)));
      const a = await h.next("d", "decoded");
      h.run(40, "d", { codec: "opus", sample_rate: 48000, channels: 1, last: true }, wire(packets.slice(half)));
      const b = await h.next("d", "decoded");
      const frames = [...a.frames, ...b.frames];
      h.eq([a.done, b.done, frames.length], [false, true, packets.length], "a batch, then the last");
      const got = new Float32Array([...a.raw, ...b.raw].length / 4);
      new Uint8Array(got.buffer).set([...a.raw, ...b.raw]);
      h.eq(got.length, frames.reduce((x, y) => x + y, 0), "samples");
      const peak = got.slice(4800, 43200).reduce((m, x) => Math.max(m, Math.abs(x)), 0);
      if (!(peak > 0.4 && peak < 0.6)) throw new Error("peak " + peak);
      h.run(h.MD.PUT, "s", { name: h.chunk("wav/", 0) }, new TextEncoder().encode("RIFF"));
      await h.next("s", "stored");
      h.run(h.MD.PUT, "s", { name: h.chunk("wav/", 4) }, new TextEncoder().encode("WAVE"));
      await h.next("s", "stored");
      h.run(42, "u", { prefix: "wav/", type: "audio/wav" });
      const { url } = await h.next("u", "url");
      const file = await (await fetch(url)).blob();
      h.eq([file.type, await file.text()], ["audio/wav", "RIFFWAVE"], "the file");
    });
  }],
  ["locks: one holder at a time", async (p) => {
    await p.run(async (h) => {
      h.run(h.MD.LOCK, "a", { name: "episode" });
      h.eq((await h.next("a", "lock")).held, true, "first");
      h.run(h.MD.LOCK, "b", { name: "episode" });
      h.eq((await h.next("b", "lock")).held, false, "second");
      h.run(h.MD.UNLOCK, "a");
      await h.sleep(50);
      h.run(h.MD.LOCK, "b", { name: "episode" });
      h.eq((await h.next("b", "lock")).held, true, "after unlock");
    });
  }],
  ["a call: offer, answer, accept, and each side's tracks arrive", async (p) => {
    await p.run(async (h) => {
      h.run(h.MD.OPEN, "av", { audio: {}, video: { width: 320, height: 240 } });
      await h.next("av", "opened");
      h.run(h.MD.PEER, "host", {});
      h.run(h.MD.PEER, "guest", {});
      h.run(h.MD.PEER_SEND, "host", { audio: "av", video: "av" });
      h.run(h.MD.PEER_SEND, "guest", { audio: "av", video: "", max_video_bps: 0 });
      h.run(h.MD.OFFER, "host");
      const offer = await h.next("host", "offer");
      h.run(h.MD.ANSWER, "guest", { sdp: offer.sdp });
      const answer = await h.next("guest", "answer");
      h.run(h.MD.ACCEPT, "host", { sdp: answer.sdp });
      const up = (key) => h.events.some((e) => e.key === key && e.kind === "peer" && e.state === "connected");
      for (let i = 0; i < 100 && !(up("host") && up("guest")); i++) await h.sleep(50);
      h.eq([up("host"), up("guest")], [true, true], "connected");
      h.run(h.MD.SHOW, "guest:remote", { id: "8" });
      const v = document.querySelector('[data-k="8"]');
      for (let i = 0; i < 100 && !v.videoWidth; i++) await h.sleep(50);
      h.eq(v.videoWidth, 320, "the guest sees the host");
      const heard = (key) => h.events.filter((e) => e.key === key && e.kind === "remote").map((e) => e.track).sort();
      h.eq([heard("guest"), heard("host")], [["audio", "video"], ["audio", "video"]], "remote tracks");
      h.run(h.MD.STATS, "host");
      const stats = await h.next("host", "stats");
      if (!(stats.rtt >= 0 && stats.rtt < 1 && stats.loss === 0)) throw new Error("stats: " + JSON.stringify(stats));
      h.run(h.MD.PEER_CLOSE, "guest");
      h.eq(v.srcObject, null, "closed call");
    });
  }],
  ["ping, then stopAll lets go of everything", async (p) => {
    await p.run(async (h) => {
      h.run(h.MD.PING, "p", { name: "/ping" });
      const pong = await h.next("p", "pong");
      h.eq([pong.status, pong.body, pong.received >= pong.sent], [200, "pong", true], "pong");
      h.run(h.MD.OPEN, "mic", { audio: {} });
      await h.next("mic", "opened");
      h.run(h.MD.SHOW, "mic", { id: "7" });
      const track = document.querySelector('[data-k="7"]').srcObject.getAudioTracks()[0];
      h.run(h.MD.RECORD, "r", { stream: "mic", tracks: "audio", types: ["audio/webm;codecs=opus"] });
      await h.next("r", "started");
      h.run(h.MD.LOCK, "l", { name: "solo" });
      await h.next("l", "lock");
      h.media.stopAll();
      h.eq(track.readyState, "ended", "microphone stopped");
      await h.sleep(50);
      const free = await navigator.locks.request("solo", { ifAvailable: true }, (l) => !!l);
      h.eq(free, true, "lock released");
    });
  }],
];

let failed = 0;
try {
  const send = await connect();
  console.log(`=== ${(await send("Browser.getVersion")).product} ===`);
  for (const [name, fn] of tests) {
    const p = await openPage(send);
    try {
      await fn(p);
      console.log(`PASS ${name}`);
    } catch (err) {
      failed++;
      console.log(`FAIL ${name}\n     ${err.message}`);
    } finally {
      await p.close();
    }
  }
  await send("Browser.close").catch(() => {});
} finally {
  chrome.kill();
  await chrome.exited;
  server.stop(true);
  rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
console.log(failed ? `${failed} of ${tests.length} media tests failed` : `All ${tests.length} media tests passed`);
if (failed) process.exit(1);
