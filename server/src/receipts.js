// Comprovantes de entrega: envio, upload ao Drive e limpeza de retenção.
//
// Fluxo (igual ao artefato):
//   pendente → enviado (Drive confirmou) ou erro (falha, pode retentar)
//   enviado → expirado (fotos apagadas pela limpeza de retenção)
// O upload roda em segundo plano: o envio responde na hora e o cliente
// acompanha o status em "Últimos comprovantes". A UI nunca diz que a
// foto está no Drive antes da confirmação.
//
// As fotos ficam guardadas no disco (DATA_DIR/uploads) até o upload
// confirmar; depois são apagadas — o Drive é o arquivo. Em caso de
// erro, ficam para a retentativa.
//
// Limpeza de retenção (180 dias, diária): apaga os ARQUIVOS de foto
// um a um no Drive — nunca a pasta do mês, que é compartilhada com
// outros comprovantes.
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { getSettings } from "./db.js";
import {
  MAX_PHOTOS,
  RETENTION_DAYS,
  monthFolderName,
  photoFileName,
  retentionCutoff,
  yearOf,
} from "./drive-names.js";

export const DRIVE_NOT_CONFIGURED = "Drive não configurado";
export const DRIVE_NOT_CONFIGURED_DETAIL =
  "Drive não conectado — o David precisa autorizar em /oauth/start.";

const STATUSES = ["pendente", "enviado", "erro", "expirado"];

export function uploadsDir(dataDir) {
  const dir = join(dataDir, "uploads");
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function receiptDto(row) {
  if (!row) return null;
  let driveFileIds = [];
  try {
    driveFileIds = JSON.parse(row.drive_file_ids ?? "[]");
  } catch {
    driveFileIds = [];
  }
  return {
    id: row.id,
    clientReceiptId: row.client_receipt_id ?? null,
    orderNumber: row.order_number,
    photoCount: row.photo_count,
    status: row.status,
    driveFolderId: row.drive_folder_id ?? null,
    driveFolderLink: row.drive_folder_link ?? null,
    driveFileIds,
    error: row.error ?? null,
    createdAt: row.created_at,
    uploadedAt: row.uploaded_at ?? null,
  };
}

function photoPath(dataDir, receiptId, index) {
  return join(uploadsDir(dataDir), `receipt-${receiptId}-${index + 1}.jpg`);
}

function decodePhoto(photo) {
  if (!photo || typeof photo.dataBase64 !== "string" || !photo.dataBase64) {
    throw Object.assign(new Error("Foto inválida."), { status: 400 });
  }
  const buf = Buffer.from(photo.dataBase64, "base64");
  if (buf.length === 0 || buf.length > 8 * 1024 * 1024) {
    throw Object.assign(new Error("Foto inválida."), { status: 400 });
  }
  return buf;
}

// Id gerado no aparelho (modo offline). Formato fechado para não virar
// depósito de lixo: letras, números e hífen, tamanho de uuid.
const CLIENT_ID_RE = /^[A-Za-z0-9-]{8,64}$/;

// Data da captura no aparelho: é ela que decide a pasta do mês, para a
// foto cair no mês da entrega mesmo sincronizando dias depois. Aceita
// relógio um pouco adiantado e sincronização bem atrasada; fora disso
// (data inválida, futura demais ou antiga demais) usa o agora.
export function resolveCapturedAt(value, now = new Date()) {
  if (typeof value !== "string" || !value) return now;
  const captured = new Date(value);
  if (Number.isNaN(captured.getTime())) return now;
  const DAY = 24 * 60 * 60 * 1000;
  if (captured.getTime() > now.getTime() + 2 * DAY) return now;
  if (captured.getTime() < now.getTime() - 365 * DAY) return now;
  return captured;
}

export function validateSubmit(body) {
  const orderNumber = typeof body?.orderNumber === "string" ? body.orderNumber.trim() : "";
  if (!orderNumber || orderNumber.length > 30) {
    throw Object.assign(new Error("Digite o número da venda antes de enviar."), { status: 400 });
  }
  const photos = Array.isArray(body?.photos) ? body.photos : [];
  if (photos.length < 1 || photos.length > MAX_PHOTOS) {
    throw Object.assign(new Error("Fotografe o canhoto assinado antes de enviar."), { status: 400 });
  }
  for (const p of photos) {
    if (p?.mimeType && p.mimeType !== "image/jpeg" && p.mimeType !== "image/png") {
      throw Object.assign(new Error("Foto inválida."), { status: 400 });
    }
  }
  let clientReceiptId = null;
  if (body?.clientReceiptId != null) {
    if (typeof body.clientReceiptId !== "string" || !CLIENT_ID_RE.test(body.clientReceiptId)) {
      throw Object.assign(new Error("Identificação do comprovante inválida."), { status: 400 });
    }
    clientReceiptId = body.clientReceiptId;
  }
  const capturedAt = resolveCapturedAt(body?.capturedAt);
  return { orderNumber, photos, clientReceiptId, capturedAt };
}

export function submitReceipt(db, dataDir, body) {
  const { orderNumber, photos, clientReceiptId, capturedAt } = validateSubmit(body);
  // Idempotência: sincronização repetida do mesmo comprovante devolve
  // o registro que já existe — sem duplicar foto nem upload.
  if (clientReceiptId) {
    const existing = db
      .prepare("SELECT * FROM receipts WHERE client_receipt_id = ?")
      .get(clientReceiptId);
    if (existing) return receiptDto(existing);
  }
  // Decodifica antes de inserir: foto inválida não deixa registro órfão.
  const buffers = photos.map((photo) => decodePhoto(photo));
  const inserted = db
    .prepare(
      `INSERT INTO receipts (order_number, photo_count, status, created_at, client_receipt_id)
       VALUES (?, ?, 'pendente', ?, ?)`,
    )
    .run(orderNumber, photos.length, capturedAt.toISOString(), clientReceiptId);
  const id = Number(inserted.lastInsertRowid);
  buffers.forEach((buf, i) => {
    writeFileSync(photoPath(dataDir, id, i), buf);
  });
  return getReceipt(db, id);
}

export function getReceipt(db, id) {
  const row = db.prepare("SELECT * FROM receipts WHERE id = ?").get(id);
  return receiptDto(row);
}

export function listReceipts(db, limit = 30) {
  const rows = db
    .prepare("SELECT * FROM receipts ORDER BY id DESC LIMIT ?")
    .all(Math.min(Math.max(limit, 1), 100));
  return rows.map(receiptDto);
}

// Upload de UM comprovante ao Drive. Devolve o DTO atualizado.
// Nunca joga exceção para fora: falha vira status 'erro' com motivo.
// Trava em processo: sincronização repetida + retry ao mesmo tempo não
// sobem a mesma foto duas vezes.
const uploadsEmAndamento = new Set();

export async function uploadReceiptJob(db, dataDir, drive, receiptId) {
  if (uploadsEmAndamento.has(receiptId)) return getReceipt(db, receiptId);
  uploadsEmAndamento.add(receiptId);
  try {
    return await uploadReceiptJobInterno(db, dataDir, drive, receiptId);
  } finally {
    uploadsEmAndamento.delete(receiptId);
  }
}

async function uploadReceiptJobInterno(db, dataDir, drive, receiptId) {
  const row = db.prepare("SELECT * FROM receipts WHERE id = ?").get(receiptId);
  if (!row) return null;
  if (row.status === "enviado" || row.status === "expirado") return receiptDto(row);
  if (!drive || !drive.configured) {
    db.prepare("UPDATE receipts SET status = 'erro', error = ? WHERE id = ?").run(
      DRIVE_NOT_CONFIGURED_DETAIL,
      receiptId,
    );
    return getReceipt(db, receiptId);
  }
  try {
    const createdAt = new Date(row.created_at);
    const { monthId } = await drive.ensureMonthFolder(createdAt);
    const fileIds = [];
    for (let i = 0; i < row.photo_count; i++) {
      const path = photoPath(dataDir, receiptId, i);
      if (!existsSync(path)) {
        throw new Error(`Foto ${i + 1} não encontrada no servidor.`);
      }
      const buffer = readFileSync(path);
      const fileId = await drive.uploadPhoto({
        folderId: monthId,
        name: photoFileName(row.order_number, i),
        buffer,
        mimeType: "image/jpeg",
      });
      fileIds.push(fileId);
    }
    const link = await drive.getFolderLink(monthId);
    db.prepare(
      `UPDATE receipts SET status = 'enviado', drive_folder_id = ?, drive_folder_link = ?,
       drive_file_ids = ?, error = NULL, uploaded_at = ? WHERE id = ?`,
    ).run(monthId, link, JSON.stringify(fileIds), new Date().toISOString(), receiptId);
    // Drive é o arquivo: apaga as cópias locais.
    for (let i = 0; i < row.photo_count; i++) {
      rmSync(photoPath(dataDir, receiptId, i), { force: true });
    }
  } catch (err) {
    const message = err?.message ? String(err.message).slice(0, 500) : "Falha no envio ao Drive.";
    db.prepare("UPDATE receipts SET status = 'erro', error = ? WHERE id = ?").run(message, receiptId);
    console.error(`[comprovante] upload do comprovante ${receiptId} falhou:`, message);
  }
  return getReceipt(db, receiptId);
}

export async function retryUpload(db, dataDir, drive, receiptId) {
  const row = db.prepare("SELECT * FROM receipts WHERE id = ?").get(receiptId);
  if (!row) throw Object.assign(new Error("Comprovante não encontrado."), { status: 404 });
  if (row.status === "enviado" || row.status === "expirado") {
    throw Object.assign(new Error("Este comprovante não precisa de novo envio."), { status: 409 });
  }
  db.prepare("UPDATE receipts SET status = 'pendente', error = NULL WHERE id = ?").run(receiptId);
  return uploadReceiptJob(db, dataDir, drive, receiptId);
}

// Dispara o upload em segundo plano (não espera o Drive para responder).
export function uploadInBackground(db, dataDir, drive, receiptId) {
  setImmediate(() => {
    uploadReceiptJob(db, dataDir, drive, receiptId).catch((err) =>
      console.error(`[comprovante] upload em segundo plano (${receiptId}):`, err),
    );
  });
}

// Limpeza diária de retenção: fotos de comprovantes enviados há mais
// de retentionDays vão para a lixeira do Drive, um arquivo por vez —
// NUNCA a pasta do mês. Devolve o resumo do que foi feito.
export async function cleanupExpiredReceipts(db, dataDir, drive, retentionDays = null) {
  const days = retentionDays ?? getSettings(db).retention_days ?? RETENTION_DAYS;
  const cutoff = retentionCutoff(days, new Date());
  if (!drive || !drive.configured) {
    console.warn("[comprovante] limpeza de retenção pulada: Drive não configurado.");
    return { expirados: 0, arquivos: 0, driveConfigurado: false };
  }
  const rows = db
    .prepare(
      "SELECT * FROM receipts WHERE status = 'enviado' AND uploaded_at IS NOT NULL AND uploaded_at < ?",
    )
    .all(cutoff.toISOString());
  let expirados = 0;
  let arquivos = 0;
  for (const row of rows) {
    let fileIds = [];
    try {
      fileIds = JSON.parse(row.drive_file_ids ?? "[]");
    } catch {
      fileIds = [];
    }
    for (const fileId of fileIds) {
      try {
        await drive.trashFile(fileId);
        arquivos++;
      } catch (err) {
        console.warn(`[comprovante] não consegui apagar o arquivo ${fileId}:`, err.message);
      }
    }
    db.prepare("UPDATE receipts SET status = 'expirado' WHERE id = ?").run(row.id);
    for (let i = 0; i < row.photo_count; i++) {
      rmSync(photoPath(dataDir, row.id, i), { force: true });
    }
    expirados++;
  }
  if (expirados > 0) {
    console.log(
      `[comprovante] limpeza de retenção: ${expirados} comprovante(s), ${arquivos} arquivo(s) na lixeira.`,
    );
  }
  return { expirados, arquivos, driveConfigurado: true };
}

// Agendador da limpeza (diária + uma vez na subida). Devolve { stop() }.
export function scheduleCleanup(db, dataDir, drive, intervalMs = 24 * 60 * 60 * 1000) {
  let running = false;
  async function run(reason) {
    if (running) return;
    running = true;
    try {
      // drive pode ser uma função (cliente atual, ex.: após OAuth).
      const current = typeof drive === "function" ? drive() : drive;
      await cleanupExpiredReceipts(db, dataDir, current);
    } catch (err) {
      console.warn(`[comprovante] limpeza de retenção (${reason}) falhou:`, err.message);
    } finally {
      running = false;
    }
  }
  setImmediate(() => run("inicial"));
  const timer = setInterval(() => run("periódica"), intervalMs);
  return { stop() { clearInterval(timer); } };
}
