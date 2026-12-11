// Servidor HTTP do Comprovante de Entrega — Veranum Indústria (Node puro).
//
//  GET  /healthz            → {"ok":true} (healthcheck da Railway)
//  GET  /                   → o site (client/index.html)
//  GET  /app.js /styles.css /logo.png → arquivos do cliente
//  GET  /api/pin-status    → {pinSet, retentionDays, driveConfigured}
//  POST /api/pin-setup     → {token} (só na 1ª vez; depois dá 409)
//  POST /api/pin-verify    → {token}
//  POST /api/pin-logout    → {ok:true}
//  GET  /api/receipts      → {receipts} (token no cabeçalho x-pin-token)
//  POST /api/receipts      → 201 {receipt} (envia; upload ao Drive em 2º plano)
//  GET  /api/receipts/:id  → {receipt}
//  POST /api/receipts/:id/retry → {receipt} (tenta o upload de novo)
//
// Variáveis de ambiente:
//  PORT (padrão 3000; a Railway injeta a dela)
//  DATA_DIR (padrão: a raiz do projeto; na Railway, aponte para o volume,
//       ex. /data — é lá que vivem app.db e as fotos aguardando upload)
//  GOOGLE_SERVICE_ACCOUNT_JSON (chave JSON da conta de serviço do Drive;
//       sem ela o site funciona, mas o upload fica com erro "Drive não
//       configurado" — NUNCA colocar o valor em arquivo, log ou GitHub)
//  DRIVE_ROOT_FOLDER_ID (opcional: id da pasta "Comprovantes de Entrega"
//       no Drive do David; sem ele, procura a pasta compartilhada com
//       a conta de serviço)
//  RETENTION_DAYS (padrão 180)
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join, resolve, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, getSettings } from "./db.js";
import { pinStatus, setupPin, loginPin, logoutPin, sessionFromToken } from "./auth.js";
import { createDriveClient } from "./drive.js";
import {
  submitReceipt,
  getReceipt,
  listReceipts,
  retryUpload,
  uploadInBackground,
  scheduleCleanup,
} from "./receipts.js";

const ROOT = resolve(fileURLToPath(import.meta.url), "..", "..", "..");
const CLIENT_DIR = join(ROOT, "client");
const DATA_DIR = resolve(process.env.DATA_DIR ?? ROOT);
const PORT = Number(process.env.PORT ?? 3000);
const MAX_BODY_BYTES = 12 * 1024 * 1024; // 4 fotos reduzidas no cliente (~2 MB) + folga

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
};

function sendJson(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(obj));
}

function sendError(res, err) {
  const status = err && err.status ? err.status : 500;
  const message = (err && err.message) || "Erro interno do servidor.";
  if (status >= 500) console.error("[comprovante] erro:", err);
  sendJson(res, status, { error: message });
}

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > MAX_BODY_BYTES) reject(new Error("Corpo grande demais."));
    });
    req.on("end", () => {
      if (!raw) return resolveBody({});
      try {
        resolveBody(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("Corpo inválido: esperado JSON."), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function safeJoin(base, sub) {
  const dest = resolve(base, sub);
  if (dest !== base && !dest.startsWith(base + sep)) return null;
  return dest;
}

export function createApp({ db, drive, dataDir } = {}) {
  const dbInstance = db ?? openDb(DATA_DIR);
  const dataDirResolved = dataDir ?? DATA_DIR;
  // drive === undefined → monta a partir do ambiente (pode ser null =
  // não configurado). Testes passam um mock ou null explicitamente.
  const driveClient =
    drive !== undefined
      ? drive
      : createDriveClient({
          credentialsJson: process.env.GOOGLE_SERVICE_ACCOUNT_JSON,
          rootFolderId: process.env.DRIVE_ROOT_FOLDER_ID,
        });

  function tokenOf(req, body) {
    return req.headers["x-pin-token"] || body?.token || null;
  }

  function requireSession(req, body) {
    const session = sessionFromToken(dbInstance, tokenOf(req, body));
    if (!session) {
      throw Object.assign(new Error("Digite o PIN para usar o site."), { status: 401 });
    }
    return session;
  }

  async function handleApi(req, res, pathname, body) {
    if (pathname === "/api/pin-status" && req.method === "GET") {
      const settings = getSettings(dbInstance);
      return sendJson(res, 200, {
        pinSet: pinStatus(dbInstance).pinSet,
        retentionDays: settings.retention_days,
        driveConfigured: Boolean(driveClient?.configured),
      });
    }
    if (pathname === "/api/pin-setup" && req.method === "POST") {
      const result = setupPin(dbInstance, body.pin);
      return sendJson(res, 200, result);
    }
    if (pathname === "/api/pin-verify" && req.method === "POST") {
      const result = loginPin(dbInstance, body.pin);
      return sendJson(res, 200, result);
    }
    if (pathname === "/api/pin-logout" && req.method === "POST") {
      logoutPin(dbInstance, tokenOf(req, body));
      return sendJson(res, 200, { ok: true });
    }

    // O resto exige o site desbloqueado.
    requireSession(req, body);

    if (pathname === "/api/receipts" && req.method === "GET") {
      const url = new URL(req.url, "http://x");
      const limit = Number(url.searchParams.get("limit") ?? 30);
      return sendJson(res, 200, { receipts: listReceipts(dbInstance, limit) });
    }
    if (pathname === "/api/receipts" && req.method === "POST") {
      const receipt = submitReceipt(dbInstance, dataDirResolved, body);
      uploadInBackground(dbInstance, dataDirResolved, driveClient, receipt.id);
      return sendJson(res, 201, { receipt });
    }
    const match = pathname.match(/^\/api\/receipts\/(\d+)(\/retry)?$/);
    if (match && req.method === "GET" && !match[2]) {
      const receipt = getReceipt(dbInstance, Number(match[1]));
      if (!receipt) return sendJson(res, 404, { error: "Comprovante não encontrado." });
      return sendJson(res, 200, { receipt });
    }
    if (match && match[2] === "/retry" && req.method === "POST") {
      const receipt = await retryUpload(dbInstance, dataDirResolved, driveClient, Number(match[1]));
      return sendJson(res, 200, { receipt });
    }
    return sendJson(res, 404, { error: "Ação desconhecida." });
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://x");
      const pathname = url.pathname;

      if (pathname === "/healthz") {
        return sendJson(res, 200, { ok: true });
      }
      if (pathname.startsWith("/api/")) {
        const body = req.method === "POST" ? await readBody(req) : {};
        return await handleApi(req, res, pathname, body);
      }
      if (req.method === "GET") {
        const rel = pathname === "/" ? "index.html" : pathname.slice(1);
        const dest = safeJoin(CLIENT_DIR, decodeURIComponent(rel));
        if (!dest) return sendJson(res, 404, { error: "Não encontrado." });
        try {
          const data = await readFile(dest);
          res.writeHead(200, { "content-type": MIME[extname(dest)] ?? "application/octet-stream" });
          return res.end(data);
        } catch {
          if (rel !== "index.html") {
            const index = await readFile(join(CLIENT_DIR, "index.html"));
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            return res.end(index);
          }
          return sendJson(res, 503, { error: "Cliente não encontrado." });
        }
      }
      return sendJson(res, 404, { error: "Não encontrado." });
    } catch (err) {
      return sendError(res, err);
    }
  });

  return server;
}

export function startServer(port = PORT, app = null, dataDir = DATA_DIR) {
  const server = app ?? createApp();
  return new Promise((resolveStart) => {
    server.listen(port, () => {
      console.log(`[comprovante] ouvindo na porta ${server.address().port} — dados em ${dataDir}`);
      resolveStart(server);
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const db = openDb(DATA_DIR);
  const drive = createDriveClient({
    credentialsJson: process.env.GOOGLE_SERVICE_ACCOUNT_JSON,
    rootFolderId: process.env.DRIVE_ROOT_FOLDER_ID,
  });
  if (!drive) {
    console.warn(
      "[comprovante] AVISO: GOOGLE_SERVICE_ACCOUNT_JSON não configurado — os comprovantes serão registrados, mas o upload ao Drive ficará com erro 'Drive não configurado'. Configure a chave na Railway.",
    );
  } else {
    console.log("[comprovante] Drive configurado (conta de serviço).");
  }
  const app = createApp({ db, drive });
  await startServer(PORT, app);
  scheduleCleanup(db, DATA_DIR, drive);
}
