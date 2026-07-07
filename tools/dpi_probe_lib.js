// tools/dpi_probe_lib.js — 画質dpiベース化のテスト用ヘルパ
// index.html のグローバル（PDFLib等）が読み込まれた状態で </body> 直前に注入して使う
const PT_A4  = { w: 595.28,  h: 841.89 };  // A4縦（pt）
const PT_A3L = { w: 1190.55, h: 841.89 };  // A3横（pt）

async function makePhotoJpeg(w, h) {  // 写真風JPEG（グラデ＋図形。再圧縮で確実に縮む素材）
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, w, h);
  g.addColorStop(0, '#e8a33d'); g.addColorStop(0.5, '#3d7ee8'); g.addColorStop(1, '#3de877');
  ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
  for (let i = 0; i < 400; i++) {
    ctx.fillStyle = 'rgba(' + (i * 53 % 255) + ',' + (i * 97 % 255) + ',' + (i * 31 % 255) + ',0.35)';
    ctx.beginPath();
    ctx.arc((i * 137 % w), (i * 211 % h), 8 + i % 40, 0, 6.283);
    ctx.fill();
  }
  const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.92));
  return new Uint8Array(await blob.arrayBuffer());
}

async function roundTrip(doc) {  // save→load（本番同様、内容がPDFRawStreamになる）
  const bytes = await doc.save({ useObjectStreams: false });
  return { bytes, doc: await PDFLib.PDFDocument.load(bytes) };
}

function imageEntries(doc) {  // 文書内の画像XObject一覧 [{tag, width, height}]
  const N = PDFLib.PDFName.of;
  const out = [];
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFLib.PDFRawStream)) continue;
    if (obj.dict.get(N('Subtype')) !== N('Image')) continue;
    out.push({ tag: ref.tag,
      width: obj.dict.lookup(N('Width')).asNumber(),
      height: obj.dict.lookup(N('Height')).asNumber() });
  }
  return out;
}

const __results = [];
function check(name, cond, detail) {
  __results.push((cond ? 'PASS ' : 'FAIL ') + name + (detail !== undefined ? ' [' + detail + ']' : ''));
}
function near(v, target, tol) { return Math.abs(v - target) <= tol; }
function showResults() {
  const fail = __results.some(r => r.startsWith('FAIL'));
  const pre = document.createElement('pre');
  pre.style.cssText = 'padding:12px;margin:0;border:3px solid ' + (fail ? 'red' : 'green') +
    ';font-size:13px;background:#fff;white-space:pre-wrap;line-height:1.5;';
  pre.textContent = __results.join('\n') + '\nRESULT: ' + (fail ? 'FAIL' : 'ALL PASS');
  document.body.insertBefore(pre, document.body.firstChild);
}
