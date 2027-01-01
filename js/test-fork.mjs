// Tests of the fork's (jamesward/blood-web) additions to the runtime: browser Web Workers and
// `Cmds.go` in blood-host.js (HC 64..68, HK 64), and the GPU's depth, stencil and context options.
// Run with `bun js/test-fork.mjs`.
import assert from "node:assert/strict";
import { createHost } from "./blood-host.js";

const te = new TextEncoder();
const td = new TextDecoder();

function mkW() {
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
}

function readReply(pl) {
  const dv = new DataView(pl.buffer, pl.byteOffset, pl.byteLength);
  let p = 0;
  const bytes = () => { const n = dv.getUint32(p, true); p += 4; const s = pl.slice(p, p + n); p += n; return s; };
  const json = td.decode(bytes());
  return { json: JSON.parse(json), bytes: Array.from(bytes()) };
}

let groups = 0;

// 1. Workers start, take bytes, answer with their bytes and Blobs, fail in words, and stop.
{
  const origWorker = globalThis.Worker;
  const made = [];
  globalThis.Worker = class {
    constructor(url) { this.url = url; this.posted = []; made.push(this); }
    postMessage(msg, transfer) { this.posted.push([msg, transfer]); }
    terminate() { this.terminated = true; }
  };
  const sent = [];
  const hx = createHost({
    root: null,
    isMounted: () => true,
    isCurrentGen: () => true,
    nodeByKey: () => null,
    sendHost: (kind, key, pl) => sent.push({ kind, key, pl: pl.slice() }),
  });
  try {
    hx.exec(64, mkW().u64(5n).str("/slicer.js").done(), 1);
    assert.equal(made[0].url, "/slicer.js");
    hx.exec(65, mkW().u64(5n).str("file").str('{"plate":0}').bytes(new Uint8Array([1, 2, 3])).done(), 1);
    const [msg, transfer] = made[0].posted[0];
    assert.equal(msg.plate, 0);
    assert.deepEqual(Array.from(new Uint8Array(msg.file)), [1, 2, 3]);
    assert.equal(transfer[0], msg.file);
    hx.exec(65, mkW().u64(5n).str("").str("{}").bytes(new Uint8Array(0)).done(), 1);
    assert.deepEqual(made[0].posted[1], [{}, undefined]);

    made[0].onmessage({ data: { segments: new Uint8Array([7, 9]), more: [new ArrayBuffer(1)], file: new Blob(["abc"]) } });
    assert.equal(sent[0].kind, 64);
    assert.equal(sent[0].key, "5");
    const got = readReply(sent[0].pl);
    assert.deepEqual(got.json.segments, { at: 0, len: 2 });
    assert.deepEqual(got.json.more, [{ at: 2, len: 1 }]);
    assert.equal(got.json.file.size, 3);
    assert.ok(got.json.file.url.startsWith("blob:"));
    hx.exec(67, mkW().str(got.json.file.url).done(), 1);
    assert.deepEqual(got.bytes, [7, 9, 0]);

    let prevented = false;
    made[0].onerror({ message: "boom", preventDefault: () => { prevented = true; } });
    assert.ok(prevented);
    assert.equal(readReply(sent[1].pl).json.error, "boom");

    // The same id replaces its worker; the old one's late messages are dropped.
    hx.exec(64, mkW().u64(5n).str("/slicer2.js").done(), 1);
    assert.ok(made[0].terminated);
    made[0].onmessage({ data: { late: true } });
    assert.equal(sent.length, 2);

    // Stopping the host's subscriptions (an HMR swap, a close) stops every worker.
    hx.exec(64, mkW().u64(6n).str("/other.js").done(), 1);
    hx.stopSubs();
    assert.ok(made[1].terminated && made[2].terminated);

    // Without Worker, the island hears why.
    globalThis.Worker = undefined;
    hx.exec(64, mkW().u64(7n).str("/slicer.js").done(), 1);
    assert.equal(sent.at(-1).key, "7");
    assert.match(readReply(sent.at(-1).pl).json.error, /unavailable/);
  } finally {
    globalThis.Worker = origWorker;
  }
  groups++;
}

// 2. Cmds.go assigns the location, also for another app's scheme.
{
  const origLocation = Object.getOwnPropertyDescriptor(globalThis, "location");
  const went = [];
  Object.defineProperty(globalThis, "location", { value: { assign: (u) => went.push(u) }, configurable: true });
  try {
    const hx = createHost({ root: null, isMounted: () => true, isCurrentGen: () => true, nodeByKey: () => null, sendHost: () => {} });
    hx.exec(68, mkW().str("bambustudio://open?file=x").done(), 1);
    assert.deepEqual(went, ["bambustudio://open?file=x"]);
  } finally {
    if (origLocation) Object.defineProperty(globalThis, "location", origLocation);
    else delete globalThis.location;
  }
  groups++;
}

console.log(`ok: test-fork.mjs (${groups}/2 groups passed)`);
