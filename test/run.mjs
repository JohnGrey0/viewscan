// Decoder tests against public DICOM sample files (pydicom's test data).
//   node test/run.mjs [folder]
// The folder defaults to test/fixtures, or the VIEWSCAN_FIXTURES environment variable.
// Files that are not present are skipped, so the test runs with whatever samples you have.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDicom, num } from '../public/js/dicom.js';
import { summarize, organize } from '../public/js/series.js';
import { decodeFrame, UnsupportedError } from '../public/js/pixels.js';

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
}
console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped`);
process.exit(failed || !passed ? 1 : 0);
