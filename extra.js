// extras.js — script.js の「後」に読み込む追加機能
const $ = id => document.getElementById(id);
const mk = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
// ベース・背景を画像(canvas)として扱えるようにする
function ensureBg() {
  if (bgConfig.img) return true;
  if (bgConfig.type === 'transparent') { alert('透明背景には加工できません。先に単色などの背景を作成してください'); return false; }
  const c = mk(docWidth, docHeight);
  drawGeneratedBackground(c.getContext('2d'), docWidth, docHeight);
  bgConfig.img = c;
  return true;
}
const bgProxy = { get img() { return bgConfig.img; }, set img(v) { bgConfig.img = v; } };
const curLayer = () => {
  if ($('fxOnBase') && $('fxOnBase').checked) return ensureBg() ? bgProxy : null;
  return layers.find(l => l.id === selectedLayerId);
};
const mkBtn = (t, f, cls = 'btn small') => {
  const b = document.createElement('button');
  b.type = 'button'; b.className = cls; b.textContent = t; b.onclick = f;
  return b;
};

// ---------- やり直し (Redo) ----------
const redoStack = [];
const snap = () => ({
  docWidth, docHeight, bgConfig: { ...bgConfig },
  layers: layers.map(l => ({ ...l })), selectedLayerId, globalInvert,
  points: points.map(p => ({ ...p })), isDeformed
});

function restoreSnap(s) {
  docWidth = s.docWidth; docHeight = s.docHeight;
  offCanvas.width = docWidth; offCanvas.height = docHeight;
  bgConfig = { ...s.bgConfig };
  layers = s.layers.map(l => ({ ...l }));
  selectedLayerId = s.selectedLayerId;
  globalInvert = s.globalInvert;
  $('globalInvertCheck').checked = globalInvert;
  points = s.points.map(p => ({ ...p }));
  isDeformed = s.isDeformed;
  updateLayerSelectUI();
  if (selectedLayerId && layers.some(l => l.id === selectedLayerId)) selectLayer(selectedLayerId);
  renderComposite();
  updateUndoButton();
}

function updateRedoBtn() {
  $('redoBtn').textContent = `↪️ やり直す (${redoStack.length})`;
  $('redoBtn').disabled = redoStack.length === 0;
}

const _origSave = saveUndoState;
saveUndoState = function () { redoStack.length = 0; _origSave(); updateRedoBtn(); };

// 「1つ戻る」が実行される直前の状態をRedo用に退避（キャプチャ段階で先に動く）
$('undoBtn').addEventListener('click', () => {
  if (undoStack.length) redoStack.push(snap());
  updateRedoBtn();
}, true);

$('redoBtn').addEventListener('click', () => {
  if (!redoStack.length) return;
  undoStack.push(snap());
  restoreSnap(redoStack.pop());
  updateRedoBtn();
});

// ---------- レイヤー画像の差し替え ----------
function layerCanvas(layer) {
  const c = mk(layer.img.width, layer.img.height);
  c.getContext('2d').drawImage(layer.img, 0, 0);
  return c;
}
function commit(layer, c) {
  const im = new Image();
  im.onload = () => { layer.img = im; renderComposite(); };
  im.src = c.toDataURL('image/png');
}

// ---------- 面白エフェクト（グルグル他） ----------
// 各関数は「出力ピクセル(X,Y)がどこの元ピクセルから来るか」を返す
const FX = {
  swirl: (X, Y, dx, dy, d, s, cx, cy, R) => {
    if (d >= R) return [X, Y];
    const t = 1 - d / R, an = s * 12 * t * t, co = Math.cos(an), si = Math.sin(an);
    return [cx + dx * co - dy * si, cy + dx * si + dy * co];
  },
  bulge: (X, Y, dx, dy, d, s, cx, cy, R) => {
    if (d >= R || d === 0) return [X, Y];
    const k = Math.pow(d / R, 1 + s * 1.5) * R / d;
    return [cx + dx * k, cy + dy * k];
  },
  wave: (X, Y, dx, dy, d, s) => [X + Math.sin(Y * 0.06) * s * 30, Y + Math.sin(X * 0.06) * s * 30],
  mosaic: (X, Y, dx, dy, d, s) => {
    const B = 4 + Math.floor(s * 36);
    return [Math.floor(X / B) * B + B / 2, Math.floor(Y / B) * B + B / 2];
  }
};

function runFx(type) {
  const layer = curLayer();
  if (!layer) { alert('先に写真かテキストを追加して、レイヤーを選んでください'); return; }
  const s = Number($('fxStrength').value);
  saveUndoState();
  const c = layerCanvas(layer), W = c.width, H = c.height, x = c.getContext('2d');

  if (type === 'blur') {
    // 縮小→拡大でぼかす（iPadでも動く方式）
    const k = 1 + s * 14;
    const t = mk(Math.max(1, (W / k) | 0), Math.max(1, (H / k) | 0));
    const tx = t.getContext('2d');
    tx.imageSmoothingEnabled = true;
    tx.drawImage(c, 0, 0, t.width, t.height);
    x.clearRect(0, 0, W, H);
    x.imageSmoothingEnabled = true;
    x.imageSmoothingQuality = 'high';
    x.drawImage(t, 0, 0, W, H);
  } else {
    const a = x.getImageData(0, 0, W, H).data;
    const out = x.createImageData(W, H), b = out.data;
    const cx = W / 2, cy = H / 2, R = Math.min(W, H) / 2, map = FX[type];
    for (let Y = 0; Y < H; Y++) {
      for (let X = 0; X < W; X++) {
        const dx = X - cx, dy = Y - cy;
        const m = map(X, Y, dx, dy, Math.hypot(dx, dy), s, cx, cy, R);
        const sx = Math.round(m[0]), sy = Math.round(m[1]);
        if (sx < 0 || sy < 0 || sx >= W || sy >= H) continue;
        const o = (Y * W + X) * 4, i = (sy * W + sx) * 4;
        b[o] = a[i]; b[o + 1] = a[i + 1]; b[o + 2] = a[i + 2]; b[o + 3] = a[i + 3];
      }
    }
    x.putImageData(out, 0, 0);
  }
  commit(layer, c);
}
document.querySelectorAll('[data-fx]').forEach(b => b.addEventListener('click', () => runFx(b.dataset.fx)));

// ---------- 色調整（明るさ・コントラスト・彩度） ----------
$('applyAdjBtn').addEventListener('click', () => {
  const layer = curLayer();
  if (!layer) { alert('先にレイヤーを選んでください'); return; }
  const br = Number($('adjBr').value) * 2.55;
  const ct = Number($('adjCt').value) * 2.55;
  const sat = 1 + Number($('adjSat').value) / 100;
  const C = (259 * (ct + 255)) / (255 * (259 - ct));
  saveUndoState();
  const c = layerCanvas(layer), x = c.getContext('2d');
  const img = x.getImageData(0, 0, c.width, c.height), d = img.data;
  const cl = v => v < 0 ? 0 : v > 255 ? 255 : v;
  for (let i = 0; i < d.length; i += 4) {
    if (d[i + 3] === 0) continue;
    let r = C * (d[i] - 128) + 128 + br;
    let g = C * (d[i + 1] - 128) + 128 + br;
    let b = C * (d[i + 2] - 128) + 128 + br;
    const gray = 0.299 * r + 0.587 * g + 0.114 * b;
    d[i] = cl(gray + (r - gray) * sat);
    d[i + 1] = cl(gray + (g - gray) * sat);
    d[i + 2] = cl(gray + (b - gray) * sat);
  }
  x.putImageData(img, 0, 0);
  commit(layer, c);
  ['adjBr', 'adjCt', 'adjSat'].forEach(id => { $(id).value = 0; });
});

// ---------- 文字（フォント・縁取り・影・縦書き） ----------
function addText() {
  const input = $('textInput'), text = input.value.trim();
  if (!text) return;
  const fs = 80, fam = $('fontSelect').value;
  const vert = $('textVertical').checked, outline = $('textOutline').checked, shadow = $('textShadow').checked;
  const color = $('textColor').value, rainbow = $('textRainbowCheck').checked;
  const font = `bold ${fs}px ${fam}`;

  const t = mk(10, 10), g = t.getContext('2d');
  g.font = font;
  const chars = vert ? [...text] : [text];
  const tw = Math.ceil(Math.max(...chars.map(ch => g.measureText(ch).width)));
  const pad = 40, lh = fs * 1.1;
  t.width = tw + pad * 2;
  t.height = Math.ceil(vert ? chars.length * lh : fs * 1.2) + pad * 2;

  g.font = font; g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round';
  if (rainbow) {
    const grad = vert ? g.createLinearGradient(0, pad, 0, t.height - pad)
                      : g.createLinearGradient(pad, 0, t.width - pad, 0);
    ['#ff3b30', '#ff9500', '#ffcc00', '#34c759', '#00c7be', '#007aff', '#af52de']
      .forEach((col, i) => grad.addColorStop(i / 6, col));
    g.fillStyle = grad;
  } else {
    g.fillStyle = color;
  }
  const setSh = on => {
    g.shadowColor = on ? 'rgba(0,0,0,0.55)' : 'transparent';
    g.shadowBlur = on ? 8 : 0;
    g.shadowOffsetX = g.shadowOffsetY = on ? 5 : 0;
  };
  chars.forEach((ch, i) => {
    const px = t.width / 2, py = vert ? pad + lh * i + lh / 2 : t.height / 2;
    if (outline) {
      g.lineWidth = fs * 0.14;
      g.strokeStyle = $('outlineColor').value;
      setSh(shadow);
      g.strokeText(ch, px, py);
      setSh(false);
    } else {
      setSh(shadow);
    }
    g.fillText(ch, px, py);
  });
  addFromCanvas(t, `文字:${text.slice(0, 8)}`);
  input.value = '';
}
// 元のテキスト追加ボタンを置き換える（古いイベントを消すため複製）
{
  const old = $('addTextBtn'), nb = old.cloneNode(true);
  old.replaceWith(nb);
  nb.addEventListener('click', addText);
}

// ---------- スタンプ・図形 ----------
function addFromCanvas(c, name) {
  const im = new Image();
  im.onload = () => addImageLayer(im, name);
  im.src = c.toDataURL('image/png');
}

['⭐', '❤️', '🌈', '✨', '🔥', '🌸', '😀', '🎀', '🍓', '👑'].forEach(e => {
  $('stampRow').appendChild(mkBtn(e, () => {
    const c = mk(200, 200), g = c.getContext('2d');
    g.font = '150px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(e, 100, 108);
    addFromCanvas(c, `スタンプ${e}`);
  }, 'btn small stamp-btn'));
});

const SHAPES = {
  '●': (g, s) => g.arc(s / 2, s / 2, s * 0.45, 0, Math.PI * 2),
  '■': (g, s) => g.rect(s * 0.06, s * 0.06, s * 0.88, s * 0.88),
  '▲': (g, s) => { g.moveTo(s / 2, s * 0.06); g.lineTo(s * 0.94, s * 0.92); g.lineTo(s * 0.06, s * 0.92); },
  '★': (g, s) => {
    for (let i = 0; i < 10; i++) {
      const r = (i % 2 ? 0.2 : 0.48) * s, a = -Math.PI / 2 + (i * Math.PI) / 5;
      const px = s / 2 + Math.cos(a) * r, py = s / 2 + Math.sin(a) * r;
      i ? g.lineTo(px, py) : g.moveTo(px, py);
    }
  },
  '♥': (g, s) => {
    g.moveTo(s / 2, s * 0.88);
    g.bezierCurveTo(s * 0.05, s * 0.55, s * 0.12, s * 0.12, s / 2, s * 0.32);
    g.bezierCurveTo(s * 0.88, s * 0.12, s * 0.95, s * 0.55, s / 2, s * 0.88);
  }
};
Object.entries(SHAPES).forEach(([label, path]) => {
  $('shapeRow').appendChild(mkBtn(label, () => {
    const c = mk(200, 200), g = c.getContext('2d');
    g.beginPath(); path(g, 200); g.closePath();
    g.fillStyle = $('shapeColor').value; g.fill();
    addFromCanvas(c, `図形${label}`);
  }, 'btn small stamp-btn'));
});

// ---------- 保存（PNG / JPEG 選択） ----------
{
  const old = $('saveBtn'), nb = old.cloneNode(true);
  old.replaceWith(nb);
  nb.addEventListener('click', () => {
    const jpeg = $('saveFmt').value === 'jpeg';
    const c = mk(docWidth, docHeight), g = c.getContext('2d');
    if (jpeg) { g.fillStyle = '#ffffff'; g.fillRect(0, 0, docWidth, docHeight); }
    if (!isDeformed) g.drawImage(offCanvas, 0, 0); else drawDeformedMesh(g);
    c.toBlob(blob => {
      if (!blob) { alert('画像の生成に失敗しました。'); return; }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `edited-photo-${Date.now()}.${jpeg ? 'jpg' : 'png'}`;
      document.body.appendChild(a); a.click(); document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }, jpeg ? 'image/jpeg' : 'image/png', 0.92);
  });
}

updateRedoBtn();

// ---------- ベース・背景の反転など ----------
function bgOp(kind) {
  if (!bgConfig.img && bgConfig.type === 'transparent') { alert('透明背景には加工できません。先に背景を作成してください'); return; }
  saveUndoState();
  if (!ensureBg()) return;
  const src = layerCanvas(bgProxy), w = src.width, h = src.height;
  const out = mk(w, h), g = out.getContext('2d');
  if (kind === 'flipH') { g.translate(w, 0); g.scale(-1, 1); }
  if (kind === 'flipV') { g.translate(0, h); g.scale(1, -1); }
  g.drawImage(src, 0, 0);
  if (kind === 'invert' || kind === 'gray') {
    const img = g.getImageData(0, 0, w, h), d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      if (kind === 'invert') { d[i] = 255 - d[i]; d[i + 1] = 255 - d[i + 1]; d[i + 2] = 255 - d[i + 2]; }
      else { const v = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114; d[i] = d[i + 1] = d[i + 2] = v; }
    }
    g.putImageData(img, 0, 0);
  }
  bgConfig.img = out;
  renderComposite();
}
[['bgInvertBtn', 'invert'], ['bgFlipHBtn', 'flipH'], ['bgFlipVBtn', 'flipV'], ['bgGrayBtn', 'gray']]
  .forEach(([id, k]) => $(id).addEventListener('click', () => bgOp(k)));

// =====================================================
// 第2弾：レイヤーのロック/非表示・吸着・手描き・枠・作業保存
// =====================================================

// ---------- ロック / 非表示 ----------
const _rc = renderComposite;
renderComposite = function () {
  const all = layers;
  layers = all.filter(l => !l.hidden);
  try { _rc(); } finally { layers = all; }
};

let stash = null;
canvas.addEventListener('pointerdown', () => {
  if (mode === 'edit') { stash = layers; layers = layers.filter(l => !l.locked && !l.hidden); }
}, true);
canvas.addEventListener('pointerdown', () => { if (stash) { layers = stash; stash = null; } });

const _ulsu = updateLayerSelectUI;
updateLayerSelectUI = function () {
  _ulsu();
  [...$('layerSelect').options].forEach((o, i) => {
    const l = layers[i];
    if (l) o.textContent = (l.locked ? '🔒' : '') + (l.hidden ? '🙈' : '') + o.textContent;
  });
};
function toggleLayerFlag(k) {
  const l = layers.find(x => x.id === selectedLayerId);
  if (!l) { alert('レイヤーを選んでください'); return; }
  saveUndoState();
  l[k] = !l[k];
  updateLayerSelectUI(); selectLayer(l.id); renderComposite();
}
$('lockBtn').addEventListener('click', () => toggleLayerFlag('locked'));
$('hideBtn').addEventListener('click', () => toggleLayerFlag('hidden'));

// ---------- 吸着（中央・グリッド）とガイド線 ----------
let guide = null;
canvas.addEventListener('pointermove', () => {
  if (singleAction !== 'layer' || !selectedLayerId) return;
  const m = $('snapSel').value;
  guide = null;
  if (m === 'off') return;
  const l = layers.find(x => x.id === selectedLayerId);
  if (!l) return;
  if (m === 'center') {
    guide = {};
    if (Math.abs(l.x - docWidth / 2) < 10) { l.x = docWidth / 2; guide.x = 1; }
    if (Math.abs(l.y - docHeight / 2) < 10) { l.y = docHeight / 2; guide.y = 1; }
  } else {
    l.x = Math.round(l.x / 40) * 40; l.y = Math.round(l.y / 40) * 40; guide = { grid: 1 };
  }
  renderComposite();
});
['pointerup', 'pointercancel'].forEach(t => canvas.addEventListener(t, () => { guide = null; }));

const _rf = renderFrame;
renderFrame = function (n) {
  _rf(n);
  if (!guide || hideGuides) return;
  ctx.save();
  ctx.translate(view.x, view.y); ctx.scale(view.scale, view.scale);
  ctx.strokeStyle = '#00c8ff'; ctx.lineWidth = 2 / view.scale;
  ctx.globalAlpha = guide.grid ? 0.35 : 1;
  ctx.beginPath();
  if (guide.x) { ctx.moveTo(docWidth / 2, 0); ctx.lineTo(docWidth / 2, docHeight); }
  if (guide.y) { ctx.moveTo(0, docHeight / 2); ctx.lineTo(docWidth, docHeight / 2); }
  if (guide.grid) {
    for (let x = 0; x <= docWidth; x += 40) { ctx.moveTo(x, 0); ctx.lineTo(x, docHeight); }
    for (let y = 0; y <= docHeight; y += 40) { ctx.moveTo(0, y); ctx.lineTo(docWidth, y); }
  }
  ctx.stroke();
  ctx.restore();
};

// ---------- 手描き（ペン・消しゴム） ----------
let drawTool = null, stroke = null;
function startDrawMode(tool) {
  drawTool = tool; mode = 'draw';
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  $('pullOptions').classList.add('hidden');
  $('noticeText').textContent = tool === 'pen'
    ? '✏️ 手描き中：指でなぞって描きます（終わったら「キャンセル」）'
    : '🧽 消しゴム中：手描きレイヤーをなぞって消します（終わったら「キャンセル」）';
  $('cropNoticePanel').classList.remove('hidden');
}
$('penBtn').addEventListener('click', () => startDrawMode('pen'));
$('eraserBtn').addEventListener('click', () => startDrawMode('eraser'));

function toLayerXY(l, pos) {
  const rad = (-l.rotation * Math.PI) / 180, co = Math.cos(rad), si = Math.sin(rad);
  const dx = pos.x - l.x, dy = pos.y - l.y;
  let rx = (dx * co - dy * si) / l.scale;
  if (l.flipH) rx = -rx;
  return { x: rx + l.img.width / 2, y: (dx * si + dy * co) / l.scale + l.img.height / 2 };
}
function seg(a, b) {
  const l = stroke.l, g = l.img.getContext('2d');
  g.save();
  g.lineCap = g.lineJoin = 'round';
  g.lineWidth = Number($('drawSize').value) / l.scale;
  if (drawTool === 'eraser') { g.globalCompositeOperation = 'destination-out'; g.strokeStyle = '#000'; }
  else g.strokeStyle = $('drawColor').value;
  g.beginPath(); g.moveTo(a.x, a.y); g.lineTo(b.x, b.y); g.stroke();
  g.restore();
}
canvas.addEventListener('pointerdown', (e) => {
  if (mode !== 'draw') return;
  if (activePointers.size >= 1) { stroke = null; return; } // 2本指は拡大縮小
  let l = layers.find(x => x.id === selectedLayerId);
  const isDraw = l && l.isDraw;
  if (!isDraw && drawTool === 'eraser') { alert('消しゴムは「手描き」レイヤーを選んで使います'); return; }
  saveUndoState();
  if (!isDraw) {
    const c = mk(docWidth, docHeight);
    l = { id: Date.now() + Math.random(), name: '手描き', img: c, originalImg: c, baseEffectImg: c,
          x: docWidth / 2, y: docHeight / 2, scale: 1, rotation: 0, alpha: 1, flipH: false, isDraw: true };
    layers.push(l);
    updateLayerSelectUI(); selectLayer(l.id);
  }
  // ストロークごとに画像を複製（Undoで前の状態に戻せるように）
  const nc = mk(l.img.width, l.img.height);
  nc.getContext('2d').drawImage(l.img, 0, 0);
  l.img = nc;
  const p = toLayerXY(l, screenToDoc(e.clientX, e.clientY));
  stroke = { id: e.pointerId, l, last: p };
  seg({ x: p.x - 0.01, y: p.y }, p);
  renderComposite();
}, true);
canvas.addEventListener('pointermove', (e) => {
  if (!stroke || e.pointerId !== stroke.id) return;
  const p = toLayerXY(stroke.l, screenToDoc(e.clientX, e.clientY));
  seg(stroke.last, p); stroke.last = p;
  renderComposite();
});
['pointerup', 'pointercancel'].forEach(t => canvas.addEventListener(t, () => { stroke = null; }));

// ---------- 枠テンプレ ----------
const rr = (g, x, y, w, h, r) => {
  g.moveTo(x + r, y);
  g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
};
const hole = (g, W, H, inner) => { g.beginPath(); g.rect(0, 0, W, H); inner(); g.fill('evenodd'); };
const gridFrame = n => (g, W, H, m) => {
  const t = m * 0.4;
  g.fillRect(0, 0, W, t); g.fillRect(0, H - t, W, t); g.fillRect(0, 0, t, H); g.fillRect(W - t, 0, t, H);
  for (let i = 1; i < n; i++) { g.fillRect(W * i / n - t / 2, 0, t, H); g.fillRect(0, H * i / n - t / 2, W, t); }
};
const FRAMES = {
  '額縁': (g, W, H, m) => hole(g, W, H, () => g.rect(m, m, W - 2 * m, H - 2 * m)),
  '角丸': (g, W, H, m) => hole(g, W, H, () => rr(g, m, m, W - 2 * m, H - 2 * m, m * 2.5)),
  'ポラロイド': (g, W, H, m) => hole(g, W, H, () => g.rect(m, m, W - 2 * m, H - m * 4.5)),
  '2×2': gridFrame(2),
  '3×3': gridFrame(3)
};
Object.entries(FRAMES).forEach(([name, fn]) => {
  $('frameRow').appendChild(mkBtn(name, () => {
    const c = mk(docWidth, docHeight), g = c.getContext('2d');
    g.fillStyle = $('frameColor').value;
    fn(g, docWidth, docHeight, Math.min(docWidth, docHeight) * 0.05);
    const im = new Image();
    im.onload = () => {
      addImageLayer(im, `枠:${name}`);
      const l = layers[layers.length - 1];
      l.scale = 1; selectLayer(l.id); renderComposite();
    };
    im.src = c.toDataURL('image/png');
  }));
});

// ---------- 作業の保存・読み込み(.json) ----------
const toURL = img => {
  const c = mk(img.width, img.height);
  c.getContext('2d').drawImage(img, 0, 0);
  return c.toDataURL('image/png');
};
$('projSaveBtn').addEventListener('click', () => {
  const imgs = [], map = new Map();
  const ref = im => {
    if (!im) return -1;
    if (!map.has(im)) { map.set(im, imgs.length); imgs.push(toURL(im)); }
    return map.get(im);
  };
  const data = {
    v: 1, docWidth, docHeight, globalInvert,
    bg: { ...bgConfig, img: ref(bgConfig.img) },
    layers: layers.map(l => ({ ...l, img: ref(l.img), originalImg: ref(l.originalImg), baseEffectImg: ref(l.baseEffectImg) })),
    imgs
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url; a.download = `photo-project-${Date.now()}.json`;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
$('projLoadInput').addEventListener('change', async (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const d = JSON.parse(await file.text());
    const ims = await Promise.all(d.imgs.map(u => new Promise((res, rej) => {
      const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = u;
    })));
    const g = i => (i >= 0 ? ims[i] : null);
    saveUndoState();
    docWidth = d.docWidth; docHeight = d.docHeight;
    offCanvas.width = docWidth; offCanvas.height = docHeight;
    initMesh(); pinAreas = []; selectedPinId = null;
    bgConfig = { ...d.bg, img: g(d.bg.img) };
    layers = d.layers.map(l => ({ ...l, img: g(l.img), originalImg: g(l.originalImg), baseEffectImg: g(l.baseEffectImg) }));
    globalInvert = !!d.globalInvert;
    $('globalInvertCheck').checked = globalInvert;
    selectedLayerId = null;
    updateLayerSelectUI();
    if (layers.length) selectLayer(layers[layers.length - 1].id);
    renderComposite(); resetView();
  } catch (err) {
    alert('作業ファイルを開けませんでした。');
  }
});
