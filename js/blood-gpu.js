// blood-gpu.js — dependency-free BWGL v1 WebGL2 command-buffer runner.
// Mirrors pkg/web/gpu.blood byte-for-byte. Registers window.__bw_caps.gpu.

const MAGIC = 0x4c475742; // "BWGL" LE
const OP_RESIZE = 1;
const OP_CREATE_PROGRAM = 2;
const OP_CREATE_FRAG_PROGRAM = 3;
const OP_USE_PROGRAM = 4;
const OP_CREATE_BUFFER = 5;
const OP_UPDATE_BUFFER = 6;
const OP_CREATE_TEXTURE_RGBA = 7;
const OP_UPDATE_TEXTURE_RGBA = 8;
const OP_CREATE_FBO = 9;
const OP_BIND_FBO = 10;
const OP_VIEWPORT = 11;
const OP_CLEAR = 12;
const OP_SET_BLEND = 13;
const OP_UNIFORM_1F = 14;
const OP_UNIFORM_2F = 15;
const OP_UNIFORM_3F = 16;
const OP_UNIFORM_4F = 17;
const OP_UNIFORM_1I = 18;
const OP_UNIFORM_MAT4 = 19;
const OP_BIND_TEXTURE = 20;
const OP_BIND_ATTRIB = 21;
const OP_DRAW_ARRAYS = 22;
const OP_DRAW_FULLSCREEN = 23;
const OP_DELETE_PROGRAM = 24;
const OP_DELETE_BUFFER = 25;
const OP_DELETE_TEXTURE = 26;
const OP_UNIFORM_1FV = 27;
const OP_UNIFORM_4FV = 28;
const OP_BIND_ATTRIB_INSTANCED = 29;
const OP_DRAW_ARRAYS_INSTANCED = 30;
const OP_CREATE_TEXTURE_3D_R8 = 31;
const OP_BIND_TEXTURE_3D = 32;
const OP_DEPTH = 33;
const OP_STENCIL = 34;
const OP_CLEAR_ALL = 35;
const OP_BIND_ATTRIB_TYPED = 36;
const OP_UNIFORM_3FV = 37;

const BLEND_NONE = 0;
const BLEND_ALPHA = 1;
const BLEND_ADD = 2;
const BLEND_PREMUL = 3;

const MODES = [0x0004, 0x0005, 0x0000, 0x0001]; // TRIANGLES, TRIANGLE_STRIP, POINTS, LINES

const FULLSCREEN_VERT = `#version 300 es
out vec2 v_uv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  v_uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

const td = new TextDecoder("utf-8");
const CONTEXT_OPTS = { antialias: false, depth: false, premultipliedAlpha: true };
// A canvas asks for more with `data-bw-gl`: `depth`, `stencil`, `antialias`, `opaque`, `straight`
// (alpha that isn't premultiplied).
function contextOpts(canvas) {
  const want = new Set(String(canvas?.dataset?.bwGl || "").split(/\s+/).filter(Boolean));
  return {
    ...CONTEXT_OPTS,
    depth: want.has("depth"),
    stencil: want.has("stencil"),
    antialias: want.has("antialias"),
    alpha: !want.has("opaque"),
    premultipliedAlpha: !want.has("straight"),
  };
}
const FUNCS = [0x0200, 0x0201, 0x0202, 0x0203, 0x0204, 0x0205, 0x0206, 0x0207]; // NEVER..ALWAYS
const STENCIL_OPS = [0x1E00, 0, 0x1E01, 0x1E02, 0x1E03, 0x150A, 0x8507, 0x8508]; // KEEP ZERO REPLACE INCR DECR INVERT INCR_WRAP DECR_WRAP
const states = new WeakMap();
const scratchMat4 = new Float32Array(16);
let scratchFv = new Float32Array(16);

function createGpuState(canvas, gl, onContextEvent) {
  const st = {
    canvas,
    gl,
    onContextEvent,
    programs: new Map(),
    buffers: new Map(),
    textures: new Map(),
    textures3d: new Map(),
    fbos: new Map(),
    attribs: new Map(), // enabled attribute location -> WebGLBuffer
    currentProgram: null,
    currentFbo: 0,
    emptyVAO: null,
  };
  resetObjects(st);
  canvas.addEventListener("webglcontextlost", (e) => {
    e.preventDefault();
    st.programs.clear();
    st.buffers.clear();
    st.textures.clear();
    st.textures3d.clear();
    st.fbos.clear();
    st.attribs.clear();
    st.currentProgram = null;
    st.currentFbo = 0;
    st.emptyVAO = null;
    st.onContextEvent?.(true);
  });
  canvas.addEventListener("webglcontextrestored", () => {
    const next = canvas.getContext("webgl2", contextOpts(canvas)) || st.gl;
    st.gl = next;
    resetObjects(st);
    st.onContextEvent?.(false);
  });
  return st;
}

function resetObjects(st) {
  st.programs.clear();
  st.buffers.clear();
  st.textures.clear();
  st.textures3d.clear();
  st.fbos.clear();
  st.attribs.clear();
  st.currentProgram = null;
  st.currentFbo = 0;
  st.emptyVAO = st.gl ? st.gl.createVertexArray() : null;
}

function compileShader(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) || "unknown shader compile error";
    console.error("blood-gpu: shader compile failed:\n" + log);
    gl.deleteShader(sh);
    return null;
  }
  return sh;
}

function linkProgram(gl, vertSrc, fragSrc) {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vertSrc);
  if (!vs) return null;
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
  if (!fs) { gl.deleteShader(vs); return null; }
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) || "unknown program link error";
    console.error("blood-gpu: program link failed:\n" + log);
    gl.deleteProgram(prog);
    return null;
  }
  return prog;
}

function ensureProgram(st, id) {
  const entry = st.programs.get(id);
  return entry ? entry.prog : null;
}

function uniformLoc(progEntry, name) {
  let loc = progEntry.uniforms.get(name);
  if (loc === undefined) {
    loc = progEntry.gl.getUniformLocation(progEntry.prog, name);
    progEntry.uniforms.set(name, loc);
  }
  return loc;
}

function currentEntry(st) {
  return st.currentProgram !== null ? st.programs.get(st.currentProgram) || null : null;
}

function setBlend(gl, mode) {
  if (mode === BLEND_NONE) { gl.disable(gl.BLEND); return; }
  gl.enable(gl.BLEND);
  if (mode === BLEND_ALPHA) {
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  } else if (mode === BLEND_ADD) {
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE);
  } else if (mode === BLEND_PREMUL) {
    gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }
}

// Runs upload() with tex bound, then puts back what the active unit had, so uploads never change bindings.
function withTexture(gl, target, tex, upload) {
  const prev = gl.getParameter(target === gl.TEXTURE_3D ? gl.TEXTURE_BINDING_3D : gl.TEXTURE_BINDING_2D);
  gl.bindTexture(target, tex);
  upload();
  gl.bindTexture(target, prev);
}

export function applyGpu(canvas, bytes, onContextEvent) {
  if (!canvas || !bytes) return 0;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 16 || dv.getUint32(0, true) !== MAGIC) {
    throw new Error("blood-gpu: bad BWGL header");
  }
  const ver = dv.getUint16(4, true);
  if (ver !== 1) throw new Error("blood-gpu: unsupported BWGL v" + ver);

  let st = states.get(canvas);
  if (st) {
    st.onContextEvent = onContextEvent;
  } else {
    const gl = canvas.getContext("webgl2", contextOpts(canvas));
    if (!gl) {
      if (canvas.dataset) canvas.dataset.bwGpu = "none";
      return 0;
    }
    st = createGpuState(canvas, gl, onContextEvent);
    states.set(canvas, st);
  }
  const gl = st.gl;
  if (!gl || gl.isContextLost()) return 0;

  const opsLen = dv.getUint32(8, true);
  const dataLen = dv.getUint32(12, true);
  const opsEnd = 16 + opsLen;
  if (opsEnd + dataLen > bytes.byteLength) throw new Error("blood-gpu: truncated frame");
  const data = bytes.subarray(opsEnd, opsEnd + dataLen);
  const blob = (off, len) => {
    if (off > data.length || len > data.length - off) throw new RangeError("blood-gpu: data out of range");
    return data.subarray(off, off + len);
  };
  const str = (off, len) => {
    const s = blob(off, len);
    return len === 0 ? "" : td.decode(s);
  };

  let p = 16;
  const need = (n) => {
    if (n > opsEnd - p) throw new RangeError("blood-gpu: truncated op");
  };
  const u = () => {
    let v = 0, s = 0, b;
    for (;;) {
      if (p >= opsEnd) throw new RangeError("blood-gpu: truncated varint");
      b = bytes[p++];
      if (s === 28 && b > 15) throw new RangeError("blood-gpu: varint overflow");
      v |= (b & 127) << s;
      if ((b & 128) === 0) return v >>> 0;
      s += 7;
    }
  };
  const u8 = () => { need(1); return bytes[p++]; };
  const f = () => { need(4); const v = dv.getFloat32(p, true); p += 4; return v; };
  const i = () => { need(4); const v = dv.getInt32(p, true); p += 4; return v; };
  const strRef = () => { const off = u(); const len = u(); return str(off, len); };
  const blobRef = () => { const off = u(); const len = u(); return blob(off, len); };

  let count = 0;
  while (p < opsEnd) {
    const op = bytes[p++];
    count++;
    if (op === OP_RESIZE) {
      const cssW = f(), cssH = f(), dpr = f();
      const w = Math.max(1, Math.round(cssW * dpr));
      const h = Math.max(1, Math.round(cssH * dpr));
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      gl.viewport(0, 0, w, h);
    } else if (op === OP_CREATE_PROGRAM || op === OP_CREATE_FRAG_PROGRAM) {
      const id = u();
      const vert = op === OP_CREATE_FRAG_PROGRAM ? FULLSCREEN_VERT : strRef();
      const frag = strRef();
      const old = st.programs.get(id);
      if (old) gl.deleteProgram(old.prog);
      const prog = linkProgram(gl, vert, frag);
      if (prog) {
        st.programs.set(id, { gl, prog, uniforms: new Map() });
        if (st.currentProgram === id) gl.useProgram(prog);
      } else {
        st.programs.delete(id);
        if (st.currentProgram === id) { st.currentProgram = null; gl.useProgram(null); }
      }
    } else if (op === OP_USE_PROGRAM) {
      const id = u();
      const entry = st.programs.get(id);
      if (entry) {
        st.currentProgram = id;
        gl.useProgram(entry.prog);
      } else {
        st.currentProgram = null;
        gl.useProgram(null);
      }
    } else if (op === OP_CREATE_BUFFER) {
      const id = u();
      const dataBytes = blobRef();
      const dynamic = u8() === 1;
      // Re-creating an id respecifies its buffer in place, so attributes that read from it stay attached.
      const buf = st.buffers.get(id)?.buf ?? gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, dataBytes, dynamic ? gl.DYNAMIC_DRAW : gl.STATIC_DRAW);
      st.buffers.set(id, { buf, dynamic, size: dataBytes.byteLength });
    } else if (op === OP_UPDATE_BUFFER) {
      const id = u();
      const offset = u();
      const dataBytes = blobRef();
      const entry = st.buffers.get(id);
      if (entry) {
        gl.bindBuffer(gl.ARRAY_BUFFER, entry.buf);
        gl.bufferSubData(gl.ARRAY_BUFFER, offset, dataBytes);
      }
    } else if (op === OP_CREATE_TEXTURE_RGBA) {
      const id = u(), w = u(), h = u();
      const rgba = blobRef();
      const linear = u8() === 1;
      const repeat = u8() === 1;
      // Re-creating an id respecifies its texture in place, so units and FBOs that use it stay attached.
      const tex = st.textures.get(id)?.tex ?? gl.createTexture();
      withTexture(gl, gl.TEXTURE_2D, tex, () => {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, rgba.byteLength === 0 ? null : rgba);
        const filt = linear ? gl.LINEAR : gl.NEAREST;
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filt);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filt);
        const wrap = repeat ? gl.REPEAT : gl.CLAMP_TO_EDGE;
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
      });
      st.textures.set(id, { tex, w, h });
    } else if (op === OP_CREATE_TEXTURE_3D_R8) {
      const id = u(), w = u(), h = u(), d = u();
      const dataBytes = blobRef();
      const linear = u8() === 1;
      const tex = st.textures3d.get(id)?.tex ?? gl.createTexture();
      withTexture(gl, gl.TEXTURE_3D, tex, () => {
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        const filt = linear ? gl.LINEAR : gl.NEAREST;
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, filt);
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, filt);
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_S, gl.REPEAT);
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_T, gl.REPEAT);
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_WRAP_R, gl.REPEAT);
        gl.texImage3D(gl.TEXTURE_3D, 0, gl.R8, w, h, d, 0, gl.RED, gl.UNSIGNED_BYTE, dataBytes.byteLength === 0 ? null : dataBytes);
      });
      st.textures3d.set(id, { tex, w, h, d });
    } else if (op === OP_BIND_TEXTURE_3D) {
      const unit = u(), texId = u();
      const name = strRef();
      gl.activeTexture(gl.TEXTURE0 + unit);
      const entry = st.textures3d.get(texId);
      gl.bindTexture(gl.TEXTURE_3D, entry ? entry.tex : null);
      if (name) {
        const e = currentEntry(st);
        if (e) gl.uniform1i(uniformLoc(e, name), unit);
      }
    } else if (op === OP_UPDATE_TEXTURE_RGBA) {
      const id = u(), w = u(), h = u();
      const rgba = blobRef();
      const entry = st.textures.get(id);
      if (entry) {
        withTexture(gl, gl.TEXTURE_2D, entry.tex, () => {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, rgba);
        });
      }
    } else if (op === OP_CREATE_FBO) {
      const id = u(), texId = u();
      const old = st.fbos.get(id);
      if (old) gl.deleteFramebuffer(old.fbo);
      const texEntry = st.textures.get(texId);
      const fbo = gl.createFramebuffer();
      const prev = st.currentFbo ? (st.fbos.get(st.currentFbo)?.fbo ?? null) : null;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      if (texEntry) {
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texEntry.tex, 0);
      }
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        console.error("blood-gpu: framebuffer " + id + " incomplete");
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, prev);
      st.fbos.set(id, { fbo, texId });
    } else if (op === OP_BIND_FBO) {
      const id = u();
      if (id === 0) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        st.currentFbo = 0;
      } else {
        const entry = st.fbos.get(id);
        if (entry) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, entry.fbo);
          st.currentFbo = id;
        }
      }
    } else if (op === OP_VIEWPORT) {
      gl.viewport(u(), u(), u(), u());
    } else if (op === OP_CLEAR) {
      gl.clearColor(f(), f(), f(), f());
      gl.clear(gl.COLOR_BUFFER_BIT);
    } else if (op === OP_SET_BLEND) {
      setBlend(gl, u8());
    } else if (op === OP_UNIFORM_1F) {
      const name = strRef(); const x = f();
      const e = currentEntry(st);
      if (e) gl.uniform1f(uniformLoc(e, name), x);
    } else if (op === OP_UNIFORM_2F) {
      const name = strRef(); const x = f(), y = f();
      const e = currentEntry(st);
      if (e) gl.uniform2f(uniformLoc(e, name), x, y);
    } else if (op === OP_UNIFORM_3F) {
      const name = strRef(); const x = f(), y = f(), z = f();
      const e = currentEntry(st);
      if (e) gl.uniform3f(uniformLoc(e, name), x, y, z);
    } else if (op === OP_UNIFORM_4F) {
      const name = strRef(); const x = f(), y = f(), z = f(), w = f();
      const e = currentEntry(st);
      if (e) gl.uniform4f(uniformLoc(e, name), x, y, z, w);
    } else if (op === OP_UNIFORM_1I) {
      const name = strRef(); const v = i();
      const e = currentEntry(st);
      if (e) gl.uniform1i(uniformLoc(e, name), v);
    } else if (op === OP_UNIFORM_MAT4) {
      const name = strRef();
      need(64);
      for (let k = 0; k < 16; k++) scratchMat4[k] = f();
      const e = currentEntry(st);
      if (e) gl.uniformMatrix4fv(uniformLoc(e, name), false, scratchMat4);
    } else if (op === OP_BIND_TEXTURE) {
      const unit = u(), texId = u();
      const name = strRef();
      gl.activeTexture(gl.TEXTURE0 + unit);
      const entry = st.textures.get(texId);
      gl.bindTexture(gl.TEXTURE_2D, entry ? entry.tex : null);
      if (name) {
        const e = currentEntry(st);
        if (e) gl.uniform1i(uniformLoc(e, name), unit);
      }
    } else if (op === OP_BIND_ATTRIB) {
      const bufId = u(), loc = u(), size = u(), stride = u(), offset = u();
      const entry = st.buffers.get(bufId);
      if (entry) {
        gl.bindVertexArray(null);
        gl.bindBuffer(gl.ARRAY_BUFFER, entry.buf);
        gl.enableVertexAttribArray(loc);
        st.attribs.set(loc, entry.buf);
        gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, offset);
        gl.vertexAttribDivisor(loc, 0);
      }
    } else if (op === OP_BIND_ATTRIB_INSTANCED) {
      const bufId = u(), loc = u(), size = u(), stride = u(), offset = u(), divisor = u();
      const entry = st.buffers.get(bufId);
      if (entry) {
        gl.bindVertexArray(null);
        gl.bindBuffer(gl.ARRAY_BUFFER, entry.buf);
        gl.enableVertexAttribArray(loc);
        st.attribs.set(loc, entry.buf);
        gl.vertexAttribPointer(loc, size, gl.FLOAT, false, stride, offset);
        gl.vertexAttribDivisor(loc, divisor);
      }
    } else if (op === OP_DRAW_ARRAYS) {
      const mode = MODES[u8()] ?? gl.TRIANGLES;
      const first = u(), cnt = u();
      if (st.currentProgram === null) continue;
      gl.bindVertexArray(null);
      gl.drawArrays(mode, first, cnt);
    } else if (op === OP_DRAW_ARRAYS_INSTANCED) {
      const mode = MODES[u8()] ?? gl.TRIANGLES;
      const first = u(), cnt = u(), instances = u();
      if (st.currentProgram === null) continue;
      gl.bindVertexArray(null);
      gl.drawArraysInstanced(mode, first, cnt, instances);
    } else if (op === OP_DRAW_FULLSCREEN) {
      if (st.currentProgram === null) continue;
      gl.bindVertexArray(st.emptyVAO);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null);
    } else if (op === OP_DELETE_PROGRAM) {
      const id = u();
      const entry = st.programs.get(id);
      if (entry) {
        if (st.currentProgram === id) { st.currentProgram = null; gl.useProgram(null); }
        gl.deleteProgram(entry.prog);
        st.programs.delete(id);
      }
    } else if (op === OP_DELETE_BUFFER) {
      const id = u();
      const entry = st.buffers.get(id);
      if (entry) {
        // WebGL rejects every draw while an enabled attribute has no buffer, even if the program does not read it.
        for (const [loc, buf] of st.attribs) {
          if (buf === entry.buf) { gl.disableVertexAttribArray(loc); st.attribs.delete(loc); }
        }
        gl.deleteBuffer(entry.buf);
        st.buffers.delete(id);
      }
    } else if (op === OP_DELETE_TEXTURE) {
      const id = u();
      const entry = st.textures.get(id);
      if (entry) { gl.deleteTexture(entry.tex); st.textures.delete(id); }
      const entry3d = st.textures3d.get(id);
      if (entry3d) { gl.deleteTexture(entry3d.tex); st.textures3d.delete(id); }
    } else if (op === OP_UNIFORM_1FV || op === OP_UNIFORM_4FV) {
      const name = strRef(), n = u();
      need(n * 4);
      if (n > scratchFv.length) scratchFv = new Float32Array(Math.max(n, scratchFv.length * 2));
      for (let k = 0; k < n; k++) scratchFv[k] = f();
      const e = currentEntry(st);
      if (e) {
        const vals = scratchFv.subarray(0, n);
        if (op === OP_UNIFORM_1FV) gl.uniform1fv(uniformLoc(e, name), vals);
        else gl.uniform4fv(uniformLoc(e, name), vals);
      }
    } else if (op === OP_DEPTH) {
      const test = bytes[p++], write = bytes[p++];
      if (test) { gl.enable(gl.DEPTH_TEST); gl.depthFunc(gl.LESS); } else gl.disable(gl.DEPTH_TEST);
      gl.depthMask(!!write);
    } else if (op === OP_STENCIL) {
      const on = bytes[p++], func = bytes[p++], ref = u();
      const fail = bytes[p++], zfail = bytes[p++], front = bytes[p++], back = bytes[p++];
      if (!on) { gl.disable(gl.STENCIL_TEST); } else {
        gl.enable(gl.STENCIL_TEST);
        gl.stencilFunc(FUNCS[func] ?? gl.ALWAYS, ref, 255);
        const so = k => STENCIL_OPS[k] ?? gl.KEEP;
        gl.stencilOpSeparate(gl.FRONT, so(fail), so(zfail), so(front));
        gl.stencilOpSeparate(gl.BACK, so(fail), so(zfail), so(back));
      }
    } else if (op === OP_CLEAR_ALL) {
      const what = bytes[p++];
      gl.clearColor(f(), f(), f(), f());
      gl.clearDepth(1);
      gl.clearStencil(0);
      gl.clear((what & 1 ? gl.COLOR_BUFFER_BIT : 0) | (what & 2 ? gl.DEPTH_BUFFER_BIT : 0) | (what & 4 ? gl.STENCIL_BUFFER_BIT : 0));
    } else if (op === OP_BIND_ATTRIB_TYPED) {
      const bufId = u(), loc = u(), size = u(), kind = bytes[p++], stride = u(), offset = u(), divisor = u();
      const entry = st.buffers.get(bufId);
      if (entry) {
        gl.bindVertexArray(null);
        gl.bindBuffer(gl.ARRAY_BUFFER, entry.buf);
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, size, kind === 0 ? gl.FLOAT : gl.UNSIGNED_BYTE, kind === 2, stride, offset);
        gl.vertexAttribDivisor(loc, divisor);
      }
    } else if (op === OP_UNIFORM_3FV) {
      const name = strRef(), n = u();
      need(n * 4);
      const vals = new Float32Array(n);
      for (let k = 0; k < n; k++) vals[k] = f();
      const e = currentEntry(st);
      if (e) gl.uniform3fv(uniformLoc(e, name), vals);
    } else {
      throw new Error("blood-gpu: unknown BWGL op " + op);
    }
  }
  return count;
}

if (typeof window !== "undefined") {
  window.__bw_caps = window.__bw_caps || {};
  window.__bw_caps.gpu = applyGpu;
}
