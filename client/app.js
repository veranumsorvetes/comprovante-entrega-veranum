// Comprovante de Entrega — Veranum Indústria (cliente vanilla).
//
// Fluxo: PIN → número da venda → fotografar o canhoto (a câmera abre
// direto, a foto não passa pela galeria) → a foto abre em tamanho grande
// para confirmar a legibilidade, com zoom e aviso de foto tremida → enviar.
// Ao concluir, volta sozinho para a tela de novo lançamento.
//
// Portado do artefato da Muse (~/workspace/ts-spaces/comprovante-de-entrega/),
// sem Ajustes em lugar nenhum (decisão do David, 10/12/2026).

const TOKEN_KEY = "comprovante-entrega-token";
const MAX_PHOTOS = 4;

const $ = (id) => document.getElementById(id);
const els = {
  pinScreen: $("pin-screen"),
  mainScreen: $("main-screen"),
  successScreen: $("success-screen"),
  preview: $("preview"),
  pinTitle: $("pin-title"),
  pinSubtitle: $("pin-subtitle"),
  pinDots: $("pin-dots"),
  pinError: $("pin-error"),
  pinPad: $("pin-pad"),
  pinSubmit: $("pin-submit"),
  orderInput: $("order-number"),
  orderError: $("order-error"),
  photoCount: $("photo-count"),
  thumbs: $("thumbs"),
  captureButtons: $("capture-buttons"),
  cameraBtn: $("camera-btn"),
  cameraLabel: $("camera-label"),
  galleryBtn: $("gallery-btn"),
  photoError: $("photo-error"),
  sendBtn: $("send-btn"),
  sendLabel: $("send-label"),
  submitError: $("submit-error"),
  historyEmpty: $("history-empty"),
  historyList: $("history-list"),
  lockBtn: $("lock-btn"),
  successOrder: $("success-order"),
  successCount: $("success-count"),
  successStatus: $("success-status"),
  previewFrame: $("preview-frame"),
  previewImg: $("preview-img"),
  previewWarn: $("preview-warn"),
  previewOk: $("preview-ok"),
  previewClose: $("preview-close"),
  zoomIn: $("zoom-in"),
  zoomOut: $("zoom-out"),
  actionsPending: $("preview-actions-pending"),
  actionsExisting: $("preview-actions-existing"),
  previewAccept: $("preview-accept"),
  previewRetakePending: $("preview-retake-pending"),
  previewDone: $("preview-done"),
  previewRetakeExisting: $("preview-retake-existing"),
  previewRemove: $("preview-remove"),
  cameraInput: $("camera-input"),
  galleryInput: $("gallery-input"),
};

const state = {
  token: null,
  pinSet: false,
  unlocked: false,
  orderNumber: "",
  photos: [], // { dataUrl, dataBase64, blurry }
  pending: null, // foto recém-capturada aguardando confirmação
  preview: null, // { kind: "pending" } | { kind: "existing", index } | null
  submitted: null, // { orderNumber, photoCount, status }
  submitting: false,
  history: [],
  historyTimer: null,
};

function api(path, { method = "GET", body = null, token = null } = {}) {
  const headers = { "Content-Type": "application/json" };
  const t = token ?? state.token;
  if (t) headers["x-pin-token"] = t;
  return fetch(path, {
    method,
    headers,
    body: body === null ? undefined : JSON.stringify(body),
  }).then(async (res) => {
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Algo não saiu como esperado. Tente novamente.");
    return data;
  });
}

function show(screen) {
  for (const el of [els.pinScreen, els.mainScreen, els.successScreen]) el.classList.add("hidden");
  if (screen) screen.classList.remove("hidden");
  window.scrollTo({ top: 0 });
}

function showError(el, msg) {
  if (!msg) { el.classList.add("hidden"); el.textContent = ""; return; }
  el.textContent = msg;
  el.classList.remove("hidden");
}

/* ------------------------------------------------- processamento da foto */

// Reduz a captura para no máximo 1600px (JPEG) e estima a nitidez pela
// variância do Laplaciano numa cópia 256px em tons de cinza: documentos
// focados ficam nas centenas; tremidos/embaçados caem abaixo de ~90.
// O resultado só gera um aviso — quem decide é a pessoa na entrega.
function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("decode"));
    img.src = src;
  });
}

async function processPhoto(file) {
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await loadImage(objectUrl);
    const maxSide = 1600;
    const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
    const w = Math.max(1, Math.round(img.naturalWidth * scale));
    const h = Math.max(1, Math.round(img.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const cx = canvas.getContext("2d");
    if (!cx) throw new Error("canvas");
    cx.drawImage(img, 0, 0, w, h);
    const dataUrl = canvas.toDataURL("image/jpeg", 0.85);

    const sw = 256;
    const sh = Math.max(2, Math.round((h * sw) / w));
    const small = document.createElement("canvas");
    small.width = sw;
    small.height = sh;
    const scx = small.getContext("2d", { willReadFrequently: true });
    let blurry = false;
    if (scx) {
      scx.drawImage(canvas, 0, 0, sw, sh);
      const px = scx.getImageData(0, 0, sw, sh).data;
      const gray = new Float32Array(sw * sh);
      for (let i = 0; i < sw * sh; i++) {
        gray[i] = 0.299 * (px[i * 4] ?? 0) + 0.587 * (px[i * 4 + 1] ?? 0) + 0.114 * (px[i * 4 + 2] ?? 0);
      }
      let sum = 0;
      let count = 0;
      const lap = [];
      for (let y = 1; y < sh - 1; y++) {
        for (let x = 1; x < sw - 1; x++) {
          const idx = y * sw + x;
          const v = 4 * (gray[idx] ?? 0) - (gray[idx - 1] ?? 0) - (gray[idx + 1] ?? 0) - (gray[idx - sw] ?? 0) - (gray[idx + sw] ?? 0);
          lap.push(v);
          sum += v;
          count++;
        }
      }
      if (count > 0) {
        const mean = sum / count;
        let acc = 0;
        for (const v of lap) acc += (v - mean) * (v - mean);
        blurry = acc / count < 90;
      }
    }
    return { dataUrl, dataBase64: dataUrl.split(",")[1] ?? "", blurry };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

/* ------------------------------------------------------------------ PIN */

// Teclado numérico do PIN (4 a 6 dígitos, discreto, como o painel da Sara).
const pinFlow = {
  step: 0,
  steps: [],
  firstPin: "",
  value: "",
  busy: false,
  localError: "",
  serverError: "",
  submitLabel: "Entrar",
  onComplete: null,
};

function renderPinPad() {
  const dots = els.pinDots;
  dots.innerHTML = "";
  dots.classList.remove("pin-shake");
  if (pinFlow.value.length === 0) {
    const hint = document.createElement("span");
    hint.className = "hint";
    hint.textContent = "PIN de 4 a 6 dígitos";
    dots.appendChild(hint);
  } else {
    for (let i = 0; i < pinFlow.value.length; i++) {
      const d = document.createElement("span");
      d.className = "dot";
      dots.appendChild(d);
    }
  }
  const error = pinFlow.localError || pinFlow.serverError;
  if (error) {
    showError(els.pinError, error);
    dots.classList.add("pin-shake");
    pinFlow.value = "";
    // redesenha os pontos vazios depois do shake — só se o usuário
    // ainda não começou a digitar o PIN novo.
    setTimeout(() => {
      if (pinFlow.value.length > 0) return;
      dots.innerHTML = "";
      const hint = document.createElement("span");
      hint.className = "hint";
      hint.textContent = "PIN de 4 a 6 dígitos";
      dots.appendChild(hint);
    }, 450);
  } else {
    showError(els.pinError, "");
  }
  const current = pinFlow.steps[pinFlow.step] ?? pinFlow.steps[0];
  els.pinTitle.textContent = current.title;
  els.pinSubtitle.textContent = current.subtitle;
  els.pinSubmit.textContent = pinFlow.busy
    ? "Conferindo…"
    : pinFlow.step < pinFlow.steps.length - 1
      ? "Continuar"
      : pinFlow.submitLabel;
  els.pinSubmit.disabled = pinFlow.busy || pinFlow.value.length < 4;
}

function buildPinPad() {
  els.pinPad.innerHTML = "";
  for (const d of ["1", "2", "3", "4", "5", "6", "7", "8", "9"]) {
    const b = document.createElement("button");
    b.type = "button";
    b.setAttribute("aria-label", `Dígito ${d}`);
    b.textContent = d;
    b.addEventListener("click", () => {
      if (pinFlow.value.length < 6) pinFlow.value += d;
      renderPinPad();
    });
    els.pinPad.appendChild(b);
  }
  els.pinPad.appendChild(document.createElement("span"));
  const zero = document.createElement("button");
  zero.type = "button";
  zero.setAttribute("aria-label", "Dígito 0");
  zero.textContent = "0";
  zero.addEventListener("click", () => {
    if (pinFlow.value.length < 6) pinFlow.value += "0";
    renderPinPad();
  });
  els.pinPad.appendChild(zero);
  const del = document.createElement("button");
  del.type = "button";
  del.setAttribute("aria-label", "Apagar último dígito");
  del.innerHTML = "⌫";
  del.addEventListener("click", () => {
    pinFlow.value = pinFlow.value.slice(0, -1);
    renderPinPad();
  });
  els.pinPad.appendChild(del);
}

function startPinFlow({ steps, submitLabel, onComplete }) {
  pinFlow.step = 0;
  pinFlow.steps = steps;
  pinFlow.firstPin = "";
  pinFlow.value = "";
  pinFlow.busy = false;
  pinFlow.localError = "";
  pinFlow.serverError = "";
  pinFlow.submitLabel = submitLabel;
  pinFlow.onComplete = onComplete;
  buildPinPad();
  renderPinPad();
  show(els.pinScreen);
}

els.pinSubmit.addEventListener("click", async () => {
  const pin = pinFlow.value;
  if (pin.length < 4 || pinFlow.busy) return;
  if (pinFlow.step < pinFlow.steps.length - 1) {
    pinFlow.firstPin = pin;
    pinFlow.localError = "";
    pinFlow.value = "";
    pinFlow.step += 1;
    renderPinPad();
    return;
  }
  if (pinFlow.steps.length > 1 && pin !== pinFlow.firstPin) {
    pinFlow.localError = "Os PINs não conferem. Vamos tentar de novo.";
    pinFlow.firstPin = "";
    pinFlow.value = "";
    pinFlow.step = 0;
    renderPinPad();
    return;
  }
  pinFlow.busy = true;
  renderPinPad();
  try {
    await pinFlow.onComplete(pin);
  } finally {
    pinFlow.busy = false;
    renderPinPad();
  }
});

function storeToken(token) {
  state.token = token;
  try {
    if (token) sessionStorage.setItem(TOKEN_KEY, token);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    /* sem session storage: o token vive só na memória */
  }
}

function lock() {
  const token = state.token;
  if (token) api("/api/pin-logout", { method: "POST", token }).catch(() => undefined);
  storeToken(null);
  state.unlocked = false;
  stopHistoryPolling();
  enterPinScreen();
}

async function enterPinScreen() {
  let status;
  try {
    status = await api("/api/pin-status");
  } catch {
    els.pinTitle.textContent = "Não foi possível carregar o site agora.";
    els.pinSubtitle.textContent = "Feche e abra de novo.";
    show(els.pinScreen);
    return;
  }
  state.pinSet = status.pinSet;
  if (!status.pinSet) {
    startPinFlow({
      steps: [
        { title: "Crie o PIN de acesso", subtitle: "Este PIN libera o site no celular de quem faz as entregas. Guarde bem: ele não fica visível para ninguém." },
        { title: "Confirme o PIN", subtitle: "Digite o mesmo PIN mais uma vez para confirmar." },
      ],
      submitLabel: "Criar PIN e entrar",
      onComplete: async (pin) => {
        try {
          const r = await api("/api/pin-setup", { method: "POST", body: { pin } });
          storeToken(r.token);
          state.unlocked = true;
          enterMainScreen();
        } catch (err) {
          pinFlow.serverError = err.message;
          pinFlow.step = 0;
          pinFlow.firstPin = "";
          renderPinPad();
        }
      },
    });
  } else {
    startPinFlow({
      steps: [{ title: "Site bloqueado", subtitle: "Digite o PIN para registrar um comprovante de entrega." }],
      submitLabel: "Entrar",
      onComplete: async (pin) => {
        try {
          const r = await api("/api/pin-verify", { method: "POST", body: { pin } });
          storeToken(r.token);
          state.unlocked = true;
          pinFlow.serverError = "";
          enterMainScreen();
        } catch {
          pinFlow.serverError = "PIN incorreto. Tente novamente.";
          pinFlow.step = 0;
          pinFlow.firstPin = "";
          renderPinPad();
        }
      },
    });
  }
}

/* ------------------------------------------------------------ tela principal */

function renderMain() {
  els.orderInput.value = state.orderNumber;
  els.photoCount.textContent = state.photos.length > 0 ? `· ${state.photos.length} de ${MAX_PHOTOS}` : "";
  els.cameraLabel.textContent = state.photos.length === 0 ? "Fotografar o canhoto" : "Fotografar outra página";
  els.captureButtons.style.display = state.photos.length < MAX_PHOTOS ? "" : "none";

  els.thumbs.innerHTML = "";
  if (state.photos.length > 0) {
    els.thumbs.classList.remove("hidden");
    state.photos.forEach((photo, i) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "thumb";
      b.setAttribute("aria-label", `Conferir a foto ${i + 1} em tamanho grande`);
      const img = document.createElement("img");
      img.src = photo.dataUrl;
      img.alt = `Foto ${i + 1} do canhoto`;
      b.appendChild(img);
      if (photo.blurry) {
        const badge = document.createElement("span");
        badge.className = "warn-badge";
        badge.innerHTML = "⚠";
        b.appendChild(badge);
      }
      b.addEventListener("click", () => openPreview({ kind: "existing", index: i }));
      els.thumbs.appendChild(b);
    });
  } else {
    els.thumbs.classList.add("hidden");
  }
  els.sendLabel.textContent = state.submitting ? "Enviando…" : "Enviar comprovante";
  els.sendBtn.disabled = state.submitting;
}

function renderHistory() {
  const list = state.history;
  els.historyEmpty.classList.toggle("hidden", list.length > 0);
  els.historyList.innerHTML = "";
  for (const r of list) {
    const li = document.createElement("li");
    const title = document.createElement("span");
    title.textContent = `Venda ${r.orderNumber}`;
    li.appendChild(title);
    const st = document.createElement("span");
    st.className = "st" + (r.status === "erro" ? " err" : r.status === "enviado" ? " ok" : "");
    st.textContent =
      r.status === "enviado" ? "Guardado no Drive" :
      r.status === "erro" ? "Falha no envio ao Drive — toque para tentar de novo" :
      r.status === "expirado" ? "Foto apagada após 180 dias" :
      "Guardando no Drive…";
    li.appendChild(st);
    if (r.status === "erro") {
      li.style.cursor = "pointer";
      li.addEventListener("click", async () => {
        try {
          await api(`/api/receipts/${r.id}/retry`, { method: "POST" });
          await refreshHistory();
        } catch (err) {
          showError(els.submitError, err.message);
        }
      });
    }
    els.historyList.appendChild(li);
  }
}

async function refreshHistory() {
  try {
    const data = await api("/api/receipts?limit=30");
    state.history = data.receipts;
    renderHistory();
  } catch {
    /* sem internet agora: o histórico volta na próxima atualização */
  }
}

function startHistoryPolling() {
  stopHistoryPolling();
  const tick = async () => {
    await refreshHistory();
    const pending = state.history.some((r) => r.status === "pendente");
    state.historyTimer = setTimeout(tick, pending ? 5000 : 30000);
  };
  tick();
}

function stopHistoryPolling() {
  if (state.historyTimer) clearTimeout(state.historyTimer);
  state.historyTimer = null;
}

function enterMainScreen() {
  state.orderNumber = "";
  state.photos = [];
  state.pending = null;
  state.preview = null;
  state.submitted = null;
  state.submitting = false;
  showError(els.orderError, "");
  showError(els.photoError, "");
  showError(els.submitError, "");
  renderMain();
  renderHistory();
  show(els.mainScreen);
  startHistoryPolling();
}

els.orderInput.addEventListener("input", (e) => {
  state.orderNumber = e.target.value;
  showError(els.orderError, "");
});

els.lockBtn.addEventListener("click", lock);

/* ------------------------------------------------------------- captura */

let retakeTarget = null; // null | { kind: "pending" } | { kind: "existing", index }

function openCamera(target) {
  retakeTarget = target;
  els.cameraInput.click();
}

els.cameraBtn.addEventListener("click", () => openCamera(null));
els.galleryBtn.addEventListener("click", () => els.galleryInput.click());

async function handleFile(event) {
  const file = event.target.files?.[0];
  event.target.value = "";
  if (!file) return;
  showError(els.photoError, "");
  try {
    const photo = await processPhoto(file);
    const target = retakeTarget;
    retakeTarget = null;
    if (target?.kind === "existing") {
      state.photos = state.photos.map((p, i) => (i === target.index ? photo : p));
      renderMain();
      openPreview({ kind: "existing", index: target.index });
    } else {
      state.pending = photo;
      openPreview({ kind: "pending" });
    }
  } catch {
    retakeTarget = null;
    showError(els.photoError, "Não consegui ler essa foto. Tente fotografar de novo.");
  }
}

els.cameraInput.addEventListener("change", handleFile);
els.galleryInput.addEventListener("change", handleFile);

/* -------------------------------------------------------------- envio */

els.sendBtn.addEventListener("click", async () => {
  if (state.submitting) return;
  if (!state.orderNumber.trim()) {
    showError(els.orderError, "Digite o número da venda antes de enviar.");
    els.orderInput.focus();
    return;
  }
  if (state.photos.length === 0) {
    showError(els.photoError, "Fotografe o canhoto assinado antes de enviar.");
    return;
  }
  state.submitting = true;
  renderMain();
  showError(els.submitError, "");
  try {
    const data = await api("/api/receipts", {
      method: "POST",
      body: {
        orderNumber: state.orderNumber.trim(),
        photos: state.photos.map((p) => ({ dataBase64: p.dataBase64, mimeType: "image/jpeg" })),
      },
    });
    state.submitted = {
      orderNumber: data.receipt.orderNumber,
      photoCount: data.receipt.photoCount,
      status: data.receipt.status,
    };
    showSuccess();
    await refreshHistory();
  } catch (err) {
    showError(els.submitError, "Não foi possível enviar agora. Confira a internet e tente novamente — as fotos continuam aqui.");
  } finally {
    state.submitting = false;
    renderMain();
  }
});

/* ------------------------------------------------------------- sucesso */

// Logo após o carimbo, volta direto para o formulário de novo lançamento:
// o upload ao Drive continua em segundo plano e o status final aparece
// em "Últimos comprovantes" — ninguém espera parado nesta tela.
function showSuccess() {
  const s = state.submitted;
  els.successOrder.textContent = `Venda ${s.orderNumber}`;
  els.successCount.textContent = `${s.photoCount} ${s.photoCount === 1 ? "foto" : "fotos"} do canhoto assinado`;
  const box = els.successStatus;
  box.className = "status";
  if (s.status === "enviado") {
    box.classList.add("ok");
    box.textContent = "✓ Guardado no Drive, na pasta do mês.";
  } else if (s.status === "erro") {
    box.classList.add("err");
    box.textContent = "⚠ O envio ao Drive falhou. Avise o David para conferir.";
  } else {
    box.textContent = "🕐 Guardando no Drive em segundo plano — já pode registrar a próxima entrega.";
  }
  show(els.successScreen);
  setTimeout(() => {
    state.submitted = null;
    enterMainScreen();
  }, 2500);
}

/* ------------------------------------------- prévia da foto com zoom */

// Zoom: pinça de dois dedos, toque duplo (1x ↔ 2,5x), arrastar quando
// ampliado, roda do mouse e botões +/− até 5x — igual ao artefato.
const zoom = {
  scale: 1,
  offset: { x: 0, y: 0 },
  pointers: new Map(),
  startDistance: 0,
  startScale: 1,
  startMid: { x: 0, y: 0 },
  startOffset: { x: 0, y: 0 },
  lastTapAt: 0,
  lastTapPos: { x: 0, y: 0 },
  moved: false,
};

function clampOffset(x, y, s) {
  const frame = els.previewFrame;
  if (!frame || s <= 1) return { x: 0, y: 0 };
  const maxX = ((s - 1) * frame.clientWidth) / 2;
  const maxY = ((s - 1) * frame.clientHeight) / 2;
  return {
    x: Math.min(maxX, Math.max(-maxX, x)),
    y: Math.min(maxY, Math.max(-maxY, y)),
  };
}

function applyZoom(next, keepOffset = true) {
  const s = Math.min(5, Math.max(1, next));
  zoom.scale = s;
  zoom.offset = s <= 1 || !keepOffset ? { x: 0, y: 0 } : clampOffset(zoom.offset.x, zoom.offset.y, s);
  renderZoom();
}

function renderZoom() {
  els.previewImg.style.transform = `translate(${zoom.offset.x}px, ${zoom.offset.y}px) scale(${zoom.scale})`;
  els.zoomOut.disabled = zoom.scale <= 1;
  els.zoomIn.disabled = zoom.scale >= 5;
}

function resetZoom() {
  zoom.scale = 1;
  zoom.offset = { x: 0, y: 0 };
  zoom.pointers.clear();
  renderZoom();
}

els.previewFrame.addEventListener("pointerdown", (e) => {
  e.currentTarget.setPointerCapture(e.pointerId);
  zoom.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  zoom.moved = false;
  if (zoom.pointers.size === 2) {
    const [a, b] = [...zoom.pointers.values()];
    if (a && b) {
      zoom.startDistance = Math.hypot(a.x - b.x, a.y - b.y);
      zoom.startMid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
      zoom.startScale = zoom.scale;
      zoom.startOffset = zoom.offset;
    }
  } else if (zoom.pointers.size === 1) {
    zoom.startOffset = zoom.offset;
    zoom.startMid = { x: e.clientX, y: e.clientY };
  }
});

els.previewFrame.addEventListener("pointermove", (e) => {
  if (!zoom.pointers.has(e.pointerId)) return;
  zoom.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (zoom.pointers.size === 2) {
    const [a, b] = [...zoom.pointers.values()];
    if (!a || !b || zoom.startDistance === 0) return;
    const distance = Math.hypot(a.x - b.x, a.y - b.y);
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const next = Math.min(5, Math.max(1, zoom.startScale * (distance / zoom.startDistance)));
    zoom.moved = true;
    zoom.scale = next;
    zoom.offset = clampOffset(
      zoom.startOffset.x + (mid.x - zoom.startMid.x),
      zoom.startOffset.y + (mid.y - zoom.startMid.y),
      next,
    );
    renderZoom();
  } else if (zoom.pointers.size === 1 && zoom.scale > 1) {
    const dx = e.clientX - zoom.startMid.x;
    const dy = e.clientY - zoom.startMid.y;
    if (Math.abs(dx) + Math.abs(dy) > 4) zoom.moved = true;
    zoom.offset = clampOffset(zoom.startOffset.x + dx, zoom.startOffset.y + dy, zoom.scale);
    renderZoom();
  }
});

function previewPointerUp(e) {
  const wasTap = zoom.pointers.size === 1 && !zoom.moved;
  zoom.pointers.delete(e.pointerId);
  if (zoom.pointers.size === 1) {
    const [remaining] = [...zoom.pointers.values()];
    if (remaining) {
      zoom.startMid = { x: remaining.x, y: remaining.y };
      zoom.startOffset = zoom.offset;
    }
  }
  if (wasTap) {
    const now = Date.now();
    const nearLast =
      Math.abs(e.clientX - zoom.lastTapPos.x) < 40 && Math.abs(e.clientY - zoom.lastTapPos.y) < 40;
    if (now - zoom.lastTapAt < 350 && nearLast) {
      applyZoom(zoom.scale > 1 ? 1 : 2.5, false);
      zoom.lastTapAt = 0;
    } else {
      zoom.lastTapAt = now;
      zoom.lastTapPos = { x: e.clientX, y: e.clientY };
    }
  }
}

els.previewFrame.addEventListener("pointerup", previewPointerUp);
els.previewFrame.addEventListener("pointercancel", previewPointerUp);
els.previewFrame.addEventListener("wheel", (e) => {
  e.preventDefault();
  applyZoom(zoom.scale * (e.deltaY < 0 ? 1.15 : 0.87));
}, { passive: false });
els.zoomIn.addEventListener("click", () => applyZoom(zoom.scale + 0.5));
els.zoomOut.addEventListener("click", () => applyZoom(zoom.scale - 0.5));

function previewPhoto() {
  if (!state.preview) return null;
  if (state.preview.kind === "pending") return state.pending;
  return state.photos[state.preview.index] ?? null;
}

function openPreview(target) {
  state.preview = target;
  const photo = previewPhoto();
  if (!photo) { state.preview = null; return; }
  resetZoom();
  els.previewImg.src = photo.dataUrl;
  els.previewWarn.classList.toggle("hidden", !photo.blurry);
  els.previewOk.classList.toggle("hidden", photo.blurry);
  els.actionsPending.classList.toggle("hidden", target.kind !== "pending");
  els.actionsExisting.classList.toggle("hidden", target.kind !== "existing");
  els.preview.classList.remove("hidden");
}

function closePreview(discardPending = false) {
  if (state.preview?.kind === "pending" && discardPending) state.pending = null;
  state.preview = null;
  els.preview.classList.add("hidden");
  renderMain();
}

els.previewClose.addEventListener("click", () => closePreview(true));
els.previewAccept.addEventListener("click", () => {
  if (!state.pending) return;
  if (state.photos.length < MAX_PHOTOS) state.photos.push(state.pending);
  state.pending = null;
  closePreview(false);
});
els.previewDone.addEventListener("click", () => closePreview(false));
els.previewRetakePending.addEventListener("click", () => openCamera({ kind: "pending" }));
els.previewRetakeExisting.addEventListener("click", () => {
  if (state.preview?.kind === "existing") openCamera({ kind: "existing", index: state.preview.index });
});
els.previewRemove.addEventListener("click", () => {
  if (state.preview?.kind === "existing") {
    state.photos = state.photos.filter((_, i) => i !== state.preview.index);
  }
  closePreview(false);
});

/* ------------------------------------------------------------------ boot */

// Um token guardado nesta sessão do navegador desbloqueia sem digitar.
(async function boot() {
  try {
    state.token = sessionStorage.getItem(TOKEN_KEY);
  } catch {
    state.token = null;
  }
  if (state.token) {
    try {
      await api("/api/receipts?limit=1");
      state.unlocked = true;
      enterMainScreen();
      return;
    } catch {
      storeToken(null);
    }
  }
  enterPinScreen();
})();
