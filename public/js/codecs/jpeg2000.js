// jpeg2000.js — JPEG 2000 Part 1 (ITU T.800) decoder, written for this viewer.
// Covers DICOM transfer syntaxes 1.2.840.10008.1.2.4.90 (lossless) and .91.
//
// What it reads: a raw codestream (or one wrapped in a JP2 file), any number of tiles,
// tile-parts, layers and resolutions, the reversible 5/3 and the irreversible 9/7
// wavelet, all five progression orders, precincts, and the code-block styles (bypass,
// reset, terminate each pass, vertically causal, segmentation symbols).
// What it does not read (an error says so): High-Throughput JPEG 2000, a region of
// interest (RGN), packed packet headers (PPM/PPT), progression changes (POC), and
// components of different sizes.
//
// The steps, as in the standard:
//   1. parse     markers of the main header and of every tile-part
//   2. tier 2    packet headers: which code-blocks get how many coding passes and bytes
//   3. tier 1    the arithmetic (MQ) decoder turns those bytes into wavelet coefficients,
//                bit-plane by bit-plane
//   4. wavelet   the subbands are put back together, resolution by resolution
//   5. finish    color transform, level shift, clamp

const u16 = (d, o) => (d[o] << 8) | d[o + 1];
const u32 = (d, o) => d[o] * 16777216 + ((d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3]);
/** ceil(a / 2^n), also right for negative a. */
const ceilShift = (a, n) => Math.ceil(a / 2 ** n);
const floorLog2 = (v) => 31 - Math.clz32(v);
const no = (what) => { throw new Error(`JPEG 2000: ${what} is not supported`); };

const MAX_LAYERS = 1024;
const MAX_PACKETS = 1 << 20;
const MAX_CODEBLOCKS = 1 << 18;

// ------------------------------------------------------------------ markers --
function parseStyle(d, o, len, precincts) {
  if (len < 5 || o + len > d.length) throw new Error('JPEG 2000: truncated coding style segment');
  const levels = d[o];
  if (levels > 32) throw new Error('JPEG 2000: invalid decomposition levels');
  if (precincts && len < 6 + levels) throw new Error('JPEG 2000: truncated coding style segment');
  const sizes = [];
  for (let r = 0; r <= levels; r++) {
    const ppx = precincts ? d[o + 5 + r] & 15 : 15;
    const ppy = precincts ? d[o + 5 + r] >> 4 : 15;
    if (r > 0 && (ppx === 0 || ppy === 0)) throw new Error('JPEG 2000: invalid precinct size');
    sizes.push([ppx, ppy]);
  }
  const xcb = (d[o + 1] & 15) + 2, ycb = (d[o + 2] & 15) + 2;
  if (xcb > 10 || ycb > 10 || xcb + ycb > 12) throw new Error('JPEG 2000: invalid code-block size');
  return { levels, xcb, ycb, style: d[o + 3], reversible: d[o + 4] === 1, sizes };
}
function parseQuant(d, o, n) {
  if (n < 1 || o + n > d.length) throw new Error('JPEG 2000: truncated quantization segment');
  const style = d[o] & 31, guard = d[o] >> 5, steps = [];
  if (style === 0) for (let i = 1; i < n; i++) steps.push({ exp: d[o + i] >> 3, mant: 0 });
  else for (let i = 1; i + 1 < n; i += 2) { const v = u16(d, o + i); steps.push({ exp: v >> 11, mant: v & 0x7ff }); }
  if (style === 1 && !steps.length) throw new Error('JPEG 2000: truncated quantization segment');
  return { style, guard, steps };
}
/** One marker segment of the main header or of a tile-part header. */
function marker(cs, into, m, d, o, n) {
  if (n < 0 || o + n > d.length) throw new Error('JPEG 2000: truncated marker segment');
  const wide = cs.siz && cs.siz.comps.length > 256 ? 2 : 1;
  switch (m) {
    case 0xff51: { // SIZ: image and tile sizes
      if (n < 36) throw new Error('JPEG 2000: truncated SIZ marker');
      const nc = u16(d, o + 34);
      if (nc < 1 || nc > 4 || n < 36 + nc * 3) throw new Error('JPEG 2000: invalid SIZ marker');
      const comps = [];
      for (let c = 0, p = o + 36; c < nc; c++, p += 3) {
        const dx = d[p + 1], dy = d[p + 2];
        if (dx === 0 || dy === 0) throw new Error('JPEG 2000: invalid component sampling');
        comps.push({ signed: !!(d[p] & 0x80), depth: (d[p] & 0x7f) + 1, dx, dy });
      }
      const x1 = u32(d, o + 2), y1 = u32(d, o + 6), x0 = u32(d, o + 10), y0 = u32(d, o + 14);
      const tw = u32(d, o + 18), th = u32(d, o + 22), tx0 = u32(d, o + 26), ty0 = u32(d, o + 30);
      if (!(x1 > x0 && y1 > y0 && tw > 0 && th > 0 && tx0 <= x0 && ty0 <= y0 && x0 < tx0 + tw && y0 < ty0 + th)) throw new Error('JPEG 2000: invalid image or tile size');
      cs.siz = { x1, y1, x0, y0, tw, th, tx0, ty0, comps };
      break;
    }
    case 0xff52: { // COD: coding style for all components
      if (n < 10) throw new Error('JPEG 2000: truncated COD marker');
      const layers = u16(d, o + 2);
      if (layers < 1 || layers > MAX_LAYERS) throw new Error('JPEG 2000: invalid layer count');
      into.cod = { sop: !!(d[o] & 2), eph: !!(d[o] & 4), order: d[o + 1], layers, mct: d[o + 4], ...parseStyle(d, o + 5, n - 5, d[o] & 1) };
      break;
    }
    case 0xff53: { // COC: coding style of one component
      if (n < wide + 6) throw new Error('JPEG 2000: truncated COC marker');
      const c = wide === 2 ? u16(d, o) : d[o];
      into.coc[c] = parseStyle(d, o + wide + 1, n - wide - 1, d[o + wide] & 1);
      break;
    }
    case 0xff5c: into.qcd = parseQuant(d, o, n); break;
    case 0xff5d:
      if (n < wide + 1) throw new Error('JPEG 2000: truncated QCC marker');
      into.qcc[wide === 2 ? u16(d, o) : d[o]] = parseQuant(d, o + wide, n - wide);
      break;
    case 0xff50: no('High-Throughput JPEG 2000 (HTJ2K)'); break;
    case 0xff5e: no('a region of interest (RGN)'); break;
    case 0xff5f: no('a progression order change (POC)'); break;
    case 0xff60: case 0xff61: no('packed packet headers (PPM/PPT)'); break;
    default: // TLM, PLM, PLT, CRG, COM: nothing needed from them
  }
}
function parse(d) {
  let p = 0;
  if (d.length > 12 && u32(d, 0) === 12 && u32(d, 4) === 0x6a502020) { // a JP2 file: find the codestream box
    for (p = 0; p + 8 <= d.length;) {
      let len = u32(d, p), head = 8;
      const type = u32(d, p + 4);
      if (len === 1) { len = u32(d, p + 8) * 4294967296 + u32(d, p + 12); head = 16; }
      if (type === 0x6a703263) { p += head; break; }
      if (len < head) throw new Error('JPEG 2000: no codestream in the file');
      p += len;
    }
  }
  if (p + 2 > d.length || u16(d, p) !== 0xff4f) throw new Error('JPEG 2000: not a codestream');
  p += 2;
  const cs = { siz: null, cod: null, coc: {}, qcd: null, qcc: {}, tiles: [] };
  while (p + 4 <= d.length) {
    const m = u16(d, p);
    if (m === 0xffd9) break; // EOC
    if (m === 0xff90) { // SOT: a tile-part
      if (p + 12 > d.length) throw new Error('JPEG 2000: truncated tile-part header');
      const start = p, index = u16(d, p + 4), length = u32(d, p + 6);
      const tile = cs.tiles[index] || (cs.tiles[index] = { cod: null, coc: {}, qcd: null, qcc: {}, parts: [] });
      for (p += 12; p + 4 <= d.length && u16(d, p) !== 0xff93;) {
        const segLen = u16(d, p + 2);
        if (segLen < 2 || p + 2 + segLen > d.length) throw new Error('JPEG 2000: truncated marker segment');
        marker(cs, tile, u16(d, p), d, p + 4, segLen - 2);
        p += 2 + segLen;
      }
      if (p + 2 > d.length || u16(d, p) !== 0xff93) throw new Error('JPEG 2000: missing start-of-data marker');
      p += 2; // SOD
      let end = length ? start + length : d.length;
      if (end > d.length) end = d.length;
      if (!length && end >= 2 && u16(d, end - 2) === 0xffd9) end -= 2;
      if (end > p) tile.parts.push(d.subarray(p, end));
      p = Math.max(end, p);
    } else {
      const n = u16(d, p + 2);
      if (n < 2 || p + 2 + n > d.length) throw new Error('JPEG 2000: truncated marker segment');
      marker(cs, cs, m, d, p + 4, n - 2);
      p += 2 + n;
    }
  }
  if (!cs.siz || !cs.cod || !cs.qcd) throw new Error('JPEG 2000: the header is incomplete');
  return cs;
}

// ---------------------------------------------------------------- tag trees --
// A tag tree stores one small number per code-block so that neighbors share bits.
class TagTree {
  constructor(w, h) {
    this.w = w; this.levels = [];
    for (let lw = w, lh = h; ; lw = (lw + 1) >> 1, lh = (lh + 1) >> 1) {
      this.levels.push({ w: lw, val: new Int32Array(lw * lh).fill(0x7fffffff), low: new Int32Array(lw * lh) });
      if (lw <= 1 && lh <= 1) break;
    }
  }
  /** True when the value of `leaf` is below `limit` (reads only the bits needed to tell). */
  below(rd, leaf, limit) {
    const x = leaf % this.w, y = (leaf / this.w) | 0;
    let low = 0;
    for (let L = this.levels.length - 1; L >= 0; L--) {
      const lv = this.levels[L], i = (y >> L) * lv.w + (x >> L);
      if (low > lv.low[i]) lv.low[i] = low; else low = lv.low[i];
      while (low < limit && low < lv.val[i]) {
        if (rd.pos >= rd.d.length && !rd.ct) return false;
        if (rd.bit()) lv.val[i] = low; else low++;
      }
      lv.low[i] = low;
    }
    return this.levels[0].val[leaf] < limit;
  }
}

/** Bits of the packet headers: after a byte FF the next byte only carries 7 bits. */
class HeaderBits {
  constructor(data) { this.d = data; this.pos = 0; this.cur = 0; this.ct = 0; this.ff = false; }
  bit() {
    if (!this.ct) { this.cur = this.pos < this.d.length ? this.d[this.pos] : 0; this.pos++; this.ct = this.ff ? 7 : 8; this.ff = this.cur === 0xff; }
    this.ct--;
    return (this.cur >> this.ct) & 1;
  }
  bits(n) {
    if (n < 0 || n > 30) throw new Error('JPEG 2000: invalid packet header');
    let v = 0;
    while (n-- > 0) v = (v << 1) | this.bit();
    return v;
  }
  align() { if (this.ff) this.pos++; this.ct = 0; this.ff = false; }
}

// ------------------------------------------------------- layout of one tile --
const BANDS = [[{ type: 0, xo: 0, yo: 0 }], [{ type: 1, xo: 1, yo: 0 }, { type: 2, xo: 0, yo: 1 }, { type: 3, xo: 1, yo: 1 }]]; // LL | HL, LH, HH
const GAIN = [0, 1, 1, 2];

function layoutTile(cs, t, budget = { packets: 0, blocks: 0 }) {
  const s = cs.siz, tile = cs.tiles[t];
  const across = Math.ceil((s.x1 - s.tx0) / s.tw), down = Math.ceil((s.y1 - s.ty0) / s.th);
  if (t < 0 || t >= across * down) throw new Error('JPEG 2000: invalid tile index');
  const p = t % across, q = (t / across) | 0;
  const tx0 = Math.max(s.tx0 + p * s.tw, s.x0), ty0 = Math.max(s.ty0 + q * s.th, s.y0);
  const tx1 = Math.min(s.tx0 + (p + 1) * s.tw, s.x1), ty1 = Math.min(s.ty0 + (q + 1) * s.th, s.y1);
  if (!(tx1 > tx0 && ty1 > ty0)) throw new Error('JPEG 2000: invalid image or tile size');
  const cod = tile.cod || cs.cod;
  if (cod.layers < 1 || cod.layers > MAX_LAYERS) throw new Error('JPEG 2000: invalid layer count');
  if (s.comps.every((sc) => Math.ceil(tx1 / sc.dx) <= Math.ceil(tx0 / sc.dx) || Math.ceil(ty1 / sc.dy) <= Math.ceil(ty0 / sc.dy))) return { cod, comps: [] };
  const comps = s.comps.map((sc, c) => {
    const st = tile.coc[c] || tile.cod || cs.coc[c] || cs.cod, qn = tile.qcc[c] || tile.qcd || cs.qcc[c] || cs.qcd;
    const cx0 = Math.ceil(tx0 / sc.dx), cy0 = Math.ceil(ty0 / sc.dy), cx1 = Math.ceil(tx1 / sc.dx), cy1 = Math.ceil(ty1 / sc.dy);
    const NL = st.levels, res = [];
    for (let r = 0; r <= NL; r++) {
      const dn = NL - r, [ppx, ppy] = st.sizes[r];
      const x0 = ceilShift(cx0, dn), y0 = ceilShift(cy0, dn), x1 = ceilShift(cx1, dn), y1 = ceilShift(cy1, dn);
      const px0 = Math.floor(x0 / 2 ** ppx), py0 = Math.floor(y0 / 2 ** ppy);
      const npw = x1 > x0 ? ceilShift(x1, ppx) - px0 : 0, nph = y1 > y0 ? ceilShift(y1, ppy) - py0 : 0;
      budget.packets += npw * nph * cod.layers;
      if (budget.packets > MAX_PACKETS) throw new Error('JPEG 2000: too many packets');
      const nb = r === 0 ? NL : NL - r + 1; // how many times this band was split off
      const bands = BANDS[r === 0 ? 0 : 1].map((b, bi) => {
        const half = nb > 0 ? 2 ** (nb - 1) : 0;
        const bx0 = ceilShift(cx0 - half * b.xo, nb), by0 = ceilShift(cy0 - half * b.yo, nb), bx1 = ceilShift(cx1 - half * b.xo, nb), by1 = ceilShift(cy1 - half * b.yo, nb);
        const w = Math.max(0, bx1 - bx0), h = Math.max(0, by1 - by0);
        // quantization: how many bit-planes the band has, and the size of one step
        let step = qn.steps[r === 0 ? 0 : 1 + 3 * (r - 1) + bi];
        if (qn.style === 1) step = qn.steps[0] ? { exp: qn.steps[0].exp - (r === 0 ? 0 : r - 1), mant: qn.steps[0].mant } : null;
        if (!step) throw new Error('JPEG 2000: quantization steps are missing');
        const planes = qn.guard + step.exp - 1;
        if (planes > 30) no(`${planes} bit-planes`);
        const delta = qn.style === 0 ? 1 : 2 ** (sc.depth + GAIN[b.type] - step.exp) * (1 + step.mant / 2048);
        // precincts, each with its code-blocks
        const pbx = r === 0 ? ppx : ppx - 1, pby = r === 0 ? ppy : ppy - 1, cbw = Math.min(st.xcb, pbx), cbh = Math.min(st.ycb, pby);
        const pbxS = 2 ** pbx, pbyS = 2 ** pby, cbwS = 2 ** cbw, cbhS = 2 ** cbh;
        const precincts = [];
        for (let j = 0; j < nph; j++) for (let i = 0; i < npw; i++) {
          const ax0 = Math.max(bx0, (px0 + i) * pbxS), ax1 = Math.min(bx1, (px0 + i + 1) * pbxS);
          const ay0 = Math.max(by0, (py0 + j) * pbyS), ay1 = Math.min(by1, (py0 + j + 1) * pbyS);
          const pr = { blocks: [], incl: null, zero: null };
          if (ax1 > ax0 && ay1 > ay0) {
            const gx0 = Math.floor(ax0 / cbwS), gx1 = ceilShift(ax1, cbw), gy0 = Math.floor(ay0 / cbhS), gy1 = ceilShift(ay1, cbh);
            budget.blocks += (gx1 - gx0) * (gy1 - gy0);
            if (budget.blocks > MAX_CODEBLOCKS) throw new Error('JPEG 2000: too many code-blocks');
            for (let gy = gy0; gy < gy1; gy++) for (let gx = gx0; gx < gx1; gx++) {
              const kx0 = Math.max(ax0, gx * cbwS), kx1 = Math.min(ax1, (gx + 1) * cbwS), ky0 = Math.max(ay0, gy * cbhS), ky1 = Math.min(ay1, (gy + 1) * cbhS);
              pr.blocks.push({ x: kx0 - bx0, y: ky0 - by0, w: kx1 - kx0, h: ky1 - ky0, included: false, zero: 0, lblock: 3, passes: 0, segs: [] });
            }
            pr.incl = new TagTree(gx1 - gx0, gy1 - gy0);
            pr.zero = new TagTree(gx1 - gx0, gy1 - gy0);
          }
          precincts.push(pr);
        }
        return { type: b.type, bx0, by0, w, h, planes, delta, precincts, coef: new Float64Array(w * h) };
      });
      // where each precinct starts on the image grid (for the progression orders that go by position)
      const at = [];
      for (let j = 0; j < nph; j++) for (let i = 0; i < npw; i++) at.push([Math.max(ty0, ((py0 + j) * 2 ** (ppy + dn)) * sc.dy), Math.max(tx0, ((px0 + i) * 2 ** (ppx + dn)) * sc.dx)]);
      res.push({ x0, y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0), bands, at });
    }
    return { st, res, x0: cx0, y0: cy0, w: Math.max(0, cx1 - cx0), h: Math.max(0, cy1 - cy0), reversible: st.reversible };
  });
  return { cod, comps };
}

/** Every packet of a tile in the order it is stored: [layer, resolution, component, precinct]. */
function packetOrder(cod, comps) {
  if (cod.layers < 1 || cod.layers > MAX_LAYERS) throw new Error('JPEG 2000: invalid layer count');
  let total = 0;
  for (const c of comps) for (const r of c.res) total += r.at.length * cod.layers;
  if (total > MAX_PACKETS) throw new Error('JPEG 2000: too many packets');
  if (!total) return [];
  const out = [], L = cod.layers, maxR = Math.max(...comps.map((c) => c.res.length));
  const each = (r, c, fn) => { if (r < comps[c].res.length) for (let k = 0; k < comps[c].res[r].at.length; k++) fn(k); };
  if (cod.order === 0) { // layer, resolution, component, position
    for (let l = 0; l < L; l++) for (let r = 0; r < maxR; r++) for (let c = 0; c < comps.length; c++) each(r, c, (k) => out.push([l, r, c, k]));
  } else if (cod.order === 1) { // resolution, layer, component, position
    for (let r = 0; r < maxR; r++) for (let l = 0; l < L; l++) for (let c = 0; c < comps.length; c++) each(r, c, (k) => out.push([l, r, c, k]));
  } else {
    // by position: list the precincts with where they start, sort, then all layers of each
    const list = [];
    for (let c = 0; c < comps.length; c++) for (let r = 0; r < comps[c].res.length; r++) each(r, c, (k) => list.push({ r, c, k, y: comps[c].res[r].at[k][0], x: comps[c].res[r].at[k][1] }));
    const keys = { 2: ['r', 'y', 'x', 'c', 'k'], 3: ['y', 'x', 'c', 'r', 'k'], 4: ['c', 'y', 'x', 'r', 'k'] }[cod.order];
    if (!keys) throw new Error('JPEG 2000: unknown progression order');
    list.sort((a, b) => { for (const key of keys) if (a[key] !== b[key]) return a[key] - b[key]; return 0; });
    for (const e of list) for (let l = 0; l < L; l++) out.push([l, e.r, e.c, e.k]);
  }
  return out;
}

// ------------------------------------------------------------------- tier 2 --
// How many more coding passes fit in the codeword segment a block is in, and whether
// the next pass opens a new segment. Normally a block is one segment.
function segmentRoom(done, style) {
  if (style & 4) return [1, true]; // every pass ends its segment
  if (style & 1) { // bypass: after ten passes, two raw passes and one coded pass take turns
    if (done < 10) return [10 - done, done === 0];
    const ph = (done - 10) % 3;
    return ph === 0 ? [2, true] : [1, ph === 2];
  }
  return [0x7fffffff, done === 0];
}
function readPackets(data, cod, comps) {
  const rd = new HeaderBits(data);
  for (const [layer, r, c, k] of packetOrder(cod, comps)) {
    if (rd.pos >= data.length) break; // cut short: use what there is
    const comp = comps[c], res = comp.res[r];
    if (cod.sop && u16(data, rd.pos) === 0xff91) rd.pos += 6;
    const got = [];
    if (rd.bit()) {
      for (const band of res.bands) {
        const pr = band.precincts[k];
        for (let i = 0; i < pr.blocks.length; i++) {
          const cb = pr.blocks[i];
          if (cb.included ? !rd.bit() : !pr.incl.below(rd, i, layer + 1)) continue;
          if (!cb.included) {
            cb.included = true;
            let z = 1;
            while (!pr.zero.below(rd, i, z)) {
              if (rd.pos >= data.length && !rd.ct) return;
              z++;
            }
            cb.zero = z - 1;
          }
          let n = 1;
          if (rd.bit()) { n = 2; if (rd.bit()) { n = 3 + rd.bits(2); if (n === 6) { n = 6 + rd.bits(5); if (n === 37) n = 37 + rd.bits(7); } } }
          while (rd.bit()) {
            cb.lblock++;
            if (cb.lblock > 30) throw new Error('JPEG 2000: invalid packet header');
          }
          while (n > 0) {
            const [room, fresh] = segmentRoom(cb.passes, comp.st.style), m = Math.min(n, room);
            const lenBits = cb.lblock + floorLog2(m);
            if (lenBits > 30) throw new Error('JPEG 2000: invalid packet header');
            got.push({ cb, passes: m, fresh, len: rd.bits(lenBits) });
            cb.passes += m; n -= m;
          }
        }
      }
    }
    rd.align();
    if (cod.eph && u16(data, rd.pos) === 0xff92) rd.pos += 2;
    for (const g of got) {
      if (g.len < 0 || rd.pos + g.len > data.length) throw new Error('JPEG 2000: invalid packet header');
      const bytes = data.subarray(rd.pos, rd.pos + g.len);
      rd.pos += g.len;
      if (g.fresh || !g.cb.segs.length) g.cb.segs.push({ passes: g.passes, chunks: [bytes] });
      else { const sg = g.cb.segs[g.cb.segs.length - 1]; sg.passes += g.passes; sg.chunks.push(bytes); }
    }
  }
}

// ------------------------------------------------------------------- tier 1 --
// The MQ arithmetic decoder (the same one JBIG2 uses). QE[i] = [Qe, next if MPS, next if LPS, switch].
const QE = [
  [0x5601, 1, 1, 1], [0x3401, 2, 6, 0], [0x1801, 3, 9, 0], [0x0ac1, 4, 12, 0], [0x0521, 5, 29, 0], [0x0221, 38, 33, 0], [0x5601, 7, 6, 1], [0x5401, 8, 14, 0],
  [0x4801, 9, 14, 0], [0x3801, 10, 14, 0], [0x3001, 11, 17, 0], [0x2401, 12, 18, 0], [0x1c01, 13, 20, 0], [0x1601, 29, 21, 0], [0x5601, 15, 14, 1], [0x5401, 16, 14, 0],
  [0x5101, 17, 15, 0], [0x4801, 18, 16, 0], [0x3801, 19, 17, 0], [0x3401, 20, 18, 0], [0x3001, 21, 19, 0], [0x2801, 22, 19, 0], [0x2401, 23, 20, 0], [0x2201, 24, 21, 0],
  [0x1c01, 25, 22, 0], [0x1801, 26, 23, 0], [0x1601, 27, 24, 0], [0x1401, 28, 25, 0], [0x1201, 29, 26, 0], [0x1101, 30, 27, 0], [0x0ac1, 31, 28, 0], [0x09c1, 32, 29, 0],
  [0x08a1, 33, 30, 0], [0x0521, 34, 31, 0], [0x0441, 35, 32, 0], [0x02a1, 36, 33, 0], [0x0221, 37, 34, 0], [0x0141, 38, 35, 0], [0x0111, 39, 36, 0], [0x0085, 40, 37, 0],
  [0x0049, 41, 38, 0], [0x0025, 42, 39, 0], [0x0015, 43, 40, 0], [0x0009, 44, 41, 0], [0x0005, 45, 42, 0], [0x0001, 45, 43, 0], [0x5601, 46, 46, 0],
];
const QE_Q = Uint16Array.from(QE, (e) => e[0]), QE_M = Uint8Array.from(QE, (e) => e[1]), QE_L = Uint8Array.from(QE, (e) => e[2]), QE_S = Uint8Array.from(QE, (e) => e[3]);

class MQ {
  /** `d` must have two bytes FF after its `end`. */
  constructor(d, end) {
    this.d = d; this.end = end; this.bp = 0;
    this.chigh = d[0]; this.clow = 0; this.ct = 0;
    this.byteIn();
    this.chigh = ((this.chigh << 7) & 0xffff) | ((this.clow >> 9) & 0x7f);
    this.clow = (this.clow << 7) & 0xffff;
    this.ct -= 7;
    this.a = 0x8000;
  }
  byteIn() {
    const d = this.d;
    if (d[this.bp] === 0xff) {
      if (d[this.bp + 1] > 0x8f) { this.clow += 0xff00; this.ct = 8; } else { this.bp++; this.clow += d[this.bp] << 9; this.ct = 7; }
    } else { this.bp++; this.clow += this.bp < this.end ? d[this.bp] << 8 : 0xff00; this.ct = 8; }
    if (this.clow > 0xffff) { this.chigh += this.clow >> 16; this.clow &= 0xffff; }
  }
  /** One decision in context `cx` (cxs[cx] = state index * 2 + likelier symbol). */
  bit(cxs, cx) {
    let idx = cxs[cx] >> 1, mps = cxs[cx] & 1, d;
    const qe = QE_Q[idx];
    let a = this.a - qe;
    if (this.chigh < qe) {
      if (a < qe) { a = qe; d = mps; idx = QE_M[idx]; } else { a = qe; d = 1 ^ mps; if (QE_S[idx]) mps = d; idx = QE_L[idx]; }
    } else {
      this.chigh -= qe;
      if (a & 0x8000) { this.a = a; return mps; }
      if (a < qe) { d = 1 ^ mps; if (QE_S[idx]) mps = d; idx = QE_L[idx]; } else { d = mps; idx = QE_M[idx]; }
    }
    do {
      if (this.ct === 0) this.byteIn();
      a <<= 1;
      this.chigh = ((this.chigh << 1) & 0xffff) | ((this.clow >> 15) & 1);
      this.clow = (this.clow << 1) & 0xffff;
      this.ct--;
    } while (!(a & 0x8000));
    this.a = a;
    cxs[cx] = (idx << 1) | mps;
    return d;
  }
}
/** Bits stored as they are (the "bypass" passes). */
class RawBits {
  constructor(d, end) { this.d = d; this.end = end; this.pos = 0; this.cur = 0; this.ct = 0; }
  bit() {
    if (!this.ct) { const ff = this.cur === 0xff; this.cur = this.pos < this.end ? this.d[this.pos++] : 0xff; this.ct = ff ? 7 : 8; }
    this.ct--;
    return (this.cur >> this.ct) & 1;
  }
}

// Context of "is this coefficient significant", from its significant neighbors:
// h beside it (0-2), v above and below (0-2), d on the diagonals (0-4). One table per band type.
const ZC = [0, 1, 2, 3].map((type) => {
  const t = new Uint8Array(45);
  for (let h = 0; h < 3; h++) for (let v = 0; v < 3; v++) for (let d = 0; d < 5; d++) {
    let c;
    if (type === 3) { const hv = h + v; c = d >= 3 ? 8 : d === 2 ? (hv ? 7 : 6) : d === 1 ? (hv >= 2 ? 5 : hv ? 4 : 3) : hv >= 2 ? 2 : hv; } // HH
    else { const a = type === 1 ? v : h, b = type === 1 ? h : v; c = a === 2 ? 8 : a === 1 ? (b ? 7 : d ? 6 : 5) : b === 2 ? 4 : b === 1 ? 3 : d >= 2 ? 2 : d; } // LL, LH; HL with h and v swapped
    t[h * 15 + v * 5 + d] = c;
  }
  return t;
});
const SIGN_CX = [13, 12, 11, 10, 9, 10, 11, 12, 13], SIGN_FLIP = [1, 1, 1, 1, 0, 0, 0, 0, 0];
const CX_RUN = 17, CX_UNI = 18;
const freshContexts = (cx) => { cx.fill(0); cx[0] = 4 << 1; cx[CX_RUN] = 3 << 1; cx[CX_UNI] = 46 << 1; };

function join(chunks) {
  let n = 0;
  for (const c of chunks) n += c.length;
  const out = new Uint8Array(n + 2);
  let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  out[n] = out[n + 1] = 0xff; // the decoders read ones past the end
  return out;
}

/** Decodes one code-block into its band's coefficients. */
function decodeBlock(cb, band, style, reversible) {
  const w = cb.w, h = cb.h, W = w + 2, n = W * (h + 2);
  const sig = new Uint8Array(n), neg = new Uint8Array(n), seen = new Uint8Array(n), refined = new Uint8Array(n), low = new Uint8Array(n);
  const mag = new Int32Array(n), cx = new Uint8Array(19), zc = ZC[band.type];
  const bypass = !!(style & 1), reset = !!(style & 2), causal = !!(style & 8), segsym = !!(style & 32);
  freshContexts(cx);
  let bp = band.planes - 1 - cb.zero, pass = 0, dec = null, raw = false;

  // is the row below part of the picture a coefficient may look at? (not across a stripe when "vertically causal")
  const under = (y) => (causal && (y & 3) === 3 ? 0 : 1);
  const sign = (i, u) => {
    if (raw) return dec.bit();
    let hc = (sig[i - 1] ? 1 - 2 * neg[i - 1] : 0) + (sig[i + 1] ? 1 - 2 * neg[i + 1] : 0);
    let vc = (sig[i - W] ? 1 - 2 * neg[i - W] : 0) + (u && sig[i + W] ? 1 - 2 * neg[i + W] : 0);
    hc = hc > 1 ? 1 : hc < -1 ? -1 : hc; vc = vc > 1 ? 1 : vc < -1 ? -1 : vc;
    const k = (hc + 1) * 3 + vc + 1;
    return dec.bit(cx, SIGN_CX[k]) ^ SIGN_FLIP[k];
  };
  const found = (i, u) => { neg[i] = sign(i, u); sig[i] = 1; mag[i] |= 1 << bp; low[i] = bp; };

  function significance() {
    for (let y0 = 0; y0 < h; y0 += 4) for (let x = 0; x < w; x++) for (let y = y0, ye = Math.min(h, y0 + 4); y < ye; y++) {
      const i = (y + 1) * W + x + 1;
      if (sig[i]) continue;
      const u = under(y), hh = sig[i - 1] + sig[i + 1], vv = sig[i - W] + (u ? sig[i + W] : 0), dd = sig[i - W - 1] + sig[i - W + 1] + (u ? sig[i + W - 1] + sig[i + W + 1] : 0);
      if (!(hh + vv + dd)) continue;
      seen[i] = 1;
      if (raw ? dec.bit() : dec.bit(cx, zc[hh * 15 + vv * 5 + dd])) found(i, u);
    }
  }
  function refinement() {
    for (let y0 = 0; y0 < h; y0 += 4) for (let x = 0; x < w; x++) for (let y = y0, ye = Math.min(h, y0 + 4); y < ye; y++) {
      const i = (y + 1) * W + x + 1;
      if (!sig[i] || seen[i]) continue;
      let b;
      if (raw) b = dec.bit();
      else {
        const u = under(y);
        const any = sig[i - 1] + sig[i + 1] + sig[i - W] + sig[i - W - 1] + sig[i - W + 1] + (u ? sig[i + W] + sig[i + W - 1] + sig[i + W + 1] : 0);
        b = dec.bit(cx, refined[i] ? 16 : any ? 15 : 14);
      }
      refined[i] = 1; low[i] = bp;
      if (b) mag[i] |= 1 << bp;
    }
  }
  function cleanup() {
    for (let y0 = 0; y0 < h; y0 += 4) for (let x = 0; x < w; x++) {
      let y = y0;
      const ye = Math.min(h, y0 + 4);
      if (y0 + 4 <= h) {
        // a whole column of four with nothing significant around it is coded as a run
        let any = 0;
        for (let yy = y0 - 1, last = causal ? y0 + 3 : y0 + 4; yy <= last; yy++) { const i = (yy + 1) * W + x + 1; any += sig[i - 1] + sig[i] + sig[i + 1]; }
        if (!any) {
          if (!dec.bit(cx, CX_RUN)) continue;
          y = y0 + ((dec.bit(cx, CX_UNI) << 1) | dec.bit(cx, CX_UNI));
          found((y + 1) * W + x + 1, under(y));
          y++;
        }
      }
      for (; y < ye; y++) {
        const i = (y + 1) * W + x + 1;
        if (sig[i] || seen[i]) continue;
        const u = under(y), hh = sig[i - 1] + sig[i + 1], vv = sig[i - W] + (u ? sig[i + W] : 0), dd = sig[i - W - 1] + sig[i - W + 1] + (u ? sig[i + W - 1] + sig[i + W + 1] : 0);
        if (dec.bit(cx, zc[hh * 15 + vv * 5 + dd])) found(i, u);
      }
    }
    seen.fill(0);
    if (segsym) for (let k = 0; k < 4; k++) dec.bit(cx, CX_UNI);
  }

  all: for (const sg of cb.segs) {
    const buf = join(sg.chunks), kind0 = pass === 0 ? 2 : (pass - 1) % 3;
    raw = bypass && pass >= 10 && kind0 !== 2;
    dec = raw ? new RawBits(buf, buf.length - 2) : new MQ(buf, buf.length - 2);
    for (let k = 0; k < sg.passes; k++, pass++) {
      const kind = pass === 0 ? 2 : (pass - 1) % 3; // 0 significance, 1 refinement, 2 cleanup
      if (kind === 0) bp--; // each bit-plane after the first starts with a significance pass
      if (bp < 0) break all;
      if (kind === 0) significance(); else if (kind === 1) refinement(); else cleanup();
      if (reset) freshContexts(cx);
    }
  }

  const out = band.coef, bw = band.w, delta = band.delta;
  for (let y = 0; y < h; y++) for (let x = 0, i = (y + 1) * W + 1, o = (cb.y + y) * bw + cb.x; x < w; x++, i++, o++) {
    if (!mag[i]) continue;
    // The bits below the last one read are unknown, so take the middle of what they could be.
    // Lossless files need this too: an encoder may leave out a last bit-plane that the middle gets right.
    const v = reversible ? mag[i] + ((1 << low[i]) >> 1) : (mag[i] + 0.5 * (1 << low[i])) * delta;
    out[o] = neg[i] ? -v : v;
  }
}

// ------------------------------------------------------------------ wavelet --
const PAD = 6, K97 = 1.230174104914001, A97 = -1.586134342059924, B97 = -0.052980118572961, G97 = 0.882911075530934, D97 = 0.443506852043971;
/** Puts one line back together in place: b[PAD .. PAD+n) holds low and high samples in turn; `odd` = the line starts on an odd coordinate. */
function lift(b, n, odd, reversible) {
  if (n <= 0) return;
  if (n === 1) { if (odd) b[PAD] = reversible ? Math.trunc(b[PAD] / 2) : b[PAD] / 2; return; }
  // mirror the line at both ends
  const per = 2 * (n - 1);
  for (let k = 1; k <= 5; k++) {
    let a = k % per; if (a > n - 1) a = per - a;
    let z = (n - 1 + k) % per; if (z > n - 1) z = per - z;
    b[PAD - k] = b[PAD + a]; b[PAD + n - 1 + k] = b[PAD + z];
  }
  const ev = (i) => i + ((i + odd) & 1), od = (i) => i + 1 - ((i + odd) & 1); // first even / odd coordinate at or after i
  if (reversible) {
    for (let i = PAD + ev(-1); i <= PAD + n; i += 2) b[i] -= Math.floor((b[i - 1] + b[i + 1] + 2) / 4);
    for (let i = PAD + od(0); i < PAD + n; i += 2) b[i] += Math.floor((b[i - 1] + b[i + 1]) / 2);
    return;
  }
  for (let i = PAD + ev(-4); i <= PAD + n + 3; i += 2) b[i] *= K97;
  for (let i = PAD + od(-5); i <= PAD + n + 4; i += 2) b[i] /= K97;
  for (let i = PAD + ev(-3); i <= PAD + n + 2; i += 2) b[i] -= D97 * (b[i - 1] + b[i + 1]);
  for (let i = PAD + od(-2); i <= PAD + n + 1; i += 2) b[i] -= G97 * (b[i - 1] + b[i + 1]);
  for (let i = PAD + ev(-1); i <= PAD + n; i += 2) b[i] -= B97 * (b[i - 1] + b[i + 1]);
  for (let i = PAD + od(0); i < PAD + n; i += 2) b[i] -= A97 * (b[i - 1] + b[i + 1]);
}
/** All resolutions of one component of a tile back into samples. */
function synthesize(comp) {
  const r0 = comp.res[0];
  let cur = { a: r0.bands[0].coef, w: r0.w, x0: r0.x0, y0: r0.y0 };
  for (let r = 1; r < comp.res.length; r++) {
    const res = comp.res[r], W = res.w, H = res.h, out = new Float64Array(W * H);
    const src = [cur, ...res.bands.map((b) => ({ a: b.coef, w: b.w, x0: b.bx0, y0: b.by0 }))]; // LL, HL, LH, HH
    for (let y = 0; y < H; y++) {
      const Y = res.y0 + y;
      for (let x = 0; x < W; x++) {
        const X = res.x0 + x, s = src[(X & 1) + 2 * (Y & 1)];
        out[y * W + x] = s.a[(Math.floor(Y / 2) - s.y0) * s.w + Math.floor(X / 2) - s.x0];
      }
    }
    if (W > 0 && H > 0) {
      const b = new Float64Array(Math.max(W, H) + 2 * PAD);
      for (let y = 0; y < H; y++) { // along the rows first, then down the columns
        for (let x = 0; x < W; x++) b[PAD + x] = out[y * W + x];
        lift(b, W, res.x0 & 1, comp.reversible);
        for (let x = 0; x < W; x++) out[y * W + x] = b[PAD + x];
      }
      for (let x = 0; x < W; x++) {
        for (let y = 0; y < H; y++) b[PAD + y] = out[y * W + x];
        lift(b, H, res.y0 & 1, comp.reversible);
        for (let y = 0; y < H; y++) out[y * W + x] = b[PAD + y];
      }
    }
    cur = { a: out, w: W, x0: res.x0, y0: res.y0 };
  }
  return cur.a;
}

// --------------------------------------------------------------------- main --
/**
 * Decodes a JPEG 2000 picture.
 * @param {Uint8Array} bytes a codestream or a JP2 file
 * @returns {{ width, height, components, depth, signed, data }} samples of all components in turn
 *   (Uint8Array up to 8 bits, else Int16Array / Uint16Array, or 32-bit above 16 bits)
 */
export function decodeJpeg2000(bytes, expect) {
  const cs = parse(bytes), s = cs.siz, nc = s.comps.length, c0 = s.comps[0];
  if (nc < 1 || nc > 4 || s.comps.some((c) => c.dx <= 0 || c.dy <= 0)) throw new Error('JPEG 2000: invalid SIZ marker');
  if (s.comps.some((c) => c.dx !== c0.dx || c.dy !== c0.dy)) no('components of different sizes');
  const ox = Math.ceil(s.x0 / c0.dx), oy = Math.ceil(s.y0 / c0.dy), width = Math.ceil(s.x1 / c0.dx) - ox, height = Math.ceil(s.y1 / c0.dy) - oy;
  if (!(width > 0 && height > 0 && s.tw > 0 && s.th > 0)) throw new Error('JPEG 2000: invalid image or tile size');
  // `expect` (optional): the number of samples the caller wants; any other size is refused before allocating
  if (expect !== undefined && width * height * nc !== expect) throw new Error('JPEG 2000: the picture does not have the size the file says');
  if (width * height * nc > (1 << 26)) throw new Error('JPEG 2000: image is too large');
  const depth = c0.depth, signed = c0.signed;
  const Out = depth <= 8 && !signed ? Uint8Array : depth <= 16 ? (signed ? Int16Array : Uint16Array) : signed ? Int32Array : Uint32Array;
  const data = new Out(width * height * nc);
  const budget = { packets: 0, blocks: 0 };
  for (let t = 0; t < cs.tiles.length; t++) {
    const tile = cs.tiles[t];
    if (!tile || !tile.parts.length) continue;
    const { cod, comps } = layoutTile(cs, t, budget);
    if (!comps.length) continue;
    readPackets(tile.parts.length === 1 ? tile.parts[0] : join(tile.parts).subarray(0, tile.parts.reduce((n, p) => n + p.length, 0)), cod, comps);
    const planes = comps.map((comp) => {
      for (const res of comp.res) for (const band of res.bands) for (const pr of band.precincts) for (const cb of pr.blocks) if (cb.segs.length) decodeBlock(cb, band, comp.st.style, comp.reversible);
      return synthesize(comp);
    });
    if (cod.mct && nc >= 3) { // the three components were stored as brightness and two color differences
      const [a, b, c] = planes;
      for (let i = 0; i < a.length; i++) {
        const y = a[i], u = b[i], v = c[i];
        if (comps[0].reversible) { const g = y - Math.floor((u + v) / 4); a[i] = v + g; b[i] = g; c[i] = u + g; }
        else { a[i] = y + 1.402 * v; b[i] = y - 0.34413 * u - 0.71414 * v; c[i] = y + 1.772 * u; }
      }
    }
    for (let c = 0; c < nc; c++) {
      const comp = comps[c], sc = s.comps[c], src = planes[c];
      const shift = sc.signed ? 0 : 2 ** (sc.depth - 1), lo = sc.signed ? -(2 ** (sc.depth - 1)) : 0, hi = sc.signed ? 2 ** (sc.depth - 1) - 1 : 2 ** sc.depth - 1;
      for (let y = 0; y < comp.h; y++) for (let x = 0, i = y * comp.w, o = ((comp.y0 - oy + y) * width + comp.x0 - ox) * nc + c; x < comp.w; x++, i++, o += nc) {
        const v = Math.round(src[i]) + shift;
        data[o] = v < lo ? lo : v > hi ? hi : v;
      }
    }
  }
  return { width, height, components: nc, depth, signed, data };
}
