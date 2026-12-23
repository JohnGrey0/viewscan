// Decoder tests against public DICOM sample files (pydicom's test data).
//   node test/run.mjs [folder]
// The folder defaults to test/fixtures, or the VIEWSCAN_FIXTURES environment variable.
// Files that are not present are skipped, so the test runs with whatever samples you have.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readDicom, num } from '../public/js/dicom.js';
import { summarize, organize, MAX_FRAMES } from '../public/js/series.js';
import { decodeFrame, UnsupportedError } from '../public/js/pixels.js';
import { decodeRle } from '../public/js/codecs/rle.js';
import { decodeJpeg2000 } from '../public/js/codecs/jpeg2000.js';
import { decodeJpegLossless } from '../public/js/codecs/jpegll.js';
import { Volume } from '../public/js/volume.js';
import { brainModel, brainAnswer } from '../public/js/segment.js';
import { loadFix, fixStore } from '../public/js/fixes.js';

const dir = process.argv[2] || process.env.VIEWSCAN_FIXTURES || path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
let failed = 0, passed = 0, skipped = 0;
const ok = (cond, msg) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${msg}`); if (cond) passed++; else failed++; };
const skip = (msg) => { console.log(`skip ${msg}`); skipped++; };
const has = (name) => fs.existsSync(path.join(dir, name));

async function frames(name) {
  const ds = await readDicom(new Uint8Array(fs.readFileSync(path.join(dir, name))));
  const n = Math.max(1, num(ds, '00280008', 1));
  const out = [];
  for (let f = 0; f < n; f++) out.push(await decodeFrame(ds, f));
  return { ds, out, sum: summarize(ds) };
}
const same = (a, b) => a.length === b.length && a.every((fa, i) => fa.data.length === b[i].data.length && fa.data.every((v, k) => v === b[i].data[k]));

// one image stored several different ways must decode to identical values
const groups = [
  ['MR_small.dcm', ['MR_small_implicit.dcm', 'MR_small_bigendian.dcm', 'MR_small_expb.dcm', 'MR_small_RLE.dcm', 'MR_small_jp2klossless.dcm', 'MR_small_jpeg_ls_lossless.dcm']],
  ['emri_small.dcm', ['emri_small_RLE.dcm', 'emri_small_jpeg_2k_lossless.dcm', 'emri_small_jpeg_ls_lossless.dcm']],
  ['SC_rgb.dcm', ['SC_rgb_rle.dcm']],
];
for (const [ref, others] of groups) {
  if (!has(ref)) { skip(`${ref} (not in ${dir})`); continue; }
  const r = await frames(ref);
  const f0 = r.out[0];
  ok(r.out.length > 0 && f0.data.length === f0.rows * f0.cols * (f0.color ? 4 : 1), `${ref}: ${r.out.length} frame(s) ${f0.cols}x${f0.rows} ${f0.data.constructor.name}${f0.color ? ' color' : ` range ${f0.min}..${f0.max}`}`);
  for (const o of others) {
    if (!has(o)) { skip(o); continue; }
    try { ok(same(r.out, (await frames(o)).out), `${o} matches ${ref}`); }
    catch (err) { if (err instanceof UnsupportedError) skip(`${o}: ${err.message}`); else ok(false, `${o}: ${err.message}`); }
  }
}
for (const name of ['CT_small.dcm', 'JPEG-LL.dcm', 'JPEG2000.dcm', 'image_dfl.dcm', 'rtdose.dcm', 'MR-SIEMENS-DICOM-WithOverlays.dcm']) {
  if (!has(name)) { skip(name); continue; }
  try {
    const r = await frames(name);
    const f0 = r.out[0];
    ok(Number.isFinite(f0.min) && f0.max > f0.min, `${name}: ${r.out.length} frame(s) ${f0.cols}x${f0.rows} ${f0.data.constructor.name} range ${f0.min}..${f0.max} ${f0.unit}`);
  } catch (err) { ok(false, `${name}: ${err.message}`); }
}
// multi-frame MR file
if (has('emri_small.dcm')) {
  const r = await frames('emri_small.dcm');
  const st = organize([{ file: 0, info: r.sum.info, frames: r.sum.frames }])[0].series[0].stacks;
  // this sample carries no per-frame positions, so it must come out as one plain 10-frame stack
  ok(r.sum.frames.length === 10 && st.length === 1 && st[0].n === 10 && !st[0].volume, `emri_small: multi-frame file becomes one ${st[0].n}-frame stack (${st[0].layout})`);
}

// Damaged or hostile files (built here, no fixtures needed): each must fail quickly with an
// error, never hang, exhaust memory or come out as a picture of the wrong size.
{
  const el = (g, e, vr, val, longLen) => {
    const v = Buffer.from(val);
    if (['OB', 'UN'].includes(vr)) { const h = Buffer.alloc(12); h.writeUInt16LE(g, 0); h.writeUInt16LE(e, 2); h.write(vr, 4, 'latin1'); h.writeUInt32LE(longLen ?? v.length, 8); return Buffer.concat([h, v]); }
    const h = Buffer.alloc(8); h.writeUInt16LE(g, 0); h.writeUInt16LE(e, 2); h.write(vr, 4, 'latin1'); h.writeUInt16LE(v.length, 6); return Buffer.concat([h, v]);
  };
  const us = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n); return b; };
  const item = (b) => { const h = Buffer.alloc(8); h.writeUInt16LE(0xfffe, 0); h.writeUInt16LE(0xe000, 2); h.writeUInt32LE(b.length, 4); return Buffer.concat([h, b]); };
  const seqEnd = Buffer.from([0xfe, 0xff, 0xdd, 0xe0, 0, 0, 0, 0]);
  const pre = Buffer.concat([Buffer.alloc(128), Buffer.from('DICM')]);
  const image = (ts, rows, cols, frag) => Buffer.concat([pre, el(2, 0x10, 'UI', ts), el(0x28, 2, 'US', us(1)), el(0x28, 0x10, 'US', us(rows)),
    el(0x28, 0x11, 'US', us(cols)), el(0x28, 0x100, 'US', us(8)), el(0x7fe0, 0x10, 'OB', Buffer.concat([item(Buffer.alloc(0)), item(frag), seqEnd]), 0xffffffff)]);
  const fails = async (name, bytes, re) => {
    const t = performance.now();
    let msg = 'no error';
    try { const ds = await readDicom(new Uint8Array(bytes)); summarize(ds); await decodeFrame(ds, 0); } catch (err) { msg = err.message; }
    ok(re.test(msg) && performance.now() - t < 2000, `${name}: ${msg}`);
  };
  // a 2 GB length on the transfer syntax element once built a 2 GB string and crashed the server
  await fails('file meta with a 2 GB length', Buffer.concat([pre, el(2, 0x10, 'UN', '1.2.840.10008.1.2.1\0', 0x7fffffff)]), /no pixel data/);
  // a JPEG lossless frame of 8 x 8 inside a file that says 64 x 64
  const jpeg = (w, h) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xc4, 0, 20, 0x00, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]),
    Buffer.from([0xff, 0xc3, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0, 0xff, 0xda, 0, 8, 1, 1, 0, 1, 0, 0]), Buffer.alloc(16), Buffer.from([0xff, 0xd9])]);
  await fails('JPEG lossless frame smaller than the file says', image('1.2.840.10008.1.2.4.70', 64, 64, jpeg(8, 8)), /does not have the size/);
  await fails('JPEG lossless frame claiming 20000 x 20000', image('1.2.840.10008.1.2.4.70', 64, 64, jpeg(20000, 20000)), /does not have the size/);
  // an RLE frame of a few bytes that says it is 30000 x 30000 (would ask for gigabytes)
  const rle = Buffer.alloc(66); rle.writeUInt32LE(1, 0); rle.writeUInt32LE(64, 4); rle[64] = 0x81;
  await fails('RLE frame claiming 30000 x 30000', image('1.2.840.10008.1.2.5', 30000, 30000, rle), /too large/);

  // Deflated DICOM: full-scan bomb throws, oversized header with stopAtPixel throws,
  // and normal deflated file with small header + large pixel data succeeds with stopAtPixel
  {
    const raw = Buffer.alloc(128 * 1024);
    const deflated = zlib.deflateRawSync(raw);
    const dcm = Buffer.concat([pre, el(2, 0x10, 'UI', '1.2.840.10008.1.2.1.99'), deflated]);
    let errMsg = '';
    try { await readDicom(new Uint8Array(dcm), { maxInflateBytes: 16384 }); }
    catch (err) { errMsg = err.message; }
    ok(/size limit/i.test(errMsg), `deflate bomb rejected cleanly: ${errMsg}`);

    let hdrErr = '';
    try { await readDicom(new Uint8Array(dcm), { stopAtPixel: true, maxInflateBytes: 16384 }); }
    catch (err) { hdrErr = err.message; }
    ok(/size limit/i.test(hdrErr), `deflate header exceeding limit rejected cleanly: ${hdrErr}`);

    const smallHeaderBigPixels = Buffer.concat([
      el(0x10, 0x10, 'PN', 'DOE^JANE'),
      el(0x28, 0x10, 'US', us(256)),
      el(0x28, 0x11, 'US', us(256)),
      el(0x7fe0, 0x10, 'OB', Buffer.alloc(128 * 1024)),
    ]);
    const bigDfl = Buffer.concat([pre, el(2, 0x10, 'UI', '1.2.840.10008.1.2.1.99'), zlib.deflateRawSync(smallHeaderBigPixels)]);
    const dsHdr = await readDicom(new Uint8Array(bigDfl), { stopAtPixel: true, maxInflateBytes: 16384 });
    ok(!!dsHdr._pixel && !dsHdr._truncated && dsHdr['00100010'] === 'DOE^JANE' && dsHdr['00280010'] === 256,
      'deflated file with small header + large pixels succeeds on stopAtPixel prefix');
  }

  // Deeply nested sequences (> 32) throw cleanly (not _truncated)
  {
    const sqOpen = Buffer.from([0x08, 0x00, 0x15, 0x11, 0x53, 0x51, 0, 0, 0xff, 0xff, 0xff, 0xff, 0xfe, 0xff, 0x00, 0xe0, 0xff, 0xff, 0xff, 0xff]);
    const deep = Buffer.concat([pre, el(2, 0x10, 'UI', '1.2.840.10008.1.2.1\0'), ...Array.from({ length: 40 }, () => sqOpen)]);
    let errMsg = '';
    try { await readDicom(new Uint8Array(deep)); }
    catch (err) { errMsg = err.message; }
    ok(/too deep/i.test(errMsg), `deeply nested sequences rejected cleanly: ${errMsg}`);
  }

  // Fixed-length sequence item whose inner LONG_VR header crosses itemEnd (c.off + 12 > end)
  {
    const truncLong = Buffer.from([0x08, 0x00, 0x99, 0x99, 0x4f, 0x42, 0, 0, 0, 0]); // 10 bytes (< 12) for OB
    const sq = Buffer.concat([
      Buffer.from([0x08, 0x00, 0x15, 0x11, 0x53, 0x51, 0, 0]), // SQ
      Buffer.from([18, 0, 0, 0]), // seq length = 8 (item hdr) + 10 (item body)
      Buffer.from([0xfe, 0xff, 0x00, 0xe0, 10, 0, 0, 0]), // item length = 10
      truncLong,
      el(0x10, 0x10, 'PN', 'AFTER_SEQ '), // trailing data past seqEnd
    ]);
    const dcm = Buffer.concat([pre, el(2, 0x10, 'UI', '1.2.840.10008.1.2.1\0'), sq]);
    const ds = await readDicom(new Uint8Array(dcm));
    ok(ds._truncated === true && ds['00100010'] === undefined, 'fixed-length sequence stops at item end when LONG_VR header overflows end');
  }

  // RLE decoder hardening: short header, out-of-bounds offsets, and 32-bit samples
  {
    let shortErr = '';
    try { decodeRle(new Uint8Array(32), 2, 2, 1, 1); } catch (e) { shortErr = e.message; }
    ok(/too short/i.test(shortErr), `RLE short header rejected: ${shortErr}`);

    const badOff = new Uint8Array(64);
    const dv = new DataView(badOff.buffer);
    dv.setUint32(0, 2, true); dv.setUint32(4, 64, true); dv.setUint32(8, 200, true);
    let oobErr = '';
    try { decodeRle(badOff, 2, 2, 1, 1); } catch (e) { oobErr = e.message; }
    ok(/out of bounds/i.test(oobErr), `RLE out-of-bounds offset rejected: ${oobErr}`);

    // 4-byte sample (1x1 pixel = 0x12345678, 4 segments MSB first)
    const rle32 = new Uint8Array(72);
    const dv32 = new DataView(rle32.buffer);
    dv32.setUint32(0, 4, true);
    dv32.setUint32(4, 64, true); dv32.setUint32(8, 66, true); dv32.setUint32(12, 68, true); dv32.setUint32(16, 70, true);
    rle32.set([0, 0x12, 0, 0x34, 0, 0x56, 0, 0x78], 64);
    const out32 = decodeRle(rle32, 1, 1, 1, 4);
    ok(out32 instanceof Uint32Array && out32[0] === 0x12345678, `RLE 32-bit returns Uint32Array (${out32.constructor.name} 0x${out32[0].toString(16)})`);
  }

  // BitsStored === 0 rejected cleanly
  {
    const bs0 = Buffer.concat([pre, el(2, 0x10, 'UI', '1.2.840.10008.1.2.1\0'),
      el(0x28, 2, 'US', us(1)), el(0x28, 0x10, 'US', us(2)), el(0x28, 0x11, 'US', us(2)),
      el(0x28, 0x100, 'US', us(16)), el(0x28, 0x101, 'US', us(0)), el(0x7fe0, 0x10, 'OB', Buffer.alloc(8))]);
    await fails('BitsStored === 0', bs0, /Invalid BitsStored/i);
  }

  // Finding 1: NumberOfFrames cap (MAX_FRAMES = 16384) and frame index bounds
  {
    const mkFramesDcm = (nfStr) => Buffer.concat([pre, el(2, 0x10, 'UI', '1.2.840.10008.1.2.1\0'),
      el(0x28, 2, 'US', us(1)), el(0x28, 8, 'IS', nfStr.length % 2 ? nfStr + ' ' : nfStr),
      el(0x28, 0x10, 'US', us(2)), el(0x28, 0x11, 'US', us(2)),
      el(0x28, 0x100, 'US', us(8)), el(0x7fe0, 0x10, 'OB', Buffer.alloc(8))]);
    const t0 = performance.now();
    const dsOver = await readDicom(new Uint8Array(mkFramesDcm('99999999')));
    const dsZero = await readDicom(new Uint8Array(mkFramesDcm('0')));
    const dsFrac = await readDicom(new Uint8Array(mkFramesDcm('2.5')));
    const dsOk = await readDicom(new Uint8Array(mkFramesDcm('2')));
    ok(MAX_FRAMES === 16384 && summarize(dsOver) === null && summarize(dsZero) === null && summarize(dsFrac) === null
      && summarize(dsOk)?.frames.length === 2 && performance.now() - t0 < 500,
      'summarize() rejects invalid/oversized NumberOfFrames without allocating');
    await fails('NumberOfFrames > MAX_FRAMES in decodeFrame', mkFramesDcm('16385'), /Invalid number of frames/i);
    await fails('NumberOfFrames === 0 in decodeFrame', mkFramesDcm('0'), /Invalid number of frames/i);
    let oobNeg = '', oobHi = '';
    try { await decodeFrame(dsOk, -1); } catch (e) { oobNeg = e.message; }
    try { await decodeFrame(dsOk, 2); } catch (e) { oobHi = e.message; }
    ok(/out of range/i.test(oobNeg) && /out of range/i.test(oobHi), 'decodeFrame() rejects out-of-range frame index');
  }

  // Finding 2: JPEG 2000 SIZ/COD/COC/layers/packets/header bounds
  {
    const soc = [0xff, 0x4f];
    const mkSiz = ({ x0 = 0, y0 = 0, x1 = 8, y1 = 8, tw = 8, th = 8, tx0 = 0, ty0 = 0, nc = 1, dx = 1, dy = 1 } = {}) => {
      const comps = [];
      for (let i = 0; i < nc; i++) comps.push(7, dx, dy);
      const len = 38 + nc * 3;
      const u32b = (v) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
      return [0xff, 0x51, len >> 8, len & 255, 0, 0, ...u32b(x1), ...u32b(y1), ...u32b(x0), ...u32b(y0),
        ...u32b(tw), ...u32b(th), ...u32b(tx0), ...u32b(ty0), nc >> 8, nc & 255, ...comps];
    };
    const mkCod = ({ flags = 0, order = 0, layers = 1, levels = 0, xcb = 2, ycb = 2, prec = [] } = {}) => {
      const len = 12 + prec.length;
      return [0xff, 0x52, len >> 8, len & 255, flags, order, layers >> 8, layers & 255, 0, levels, xcb, ycb, 0, 1, ...prec];
    };
    const qcd = [0xff, 0x5c, 0, 4, 0x40, 0x40];
    const mkSot = (body, index = 0) => {
      const len = 14 + body.length;
      return [0xff, 0x90, 0, 10, index >> 8, index & 255, (len >>> 24) & 255, (len >>> 16) & 255, (len >>> 8) & 255, len & 255, 0, 1, 0xff, 0x93, ...body];
    };
    const j2kFails = (label, bytes, re) => {
      const t0 = performance.now();
      let msg = 'no error';
      try { decodeJpeg2000(new Uint8Array(bytes)); } catch (e) { msg = e.message; }
      ok(re.test(msg) && performance.now() - t0 < 500, `J2K ${label}: ${msg}`);
    };
    j2kFails('nc === 0', [...soc, ...mkSiz({ nc: 0 }), ...mkCod(), ...qcd], /invalid SIZ/i);
    j2kFails('nc === 5', [...soc, ...mkSiz({ nc: 5 }), ...mkCod(), ...qcd], /invalid SIZ/i);
    j2kFails('dx === 0', [...soc, ...mkSiz({ dx: 0 }), ...mkCod(), ...qcd], /component sampling/i);
    j2kFails('tw === 0', [...soc, ...mkSiz({ tw: 0 }), ...mkCod(), ...qcd], /image or tile size/i);
    j2kFails('width === 0', [...soc, ...mkSiz({ x0: 8, x1: 8 }), ...mkCod(), ...qcd], /image or tile size/i);
    j2kFails('levels > 32', [...soc, ...mkSiz(), ...mkCod({ levels: 33 }), ...qcd], /decomposition levels/i);
    j2kFails('r > 0 with ppx === 0', [...soc, ...mkSiz(), ...mkCod({ flags: 1, levels: 1, prec: [0x11, 0x10] }), ...qcd], /precinct size/i);
    j2kFails('layers > 1024', [...soc, ...mkSiz(), ...mkCod({ layers: 2000 }), ...qcd], /layer count/i);
    j2kFails('too many tile packets', [
      ...soc, ...mkSiz({ x1: 1024, y1: 1024, tw: 1024, th: 1024 }),
      ...mkCod({ flags: 1, layers: 10, levels: 0, prec: [0x11] }), ...qcd, ...mkSot([0x00]),
    ], /too many packets/i);
    // Packet header with >30 lblock increment bits (non-empty=1, incl=1, zero=1, passes=0(1 pass), then >30x '1' bits)
    j2kFails('lblock / bits(n) overflow', [
      ...soc, ...mkSiz(), ...mkCod(), ...qcd, ...mkSot([0xef, 0x7f, 0xef, 0x7f, 0xef, 0x7f]),
    ], /invalid packet header/i);
    // Packet header claiming body length larger than remaining tile data:
    // bits: 1 (non-empty), 1 (incl at layer 0), 1 (zero=0), 0 (1 pass), 0 (lblock stays 3), 111 (len=7) -> 1110_0111 = 0xe7, only 1 byte total -> 0 bytes remain < 7!
    j2kFails('packet body length past data.length', [
      ...soc, ...mkSiz(), ...mkCod(), ...qcd, ...mkSot([0xe7]),
    ], /invalid packet header/i);

    // Loop 2 Finding 1: SIZ tile origin invariants (ITU-T T.800 Table A-9)
    j2kFails('tx0 > x0', [...soc, ...mkSiz({ x0: 0, x1: 16, tx0: 8, tw: 8 }), ...mkCod(), ...qcd, ...mkSot([0x00])], /image or tile size/i);
    j2kFails('ty0 > y0', [...soc, ...mkSiz({ y0: 0, y1: 16, ty0: 8, th: 8 }), ...mkCod(), ...qcd, ...mkSot([0x00])], /image or tile size/i);
    j2kFails('x0 >= tx0 + tw', [...soc, ...mkSiz({ tx0: 0, tw: 8, x0: 8, x1: 16 }), ...mkCod(), ...qcd, ...mkSot([0x00])], /image or tile size/i);
    j2kFails('y0 >= ty0 + th', [...soc, ...mkSiz({ ty0: 0, th: 8, y0: 8, y1: 16 }), ...mkCod(), ...qcd, ...mkSot([0x00])], /image or tile size/i);
    const rOff = decodeJpeg2000(new Uint8Array([
      ...soc, ...mkSiz({ tx0: 0, ty0: 0, x0: 4, y0: 4, x1: 12, y1: 12, tw: 8, th: 8 }), ...mkCod(), ...qcd, ...mkSot([0x00]),
    ]), 64);
    ok(rOff.width === 8 && rOff.height === 8 && rOff.data.length === 64, 'J2K valid offset tile origin (tx0 <= x0 < tx0 + tw) decodes cleanly');

    // Loop 2 Finding 3: float64-safe shift arithmetic for levels = 32 and coordinates crossing 2^31
    const qcd32 = [0xff, 0x5c, 0, 3 + 97, 0x40, ...new Array(97).fill(0x40)];
    const rLvl32 = decodeJpeg2000(new Uint8Array([
      ...soc, ...mkSiz({ x0: 0, y0: 0, x1: 8, y1: 8, tw: 8, th: 8 }), ...mkCod({ levels: 32 }), ...qcd32, ...mkSot([0x00]),
    ]), 64);
    ok(rLvl32.width === 8 && rLvl32.height === 8 && rLvl32.data.length === 64,
      'J2K levels = 32 decodes without 32-bit shift wrap');
    const qcd2 = [0xff, 0x5c, 0, 3 + 7, 0x40, ...new Array(7).fill(0x40)];
    const rHighCoord = decodeJpeg2000(new Uint8Array([
      ...soc,
      ...mkSiz({ tx0: 0x7ffffffc, ty0: 0x7ffffffc, x0: 0x7ffffffc, y0: 0x7ffffffc, x1: 0x80000004, y1: 0x80000004, tw: 8, th: 8 }),
      ...mkCod({ levels: 2 }), ...qcd2, ...mkSot([0x00]),
    ]), 64);
    ok(rHighCoord.width === 8 && rHighCoord.height === 8 && rHighCoord.data.length === 64,
      'J2K coordinates crossing 2^31 decode cleanly without negative wrap');

    // Loop 2 Finding 4: truncated scalar-derived (style === 1) QCD / QCC rejected cleanly
    j2kFails('truncated style=1 QCD (0 steps)', [...soc, ...mkSiz(), ...mkCod(), 0xff, 0x5c, 0, 3, 0x41, ...mkSot([0x00])], /truncated quantization/i);
    j2kFails('truncated style=1 QCD (1 byte)', [...soc, ...mkSiz(), ...mkCod(), 0xff, 0x5c, 0, 4, 0x41, 0x40, ...mkSot([0x00])], /truncated quantization/i);
    j2kFails('truncated style=1 QCC (0 steps)', [...soc, ...mkSiz(), ...mkCod(), ...qcd, 0xff, 0x5d, 0, 4, 0, 0x41, ...mkSot([0x00])], /truncated quantization/i);

    // Loop 3 Finding 1: cumulative packet budget across tiles rejects before allocating/packetOrder
    {
      // Tile 0 (1x1 -> 1,024 packets) and Tile 3 (32x32 -> 1,048,576 packets === MAX_PACKETS):
      // each tile is individually within MAX_PACKETS, but cumulatively 1,049,600 > MAX_PACKETS.
      const multiTile = new Uint8Array([
        ...soc,
        ...mkSiz({ tx0: 0, ty0: 0, x0: 31, y0: 31, x1: 64, y1: 64, tw: 32, th: 32 }),
        ...mkCod({ flags: 1, layers: 1024, levels: 0, prec: [0x00] }),
        ...qcd,
        ...mkSot([0x00], 0),
        ...mkSot([0x00], 3),
      ]);
      const t0 = performance.now();
      let msg = 'no error';
      try { decodeJpeg2000(multiTile); } catch (e) { msg = e.message; }
      const dt = performance.now() - t0;
      ok(msg === 'JPEG 2000: too many packets' && dt < 50,
        `J2K cumulative multi-tile packet budget fails fast (${dt.toFixed(1)} ms): ${msg}`);
    }

    // Loop 4 Finding 1: zero-packet subsampled tiles short-circuit cleanly without CPU DoS,
    // while normal subsampled tiles still decode to the exact expected sample coordinates.
    {
      const emptyTileSots = [];
      for (let t = 0; t < 4080; t++) {
        if (t % 255 !== 0) emptyTileSots.push(...mkSot([0x00], t));
      }
      const zeroPacketStream = new Uint8Array([
        ...soc,
        ...mkSiz({ tx0: 0, ty0: 0, x0: 0, y0: 0, x1: 4080, y1: 1, tw: 1, th: 1, nc: 4, dx: 255, dy: 1 }),
        ...mkCod({ order: 0, layers: 1024, levels: 32 }),
        ...qcd32,
        ...emptyTileSots,
      ]);
      const t0 = performance.now();
      const resEmpty = decodeJpeg2000(zeroPacketStream, 64);
      const dt = performance.now() - t0;
      ok(resEmpty.width === 16 && resEmpty.height === 1 && resEmpty.components === 4 && resEmpty.data.length === 64 && dt < 100,
        `J2K 4,064 zero-packet subsampled tiles (dx=255, tw=1, layers=1024, levels=32) finish fast (${dt.toFixed(1)} ms)`);

      // Normal subsampled image (4x4 reference grid, dx=2, dy=2 -> 2x2 output; 8 tiles of 1x2,
      // where tiles 0,2,4,6 carry 1 sample each and tiles 1,3,5,7 are empty-sample tiles).
      const subBase = [
        ...soc,
        ...mkSiz({ tx0: 0, ty0: 0, x0: 0, y0: 0, x1: 4, y1: 4, tw: 1, th: 2, nc: 1, dx: 2, dy: 2 }),
        ...mkCod({ order: 0, layers: 1, levels: 0 }),
        ...qcd,
      ];
      const allTiles = decodeJpeg2000(new Uint8Array([
        ...subBase,
        ...Array.from({ length: 8 }, (_, t) => mkSot([0x00], t)).flat(),
      ]), 4);
      const diagTiles = decodeJpeg2000(new Uint8Array([
        ...subBase, ...mkSot([0x00], 0), ...mkSot([0x00], 1), ...mkSot([0x00], 5), ...mkSot([0x00], 6),
      ]), 4);
      ok(allTiles.width === 2 && allTiles.height === 2 && Array.from(allTiles.data).join(',') === '128,128,128,128'
        && Array.from(diagTiles.data).join(',') === '128,0,0,128',
        'J2K normal subsampled tiles mixed with empty-sample tiles decode accurately');
    }

    // Loop 5 Finding 2: JPEG 2000 cumulative code-block cap (MAX_CODEBLOCKS = 262,144)
    {
      // 80-byte codestream: 8192x8192 image, 1 tile, 4x4 code-blocks (xcb=0 -> 2^2=4, ycb=0 -> 2^2=4) -> 4,194,304 code-blocks
      const cbBomb = new Uint8Array([
        ...soc,
        ...mkSiz({ x1: 8192, y1: 8192, tw: 8192, th: 8192 }),
        ...mkCod({ layers: 1, levels: 0, xcb: 0, ycb: 0 }),
        ...qcd,
        ...mkSot([0x00]),
      ]);
      const t0 = performance.now();
      let msg = 'no error';
      try { decodeJpeg2000(cbBomb); } catch (e) { msg = e.message; }
      const dt = performance.now() - t0;
      ok(cbBomb.length === 80 && msg === 'JPEG 2000: too many code-blocks' && dt < 50,
        `J2K 80-byte 8192x8192 4x4 code-block bomb rejected fast (${dt.toFixed(1)} ms): ${msg}`);

      // Cumulative across 2 tiles: 4096x2048 split into 2 tiles of 2048x2048 with 8x4 code-blocks -> 131,072 blocks each, 262,144 ok;
      // with 3 tiles of 2048x2048 -> 393,216 > 262,144 rejected
      const multiCb = new Uint8Array([
        ...soc,
        ...mkSiz({ x1: 6144, y1: 2048, tw: 2048, th: 2048 }),
        ...mkCod({ layers: 1, levels: 0, xcb: 1, ycb: 0 }), // 8x4 blocks -> 256*512 = 131,072 per tile
        ...qcd,
        ...mkSot([0x00], 0), ...mkSot([0x00], 1), ...mkSot([0x00], 2),
      ]);
      let msg2 = 'no error';
      try { decodeJpeg2000(multiCb); } catch (e) { msg2 = e.message; }
      ok(msg2 === 'JPEG 2000: too many code-blocks', `J2K cumulative multi-tile code-block cap rejects cleanly: ${msg2}`);
    }
  }

  // Loop 5 Finding 3: JPEG Lossless marker bounds, parameter validation, s > 16, and mid-row DRI restart
  {
    const jllFails = (label, bytes, re) => {
      let msg = 'no error';
      try { decodeJpegLossless(new Uint8Array(bytes)); } catch (e) { msg = e.message; }
      ok(re.test(msg), `JPEG-LL ${label}: ${msg}`);
    };
    // Truncated markers
    jllFails('truncated marker length', [0xff, 0xd8, 0xff, 0xc3, 0x00], /truncated marker/i);
    jllFails('marker length < 2', [0xff, 0xd8, 0xff, 0xc3, 0x00, 0x01], /truncated marker/i);
    jllFails('marker length past end', [0xff, 0xd8, 0xff, 0xc3, 0x00, 0x20, 0x08], /truncated marker/i);
    jllFails('truncated SOF3', [0xff, 0xd8, 0xff, 0xc3, 0x00, 0x05, 8, 0, 2], /truncated SOF3/i);
    jllFails('truncated DHT header', [0xff, 0xd8, 0xff, 0xc4, 0x00, 0x0a, 0, 1, 0, 0, 0, 0, 0, 0], /truncated DHT/i);
    jllFails('truncated DHT symbols', [0xff, 0xd8, 0xff, 0xc4, 0x00, 19, 0, 5, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], /truncated DHT/i);
    jllFails('truncated DRI', [0xff, 0xd8, 0xff, 0xdd, 0x00, 0x03, 0x00], /truncated DRI/i);
    jllFails('truncated SOS', [0xff, 0xd8, 0xff, 0xda, 0x00, 0x04, 1, 1], /truncated SOS/i);

    const mkJll = ({ prec = 8, w = 2, h = 2, nc = 1, psv = 1, pt = 0, dri = 0, dhtSyms = [0], dhtCounts = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], body = [0, 0] } = {}) => {
      const sofComps = [];
      const sosComps = [];
      for (let i = 1; i <= nc; i++) { sofComps.push(i, 0x11, 0); sosComps.push(i, 0); }
      const sofLen = 8 + nc * 3;
      const dhtLen = 2 + 17 + dhtSyms.length;
      const sosLen = 6 + nc * 2;
      const driSeg = dri > 0 ? [0xff, 0xdd, 0, 4, dri >> 8, dri & 255] : [];
      return [
        0xff, 0xd8,
        0xff, 0xc4, dhtLen >> 8, dhtLen & 255, 0, ...dhtCounts, ...dhtSyms,
        0xff, 0xc3, sofLen >> 8, sofLen & 255, prec, h >> 8, h & 255, w >> 8, w & 255, nc, ...sofComps,
        ...driSeg,
        0xff, 0xda, sosLen >> 8, sosLen & 255, nc, ...sosComps, psv, 0, pt,
        ...body,
        0xff, 0xd9,
      ];
    };
    jllFails('precision = 0', mkJll({ prec: 0 }), /invalid sample precision/i);
    jllFails('precision = 17', mkJll({ prec: 17 }), /invalid sample precision/i);
    jllFails('pt >= precision', mkJll({ prec: 8, pt: 8 }), /invalid point transform/i);
    jllFails('nc = 0', mkJll({ nc: 0 }), /invalid component count/i);
    jllFails('nc = 5', mkJll({ nc: 5 }), /invalid component count/i);
    jllFails('image > 2^26 samples', mkJll({ w: 16384, h: 16384 }), /too large/i);
    jllFails('Huffman symbol s > 16', mkJll({ dhtSyms: [25], body: [0x00, 0x00] }), /bad Huffman code/i);

    // Mid-row DRI restart predictor test:
    // Huffman table: len 1 code '0' -> s=0 (diff 0); len 2 code '10' -> s=1 (1 bit: 1=>+1, 0=>-1); len 2 code '11' -> s=5 (5 bits: 10100=>+20)
    const dhtCounts = [1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    const dhtSyms = [0, 1, 5];
    const packBits = (bits) => {
      const out = [];
      let cur = 0, n = 0;
      for (const ch of bits) {
        if (ch !== '0' && ch !== '1') continue;
        cur = (cur << 1) | (ch === '1' ? 1 : 0);
        if (++n === 8) { out.push(cur); if (cur === 0xff) out.push(0x00); cur = 0; n = 0; }
      }
      if (n > 0) { cur <<= (8 - n); out.push(cur); if (cur === 0xff) out.push(0x00); }
      return out;
    };
    const encDiff = (d) => {
      if (d === 0) return '0';
      if (d === 1) return '101';
      if (d === -1) return '100';
      if (d === 20) return '1110100';
      throw new Error(`unexpected diff ${d}`);
    };
    // 4x3 image, DRI=3 (mid-row restarts at (0,3), (1,2), (2,1)), psv=2 (vertical predictor):
    // Interval 0: (+20, 0, 0) -> 148, 148, 148
    // RST0 -> Interval 1: (-1, 0, 0) -> (0,3)=127, (1,0)=127 (uses out[i-nc], NOT out[0]=148), (1,1)=127
    // RST1 -> Interval 2: (+1, 0, 0) -> (1,2)=129, (1,3)=129, (2,0)=129
    // RST2 -> Interval 3: (0, 0, 0)  -> (2,1)=128, (2,2)=128, (2,3)=128
    const dri3Body = [
      ...packBits(encDiff(20) + encDiff(0) + encDiff(0)), 0xff, 0xd0,
      ...packBits(encDiff(-1) + encDiff(0) + encDiff(0)), 0xff, 0xd1,
      ...packBits(encDiff(1) + encDiff(0) + encDiff(0)), 0xff, 0xd2,
      ...packBits(encDiff(0) + encDiff(0) + encDiff(0)),
    ];
    const rDri3 = decodeJpegLossless(new Uint8Array(mkJll({ w: 4, h: 3, psv: 2, dri: 3, dhtCounts, dhtSyms, body: dri3Body })), 12);
    ok(Array.from(rDri3.data).join(',') === '148,148,148,127,127,127,129,129,129,128,128,128',
      `JPEG-LL mid-row DRI=3 resets predictor at restart boundaries (${Array.from(rDri3.data).join(',')})`);

    // 4x3 image, DRI=5 (interval longer than width, testing rstPos >= width after mid-row restart), psv=2:
    // Interval 0: (+20, 0, 0, 0, +1) -> (0,0..3)=148, (1,0)=149 (x===0 -> out[0]+1)
    // RST0 at (1,1) -> Interval 1: (-1, 0, 0, 0, +1) -> (1,1)=127, (1,2)=127, (1,3)=127, (2,0)=127, (2,1)=128 (psv=2 -> rb=(1,1)=127, +1=128)
    // RST1 at (2,2) -> Interval 2: (0, 0) -> (2,2)=128, (2,3)=128
    const dri5Body = [
      ...packBits(encDiff(20) + encDiff(0) + encDiff(0) + encDiff(0) + encDiff(1)), 0xff, 0xd0,
      ...packBits(encDiff(-1) + encDiff(0) + encDiff(0) + encDiff(0) + encDiff(1)), 0xff, 0xd1,
      ...packBits(encDiff(0) + encDiff(0)),
    ];
    const rDri5 = decodeJpegLossless(new Uint8Array(mkJll({ w: 4, h: 3, psv: 2, dri: 5, dhtCounts, dhtSyms, body: dri5Body })), 12);
    ok(Array.from(rDri5.data).join(',') === '148,148,148,148,149,127,127,127,127,128,128,128',
      `JPEG-LL mid-row DRI=5 handles both <width and >=width predictors (${Array.from(rDri5.data).join(',')})`);
  }

  // Loop 5 Finding 4: Stack.accept() per-stack byte cap and allocation error handling
  {
    const origWorker = globalThis.Worker;
    globalThis.Worker = class MockWorker { postMessage() {} terminate() {} };
    try {
      const { Stack, MAX_STACK_BYTES } = await import('../public/js/loader.js');
      // 1. Over-cap initial Int16 allocation (2048 * 2048 * 200 * 2 = 1.677 GB > 1.2 GB)
      const sBig = new Stack({ id: 'big1', n: 200, rows: 2048, cols: 2048, frames: [] }, {}, {}, {});
      const ev1 = [];
      sBig.on((k, i) => ev1.push([k, i]));
      sBig.accept(0, { rows: 2048, cols: 2048, data: new Int16Array(4) });
      ok(MAX_STACK_BYTES === 1.2e9 && sBig.buffer === null && sBig.failed === 1 && sBig.loaded === 1
        && sBig.frames[0]?.error === 'This series is too large to load into memory'
        && ev1.length === 1 && ev1[0][0] === 'frame' && ev1[0][1] === 0,
        'Stack.accept() rejects over-cap initial Int16 allocation cleanly');

      // 2. Over-cap Float32 upgrade (2048 * 2048 * 100 * 4 = 1.677 GB > 1.2 GB)
      const sUp = new Stack({ id: 'big2', n: 100, rows: 2048, cols: 2048, frames: [] }, {}, {}, {});
      const sentinelBuf = new Int16Array(1);
      sUp.buffer = sentinelBuf;
      const ev2 = [];
      sUp.on((k, i) => ev2.push([k, i]));
      sUp.accept(1, { rows: 2048, cols: 2048, data: new Float32Array(4) });
      ok(sUp.buffer === sentinelBuf && sUp.failed === 1 && sUp.loaded === 1
        && sUp.frames[1]?.error === 'This series is too large to load into memory'
        && ev2.length === 1 && ev2[0][1] === 1,
        'Stack.accept() rejects over-cap Float32 upgrade without clobbering existing buffer');

      // 3. Thrown allocation RangeError caught gracefully (both initial and Float32 upgrade)
      const OrigI16 = globalThis.Int16Array;
      const OrigF32 = globalThis.Float32Array;
      const sampleI16 = new OrigI16(4);
      const sampleF32 = new OrigF32(4);
      try {
        const sOom1 = new Stack({ id: 'oom1', n: 2, rows: 2, cols: 2, frames: [] }, {}, {}, {});
        globalThis.Int16Array = function ThrowingInt16() { throw new RangeError('OOM'); };
        sOom1.accept(0, { rows: 2, cols: 2, data: sampleI16 });
        globalThis.Int16Array = OrigI16;

        const sOom2 = new Stack({ id: 'oom2', n: 2, rows: 2, cols: 2, frames: [] }, {}, {}, {});
        sOom2.accept(0, { rows: 2, cols: 2, data: sampleI16, min: 0, max: 1 });
        globalThis.Float32Array = new Proxy(OrigF32, {
          construct() { throw new RangeError('OOM'); },
        });
        sOom2.accept(1, { rows: 2, cols: 2, data: sampleF32, min: 0, max: 1 });
        ok(sOom1.buffer === null && sOom1.failed === 1 && sOom1.loaded === 1
          && /too large to load into memory/i.test(sOom1.frames[0]?.error || '')
          && sOom2.buffer instanceof OrigI16 && sOom2.failed === 1 && sOom2.loaded === 2
          && /too large to load into memory/i.test(sOom2.frames[1]?.error || ''),
          'Stack.accept() catches RangeError on initial and Float32 upgrade allocations');
      } finally {
        globalThis.Int16Array = OrigI16;
        globalThis.Float32Array = OrigF32;
      }
    } finally {
      globalThis.Worker = origWorker;
    }
  }

  // Loop 2 Finding 2: pixels.js and series.js validate integer rows/cols and supported SamplesPerPixel
  {
    const mkRawDcm = (spp, rows, cols, vr = 'US') => {
      const enc = (v) => {
        if (vr === 'FL') { const b = Buffer.alloc(4); b.writeFloatLE(v); return b; }
        if (vr === 'SS') { const b = Buffer.alloc(2); b.writeInt16LE(v); return b; }
        return us(v);
      };
      return Buffer.concat([
        pre, el(2, 0x10, 'UI', '1.2.840.10008.1.2.1\0'),
        el(0x28, 2, vr, enc(spp)), el(0x28, 0x10, vr, enc(rows)), el(0x28, 0x11, vr, enc(cols)),
        el(0x28, 0x100, 'US', us(8)), el(0x7fe0, 0x10, 'OB', Buffer.alloc(16)),
      ]);
    };
    for (const badSpp of [0, 2, 5]) {
      const ds = await readDicom(new Uint8Array(mkRawDcm(badSpp, 2, 2)));
      let err = null;
      try { await decodeFrame(ds, 0); } catch (e) { err = e; }
      ok(summarize(ds) === null && err instanceof UnsupportedError && /Unsupported SamplesPerPixel/i.test(err.message),
        `SamplesPerPixel=${badSpp} rejected in summarize() and decodeFrame(): ${err?.message}`);
    }
    const dsNegSpp = await readDicom(new Uint8Array(mkRawDcm(-1, 2, 2, 'SS')));
    let errNegSpp = null;
    try { await decodeFrame(dsNegSpp, 0); } catch (e) { errNegSpp = e; }
    ok(summarize(dsNegSpp) === null && errNegSpp instanceof UnsupportedError && /Unsupported SamplesPerPixel/i.test(errNegSpp.message),
      `SamplesPerPixel=-1 rejected before MAX_SAMPLES: ${errNegSpp?.message}`);

    const dsFracDims = await readDicom(new Uint8Array(mkRawDcm(1, 2.5, 2, 'FL')));
    let errFrac = '';
    try { await decodeFrame(dsFracDims, 0); } catch (e) { errFrac = e.message; }
    ok(summarize(dsFracDims) === null && /how big the image is/i.test(errFrac),
      `non-integer Rows/Cols rejected in summarize() and decodeFrame(): ${errFrac}`);

    const dsNegDims = await readDicom(new Uint8Array(mkRawDcm(1, -2, 2, 'SS')));
    let errNegDim = '';
    try { await decodeFrame(dsNegDims, 0); } catch (e) { errNegDim = e.message; }
    ok(summarize(dsNegDims) === null && /how big the image is/i.test(errNegDim),
      `negative Rows/Cols rejected in summarize() and decodeFrame(): ${errNegDim}`);

    const dsRgba = await readDicom(new Uint8Array(mkRawDcm(4, 2, 2)));
    const frRgba = await decodeFrame(dsRgba, 0);
    ok(summarize(dsRgba)?.frames[0]?.spp === 4 && frRgba.color && frRgba.data.length === 16,
      'SamplesPerPixel=4 remains supported in summarize() and decodeFrame()');
  }

  // Finding 3: organize() preserves multi-echo sibling stacks in the same series, while still deduplicating re-exports
  {
    const mkFile = (uid, serUid, sop, z, te) => ({
      file: sop,
      info: { studyUID: uid, seriesUID: serUid, sop, modality: 'MR', seriesNumber: 5, seriesDesc: 'DualEcho' },
      frames: [{ rows: 64, cols: 64, spp: 1, photo: 'MONOCHROME2', inst: z, frame: 0, ipp: [0, 0, z], iop: [1, 0, 0, 0, 1, 0], ps: [1, 1], te }],
    });
    const list = [];
    for (let z = 0; z < 8; z++) {
      list.push(mkFile('st1', 'serA', `a1_${z}`, z, 15));
      list.push(mkFile('st1', 'serA', `a2_${z}`, z, 30));
      // Re-export under a different seriesUID with same number/desc/positions/TEs
      list.push(mkFile('st1', 'serB', `b1_${z}`, z, 15));
      list.push(mkFile('st1', 'serB', `b2_${z}`, z, 30));
    }
    const studies = organize(list);
    ok(studies.length === 1 && studies[0].series.length === 1 && studies[0].series[0].stacks.length === 2,
      `organize() keeps both multi-echo sibling stacks and drops cross-series re-export (${studies[0]?.series.length} series, ${studies[0]?.series[0]?.stacks.length} stacks)`);
  }

  // Finding 5: 32-bit unsigned/signed grayscale, HighBit shift & validation, and RLE/JPEG-LL YBR_FULL
  {
    // 32-bit unsigned grayscale with value > 2^31 - 1
    const pxU32 = Buffer.alloc(8);
    pxU32.writeUInt32LE(0x80000001, 0);
    pxU32.writeUInt32LE(0xfffffffe, 4);
    const dcmU32 = Buffer.concat([pre, el(2, 0x10, 'UI', '1.2.840.10008.1.2.1\0'),
      el(0x28, 2, 'US', us(1)), el(0x28, 0x10, 'US', us(1)), el(0x28, 0x11, 'US', us(2)),
      el(0x28, 0x100, 'US', us(32)), el(0x28, 0x101, 'US', us(32)), el(0x28, 0x102, 'US', us(31)), el(0x28, 0x103, 'US', us(0)),
      el(0x7fe0, 0x10, 'OB', pxU32)]);
    const frU32 = await decodeFrame(await readDicom(new Uint8Array(dcmU32)), 0);
    ok(frU32.data instanceof Float32Array && frU32.data[0] > 2.1e9 && frU32.data[1] > 4.2e9 && frU32.min > 2.1e9,
      `32-bit unsigned grayscale does not wrap negative (${frU32.data[0]}, ${frU32.data[1]})`);

    // 32-bit signed grayscale
    const pxS32 = Buffer.alloc(8);
    pxS32.writeInt32LE(-2, 0);
    pxS32.writeInt32LE(5, 4);
    const dcmS32 = Buffer.concat([pre, el(2, 0x10, 'UI', '1.2.840.10008.1.2.1\0'),
      el(0x28, 2, 'US', us(1)), el(0x28, 0x10, 'US', us(1)), el(0x28, 0x11, 'US', us(2)),
      el(0x28, 0x100, 'US', us(32)), el(0x28, 0x101, 'US', us(32)), el(0x28, 0x102, 'US', us(31)), el(0x28, 0x103, 'US', us(1)),
      el(0x7fe0, 0x10, 'OB', pxS32)]);
    const frS32 = await decodeFrame(await readDicom(new Uint8Array(dcmS32)), 0);
    ok(frS32.data[0] === -2 && frS32.data[1] === 5 && frS32.min === -2 && frS32.max === 5,
      `32-bit signed grayscale decodes negative values (${frS32.data[0]}..${frS32.data[1]})`);

    // HighBit = 15 with BitsStored = 12 (MSB-aligned uncompressed & RLE)
    const pxHb = Buffer.alloc(4);
    pxHb.writeUInt16LE(0x1230, 0); // unsigned 0x123 = 291
    pxHb.writeUInt16LE(0xfff0, 2); // signed -1, unsigned 4095
    const dcmHbU = Buffer.concat([pre, el(2, 0x10, 'UI', '1.2.840.10008.1.2.1\0'),
      el(0x28, 2, 'US', us(1)), el(0x28, 0x10, 'US', us(1)), el(0x28, 0x11, 'US', us(2)),
      el(0x28, 0x100, 'US', us(16)), el(0x28, 0x101, 'US', us(12)), el(0x28, 0x102, 'US', us(15)), el(0x28, 0x103, 'US', us(0)),
      el(0x7fe0, 0x10, 'OB', pxHb)]);
    const dcmHbS = Buffer.concat([pre, el(2, 0x10, 'UI', '1.2.840.10008.1.2.1\0'),
      el(0x28, 2, 'US', us(1)), el(0x28, 0x10, 'US', us(1)), el(0x28, 0x11, 'US', us(2)),
      el(0x28, 0x100, 'US', us(16)), el(0x28, 0x101, 'US', us(12)), el(0x28, 0x102, 'US', us(15)), el(0x28, 0x103, 'US', us(1)),
      el(0x7fe0, 0x10, 'OB', pxHb)]);
    const frHbU = await decodeFrame(await readDicom(new Uint8Array(dcmHbU)), 0);
    const frHbS = await decodeFrame(await readDicom(new Uint8Array(dcmHbS)), 0);
    ok(frHbU.data[0] === 0x123 && frHbU.data[1] === 0xfff && frHbS.data[0] === 0x123 && frHbS.data[1] === -1,
      `HighBit=15 BitsStored=12 right-shifts uncompressed samples (${frHbU.data[0]}, ${frHbS.data[1]})`);

    // RLE 16-bit with HighBit=15, BitsStored=12 (MSB-aligned word 0x1230 -> high byte 0x12, low byte 0x30)
    const rleHb = Buffer.alloc(68);
    rleHb.writeUInt32LE(2, 0); rleHb.writeUInt32LE(64, 4); rleHb.writeUInt32LE(66, 8);
    rleHb.set([0, 0x12, 0, 0x30], 64);
    const dcmRleHb = Buffer.concat([pre, el(2, 0x10, 'UI', '1.2.840.10008.1.2.5\0'),
      el(0x28, 2, 'US', us(1)), el(0x28, 0x10, 'US', us(1)), el(0x28, 0x11, 'US', us(1)),
      el(0x28, 0x100, 'US', us(16)), el(0x28, 0x101, 'US', us(12)), el(0x28, 0x102, 'US', us(15)), el(0x28, 0x103, 'US', us(0)),
      el(0x7fe0, 0x10, 'OB', Buffer.concat([item(Buffer.alloc(0)), item(rleHb), seqEnd]), 0xffffffff)]);
    const frRleHb = await decodeFrame(await readDicom(new Uint8Array(dcmRleHb)), 0);
    ok(frRleHb.data[0] === 0x123, `HighBit=15 BitsStored=12 right-shifts RLE samples (${frRleHb.data[0]})`);

    // Invalid HighBit rejected
    const dcmBadHb = Buffer.concat([pre, el(2, 0x10, 'UI', '1.2.840.10008.1.2.1\0'),
      el(0x28, 2, 'US', us(1)), el(0x28, 0x10, 'US', us(1)), el(0x28, 0x11, 'US', us(1)),
      el(0x28, 0x100, 'US', us(16)), el(0x28, 0x101, 'US', us(12)), el(0x28, 0x102, 'US', us(10)),
      el(0x7fe0, 0x10, 'OB', Buffer.alloc(2))]);
    await fails('HighBit < BitsStored - 1', dcmBadHb, /Invalid HighBit/i);

    // RLE YBR_FULL color conversion (Y=76, Cb=85, Cr=255 -> ~RGB(254, 0, 0))
    const rleYbr = Buffer.alloc(70);
    rleYbr.writeUInt32LE(3, 0);
    rleYbr.writeUInt32LE(64, 4); rleYbr.writeUInt32LE(66, 8); rleYbr.writeUInt32LE(68, 12);
    rleYbr.set([0, 76, 0, 85, 0, 255], 64);
    const dcmRleYbr = Buffer.concat([pre, el(2, 0x10, 'UI', '1.2.840.10008.1.2.5\0'),
      el(0x28, 2, 'US', us(3)), el(0x28, 4, 'CS', 'YBR_FULL'),
      el(0x28, 0x10, 'US', us(1)), el(0x28, 0x11, 'US', us(1)), el(0x28, 0x100, 'US', us(8)),
      el(0x7fe0, 0x10, 'OB', Buffer.concat([item(Buffer.alloc(0)), item(rleYbr), seqEnd]), 0xffffffff)]);
    const frYbr = await decodeFrame(await readDicom(new Uint8Array(dcmRleYbr)), 0);
    ok(frYbr.color && frYbr.data[0] > 245 && frYbr.data[1] < 10 && frYbr.data[2] < 10,
      `RLE YBR_FULL converts to RGB (${frYbr.data[0]}, ${frYbr.data[1]}, ${frYbr.data[2]})`);
  }

  // Finding 7: segment.js deletes canceled entries from vol.ai / vol.aiStudy synchronously
  {
    const origWorker = globalThis.Worker;
    const workers = [];
    globalThis.Worker = class MockWorker {
      constructor() { this.terminated = false; workers.push(this); }
      postMessage(msg) {
        this.msg = msg;
        this.timer = setTimeout(() => {
          if (this.terminated) return;
          if (msg.merge) this.onmessage?.({ data: { type: 'done', result: { prob: new Uint8Array(4), used: 1 } } });
          else this.onmessage?.({ data: { type: 'done', result: { labels: new Uint8Array(4), prob: new Uint8Array(4), c0: [0, 0, 0], axes: [[1, 0, 0], [0, 1, 0], [0, 0, 1]], classes: 3, ms: 1 } } });
        }, 15);
      }
      terminate() { this.terminated = true; clearTimeout(this.timer); }
    };
    try {
      const mkVol = () => ({ nx: 2, ny: 2, nz: 1, data: new Int16Array(4), origin: [0, 0, 0], dx: [1, 0, 0], dy: [0, 1, 0], dz: [0, 0, 1] });
      const volA = mkVol(), volB = mkVol(), volC = mkVol();
      const ctl1 = new AbortController();
      const p1 = brainModel(volA, 'partsBig', () => {}, [], ctl1.signal);
      ctl1.abort();
      const deletedSync = !volA.ai.has('partsBig');
      const p2 = brainModel(volA, 'partsBig', () => {}, []);
      const r1 = await p1.then(() => 'ok', (e) => e.name);
      const r2 = await p2;
      ok(deletedSync && r1 === 'AbortError' && r2 && r2.key === 'partsBig',
        'brainModel() removes canceled entry synchronously and allows immediate retry');

      const ctl2 = new AbortController();
      const ps1 = brainAnswer(volB, 'partsBig', () => {}, [volC], ctl2.signal);
      ctl2.abort();
      const studyDeletedSync = !volB.aiStudy.has('partsBig');
      const ps2 = brainAnswer(volB, 'partsBig', () => {}, [volC]);
      const rs1 = await ps1.then(() => 'ok', (e) => e.name);
      const rs2 = await ps2;
      ok(studyDeletedSync && rs1 === 'AbortError' && rs2 && rs2.key === 'partsBig',
        'brainAnswer() removes canceled study entry synchronously and allows immediate retry');
    } finally {
      globalThis.Worker = origWorker;
    }
  }

  // Finding 12: fixes.js caps gzip decompression at vol.nx * vol.ny * vol.nz bytes
  {
    const origLSDesc = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const origSrv = fixStore.server;
    const map = new Map();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true, writable: true,
      value: { getItem: (k) => map.get(k) ?? null, setItem: (k, v) => map.set(k, String(v)) },
    });
    fixStore.server = false;
    try {
      const bomb = zlib.gzipSync(Buffer.alloc(128 * 1024));
      const payload = JSON.stringify({ v: 1, dims: [2, 2, 2], origin: [0, 0, 0], gz: bomb.toString('base64') });
      map.set('viewscan.fix.bomb1', payload);
      const vol = { nx: 2, ny: 2, nz: 2, origin: [0, 0, 0] };
      const res = await loadFix({ id: 'bomb1' }, vol);
      ok(res === null, 'loadFix() rejects gzip payload expanding beyond volume size');
    } finally {
      fixStore.server = origSrv;
      if (origLSDesc) Object.defineProperty(globalThis, 'localStorage', origLSDesc);
      else delete globalThis.localStorage;
    }
  }

  // Truncated JPEG 2000 packet header must terminate quickly (no infinite loop in TagTree)
  {
    const soc = [0xff, 0x4f];
    const siz = [0xff, 0x51, 0, 41, 0, 0, 0, 0, 0, 8, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 8, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 7, 1, 1];
    const cod = [0xff, 0x52, 0, 12, 0, 0, 0x00, 0x20, 0, 0, 2, 2, 0, 1]; // 32 layers
    const qcd = [0xff, 0x5c, 0, 4, 0x40, 0x40];
    const sot = [0xff, 0x90, 0, 10, 0, 0, 0, 0, 0, 15, 0, 1, 0xff, 0x93, 0x80]; // 1-byte truncated packet starting with bit=1
    const j2k = new Uint8Array([...soc, ...siz, ...cod, ...qcd, ...sot]);
    const t0 = performance.now();
    const res = decodeJpeg2000(j2k, 64);
    ok(res.width === 8 && res.height === 8 && performance.now() - t0 < 500, 'truncated JPEG 2000 packet header terminates quickly');
  }

  // Singular volume geometry (inv3 det === 0) must not produce NaN/Infinity
  {
    const fakeStack = {
      uid: 1, cols: 2, rows: 2, n: 2, unit: 'HU',
      desc: { layout: 'regular', ps: [1, 1] },
      buffer: new Int16Array(8),
      frames: [
        { ipp: [0, 0, 0], iop: [1, 0, 0, 0, 1, 0], ps: [1, 1] },
        { ipp: [0, 0, 0], iop: [1, 0, 0, 0, 1, 0], ps: [1, 1] }, // duplicate position -> dz = [0,0,0]
      ],
    };
    const vol = new Volume(fakeStack);
    const flat = vol.inv.flat();
    ok(flat.every(Number.isFinite), 'Volume inv3 guards singular matrix without NaN/Infinity');
  }

  // Server security tests (ephemeral server with empty temp folders, no live data)
  {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'viewscan-test-'));
    const scansDir = path.join(tmp, 'scans');
    const sampleProj = path.join(scansDir, 'SynthProj');
    const cacheDir = path.join(tmp, 'cache');
    fs.mkdirSync(sampleProj, { recursive: true });
    // Tiny valid DICOM file (< HEAD_BYTES) + zero-byte .dcm file to exercise short-read headerOf()
    const tinyDcm = Buffer.concat([
      pre, el(2, 0x10, 'UI', '1.2.840.10008.1.2.1\0'),
      el(0x08, 0x60, 'CS', 'MR'), el(0x20, 0x0d, 'UI', '1.2.3.4'), el(0x20, 0x0e, 'UI', '1.2.3.5'),
      el(0x28, 0x10, 'US', us(4)), el(0x28, 0x11, 'US', us(4)), el(0x7fe0, 0x10, 'OB', Buffer.alloc(16)),
    ]);
    fs.writeFileSync(path.join(sampleProj, 'tiny.dcm'), tinyDcm);
    fs.writeFileSync(path.join(sampleProj, 'empty.dcm'), Buffer.alloc(0));
    // Oversized (>16 MB) fake DICOM header with no pixel tag (tests MAX_HEADER_BYTES cap)
    const bigHdrPath = path.join(sampleProj, 'bighdr.dcm');
    {
      const fd = fs.openSync(bigHdrPath, 'w');
      try {
        const hdr = Buffer.concat([pre, el(2, 0x10, 'UI', '1.2.840.10008.1.2.1\0'), el(0x08, 0x60, 'CS', 'MR'),
          Buffer.from([0x08, 0x00, 0x99, 0x99, 0x55, 0x4e, 0, 0, 0, 0, 0x30, 0x01])]); // 20 MB UN tag
        fs.writeSync(fd, hdr, 0, hdr.length, 0);
        fs.ftruncateSync(fd, 20 * 1024 * 1024);
      } finally { fs.closeSync(fd); }
    }
    const port = 18900 + Math.floor(Math.random() * 900);
    const serverPath = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.js');
    const child = spawn(process.execPath, [serverPath], {
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', SCANS_DIR: scansDir, CACHE_DIR: cacheDir, BASIC_AUTH: 'user:secret123', ALLOWED_HOSTS: 'scans.glab.server, viewscan.local; alt.home' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const req = (method, reqPath, headers = {}, body = null) => new Promise((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      });
      r.on('error', reject);
      if (body) r.write(body);
      r.end();
    });
    try {
      await new Promise((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error('server did not start')), 8000);
        child.stdout.on('data', (d) => { if (d.toString().includes('Viewscan')) { clearTimeout(deadline); resolve(); } });
        child.on('exit', (code) => { clearTimeout(deadline); reject(new Error(`server exited ${code}`)); });
      });
      const auth = 'Basic ' + Buffer.from('user:secret123').toString('base64');
      const authLower = 'basic ' + Buffer.from('user:secret123').toString('base64');
      const host = `127.0.0.1:${port}`;

      const hz = await req('GET', '/healthz');
      const hzEvilHost = await req('GET', '/healthz', { Host: 'evil.example' });
      ok(hz.status === 200 && hzEvilHost.status === 200 && hz.headers['x-content-type-options'] === 'nosniff' && hz.headers['x-frame-options'] === 'SAMEORIGIN'
        && hz.headers['referrer-policy'] === 'no-referrer' && !!hz.headers['content-security-policy'], 'server /healthz returns 200 (Host-exempt) with security headers');

      // Loop 5 Finding 1: Host header validation (DNS rebinding protection)
      const hEvil = await req('GET', '/api/library', { Authorization: auth, Host: 'evil.example' });
      const hEvilPort = await req('GET', '/', { Authorization: auth, Host: 'evil.example:8127' });
      const hBadPort = await req('GET', '/api/library', { Authorization: auth, Host: 'localhost:abc' });
      const hBadBrack = await req('GET', '/api/library', { Authorization: auth, Host: '[localhost]:8127' });
      const hAt = await req('GET', '/api/library', { Authorization: auth, Host: 'evil.example@localhost' });
      const rawReqStatus = (raw) => new Promise((resolve, reject) => {
        const sock = net.connect(port, '127.0.0.1', () => sock.end(raw));
        let out = '';
        sock.on('data', (c) => { out += c.toString('utf8'); });
        sock.on('end', () => resolve(Number(out.split(' ')[1])));
        sock.on('error', reject);
      });
      const hEmpty = await rawReqStatus(`GET /api/library HTTP/1.1\r\nHost:\r\nAuthorization: ${auth}\r\nConnection: close\r\n\r\n`);
      const hMissing = await rawReqStatus(`GET /api/library HTTP/1.0\r\nAuthorization: ${auth}\r\n\r\n`);
      const hLocal = await req('GET', '/api/library', { Authorization: auth, Host: `localhost:${port}` });
      const hIp4 = await req('GET', '/api/library', { Authorization: auth, Host: `127.0.0.1:${port}` });
      const hIp6 = await req('GET', '/api/library', { Authorization: auth, Host: `[::1]:${port}` });
      const hAllow1 = await req('GET', '/api/library', { Authorization: auth, Host: 'SCANS.GLAB.SERVER:443' });
      const hAllow2 = await req('GET', '/api/library', { Authorization: auth, Host: 'viewscan.local' });
      const hAllow3 = await req('GET', '/api/library', { Authorization: auth, Host: 'alt.home:8127' });
      ok(hEvil.status === 421 && hEvilPort.status === 421 && hBadPort.status === 421 && hBadBrack.status === 421
        && hAt.status === 421 && hEmpty === 421 && hMissing === 421
        && hLocal.status === 200 && hIp4.status === 200 && hIp6.status === 200
        && hAllow1.status === 200 && hAllow2.status === 200 && hAllow3.status === 200,
        'server validates Host header: 421 on missing/malformed/unlisted, 200 on localhost/IP/IPv6/ALLOWED_HOSTS');

      // Loop 5 LOW: static dot-files rejected with 403
      const dot1 = await req('GET', '/.env', { Authorization: auth });
      const dot2 = await req('GET', '/.git/config', { Authorization: auth });
      const dot3 = await req('GET', '/js/.DS_Store', { Authorization: auth });
      const dot4 = await req('GET', '/%2eenv', { Authorization: auth });
      ok(dot1.status === 403 && dot2.status === 403 && dot3.status === 403 && dot4.status === 403,
        'server rejects dot-segments in static file paths with 403');

      const noAuth = await req('GET', '/api/library');
      const badScheme = await req('GET', '/api/library', { Authorization: Buffer.from('user:secret123').toString('base64') });
      const wrongPass = await req('GET', '/api/library', { Authorization: 'Basic ' + Buffer.from('user:x').toString('base64') });
      const okAuth = await req('GET', '/api/library', { Authorization: auth });
      const okLower = await req('GET', '/api/library', { Authorization: authLower });
      ok(noAuth.status === 401 && badScheme.status === 401 && wrongPass.status === 401 && okAuth.status === 200 && okLower.status === 200,
        'server BASIC_AUTH requires ^Basic and rejects invalid/missing credentials');

      const idx = await req('GET', '/', { Authorization: auth });
      ok(idx.status === 200 && idx.headers['cross-origin-opener-policy'] === 'same-origin'
        && idx.headers['cross-origin-embedder-policy'] === 'require-corp'
        && idx.headers['x-content-type-options'] === 'nosniff' && !!idx.headers['content-security-policy'],
        'server static files keep COOP/COEP and include security headers');

      const badPct = await req('GET', '/%E0%A4%A', { Authorization: auth });
      ok(badPct.status === 400, `malformed percent-encoding returns 400 (got ${badPct.status})`);

      const rescanNullOrigin = await req('POST', '/api/library/rescan', { Authorization: auth, Host: host, Origin: 'null' });
      const rescanCrossSite = await req('POST', '/api/library/rescan', { Authorization: auth, Host: host, 'Sec-Fetch-Site': 'cross-site' });
      const rescanOk = await req('POST', '/api/library/rescan', { Authorization: auth, Host: host, Origin: `http://${host}` });
      ok(rescanNullOrigin.status === 403 && rescanCrossSite.status === 403 && rescanOk.status === 202,
        'POST /api/library/rescan enforces same-origin and rejects Origin: null');

      const fixNullOrigin = await req('PUT', '/api/fix/s1', { Authorization: auth, Host: host, Origin: 'null', 'Content-Type': 'application/json' }, '{}');
      const fixBadCt = await req('PUT', '/api/fix/s1', { Authorization: auth, Host: host, Origin: `http://${host}`, 'Content-Type': 'text/plain' }, '{}');
      const fixBadJson = await req('PUT', '/api/fix/s1', { Authorization: auth, Host: host, Origin: `http://${host}`, 'Content-Type': 'application/json' }, '{bad');
      const fixBadShape = await req('PUT', '/api/fix/s1', { Authorization: auth, Host: host, Origin: `http://${host}`, 'Content-Type': 'application/json' }, JSON.stringify({ dims: [1, 2], gz: '!!' }));
      const fixTooBig = await req('PUT', '/api/fix/s1', { Authorization: auth, Host: host, Origin: `http://${host}`, 'Content-Type': 'application/json' }, 'x'.repeat(4 * 1024 * 1024 + 16));
      const validBody = JSON.stringify({ v: 1, dims: [8, 8, 8], origin: [0, 0, 0], dx: [1, 0, 0], dy: [0, 1, 0], dz: [0, 0, 1], marks: 1, gz: 'H4sIAAAAAAAAA2NgGAWjYBSMglEwCogHAwA=' });
      const fixOk = await req('PUT', '/api/fix/s1', { Authorization: auth, Host: host, Origin: `http://${host}`, 'Content-Type': 'application/json' }, validBody);
      const fixRead = await req('GET', '/api/fix/s1', { Authorization: auth });
      const conc = await Promise.all(Array.from({ length: 5 }, () => req('PUT', '/api/fix/s1', { Authorization: auth, Host: host, Origin: `http://${host}`, 'Content-Type': 'application/json' }, validBody)));
      const tmpLeft = fs.readdirSync(path.join(cacheDir, 'fixes')).filter((f) => f.endsWith('.tmp'));
      ok(fixNullOrigin.status === 403 && fixBadCt.status === 415 && fixBadJson.status === 400 && fixBadShape.status === 400
        && fixTooBig.status === 413 && fixOk.status === 200 && fixRead.body === validBody
        && conc.every((r) => r.status === 200) && tmpLeft.length === 0,
        'PUT /api/fix validates origin/null, content-type, JSON shape, 4 MB cap, and atomic unique tmp');

      // Finding 12: PUT /api/fix strips non-whitelisted fields and validates ISO saved date cleanly
      const dirtyBody = JSON.stringify({ ...JSON.parse(validBody), saved: '2026-12-23TABCDE', injected: 'should-be-stripped', extraObj: { x: 1 } });
      const fixDirty = await req('PUT', '/api/fix/s2', { Authorization: auth, Host: host, Origin: `http://${host}`, 'Content-Type': 'application/json' }, dirtyBody);
      const fixClean = await req('GET', '/api/fix/s2', { Authorization: auth });
      const cleanObj = JSON.parse(fixClean.body);
      const goodDateBody = JSON.stringify({ ...JSON.parse(validBody), saved: '2026-12-23T12:34:56.789Z' });
      const fixGoodDate = await req('PUT', '/api/fix/s3', { Authorization: auth, Host: host, Origin: `http://${host}`, 'Content-Type': 'application/json' }, goodDateBody);
      const goodDateObj = JSON.parse((await req('GET', '/api/fix/s3', { Authorization: auth })).body);
      ok(fixDirty.status === 200 && cleanObj.injected === undefined && cleanObj.extraObj === undefined && cleanObj.saved === undefined && cleanObj.gz === JSON.parse(validBody).gz
        && fixGoodDate.status === 200 && goodDateObj.saved === '2026-12-23T12:34:56.789Z',
        'PUT /api/fix serializes only whitelisted fields and rejects malformed saved timestamps');

      // Wait briefly for initial index to finish and verify tiny.dcm was indexed without empty.dcm or 20 MB bighdr.dcm crashing it
      let lib = null;
      for (let i = 0; i < 30; i++) {
        lib = JSON.parse((await req('GET', '/api/library', { Authorization: auth })).body);
        if (lib.status === 'ready') break;
        await new Promise((r) => setTimeout(r, 100));
      }
      ok(lib && lib.status === 'ready' && lib.studies.length === 1 && lib.studies[0].project === 'SynthProj',
        'server headerOf indexes small DICOM file cleanly, survives 0-byte .dcm, and caps >16 MB headers');

      // Finding 12: /api/file/:id uses Cache-Control: no-store when BASIC_AUTH is enabled
      const fid = lib.studies[0].series[0].stacks[0].frames[0].file;
      const fRes = await req('GET', `/api/file/${fid}`, { Authorization: auth });
      const f304 = await req('GET', `/api/file/${fid}`, { Authorization: auth, 'If-None-Match': fRes.headers.etag });
      ok(fRes.status === 200 && fRes.headers['cache-control'] === 'no-store' && f304.status === 304 && f304.headers['cache-control'] === 'no-store',
        'GET /api/file/:id sets Cache-Control: no-store when BASIC_AUTH is enabled');

      // Loop 5 LOW: startup warning logged when BASIC_AUTH is unset
      const noAuthPort = port + 1;
      const noAuthChild = spawn(process.execPath, [serverPath], {
        env: { ...process.env, PORT: String(noAuthPort), HOST: '127.0.0.1', SCANS_DIR: scansDir, CACHE_DIR: cacheDir, BASIC_AUTH: '' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      try {
        let stderrText = '';
        noAuthChild.stderr.on('data', (d) => { stderrText += d.toString('utf8'); });
        await new Promise((resolve, reject) => {
          const dl = setTimeout(() => reject(new Error('no-auth server did not start')), 8000);
          noAuthChild.stdout.on('data', (d) => { if (d.toString().includes('Viewscan')) { clearTimeout(dl); resolve(); } });
          noAuthChild.on('exit', (code) => { clearTimeout(dl); reject(new Error(`no-auth server exited ${code}`)); });
        });
        await new Promise((r) => setTimeout(r, 50));
        ok(/BASIC_AUTH/i.test(stderrText), 'server logs startup warning when BASIC_AUTH is unset');
      } finally {
        noAuthChild.kill();
        await new Promise((r) => noAuthChild.once('exit', r));
      }
    } finally {
      child.kill();
      await new Promise((r) => child.once('exit', r));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  }
}
console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed || !passed ? 1 : 0);
