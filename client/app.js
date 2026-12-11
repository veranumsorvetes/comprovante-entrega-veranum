// Comprovante de Entrega — Veranum Indústria (cliente vanilla).
//
// Fluxo: PIN → número da venda → fotografar o canhoto (a câmera abre
// direto, a foto não passa pela galeria) → a foto abre em tamanho grande
// para confirmar a legibilidade, com zoom e aviso de foto tremida → enviar.
// Ao concluir, volta sozinho para a tela de novo lançamento.
//
// Portado do artefato da Muse (~/workspace/ts-spaces/comprovante-de-entrega/),
// sem Ajustes em lugar nenhum (decisão do David, 10/12/2026).
//
// Modo offline (11/12/2026, celular exclusivo do caminhão): o site é
// instalável (PWA) e abre sem internet depois da primeira abertura
// online. Ao enviar, o comprovante entra primeiro na fila do aparelho
// (IndexedDB, nunca na galeria) e sincroniza sozinho quando o sinal
// voltar — na empresa, ao chegar. O PIN é pedido a cada abertura:
// online ele é conferido no servidor; offline, o PIN certo abre o
// cofre onde o token de sessão fica criptografado (client/offline.js).

const MAX_PHOTOS = 4;
const offline = window.EntregaOffline.makeOffline(window);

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
  pendingBanner: $("pending-banner"),
  installBtn: $("install-btn"),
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
  queue: [], // comprovantes guardados no aparelho, aguardando sinal
  syncing: false,
  syncTimer: null,
  needsPin: false, // servidor recusou o token: digitar o PIN de novo
};

// Erros distinguíveis para a sincronização decidir: err.network (sem
// sinal/timeout — mantém na fila), err.status 401 (PIN de novo) e
// err.status 400 (validação — marca erro sem travar os demais).
async function api(path, { method = "GET", body = null, token = null, timeoutMs = 15000 } = {}) {
  const headers = { "Content-Type": "application/json" };
  const t = token ?? state.token;
  if (t) headers["x-pin-token"] = t;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let res;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body === null ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
  } catch {
    throw Object.assign(new Error("Sem conexão com o servidor."), { network: true });
  } finally {
    clearTimeout(timer);
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw Object.assign(
      new Error(data.error || "Algo não saiu como esperado. Tente novamente."),
      { status: res.status },
    );
  }
  return data;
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

// O token vive só na memória enquanto desbloqueado. No aparelho ele
// fica apenas criptografado com o PIN (cofre em client/offline.js).
function storeToken(token) {
  state.token = token;
}

// Bloquear NÃO invalida o token no servidor (senão o cofre guardaria
// um token morto e o desbloqueio offline não sincronizaria depois).
// Só volta para a tela de PIN; fila e cofre ficam intactos.
function lock() {
  storeToken(null);
  state.unlocked = false;
  state.needsPin = false;
  stopHistoryPolling();
  stopSyncTimer();
  enterPinScreen();
}

// Desbloqueio: online confere o PIN no servidor e renova o cofre;
// sem sinal, o PIN certo abre o cofre. PIN errado não libera de
// nenhum dos dois jeitos.
async function unlockWithPin(pin) {
  try {
    const r = await api("/api/pin-verify", { method: "POST", body: { pin }, timeoutMs: 8000 });
    storeToken(r.token);
    state.unlocked = true;
    state.needsPin = false;
    await offline.vaultSave(pin, r.token).catch(() => undefined);
    return true;
  } catch (err) {
    if (!err.network) return false; // servidor alcançado: PIN errado
    const token = await offline.vaultUnlock(pin).catch(() => null);
    if (!token) return false;
    storeToken(token);
    state.unlocked = true;
    return true;
  }
}

async function enterPinScreen() {
  let status = null;
  try {
    status = await api("/api/pin-status", { timeoutMs: 8000 });
  } catch {
    status = null; // sem sinal: decide pelo cofre
  }
  if (!status) {
    const hasVault = await offline.vaultExists().catch(() => false);
    if (!hasVault) {
      els.pinTitle.textContent = "Sem internet por aqui.";
      els.pinSubtitle.textContent =
        "Na primeira abertura neste celular, conecte na internet (na empresa) e digite o PIN uma vez. Depois disso o site funciona também sem sinal.";
      els.pinDots.innerHTML = "";
      els.pinPad.innerHTML = "";
      els.pinSubmit.disabled = true;
      els.pinSubmit.textContent = "Aguardando internet";
      showError(els.pinError, "");
      show(els.pinScreen);
      return;
    }
    state.pinSet = true;
  } else {
    state.pinSet = status.pinSet;
  }
  if (!state.pinSet) {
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
          await offline.vaultSave(pin, r.token).catch(() => undefined);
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
        if (await unlockWithPin(pin)) {
          pinFlow.serverError = "";
          enterMainScreen();
        } else {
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

// Aviso bem visível da fila do aparelho: ninguém sai da empresa
// achando que sincronizou sem ter sincronizado.
function renderPendingBanner() {
  const pending = state.queue.filter((i) => i.status !== "erro");
  const failed = state.queue.filter((i) => i.status === "erro");
  const banner = els.pendingBanner;
  banner.classList.remove("needs-pin");
  if (state.needsPin && pending.length > 0) {
    banner.textContent = `🔒 ${pending.length} comprovante(s) aguardando — toque aqui e digite o PIN de novo para enviar.`;
    banner.classList.add("needs-pin");
    banner.classList.remove("hidden");
  } else if (pending.length > 0) {
    banner.textContent =
      `⏳ ${pending.length} comprovante(s) guardado(s) neste aparelho, aguardando internet. ` +
      "Envia sozinho quando o sinal voltar — não apague o site nem limpe os dados do navegador.";
    banner.classList.remove("hidden");
  } else if (failed.length > 0) {
    banner.textContent = `⚠ ${failed.length} comprovante(s) não foi(ram) aceito(s) pelo servidor. Veja em Últimos comprovantes.`;
    banner.classList.remove("hidden");
  } else {
    banner.classList.add("hidden");
    banner.textContent = "";
  }
}

els.pendingBanner.addEventListener("click", () => {
  if (state.needsPin) lock();
  else syncQueue();
});

async function refreshQueue() {
  state.queue = await offline.queueList().catch(() => state.queue);
  renderPendingBanner();
  renderHistory();
}

function renderHistory() {
  // Pendentes do aparelho primeiro (mais recentes no topo), sem
  // duplicar o que o servidor já confirmou.
  const serverIds = new Set(state.history.map((r) => r.clientReceiptId).filter(Boolean));
  const local = [...state.queue]
    .filter((i) => !serverIds.has(i.clientReceiptId))
    .reverse()
    .map((i) => ({
      local: true,
      clientReceiptId: i.clientReceiptId,
      orderNumber: i.orderNumber,
      status: i.status === "erro" ? "erro-local" : "aguardando",
      error: i.lastError,
    }));
  const list = [...local, ...state.history];
  els.historyEmpty.classList.toggle("hidden", list.length > 0);
  els.historyList.innerHTML = "";
  for (const r of list) {
    const li = document.createElement("li");
    const title = document.createElement("span");
    title.textContent = `Venda ${r.orderNumber}`;
    li.appendChild(title);
    const st = document.createElement("span");
    st.className =
      "st" +
      (r.status === "erro" || r.status === "erro-local" ? " err" :
       r.status === "enviado" ? " ok" :
       r.status === "aguardando" ? " warn" : "");
    st.textContent =
      r.status === "enviado" ? "Guardado no Drive" :
      r.status === "aguardando" ? "Guardado neste aparelho — aguardando internet para enviar" :
      r.status === "erro-local" ? "Não foi aceito pelo servidor — toque para descartar" :
      r.status === "erro" ? "Falha no envio ao Drive — toque para tentar de novo" :
      r.status === "expirado" ? "Foto apagada após 180 dias" :
      "Guardando no Drive…";
    li.appendChild(st);
    if (r.status === "erro-local") {
      li.style.cursor = "pointer";
      li.addEventListener("click", async () => {
        if (!window.confirm(`Descartar o comprovante da venda ${r.orderNumber} guardado neste aparelho?`)) return;
        await offline.queueRemove(r.clientReceiptId).catch(() => undefined);
        await refreshQueue();
      });
    }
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

/* ------------------------------------------- sincronização da fila */

// Envia a fila do aparelho, um comprovante por vez, do mais antigo
// para o mais novo. Devolve um mapa clientReceiptId → resultado
// ("sincronizado" | "aguardando" | "erro") para a tela de sucesso
// dizer a verdade sobre o que acabou de ser registrado.
async function syncQueue() {
  const results = new Map();
  if (state.syncing || !state.unlocked || !state.token) return results;
  state.syncing = true;
  try {
    await refreshQueue();
    for (const item of [...state.queue]) {
      if (item.status === "erro") continue; // validação: não retenta sozinho
      try {
        await api("/api/receipts", {
          method: "POST",
          timeoutMs: 20000,
          body: {
            orderNumber: item.orderNumber,
            photos: item.photos,
            clientReceiptId: item.clientReceiptId,
            capturedAt: item.capturedAt,
          },
        });
        // Servidor confirmou: apaga a cópia do aparelho.
        await offline.queueRemove(item.clientReceiptId).catch(() => undefined);
        results.set(item.clientReceiptId, "sincronizado");
      } catch (err) {
        if (err.status === 401) {
          // Token vencido/recusado: fila fica, pede o PIN de novo.
          state.needsPin = true;
          results.set(item.clientReceiptId, "aguardando");
          break;
        }
        if (err.status === 400) {
          await offline
            .queueUpdate(item.clientReceiptId, {
              status: "erro",
              attempts: (item.attempts || 0) + 1,
              lastError: err.message,
            })
            .catch(() => undefined);
          results.set(item.clientReceiptId, "erro");
          continue; // não trava os demais
        }
        // Sem sinal ou servidor instável: mantém e tenta depois.
        await offline
          .queueUpdate(item.clientReceiptId, {
            attempts: (item.attempts || 0) + 1,
            lastError: err.message,
          })
          .catch(() => undefined);
        results.set(item.clientReceiptId, "aguardando");
        break;
      }
    }
  } finally {
    state.syncing = false;
    await refreshQueue();
    if ([...results.values()].includes("sincronizado")) refreshHistory();
  }
  return results;
}

function startSyncTimer() {
  stopSyncTimer();
  state.syncTimer = setInterval(() => {
    if (state.unlocked && state.queue.some((i) => i.status !== "erro")) syncQueue();
  }, 30000);
}

function stopSyncTimer() {
  if (state.syncTimer) clearInterval(state.syncTimer);
  state.syncTimer = null;
}

window.addEventListener("online", () => {
  if (state.unlocked) syncQueue();
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.unlocked) syncQueue();
});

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
  renderPendingBanner();
  show(els.mainScreen);
  startHistoryPolling();
  startSyncTimer();
  refreshQueue().then(() => syncQueue());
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
  // Primeiro grava na fila do aparelho; depois tenta sincronizar.
  // Assim, sem sinal na entrega, nada se perde: o comprovante espera
  // no celular e sobe sozinho quando a internet voltar.
  const item = {
    clientReceiptId: window.EntregaOffline.newClientReceiptId(window),
    orderNumber: state.orderNumber.trim(),
    photos: state.photos.map((p) => ({ dataBase64: p.dataBase64, mimeType: "image/jpeg" })),
    capturedAt: new Date().toISOString(),
    status: "pendente",
    attempts: 0,
    lastError: null,
  };
  try {
    await offline.queueAdd(item);
  } catch {
    state.submitting = false;
    renderMain();
    showError(
      els.submitError,
      "Não consegui guardar neste aparelho. Confira o espaço livre do celular e tente novamente — as fotos continuam aqui.",
    );
    return;
  }
  await refreshQueue();
  const results = await syncQueue();
  const outcome = results.get(item.clientReceiptId) || "aguardando";
  state.submitting = false;
  if (outcome === "erro") {
    renderMain();
    showError(
      els.submitError,
      "O servidor não aceitou este comprovante. Ele ficou marcado em Últimos comprovantes — avise o David.",
    );
    return;
  }
  state.submitted = {
    orderNumber: item.orderNumber,
    photoCount: item.photos.length,
    status: outcome === "sincronizado" ? "sincronizado" : "offline",
  };
  showSuccess();
  refreshHistory();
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
  if (s.status === "sincronizado") {
    box.classList.add("ok");
    box.textContent = "✓ Enviado — guardando no Drive, na pasta do mês.";
  } else {
    // Sem sinal: NÃO diz que foi para o Drive. Ficou no aparelho e
    // sincroniza sozinho quando a internet voltar.
    box.textContent =
      "⏳ Guardado neste aparelho, sem internet agora. Vai enviar sozinho quando o sinal voltar — já pode registrar a próxima entrega.";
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

/* ------------------------------------------------- instalar no celular */

let installPrompt = null;
window.addEventListener("beforeinstallprompt", (event) => {
  event.preventDefault();
  installPrompt = event;
  els.installBtn.classList.remove("hidden");
});
els.installBtn.addEventListener("click", async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  await installPrompt.userChoice.catch(() => undefined);
  installPrompt = null;
  els.installBtn.classList.add("hidden");
});
window.addEventListener("appinstalled", () => {
  installPrompt = null;
  els.installBtn.classList.add("hidden");
});

/* ------------------------------------------------------------------ boot */

// A cada abertura pede o PIN (celular do caminhão): online ele é
// conferido no servidor; offline, abre o cofre. A fila pendente é
// carregada já na tela de PIN para o aviso aparecer ao desbloquear.
(async function boot() {
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => undefined);
  }
  // Pede armazenamento persistente: o navegador evita apagar a fila.
  if (navigator.storage && navigator.storage.persist) {
    navigator.storage.persist().catch(() => undefined);
  }
  state.queue = await offline.queueList().catch(() => []);
  enterPinScreen();
})();
