/* =========================================================================
   PDF 交互つづり  app.js
   2つのPDF(A/B)を1ページずつ交互に結合する。
   - pdf-lib 1.17.1（グローバル PDFLib）のみ使用。pdf.js/worker/wasm は不要。
   - ES module にしない（file:// ダブルクリックで動作させるため従来型 script）。
   - 巨大PDF(50MB級・PC想定)対策として、選択時に読み込んだ PDFDocument を
     キャッシュし、結合時に再利用する（同じ大きいPDFを二度パースしない）。
   ========================================================================= */
(function () {
  'use strict';

  // ------------------------------------------------------------- DOM 取得
  var fileA = document.getElementById('fileA');
  var fileB = document.getElementById('fileB');
  var pickerA = document.getElementById('pickerA');
  var pickerB = document.getElementById('pickerB');
  var titleA = document.getElementById('titleA');
  var titleB = document.getElementById('titleB');
  var subA = document.getElementById('subA');
  var subB = document.getElementById('subB');
  var roleA = document.getElementById('roleA');
  var roleB = document.getElementById('roleB');
  var swapBtn = document.getElementById('swapBtn');
  var orderSection = document.getElementById('orderSection');
  var orderStrip = document.getElementById('orderStrip');
  var orderTail = document.getElementById('orderTail');
  var summary = document.getElementById('summary');
  var downloadBtn = document.getElementById('downloadBtn');
  var statusEl = document.getElementById('status');

  // --------------------------------------------------------------- 状態
  // src{A,B} = { name:string, doc:PDFDocument, count:number }
  var srcA = null;
  var srcB = null;
  var startWithA = true; // true: A が先頭 / false: B が先頭
  var busy = false;      // 読み込み・結合中の多重操作ガード

  var MAX_CHIPS = 60;    // ジップ帯に並べるチップの上限（超過分は要約表示）

  // --------------------------------------------------------- ユーティリティ
  function setStatus(msg, kind) {
    statusEl.textContent = msg;
    statusEl.className = 'status' + (kind ? ' is-' + kind : '');
  }

  function ready() {
    return !!(srcA && srcB) && (srcA.count + srcB.count) > 0;
  }

  function setBusy(b) {
    busy = b;
    fileA.disabled = b;
    fileB.disabled = b;
    swapBtn.disabled = b;
    downloadBtn.disabled = b || !ready();
  }

  // 交互の並びを「実際のソース(A/B)＋ページ番号」のリストで返す。
  // 片方が尽きたら、もう一方の残りが自然に末尾へ続く。
  function buildOrder() {
    var first = startWithA
      ? { label: 'A', count: srcA.count }
      : { label: 'B', count: srcB.count };
    var second = startWithA
      ? { label: 'B', count: srcB.count }
      : { label: 'A', count: srcA.count };
    var steps = [];
    var max = Math.max(first.count, second.count);
    for (var i = 0; i < max; i++) {
      if (i < first.count) steps.push({ label: first.label, page: i + 1 });
      if (i < second.count) steps.push({ label: second.label, page: i + 1 });
    }
    return steps;
  }

  // --------------------------------------------------- ファイル読み込み
  function isPdf(file) {
    return /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
  }

  async function loadFile(file) {
    var bytes = new Uint8Array(await file.arrayBuffer());
    // 破損・暗号化なら例外。読み込み後、生バイトは参照を残さず GC に任せる。
    var doc = await PDFLib.PDFDocument.load(bytes);
    return { name: file.name, doc: doc, count: doc.getPageCount() };
  }

  function pickerFor(which) { return which === 'A' ? pickerA : pickerB; }
  function titleElFor(which) { return which === 'A' ? titleA : titleB; }
  function subElFor(which) { return which === 'A' ? subA : subB; }

  function showLoading(which, name) {
    var p = pickerFor(which);
    p.classList.remove('is-loaded', 'is-error');
    titleElFor(which).textContent = name;
    subElFor(which).textContent = '読み込み中…';
  }
  function showLoaded(which, src) {
    var p = pickerFor(which);
    p.classList.remove('is-error');
    p.classList.add('is-loaded');
    titleElFor(which).textContent = src.name;
    subElFor(which).textContent = src.count + ' ページ';
  }
  function showError(which, message) {
    var p = pickerFor(which);
    p.classList.remove('is-loaded');
    p.classList.add('is-error');
    titleElFor(which).textContent = which + ' のPDFを選ぶ';
    subElFor(which).textContent = 'もう一度選択してください';
    setStatus(message, 'error');
  }

  async function onPick(which) {
    if (busy) return;
    var input = which === 'A' ? fileA : fileB;
    var file = input.files && input.files[0];
    input.value = ''; // 同じファイルを選び直しても change が発火するように
    if (!file) return;

    if (!isPdf(file)) {
      if (which === 'A') srcA = null; else srcB = null;
      showError(which, 'PDFファイルを選んでください（拡張子が .pdf のもの）。');
      refresh();
      return;
    }

    showLoading(which, file.name);
    setStatus('読み込み中…', 'busy');
    setBusy(true);
    try {
      var src = await loadFile(file);
      if (which === 'A') srcA = src; else srcB = src;
      showLoaded(which, src);
      setBusy(false);
      refresh();
      afterPickStatus();
    } catch (e) {
      if (which === 'A') srcA = null; else srcB = null;
      setBusy(false);
      var text = String((e && e.name) || '') + ' ' + String((e && e.message) || '');
      var enc = /encrypt/i.test(text);
      showError(
        which,
        enc
          ? 'パスワード保護されたPDFは扱えません。保護を解除してからお試しください。'
          : 'このファイルはPDFとして読み込めませんでした。別のファイルでお試しください。'
      );
      refresh();
    }
  }

  function afterPickStatus() {
    if (ready()) {
      setStatus('準備できました。ボタンを押すと交互に結合します。', 'ok');
    } else if (srcA || srcB) {
      setStatus('もう一方のPDFも選んでください。', '');
    } else {
      setStatus('2つのPDFを選ぶと、でき上がりの順番が表示されます。', '');
    }
  }

  // ------------------------------------------------------------- 表示更新
  function makeChip(step) {
    var el = document.createElement('span');
    el.className = 'chip chip-' + step.label.toLowerCase();
    el.textContent = step.label + '-' + step.page;
    return el;
  }

  function renderStrip(steps) {
    orderStrip.textContent = '';
    orderTail.hidden = true;
    if (steps.length <= MAX_CHIPS) {
      for (var i = 0; i < steps.length; i++) orderStrip.appendChild(makeChip(steps[i]));
      return;
    }
    // 長すぎる場合: 先頭を並べ、中略チップ、末尾数枚を並べる
    var head = MAX_CHIPS - 6;
    var tail = 3;
    for (var h = 0; h < head; h++) orderStrip.appendChild(makeChip(steps[h]));
    var more = document.createElement('span');
    more.className = 'chip chip-more';
    more.textContent = '… 他 ' + (steps.length - head - tail) + ' ページ …';
    orderStrip.appendChild(more);
    for (var t = steps.length - tail; t < steps.length; t++) orderStrip.appendChild(makeChip(steps[t]));
    orderTail.hidden = false;
    orderTail.textContent = '※ 表示は一部を省略しています（全 ' + steps.length + ' ページ）。';
  }

  function refresh() {
    // 先頭・次の役割ラベル
    roleA.textContent = startWithA ? '先頭のPDF' : '次のPDF';
    roleB.textContent = startWithA ? '次のPDF' : '先頭のPDF';

    if (srcA && srcB) {
      var steps = buildOrder();
      renderStrip(steps);
      summary.textContent =
        'A ' + srcA.count + ' ページ ＋ B ' + srcB.count +
        ' ページ → 合計 ' + steps.length + ' ページ';
      orderSection.hidden = false;
    } else {
      orderSection.hidden = true;
    }

    downloadBtn.disabled = busy || !ready();
  }

  // --------------------------------------------------------------- 結合
  async function interleave() {
    var out = await PDFLib.PDFDocument.create();
    // ソースごとに 1 回だけ copyPages（共有画像・フォントの重複コピーを避ける）。
    // pdf.js を使わないので ArrayBuffer detach は起きず slice() 不要。
    var copiedA = await out.copyPages(srcA.doc, srcA.doc.getPageIndices());
    var copiedB = await out.copyPages(srcB.doc, srcB.doc.getPageIndices());
    var steps = buildOrder();
    for (var i = 0; i < steps.length; i++) {
      var s = steps[i];
      out.addPage(s.label === 'A' ? copiedA[s.page - 1] : copiedB[s.page - 1]);
    }
    return out.save({ useObjectStreams: true });
  }

  // --------------------------------------------------------- ファイル名
  function baseName(n) { return String(n || '').replace(/\.[Pp][Dd][Ff]$/, ''); }
  function sanitize(s) {
    return String(s)
      .replace(/[\x00-\x1f\x7f]/g, '') // 制御文字を除去
      .replace(/[\\/:*?"<>|]/g, '')    // ファイル名に使えない文字・パス区切りを除去
      .replace(/\s+/g, ' ')
      .trim();
  }
  function makeName() {
    var a = sanitize(baseName(srcA.name));
    var b = sanitize(baseName(srcB.name));
    var name = (a && b) ? (a + '_' + b + '_交互') : '交互結合';
    if (name.length > 120 || name.length === 0) name = '交互結合';
    return name + '.pdf';
  }

  async function doDownload() {
    if (busy || !ready()) return;
    setBusy(true);
    var original = downloadBtn.textContent;
    downloadBtn.textContent = '結合中…';
    setStatus('結合中…（大きいPDFは時間がかかります）', 'busy');
    var url = null;
    try {
      var bytes = await interleave();
      var blob = new Blob([bytes], { type: 'application/pdf' });
      url = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = url;
      a.download = makeName();
      document.body.appendChild(a);
      a.click();
      a.remove();
      setStatus('ダウンロードを開始しました。', 'ok');
    } catch (e) {
      setStatus('PDFが大きすぎて処理できませんでした。ファイルを分けてお試しください。', 'error');
    } finally {
      if (url) URL.revokeObjectURL(url);
      downloadBtn.textContent = original;
      setBusy(false);
      refresh();
    }
  }

  // ---------------------------------------------------------- イベント
  fileA.addEventListener('change', function () { onPick('A'); });
  fileB.addEventListener('change', function () { onPick('B'); });
  swapBtn.addEventListener('click', function () {
    if (busy) return;
    startWithA = !startWithA;
    refresh();
  });
  downloadBtn.addEventListener('click', doDownload);

  // 初期表示
  refresh();
})();
