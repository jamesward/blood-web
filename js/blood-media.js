// blood-media.js — microphones and cameras, levels and mixes, recording, a byte store (IndexedDB), locks, WebRTC calls, leaving
// the page, the wake lock and timed requests, for blood-web v4 (`pkg/web/media.blood`). Loaded the first time an island sends
// OP_CMD_MEDIA. Media stays here, by the keys that the island chose; what comes back is IN_MEDIA_EVENT: a key, JSON and bytes.
const te = new TextEncoder();
const EMPTY = new Uint8Array(0);
const IN_MEDIA_EVENT = 37;

const MD = {
  DEVICES: 1, OPEN: 2, CLOSE: 3, SHOW: 4, LEVELS: 5, MIX: 6, RECORD: 7, STOP: 8, TYPES: 9,
  PUT: 10, GET: 11, DROP: 12, LIST: 13, UPLOAD: 14, LOCK: 15, UNLOCK: 16,
  STOP_UPLOAD: 17,
  PEER: 20, PEER_CLOSE: 21, PEER_SEND: 22, OFFER: 23, ANSWER: 24, ACCEPT: 25, STATS: 26,
  BEACON: 30, GUARD: 31, WAKE: 32, PING: 33, PERSIST: 34, TAB_PUT: 35, TAB_GET: 36, OPEN_TAB: 37, CLOCK: 38, DROP_TRACKS: 39, DECODE: 40, DECODE_FILE: 41, STORE_URL: 42,
};

/** The page's clock, in microseconds. It never jumps, unlike `Date.now()`. */
const nowUs = () => Math.round((performance.timeOrigin + performance.now()) * 1000);
const after = (a, b) => (b === "" ? a + "\uffff" : b);
/** A chunk's name in the store: its recording's prefix and where it starts, so that names sort as the bytes go. */
const chunkName = (prefix, at) => prefix + String(at).padStart(16, "0");

/** `{json}` then `bytes`, each with its length, as `WireIn.str` and `WireIn.bytes` read them. */
function payload(json, bytes) {
  const j = te.encode(json);
  const out = new Uint8Array(8 + j.byteLength + bytes.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, j.byteLength, true);
  out.set(j, 4);
  dv.setUint32(4 + j.byteLength, bytes.byteLength, true);
  out.set(bytes, 8 + j.byteLength);
  return out;
}

const failure = (e) => ({ kind: "failed", name: e?.name || "Error", message: String(e?.message ?? e) });

export function createMedia(host) {
  const streams = new Map(); // key -> MediaStream
  const shown = new Map(); // element key (BigInt) -> stream key
  const recorders = new Map(); // key -> { rec, chain }
  const mixes = new Map(); // key -> { dest, sources: [AudioNode], inputs: [str] }
  const peers = new Map(); // key -> { pc, send }
  const locks = new Map(); // key -> release()
  const watching = new Set(); // keys that hear device changes
  const uploads = new Map(); // key -> XMLHttpRequest
  const decoders = new Map(); // key -> { dec, out: [Float32Array], frames: [n], failed }
  const urls = new Set(); // blob: URLs made from the store
  let audio = null;
  let levels = null; // { key, streams, nodes: Map<stream, AnalyserNode>, timer }
  let beacon = null, guard = null, guardKey = "", wake = null, wakeWanted = false;
  const clocks = new Map(); // key -> interval
  let db = null;

  const send = (key, obj, bytes = EMPTY) => {
    if (!host.isMounted()) return;
    host.sendBrowser(IN_MEDIA_EVENT, key, payload(JSON.stringify({ now: nowUs(), ...obj }), bytes));
  };
  // Browsers only let sound play, and levels move, once someone has clicked or typed something.
  const resumeAudio = () => { audio?.resume?.().catch?.(() => {}); };
  const ctx = () => {
    if (!audio) {
      audio = new AudioContext();
      for (const e of ["pointerdown", "keydown"]) addEventListener(e, resumeAudio, true);
    }
    resumeAudio();
    return audio;
  };

  // ── Devices and streams ──────────────────────────────────────────────────

  async function devices(key) {
    const list = (await navigator.mediaDevices.enumerateDevices()).map((d) => ({ kind: d.kind, id: d.deviceId, label: d.label, group: d.groupId }));
    send(key, { kind: "devices", devices: list });
    if (!watching.size) navigator.mediaDevices.addEventListener?.("devicechange", onDeviceChange);
    watching.add(key);
  }
  function onDeviceChange() { for (const k of watching) devices(k).catch(() => {}); }

  function constraints(w) {
    const c = {};
    if (w.audio) {
      const a = w.audio;
      c.audio = { channelCount: a.channels || 1, sampleRate: { ideal: a.sample_rate || 48000 },
        echoCancellation: !!a.echo_cancellation, noiseSuppression: !!a.noise_suppression, autoGainControl: !!a.auto_gain };
      if (a.device) c.audio.deviceId = { exact: a.device };
    }
    if (w.video) {
      const v = w.video;
      c.video = { width: { ideal: v.width || 1920 }, height: { ideal: v.height || 1080 }, frameRate: { ideal: v.fps || 30 } };
      if (v.device) c.video.deviceId = { exact: v.device };
    }
    return c;
  }

  const said = (x) => (x === true ? "on" : x === false ? "off" : "");
  function trackInfo(t) {
    const s = t.getSettings?.() ?? {};
    return { kind: t.kind, device: s.deviceId || "", label: t.label || "", width: s.width || 0, height: s.height || 0, sample_rate: s.sampleRate || 0,
      echo_cancellation: said(s.echoCancellation), noise_suppression: said(s.noiseSuppression), auto_gain: said(s.autoGainControl) };
  }

  async function open(key, w) {
    close(key);
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia(constraints(w)); } catch (e) { send(key, failure(e)); return; }
    if (!host.isMounted()) { stream.getTracks().forEach((t) => t.stop()); return; }
    streams.set(key, stream);
    for (const t of stream.getTracks()) t.addEventListener("ended", () => { if (streams.get(key) === stream) send(key, { kind: "ended", track: t.kind }); });
    send(key, { kind: "opened", tracks: stream.getTracks().map(trackInfo) });
    refresh(key);
  }

  function close(key) {
    const s = streams.get(key);
    if (!s) return;
    streams.delete(key);
    if (!key.endsWith(":remote")) s.getTracks().forEach((t) => t.stop());
    if (levels?.nodes.has(key)) { levels.nodes.get(key).disconnect(); levels.nodes.delete(key); }
    refresh(key);
  }

  /** What shows, measures, mixes or sends `key` takes it up again: it was opened, closed, or got a track. */
  function refresh(key) {
    for (const [id, k] of shown) if (k === key) attach(id, k);
    if (levels?.streams.includes(key)) measure(levels.key, levels.streams);
    for (const [mk, m] of mixes) if (m.inputs.includes(key)) mix(mk, m.inputs);
    for (const p of peers.values()) if (p.send.audio === key || p.send.video === key) sendTracks(p);
  }

  function attach(id, key) {
    const el = host.nodeByKey(id);
    if (!el) return;
    const s = key ? streams.get(key) ?? null : null;
    if (el.srcObject !== s) el.srcObject = s;
    if (s) el.play?.()?.catch?.(() => {});
  }

  function show(key, json) {
    const id = BigInt(json.id);
    if (key) shown.set(id, key); else shown.delete(id);
    attach(id, key);
  }

  function measure(key, list) {
    if (levels) { clearInterval(levels.timer); for (const n of levels.nodes.values()) n.disconnect(); levels = null; }
    if (!list.length) return;
    const nodes = new Map();
    for (const k of list) {
      const s = streams.get(k);
      if (!s?.getAudioTracks().length) continue;
      // Holds 170 ms, more than the 100 ms between looks, so that no sound falls between two.
      const a = new AnalyserNode(ctx(), { fftSize: 8192 });
      ctx().createMediaStreamSource(s).connect(a);
      nodes.set(k, a);
    }
    const wave = new Float32Array(8192);
    levels = { key, streams: list, nodes, timer: setInterval(() => {
      const out = [];
      for (const [k, a] of nodes) {
        a.getFloatTimeDomainData(wave);
        let peak = 0;
        for (let i = 0; i < wave.length; i++) { const x = Math.abs(wave[i]); if (x > peak) peak = x; }
        out.push({ stream: k, peak });
      }
      send(key, { kind: "levels", levels: out });
    }, 100) };
  }

  function mix(key, inputs) {
    let m = mixes.get(key);
    if (!m) {
      m = { dest: new MediaStreamAudioDestinationNode(ctx(), { channelCount: 1 }), sources: [], inputs: [] };
      mixes.set(key, m);
      streams.set(key, m.dest.stream);
    }
    for (const s of m.sources) s.disconnect();
    m.sources = [];
    m.inputs = inputs;
    for (const k of inputs) {
      const s = streams.get(k);
      if (!s?.getAudioTracks().length) continue;
      const src = ctx().createMediaStreamSource(s);
      src.connect(m.dest);
      m.sources.push(src);
    }
  }

  // ── Recording ────────────────────────────────────────────────────────────

  function record(key, j) {
    const s = streams.get(j.stream);
    if (!s) { send(key, { kind: "failed", name: "NotFoundError", message: `no stream ${j.stream}` }); return; }
    const tracks = j.tracks === "audio" ? s.getAudioTracks() : j.tracks === "video" ? s.getVideoTracks() : s.getTracks();
    const mime = (j.types || []).find((t) => MediaRecorder.isTypeSupported(t));
    if (!tracks.length || !mime) { send(key, { kind: "failed", name: "NotSupportedError", message: tracks.length ? "no type of these is recorded here" : "no such track" }); return; }
    let rec;
    try {
      rec = new MediaRecorder(new MediaStream(tracks), { mimeType: mime, audioBitsPerSecond: j.audio_bps || undefined, videoBitsPerSecond: j.video_bps || undefined });
    } catch (e) { send(key, failure(e)); return; }
    // Chunks go in the order they come: reading one takes longer than the next may take to arrive.
    const entry = { rec, chain: Promise.resolve(), at: 0 };
    recorders.set(key, entry);
    // Not when the recorder says it has started: it says so only once it has something to write, up to 60 ms later.
    const began = nowUs();
    rec.addEventListener("start", () => send(key, { kind: "started", mime, now: began }));
    rec.addEventListener("dataavailable", (e) => {
      if (!e.data.size) return;
      entry.chain = entry.chain.then(async () => {
        const bytes = new Uint8Array(await e.data.arrayBuffer());
        if (!j.store) { send(key, { kind: "chunk" }, bytes); return; }
        // Kept before it's said: one that can't be is tried again, since letting it go would break everything after it.
        const name = chunkName(j.store, entry.at);
        for (;;) {
          try { await tx("readwrite", (s) => { s.put(bytes.buffer, name); return {}; }); break; } catch (err) {
            send(key, { ...failure(err), kind: "unstored" });
            await new Promise((r) => setTimeout(r, 2000));
          }
        }
        send(key, { kind: "chunk", name, at: entry.at, size: bytes.byteLength });
        entry.at += bytes.byteLength;
      });
    });
    rec.addEventListener("error", (e) => send(key, failure(e.error ?? e)));
    rec.addEventListener("stop", () => {
      entry.chain = entry.chain.then(() => { if (recorders.get(key) === entry) recorders.delete(key); send(key, { kind: "stopped" }); });
    });
    try { rec.start(j.slice_ms || 1000); } catch (e) { recorders.delete(key); send(key, failure(e)); }
  }

  function stop(key) {
    const r = recorders.get(key);
    if (r && r.rec.state !== "inactive") r.rec.stop();
  }

  // ── The store ────────────────────────────────────────────────────────────

  function store() {
    db ??= new Promise((done, fail) => {
      const ask = indexedDB.open("blood-media", 1);
      ask.onupgradeneeded = () => ask.result.createObjectStore("items");
      ask.onsuccess = () => done(ask.result);
      ask.onerror = () => fail(ask.error);
    });
    return db;
  }

  /** Runs `work` on the store in one transaction, which is on disk before it answers. */
  async function tx(mode, work) {
    const t = (await store()).transaction("items", mode, { durability: "strict" });
    return new Promise((done, fail) => {
      const out = work(t.objectStore("items"));
      t.oncomplete = () => done(out.value);
      t.onabort = t.onerror = () => fail(t.error);
    });
  }

  const range = (prefix) => IDBKeyRange.bound(prefix, after(prefix, ""), false, true);

  async function storeOp(sub, key, j, bytes) {
    try {
      if (sub === MD.PUT) {
        await tx("readwrite", (s) => { s.put(bytes.slice().buffer, j.name); return {}; });
        send(key, { kind: "stored", name: j.name });
      } else if (sub === MD.GET) {
        const v = await tx("readonly", (s) => { const out = {}; s.get(j.name).onsuccess = (e) => { out.value = e.target.result; }; return out; });
        send(key, { kind: "got", name: j.name, found: v !== undefined }, v ? new Uint8Array(v) : EMPTY);
      } else if (sub === MD.DROP) {
        await tx("readwrite", (s) => { s.delete(range(j.prefix)); return {}; });
        send(key, { kind: "dropped", prefix: j.prefix });
      } else if (sub === MD.LIST) {
        const items = await tx("readonly", (s) => {
          const out = { value: [] };
          s.openCursor(range(j.prefix)).onsuccess = (e) => {
            const c = e.target.result;
            if (!c) return;
            out.value.push({ name: c.key, size: c.value.byteLength });
            c.continue();
          };
          return out;
        });
        send(key, { kind: "listed", items });
      } else if (sub === MD.UPLOAD) {
        await upload(key, j);
      }
    } catch (e) { send(key, failure(e)); }
  }

  /**
   * PUTs bytes `from` up to `to` of the recording under `prefix`, whose chunks are named by where they start (`chunkName`), reading only
   * the chunks that hold them.
   */
  async function upload(key, j) {
    const parts = await tx("readonly", (s) => {
      const out = { value: [] };
      // The chunk that `from` is in starts at or before it.
      s.openKeyCursor(IDBKeyRange.bound(j.prefix, chunkName(j.prefix, j.from)), "prev").onsuccess = (first) => {
        const start = first.target.result?.key ?? j.prefix;
        let at = start.length > j.prefix.length ? Number(start.slice(j.prefix.length)) : 0;
        s.openCursor(IDBKeyRange.bound(start, after(j.prefix, ""), false, true)).onsuccess = (e) => {
          const c = e.target.result;
          if (!c || at >= j.to) return;
          const v = c.value, end = at + v.byteLength;
          if (end > j.from) out.value.push(new Uint8Array(v).subarray(Math.max(0, j.from - at), Math.min(v.byteLength, j.to - at)));
          at = end;
          c.continue();
        };
      };
      return out;
    });
    const body = new Blob(parts);
    // Not `fetch`, which doesn't say how far it is.
    const status = await new Promise((done) => {
      const put = new XMLHttpRequest();
      uploads.set(key, put);
      let told = 0;
      put.open("PUT", j.url);
      put.timeout = j.timeout_ms || 600000;
      put.upload.onprogress = (e) => {
        if (Date.now() - told < 250) return;
        told = Date.now();
        send(key, { kind: "uploading", loaded: e.loaded });
      };
      put.onload = () => done(put.status);
      put.onerror = put.ontimeout = put.onabort = () => done(0);
      put.send(body);
    });
    const stopped = uploads.get(key)?.stopped ?? false;
    uploads.delete(key);
    send(key, { kind: "uploaded", status, bytes: body.size, stopped });
  }

  function stopUpload(key) {
    const put = uploads.get(key);
    if (!put) return;
    put.stopped = true;
    put.abort();
  }

  function lock(key, name) {
    if (!navigator.locks) { send(key, { kind: "lock", name, held: true }); return; }
    navigator.locks.request(name, { ifAvailable: true }, (l) => {
      if (!l) { send(key, { kind: "lock", name, held: false }); return undefined; }
      send(key, { kind: "lock", name, held: true });
      return new Promise((release) => locks.set(key, release));
    }).catch((e) => send(key, failure(e)));
  }

  function unlock(key) { locks.get(key)?.(); locks.delete(key); }

  /** A `blob:` URL of everything under `prefix`, in order, as a file of `type`. */
  async function storeUrl(key, j) {
    const parts = await tx("readonly", (s) => {
      const out = { value: [] };
      s.openCursor(range(j.prefix)).onsuccess = (e) => {
        const c = e.target.result;
        if (!c) return;
        out.value.push(c.value);
        c.continue();
      };
      return out;
    });
    const url = URL.createObjectURL(new Blob(parts, { type: j.type || "application/octet-stream" }));
    urls.add(url);
    send(key, { kind: "url", url });
  }

  // ── Decoding ─────────────────────────────────────────────────────────────

  /** Samples as bytes: f32, little-endian, mono. */
  const sampleBytes = (all) => {
    const n = all.reduce((k, a) => k + a.length, 0);
    const out = new Float32Array(n);
    let at = 0;
    for (const a of all) { out.set(a, at); at += a.length; }
    return new Uint8Array(out.buffer);
  };

  /**
   * Decodes packets of one stream (WebCodecs `AudioDecoder`), mixed down to mono. The decoder stays open between calls of the same key,
   * so that a long recording goes a batch at a time, until `last`. Each packet is [u32 length][i64 microseconds][bytes].
   */
  async function decodePackets(key, j, bytes) {
    let d = decoders.get(key);
    if (!d) {
      if (typeof AudioDecoder === "undefined") { send(key, { kind: "failed", name: "NotSupportedError", message: "this browser has no AudioDecoder" }); return; }
      d = { out: [], frames: [], failed: null, asked: 0 };
      d.dec = new AudioDecoder({
        error: (e) => { d.failed = e; },
        output: (a) => {
          const n = a.numberOfFrames, mono = new Float32Array(n), one = new Float32Array(n);
          for (let c = 0; c < a.numberOfChannels; c++) {
            a.copyTo(one, { planeIndex: c, format: "f32-planar" });
            for (let i = 0; i < n; i++) mono[i] += one[i] / a.numberOfChannels;
          }
          a.close();
          d.out.push(mono);
          d.frames.push(n);
        },
      });
      d.dec.configure({ codec: j.codec, sampleRate: j.sample_rate, numberOfChannels: j.channels || 1 });
      decoders.set(key, d);
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let n = 0;
    for (let at = 0; at + 12 <= bytes.byteLength;) {
      const len = dv.getUint32(at, true);
      const us = Number(dv.getBigInt64(at + 4, true));
      d.dec.decode(new EncodedAudioChunk({ type: "key", timestamp: us, data: bytes.subarray(at + 12, at + 12 + len) }));
      at += 12 + len;
      n++;
    }
    d.asked += n;
    // Not `flush` between batches, which would start the decoder again: one packet of Opus gives one output.
    if (j.last) await d.dec.flush().catch((e) => { d.failed ??= e; });
    else {
      const until = Date.now() + 5000;
      while (!d.failed && (d.frames.length < n || d.dec.decodeQueueSize > 0) && Date.now() < until) await new Promise((r) => setTimeout(r, 1));
    }
    if (d.failed) { decoders.delete(key); try { d.dec.close(); } catch {} send(key, failure(d.failed)); return; }
    const frames = d.frames, out = d.out;
    d.frames = [];
    d.out = [];
    if (j.last) { decoders.delete(key); try { d.dec.close(); } catch {} }
    send(key, { kind: "decoded", frames, done: !!j.last }, sampleBytes(out));
  }

  /** Decodes a whole file (`decodeAudioData`), as Safari's MP4, and sends its first channel a few seconds at a time. */
  async function decodeFile(key, j, bytes) {
    const sound = await new OfflineAudioContext(1, 1, j.sample_rate || 48000).decodeAudioData(bytes.slice().buffer);
    const all = sound.getChannelData(0), step = 10 * sound.sampleRate;
    for (let at = 0; at < all.length || at === 0; at += step) {
      const part = all.slice(at, at + step);
      send(key, { kind: "decoded", frames: [part.length], done: at + step >= all.length }, new Uint8Array(part.buffer));
      if (at + step >= all.length) break;
    }
  }

  // ── A call ───────────────────────────────────────────────────────────────

  function peer(key, j) {
    peerClose(key);
    const pc = new RTCPeerConnection({ iceServers: (j.ice || []).map((u) => ({ urls: u })) });
    const remote = new MediaStream();
    const p = { pc, send: { audio: "", video: "", max_video_bps: 0 } };
    peers.set(key, p);
    streams.set(`${key}:remote`, remote);
    pc.addEventListener("track", (e) => {
      remote.addTrack(e.track);
      refresh(`${key}:remote`);
      send(key, { kind: "remote", track: e.track.kind });
    });
    pc.addEventListener("connectionstatechange", () => send(key, { kind: "peer", state: pc.connectionState }));
  }

  function peerClose(key) {
    const p = peers.get(key);
    if (!p) return;
    peers.delete(key);
    p.pc.close();
    close(`${key}:remote`);
  }

  async function sendTracks(p) {
    for (const t of p.pc.getTransceivers()) {
      const kind = t.receiver.track.kind;
      const from = kind === "audio" ? p.send.audio : p.send.video;
      const track = (kind === "audio" ? streams.get(from)?.getAudioTracks() : streams.get(from)?.getVideoTracks())?.[0] ?? null;
      try { await t.sender.replaceTrack(track); } catch {}
      t.direction = "sendrecv";
      if (kind === "video" && p.send.max_video_bps) {
        const params = t.sender.getParameters();
        if (params.encodings?.length) {
          params.encodings[0].maxBitrate = p.send.max_video_bps;
          try { await t.sender.setParameters(params); } catch { /* The browser chooses, then. */ }
        }
      }
    }
  }

  /** Waits until the connection has every way to reach it, so that one message carries them all. Gives up waiting after 3 s. */
  function gathered(pc) {
    if (pc.iceGatheringState === "complete") return Promise.resolve();
    return new Promise((done) => {
      pc.addEventListener("icegatheringstatechange", () => { if (pc.iceGatheringState === "complete") done(); });
      setTimeout(done, 3000);
    });
  }

  async function negotiate(sub, key, j) {
    const p = peers.get(key);
    if (!p) { send(key, { kind: "failed", name: "NotFoundError", message: `no peer ${key}` }); return; }
    const pc = p.pc;
    try {
      if (sub === MD.OFFER) {
        if (!pc.getTransceivers().length) for (const kind of ["audio", "video"]) pc.addTransceiver(kind, { direction: "sendrecv" });
        await sendTracks(p);
        await pc.setLocalDescription(await pc.createOffer());
        await gathered(pc);
        send(key, { kind: "offer", sdp: pc.localDescription.sdp });
      } else if (sub === MD.ANSWER) {
        await pc.setRemoteDescription({ type: "offer", sdp: j.sdp });
        await sendTracks(p);
        await pc.setLocalDescription(await pc.createAnswer());
        await gathered(pc);
        send(key, { kind: "answer", sdp: pc.localDescription.sdp });
      } else if (sub === MD.ACCEPT) {
        await pc.setRemoteDescription({ type: "answer", sdp: j.sdp });
      }
    } catch (e) { send(key, failure(e)); }
  }

  /** How the call is: its delay in seconds (-1 when unknown), and the share of packets that the other side lost. */
  async function stats(key) {
    const p = peers.get(key);
    if (!p) return;
    let rtt = -1, loss = 0;
    for (const s of (await p.pc.getStats()).values()) {
      if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded" && s.currentRoundTripTime !== undefined) rtt = s.currentRoundTripTime;
      if (s.type === "remote-inbound-rtp") {
        loss = Math.max(loss, s.fractionLost ?? 0);
        if (rtt < 0 && s.roundTripTime !== undefined) rtt = s.roundTripTime;
      }
    }
    send(key, { kind: "stats", rtt, loss });
  }

  // ── The page ─────────────────────────────────────────────────────────────

  function onLeave() { if (beacon) navigator.sendBeacon(beacon); }
  function onUnload(e) {
    e.preventDefault();
    e.returnValue = "";
    // After the browser's question: whoever reads it chose to stay.
    if (guardKey) setTimeout(() => send(guardKey, { kind: "leaving" }));
  }

  async function holdWake() {
    if (!wakeWanted || wake || document.visibilityState !== "visible") return;
    try { wake = await navigator.wakeLock?.request("screen"); wake?.addEventListener?.("release", () => { wake = null; }); } catch { /* Only a comfort. */ }
  }
  function onVisible() { holdWake(); }

  async function ping(key, url) {
    const sent = nowUs();
    let status = 0, body = "";
    try {
      const answer = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(30000) });
      status = answer.status;
      body = await answer.text();
    } catch {}
    const received = nowUs();
    send(key, { kind: "pong", sent, received, status, body });
  }

  // ── Commands ─────────────────────────────────────────────────────────────

  function run(sub, key, json, bytes) {
    let j = {};
    try { j = JSON.parse(json || "{}"); } catch {}
    const go = (p) => Promise.resolve(p).catch((e) => send(key, failure(e)));
    switch (sub) {
      case MD.DEVICES: go(devices(key)); break;
      case MD.OPEN: go(open(key, j)); break;
      case MD.CLOSE: close(key); break;
      case MD.DECODE: go(decodePackets(key, j, bytes)); break;
      case MD.DECODE_FILE: go(decodeFile(key, j, bytes)); break;
      case MD.STORE_URL: go(storeUrl(key, j)); break;
      case MD.DROP_TRACKS: {
        const st = streams.get(key);
        for (const t of st?.getTracks() ?? []) if (t.kind === j.kind) { t.stop(); st.removeTrack(t); }
        if (st) refresh(key);
        break;
      }
      case MD.SHOW: show(key, j); break;
      case MD.LEVELS: measure(key, j.streams || []); break;
      case MD.MIX: mix(key, j.streams || []); refresh(key); break;
      case MD.RECORD: record(key, j); break;
      case MD.STOP: stop(key); break;
      case MD.TYPES: send(key, { kind: "types", types: (j.types || []).filter((t) => globalThis.MediaRecorder?.isTypeSupported(t)) }); break;
      case MD.PUT: case MD.GET: case MD.DROP: case MD.LIST: case MD.UPLOAD: storeOp(sub, key, j, bytes); break;
      case MD.LOCK: lock(key, j.name); break;
      case MD.UNLOCK: unlock(key); break;
      case MD.STOP_UPLOAD: stopUpload(key); break;
      case MD.STATS: go(stats(key)); break;
      case MD.PERSIST: go(navigator.storage?.persist?.()); break;
      case MD.TAB_PUT:
        try { if (j.value === undefined || j.value === null) sessionStorage.removeItem(j.name); else sessionStorage.setItem(j.name, j.value); } catch {}
        break;
      case MD.TAB_GET: {
        let value = null;
        try { value = sessionStorage.getItem(j.name); } catch {}
        send(key, { kind: "tab", name: j.name, found: value !== null, value: value ?? "" });
        break;
      }
      case MD.OPEN_TAB: { const a = document.createElement("a"); a.href = j.name; a.target = "_blank"; a.rel = "noopener"; a.click(); break; }
      case MD.PEER: peer(key, j); break;
      case MD.PEER_CLOSE: peerClose(key); break;
      case MD.PEER_SEND: { const p = peers.get(key); if (p) { p.send = j; go(sendTracks(p)); } } break;
      case MD.OFFER: case MD.ANSWER: case MD.ACCEPT: negotiate(sub, key, j); break;
      case MD.BEACON:
        beacon = j.url || null;
        removeEventListener("pagehide", onLeave);
        if (beacon) addEventListener("pagehide", onLeave);
        break;
      case MD.GUARD:
        guardKey = key;
        if (j.on && !guard) { guard = onUnload; addEventListener("beforeunload", guard); }
        if (!j.on && guard) { removeEventListener("beforeunload", guard); guard = null; }
        break;
      case MD.WAKE:
        wakeWanted = !!j.on;
        document.removeEventListener("visibilitychange", onVisible);
        if (wakeWanted) { document.addEventListener("visibilitychange", onVisible); holdWake(); } else { wake?.release?.(); wake = null; }
        break;
      case MD.PING: ping(key, j.name); break;
      case MD.CLOCK:
        clearInterval(clocks.get(key));
        clocks.delete(key);
        if (j.every_ms > 0) clocks.set(key, setInterval(() => send(key, { kind: "tick" }), j.every_ms));
        break;
    }
  }

  /** The island is gone: let go of every device, recorder, peer and lock. */
  function stopAll() {
    for (const r of recorders.values()) { try { if (r.rec.state !== "inactive") r.rec.stop(); } catch {} }
    recorders.clear();
    for (const k of [...uploads.keys()]) stopUpload(k);
    for (const d of decoders.values()) { try { d.dec.close(); } catch {} }
    decoders.clear();
    for (const u of urls) URL.revokeObjectURL(u);
    urls.clear();
    for (const t of clocks.values()) clearInterval(t);
    clocks.clear();
    for (const e of ["pointerdown", "keydown"]) removeEventListener(e, resumeAudio, true);
    for (const k of [...peers.keys()]) peerClose(k);
    for (const k of [...streams.keys()]) close(k);
    measure("", []);
    for (const m of mixes.values()) for (const s of m.sources) s.disconnect();
    mixes.clear();
    shown.clear();
    for (const k of [...locks.keys()]) unlock(k);
    if (watching.size) navigator.mediaDevices.removeEventListener?.("devicechange", onDeviceChange);
    watching.clear();
    removeEventListener("pagehide", onLeave);
    if (guard) removeEventListener("beforeunload", guard);
    guard = null;
    wakeWanted = false;
    wake?.release?.();
    wake = null;
  }

  return { run, stopAll };
}
