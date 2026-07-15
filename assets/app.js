'use strict';

/* pdf.js worker の読み込み分岐（index.html のインラインscriptから移設。CSP script-src 'self' 対応）。
   file:// では Web Worker を生成できないため worker を通常スクリプトとして読み込み、pdf.js を
   メインスレッドで動かす（globalThis.pdfjsWorker を検出して使う）。http(s) では workerSrc を指定して実ワーカーで動かす。
   ・app.js は </body> 直前の従来型<script src>なので「パース中に同期実行」される。file:// の document.write は
     app.js のscriptタグ直後に worker scriptを差し込み、順序どおり同期ロードされる。
   ・app.js はトップレベルで pdfjsLib を getDocument しない（初回使用はユーザーのファイル選択時）ため、
     workerSrc設定・worker読込は最初の getDocument より必ず先に完了する。 */
if (location.protocol === 'file:') {
  document.write('<script src="lib/pdf.worker.min.js"><\/script>');
} else {
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';
}

/* ============================================================
   定数（数値の一元管理。tips文言にもここから埋め込む。要件§7.1・§12）
   ============================================================ */
const QUALITY_PRESETS = [
  { key: 'minimum',  label: '最小',   dpi: 72,  jpegQuality: 0.60 }, // 通常使わない最終手段
  { key: 'light',    label: '軽量',   dpi: 100, jpegQuality: 0.70 },
  { key: 'standard', label: '標準',   dpi: 150, jpegQuality: 0.75 }, // 既定
  { key: 'high',     label: '高画質', dpi: 300, jpegQuality: 0.85 },
];
const LIMITS = { warnPages: 20, warnBytes: 50e6, dangerPages: 100, dangerBytes: 200e6 }; // 要件§9
const MAX_CANVAS_AREA = 16000000; // iOS SafariのCanvas面積上限対策（画像再圧縮/ページ画像化で共用）
const MAX_CANVAS_EDGE = 4096;     // iOS Safariの辺長上限対策（面積内でも1辺4096px超は描画失敗し得る）
const THUMB_SCALE = 0.4;          // サムネイル・書き出し後プレビューの描画倍率
const PREVIEW_DEBOUNCE_MS = 250;  // プレビュー再描画のデバウンス（ドラッグ中の連続描画を防ぐ）
const PREVIEW_RETRY_MS = 120;     // 描画中に来た変換要求を後追いする間隔
const A4_LONG_PT = 841.89;        // A4長辺(pt)。ページ寸法が取れないときの保険値
const CRUMB_TTL_MS = 30 * 60 * 1000; // クラッシュ痕跡を表示する有効期限（30分）

/* クラッシュ痕跡（要件v13・スマホのメモリ枯渇対策）:
   iOS Safariはメモリ不足でタブを無言リロードし、コンソールも見えない。
   重い処理の開始時に「いま何をしているか」を sessionStorage に刻んでおき、
   強制リロード後に黄色帯で表示してユーザーがそのまま報告できるようにする。
   （sessionStorage は同一タブの再読込では残り、タブを閉じれば消える） */
const CRUMB_KEY = 'ky040_stage';
function markStage(label) {
  try { sessionStorage.setItem(CRUMB_KEY, JSON.stringify({ s: label, t: Date.now() })); } catch (_) {}
}
function clearStage(label) {   // 自分が書いた痕跡だけ消す（他処理の痕跡を誤消去しない）
  try {
    const raw = sessionStorage.getItem(CRUMB_KEY);
    if (raw && JSON.parse(raw).s === label) sessionStorage.removeItem(CRUMB_KEY);
  } catch (_) {}
}
function showCrashNoticeIfAny() {
  try {
    const raw = sessionStorage.getItem(CRUMB_KEY);
    if (!raw) return;
    sessionStorage.removeItem(CRUMB_KEY);
    const c = JSON.parse(raw);
    if (!c || !c.s || Date.now() - c.t > CRUMB_TTL_MS) return;   // 有効期限超の古い痕跡は無視
    const el = document.getElementById('crashNotice');
    el.textContent = '前回、「' + c.s + '」の処理中にページが再読み込みされたようです'
      + '（端末のメモリ不足の可能性があります）。うまくいかない場合は、この文言と'
      + 'ファイルのページ数・サイズをお知らせください。';
    el.hidden = false;
  } catch (_) {}
}

// 常時表示するインライン文言（v9は安全警告4件のみ常時表示。→発行版④の警告はHELP.lockの「？」へ集約し、
// 現在は3件。解説本文は下のHELPへ移動。旧「向いている用途」の1行表示はv9で廃止＝プレビューで見て判断する設計に一本化）
const TIPS = {
  // 安全警告①〜③（該当設定ON／低解像度のときだけ出る。発行版④はHELP.lockの「？」へ集約）
  qualityLowWarning: '解像度が低め（最小相当）です。画面でも写真の粗さが見えることがあります。容量制限にどうしても収まらないときだけお使いください',
  rasterWarn: '文字の検索・コピーができなくなります（ページ全体を1枚の写真に変換するため）',
  rasterWarnLight: '解像度が低いと、画像化したページの文字がかなり読みにくくなります',
};

// 「？」ポップアップの中身（要件v8: 常時表示をやめ、押したときだけ解説を出す）。
// 中身は定数のみ＝XSS懸念なし。<strong>で要点を強調。文言は旧tipsの確定文言を踏襲。
const HELP = {
  quality: {
    title: '画像の画質について',
    html: '<p><strong>解像度（dpi）</strong>＝きめ細かさ、<strong>JPEG品質（%）</strong>＝写真の圧縮の強さ。'
        + 'どちらも上げるほどキレイですが、そのぶんファイルは大きくなります。</p>'
        + '<p><strong>ふだん（画像化OFF）は、スライダーはPDFの中の写真だけに効きます。文字はいつでもくっきりのままで変わりません。</strong></p>'
        + '<p><strong>強力圧縮ON（ページを画像化）</strong>のときは、ページ全体が写真になるので、解像度が文字の読みやすさにも効きます。</p>'
        + '<p>4つのプリセット（最小・軽量・標準・高画質）は出発点です。選んでからスライダーで自由に微調整でき、'
        + '下のプレビューで見え方と容量の目安を確かめながら決められます。</p>'
        + '<ul><li>画像化OFFなら、文字（テキスト）と透過イラストは劣化しません</li>'
        + '<li>細かさは「実際に印刷される大きさ」が基準です。大きな用紙でも粗くなりません</li></ul>',
  },
  autofit: {
    title: '目標サイズから自動設定',
    html: '<p>「○MBくらいに収めたい」というときに使います。<strong>スライダーを自分で動かす代わりに</strong>、'
        + '目標サイズを入れて「おまかせで設定」を押すと、'
        + '<strong>その容量に収まる中で、いちばん画質のよい設定</strong>を自動で探して、解像度スライダーと強力圧縮の設定に反映します。</p>'
        + '<p>探し方は、まず<strong>ふつうの圧縮のまま解像度を下げ</strong>、それでも収まらなければ'
        + '<strong>強力圧縮（ページを画像化）に切り替え</strong>、最後にさらに解像度を下げます。'
        + 'JPEG品質は<strong>75%（標準）で固定</strong>したまま調整します。</p>'
        + '<p>表示される容量は<strong>サンプル1ページからの概算（目安）</strong>で、実際とは1割前後ずれることがあります。'
        + '設定後は下のプレビューで見え方を確かめてください。'
        + 'どうしても収まらないときは、ページを分けて書き出すか、JPEG品質を手動で下げる方法もあります。</p>',
  },
  strip: {
    title: '不要な情報を削除',
    html: '<p>作成者名・日時などの隠れた情報を削除します（見た目・印刷は変わりません）。'
        + '基本はONのまま、作成者情報を残したいときだけOFFにしてください。</p>',
  },
  raster: {
    title: '強力圧縮：ページを画像化',
    html: '<p>各ページを1枚の写真に変換します。'
        + '<strong>文字の検索・コピーができなくなり</strong>、拡大すると粗くなります。'
        + '通常の圧縮でサイズが減らないときの最終手段です。</p>',
  },
  keepLinks: {
    title: 'URL・メールのリンクを残す',
    html: '<p>元々クリックできたURL・メールのリンクを、画像化後も押せるまま残します（見た目は画像のまま）。'
        + 'OFFにすると完全に画像だけになり、リンクは押せません。</p>',
  },
  lock: {
    title: '発行版として書き出す（編集をロック）',
    html: '<p>編集・ページの入れ替えがロックされます。このツールでも再編集できなくなるので、'
        + '<strong>元の編集用PDFは別に保管してください</strong>。'
        + '※閲覧ソフト任せの約束事で技術的には解除可能（＝「確定版」という意思表示）です。</p>',
  },
  preview: {
    title: 'プレビューの見かた',
    html: '<p>選んだサンプルページの<strong>原本</strong>（左）と<strong>変換後</strong>（右）を見比べられます。'
        + 'スライダーを動かすと変換後がすぐ更新されます。'
        + '<strong>「左右に並べて比較」と「重ねてスライダーで比較」の2つの見かた</strong>から選べます。</p>'
        + '<p>強力圧縮OFFのときの変換後は、<strong>実際の書き出しと同じ処理</strong>'
        + '（写真だけを圧縮し、文字はそのまま）で作った実物の見え方です。'
        + '強力圧縮ONのときはページ全体を画像化した見え方です（こちらも実物とほぼ一致）。</p>'
        + '<p>「元ファイル 約○ → 圧縮後の見込み 約□」は、<strong>この1ページの変換結果から全体を概算</strong>した目安です。'
        + '実際の容量はこれに近い値で、多少前後します。狙いの容量に近づける目印にしてください。</p>',
  },
  export: {
    title: '書き出しで常に起きること',
    html: '<ul><li>書き出し時には常に、編集履歴などの見えないデータを整理します</li>'
        + '<li>圧縮して小さくならない画像は元のまま残します（無駄な劣化はしません）</li></ul>',
  },
};

/* ============================================================
   アイコン（インラインSVG。外部フォント依存を無くす）
   stroke に currentColor を使い、文字色を継承する
   ============================================================ */
const ICONS = {
  upload: '<path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/><path d="M7 9l5-5 5 5"/><path d="M12 4v12"/>',
  download: '<path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/><path d="M7 11l5 5 5-5"/><path d="M12 4v12"/>',
  reset: '<path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/>',
  handle: '<circle cx="9" cy="6" r="1.4"/><circle cx="15" cy="6" r="1.4"/><circle cx="9" cy="12" r="1.4"/><circle cx="15" cy="12" r="1.4"/><circle cx="9" cy="18" r="1.4"/><circle cx="15" cy="18" r="1.4"/>',
  rotate: '<polyline points="21 4 21 10 15 10"/><path d="M20.4 14a9 9 0 1 1-2-9.3L21 7"/>',
  trash: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/>',
  up: '<polyline points="6 15 12 9 18 15"/>',
  down: '<polyline points="6 9 12 15 18 9"/>',
};
function svgIcon(name) {
  const fill = name === 'handle';   // ドラッグハンドルの点だけ塗りつぶし、他は線画
  return '<svg viewBox="0 0 24 24" fill="' + (fill ? 'currentColor' : 'none')
    + '" stroke="' + (fill ? 'none' : 'currentColor')
    + '" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
    + ICONS[name] + '</svg>';
}
// data-ico を持つ静的要素にアイコンを流し込む
document.querySelectorAll('.ico[data-ico]').forEach(el => {
  el.innerHTML = svgIcon(el.dataset.ico);
});

/* ============================================================
   状態
   ============================================================ */
let sources = [];   // { name, bytes: Uint8Array, pdfjsDoc }
let pages   = [];   // { key, srcIdx, pageIndex, rotation }
let keyCounter = 0;
const thumbCache = {};
// 要件§8（v8）＋§7.6。dpi/jpegQualityが書き出しに使う「実効値」。qualityは選択中プリセットの添字
// （0..3）または null（＝スライダーで微調整したカスタム）で、chip強調・用途表示のみに使う表示用。
// 既定=標準プリセット（dpi150/JPEG0.75）。keepLinks=画像化時のリンク保持/既定ON。
const settings = {
  quality: 2,
  dpi: QUALITY_PRESETS[2].dpi,
  jpegQuality: QUALITY_PRESETS[2].jpegQuality,
  stripInfo: true, rasterize: false, keepLinks: true, lock: true,
};
let lastExport = null; // { bytes, name }
let busy = false;      // 書き出し／目標サイズ自動設定の実行中フラグ（設定変更・ページ編集・並行プレビューを抑止）

const fileInput      = document.getElementById('fileInput');
const resetBtn       = document.getElementById('resetBtn');
const grid           = document.getElementById('grid');
const emptyHint      = document.getElementById('emptyHint');
const statusText     = document.getElementById('statusText');
const banner         = document.getElementById('banner');
const pageCountEl     = document.getElementById('pageCount');
// 設定UI（画質: プリセットchip + 解像度/JPEG品質スライダー）
const presetChips    = document.getElementById('presetChips');
const dpiSlider      = document.getElementById('dpiSlider');
const qSlider        = document.getElementById('qSlider');
const dpiVal         = document.getElementById('dpiVal');
const qVal           = document.getElementById('qVal');
const dpiSub         = document.getElementById('dpiSub');         // 解像度スライダーの副ラベル（モード連動）
const qSub           = document.getElementById('qSub');           // JPEG品質スライダーの副ラベル（モード連動）
const qualityTextNote = document.getElementById('qualityTextNote'); // 「文字は常にくっきり」（画像化OFF時のみ）
const qualityWarn    = document.getElementById('qualityWarn');   // 安全警告①: 低解像度
// 目標サイズから自動設定（要件v12・Phase 3-4）
const targetSizeInput = document.getElementById('targetSizeInput');
const autofitBtn     = document.getElementById('autofitBtn');
const autofitProgress = document.getElementById('autofitProgress');
const autofitBar     = document.getElementById('autofitBar');
const autofitText    = document.getElementById('autofitText');
const autofitResult  = document.getElementById('autofitResult');
// トグル
const stripToggle    = document.getElementById('stripToggle');
const rasterToggle   = document.getElementById('rasterToggle');
const rasterWarn     = document.getElementById('rasterWarn');    // 安全警告②③: 画像化
const linkSubRow     = document.getElementById('linkSubRow');
const keepLinksToggle = document.getElementById('keepLinksToggle');
const lockToggle     = document.getElementById('lockToggle');
// プレビュー（原本↔変換後）
const previewTune    = document.getElementById('previewTune');
const pvOrigProg     = document.getElementById('pvOrigProg');
const pvConvProg     = document.getElementById('pvConvProg');
const sampleSel      = document.getElementById('sampleSel');
const pvOrig         = document.getElementById('pvOrig');
const pvConv         = document.getElementById('pvConv');
const pvOrigWrap     = document.getElementById('pvOrigWrap');
const pvConvWrap     = document.getElementById('pvConvWrap');
const pvCfg          = document.getElementById('pvCfg');
const pvEstimate     = document.getElementById('pvEstimate');
const pvNote         = document.getElementById('pvNote');
const pvZoomSlider   = document.getElementById('pvZoom');
const pvZoomValEl    = document.getElementById('pvZoomVal');
const pvFitBtn       = document.getElementById('pvFitBtn');
// プレビュー比較モード（スライダーオーバーレイ）
const pvSplitEl      = document.getElementById('pvSplit');
const pvModeSplitBtn = document.getElementById('pvModeSplitBtn');
const pvModeOverlayBtn = document.getElementById('pvModeOverlayBtn');
const pvOverlay      = document.getElementById('pvOverlay');
const pvOverlayWrap  = document.getElementById('pvOverlayWrap');
const pvOverlayStage = document.getElementById('pvOverlayStage');
const pvOverlayClip  = document.getElementById('pvOverlayClip');
const pvOverlayHandle = document.getElementById('pvOverlayHandle');
const pvOverlayOrig  = document.getElementById('pvOverlayOrig');
const pvOverlayConv  = document.getElementById('pvOverlayConv');
const pvOverlayCfg   = document.getElementById('pvOverlayCfg');
const pvOverlayProg  = document.getElementById('pvOverlayProg');
// ？ポップアップ（共有<dialog>）
const helpPop        = document.getElementById('helpPop');
const helpPopTitle   = document.getElementById('helpPopTitle');
const helpPopBody    = document.getElementById('helpPopBody');
const helpPopClose   = document.getElementById('helpPopClose');
// タブ（書き出し/ページ編集。v9のアプリシェル）
const tabExport      = document.getElementById('tabExport');
const tabPages       = document.getElementById('tabPages');
const tabPagesCount  = document.getElementById('tabPagesCount');
const viewExport     = document.getElementById('viewExport');
const viewPages      = document.getElementById('viewPages');
const exportBtn      = document.getElementById('exportBtn');
const progressWrap   = document.getElementById('progressWrap');
const progressBar    = document.getElementById('progressBar');
const progressText   = document.getElementById('progressText');
// 結果UI
const results        = document.getElementById('results');
const resultSize     = document.getElementById('resultSize');
const resultReduce   = document.getElementById('resultReduce');
const lockNote       = document.getElementById('lockNote');
const filenameInput  = document.getElementById('filenameInput');
const downloadFinalBtn = document.getElementById('downloadFinalBtn');
const previewToggle  = document.getElementById('previewToggle');
const previewGrid    = document.getElementById('previewGrid');

/* ============================================================
   実行中ロック（B: 書き出し・目標サイズ自動設定の最中は設定変更・ページ編集・
   並行プレビューを止める。重い処理が同じ pdf.js ページを同時 render すると失敗し、
   書き出し中に pages が変わると copiedByKey 不整合でクラッシュし得るため）
   ============================================================ */
const BUSY_CONTROLS = [dpiSlider, qSlider, rasterToggle, keepLinksToggle, stripToggle,
                       lockToggle, targetSizeInput, sampleSel, fileInput, resetBtn];
function setBusy(on) {
  busy = on;
  BUSY_CONTROLS.forEach(el => { if (el) el.disabled = on; });
  presetChips.querySelectorAll('.chip').forEach(c => { c.disabled = on; });
  document.body.classList.toggle('busy', on);   // file-label・グリッド操作をCSSで淡色化＆無効化
  if (on) {
    exportBtn.disabled = true;
    autofitBtn.disabled = true;
    if (pvPendingTimer) { clearTimeout(pvPendingTimer); pvPendingTimer = null; } // 予約中プレビューを保留
  } else {
    // 現在の pages/sources 状態から活性を再計算（失敗経路でも正しく復帰する）
    exportBtn.disabled = !pages.length;
    updateAutofitBtn();
    resetBtn.disabled = sources.length === 0;
    schedulePreview();   // busy中に握りつぶした分を1回だけ追い描画（署名一致なら no-op）
  }
}

/* ============================================================
   読み込み（プロトタイプ流用: pdf.js には必ず bytes.slice() を渡す）
   ============================================================ */
fileInput.addEventListener('change', async (e) => {
  const files = Array.from(e.target.files);
  if (!files.length) return;
  invalidateExport();
  statusText.textContent = '読み込み中…';
  const skipMsgs = []; // スキップ理由は updateStatus() に上書きされないよう最後にまとめて表示（要件§9の「明示」）
  for (const file of files) {
    // PDF以外は弾く（要件§9）
    if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') {
      skipMsgs.push('「' + file.name + '」はPDFではないため読み込みませんでした');
      continue;
    }
    const crumb = '「' + file.name + '」の読み込み';
    markStage(crumb);
    let pdfjsDoc = null;   // 保持できなかった場合に finally で確実に destroy するため外に出す
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const srcIdx = sources.length;
      // detached ArrayBuffer 対策: pdf.js には複製を渡す（要件§12）
      // isEvalSupported:false = 悪意あるPDFのフォント描画による任意JS実行(CVE-2024-4367)の緩和。全getDocumentに付与
      pdfjsDoc = await pdfjsLib.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise;
      // 編集ロック済みPDF（本ツールの発行版を含む・オーナーパスワードのみの暗号化）は
      // pdf.jsでは開けてしまうが、書き出し時のpdf-lib読込で必ず失敗する。
      // 権限情報の有無で先に検出し、このファイルだけスキップする（要件§9・§7.6）
      const perms = await pdfjsDoc.getPermissions();
      if (perms !== null) {
        skipMsgs.push('「' + file.name + '」は編集がロックされたPDF（発行版やパスワード保護）のため追加できません。元の編集用PDFをお使いください');
        continue;   // finally で pdfjsDoc を破棄
      }
      // sources は tombstone 方式（srcIdx は振り直さない）。ページ全削除時に pruneSources で
      // freed=true にして pdfjsDoc/bytes/pdflibPromise を解放するため、形状を固定して生成する
      sources.push({ name: file.name, bytes, pdfjsDoc, pdflibPromise: null, freed: false });
      const keptDoc = pdfjsDoc;
      pdfjsDoc = null;   // sources に保持したので finally では破棄しない
      for (let i = 0; i < keptDoc.numPages; i++) {
        const key = 'p' + (keyCounter++);
        pages.push({ key, srcIdx, pageIndex: i, rotation: 0 });
        // サムネイルはここでは描画しない。renderGrid が「画面に見えたカード」だけを
        // 逐次キューに入れる（一斉並列レンダリングはスマホのメモリ上限を超えるため）
      }
    } catch (err) {
      console.error('読み込み失敗:', file.name, err);
      skipMsgs.push('「' + file.name + '」を読み込めませんでした（破損またはパスワード保護の可能性）');
    } finally {
      // getPermissions失敗・ロック検出スキップ・その他の失敗で保持しなかったdocを確実に解放（A-2）
      if (pdfjsDoc) { try { pdfjsDoc.destroy(); } catch (_) {} }
      clearStage(crumb);
    }
  }
  fileInput.value = '';
  updateStatus();
  renderGrid();
  checkLimits();
  if (skipMsgs.length) statusText.textContent = skipMsgs.join(' ／ ');
});

/* サムネイルの遅延生成（スマホのメモリ枯渇対策）:
   読み込み時に全ページを一斉並列レンダリングすると、写真の重いPDFでは
   iOS Safariのメモリ上限を超えてページごと強制リロードされる。
   そこで「画面に見えたカードだけ」を IntersectionObserver で拾い、
   逐次キュー（常に1枚ずつ）で描画する。ページ編集タブが閉じている間は1枚も描画しない */
const thumbQueue = [];
let thumbPumping = false;
function enqueueThumb(key, srcIdx, pageIndex) {
  if (thumbCache[key]) { updateThumbInGrid(key); return; }
  if (thumbQueue.some(j => j.key === key)) return;
  thumbQueue.push({ key, srcIdx, pageIndex });
  pumpThumbQueue();
}
async function pumpThumbQueue() {
  if (thumbPumping) return;
  thumbPumping = true;
  try {
    while (thumbQueue.length) {
      const job = thumbQueue.shift();
      const src = sources[job.srcIdx];
      if (!src || !src.pdfjsDoc) continue;                      // リセット/解放後の残骸は捨てる
      if (!pages.some(pg => pg.key === job.key)) continue;      // 既に削除されたページは描画しない（A-4: URLリーク防止）
      if (thumbCache[job.key]) { updateThumbInGrid(job.key); continue; }
      await renderThumb(job.key, job.srcIdx, job.pageIndex);    // 1枚ずつ＝ピークを1ページ分に抑える
    }
  } finally { thumbPumping = false; }
}

// カードが画面に入ったらキューへ（未対応環境は renderGrid 側で全件を逐次キューに入れる）
const thumbObserver = (typeof IntersectionObserver === 'function')
  ? new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        thumbObserver.unobserve(en.target);
        const p = pages.find(x => x.key === en.target.dataset.key);
        if (p) enqueueThumb(p.key, p.srcIdx, p.pageIndex);
      }
    })
  : null;

// 出来上がったサムネイルを該当カードにだけ差し込む部分更新。
// renderGrid() の全再構築（→refreshPreview→プレビュー再描画）を1枚ごとに走らせない
function updateThumbInGrid(key) {
  const p = pages.find(x => x.key === key);
  if (!p || !thumbCache[key]) return;
  const ph = grid.querySelector('.page-card[data-key="' + key + '"] .thumb-placeholder');
  if (!ph) return;                                              // カードなし／画像差し込み済み
  const img = document.createElement('img');
  img.src = thumbCache[key];
  img.alt = '';
  img.style.transform = 'rotate(' + p.rotation + 'deg)';
  ph.replaceWith(img);
}

async function renderThumb(key, srcIdx, pageIndex) {
  const src = sources[srcIdx];
  if (!src || !src.pdfjsDoc) return;                            // 解放済みソースは描画しない
  const crumb = 'サムネイル作成（' + (pageIndex + 1) + 'ページ目）';
  markStage(crumb);
  try {
    const url = await renderPdfThumb(src.pdfjsDoc, pageIndex, THUMB_SCALE);
    if (!pages.some(pg => pg.key === key)) { URL.revokeObjectURL(url); return; } // 描画中に削除された（A-4）
    thumbCache[key] = url;
    updateThumbInGrid(key);
  } catch (err) {
    console.warn('サムネイル生成失敗:', key, err);
  } finally {
    clearStage(crumb);
  }
}

// 任意の pdf.js ドキュメントから1ページのサムネイルURLを生成（グリッド・書き出し後プレビューで共用）。
// base64のdataURL（バイナリ比+33%のJS文字列が常駐する）ではなくblobのobjectURLを返す。
// 使い終わったら URL.revokeObjectURL で解放すること（削除・リセット・プレビュー消去時）
async function renderPdfThumb(pdfjsDoc, pageIndex, scale) {
  // whiteBg:false＝透過ページのサムネ見た目を維持（従来どおり）
  const { blob } = await renderPageToBlob(pdfjsDoc, pageIndex, { scale: scale || THUMB_SCALE });
  if (!blob) throw new Error('サムネイルの画像化に失敗');
  return URL.createObjectURL(blob);
}

// 元ファイルの合計バイト数（tombstone方式で解放済みソースは bytes=null なので0扱い）。
// 容量目安・上限判定・削減率の分母に共通で使う（従来4箇所に重複していた reduce）
function totalSourceBytes() {
  return sources.reduce((s, x) => s + (x.bytes ? x.bytes.length : 0), 0);
}

// あるソースの全ページが削除されたら、その元データ（pdf.jsドキュメント・バイト列・pdf-libキャッシュ）を解放する。
// srcIdx は振り直さない（tombstone）。name だけは残す（defaultOutName 用・数十バイトで無害）
function pruneSources() {
  const used = new Set(pages.map(p => p.srcIdx));
  sources.forEach((s, i) => {
    if (s.freed || used.has(i)) return;
    s.freed = true;
    try { if (s.pdfjsDoc) s.pdfjsDoc.destroy(); } catch (_) {}   // ワーカー側メモリを解放（非同期・待たない）
    s.pdfjsDoc = null;
    s.bytes = null;
    s.pdflibPromise = null;
  });
}

function updateStatus() {
  const live = sources.filter(s => !s.freed).length;
  if (!live) {
    statusText.textContent = 'ファイルを選択してください（複数選択で結合できます）';
  } else {
    statusText.textContent = live + '個のファイル / 合計' + pages.length + 'ページ';
  }
  resetBtn.disabled = sources.length === 0;
}

// 上限超過バナー（要件§9）。ボタンは無効化しない
function checkLimits() {
  const totalPages = pages.length;
  const totalBytes = totalSourceBytes();
  if (totalPages > LIMITS.dangerPages || totalBytes > LIMITS.dangerBytes) {
    banner.className = 'banner danger';
    banner.textContent = '推奨上限を超えています。特にスマートフォンでは処理に失敗する可能性があります';
    banner.hidden = false;
  } else if (totalPages > LIMITS.warnPages || totalBytes > LIMITS.warnBytes) {
    banner.className = 'banner warn';
    banner.textContent = 'ページ数が多めです。処理に時間がかかる場合があります';
    banner.hidden = false;
  } else {
    banner.hidden = true;
  }
}

/* ============================================================
   グリッド描画（ドラッグ中は呼ばない。2.1 の要点）
   ============================================================ */
function renderGrid() {
  if (thumbObserver) thumbObserver.disconnect();   // 旧カードの監視を全解除（作り直すため）
  grid.innerHTML = '';
  const hasPages = pages.length > 0;
  grid.hidden = !hasPages;
  emptyHint.hidden = hasPages;

  pages.forEach((p, order) => {
    const card = document.createElement('div');
    card.className = 'page-card';
    card.dataset.key = p.key;
    const fname = sources[p.srcIdx].name;
    const thumb = thumbCache[p.key];
    const isFirst = order === 0;
    const isLast = order === pages.length - 1;

    card.innerHTML =
      '<div class="card-head">' +
        '<span class="fname" title="' + escapeAttr(fname) + '">' + escapeHtml(fname) + '</span>' +
        '<span class="drag-handle" data-role="handle" role="button" tabindex="0" aria-label="ドラッグして並び替え">' + svgIcon('handle') + '</span>' +
      '</div>' +
      '<div class="thumb-wrap">' +
        (thumb
          ? '<img src="' + thumb + '" alt="" style="transform:rotate(' + p.rotation + 'deg);">'
          : '<div class="thumb-placeholder"></div>') +
        '<span class="page-badge">' + (order + 1) + '</span>' +
      '</div>' +
      '<div class="card-foot">' +
        '<div class="btn-group">' +
          '<button type="button" class="icon-btn" data-action="up" data-key="' + p.key + '" aria-label="前に移動"' + (isFirst ? ' disabled' : '') + '>' + svgIcon('up') + '</button>' +
          '<button type="button" class="icon-btn" data-action="down" data-key="' + p.key + '" aria-label="後に移動"' + (isLast ? ' disabled' : '') + '>' + svgIcon('down') + '</button>' +
        '</div>' +
        '<div class="btn-group">' +
          '<button type="button" class="icon-btn" data-action="rotate" data-key="' + p.key + '" aria-label="90度回転">' + svgIcon('rotate') + '</button>' +
          '<button type="button" class="icon-btn" data-action="delete" data-key="' + p.key + '" aria-label="このページを削除">' + svgIcon('trash') + '</button>' +
        '</div>' +
      '</div>';

    grid.appendChild(card);
    if (!thumb) {
      if (thumbObserver) thumbObserver.observe(card);          // 見えたら生成
      else enqueueThumb(p.key, p.srcIdx, p.pageIndex);         // 非対応環境: 全件を逐次生成
    }
  });

  pageCountEl.textContent = hasPages ? (pages.length + 'ページが出力対象') : '';
  exportBtn.disabled = !hasPages;
  tabPagesCount.textContent = String(pages.length);   // ページ編集タブのページ数バッジ
  tabPagesCount.hidden = !hasPages;
  refreshPreview(); // ページ構成の変化をプレビューへ反映（表示/非表示・サンプル一覧・再描画）
}

// カード内ボタン操作（回転・削除・▲▼）はイベント委譲で処理
grid.addEventListener('click', (e) => {
  if (busy) return;   // 書き出し/自動設定中はページ構成を変えさせない（B-2。copiedByKey不整合の防止）
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const key = btn.dataset.key;
  const action = btn.dataset.action;
  if (action === 'rotate') {
    const p = pages.find(x => x.key === key);
    if (p) { p.rotation = (p.rotation + 90) % 360; invalidateExport(); renderGrid(); }
  } else if (action === 'delete') {
    pages = pages.filter(x => x.key !== key);
    const qi = thumbQueue.findIndex(j => j.key === key);
    if (qi >= 0) thumbQueue.splice(qi, 1);                                                    // 生成待ちも取り消す（A-4）
    if (thumbCache[key]) { URL.revokeObjectURL(thumbCache[key]); delete thumbCache[key]; }   // 画像も解放
    pruneSources();                                                                          // 全ページ消えたソースの元データを解放（A-1）
    invalidateExport(); updateStatus(); renderGrid(); checkLimits();
  } else if (action === 'up') {
    movePage(key, -1);
  } else if (action === 'down') {
    movePage(key, +1);
  }
});

function movePage(key, dir) {
  const i = pages.findIndex(p => p.key === key);
  const j = i + dir;
  if (i === -1 || j < 0 || j >= pages.length) return;
  [pages[i], pages[j]] = [pages[j], pages[i]];
  invalidateExport();
  renderGrid();
}

/* ============================================================
   Pointer Events による並び替え（要件§6・計画書2章）
   - ハンドル起点のみ。touch-action:none でスクロール競合を防ぐ
   - ドラッグ中は renderGrid() せず insertBefore のみ
   - pointerup で DOM 順を読み取り pages に一括コミット
   ============================================================ */
const DRAG_THRESHOLD = 5; // px。これ未満はドラッグ扱いにしない（クリック誤爆防止）
let drag = null;

grid.addEventListener('pointerdown', (e) => {
  if (busy) return;   // 書き出し/自動設定中はドラッグ並び替えを止める（B-2）
  const handle = e.target.closest('[data-role="handle"]');
  if (!handle) return;
  if (e.button != null && e.button !== 0) return; // 左ボタン/タッチのみ
  const card = handle.closest('.page-card');
  if (!card) return;
  e.preventDefault();

  const rect = card.getBoundingClientRect();
  drag = {
    pointerId: e.pointerId,
    handle, card,
    startX: e.clientX, startY: e.clientY,
    offsetX: e.clientX - rect.left,
    offsetY: e.clientY - rect.top,
    width: rect.width,
    ghost: null,
    moved: false,
  };
  try { handle.setPointerCapture(e.pointerId); } catch (_) {}
});

window.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.pointerId) return;
  const dx = e.clientX - drag.startX;
  const dy = e.clientY - drag.startY;

  if (!drag.moved) {
    if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    beginGhost();
  }

  // ゴーストを指の位置へ
  drag.ghost.style.left = (e.clientX - drag.offsetX) + 'px';
  drag.ghost.style.top  = (e.clientY - drag.offsetY) + 'px';

  // 最寄りのカード中心を求め、その左右どちらに入れるか決める（gap上でも途切れない）
  const target = findNearestCard(e.clientX, e.clientY);
  if (target && target !== drag.card) {
    const r = target.getBoundingClientRect();
    const before = e.clientX < r.left + r.width / 2;
    if (before) {
      if (target.previousElementSibling !== drag.card) grid.insertBefore(drag.card, target);
    } else {
      if (target.nextElementSibling !== drag.card) grid.insertBefore(drag.card, target.nextElementSibling);
    }
  }
});

function endDrag(e) {
  if (!drag || e.pointerId !== drag.pointerId) return;
  try { drag.handle.releasePointerCapture(e.pointerId); } catch (_) {}

  if (drag.moved) {
    // DOM 順を読み取り pages を確定
    const order = Array.from(grid.querySelectorAll('.page-card')).map(c => c.dataset.key);
    const map = new Map(pages.map(p => [p.key, p]));
    pages = order.map(k => map.get(k)).filter(Boolean);
    if (drag.ghost) drag.ghost.remove();
    drag.card.classList.remove('dragging');
    drag = null;
    invalidateExport();
    renderGrid(); // 番号・▲▼のdisabled更新
  } else {
    drag = null;
  }
}
window.addEventListener('pointerup', endDrag);
window.addEventListener('pointercancel', endDrag);

function beginGhost() {
  drag.moved = true;
  drag.card.classList.add('dragging');
  const ghost = drag.card.cloneNode(true);
  ghost.classList.remove('page-card', 'dragging');
  ghost.classList.add('drag-ghost');
  ghost.style.width = drag.width + 'px';
  ghost.style.left = (drag.startX - drag.offsetX) + 'px';
  ghost.style.top  = (drag.startY - drag.offsetY) + 'px';
  document.body.appendChild(ghost);
  drag.ghost = ghost;
}

function findNearestCard(x, y) {
  const cards = grid.querySelectorAll('.page-card');
  let best = null, bestDist = Infinity;
  for (const c of cards) {
    if (c === drag.card) continue;
    const r = c.getBoundingClientRect();
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    const d = Math.hypot(x - cx, y - cy);
    if (d < bestDist) { bestDist = d; best = c; }
  }
  return best;
}

/* ============================================================
   設定UI（要件v8）: 画質=プリセットchip＋2スライダー、解説は「？」ポップアップ、
   常時表示するのは安全警告4件のみ、サンプルページのライブプレビュー
   ============================================================ */
const DPI_MIN = 72, DPI_MAX = 300, Q_MIN = 60, Q_MAX = 95; // スライダー範囲（要件v12: 上限を400→300に）
// プレビュー表示用の描画解像度（原本・実物変換後とも。書き出し上限DPI_MAXとは別物・要件v10/v13）。
// モバイル（主入力がタッチ＝メモリ控えめな端末。pointer:coarse は UA偽装iPadも拾い、
// タッチ対応PCは主ポインタがマウスなので除外される）は200に抑える。
// 落ちるのは画面に映す細かさだけで、変換処理・容量目安・書き出し品質は変わらない。
// 検証用に ?pvdpi=NNN で強制可能（例: index.html?pvdpi=200）
const _pvdpiForce = /[?&]pvdpi=(\d+)/.exec(location.search);
const PREVIEW_RENDER_DPI = _pvdpiForce
  ? Math.max(72, Math.min(300, +_pvdpiForce[1]))
  : (window.matchMedia && window.matchMedia('(pointer: coarse)').matches ? 200 : 300);
const LOW_DPI_WARN = 90;      // これ以下で低解像度の安全警告①（最小相当）
const RASTER_LIGHT_DPI = 150; // 画像化＋これ未満で「文字が読みにくい」追加警告③
// 目標サイズから自動設定（要件v12・Phase 3-4）のエスカレーション段階の解像度境界。
// 品質は全段この値で固定（要件v12・ユーザー決定）。①OFFは100dpiを下限に、
// ②強力圧縮ONは200dpiから、③ONのまま最終的に DPI_MIN(72) まで下げる
const AUTOFIT_QUALITY = 0.75;      // 全段で固定するJPEG品質
const AUTOFIT_STAGE1_FLOOR = 100;  // ①OFFで下げてよい下限（これ未満は見た目に響くので使わない）
const AUTOFIT_STAGE2_START = 200;  // ②強力圧縮ONの上限（画像化を無駄に大きくしない）
const AUTOFIT_MARGIN = 0.95;       // 探索は目標の95%を狙う（概算の誤差で目標を超えにくくする＝「収めたい」意図を優先）
const OVERHEAD_REF_DPI = 150;      // 共有オーバーヘッド推定に使う参照解像度（フォント量はdpiにほぼ依存しない）

// プリセットchipを一度だけ描画（末尾に「カスタム」表示を添える）
function renderPresetChips() {
  presetChips.innerHTML = QUALITY_PRESETS.map((p, i) =>
    '<button type="button" class="chip" data-preset="' + i + '">' + escapeHtml(p.label) + '</button>'
  ).join('') + '<span class="chip-custom" id="chipCustom">カスタム</span>';
}

// 実効値(settings.dpi/jpegQuality)からUI全体を同期（スライダー位置・数値・chip強調・用途・警告）
function syncQualityUI() {
  dpiSlider.value = settings.dpi;
  qSlider.value = Math.round(settings.jpegQuality * 100);
  dpiVal.textContent = settings.dpi + 'dpi';
  qVal.textContent = Math.round(settings.jpegQuality * 100) + '%';
  // どのプリセットと完全一致するか（一致しなければ null = カスタム）
  const pi = QUALITY_PRESETS.findIndex(p =>
    p.dpi === settings.dpi && Math.abs(p.jpegQuality - settings.jpegQuality) < 1e-9);
  settings.quality = pi >= 0 ? pi : null;
  presetChips.querySelectorAll('.chip').forEach(c =>
    c.classList.toggle('selected', +c.dataset.preset === settings.quality));
  const custom = document.getElementById('chipCustom');
  if (custom) custom.classList.toggle('active', settings.quality === null);
  renderWarnings();
}

// 常時表示する安全警告（要件v8: この4件のみ・該当設定/低解像度のときだけ出す）
function renderWarnings() {
  // スライダー副ラベルはモードで意味が変わる（要件v8補足）:
  // 画像化OFF=埋め込み写真だけに効く（文字はベクターのまま不変）／画像化ON=ページ全体が画像＝文字にも効く
  if (settings.rasterize) {
    dpiSub.textContent = '文字・写真の細かさ';
    qSub.textContent = '圧縮の強さ';
    qualityTextNote.hidden = true;
  } else {
    dpiSub.textContent = '写真の細かさ';
    qSub.textContent = '写真の圧縮';
    qualityTextNote.textContent = '文字は常にくっきり（このモードではスライダーは写真だけに効きます）';
    qualityTextNote.hidden = false;
  }
  // ① 低解像度（最小相当）
  qualityWarn.textContent = TIPS.qualityLowWarning;
  qualityWarn.hidden = settings.dpi > LOW_DPI_WARN;
  // ②③ 強力圧縮ON時の安全警告（＋低解像度併用の追加赤字）
  if (settings.rasterize) {
    let html = escapeHtml(TIPS.rasterWarn);
    if (settings.dpi < RASTER_LIGHT_DPI) {
      html += '<div class="tips-extra-warn">' + escapeHtml(TIPS.rasterWarnLight) + '</div>';
    }
    rasterWarn.innerHTML = html;
    rasterWarn.hidden = false;
  } else {
    rasterWarn.hidden = true;
  }
  linkSubRow.hidden = !settings.rasterize;   // 画像化ONのときだけ従属項目(リンク保持)を表示
}

// プリセット選択＝出発点をセット（以降スライダーで自由に微調整＝カスタムへ）
function applyPreset(i) {
  settings.dpi = QUALITY_PRESETS[i].dpi;
  settings.jpegQuality = QUALITY_PRESETS[i].jpegQuality;
  syncQualityUI();
  schedulePreview('tune');
}
presetChips.addEventListener('click', (e) => {
  const chip = e.target.closest('.chip');
  if (chip) applyPreset(+chip.dataset.preset);
});
dpiSlider.addEventListener('input', () => {
  settings.dpi = +dpiSlider.value;   // 実効値を書き出しに使う（要件v8・Q4）
  syncQualityUI();
  schedulePreview('tune');
});
qSlider.addEventListener('input', () => {
  settings.jpegQuality = (+qSlider.value) / 100;
  syncQualityUI();
  schedulePreview('tune');
});
stripToggle.addEventListener('change', () => { settings.stripInfo = stripToggle.checked; });
rasterToggle.addEventListener('change', () => {
  settings.rasterize = rasterToggle.checked;
  renderWarnings();
  schedulePreview('tune'); // 画像化ON/OFFで容量目安の意味（正直さ注記）が変わるため更新
});
keepLinksToggle.addEventListener('change', () => {
  settings.keepLinks = keepLinksToggle.checked; // 画像化時にリンクを再埋め込みするか
});
lockToggle.addEventListener('change', () => {
  settings.lock = lockToggle.checked; // qpdf-wasmの読み込みは書き出し時まで行わない（発行版の注意は「？」に集約済み）
});

/* ---- 「？」ポップアップ（共有<dialog>。押したときだけ解説を表示） ---- */
function openHelp(key) {
  const h = HELP[key];
  if (!h) return;
  helpPopTitle.textContent = h.title;
  helpPopBody.innerHTML = h.html;   // 中身は定数のみ＝XSS懸念なし
  if (typeof helpPop.showModal === 'function') helpPop.showModal();
  else helpPop.setAttribute('open', ''); // 万一 showModal 非対応でも開ける
}
document.addEventListener('click', (e) => {          // 全「？」を委譲で処理
  const btn = e.target.closest('.help-btn');
  if (!btn) return;
  e.preventDefault();
  openHelp(btn.dataset.help);
});
helpPopClose.addEventListener('click', () => helpPop.close());
helpPop.addEventListener('click', (e) => { if (e.target === helpPop) helpPop.close(); }); // バックドロップで閉じる

/* ---- タブ切替（書き出し/ページ編集。v9） ---- */
function selectTab(which) {
  const isExport = which === 'export';
  tabExport.classList.toggle('active', isExport);
  tabPages.classList.toggle('active', !isExport);
  tabExport.setAttribute('aria-selected', String(isExport));
  tabPages.setAttribute('aria-selected', String(!isExport));
  viewExport.hidden = !isExport;
  viewPages.hidden = isExport;
  if (isExport) {
    // 非表示中はペイン幅が0でズーム/フィット計算が狂うため、表示に戻ったタイミングで再適用。
    // 初回フィット未了ならここで横幅フィット（読み込みがページ編集タブで完了した場合の保険）
    applyPvZoomDefault();
    schedulePreview('load');
  }
}
tabExport.addEventListener('click', () => selectTab('export'));
tabPages.addEventListener('click', () => selectTab('pages'));

/* ============================================================
   サンプルページ・ライブプレビュー（要件v8。プロトタイプ sample/dpi_quality_tuning.html を移植）
   - 原本(左)=選択ページを高dpi無圧縮PNGで1回描画しキャッシュ（ページ変更時のみ再描画）
   - 変換後(右)=現在の解像度/JPEG品質で描画（スライダー操作をデバウンス・多重描画防止）
   - 容量目安 = この1ページのバイト数 × 全ページ数 ÷ 元ファイル（お便り＝画像主体で目安が当たる）
   ============================================================ */
let pvSampleIdx = 0;       // 選択中サンプル（pages[]の添字）
let pvOrigUrl = null, pvConvUrl = null;
let pvRendering = false, pvPendingTimer = null;
// 直前に描画した内容の「署名」。同じ内容なら再描画しない（並び替えのたびに
// 重い300dpi描画・実物変換が走るのを防ぐ。スマホのメモリ枯渇対策 Step2）
let pvOrigSig = null, pvOrigBusy = false, pvOrigQueued = false;
let pvConvSig = null;
let pvPageWidthPt = 0, pvSyncing = false;   // ズーム基準の紙幅(pt)・左右スクロール同期ガード
let pvZoomUserSet = false;  // ユーザーが倍率を手動で動かしたか（trueならその倍率を尊重・自動フィットしない）
let pvMode = 'split';      // 'split' または 'overlay'
let pvHandlePct = 50;      // オーバーレイモードのハンドル位置（0..100%）

// スケール(≤入力)を iOS Safari の Canvas 上限（面積・辺長）内にクランプ。
// サムネイル・プレビュー・ページ画像化・画像再圧縮の全描画経路で共有する（従来3箇所に重複していた式）。
function clampCanvasScale(scale, w, h) {
  return Math.min(scale,
    Math.sqrt(MAX_CANVAS_AREA / (w * h)),
    MAX_CANVAS_EDGE / Math.max(w, h));
}

// pdf.js の1ページを Canvas に描画して Blob 化する共通経路（従来4箇所でほぼ同一だった処理を集約）。
// opts: { rotation=0（page.rotate に加算する追加回転）, dpi（指定時は dpi/72 をスケール基準に）,
//         scale=1（dpi 未指定時のスケール）, whiteBg=false（透過を白で潰す）,
//         type='image/png', quality（JPEG時のみ有効） }
// 戻り値: { blob, page, base（scale=1・回転込みviewport）, width, height（実Canvas px） }
async function renderPageToBlob(pdfjsDoc, pageIndex, opts) {
  const page = await pdfjsDoc.getPage(pageIndex + 1);
  const rotation = ((page.rotate || 0) + (opts.rotation || 0)) % 360;
  const base = page.getViewport({ scale: 1, rotation });
  let scale = opts.dpi ? opts.dpi / 72 : (opts.scale || 1);
  scale = clampCanvasScale(scale, base.width, base.height);
  const vp = page.getViewport({ scale, rotation });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(vp.width);
  canvas.height = Math.round(vp.height);
  const ctx = canvas.getContext('2d');
  if (opts.whiteBg) { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height); }
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  const blob = await new Promise(r => canvas.toBlob(r, opts.type || 'image/png', opts.quality));
  const width = canvas.width, height = canvas.height;
  canvas.width = 0; canvas.height = 0;   // 即時解放
  return { blob, page, base, width, height };
}

// 1ページをCanvasに描画してBlob化（本番 exportRasterized と同一計算・回転/白背景/面積クランプ）
async function rasterizeSample(pdfjsDoc, pageIndex, extraRotation, dpi, jpegQuality, asPng) {
  const r = await renderPageToBlob(pdfjsDoc, pageIndex, {
    rotation: extraRotation, dpi, whiteBg: true,
    type: asPng ? 'image/png' : 'image/jpeg', quality: asPng ? undefined : jpegQuality,
  });
  return { blob: r.blob, pageWidthPt: r.base.width };   // pageWidthPt=ズーム基準（100%＝この幅px）
}

// プレビュー進捗オーバーレイ（要件v10）。ratio=null で不確定アニメ、0〜1で実進捗
let pvConvLabel = '読み込み中…';   // 変換後パネルのラベル（初回=読み込み中／スライダー変更=変換中）
function pvProgressShow(el, label, ratio) {
  el.querySelector('.pv-progress-label').textContent = label;
  const fill = el.querySelector('.pv-progress-fill');
  if (ratio == null) {
    el.classList.add('indeterminate');
    fill.style.width = '';
  } else {
    el.classList.remove('indeterminate');
    fill.style.width = Math.round(Math.min(1, ratio) * 100) + '%';
  }
  el.hidden = false;
}
function pvProgressHide(el) { el.hidden = true; }

// ページ構成が変わるたび（読込・削除・並び替え・回転）に renderGrid から呼ぶ
function refreshPreview() {
  const has = pages.length > 0;
  previewTune.hidden = !has;
  updateAutofitBtn();   // ページの有無で「おまかせ」ボタンの活性が変わる
  if (!has) { pvSampleIdx = 0; return; }
  if (pvSampleIdx >= pages.length) pvSampleIdx = 0;
  sampleSel.innerHTML = pages.map((p, i) =>
    '<option value="' + i + '">' + (i + 1) + 'ページ目</option>').join('');
  sampleSel.value = String(pvSampleIdx);
  renderOriginal();   // ページ内容が変わり得るので原本も描き直す
  schedulePreview('load');
}
sampleSel.addEventListener('change', () => {
  pvSampleIdx = +sampleSel.value;
  renderOriginal();
  schedulePreview('load');
});

async function renderOriginal() {
  if (!pages.length) return;
  const p = pages[pvSampleIdx];
  if (!p) return;
  // 同じページ・同じ向きなら描き直さない／実行中なら最後の1回だけ後追いする
  const sig = p.srcIdx + ':' + p.pageIndex + ':' + p.rotation + ':' + PREVIEW_RENDER_DPI;
  if (sig === pvOrigSig && pvOrigUrl) return;
  if (pvOrigBusy) { pvOrigQueued = true; return; }
  pvOrigBusy = true;
  const src = sources[p.srcIdx];
  pvOrigWrap.classList.add('loading');
  pvProgressShow(pvOrigProg, '読み込み中…', null);
  markStage('プレビュー（原本）の表示');
  try {
    const res = await rasterizeSample(src.pdfjsDoc, p.pageIndex, p.rotation, PREVIEW_RENDER_DPI, 1, true);
    if (pvOrigUrl) URL.revokeObjectURL(pvOrigUrl);
    pvOrigUrl = URL.createObjectURL(res.blob);
    pvOrig.src = pvOrigUrl;
    pvOverlayOrig.src = pvOrigUrl;
    pvPageWidthPt = res.pageWidthPt; applyPvZoomDefault();   // 紙幅を確定して既定倍率を適用（初回=横幅フィット）
    pvOrigSig = sig;   // 成功時のみ記録（失敗時は次回再試行）
  } catch (e) {
    console.warn('原本プレビュー描画スキップ:', e);
  } finally {
    clearStage('プレビュー（原本）の表示');
    pvOrigWrap.classList.remove('loading');
    pvProgressHide(pvOrigProg);
    pvOrigBusy = false;
    if (pvOrigQueued) { pvOrigQueued = false; renderOriginal(); }   // 実行中に来た最新要求を1回だけ処理
  }
}

function schedulePreview(cause) {
  if (!pages.length || previewTune.hidden) return;
  // 進捗ラベル: ページ内容の読み直し='load'（読み込み中…）／設定変更='tune'（変換中…）。省略時は前回のまま
  if (cause === 'tune') pvConvLabel = '変換中…';
  else if (cause === 'load') pvConvLabel = '読み込み中…';
  if (pvPendingTimer) clearTimeout(pvPendingTimer);
  pvPendingTimer = setTimeout(runConvertedPreview, PREVIEW_DEBOUNCE_MS); // デバウンス（ドラッグ中の連続描画を防ぐ）
}

// ソースPDFの pdf-lib ドキュメントを遅延ロードして使い回す（実物プレビュー用・要件v10）。
// copyPages はコピー元を変更しないためキャッシュ共有は安全。「すべてクリア」で sources ごと破棄される
function getPdflibDoc(srcIdx) {
  const src = sources[srcIdx];
  if (!src || !src.bytes) return Promise.reject(new Error('解放済みソース')); // 呼び出し元は全て catch あり
  if (!src.pdflibPromise) {
    src.pdflibPromise = PDFLib.PDFDocument.load(src.bytes)
      .catch(e => { src.pdflibPromise = null; throw e; }); // 失敗を固定化せず次回に再試行
  }
  return src.pdflibPromise;
}

// 強力圧縮OFF時の実物プレビュー（要件v10）: 実際の書き出し(exportPdf)と同一処理で
// サンプル1ページだけのPDFを作り、表示用300dpiの無圧縮PNGに描画する。
// 戻り値: { blob: 表示用PNG, pageWidthPt: ズーム基準の紙幅pt, pdfBytes: 1ページPDFのバイト数（容量目安用） }
async function renderRealSample(p, dpi, jpegQuality, onProgress) {
  const srcDoc = await getPdflibDoc(p.srcIdx);
  const oneDoc = await PDFLib.PDFDocument.create();
  const [page] = await oneDoc.copyPages(srcDoc, [p.pageIndex]);   // 1ページだけ抽出
  if (p.rotation) {                                               // 回転は exportPdf と同じ式で焼き込む
    const current = page.getRotation().angle || 0;
    page.setRotation(PDFLib.degrees((current + p.rotation) % 360));
  }
  oneDoc.addPage(page);
  await recompressImages(oneDoc, { dpi, jpegQuality }, (done, total) => {
    if (onProgress) onProgress(0.2 + 0.6 * (total ? done / total : 1)); // 画像n/m枚の実進捗（20〜80%）。画像0枚はNaN回避
  });
  const bytes = await oneDoc.save({ useObjectStreams: true });    // 書き出しと同じ構造圧縮
  if (onProgress) onProgress(0.85);                              // PDF生成完了→描画へ
  const tmpDoc = await pdfjsLib.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise; // §12: 複製を渡す＋CVE-2024-4367緩和
  try {
    // 回転はPDFに焼き込み済みなので extraRotation=0。300dpi・PNG＝文字のくっきりさが正しく見える
    const res = await rasterizeSample(tmpDoc, 0, 0, PREVIEW_RENDER_DPI, 1, true);
    return { blob: res.blob, pageWidthPt: res.pageWidthPt, pdfBytes: bytes.length };
  } finally {
    tmpDoc.destroy();   // プレビュー用の一時ドキュメントは即破棄（メモリ・要件§12）
  }
}

async function runConvertedPreview() {
  pvPendingTimer = null;
  if (busy || !pages.length || previewTune.hidden) return;   // 書き出し/自動設定中は描画しない（B-2。終了時に追い描画）
  if (pvRendering) { pvPendingTimer = setTimeout(runConvertedPreview, PREVIEW_RETRY_MS); return; } // 描画中は後で最新値で
  const p = pages[pvSampleIdx];
  if (!p) return;
  const dpi = settings.dpi, q = settings.jpegQuality;
  // 同じページ・同じ設定なら再変換しない（並び替えのたびに実物変換が走るのを防ぐ）
  const sig = p.srcIdx + ':' + p.pageIndex + ':' + p.rotation + ':' + dpi + ':' + q + ':'
    + settings.rasterize + ':' + PREVIEW_RENDER_DPI + ':' + pages.length;   // 容量目安はページ数にも依存
  if (sig === pvConvSig && pvConvUrl) return;
  pvRendering = true;
  pvConvWrap.classList.add('loading');
  pvProgressShow(pvConvProg, pvConvLabel, null);
  markStage('プレビュー（変換後）の作成');
  try {
    let blob, widthPt, sampleBytes, estTotal;
    if (settings.rasterize) {
      // 強力圧縮ON: ページ丸ごと写真化（従来どおり＝実物とほぼ一致）。ページ単位の画像なので共有分の重複なし
      const src = sources[p.srcIdx];
      const res = await rasterizeSample(src.pdfjsDoc, p.pageIndex, p.rotation, dpi, q, false);
      blob = res.blob; widthPt = res.pageWidthPt; sampleBytes = res.blob.size;
      estTotal = sampleBytes * pages.length;
    } else {
      // 強力圧縮OFF: 実際の書き出しと同一処理の1ページPDFを描画（実物プレビュー・要件v10）
      const res = await renderRealSample(p, dpi, q, (r) => pvProgressShow(pvConvProg, pvConvLabel, r));
      blob = res.blob; widthPt = res.pageWidthPt; sampleBytes = res.pdfBytes;
      // 共有フォント等を1回だけ数える補正（要件v12・§7.7）＝「大きめに出る」バイアスを除く
      const overhead = await getOverhead();
      estTotal = offTotalEstimate(sampleBytes, overhead);
    }
    if (pvConvUrl) URL.revokeObjectURL(pvConvUrl);
    pvConvUrl = URL.createObjectURL(blob);
    pvConv.src = pvConvUrl;
    pvOverlayConv.src = pvConvUrl;
    pvCfg.textContent = '（' + dpi + 'dpi・JPEG' + Math.round(q * 100) + '%）';
    pvOverlayCfg.textContent = '（' + dpi + 'dpi・JPEG' + Math.round(q * 100) + '%）';
    pvPageWidthPt = widthPt; applyPvZoomDefault();
    updateEstimate(estTotal, sampleBytes);
    pvConvSig = sig;   // 成功時のみ記録（失敗時は次回再試行）
  } catch (e) {
    console.warn('変換後プレビュー描画スキップ:', e);
    pvEstimate.textContent = 'このページはプレビューできませんでした（書き出しは可能です）';
    pvNote.textContent = '';
  } finally {
    clearStage('プレビュー（変換後）の作成');
    pvRendering = false;
    pvConvWrap.classList.remove('loading');
    pvProgressHide(pvConvProg);
  }
}

// 容量の目安。元ファイル（前）と圧縮後の見込み（後）を明示的に比べる。
// estTotal=補正済みの全体見込み（OFFは共有分を1回だけ数える・要件v12）／sampleBytes=サンプル1ページの変換結果
function updateEstimate(estTotal, sampleBytes) {
  const nPages = pages.length;
  const originalBytes = totalSourceBytes();
  const pct = originalBytes ? Math.round(estTotal / originalBytes * 100) : null;
  const cls = (pct != null && pct <= 100) ? 'good' : 'over';
  // 概算方法の説明（モード別）: ONはページ単位画像の合計、OFFは共有フォント等を1回だけ数える方式（v12）
  const detail = settings.rasterize
    ? 'サンプル1ページ ' + escapeHtml(fmtSize(sampleBytes)) + ' × 全' + nPages + 'ページ で概算'
    : '全' + nPages + 'ページ分の概算（共有フォント等は1回分だけ数えて算出）';
  // v9: 大きな数字＋メーターで「元→後」を見せ場化（文言は要件§7.5の確定表現を維持）
  pvEstimate.innerHTML =
    '<span class="pv-from">元ファイル 約 ' + escapeHtml(fmtSize(originalBytes)) + '</span>'
    + '<span class="pv-arrow">→</span>'
    + '<span class="pv-to-label">圧縮後の見込み</span>'
    + '<span class="pv-to ' + cls + '">約 ' + escapeHtml(fmtSize(estTotal)) + '</span>'
    + (pct != null ? '<span class="pv-pct ' + cls + '">元の約' + pct + '%</span>' : '')
    + (pct != null
        ? '<span class="pv-meter"><span class="pv-meter-fill' + (cls === 'over' ? ' over' : '')
          + '" style="width:' + Math.min(100, pct) + '%"></span></span>'
        : '')
    + '<span class="pv-est-detail">' + detail + '</span>';
  // モバイル等で表示用解像度を抑えている場合はその旨を明示（書き出し品質は不変・要件v13）
  const dpiNote = PREVIEW_RENDER_DPI < 300
    ? '。なお、この端末では画面表示用の解像度を抑えています（書き出される実ファイルの品質には影響しません）' : '';
  pvNote.textContent = (settings.rasterize
    ? '※強力圧縮ONの見え方・容量です（実際の書き出しとほぼ一致します）'
    : '※実際の書き出しと同じ処理での見え方です（文字はくっきり残ります）。容量は実際に近い目安で、多少前後します')
    + dpiNote;
}

/* ============================================================
   目標サイズから自動設定（要件v12・Phase 3-4）
   - サンプル1ページを実際の書き出しと同じ処理で変換し「1ページ×全ページ数」で容量を概算
     （既存の容量目安と同じ方式＝目安）。JPEG品質は AUTOFIT_QUALITY で全段固定
   - 段階探索: ①強力圧縮OFF[現在→100dpi] → ②強力圧縮ON[200→100dpi] → ③ON[100→72dpi]。
     各段で「目標に収まる中で最も高い解像度」を採る。どの段でも収まらなければ、測定した中で
     最小の設定を提示する（強力圧縮が必ず縮むとは限らないため・要件v12のリスク対応）
   - 容量はサンプル1ページ×全ページ数の概算（±1割前後）。精密さより素人が沼にはまらないことを優先
   ============================================================ */
let autofitRunning = false;
let autofitProbes = 0;
let autofitOverhead = null;   // 共有オーバーヘッド(bytes)の推定。null=未計測。ページ構成が変わると null に戻す

function updateAutofitBtn() {
  autofitBtn.disabled = busy || autofitRunning || !(parseFloat(targetSizeInput.value) > 0) || !pages.length;
}

function autofitStep() {   // 進捗バーを1目盛進める（試行回数ベースの概算表示）
  autofitProbes++;
  autofitBar.style.width = Math.min(90, 5 + autofitProbes * 12) + '%';
  autofitText.textContent = '計算中…（' + autofitProbes + '回目）';
}

// 指定ページ群を実書き出しと同じ手順（ソース単位でまとめてcopyPages→画像再圧縮→保存）で
// 組み立て、バイト数だけを返す（PNG描画を省いて軽く）。共有リソースの重複を防ぐのは本番 exportPdf と同じ。
async function realPagesBytes(pageList, dpi, jpegQuality) {
  const outDoc = await PDFLib.PDFDocument.create();
  const bySrc = {};                       // srcIdx -> ユニークな pageIndex 配列
  for (const p of pageList) {
    if (!bySrc[p.srcIdx]) bySrc[p.srcIdx] = [];
    if (!bySrc[p.srcIdx].includes(p.pageIndex)) bySrc[p.srcIdx].push(p.pageIndex);
  }
  const copiedByKey = {};
  for (const srcIdx of Object.keys(bySrc)) {
    const srcDoc = await getPdflibDoc(+srcIdx);
    const copied = await outDoc.copyPages(srcDoc, bySrc[srcIdx]);   // 1回でまとめて＝共有リソースを1つに集約
    bySrc[srcIdx].forEach((pi, i) => { copiedByKey[srcIdx + ':' + pi] = copied[i]; });
  }
  for (const p of pageList) {
    const page = copiedByKey[p.srcIdx + ':' + p.pageIndex];
    if (p.rotation) {
      const current = page.getRotation().angle || 0;
      page.setRotation(PDFLib.degrees((current + p.rotation) % 360));
    }
    outDoc.addPage(page);
  }
  await recompressImages(outDoc, { dpi, jpegQuality }, null);
  const bytes = await outDoc.save({ useObjectStreams: true });
  return bytes.length;
}

// OFF時の全体見込み（要件v12）: 共有フォント等の固定分(overhead)を1回だけ数える。
// total = 全ページ×1ページ分 − (ページ数−1)×共有分。従来の「1ページ×N」の大きめバイアスを除く。
function offTotalEstimate(sampleBytes, overhead) {
  const n = pages.length;
  return Math.max(sampleBytes, Math.round(n * sampleBytes - (n - 1) * overhead));
}

// 共有オーバーヘッド(bytes)を1回だけ推定してキャッシュ（ページ構成が変わると null に戻して再計測）。
// 1ページPDFと2ページPDF（なるべく同一ソースの別ページ）のサイズ差から共有分を分離: O ≈ 2·b1 − b2。
async function estimateOverhead() {
  const nPages = pages.length;
  if (nPages < 2) return 0;                                 // 1ページなら重複問題なし
  const p1 = pages[pvSampleIdx];
  let p2 = pages.find((p, i) => i !== pvSampleIdx && p.srcIdx === p1.srcIdx); // 同一ソース優先
  if (!p2) p2 = pages.find((p, i) => i !== pvSampleIdx);
  if (!p2) return 0;
  const b1 = await realPagesBytes([p1], OVERHEAD_REF_DPI, AUTOFIT_QUALITY);
  const b2 = await realPagesBytes([p1, p2], OVERHEAD_REF_DPI, AUTOFIT_QUALITY);
  const O = 2 * b1 - b2;                                     // = b1 −（1ページ増やす正味）＝共有分の推定
  return Math.max(0, Math.min(b1, O));                      // 妥当域にクランプ（外れたら0＝従来の安全側に退避）
}
async function getOverhead() {
  if (autofitOverhead == null) autofitOverhead = await estimateOverhead();
  return autofitOverhead;
}

// サンプル1ページを指定モード・解像度で変換し、全ページ換算の概算バイト数を返す（品質は固定）
async function autofitEstimate(rasterize, dpi) {
  const p = pages[pvSampleIdx];
  const nPages = pages.length;
  if (rasterize) {                                          // 強力圧縮ON: ページ単位画像＝共有分の重複なし
    const src = sources[p.srcIdx];
    const r = await rasterizeSample(src.pdfjsDoc, p.pageIndex, p.rotation, dpi, AUTOFIT_QUALITY, false);
    return r.blob.size * nPages;
  }
  const b1 = await realPagesBytes([p], dpi, AUTOFIT_QUALITY);
  const overhead = await getOverhead();                     // 共有分を1回だけ数える補正（要件v12）
  return offTotalEstimate(b1, overhead);
}

// 目標容量 targetBytes に収める設定を段階探索する。
// 戻り値: { rasterize, dpi, est, reached }（reached=false は目標未達で最小設定を提示）
async function autofitSearch(targetBytes) {
  const cache = new Map();       // 'R:dpi' / 'N:dpi' -> 概算バイト数（同一測定の重複を防ぐ）
  const candidates = [];         // 測定した全設定（未達時に最小を選ぶ用）
  const clampDpi = (d) => Math.max(DPI_MIN, Math.min(DPI_MAX, Math.round(d)));
  const roundStep = (d) => Math.max(DPI_MIN, Math.min(DPI_MAX, Math.round(d / 10) * 10));

  async function measure(rasterize, dpi) {
    dpi = clampDpi(dpi);
    const key = (rasterize ? 'R:' : 'N:') + dpi;
    if (cache.has(key)) return cache.get(key);
    const est = await autofitEstimate(rasterize, dpi);
    autofitStep();
    cache.set(key, est);
    candidates.push({ rasterize, dpi, est });
    return est;
  }

  // 容量は解像度の約2乗で効く。2点からべき乗則で目標dpiを内挿予測する
  function predictDpi(loDpi, loEst, hiDpi, hiEst, T) {
    if (!(loEst > 0) || !(hiEst > 0) || loDpi === hiDpi) return Math.round((loDpi + hiDpi) / 2);
    const k = Math.log(hiEst / loEst) / Math.log(hiDpi / loDpi);
    if (!isFinite(k) || Math.abs(k) < 1e-3) return Math.round((loDpi + hiDpi) / 2);
    const a = loEst / Math.pow(loDpi, k);
    const dpi = Math.pow(T / a, 1 / k);
    if (!isFinite(dpi)) return Math.round((loDpi + hiDpi) / 2);
    return Math.max(loDpi, Math.min(hiDpi, dpi));
  }

  // ある段（mode, [loDpi,hiDpi]）で目標に収まる最大dpiを探す。収まらなければ null（次の段へ）
  async function fitInStage(rasterize, loDpi, hiDpi, T) {
    if (hiDpi < loDpi) return null;
    const eHi = await measure(rasterize, hiDpi);
    if (eHi <= T) return { rasterize, dpi: hiDpi, est: eHi };   // 最高画質で収まる
    if (hiDpi === loDpi) return null;
    const eLo = await measure(rasterize, loDpi);
    if (eLo > T) return null;                                    // 下限でも収まらない→次の段へ
    let dpi = roundStep(predictDpi(loDpi, eLo, hiDpi, eHi, T));
    let e = await measure(rasterize, dpi);
    if (e > T) {                                                 // 予測が上振れ→比例で1回補正
      dpi = roundStep(dpi * Math.sqrt(T / e));
      e = await measure(rasterize, dpi);
    }
    let guard = 0;                                               // まだ超過なら10dpiずつ下げる（下限手前まで・最大3回）
    while (e > T && dpi - 10 >= loDpi && guard < 3) {
      dpi = roundStep(dpi - 10);
      e = await measure(rasterize, dpi);
      guard++;
    }
    if (e > T) {                                                 // それでも超過なら段の下限を採る（eLo≤Tは確認済み）
      dpi = loDpi; e = await measure(rasterize, dpi);
      if (e > T) return null;
    }
    return { rasterize, dpi, est: e };
  }

  // ① 強力圧縮OFF: 現在の解像度を上限に、100dpiまで下げて探す（100未満は見た目に響くので使わない）
  const ceiling1 = Math.min(DPI_MAX, Math.max(settings.dpi, AUTOFIT_STAGE1_FLOOR));
  let r = await fitInStage(false, AUTOFIT_STAGE1_FLOOR, ceiling1, targetBytes);
  if (r) return { ...r, reached: true };
  // ② 強力圧縮ONへ切替: 200dpiから100dpiまで（画像化を無駄に大きくしない）
  r = await fitInStage(true, AUTOFIT_STAGE1_FLOOR, AUTOFIT_STAGE2_START, targetBytes);
  if (r) return { ...r, reached: true };
  // ③ 強力圧縮ONのまま最後の手段: 100dpi→72dpi
  r = await fitInStage(true, DPI_MIN, AUTOFIT_STAGE1_FLOOR, targetBytes);
  if (r) return { ...r, reached: true };
  // どの段でも収まらない→測定済みの中で最小の設定を提示（強力圧縮が逆に大きくなる場合の安全弁）
  let best = candidates[0];
  for (const c of candidates) if (c.est < best.est) best = c;
  return { ...best, reached: false };
}

// 提案結果を設定に反映（トグル・スライダー・警告・プレビューを同期）
function applyAutofit(res) {
  settings.rasterize = res.rasterize;
  settings.dpi = res.dpi;
  settings.jpegQuality = AUTOFIT_QUALITY;
  rasterToggle.checked = res.rasterize;   // 強力圧縮トグルUIも同期
  syncQualityUI();                        // スライダー位置・数値・chip・安全警告（renderWarnings内包）を反映
  schedulePreview('tune');                // 変換後プレビュー・容量目安を更新
}

function showAutofitResult(kind, html) {
  autofitResult.className = 'autofit-result ' + kind;
  autofitResult.innerHTML = html;   // 中身は定数＋数値のみ（ユーザー入力は数値化済み）＝XSS懸念なし
  autofitResult.hidden = false;
}

async function runAutofit() {
  if (busy || autofitRunning || !pages.length) return;
  const mb = parseFloat(targetSizeInput.value);
  if (!(mb > 0)) { showAutofitResult('fail', '目標サイズを正しく入力してください（例: 8）。'); return; }
  const targetBytes = mb * 1024 * 1024;
  const originalBytes = totalSourceBytes();
  if (targetBytes >= originalBytes) {
    showAutofitResult('ok', '元ファイルは約' + fmtSize(originalBytes) + 'です。目標（約'
      + fmtSize(targetBytes) + '）より小さいので、強く圧縮しなくても収まります。設定は変更していません。');
    return;
  }
  autofitRunning = true;
  autofitProbes = 0;
  setBusy(true);            // 探索中は設定変更・ページ編集・書き出し・並行プレビューを止める（B-2）
  autofitResult.hidden = true;
  autofitProgress.hidden = false;
  autofitBar.style.width = '5%';
  autofitText.textContent = '計算中…';
  markStage('目標サイズの自動計算');
  try {
    // 探索は目標の95%を狙う（概算の誤差で目標を超えにくくする＝「収めたい」意図を優先・要件v12）
    const res = await autofitSearch(targetBytes * AUTOFIT_MARGIN);
    applyAutofit(res);
    const modeLabel = res.rasterize
      ? '強力圧縮ON・解像度' + res.dpi + 'dpi'
      : '強力圧縮なし・解像度' + res.dpi + 'dpi';
    const pct = originalBytes ? Math.round(res.est / originalBytes * 100) : null;
    const pctStr = pct != null ? '（元の約' + pct + '%）' : '';
    if (res.reached) {
      showAutofitResult('ok',
        '<strong>' + modeLabel + '・JPEG品質75%</strong>に設定しました。圧縮後の見込みは約 '
        + fmtSize(res.est) + pctStr + '（目安）です。'
        + (res.rasterize ? '強力圧縮ONのため文字の検索・コピーはできなくなります。' : '')
        + '下のプレビューで見え方をご確認ください。');
    } else {
      showAutofitResult('fail',
        '目標の約' + fmtSize(targetBytes) + 'までは小さくできませんでした。いちばん小さくできる<strong>'
        + modeLabel + '</strong>（見込み 約' + fmtSize(res.est) + pctStr + '）に設定しました。'
        + 'さらに小さくするには、ページを分けて書き出すか、JPEG品質スライダーを手動で下げてください。');
    }
  } catch (e) {
    console.warn('目標サイズ探索に失敗:', e);
    showAutofitResult('fail', 'このPDFでは自動設定を計算できませんでした。お手数ですが、スライダーで手動調整してください。');
  } finally {
    clearStage('目標サイズの自動計算');
    autofitProgress.hidden = true;
    autofitRunning = false;
    setBusy(false);          // updateAutofitBtn/exportBtn/resetBtn の再計算＋追い描画を内包
  }
}

autofitBtn.addEventListener('click', runAutofit);
targetSizeInput.addEventListener('input', updateAutofitBtn);
targetSizeInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !autofitBtn.disabled) { e.preventDefault(); runAutofit(); }
});

/* ---- プレビューのズーム＆パン（既定＝横幅フィット・スライダーで拡大縮小・マウスドラッグでパン・左右同期） ---- */
function applyPvZoom() {
  const z = (+pvZoomSlider.value) / 100;
  pvZoomValEl.textContent = Math.round(z * 100) + '%';
  if (pvPageWidthPt > 0) {
    const w = (pvPageWidthPt * z) + 'px';
    pvOrig.style.width = w;
    pvConv.style.width = w;
    pvOverlayOrig.style.width = w;
    pvOverlayConv.style.width = w;
  }
}
// 紙の横幅を「現在の比較モードで実際に表示している枠」の幅に合わせる倍率(%)。
// 分割=左ペイン(pvOrigWrap・枠の約半分)、重ね=オーバーレイ枠(pvOverlayWrap・全幅)で基準幅が違う。
// 測れない（非表示・紙幅未確定）時は null
function fitPvZoomPct() {
  if (pvPageWidthPt <= 0) return null;
  let avail;
  if (pvMode === 'overlay') {
    const st = getComputedStyle(pvOverlayStage);     // 画像はstage（左右margin付き）内。枠幅からmarginを差し引く
    avail = pvOverlayWrap.clientWidth - parseFloat(st.marginLeft) - parseFloat(st.marginRight);
  } else {
    const cs = getComputedStyle(pvOrigWrap);         // paddingぶんを実測して差し引く（レイアウト変更に追従）
    avail = pvOrigWrap.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  }
  if (avail <= 0) return null;                        // 非表示中など＝測れない
  return Math.max(25, Math.min(400, Math.floor(avail / pvPageWidthPt * 100)));
}
// 横幅フィット倍率をスライダーへ反映して適用。適用できたら true
function applyPvFit() {
  const pct = fitPvZoomPct();
  if (pct == null) return false;
  pvZoomSlider.value = pct;
  applyPvZoom();
  return true;
}
// 既定倍率の適用: ユーザーがまだ倍率を手動操作していなければ現モードの横幅フィット、
// 手動設定済みならその倍率を尊重（画質変更・並び替え・モード切替で勝手に戻さない）
function applyPvZoomDefault() {
  if (!pvZoomUserSet && applyPvFit()) return;
  applyPvZoom();
}
pvZoomSlider.addEventListener('input', () => { pvZoomUserSet = true; applyPvZoom(); }); // 手動操作＝以降その倍率を尊重
pvFitBtn.addEventListener('click', () => { pvZoomUserSet = false; applyPvFit(); });     // 「全体を表示」＝横幅フィットに戻し自動追従を再開

// マウスのドラッグでパン（タッチはネイティブスクロールに任せる＝ページスクロールを妨げない）
function enablePanDrag(wrap) {
  let down = false, sx = 0, sy = 0, sl = 0, st = 0;
  wrap.addEventListener('pointerdown', (e) => {
    if (e.pointerType !== 'mouse') return;
    down = true; sx = e.clientX; sy = e.clientY; sl = wrap.scrollLeft; st = wrap.scrollTop;
    wrap.classList.add('grabbing');
    e.preventDefault();                                       // 画像のネイティブなドラッグ開始を抑止
    try { wrap.setPointerCapture(e.pointerId); } catch (_) {} // ペイン外まで途切れず追従＝1回で長距離パン
  });
  wrap.addEventListener('pointermove', (e) => {
    if (!down) return;
    wrap.scrollLeft = sl - (e.clientX - sx);
    wrap.scrollTop  = st - (e.clientY - sy);
  });
  const end = () => { down = false; wrap.classList.remove('grabbing'); };
  wrap.addEventListener('pointerup', end);
  wrap.addEventListener('pointercancel', end);
  // pointerleave では終了しない（ペイン外へ出ても setPointerCapture で追従させ、短く途切れないようにする）
}
enablePanDrag(pvOrigWrap);
enablePanDrag(pvConvWrap);

// 左右パンの同期（同じ場所を見比べられるように）
function linkPvScroll(from, to) {
  from.addEventListener('scroll', () => {
    if (pvSyncing) return;
    pvSyncing = true;
    to.scrollLeft = from.scrollLeft;
    to.scrollTop = from.scrollTop;
    requestAnimationFrame(() => { pvSyncing = false; });
  });
}
linkPvScroll(pvOrigWrap, pvConvWrap);
linkPvScroll(pvConvWrap, pvOrigWrap);

// プレビュー比較モード（左右並び↔スライダーオーバーレイ）
function selectPvMode(mode) {
  pvMode = mode;
  const isOverlay = mode === 'overlay';
  pvModeSplitBtn.classList.toggle('active', !isOverlay);
  pvModeOverlayBtn.classList.toggle('active', isOverlay);
  pvModeSplitBtn.setAttribute('aria-selected', String(!isOverlay));
  pvModeOverlayBtn.setAttribute('aria-selected', String(isOverlay));
  pvSplitEl.hidden = isOverlay;
  pvOverlay.hidden = !isOverlay;
  // 切替先の枠に合わせて既定フィット（分割=半幅／重ね=全幅で基準が違う。手動倍率設定時はその値を尊重）
  applyPvZoomDefault();
}
pvModeSplitBtn.addEventListener('click', () => selectPvMode('split'));
pvModeOverlayBtn.addEventListener('click', () => selectPvMode('overlay'));

// オーバーレイモード: スライダーハンドル操作（ドラッグ・キーボード）
function setHandlePct(pct) {
  pvHandlePct = Math.max(0, Math.min(100, pct));
  pvOverlayClip.style.width = pvHandlePct + '%';
  pvOverlayHandle.style.left = pvHandlePct + '%';
  pvOverlayHandle.setAttribute('aria-valuenow', String(Math.round(pvHandlePct)));
}
function pctFromClientX(clientX) {
  const r = pvOverlayStage.getBoundingClientRect();
  return ((clientX - r.left) / r.width) * 100;
}
pvOverlayHandle.addEventListener('pointerdown', (e) => {
  e.stopPropagation();
  e.preventDefault();
  try { pvOverlayHandle.setPointerCapture(e.pointerId); } catch (_) {}
  const move = (ev) => setHandlePct(pctFromClientX(ev.clientX));
  const up = () => {   // pointercancel（タッチ中断・ブラウザ割込み）でも確実に解除しリスナ蓄積を防ぐ（B-4）
    pvOverlayHandle.removeEventListener('pointermove', move);
    pvOverlayHandle.removeEventListener('pointerup', up);
    pvOverlayHandle.removeEventListener('pointercancel', up);
  };
  pvOverlayHandle.addEventListener('pointermove', move);
  pvOverlayHandle.addEventListener('pointerup', up);
  pvOverlayHandle.addEventListener('pointercancel', up);
});
pvOverlayHandle.addEventListener('keydown', (e) => {
  if (e.key === 'ArrowLeft') setHandlePct(pvHandlePct - 5);
  else if (e.key === 'ArrowRight') setHandlePct(pvHandlePct + 5);
  else if (e.key === 'Home') setHandlePct(0);
  else if (e.key === 'End') setHandlePct(100);
  else return;
  e.preventDefault();   // スライダーロールの標準キー操作（要件のa11y補強）
});
enablePanDrag(pvOverlayWrap);
setHandlePct(50);   // 初期位置

/* ============================================================
   不要情報の削除（検証済み: 方法C。参照を辿って本体を削除し trailer 参照も外す）
   ============================================================ */
function stripDocumentInfo(doc) {
  const N = PDFLib.PDFName.of;
  // 文書情報(Info辞書): trailerInfo.Info=undefined だけでは孤立オブジェクトが残るため、本体も削除する
  const infoRef = doc.context.trailerInfo.Info;
  if (infoRef) { try { doc.context.delete(infoRef); } catch (_) {} }
  doc.context.trailerInfo.Info = undefined;
  // 各ページの埋め込みサムネイル /Thumb
  for (const page of doc.getPages()) page.node.delete(N('Thumb'));
  // catalog /Metadata(XMP): copyPages経由では通常存在しないが念のため
  try { doc.catalog.delete(N('Metadata')); } catch (_) {}
}

/* ============================================================
   書き出しパイプライン（計画書3.3）
   copyPages（回転適用）→[画像再圧縮=Phase 3-2で挿入・現在は素通し]
   →不要情報削除→save({useObjectStreams:true})
   ※rasterize（強力圧縮）はPhase 3-3で別経路実装。現段階は分岐点のみ。
   ============================================================ */
async function exportPdf(opts, onProgress) {
  // 実効画質（v8）: プリセット添字ではなく settings.dpi/jpegQuality を書き出しに使う。
  // recompressImages / exportRasterized はどちらも .dpi/.jpegQuality しか読まないので、
  // この実効preset（preset相当オブジェクト）を渡すだけでスライダー微調整値が反映される。
  const eff = { dpi: opts.dpi, jpegQuality: opts.jpegQuality };

  // 強力圧縮ON: 全ページを画像化する別経路（Phase 3-3）
  if (opts.rasterize) {
    const rd = await exportRasterized(opts, onProgress);
    if (opts.stripInfo) stripDocumentInfo(rd);
    return await rd.save({ useObjectStreams: true });
  }

  const outDoc = await PDFLib.PDFDocument.create();

  // ソースごとに、必要なページを「1回のcopyPages呼び出し」でまとめて複製する。
  // ページを1枚ずつ別々にcopyPagesすると、複数ページで共有する画像・フォントが
  // 呼び出しごとに重複コピーされ、出力が元PDFより大きくなる（検証済みの落とし穴）。
  // ※現在のデータモデルでは同一(srcIdx,pageIndex)は1回しか現れない前提。
  const indicesBySrc = {};   // srcIdx -> ユニークな pageIndex の配列
  for (const p of pages) {
    if (!indicesBySrc[p.srcIdx]) indicesBySrc[p.srcIdx] = [];
    if (!indicesBySrc[p.srcIdx].includes(p.pageIndex)) indicesBySrc[p.srcIdx].push(p.pageIndex);
  }
  const copiedByKey = {};    // 'srcIdx:pageIndex' -> 複製済みPDFPage
  for (const srcIdx of Object.keys(indicesBySrc)) {
    const idxList = indicesBySrc[srcIdx];
    const srcDoc = await PDFLib.PDFDocument.load(sources[srcIdx].bytes);
    const copied = await outDoc.copyPages(srcDoc, idxList);   // 1回でまとめて＝共有リソースは1つに集約
    idxList.forEach((pi, i) => { copiedByKey[srcIdx + ':' + pi] = copied[i]; });
  }

  // 表示順に addPage（回転を適用）
  for (const p of pages) {
    const page = copiedByKey[p.srcIdx + ':' + p.pageIndex];
    if (p.rotation) {
      const current = page.getRotation().angle || 0;
      page.setRotation(PDFLib.degrees((current + p.rotation) % 360));
    }
    outDoc.addPage(page);
  }

  // 画像の再圧縮（Phase 3-2）。rasterize時は上で早期returnするためここは通常経路のみ。
  // v8: プリセット添字ではなく実効値(eff)を渡す＝スライダー微調整の解像度/JPEG品質を反映
  await recompressImages(outDoc, eff, onProgress);
  if (opts.stripInfo) stripDocumentInfo(outDoc);
  const bytes = await outDoc.save({ useObjectStreams: true }); // 構造圧縮（常時実施・要件§7.1）
  return bytes;
}

// リンク保持の許可スキーム（http/https/mailto のみ）。javascript:/data:/file: 等の
// 悪性リンクを出力PDFに伝播させない（要件§9の安全側。スキーム前後の空白・大小文字は無視）。
function isSafeLinkUrl(url) {
  return typeof url === 'string' && /^\s*(https?|mailto):/i.test(url);
}

/* 画像化したページに /Link(URI) 注釈を貼り直す（URL・メールをクリック可能に保持）。
   links = [{ url, rect:[x1,y1,x2,y2] }]（rectはpdf-lib座標＝左下原点・pt）。
   context.obj は文字列をPDF名に変換するため、URI値だけは PDFString.of で明示する。 */
function addUriLinks(doc, page, links) {
  const N = PDFLib.PDFName.of;
  const ctx = doc.context;
  const existing = page.node.get(N('Annots'));
  const annots = existing instanceof PDFLib.PDFArray ? existing : ctx.obj([]);
  for (const { url, rect } of links) {
    const dict = ctx.obj({
      Type: 'Annot', Subtype: 'Link',
      Rect: rect,
      Border: [0, 0, 0],                                        // 枠線を出さない
      A: { Type: 'Action', S: 'URI', URI: PDFLib.PDFString.of(url) },
    });
    annots.push(ctx.register(dict));
  }
  page.node.set(N('Annots'), annots);
}

/* ============================================================
   強力圧縮: ページ丸ごと画像化（Phase 3-3。copyPages経路を使わない独立経路・計画書5章）
   - pdf.jsで各ページを描画→JPEG化→元の紙寸法で1枚画像として配置
   - 回転はviewportに焼き込むため出力ページに setRotation はかけない（二重回転防止）
   - 白背景を敷いて透過部分の黒潰れを防ぐ（最重要）
   - 1ページずつ逐次処理・即時解放（要件§12）。描画失敗は元のまま複製して継続（要件§9）
   - opts.keepLinks時は元PDFの埋め込みリンク(URI)を同じ位置に貼り直す
   ============================================================ */
async function exportRasterized(opts, onProgress) {
  const preset = { dpi: opts.dpi, jpegQuality: opts.jpegQuality }; // v8: 実効値（スライダー微調整を反映）
  const out = await PDFLib.PDFDocument.create();
  const total = pages.length;
  let done = 0;
  for (const p of pages) {
    const src = sources[p.srcIdx];
    try {
      // dpi・回転・白背景・面積クランプは共通ヘルパーに集約（元PDFの回転＋ユーザー回転を焼き込む）
      const { blob, page, base } = await renderPageToBlob(src.pdfjsDoc, p.pageIndex, {
        rotation: p.rotation, dpi: preset.dpi, whiteBg: true,
        type: 'image/jpeg', quality: preset.jpegQuality,
      });
      const jpg = await out.embedJpg(new Uint8Array(await blob.arrayBuffer()));
      const newPage = out.addPage([base.width, base.height]);       // 紙寸法は元ページ（回転込み）を維持
      newPage.drawImage(jpg, { x: 0, y: 0, width: base.width, height: base.height });
      // 埋め込みリンク（URL・メール）を保持（設定でONのときだけ）。失敗しても画像化ページ自体は壊さない
      if (opts.keepLinks) {
        try {
          const annots = await page.getAnnotations({ intent: 'display' });
          const links = [];
          for (const a of annots) {
            if (a.subtype !== 'Link' || !a.url) continue;           // 外部URI/mailtoのみ。内部リンク(dest)は対象外
            if (!isSafeLinkUrl(a.url)) continue;                    // http/https/mailto以外（javascript:等）は保持しない
            const [vx1, vy1, vx2, vy2] = base.convertToViewportRectangle(a.rect); // 左上原点(pt)へ変換（回転込み）
            const x1 = Math.min(vx1, vx2), x2 = Math.max(vx1, vx2);
            const yTop = Math.min(vy1, vy2), yBot = Math.max(vy1, vy2);
            links.push({ url: a.url, rect: [x1, base.height - yBot, x2, base.height - yTop] }); // 左下原点へy反転
          }
          if (links.length) addUriLinks(out, newPage, links);
        } catch (e) { console.warn('リンク保持スキップ:', e); }
      }
    } catch (e) {
      // 描画失敗ページは元のまま複製して継続（要件§9）
      console.warn('ページ画像化スキップ（元のまま複製）:', e);
      const fb = await PDFLib.PDFDocument.load(src.bytes.slice());
      const [copied] = await out.copyPages(fb, [p.pageIndex]);
      if (p.rotation) copied.setRotation(PDFLib.degrees(((copied.getRotation().angle || 0) + p.rotation) % 360));
      out.addPage(copied);
    }
    if (onProgress) onProgress(++done, total);
  }
  return out;
}

/* ============================================================
   画像の再圧縮（Phase 3-2。DCTDecode=JPEGのみ。透過・非DCTはスキップ・要件§7.2）
   ============================================================ */
// JPEG(DCTDecode)の生バイトから色成分数を返す（1=グレー/3=RGB系/4=CMYK系）。判定不能・非JPEGは0。
// createImageBitmapはCMYK(4)を正しく扱えない（色反転）ため、1/3のときだけブラウザデコードに使う。
function jpegComponentCount(bytes) {
  if (!bytes || bytes.length < 4 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) return 0;
  let i = 2;
  const n = bytes.length;
  while (i + 1 < n) {
    if (bytes[i] !== 0xFF) { i++; continue; }          // マーカー先頭(0xFF)まで進む
    let m = bytes[i + 1];
    while (m === 0xFF && i + 1 < n) { i++; m = bytes[i + 1]; } // 連続する0xFF(フィル)を読み飛ばす
    // 長さを持たない単独マーカー: SOI(D8)/EOI(D9)/TEM(01)/RSTn(D0-D7)
    if (m === 0xD8 || m === 0xD9 || m === 0x01 || (m >= 0xD0 && m <= 0xD7)) { i += 2; continue; }
    if (i + 3 >= n) break;
    const len = (bytes[i + 2] << 8) | bytes[i + 3];
    // SOFマーカー(C0-CF)。ただしC4=DHT/C8=JPG/CC=DACは除く
    if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC) {
      // セグメント: FF Cn | 長さ(2) | 精度(1) | 高さ(2) | 幅(2) | 成分数(1)
      const idx = i + 9;
      return idx < n ? bytes[idx] : 0;
    }
    i += 2 + len;
  }
  return 0;
}

function isPureDct(filter) {
  const N = PDFLib.PDFName.of;
  if (filter === N('DCTDecode')) return true;   // PDFName.of は同一インスタンスを返すため === で可
  return filter instanceof PDFLib.PDFArray
      && filter.size() === 1 && filter.get(0) === N('DCTDecode');
}

/* ============================================================
   画像の実配置測定（B方式・設計書2026-07-07）
   出力docのコンテンツストリームを解析し、画像XObjectごとに
   「実際に描かれる最大寸法（pt）」を Map<ref.tag, {maxWpt,maxHpt}> で返す。
   - q/Q/cm でCTMを追跡し、Do で画像/フォームを解決
   - Form XObject は /Matrix を掛けて再帰（深さ8・循環ガード）
   - 文字列・16進・辞書・配列・コメント・インライン画像(BI..ID..EI)は安全に読み飛ばす
   - 失敗はページ/Do単位で握りつぶす（未測定→呼び出し側が安全網2へ）
   ============================================================ */
function matMul(m, n) { // PDFの行ベクトル規約: mを先に適用してからn
  return [
    m[0] * n[0] + m[1] * n[2],
    m[0] * n[1] + m[1] * n[3],
    m[2] * n[0] + m[3] * n[2],
    m[2] * n[1] + m[3] * n[3],
    m[4] * n[0] + m[5] * n[2] + n[4],
    m[4] * n[1] + m[5] * n[3] + n[5],
  ];
}

function decodeContentBytes(stream) {
  if (stream instanceof PDFLib.PDFRawStream) {
    return PDFLib.decodePDFRawStream(stream).decode(); // Flate等を展開したUint8Array
  }
  return stream.getContents(); // 未保存のPDFContentStream等（非圧縮）
}

function pageContentBytes(node, ctx) {
  const N = PDFLib.PDFName.of;
  let contents = node.get(N('Contents'));
  if (contents instanceof PDFLib.PDFRef) contents = ctx.lookup(contents);
  if (!contents) return new Uint8Array(0);
  const streams = [];
  if (contents instanceof PDFLib.PDFArray) {
    for (let i = 0; i < contents.size(); i++) {
      const s = contents.lookup(i);
      if (s) streams.push(s);
    }
  } else {
    streams.push(contents);
  }
  const parts = streams.map(decodeContentBytes);
  const total = parts.reduce((sum, p) => sum + p.length + 1, 0);
  const buf = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { buf.set(p, off); off += p.length; buf[off++] = 0x20; } // 境界に空白
  return buf;
}

function pageResourcesDict(node, ctx) {
  if (typeof node.Resources === 'function') {
    const r = node.Resources();
    if (r) return r;
  }
  const raw = node.get(PDFLib.PDFName.of('Resources'));
  return raw ? ctx.lookup(raw) : undefined;
}

function bytesToAscii(bytes, s, e) {
  let r = '';
  for (let i = s; i < e; i++) r += String.fromCharCode(bytes[i]);
  return r;
}

function* contentTokens(bytes) {
  const n = bytes.length;
  const isWS = c => c === 0x20 || c === 0x0a || c === 0x0d || c === 0x09 || c === 0x0c || c === 0x00;
  const isDelim = c => c === 0x28 || c === 0x29 || c === 0x3c || c === 0x3e ||
                       c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d ||
                       c === 0x2f || c === 0x25;
  let i = 0;
  while (i < n) {
    const c = bytes[i];
    if (isWS(c)) { i++; continue; }
    if (c === 0x25) {                       // % コメント → 行末まで
      while (i < n && bytes[i] !== 0x0a && bytes[i] !== 0x0d) i++;
      continue;
    }
    if (c === 0x28) {                       // (文字列): \エスケープ・入れ子対応で読み飛ばし
      i++; let depth = 1;
      while (i < n && depth > 0) {
        const b = bytes[i++];
        if (b === 0x5c) i++;
        else if (b === 0x28) depth++;
        else if (b === 0x29) depth--;
      }
      yield { t: 'other' };
      continue;
    }
    if (c === 0x3c) {
      if (bytes[i + 1] === 0x3c) { i += 2; yield { t: 'other' }; continue; } // <<
      i++;                                  // <16進文字列>
      while (i < n && bytes[i] !== 0x3e) i++;
      i++; yield { t: 'other' }; continue;
    }
    if (c === 0x3e) {                       // >>（および迷子の>）
      i += (bytes[i + 1] === 0x3e) ? 2 : 1;
      yield { t: 'other' }; continue;
    }
    if (c === 0x5b || c === 0x5d || c === 0x7b || c === 0x7d || c === 0x29) {
      i++; yield { t: 'other' }; continue;
    }
    if (c === 0x2f) {                       // /名前
      i++; const s0 = i;
      while (i < n && !isWS(bytes[i]) && !isDelim(bytes[i])) i++;
      yield { t: 'name', v: bytesToAscii(bytes, s0, i) };
      continue;
    }
    const s0 = i;                           // 数値 or 演算子
    while (i < n && !isWS(bytes[i]) && !isDelim(bytes[i])) i++;
    const word = bytesToAscii(bytes, s0, i);
    if (word === 'ID') {                    // インライン画像本体: 空白+EI(+空白or終端) まで読み飛ばし
      i++;
      while (i < n) {
        if (bytes[i] === 0x45 && bytes[i + 1] === 0x49 &&
            isWS(bytes[i - 1]) &&
            (i + 2 >= n || isWS(bytes[i + 2]) || isDelim(bytes[i + 2]))) { i += 2; break; }
        i++;
      }
      continue;
    }
    const num = parseFloat(word);
    if (!isNaN(num) && /^[+\-.0-9]/.test(word)) yield { t: 'num', v: num };
    else yield { t: 'op', v: word };
  }
}

function walkContent(bytes, resources, ctx, ctmIn, out, formStack, depth) {
  if (depth > 8) return;                    // 再帰上限（異常な入れ子の保険）
  let ctm = ctmIn;
  const gsStack = [];
  let operands = [];
  for (const tok of contentTokens(bytes)) {
    if (tok.t === 'op') {
      const op = tok.v;
      if (op === 'q') gsStack.push(ctm.slice());
      else if (op === 'Q') { if (gsStack.length) ctm = gsStack.pop(); }
      else if (op === 'cm' && operands.length >= 6) {
        const m = [];
        for (let k = operands.length - 6; k < operands.length; k++) {
          m.push(operands[k].t === 'num' ? operands[k].v : 0);
        }
        ctm = matMul(m, ctm);
      } else if (op === 'Do' && operands.length >= 1) {
        const nameTok = operands[operands.length - 1];
        if (nameTok.t === 'name') resolveDo(nameTok.v, resources, ctx, ctm, out, formStack, depth);
      }
      operands = [];
    } else {
      operands.push(tok);
      if (operands.length > 64) operands = operands.slice(-16); // 巨大配列等での肥大防止
    }
  }
}

function resolveDo(name, resources, ctx, ctm, out, formStack, depth) {
  try {
    if (!resources) return;
    const N = PDFLib.PDFName.of;
    const xobjs = resources.lookup(N('XObject'));
    if (!(xobjs instanceof PDFLib.PDFDict)) return;
    const ref = xobjs.get(N(name));                    // tag用（通常は間接参照）
    const stream = xobjs.lookup(N(name));              // 実体
    if (!stream || !stream.dict) return;
    const subtype = stream.dict.get(N('Subtype'));
    if (subtype === N('Image')) {
      if (!(ref instanceof PDFLib.PDFRef)) return;     // 直埋め込みは対象外→安全網2
      const w = Math.hypot(ctm[0], ctm[1]);            // 画像は単位正方形→CTMで実寸(pt)
      const h = Math.hypot(ctm[2], ctm[3]);
      const cur = out.get(ref.tag) || { maxWpt: 0, maxHpt: 0 };
      cur.maxWpt = Math.max(cur.maxWpt, w);
      cur.maxHpt = Math.max(cur.maxHpt, h);
      out.set(ref.tag, cur);
    } else if (subtype === N('Form')) {
      const key = (ref instanceof PDFLib.PDFRef) ? ref.tag : null;
      if (key && formStack.has(key)) return;           // 循環参照ガード
      if (key) formStack.add(key);
      try {
        let inner = ctm;
        const mtx = stream.dict.lookup(N('Matrix'));
        if (mtx instanceof PDFLib.PDFArray && mtx.size() === 6) {
          const m = [];
          for (let k = 0; k < 6; k++) m.push(mtx.lookup(k).asNumber());
          inner = matMul(m, ctm);
        }
        const fres = stream.dict.lookup(N('Resources')) || resources; // 無ければ親を継承
        walkContent(decodeContentBytes(stream), fres, ctx, inner, out, formStack, depth + 1);
      } finally {
        if (key) formStack.delete(key);
      }
    }
  } catch (e) { /* 個別Doの失敗は無視（未測定→安全網2） */ }
}

function measureImagePlacements(doc) {
  const out = new Map();
  for (const page of doc.getPages()) {
    try {
      const bytes = pageContentBytes(page.node, doc.context);
      const res = pageResourcesDict(page.node, doc.context);
      walkContent(bytes, res, doc.context, [1, 0, 0, 1, 0, 0], out, new Set(), 0);
    } catch (e) {
      console.warn('配置測定スキップ（ページ単位）:', e);
    }
  }
  return out;
}

function collectImageTargets(doc) {
  const N = PDFLib.PDFName.of;
  const targets = [];
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFLib.PDFRawStream)) continue;
    const d = obj.dict;
    if (d.get(N('Subtype')) !== N('Image')) continue;
    if (d.has(N('SMask')) || d.has(N('Mask'))) continue;           // 透過保護: 無条件スキップ
    if (d.get(N('ImageMask')) === PDFLib.PDFBool.True) continue;   // ステンシルマスクは対象外
    if (!isPureDct(d.get(N('Filter')))) continue;                  // v1はDCTDecodeのみ
    targets.push([ref, obj]);
  }
  return targets;
}

// 実配置(B方式)＋Canvas面積クランプから、出力スケール(≤1)を求める。RGB経路とCMYK経路で共有。
function neededScale(ref, w, h, placements, docMaxPageLongPt, dpi) {
  const p = placements.get(ref.tag);
  let scale;
  if (p && (p.maxWpt > 0 || p.maxHpt > 0)) {          // 実配置寸法(pt)→必要px
    const needW = p.maxWpt / 72 * dpi;
    const needH = p.maxHpt / 72 * dpi;
    scale = Math.min(1, Math.max(needW / w, needH / h));
  } else {                                            // 配置不明: 大きめに残す安全側
    const needLong = docMaxPageLongPt / 72 * dpi;
    scale = Math.min(1, needLong / Math.max(w, h));
  }
  return clampCanvasScale(scale, w, h);
}

// グレー/RGBのJPEG＝ブラウザで安全にデコードできる。従来どおり createImageBitmap で再圧縮。
async function recompressRgbImage(doc, ref, stream, orig, placements, docMaxPageLongPt, preset) {
  let bmp = null, canvas = null;
  try {
    bmp = await createImageBitmap(new Blob([orig], { type: 'image/jpeg' }));
    const scale = neededScale(ref, bmp.width, bmp.height, placements, docMaxPageLongPt, preset.dpi);
    const w = Math.max(1, Math.round(bmp.width * scale));
    const h = Math.max(1, Math.round(bmp.height * scale));
    canvas = document.createElement('canvas');
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h);   // JPEGは透過なし。下地を白に
    ctx.drawImage(bmp, 0, 0, w, h);
    const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', preset.jpegQuality));
    const next = new Uint8Array(await blob.arrayBuffer());
    if (next.length < orig.length) {                     // 縮まなければ元のまま
      const newStream = doc.context.stream(next, {
        Type: 'XObject', Subtype: 'Image',
        Width: w, Height: h,
        ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'DCTDecode',
      });
      doc.context.assign(ref, newStream);
    }
  } catch (e) {
    console.warn('画像再圧縮スキップ:', e);
  } finally {
    if (bmp) bmp.close();
    if (canvas) { canvas.width = 0; canvas.height = 0; }
  }
}

// CMYK等（ブラウザが正しくデコードできない）JPEG群を、原本の色指定(/Decode)を完全一致させた
// 1つの小PDFに集約し、pdf.jsで一度だけ正しくRGB描画してから再圧縮する。
// 「原本と同じ入力を、原本プレビューと同じエンジン(pdf.js)に渡す」ので色が必ず一致する。
async function recompressCmykViaPdfjs(doc, cmykTargets, placements, docMaxPageLongPt, dpi, jpegQuality, tick) {
  if (!cmykTargets.length) return;
  const N = PDFLib.PDFName.of;
  const mini = await PDFLib.PDFDocument.create();
  const meta = [];   // {ref, origLen, pageNum, imgRef, decodeNums}
  for (const [ref, stream] of cmykTargets) {
    try {
      const orig = stream.getContents();
      const nativeW = stream.dict.lookup(N('Width')).asNumber();
      const nativeH = stream.dict.lookup(N('Height')).asNumber();
      const scale = neededScale(ref, nativeW, nativeH, placements, docMaxPageLongPt, dpi);
      const w = Math.max(1, Math.round(nativeW * scale));   // 出力(縮小後)サイズ＝ページ寸法にする
      const h = Math.max(1, Math.round(nativeH * scale));   // →巨大ページを作らずに済む
      // 元画像の色反転指定(/Decode)を控える。embedJpgはAdobe系CMYKに勝手に[1 0 1 0…]を付けるため、
      // あとで「元と完全一致」させる（無ければ削除）＝二重反転（色化け）を防ぐ。
      const srcDecode = stream.dict.lookup(N('Decode'));
      let decodeNums = null;
      if (srcDecode && typeof srcDecode.size === 'function') {
        decodeNums = [];
        for (let k = 0; k < srcDecode.size(); k++) decodeNums.push(srcDecode.get(k).asNumber());
      }
      const img = await mini.embedJpg(orig);                // 生バイトはそのまま。W/H/BPC/CMYKを設定
      const page = mini.addPage([w, h]);
      page.drawImage(img, { x: 0, y: 0, width: w, height: h });
      meta.push({ ref, origLen: orig.length, pageNum: mini.getPageCount(), imgRef: img.ref, decodeNums });
    } catch (e) {
      console.warn('CMYK画像の準備スキップ:', e);
      tick();   // 準備失敗も進捗を進める（元のまま＝色は正しい）
    }
  }
  if (!meta.length) return;
  // embedJpgは画像ストリームを遅延登録する。flushで確定させてから /Decode を元と一致させる（重要：色反転防止）
  let pdfjsDoc;
  try {
    await mini.flush();
    for (const m of meta) {
      const emb = mini.context.lookup(m.imgRef);
      if (!emb || !emb.dict) continue;
      if (m.decodeNums) emb.dict.set(N('Decode'), mini.context.obj(m.decodeNums)); // 元と同じ反転指定に合わせる
      else emb.dict.delete(N('Decode'));                                           // 元は無し→embedJpgが付けた[1 0 1 0…]を除去
    }
    const miniBytes = await mini.save({ useObjectStreams: true });
    pdfjsDoc = await pdfjsLib.getDocument({ data: miniBytes.slice(), isEvalSupported: false }).promise; // §12: 複製を渡す＋CVE-2024-4367緩和
  } catch (e) {
    // 一括処理(flush/save/getDocument)の失敗は当該CMYK群を元のまま残し、書き出し全体は続行（要件§9）
    console.warn('CMYK一括処理スキップ（元のまま）:', e);
    for (const m of meta) tick();   // どのCMYK画像も未処理→進捗だけ進める
    return;
  }
  try {
    for (const m of meta) {
      try {
        // ページ寸法＝出力寸法（neededScaleで事前クランプ済み）なのでscale=1・白背景でCMYK→RGB化
        const { blob, width, height } = await renderPageToBlob(pdfjsDoc, m.pageNum - 1, {
          whiteBg: true, type: 'image/jpeg', quality: jpegQuality,
        });
        const next = new Uint8Array(await blob.arrayBuffer());
        if (next.length < m.origLen) {                    // 縮まなければ元のまま
          const newStream = doc.context.stream(next, {
            Type: 'XObject', Subtype: 'Image',
            Width: width, Height: height,
            ColorSpace: 'DeviceRGB', BitsPerComponent: 8, Filter: 'DCTDecode',
          });
          doc.context.assign(m.ref, newStream);
        }
      } catch (e) {
        console.warn('CMYK画像の再圧縮スキップ:', e);
      } finally {
        tick();
      }
    }
  } finally {
    pdfjsDoc.destroy();
  }
}

async function recompressImages(doc, preset, onProgress) {
  const targets = collectImageTargets(doc);
  if (!targets.length) { if (onProgress) onProgress(0, 0); return; }   // 画像なし→仕上げ表示へ（C-2）
  const placements = measureImagePlacements(doc);                  // 安全網1: 実配置(B方式)
  let docMaxPageLongPt = 0;                                        // 安全網2: 最大ページ基準
  for (const pg of doc.getPages()) {
    const s = pg.getSize();
    docMaxPageLongPt = Math.max(docMaxPageLongPt, s.width, s.height);
  }
  if (!docMaxPageLongPt) docMaxPageLongPt = A4_LONG_PT;            // 保険（A4長辺pt）
  const total = targets.length;
  let done = 0;
  const tick = () => { if (onProgress) onProgress(++done, total); };
  // 色数で仕分け: グレー(1)/RGB(3)=ブラウザで安全→従来の速い経路。それ以外(CMYK等)→pdf.js経路（正しい色）
  const cmykTargets = [];
  for (const [ref, stream] of targets) {
    const orig = stream.getContents();
    const comps = jpegComponentCount(orig);
    if (comps === 1 || comps === 3) {
      await recompressRgbImage(doc, ref, stream, orig, placements, docMaxPageLongPt, preset);
      tick();
    } else {
      cmykTargets.push([ref, stream]);                             // まとめて後段でpdf.js処理
    }
  }
  await recompressCmykViaPdfjs(doc, cmykTargets, placements, docMaxPageLongPt, preset.dpi, preset.jpegQuality, tick);
}

/* ============================================================
   発行版=編集ロック（要件§7.6・Phase 4.5）
   - 書き出し済みバイト列への後処理として qpdf-wasm で AES-256 暗号化する
   - オーナーパスワードはランダム生成し、ユーザーに見せない・どこにも保存しない
   - 閲覧パスワードなし（誰でも開ける）。許可は 編集不可・印刷可・内容コピー可
   - lib/qpdf.js（ローダー）と lib/qpdf.wasm.js（wasmのbase64）はトグルONで
     書き出す時に初めて読み込む（約1.8MB。使わない人に負担をかけない）。
     .wasm を直接 fetch しないのは file:// でブロックされるため（pdf.jsのworkerと同じ事情）
   ============================================================ */
let qpdfPromise = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error('スクリプトを読み込めませんでした: ' + src));
    document.head.appendChild(s);
  });
}

function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function randomOwnerPassword() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const buf = new Uint8Array(32);
  crypto.getRandomValues(buf);
  let s = '';
  for (const b of buf) s += chars[b % chars.length];
  return s;
}

async function getQpdf() {
  if (!qpdfPromise) {
    qpdfPromise = (async () => {
      await loadScript('lib/qpdf.js');       // グローバル Module（Emscriptenファクトリ）を定義
      await loadScript('lib/qpdf.wasm.js');  // グローバル QPDF_WASM_BASE64 を定義
      // このビルドは wasmBinary 非対応（locateFile のみ）。base64→Blob のオブジェクトURLを
      // 渡すことで、file:// ページでも fetch 可能な形で wasm を供給する
      const wasmUrl = URL.createObjectURL(
        new Blob([base64ToBytes(QPDF_WASM_BASE64)], { type: 'application/wasm' }));
      try {
        return await Module({
          locateFile: () => wasmUrl,
          print: () => {}, printErr: () => {},
        });
      } finally {
        URL.revokeObjectURL(wasmUrl);
      }
    })().catch(e => { qpdfPromise = null; throw e; }); // 失敗を固定化せず次回の書き出しで再試行できるようにする
  }
  return qpdfPromise;
}

async function lockPdf(bytes) {
  const qpdf = await getQpdf();
  const pw = randomOwnerPassword();
  qpdf.FS.writeFile('/in.pdf', bytes);
  try {
    // qpdf --encrypt <user=なし> <owner> 256 --modify=none --print=full --extract=y -- in out
    const code = qpdf.callMain(['--encrypt', '', pw, '256',
      '--modify=none', '--print=full', '--extract=y', '--', '/in.pdf', '/out.pdf']);
    if (code !== 0) throw new Error('qpdf exit code ' + code);
    return qpdf.FS.readFile('/out.pdf');
  } finally {
    try { qpdf.FS.unlink('/in.pdf'); } catch (_) {}
    try { qpdf.FS.unlink('/out.pdf'); } catch (_) {}
  }
}

exportBtn.addEventListener('click', async () => {
  if (busy || !pages.length) return;
  // 書き出し中のトグル・スライダー操作が途中から混入しないよう設定を確定させる（B-1）。
  // settings はフラットなプリミティブのみなのでシャローコピーで完全
  const opts = { ...settings };
  setBusy(true);            // 設定フォーム・ページ編集・並行プレビューを止める（B-2）
  results.hidden = true;
  // 初期は不定状態（画像枚数が確定してから recompressImages が「n/m枚処理中」に更新する）
  progressWrap.hidden = false;
  progressWrap.classList.remove('error');   // 前回の失敗表示をクリア（再試行時・C-1）
  progressBar.style.width = '8%';
  progressText.textContent = '書き出し中…';
  markStage('書き出し');
  try {
    const origTotal = totalSourceBytes();
    let bytes = await exportPdf(opts, (d, t) => showProgress(d, t));
    // 発行版=編集ロック（要件§7.6）。失敗しても書き出し自体は成立させ、結果表示で正直に伝える
    let lockState = null; // null=OFF / 'locked'=ロック済み / 'failed'=かけられず通常のまま
    if (opts.lock) {
      progressWrap.hidden = false;
      progressText.textContent = '編集ロックをかけています…';
      markStage('編集ロック');   // 書き出しの痕跡を上書き（この時点まで書き出しは成功）
      try {
        bytes = await lockPdf(bytes);
        lockState = 'locked';
      } catch (e) {
        console.error('編集ロック失敗:', e);
        lockState = 'failed';
      }
    }
    finishProgress();
    lastExport = { bytes, name: defaultOutName() };
    showResults(origTotal, bytes.length, lockState);
  } catch (err) {
    console.error('書き出し失敗:', err);
    // alert ではなく書き出しボタン直下のインライン表示に統一（C-1）
    progressWrap.hidden = false;
    progressWrap.classList.add('error');
    progressBar.style.width = '0%';
    progressText.textContent = '書き出しに失敗しました。ページ構成を確認してください。';
  } finally {
    clearStage('書き出し'); clearStage('編集ロック');   // どちらの段階で終わっても消す
    setBusy(false);          // 成功・失敗いずれでも操作を復帰
  }
});

function showProgress(done, total) {
  progressWrap.hidden = false;
  if (!total) {   // 圧縮対象の画像が無いPDF（テキストのみ等）。8%で止まって見えないよう仕上げ表示にする（C-2）
    progressBar.style.width = '80%';
    progressText.textContent = '仕上げ中…';
    return;
  }
  const pct = Math.round(done / total * 100);
  progressBar.style.width = pct + '%';
  progressText.textContent = done + '/' + total + '枚処理中';
}
function finishProgress() {
  progressBar.style.width = '100%';
  progressText.textContent = '完了';
}
function hideProgress() {
  progressWrap.hidden = true;
  progressWrap.classList.remove('error');
  progressBar.style.width = '0%';
  progressText.textContent = '';
}

function defaultOutName() {
  const live = sources.find(s => !s.freed);   // 全ページ削除されたファイル名は使わない（A-1）
  const first = live ? live.name : 'output';
  return first.replace(/\.pdf$/i, '') + '_編集済み';
}

function showResults(orig, out, lockState) {
  resultSize.textContent = '元 ' + fmtSize(orig) + '  →  出力 ' + fmtSize(out);
  const pct = orig > 0 ? (1 - out / orig) * 100 : 0;
  if (pct >= 1) {
    resultReduce.innerHTML = '<span class="result-reduce">約' + Math.round(pct) + '% 小さくなりました</span>';
  } else if (pct >= -2) {
    resultReduce.textContent = 'サイズはほぼ変わりませんでした';
  } else {
    resultReduce.textContent = '元より大きくなりました（この設定では小さくなりませんでした）';
  }
  // 発行版の結果表示（成功・失敗とも正直に伝える。要件§7.6）
  if (lockState === 'locked') {
    lockNote.className = 'lock-note ok';
    lockNote.textContent = '編集ロック済み（発行版）で書き出しました。このファイルはこのツールでも再編集できません。元の編集用PDFを別に保管してください';
    lockNote.hidden = false;
  } else if (lockState === 'failed') {
    lockNote.className = 'lock-note fail';
    lockNote.textContent = '編集ロックをかけられなかったため、通常のPDF（ロックなし）として書き出しました。配布前にご注意ください';
    lockNote.hidden = false;
  } else {
    lockNote.hidden = true;
  }
  filenameInput.value = lastExport.name;
  // プレビューは折りたたみ・未生成に戻す
  clearPreviewGrid();
  previewGrid.hidden = true;
  delete previewGrid.dataset.rendered;
  previewToggle.setAttribute('aria-expanded', 'false');
  previewToggle.querySelector('.pv-label').textContent = '圧縮後のプレビューを見る';

  results.hidden = false;
  results.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

downloadFinalBtn.addEventListener('click', () => {
  if (!lastExport) return;
  let name = (filenameInput.value || defaultOutName()).trim();
  // 制御文字・パス区切りを除去（ダウンロード名の安全化）。拡張子は下で必ず付け直す
  name = name.replace(/[\x00-\x1f\x7f/\\]/g, '').trim() || defaultOutName();
  name = name.replace(/\.pdf$/i, '') + '.pdf';
  const blob = new Blob([lastExport.bytes], { type: 'application/pdf' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  // 即時revokeは一部ブラウザで大容量DLが取り消される既知の競合があるため遅延解放（C-3）
  setTimeout(() => URL.revokeObjectURL(url), 60000);
});

// 書き出し後プレビュー（要件§7.4）。出力bytesは slice() で pdf.js へ（要件§12）
let previewRendering = false;   // 連打で renderPreview が二重起動しないためのガード（B-3）
previewToggle.addEventListener('click', async () => {
  const expanded = previewToggle.getAttribute('aria-expanded') === 'true';
  if (expanded) {
    previewGrid.hidden = true;
    previewToggle.setAttribute('aria-expanded', 'false');
    previewToggle.querySelector('.pv-label').textContent = '圧縮後のプレビューを見る';
    return;
  }
  previewToggle.setAttribute('aria-expanded', 'true');
  previewToggle.querySelector('.pv-label').textContent = 'プレビューを隠す';
  previewGrid.hidden = false;
  if (!previewGrid.dataset.rendered && lastExport && !previewRendering) {
    previewRendering = true;
    try {
      await renderPreview(lastExport.bytes);
      previewGrid.dataset.rendered = '1';
    } finally { previewRendering = false; }
  }
});

// 書き出し後プレビューを空にする（サムネイル画像のobjectURLを解放してから消す）
function clearPreviewGrid(html) {
  previewGrid.querySelectorAll('img').forEach(im => {
    if (im.src.startsWith('blob:')) URL.revokeObjectURL(im.src);
  });
  previewGrid.innerHTML = html || '';
}

async function renderPreview(bytes) {
  clearPreviewGrid('<div class="preview-loading">プレビューを作成中…</div>');
  let doc = null;
  try {
    doc = await pdfjsLib.getDocument({ data: bytes.slice(), isEvalSupported: false }).promise; // slice必須＋CVE-2024-4367緩和
    clearPreviewGrid();
    for (let i = 0; i < doc.numPages; i++) {
      const url = await renderPdfThumb(doc, i, THUMB_SCALE);
      const cell = document.createElement('div');
      cell.className = 'preview-cell';
      cell.innerHTML = '<img src="' + url + '" alt=""><span class="preview-num">' + (i + 1) + '</span>';
      previewGrid.appendChild(cell);
    }
  } catch (e) {
    console.warn('プレビュー生成失敗:', e);
    clearPreviewGrid('<div class="preview-loading">プレビューを表示できませんでした</div>');
  } finally {
    if (doc && doc.destroy) doc.destroy();   // 途中で例外が出てもドキュメントを破棄（A-3）
  }
}

// ページ構成が変わったら前回の書き出し結果は無効化する
function invalidateExport() {
  lastExport = null;
  if (results) results.hidden = true;
  hideProgress();   // 前回の失敗/完了表示を消す（ページ構成を変えたら無効。busy中はガードで呼ばれない・C-1）
  // ページ構成・容量が変わると自動設定の概算は古くなるため、提案メッセージを消し、共有分の推定も破棄
  if (autofitResult) autofitResult.hidden = true;
  autofitOverhead = null;
}

function fmtSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1024 / 1024).toFixed(1) + ' MB';
}

/* ============================================================
   リセット（要件§5）
   ============================================================ */
resetBtn.addEventListener('click', () => {
  if (busy || drag) return;   // 実行中はリセットさせない（disabledと二重防御・B-2）
  // pdf.jsドキュメントを解放してから捨てる（従来は destroy せず破棄していた同族リーク）
  for (const s of sources) { try { if (s.pdfjsDoc) s.pdfjsDoc.destroy(); } catch (_) {} }
  sources = [];
  pages = [];
  thumbQueue.length = 0;   // 生成待ちのサムネイルも破棄（監視解除は renderGrid が行う）
  for (const k in thumbCache) { URL.revokeObjectURL(thumbCache[k]); delete thumbCache[k]; }
  keyCounter = 0;
  lastExport = null;
  results.hidden = true;
  hideProgress();
  banner.hidden = true;
  clearPreviewGrid();
  delete previewGrid.dataset.rendered;
  // ライブプレビューの後片付け（objectURL解放・画像クリア。表示/非表示は renderGrid→refreshPreview が処理）
  if (pvOrigUrl) { URL.revokeObjectURL(pvOrigUrl); pvOrigUrl = null; }
  if (pvConvUrl) { URL.revokeObjectURL(pvConvUrl); pvConvUrl = null; }
  pvOrigSig = null; pvConvSig = null;   // 再描画スキップ用の署名もクリア
  pvZoomUserSet = false;                // 次に読み込むPDFで再び横幅フィットから始める
  pvOrig.removeAttribute('src'); pvConv.removeAttribute('src');
  pvEstimate.textContent = ''; pvNote.textContent = ''; pvCfg.textContent = '';
  // 目標サイズから自動設定の入力・結果・共有分推定もクリア
  targetSizeInput.value = '';
  autofitResult.hidden = true;
  autofitProgress.hidden = true;
  autofitOverhead = null;
  updateStatus();
  renderGrid();
});

/* ============================================================
   ユーティリティ
   ============================================================ */
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[c]));
}
function escapeAttr(s) { return escapeHtml(s); }

// 初期描画（要件v8: 画質はchip＋スライダー。tips常時表示は廃止し「？」ポップアップと安全警告に集約）
showCrashNoticeIfAny();   // 前回の強制リロード痕跡があれば黄色帯で表示（要件v13）
renderPresetChips();
syncQualityUI();
renderGrid();
updateStatus();
