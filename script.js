const viewport = document.getElementById('canvasViewport');
const canvas = document.getElementById('canvas');
const ctx = canvas.getContext('2d');

const offCanvas = document.createElement('canvas');
const offCtx = offCanvas.getContext('2d');

let docWidth = 800;
let docHeight = 800;

let view = {
  scale: 1,
  x: 0,
  y: 0
};

let mode = 'edit'; // 'edit' | 'pan' | 'pin' | 'pull' | 'crop' | 'pickColor'
let hideGuides = false;
let globalInvert = false;
let freezePull = false;
let syncPins = true;
let fingerRadius = 90;
let roundness = 0.75;

let bgConfig = { type: 'solid', color1: '#ffffff', color2: '#a2d2ff', img: null };
let layers = [];
let selectedLayerId = null;

let cropPoints = [];

let pinAreas = [];
let selectedPinId = null;

let returnSpeed = 0.75;
let bounceAmount = 0.25;

const COLS = 28;
const ROWS = 28;
let points = [];
let isDeformed = false;

let activePullCircle = null;
let lastFrameTime = performance.now();

// 1つ戻る（Undo）用の履歴スタック
let undoStack = [];
const MAX_UNDO = 20;

function saveUndoState() {
  const snapshot = {
    docWidth,
    docHeight,
    bgConfig: { ...bgConfig },
    layers: layers.map(l => ({ ...l })),
    selectedLayerId,
    globalInvert,
    points: points.map(p => ({ ...p })),
    isDeformed
  };
  undoStack.push(snapshot);
  if (undoStack.length > MAX_UNDO) {
    undoStack.shift();
  }
  updateUndoButton();
}

function updateUndoButton() {
  const btn = document.getElementById('undoBtn');
  btn.textContent = `↩️ 1つ戻る (${undoStack.length})`;
  btn.disabled = undoStack.length === 0;
}

document.getElementById('undoBtn').addEventListener('click', () => {
  if (undoStack.length === 0) return;
  const prev = undoStack.pop();
  docWidth = prev.docWidth;
  docHeight = prev.docHeight;
  offCanvas.width = docWidth;
  offCanvas.height = docHeight;
  bgConfig = { ...prev.bgConfig };
  layers = prev.layers.map(l => ({ ...l }));
  selectedLayerId = prev.selectedLayerId;
  globalInvert = prev.globalInvert;
  document.getElementById('globalInvertCheck').checked = globalInvert;
  points = prev.points.map(p => ({ ...p }));
  isDeformed = prev.isDeformed;

  updateLayerSelectUI();
  if (selectedLayerId && layers.some(l => l.id === selectedLayerId)) {
    selectLayer(selectedLayerId);
  }
  renderComposite();
  updateUndoButton();
});

function syncViewportSize() {
  const rect = viewport.getBoundingClientRect();
  canvas.width = rect.width;
  canvas.height = rect.height;
}

function resetView() {
  syncViewportSize();
  const margin = 36;
  const scaleX = (canvas.width - margin * 2) / docWidth;
  const scaleY = (canvas.height - margin * 2) / docHeight;
  view.scale = Math.min(scaleX, scaleY);
  view.x = (canvas.width - docWidth * view.scale) / 2;
  view.y = (canvas.height - docHeight * view.scale) / 2;
  updateZoomLabel();
}

function updateZoomLabel() {
  const baseScale = Math.min((canvas.width - 72) / docWidth, (canvas.height - 72) / docHeight);
  const percent = Math.round((view.scale / baseScale) * 100);
  document.getElementById('zoomLabel').textContent = `${percent}%`;
}

function resizeWorkspace(width, height, recordUndo = false) {
  if (recordUndo) saveUndoState();
  const targetMax = 800;
  let w = width;
  let h = height;

  if (w >= h) {
    h = Math.round((h / w) * targetMax);
    w = targetMax;
  } else {
    w = Math.round((w / h) * targetMax);
    h = targetMax;
  }

  docWidth = w;
  docHeight = h;
  offCanvas.width = docWidth;
  offCanvas.height = docHeight;

  pinAreas = [];
  selectedPinId = null;
  initMesh();
  renderComposite();
  resetView();
}

function initMesh() {
  points = [];
  for (let r = 0; r <= ROWS; r++) {
    for (let c = 0; c <= COLS; c++) {
      const x = (c / COLS) * docWidth;
      const y = (r / ROWS) * docHeight;
      points.push({
        ox: x, oy: y,
        x: x, y: y,
        vx: 0, vy: 0,
        grabbed: false,
        influence: 0,
        startX: x,
        startY: y
      });
    }
  }
  isDeformed = false;
}

function calcCircleInfluence(dist, radius) {
  if (dist >= radius) return 0;
  const norm = dist / radius;
  const flatZone = roundness * 0.75;
  if (norm <= flatZone) {
    return 1.0;
  }
  const edgeNorm = (norm - flatZone) / (1.0 - flatZone);
  return 0.5 * (1 + Math.cos(edgeNorm * Math.PI));
}

function applyPixelEffectToImage(sourceImg, type, callback, targetHex = '#ffffff') {
  const c = document.createElement('canvas');
  c.width = sourceImg.width;
  c.height = sourceImg.height;
  const cx = c.getContext('2d');
  cx.drawImage(sourceImg, 0, 0);

  const imgData = cx.getImageData(0, 0, c.width, c.height);
  const data = imgData.data;

  const tr = parseInt(targetHex.slice(1, 3), 16);
  const tg = parseInt(targetHex.slice(3, 5), 16);
  const tb = parseInt(targetHex.slice(5, 7), 16);

  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) continue;
    if (type === 'invert') {
      data[i] = 255 - data[i];
      data[i + 1] = 255 - data[i + 1];
      data[i + 2] = 255 - data[i + 2];
    } else if (type === 'grayscale') {
      const avg = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
      data[i] = avg;
      data[i + 1] = avg;
      data[i + 2] = avg;
    } else if (type === 'chroma') {
      const dist = Math.hypot(data[i] - tr, data[i + 1] - tg, data[i + 2] - tb);
      if (dist < 55) {
        data[i + 3] = 0; // 指定色と近い色を完全透明に
      } else if (dist < 75) {
        // 境界を滑らかに半透明化
        data[i + 3] = Math.round(((dist - 55) / 20) * data[i + 3]);
      }
    }
  }
  cx.putImageData(imgData, 0, 0);

  const outImg = new Image();
  outImg.onload = () => callback(outImg);
  outImg.src = c.toDataURL('image/png');
}

function renderComposite() {
  const w = offCanvas.width;
  const h = offCanvas.height;
  offCtx.clearRect(0, 0, w, h);

  if (bgConfig.img) {
    offCtx.drawImage(bgConfig.img, 0, 0, w, h);
  } else if (bgConfig.type !== 'transparent') {
    drawGeneratedBackground(offCtx, w, h);
  }

  for (let layer of layers) {
    offCtx.save();
    offCtx.globalAlpha = layer.alpha !== undefined ? layer.alpha : 1.0;
    offCtx.translate(layer.x, layer.y);
    offCtx.rotate((layer.rotation * Math.PI) / 180);
    if (layer.flipH) {
      offCtx.scale(-1, 1);
    }
    const lw = layer.img.width * layer.scale;
    const lh = layer.img.height * layer.scale;
    offCtx.drawImage(layer.img, -lw / 2, -lh / 2, lw, lh);
    offCtx.restore();
  }

  if (globalInvert) {
    const imgData = offCtx.getImageData(0, 0, w, h);
    const data = imgData.data;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] === 0) continue; // 透明背景部分は透明のまま維持
      data[i] = 255 - data[i];
      data[i + 1] = 255 - data[i + 1];
      data[i + 2] = 255 - data[i + 2];
    }
    offCtx.putImageData(imgData, 0, 0);
  }
}

function drawGeneratedBackground(context, w, h) {
  const { type, color1, color2 } = bgConfig;
  if (type === 'solid') {
    context.fillStyle = color1;
    context.fillRect(0, 0, w, h);
  } else if (type === 'gradient') {
    const grad = context.createLinearGradient(0, 0, w, h);
    grad.addColorStop(0, color1);
    grad.addColorStop(1, color2);
    context.fillStyle = grad;
    context.fillRect(0, 0, w, h);
  } else if (type === 'rainbow') {
    const grad = context.createLinearGradient(0, 0, w, h);
    grad.addColorStop(0, '#ff3b30');
    grad.addColorStop(0.17, '#ff9500');
    grad.addColorStop(0.34, '#ffcc00');
    grad.addColorStop(0.51, '#34c759');
    grad.addColorStop(0.68, '#00c7be');
    grad.addColorStop(0.85, '#007aff');
    grad.addColorStop(1, '#af52de');
    context.fillStyle = grad;
    context.fillRect(0, 0, w, h);
  } else if (type === 'dots') {
    context.fillStyle = color1;
    context.fillRect(0, 0, w, h);
    context.fillStyle = color2;
    const step = 36;
    for (let y = 18; y < h; y += step) {
      for (let x = 18; x < w; x += step) {
        context.beginPath();
        context.arc(x, y, 7, 0, Math.PI * 2);
        context.fill();
      }
    }
  } else if (type === 'check') {
    const size = 45;
    for (let y = 0; y < h; y += size) {
      for (let x = 0; x < w; x += size) {
        const isEven = ((x / size) + (y / size)) % 2 === 0;
        context.fillStyle = isEven ? color1 : color2;
        context.fillRect(x, y, size, size);
      }
    }
  }
}

// 編集画面で透明背景が分かりやすいように薄い市松模様を描画する（保存時は描画しない）
function drawTransparentCheckerboard(targetCtx, w, h) {
  const size = 24;
  for (let y = 0; y < h; y += size) {
    for (let x = 0; x < w; x += size) {
      const isEven = ((x / size) + (y / size)) % 2 === 0;
      targetCtx.fillStyle = isEven ? '#ffffff' : '#e5e7eb';
      targetCtx.fillRect(x, y, Math.min(size, w - x), Math.min(size, h - y));
    }
  }
}

function drawTexturedTriangle(targetCtx, p0, p1, p2) {
  const cx = (p0.x + p1.x + p2.x) / 3;
  const cy = (p0.y + p1.y + p2.y) / 3;

  function expand(p) {
    const dx = p.x - cx;
    const dy = p.y - cy;
    const len = Math.hypot(dx, dy) || 1;
    return {
      x: p.x + (dx / len) * 0.75,
      y: p.y + (dy / len) * 0.75
    };
  }

  const ep0 = expand(p0);
  const ep1 = expand(p1);
  const ep2 = expand(p2);

  targetCtx.save();
  targetCtx.beginPath();
  targetCtx.moveTo(ep0.x, ep0.y);
  targetCtx.lineTo(ep1.x, ep1.y);
  targetCtx.lineTo(ep2.x, ep2.y);
  targetCtx.closePath();
  targetCtx.clip();

  const x0 = p0.ox, y0 = p0.oy;
  const x1 = p1.ox, y1 = p1.oy;
  const x2 = p2.ox, y2 = p2.oy;

  const u0 = p0.x, v0 = p0.y;
  const u1 = p1.x, v1 = p1.y;
  const u2 = p2.x, v2 = p2.y;

  const delta = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
  if (Math.abs(delta) > 0.001) {
    const a = ((u1 - u0) * (y2 - y0) - (u2 - u0) * (y1 - y0)) / delta;
    const b = ((v1 - v0) * (y2 - y0) - (v2 - v0) * (y1 - y0)) / delta;
    const c = ((x1 - x0) * (u2 - u0) - (x2 - x0) * (u1 - u0)) / delta;
    const d = ((x1 - x0) * (v2 - v0) - (x2 - x0) * (v1 - v0)) / delta;
    const e = u0 - a * x0 - c * y0;
    const f = v0 - b * x0 - d * y0;

    targetCtx.transform(a, b, c, d, e, f);
    targetCtx.drawImage(offCanvas, 0, 0);
  }
  targetCtx.restore();
}

function drawDeformedMesh(targetCtx) {
  const triangles = [];
  for (let r = 0; r < ROWS; r++) {
    for (let c = 0; c < COLS; c++) {
      const i0 = r * (COLS + 1) + c;
      const i1 = i0 + 1;
      const i2 = (r + 1) * (COLS + 1) + c;
      const i3 = i2 + 1;

      const t1 = [points[i0], points[i1], points[i2]];
      const t2 = [points[i1], points[i3], points[i2]];

      const grabBonus1 = (t1[0].grabbed || t1[1].grabbed || t1[2].grabbed) ? 10000 : 0;
      const grabBonus2 = (t2[0].grabbed || t2[1].grabbed || t2[2].grabbed) ? 10000 : 0;

      const disp1 = Math.max(
        Math.hypot(t1[0].x - t1[0].ox, t1[0].y - t1[0].oy),
        Math.hypot(t1[1].x - t1[1].ox, t1[1].y - t1[1].oy),
        Math.hypot(t1[2].x - t1[2].ox, t1[2].y - t1[2].oy)
      ) + grabBonus1;

      const disp2 = Math.max(
        Math.hypot(t2[0].x - t2[0].ox, t2[0].y - t2[0].oy),
        Math.hypot(t2[1].x - t2[1].ox, t2[1].y - t2[1].oy),
        Math.hypot(t2[2].x - t2[2].ox, t2[2].y - t2[2].oy)
      ) + grabBonus2;

      triangles.push({ pts: t1, score: disp1 });
      triangles.push({ pts: t2, score: disp2 });
    }
  }

  triangles.sort((a, b) => a.score - b.score);

  for (let tri of triangles) {
    drawTexturedTriangle(targetCtx, tri.pts[0], tri.pts[1], tri.pts[2]);
  }
}

function renderFrame(now) {
  const currentNow = now || performance.now();
  const elapsedMs = Math.min(currentNow - lastFrameTime, 50);
  lastFrameTime = currentNow;
  const timeScale = elapsedMs / (1000 / 60);

  ctx.clearRect(0, 0, canvas.width, canvas.height);

  if (isDeformed) {
    let anyDeformed = false;
    const subSteps = 4;
    const dt = timeScale / subSteps;
    const omega = 0.018 + Math.pow(returnSpeed, 1.35) * 1.55;
    const zeta = 1.0 - bounceAmount * 0.90;

    for (let p of points) {
      if (!p.grabbed && !freezePull) {
        for (let s = 0; s < subSteps; s++) {
          const dx = p.ox - p.x;
          const dy = p.oy - p.y;

          const ax = omega * omega * dx - 2 * zeta * omega * p.vx;
          const ay = omega * omega * dy - 2 * zeta * omega * p.vy;

          p.vx += ax * dt;
          p.vy += ay * dt;
          p.x += p.vx * dt;
          p.y += p.vy * dt;
        }

        if (Math.abs(p.ox - p.x) < 0.25 && Math.abs(p.oy - p.y) < 0.25 && Math.abs(p.vx) < 0.25 && Math.abs(p.vy) < 0.25) {
          p.x = p.ox;
          p.y = p.oy;
          p.vx = 0;
          p.vy = 0;
        } else {
          anyDeformed = true;
        }
      } else {
        if (Math.abs(p.ox - p.x) > 0.1 || Math.abs(p.oy - p.y) > 0.1 || p.grabbed) {
          anyDeformed = true;
        }
      }
    }
    if (!anyDeformed) {
      isDeformed = false;
    }
  }

  ctx.save();
  ctx.translate(view.x, view.y);
  ctx.scale(view.scale, view.scale);

  // 背景が透明の場合は編集画面のみ市松模様を敷く
  if (!bgConfig.img && bgConfig.type === 'transparent') {
    drawTransparentCheckerboard(ctx, docWidth, docHeight);
  }

  if (!isDeformed) {
    ctx.drawImage(offCanvas, 0, 0);
  } else {
    drawDeformedMesh(ctx);
  }

  if (mode === 'crop' && cropPoints.length > 0) {
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(cropPoints[0].x, cropPoints[0].y);
    for (let i = 1; i < cropPoints.length; i++) {
      ctx.lineTo(cropPoints[i].x, cropPoints[i].y);
    }
    ctx.closePath();
    ctx.strokeStyle = '#f59e0b';
    ctx.lineWidth = 3 / view.scale;
    ctx.setLineDash([6 / view.scale, 4 / view.scale]);
    ctx.stroke();
    ctx.fillStyle = 'rgba(245, 158, 11, 0.25)';
    ctx.fill();
    ctx.restore();
  }

  if (!hideGuides) {
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.25)';
    ctx.lineWidth = 2 / view.scale;
    ctx.strokeRect(0, 0, docWidth, docHeight);

    if ((mode === 'edit' || mode === 'crop' || mode === 'pickColor') && selectedLayerId) {
      const layer = layers.find(l => l.id === selectedLayerId);
      if (layer) {
        ctx.save();
        ctx.translate(layer.x, layer.y);
        ctx.rotate((layer.rotation * Math.PI) / 180);
        const lw = layer.img.width * layer.scale;
        const lh = layer.img.height * layer.scale;
        ctx.strokeStyle = (mode === 'crop' || mode === 'pickColor') ? '#f59e0b' : '#1877f2';
        ctx.lineWidth = 2.5 / view.scale;
        ctx.setLineDash([8 / view.scale, 8 / view.scale]);
        ctx.strokeRect(-lw / 2, -lh / 2, lw, lh);
        ctx.restore();
      }
    }

    if ((mode === 'pin' || mode === 'pull') && pinAreas.length > 0) {
      pinAreas.forEach((pin, index) => {
        const isSelected = pin.id === selectedPinId;
        ctx.save();
        ctx.beginPath();
        ctx.arc(pin.x, pin.y, pin.radius, 0, Math.PI * 2);
        ctx.strokeStyle = mode === 'pin'
          ? (isSelected ? 'rgba(228, 30, 63, 1.0)' : 'rgba(228, 30, 63, 0.55)')
          : 'rgba(228, 30, 63, 0.35)';
        ctx.lineWidth = (isSelected && mode === 'pin' ? 3.5 : 2) / view.scale;
        ctx.setLineDash([8 / view.scale, 6 / view.scale]);
        ctx.stroke();
        if (mode === 'pin') {
          ctx.fillStyle = isSelected ? 'rgba(228, 30, 63, 0.2)' : 'rgba(228, 30, 63, 0.08)';
          ctx.fill();
          ctx.fillStyle = '#e41e3f';
          ctx.font = `bold ${Math.round(16 / view.scale)}px sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(String(index + 1), pin.x, pin.y);
        }
        ctx.restore();
      });
    }

    if (mode === 'pull' && activePullCircle) {
      ctx.save();
      ctx.beginPath();
      ctx.arc(activePullCircle.x, activePullCircle.y, activePullCircle.radius, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(24, 119, 242, 0.75)';
      ctx.lineWidth = 2.5 / view.scale;
      ctx.stroke();
      ctx.fillStyle = 'rgba(24, 119, 242, 0.12)';
      ctx.fill();
      ctx.restore();
    }
  }

  ctx.restore();
}

function animate(now) {
  renderFrame(now);
  requestAnimationFrame(animate);
}

function screenToDoc(clientX, clientY) {
  const rect = canvas.getBoundingClientRect();
  const sx = clientX - rect.left;
  const sy = clientY - rect.top;
  return {
    x: (sx - view.x) / view.scale,
    y: (sy - view.y) / view.scale,
    sx: sx,
    sy: sy
  };
}

function applyFreehandCrop(layer, docPoints) {
  if (docPoints.length < 3) return;
  saveUndoState();

  const cropCanvas = document.createElement('canvas');
  cropCanvas.width = layer.img.width;
  cropCanvas.height = layer.img.height;
  const cCtx = cropCanvas.getContext('2d');

  const rad = (-layer.rotation * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  cCtx.save();
  cCtx.beginPath();
  docPoints.forEach((pt, idx) => {
    const dx = pt.x - layer.x;
    const dy = pt.y - layer.y;
    let rx = (dx * cos - dy * sin) / layer.scale;
    if (layer.flipH) rx = -rx;
    rx += layer.img.width / 2;
    const ry = (dx * sin + dy * cos) / layer.scale + layer.img.height / 2;
    if (idx === 0) cCtx.moveTo(rx, ry);
    else cCtx.lineTo(rx, ry);
  });
  cCtx.closePath();
  cCtx.clip();
  cCtx.drawImage(layer.img, 0, 0);
  cCtx.restore();

  const croppedImg = new Image();
  croppedImg.onload = () => {
    layer.img = croppedImg;
    layer.baseEffectImg = croppedImg;
    renderComposite();
    exitNoticeMode();
  };
  croppedImg.src = cropCanvas.toDataURL('image/png');
}

function exitNoticeMode() {
  cropPoints = [];
  document.getElementById('cropNoticePanel').classList.add('hidden');
  switchMode('edit');
}

let activePointers = new Map();
let lastPinchDist = null;
let lastPinchCenter = null;
let singleAction = null;
let dragOffset = { x: 0, y: 0 };
let pullDragStart = { x: 0, y: 0 };
let pullCircleOrigin = { x: 0, y: 0 };
let hasSavedDragUndo = false;

canvas.addEventListener('pointerdown', (e) => {
  canvas.setPointerCapture(e.pointerId);
  activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (activePointers.size >= 2) {
    singleAction = null;
    activePullCircle = null;
    for (let p of points) p.grabbed = false;
    const pts = Array.from(activePointers.values());
    lastPinchDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    const rect = canvas.getBoundingClientRect();
    lastPinchCenter = {
      x: ((pts[0].x + pts[1].x) / 2) - rect.left,
      y: ((pts[0].y + pts[1].y) / 2) - rect.top
    };
    return;
  }

  const pos = screenToDoc(e.clientX, e.clientY);

  // タップした色を透明にするモード
  if (mode === 'pickColor' && selectedLayerId) {
    const layer = layers.find(l => l.id === selectedLayerId);
    if (layer) {
      const px = Math.floor(pos.x);
      const py = Math.floor(pos.y);
      if (px >= 0 && px < docWidth && py >= 0 && py < docHeight) {
        const pixel = offCtx.getImageData(px, py, 1, 1).data;
        if (pixel[3] > 0) {
          const hex = '#' + [pixel[0], pixel[1], pixel[2]].map(v => v.toString(16).padStart(2, '0')).join('');
          document.getElementById('chromaColor').value = hex;
          saveUndoState();
          applyPixelEffectToImage(layer.img, 'chroma', (newImg) => {
            layer.img = newImg;
            renderComposite();
            exitNoticeMode();
          }, hex);
          return;
        }
      }
    }
    exitNoticeMode();
    return;
  }

  if (mode === 'crop') {
    singleAction = 'crop';
    cropPoints = [{ x: pos.x, y: pos.y }];
    return;
  }

  if (mode === 'pan') {
    singleAction = 'pan';
    dragOffset = { x: pos.sx - view.x, y: pos.sy - view.y };
    return;
  }

  if (mode === 'edit') {
    for (let i = layers.length - 1; i >= 0; i--) {
      const l = layers[i];
      const hw = (l.img.width * l.scale) / 2;
      const hh = (l.img.height * l.scale) / 2;
      if (Math.abs(pos.x - l.x) <= hw && Math.abs(pos.y - l.y) <= hh) {
        selectLayer(l.id);
        singleAction = 'layer';
        hasSavedDragUndo = false;
        dragOffset = { x: pos.x - l.x, y: pos.y - l.y };
        return;
      }
    }
    singleAction = 'pan';
    dragOffset = { x: pos.sx - view.x, y: pos.sy - view.y };

  } else if (mode === 'pin') {
    singleAction = 'pin';
    for (let i = pinAreas.length - 1; i >= 0; i--) {
      const pin = pinAreas[i];
      if (Math.hypot(pos.x - pin.x, pos.y - pin.y) <= pin.radius) {
        selectedPinId = pin.id;
        document.getElementById('pinRadiusSlider').value = pin.radius;
        dragOffset = { x: pos.x - pin.x, y: pos.y - pin.y };
        return;
      }
    }

    const newPin = {
      id: Date.now() + Math.random(),
      x: pos.x,
      y: pos.y,
      radius: Number(document.getElementById('pinRadiusSlider').value)
    };
    pinAreas.push(newPin);
    selectedPinId = newPin.id;
    dragOffset = { x: 0, y: 0 };

  } else if (mode === 'pull') {
    singleAction = 'pull';
    pullDragStart = { x: pos.x, y: pos.y };
    hasSavedDragUndo = false;

    if (pinAreas.length > 0) {
      let hitPin = null;
      for (let i = pinAreas.length - 1; i >= 0; i--) {
        if (Math.hypot(pos.x - pinAreas[i].x, pos.y - pinAreas[i].y) <= pinAreas[i].radius) {
          hitPin = pinAreas[i];
          break;
        }
      }

      if (!hitPin) {
        singleAction = 'pan';
        dragOffset = { x: pos.sx - view.x, y: pos.sy - view.y };
        return;
      }

      if (freezePull) saveUndoState();
      isDeformed = true;
      const targetPins = syncPins ? pinAreas : [hitPin];
      pullCircleOrigin = { x: hitPin.x, y: hitPin.y };
      activePullCircle = { x: hitPin.x, y: hitPin.y, radius: hitPin.radius };

      for (let p of points) {
        let maxInf = 0;
        for (let pin of targetPins) {
          const distOrig = Math.hypot(p.ox - pin.x, p.oy - pin.y);
          const distCurr = Math.hypot(p.x - pin.x, p.y - pin.y);
          const dist = Math.min(distOrig, distCurr);
          const inf = calcCircleInfluence(dist, pin.radius);
          if (inf > maxInf) maxInf = inf;
        }
        if (maxInf > 0) {
          p.grabbed = true;
          p.influence = maxInf;
          p.startX = p.x;
          p.startY = p.y;
        }
      }
    } else {
      if (freezePull) saveUndoState();
      isDeformed = true;
      pullCircleOrigin = { x: pos.x, y: pos.y };
      activePullCircle = { x: pos.x, y: pos.y, radius: fingerRadius };

      for (let p of points) {
        const distOrig = Math.hypot(p.ox - pos.x, p.oy - pos.y);
        const distCurr = Math.hypot(p.x - pos.x, p.y - pos.y);
        const dist = Math.min(distOrig, distCurr);
        const inf = calcCircleInfluence(dist, fingerRadius);
        if (inf > 0) {
          p.grabbed = true;
          p.influence = inf;
          p.startX = p.x;
          p.startY = p.y;
        }
      }
    }
  }
});

canvas.addEventListener('pointermove', (e) => {
  if (!activePointers.has(e.pointerId)) return;
  activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

  if (activePointers.size >= 2) {
    const pts = Array.from(activePointers.values());
    const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
    const rect = canvas.getBoundingClientRect();
    const center = {
      x: ((pts[0].x + pts[1].x) / 2) - rect.left,
      y: ((pts[0].y + pts[1].y) / 2) - rect.top
    };

    if (lastPinchDist && lastPinchCenter) {
      const zoomFactor = dist / lastPinchDist;
      const newScale = Math.min(Math.max(view.scale * zoomFactor, 0.2), 5.0);
      const actualFactor = newScale / view.scale;

      view.x = center.x - (center.x - view.x) * actualFactor + (center.x - lastPinchCenter.x);
      view.y = center.y - (center.y - view.y) * actualFactor + (center.y - lastPinchCenter.y);
      view.scale = newScale;
      updateZoomLabel();
    }

    lastPinchDist = dist;
    lastPinchCenter = center;
    return;
  }

  const pos = screenToDoc(e.clientX, e.clientY);

  if (singleAction === 'crop') {
    cropPoints.push({ x: pos.x, y: pos.y });
  } else if (singleAction === 'pan') {
    view.x = pos.sx - dragOffset.x;
    view.y = pos.sy - dragOffset.y;
  } else if (singleAction === 'layer' && selectedLayerId) {
    const layer = layers.find(l => l.id === selectedLayerId);
    if (layer) {
      if (!hasSavedDragUndo) {
        saveUndoState();
        hasSavedDragUndo = true;
      }
      layer.x = pos.x - dragOffset.x;
      layer.y = pos.y - dragOffset.y;
      renderComposite();
    }
  } else if (singleAction === 'pin' && selectedPinId) {
    const pin = pinAreas.find(p => p.id === selectedPinId);
    if (pin) {
      pin.x = pos.x - dragOffset.x;
      pin.y = pos.y - dragOffset.y;
    }
  } else if (singleAction === 'pull') {
    const moveX = pos.x - pullDragStart.x;
    const moveY = pos.y - pullDragStart.y;
    if (activePullCircle) {
      activePullCircle.x = pullCircleOrigin.x + moveX;
      activePullCircle.y = pullCircleOrigin.y + moveY;
    }
    for (let p of points) {
      if (p.grabbed) {
        p.x = p.startX + moveX * p.influence;
        p.y = p.startY + moveY * p.influence;
        p.vx = 0;
        p.vy = 0;
      }
    }
  }
});

function handlePointerEnd(e) {
  activePointers.delete(e.pointerId);
  if (activePointers.size < 2) {
    lastPinchDist = null;
    lastPinchCenter = null;
  }
  if (activePointers.size === 0) {
    if (singleAction === 'crop' && selectedLayerId) {
      const layer = layers.find(l => l.id === selectedLayerId);
      if (layer && cropPoints.length > 5) {
        applyFreehandCrop(layer, cropPoints);
      } else {
        exitNoticeMode();
      }
    }
    singleAction = null;
    activePullCircle = null;
    for (let p of points) {
      p.grabbed = false;
    }
  }
}

canvas.addEventListener('pointerup', handlePointerEnd);
canvas.addEventListener('pointercancel', handlePointerEnd);

canvas.addEventListener('wheel', (e) => {
  e.preventDefault();
  const rect = canvas.getBoundingClientRect();
  const mx = e.clientX - rect.left;
  const my = e.clientY - rect.top;
  const zoomFactor = e.deltaY < 0 ? 1.1 : 0.9;
  const newScale = Math.min(Math.max(view.scale * zoomFactor, 0.2), 5.0);
  const actualFactor = newScale / view.scale;

  view.x = mx - (mx - view.x) * actualFactor;
  view.y = my - (my - view.y) * actualFactor;
  view.scale = newScale;
  updateZoomLabel();
}, { passive: false });

document.getElementById('resetViewBtn').addEventListener('click', resetView);

function loadBlobAsResizedImage(blob, callback) {
  if (!blob) return;

  const url = URL.createObjectURL(blob);
  const rawImg = new Image();
  rawImg.onload = () => {
    const maxLoadSize = 900;
    let w = rawImg.width;
    let h = rawImg.height;

    if (w > maxLoadSize || h > maxLoadSize) {
      if (w >= h) {
        h = Math.round((h / w) * maxLoadSize);
        w = maxLoadSize;
      } else {
        w = Math.round((w / h) * maxLoadSize);
        h = maxLoadSize;
      }
    }

    const tempCanvas = document.createElement('canvas');
    tempCanvas.width = w;
    tempCanvas.height = h;
    const tempCtx = tempCanvas.getContext('2d');
    tempCtx.drawImage(rawImg, 0, 0, w, h);
    URL.revokeObjectURL(url);

    const img = new Image();
    img.onload = () => {
      callback(img);
    };
    img.onerror = () => {
      alert('画像の変換に失敗しました。');
    };
    img.src = tempCanvas.toDataURL('image/png');
  };
  rawImg.onerror = () => {
    URL.revokeObjectURL(url);
    alert('画像の読み込みに失敗しました。');
  };
  rawImg.src = url;
}

function addImageLayer(img, nameText) {
  saveUndoState();
  const initialScale = Math.min((docWidth * 0.45) / img.width, (docHeight * 0.45) / img.height, 1.5);
  const newLayer = {
    id: Date.now() + Math.random(),
    name: nameText,
    img: img,
    originalImg: img,
    baseEffectImg: img,
    x: docWidth / 2,
    y: docHeight / 2,
    scale: Number(initialScale.toFixed(2)),
    rotation: 0,
    alpha: 1.0,
    flipH: false
  };
  layers.push(newLayer);
  updateLayerSelectUI();
  selectLayer(newLayer.id);
  renderComposite();
  switchMode('edit');
}

const bgImageInput = document.getElementById('bgImageInput');
bgImageInput.addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  loadBlobAsResizedImage(file, (img) => {
    saveUndoState();
    bgConfig.img = img;
    resizeWorkspace(img.width, img.height, false);
    bgImageInput.value = '';
  });
});

const addLayerInput = document.getElementById('addLayerInput');
addLayerInput.addEventListener('change', (e) => {
  const file = e.target.files && e.target.files[0];
  if (!file) return;
  const labelName = file.name ? file.name.slice(0, 12) : '写真';
  loadBlobAsResizedImage(file, (img) => {
    addImageLayer(img, labelName);
    addLayerInput.value = '';
  });
});

document.getElementById('pasteImgBtn').addEventListener('click', async () => {
  try {
    const items = await navigator.clipboard.read();
    for (const item of items) {
      const imageType = item.types.find(type => type.startsWith('image/'));
      if (imageType) {
        const blob = await item.getType(imageType);
        loadBlobAsResizedImage(blob, (img) => {
          addImageLayer(img, '貼付画像');
        });
        return;
      }
    }
    alert('クリップボードに画像がありません。写真アプリで画像をコピーしてから押してください。');
  } catch (err) {
    alert('画面の何もない場所を長押しして「ペースト」を選んでください。');
  }
});

window.addEventListener('paste', (e) => {
  const items = e.clipboardData && e.clipboardData.items;
  if (!items) return;
  for (let i = 0; i < items.length; i++) {
    if (items[i].type.indexOf('image') !== -1) {
      const blob = items[i].getAsFile();
      loadBlobAsResizedImage(blob, (img) => {
        addImageLayer(img, '貼付画像');
      });
      break;
    }
  }
});

document.getElementById('addTextBtn').addEventListener('click', () => {
  const input = document.getElementById('textInput');
  const text = input.value.trim();
  if (!text) return;

  const color = document.getElementById('textColor').value;
  const isRainbow = document.getElementById('textRainbowCheck').checked;

  const tCanvas = document.createElement('canvas');
  const tCtx = tCanvas.getContext('2d');
  const fontSize = 80;
  tCtx.font = `bold ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  const metrics = tCtx.measureText(text);

  tCanvas.width = Math.ceil(metrics.width) + 40;
  tCanvas.height = fontSize + 40;

  tCtx.font = `bold ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
  tCtx.textAlign = 'center';
  tCtx.textBaseline = 'middle';

  if (isRainbow) {
    const grad = tCtx.createLinearGradient(20, 0, tCanvas.width - 20, 0);
    grad.addColorStop(0, '#ff3b30');
    grad.addColorStop(0.17, '#ff9500');
    grad.addColorStop(0.34, '#ffcc00');
    grad.addColorStop(0.51, '#34c759');
    grad.addColorStop(0.68, '#00c7be');
    grad.addColorStop(0.85, '#007aff');
    grad.addColorStop(1, '#af52de');
    tCtx.fillStyle = grad;
  } else {
    tCtx.fillStyle = color;
  }

  tCtx.fillText(text, tCanvas.width / 2, tCanvas.height / 2);

  const img = new Image();
  img.onload = () => {
    addImageLayer(img, `文字:${text.slice(0, 8)}`);
    input.value = '';
  };
  img.src = tCanvas.toDataURL('image/png');
});

document.getElementById('createBgBtn').addEventListener('click', () => {
  saveUndoState();
  const aspect = document.getElementById('aspectSelect').value;
  const [aw, ah] = aspect.split(':').map(Number);
  bgConfig.img = null;
  bgConfig.type = document.getElementById('bgTypeSelect').value;
  bgConfig.color1 = document.getElementById('bgColor1').value;
  bgConfig.color2 = document.getElementById('bgColor2').value;
  resizeWorkspace(aw * 200, ah * 200, false);
});

function updateLayerSelectUI() {
  const select = document.getElementById('layerSelect');
  const controls = document.getElementById('layerControls');
  select.innerHTML = '';

  if (layers.length === 0) {
    controls.classList.add('hidden');
    selectedLayerId = null;
    return;
  }

  controls.classList.remove('hidden');
  layers.forEach((l, idx) => {
    const opt = document.createElement('option');
    opt.value = l.id;
    opt.textContent = `レイヤー${idx + 1}: ${l.name}`;
    select.appendChild(opt);
  });
}

function selectLayer(id) {
  selectedLayerId = Number(id);
  document.getElementById('layerSelect').value = selectedLayerId;
  const layer = layers.find(l => l.id === selectedLayerId);
  if (layer) {
    document.getElementById('layerScale').value = layer.scale;
    document.getElementById('layerRotate').value = layer.rotation;
    document.getElementById('layerAlpha').value = layer.alpha !== undefined ? layer.alpha : 1.0;
  }
}

document.getElementById('layerSelect').addEventListener('change', (e) => {
  selectLayer(e.target.value);
});

const layerScaleInput = document.getElementById('layerScale');
layerScaleInput.addEventListener('pointerdown', () => saveUndoState());
layerScaleInput.addEventListener('input', (e) => {
  const layer = layers.find(l => l.id === selectedLayerId);
  if (layer) {
    layer.scale = Number(e.target.value);
    renderComposite();
  }
});

const layerRotateInput = document.getElementById('layerRotate');
layerRotateInput.addEventListener('pointerdown', () => saveUndoState());
layerRotateInput.addEventListener('input', (e) => {
  const layer = layers.find(l => l.id === selectedLayerId);
  if (layer) {
    layer.rotation = Number(e.target.value);
    renderComposite();
  }
});

const layerAlphaInput = document.getElementById('layerAlpha');
layerAlphaInput.addEventListener('pointerdown', () => saveUndoState());
layerAlphaInput.addEventListener('input', (e) => {
  const layer = layers.find(l => l.id === selectedLayerId);
  if (layer) {
    layer.alpha = Number(e.target.value);
    renderComposite();
  }
});

document.getElementById('flipHBtn').addEventListener('click', () => {
  const layer = layers.find(l => l.id === selectedLayerId);
  if (layer) {
    saveUndoState();
    layer.flipH = !layer.flipH;
    renderComposite();
  }
});

document.getElementById('pickTransparentBtn').addEventListener('click', () => {
  if (!selectedLayerId) return;
  mode = 'pickColor';
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  document.getElementById('pullOptions').classList.add('hidden');
  document.getElementById('noticeText').textContent = '👆 透明にしたい背景色の部分をタップしてください';
  document.getElementById('cropNoticePanel').classList.remove('hidden');
});

document.getElementById('applyChromaBtn').addEventListener('click', () => {
  const layer = layers.find(l => l.id === selectedLayerId);
  if (layer) {
    saveUndoState();
    const hex = document.getElementById('chromaColor').value;
    applyPixelEffectToImage(layer.img, 'chroma', (newImg) => {
      layer.img = newImg;
      renderComposite();
    }, hex);
  }
});

document.getElementById('invertLayerBtn').addEventListener('click', () => {
  const layer = layers.find(l => l.id === selectedLayerId);
  if (layer) {
    saveUndoState();
    applyPixelEffectToImage(layer.img, 'invert', (newImg) => {
      layer.img = newImg;
      renderComposite();
    });
  }
});

document.getElementById('grayLayerBtn').addEventListener('click', () => {
  const layer = layers.find(l => l.id === selectedLayerId);
  if (layer) {
    saveUndoState();
    applyPixelEffectToImage(layer.img, 'grayscale', (newImg) => {
      layer.img = newImg;
      renderComposite();
    });
  }
});

document.getElementById('resetFilterBtn').addEventListener('click', () => {
  const layer = layers.find(l => l.id === selectedLayerId);
  if (layer && layer.baseEffectImg) {
    saveUndoState();
    layer.img = layer.baseEffectImg;
    renderComposite();
  }
});

document.getElementById('cropModeBtn').addEventListener('click', () => {
  if (!selectedLayerId) return;
  mode = 'crop';
  cropPoints = [];
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  document.getElementById('pullOptions').classList.add('hidden');
  document.getElementById('noticeText').textContent = '✂️ 切り抜き中：残したい部分を指でなぞって囲んでください（指を離すと切り抜かれます）';
  document.getElementById('cropNoticePanel').classList.remove('hidden');
});

document.getElementById('cancelCropBtn').addEventListener('click', exitNoticeMode);

document.getElementById('resetCropBtn').addEventListener('click', () => {
  const layer = layers.find(l => l.id === selectedLayerId);
  if (layer && layer.originalImg) {
    saveUndoState();
    layer.img = layer.originalImg;
    layer.baseEffectImg = layer.originalImg;
    renderComposite();
  }
});

document.getElementById('layerDupBtn').addEventListener('click', () => {
  const layer = layers.find(l => l.id === selectedLayerId);
  if (layer) {
    saveUndoState();
    const copy = {
      ...layer,
      id: Date.now() + Math.random(),
      name: `${layer.name}(複製)`,
      x: layer.x + 30,
      y: layer.y + 30
    };
    layers.push(copy);
    updateLayerSelectUI();
    selectLayer(copy.id);
    renderComposite();
  }
});

document.getElementById('layerUpBtn').addEventListener('click', () => {
  const idx = layers.findIndex(l => l.id === selectedLayerId);
  if (idx >= 0 && idx < layers.length - 1) {
    saveUndoState();
    [layers[idx], layers[idx + 1]] = [layers[idx + 1], layers[idx]];
    updateLayerSelectUI();
    selectLayer(selectedLayerId);
    renderComposite();
  }
});

document.getElementById('layerDownBtn').addEventListener('click', () => {
  const idx = layers.findIndex(l => l.id === selectedLayerId);
  if (idx > 0) {
    saveUndoState();
    [layers[idx], layers[idx - 1]] = [layers[idx - 1], layers[idx]];
    updateLayerSelectUI();
    selectLayer(selectedLayerId);
    renderComposite();
  }
});

document.getElementById('layerDeleteBtn').addEventListener('click', () => {
  saveUndoState();
  layers = layers.filter(l => l.id !== selectedLayerId);
  updateLayerSelectUI();
  if (layers.length > 0) selectLayer(layers[layers.length - 1].id);
  renderComposite();
});

function switchMode(newMode) {
  mode = newMode;
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  document.getElementById('pullOptions').classList.add('hidden');
  document.getElementById('cropNoticePanel').classList.add('hidden');

  if (mode === 'edit') {
    document.getElementById('tabEdit').classList.add('active');
  } else if (mode === 'pan') {
    document.getElementById('tabPan').classList.add('active');
  } else if (mode === 'pin') {
    document.getElementById('tabPin').classList.add('active');
    document.getElementById('pullOptions').classList.remove('hidden');
  } else if (mode === 'pull') {
    document.getElementById('tabPull').classList.add('active');
    document.getElementById('pullOptions').classList.remove('hidden');
  }
}

document.getElementById('tabEdit').addEventListener('click', () => switchMode('edit'));
document.getElementById('tabPan').addEventListener('click', () => switchMode('pan'));
document.getElementById('tabPin').addEventListener('click', () => switchMode('pin'));
document.getElementById('tabPull').addEventListener('click', () => switchMode('pull'));

document.getElementById('globalInvertCheck').addEventListener('change', (e) => {
  saveUndoState();
  globalInvert = e.target.checked;
  renderComposite();
});

document.getElementById('hideGuidesCheck').addEventListener('change', (e) => {
  hideGuides = e.target.checked;
});

document.getElementById('freezePullCheck').addEventListener('change', (e) => {
  freezePull = e.target.checked;
});

document.getElementById('syncPinsCheck').addEventListener('change', (e) => {
  syncPins = e.target.checked;
});

document.getElementById('roundnessSlider').addEventListener('input', (e) => {
  roundness = Number(e.target.value);
});

document.getElementById('fingerRadiusSlider').addEventListener('input', (e) => {
  fingerRadius = Number(e.target.value);
});

document.getElementById('pinRadiusSlider').addEventListener('input', (e) => {
  const newRadius = Number(e.target.value);
  if (selectedPinId) {
    const pin = pinAreas.find(p => p.id === selectedPinId);
    if (pin) pin.radius = newRadius;
  }
});

const springSlider = document.getElementById('springSlider');
const bounceSlider = document.getElementById('bounceSlider');

springSlider.addEventListener('input', (e) => {
  returnSpeed = Number(e.target.value);
});

bounceSlider.addEventListener('input', (e) => {
  bounceAmount = Number(e.target.value);
});

document.getElementById('presetRubberBtn').addEventListener('click', () => {
  returnSpeed = 0.85;
  bounceAmount = 0.25;
  springSlider.value = returnSpeed;
  bounceSlider.value = bounceAmount;
});

document.getElementById('presetSlimeBtn').addEventListener('click', () => {
  returnSpeed = 0.22;
  bounceAmount = 0.80;
  springSlider.value = returnSpeed;
  bounceSlider.value = bounceAmount;
});

document.getElementById('presetSlowBtn').addEventListener('click', () => {
  returnSpeed = 0.04;
  bounceAmount = 0.15;
  springSlider.value = returnSpeed;
  bounceSlider.value = bounceAmount;
});

document.getElementById('resetDeformBtn').addEventListener('click', () => {
  saveUndoState();
  initMesh();
});

document.getElementById('deleteOnePinBtn').addEventListener('click', () => {
  if (selectedPinId) {
    pinAreas = pinAreas.filter(p => p.id !== selectedPinId);
    selectedPinId = pinAreas.length > 0 ? pinAreas[pinAreas.length - 1].id : null;
  }
});

document.getElementById('clearPinBtn').addEventListener('click', () => {
  pinAreas = [];
  selectedPinId = null;
});

document.getElementById('saveBtn').addEventListener('click', () => {
  const exportCanvas = document.createElement('canvas');
  exportCanvas.width = docWidth;
  exportCanvas.height = docHeight;
  const exportCtx = exportCanvas.getContext('2d');

  // 保存時は市松模様を描画せず、透明背景のままPNG出力する
  if (!isDeformed) {
    exportCtx.drawImage(offCanvas, 0, 0);
  } else {
    drawDeformedMesh(exportCtx);
  }

  exportCanvas.toBlob((blob) => {
    if (!blob) {
      alert('画像の生成に失敗しました。');
      return;
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `edited-photo-${Date.now()}.png`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, 'image/png');
});

viewport.addEventListener('dragover', (e) => {
  e.preventDefault();
  viewport.style.outline = '4px dashed #1877f2';
});

viewport.addEventListener('dragleave', () => {
  viewport.style.outline = 'none';
});

viewport.addEventListener('drop', (e) => {
  e.preventDefault();
  viewport.style.outline = 'none';
  const files = e.dataTransfer && e.dataTransfer.files;
  if (files && files.length > 0) {
    for (let i = 0; i < files.length; i++) {
      if (files[i].type.startsWith('image/')) {
        loadBlobAsResizedImage(files[i], (img) => {
          addImageLayer(img, files[i].name.slice(0, 12) || 'ドロップ画像');
        });
      }
    }
  }
});

window.addEventListener('resize', () => {
  resetView();
});

// 初期起動
resizeWorkspace(800, 800, false);
requestAnimationFrame(animate);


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
