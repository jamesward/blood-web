// Reproducible zero-dependency JS minifier/bundler for blood-web (uses Bun.build).
// Usage: bun scripts/build-js.mjs [--all]
//
// Produces:
//   js/blood-tap.min.js     Tier 1 declarative runtime (0 WASM)
//   js/blood-motion.min.js  Lazy motion chunk
//   js/blood-net.min.js     Lazy net/SSE/timer/route/shortcut chunk
//   js/blood-media.min.js   Lazy media chunk: devices, recording, the byte store, locks and WebRTC
//   js/blood-core.min.js    Core BWOP v4 runtime (lazy-imports *.min.js chunks)
//   js/blood-boot.min.js             Single-request boot + core bundle (dev/HMR + lazy *.min.js)
//   js/blood-boot-prod.min.js        Production boot + core (no HMR swap, TRAP_NAMES, or emitTrace)
//   js/blood-boot-slots-pure.min.js  Pure web.slots boot (prod minus VDOM ops, net/motion/cap glue & interact replay)
// With --all, also rebuilds blood-{worker,canvas2d,gpu,audio,worklet}.min.js.
import { readFileSync, writeFileSync } from "node:fs";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";

const all = process.argv.includes("--all");
const lazyPlugin = {
  name: "bw-lazy-chunks",
  setup(build) {
    build.onResolve({ filter: /^\.\/blood-(motion|net|media)\.js$/ }, (args) => ({
      path: args.path.replace(/\.js$/, ".min.js"),
      external: true,
    }));
  },
};

function stripFlagDecls(path, flags) {
  let src = readFileSync(path, "utf8");
  for (const k of Object.keys(flags)) {
    const needle = `const ${k} = true;`;
    if (!src.includes(needle)) {
      throw new Error(`build-js: missing flag declaration "${needle}" in ${path}`);
    }
    src = src.replace(needle, "");
  }
  return { contents: src, loader: "js" };
}

function flagsPlugin(coreFlags, bootFlags) {
  return {
    name: "bw-flags",
    setup(build) {
      if (coreFlags) {
        build.onLoad({ filter: /blood-core\.js$/ }, (args) => stripFlagDecls(args.path, coreFlags));
      }
      if (bootFlags) {
        build.onLoad({ filter: /blood-boot\.js$/ }, (args) => stripFlagDecls(args.path, bootFlags));
      }
    },
  };
}

async function buildOne(entry, outfile, keepLazy = false, flags = undefined, bootFlags = undefined) {
  const plugins = [];
  if (flags || bootFlags) plugins.push(flagsPlugin(flags, bootFlags));
  if (keepLazy || flags?.BW_EXT === false) plugins.push(lazyPlugin);
  const define = {};
  for (const [k, v] of Object.entries({ ...flags, ...bootFlags })) define[k] = String(v);
  const res = await Bun.build({
    entrypoints: [entry],
    target: "browser",
    format: "esm",
    minify: true,
    define,
    plugins,
  });
  if (!res.success) {
    for (const log of res.logs) console.error(log);
    throw new Error(`build-js failed for ${entry}`);
  }
  let code = await res.outputs[0].text();
  const lazy = ["motion", "net", "media"];
  if (keepLazy && lazy.some((c) => !code.includes(`./blood-${c}.min.js`))) {
    throw new Error(`${outfile}: expected external lazy imports for blood-{${lazy.join(",")}}.min.js`);
  }
  if (!keepLazy && flags?.BW_EXT === false && lazy.some((c) => code.includes(`blood-${c}`))) {
    throw new Error(`${outfile}: unexpected lazy motion/net/media import retained`);
  }
  if (bootFlags?.BW_REPLAY === false && code.includes("__bwReplayed")) {
    throw new Error(`${outfile}: unexpected interact replay helper retained`);
  }
  if (!code.endsWith("\n")) code += "\n";
  writeFileSync(outfile, code, "utf8");
  const buf = Buffer.from(code, "utf8");
  const gz = gzipSync(buf, { level: 9 }).byteLength;
  const br = brotliCompressSync(buf, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }).byteLength;
  console.log(`${outfile.padEnd(33)} raw=${String(buf.byteLength).padStart(6)}  gz9=${String(gz).padStart(5)}  br11=${String(br).padStart(5)}`);
}

const FULL = { BW_DEV: true, BW_VDOM: true, BW_EXT: true };
const PROD = { BW_DEV: false, BW_VDOM: true, BW_EXT: true };
const SLOTS_PURE = { BW_DEV: false, BW_VDOM: false, BW_EXT: false };

await buildOne("js/blood-tap.js", "js/blood-tap.min.js");
await buildOne("js/blood-motion.js", "js/blood-motion.min.js");
await buildOne("js/blood-net.js", "js/blood-net.min.js");
await buildOne("js/blood-media.js", "js/blood-media.min.js");
await buildOne("js/blood-core.js", "js/blood-core.min.js", true, FULL);
await buildOne("js/blood-boot.js", "js/blood-boot.min.js", true, FULL, { BW_REPLAY: true });
await buildOne("js/blood-boot.js", "js/blood-boot-prod.min.js", true, PROD, { BW_REPLAY: true });
await buildOne("js/blood-boot.js", "js/blood-boot-slots-pure.min.js", false, SLOTS_PURE, { BW_REPLAY: false });

if (all) {
  for (const name of ["worker", "canvas2d", "gpu", "audio", "worklet"]) {
    await buildOne(`js/blood-${name}.js`, `js/blood-${name}.min.js`);
  }
}
