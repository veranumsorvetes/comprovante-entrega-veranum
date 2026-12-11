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
//  GET  /oauth/start       → tela do PIN para autorizar o Drive (OAuth)
//  POST /oauth/start       → confere o PIN e redireciona ao Google
//  GET  /oauth/callback    → recebe o código, guarda o refresh token
//       no banco do volume e retenta os comprovantes com erro
//
// Variáveis de ambiente:
//  PORT (padrão 3000; a Railway injeta a dela)
//  DATA_DIR (na Railway: /data, o volume — é lá que vivem app.db e as
//       fotos aguardando upload. Sem a variável, usa /data se existir;
//       NUNCA deixar cair na raiz do projeto em produção, senão PIN e
//       fotos somem no redeploy — foi o que quase aconteceu em 11/12)
//  GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET (cliente OAuth
//       web; o upload é como o próprio David — conta de serviço não
//       tem cota para criar arquivo em Drive pessoal)
//  PUBLIC_BASE_URL (ex.: https://comprovante-entrega-veranum-production.up.railway.app
//       — monta a redirect URI do OAuth: <base>/oauth/callback, que
//       precisa estar cadastrada no cliente OAuth)
//  GOOGLE_SERVICE_ACCOUNT_JSON (reserva; não serve para upload em
//       Drive pessoal — ver server/src/drive.js)
//  DRIVE_ROOT_FOLDER_ID (opcional: id da pasta "Comprovantes de Entrega")
//  RETENTION_DAYS (padrão 180)
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb, getSettings, getGoogleRefreshToken, setGoogleRefreshToken } from "./db.js";
import { pinStatus, setupPin, loginPin, logoutPin, sessionFromToken } from "./auth.js";
import { createDriveClient, createOAuth2Client, DRIVE_SCOPE } from "./drive.js";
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
const DATA_DIR = resolve(
  process.env.DATA_DIR ?? (existsSync("/data") ? "/data" : ROOT),
);
const PORT = Number(process.env.PORT ?? 3000);
const MAX_BODY_BYTES = 12 * 1024 * 1024; // 4 fotos reduzidas no cliente (~2 MB) + folga

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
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

export function createApp({ db, drive, dataDir, oauth } = {}) {
  const dbInstance = db ?? openDb(DATA_DIR);
  const dataDirResolved = dataDir ?? DATA_DIR;
  const oauthConfig = oauth ?? {
    clientId: process.env.GOOGLE_OAUTH_CLIENT_ID,
    clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
    publicBaseUrl: process.env.PUBLIC_BASE_URL,
  };
  const redirectUri = oauthConfig.publicBaseUrl
    ? `${oauthConfig.publicBaseUrl.replace(/\/$/, "")}/oauth/callback`
    : null;

  // drive === undefined → monta a partir do ambiente + refresh token
  // do banco (OAuth do David tem prioridade). Testes passam um mock
  // ou null explicitamente; nesse caso o OAuth não reconstrói o drive.
  const driveInjected = drive !== undefined;
  let driveClient = driveInjected ? drive : buildDriveClient();
  function buildDriveClient() {
    return createDriveClient({
      credentialsJson: process.env.GOOGLE_SERVICE_ACCOUNT_JSON,
      oauth: {
        clientId: oauthConfig.clientId,
        clientSecret: oauthConfig.clientSecret,
        refreshToken: getGoogleRefreshToken(dbInstance),
        redirectUri,
      },
      rootFolderId: process.env.DRIVE_ROOT_FOLDER_ID,
    });
  }
  function rebuildDriveClient() {
    if (!driveInjected) driveClient = buildDriveClient();
    return driveClient;
  }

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

  // ---- OAuth do Google Drive (autorização única do David) ----
  const oauthStates = new Map(); // state -> expiresAt (memória, 10 min)

  function sendHtml(res, status, html) {
    res.writeHead(status, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  }

  function oauthPage(title, bodyHtml) {
    return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} — Comprovante de Entrega</title>
<style>body{font-family:system-ui,sans-serif;background:#0b1c2c;color:#eef6fb;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0;padding:24px;box-sizing:border-box}
main{max-width:420px;width:100%;background:#10293f;border-radius:16px;padding:28px}
h1{font-size:20px;margin:0 0 12px}p{line-height:1.5;color:#c7dbe8}
input{width:100%;font-size:22px;letter-spacing:6px;text-align:center;padding:12px;border-radius:10px;border:1px solid #2b4a63;background:#0b1c2c;color:#fff;box-sizing:border-box}
button{width:100%;margin-top:14px;font-size:17px;font-weight:600;padding:13px;border:0;border-radius:10px;background:#2e9e5b;color:#fff;cursor:pointer}
.erro{color:#ff9c9c}</style></head><body><main>${bodyHtml}</main></body></html>`;
  }

  function handleOauthStartGet(req, res) {
    if (!oauthConfig.clientId || !oauthConfig.clientSecret || !redirectUri) {
      return sendHtml(res, 503, oauthPage("Drive ainda não preparado",
        `<h1>Drive ainda não preparado</h1><p>A autorização do Google Drive ainda não foi configurada no servidor. Avise a Muse.</p>`));
    }
    if (getGoogleRefreshToken(dbInstance)) {
      return sendHtml(res, 200, oauthPage("Drive já conectado",
        `<h1>Drive já conectado ✅</h1><p>O site já está autorizado a guardar os comprovantes no seu Google Drive. Não precisa fazer nada.</p>`));
    }
    return sendHtml(res, 200, oauthPage("Conectar o Google Drive",
      `<h1>Conectar o Google Drive</h1>
       <p>Digite o PIN do site para autorizar o envio dos comprovantes para o seu Drive. Depois você confirma na tela do Google.</p>
       <form method="POST" action="/oauth/start">
         <input name="pin" type="password" inputmode="numeric" autocomplete="off" placeholder="PIN" required>
         <button type="submit">Continuar para o Google</button>
       </form>`));
  }

  async function handleOauthStartPost(req, res) {
    const raw = await new Promise((resolveBody, reject) => {
      let data = "";
      req.on("data", (c) => { data += c; if (data.length > 10000) reject(new Error("grande")); });
      req.on("end", () => resolveBody(data));
      req.on("error", reject);
    });
    const pin = new URLSearchParams(raw).get("pin") ?? "";
    try {
      loginPin(dbInstance, pin); // só confere o PIN (sessão descartada)
    } catch {
      return sendHtml(res, 401, oauthPage("PIN incorreto",
        `<h1>PIN incorreto</h1><p class="erro">Confira o PIN do site e tente de novo.</p><p><a href="/oauth/start" style="color:#3fc2f0">Voltar</a></p>`));
    }
    const state = randomBytes(24).toString("hex");
    oauthStates.set(state, Date.now() + 10 * 60 * 1000);
    const client = createOAuth2Client({
      clientId: oauthConfig.clientId,
      clientSecret: oauthConfig.clientSecret,
      redirectUri,
    });
    const url = client.generateAuthUrl({
      access_type: "offline",
      prompt: "consent",
      scope: [DRIVE_SCOPE],
      state,
    });
    res.writeHead(302, { location: url });
    return res.end();
  }

  async function handleOauthCallback(req, res, url) {
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    const expiresAt = state ? oauthStates.get(state) : null;
    if (state) oauthStates.delete(state);
    if (!code || !expiresAt || expiresAt < Date.now()) {
      return sendHtml(res, 400, oauthPage("Autorização não concluída",
        `<h1>Autorização não concluída</h1><p>O link expirou ou foi cancelado. <a href="/oauth/start" style="color:#3fc2f0">Tentar de novo</a></p>`));
    }
    try {
      let refreshToken;
      if (typeof oauthConfig.exchangeCode === "function") {
        refreshToken = await oauthConfig.exchangeCode(code); // testes
      } else {
        const client = createOAuth2Client({
          clientId: oauthConfig.clientId,
          clientSecret: oauthConfig.clientSecret,
          redirectUri,
        });
        const { tokens } = await client.getToken(code);
        refreshToken = tokens.refresh_token;
      }
      if (!refreshToken) {
        return sendHtml(res, 502, oauthPage("Autorização incompleta",
          `<h1>Autorização incompleta</h1><p>O Google não devolveu a autorização permanente. <a href="/oauth/start" style="color:#3fc2f0">Tentar de novo</a></p>`));
      }
      setGoogleRefreshToken(dbInstance, refreshToken);
      rebuildDriveClient();
      console.log("[comprovante] Drive conectado via OAuth (conta do David).");
      // Retenta na hora os comprovantes que ficaram com erro.
      const failed = dbInstance
        .prepare("SELECT id FROM receipts WHERE status = 'erro' ORDER BY id")
        .all();
      for (const row of failed) {
        uploadInBackground(dbInstance, dataDirResolved, driveClient, row.id);
      }
      return sendHtml(res, 200, oauthPage("Drive conectado",
        `<h1>Drive conectado ✅</h1><p>Pronto! Os comprovantes agora sobem direto para o seu Google Drive.${failed.length ? ` Já estou reenviando ${failed.length} comprovante(s) que tinha(m) ficado pendente(s).` : ""}</p><p>Pode fechar esta tela e voltar ao site.</p>`));
    } catch (err) {
      console.error("[comprovante] OAuth do Drive falhou:", err?.message ?? err);
      return sendHtml(res, 502, oauthPage("Falha na autorização",
        `<h1>Falha na autorização</h1><p>Não consegui concluir a conexão com o Google. <a href="/oauth/start" style="color:#3fc2f0">Tentar de novo</a></p>`));
    }
  }

  async function handleApi(req, res, pathname, body) {
    if (pathname === "/api/pin-status" && req.method === "GET") {
      const settings = getSettings(dbInstance);
      return sendJson(res, 200, {
        pinSet: pinStatus(dbInstance).pinSet,
        retentionDays: settings.retention_days,
        driveConfigured: Boolean(driveClient?.configured),
        driveMode: driveClient?.mode ?? null,
        driveOAuthReady: Boolean(oauthConfig.clientId && oauthConfig.clientSecret && redirectUri),
        driveOAuthConnected: Boolean(getGoogleRefreshToken(dbInstance)),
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
      if (pathname === "/privacidade" && req.method === "GET") {
        return sendHtml(res, 200, oauthPage("Privacidade",
          `<h1>Privacidade — Comprovante de Entrega</h1>
           <p>Este site é uma ferramenta interna da Veranum Sorvetes para registrar a foto do canhoto assinado pelo cliente no recebimento dos produtos.</p>
           <p>A foto é enviada para o Google Drive da própria empresa, numa pasta organizada por ano e mês, e é apagada automaticamente após 180 dias. O acesso ao site é protegido por PIN.</p>
           <p>A autorização do Google Drive é usada somente para guardar, organizar e apagar essas fotos na pasta de comprovantes. Nenhum dado é vendido ou compartilhado com terceiros.</p>
           <p>Contato: davidapsiilva@gmail.com</p>`));
      }
      if (pathname === "/oauth/start" && req.method === "GET") {
        return handleOauthStartGet(req, res);
      }
      if (pathname === "/oauth/start" && req.method === "POST") {
        return await handleOauthStartPost(req, res);
      }
      if (pathname === "/oauth/callback" && req.method === "GET") {
        return await handleOauthCallback(req, res, url);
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
          // Service worker e casca do app sempre revalidados: é assim
          // que o celular do caminhão recebe atualização ao sincronizar
          // na empresa (o cache offline é do service worker).
          const ext = extname(dest);
          const cacheControl =
            rel === "sw.js" || [".html", ".js", ".css", ".webmanifest"].includes(ext)
              ? "no-cache"
              : "public, max-age=86400";
          res.writeHead(200, {
            "content-type": MIME[ext] ?? "application/octet-stream",
            "cache-control": cacheControl,
          });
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

  server.getDriveClient = () => driveClient;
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
  const app = createApp({ db });
  const drive = app.getDriveClient();
  if (!drive) {
    console.warn(
      "[comprovante] AVISO: Drive não configurado — os comprovantes serão registrados, mas o upload ficará com erro até o David autorizar em /oauth/start.",
    );
  } else if (drive.mode === "oauth") {
    console.log("[comprovante] Drive configurado (OAuth, conta do David).");
  } else {
    console.warn(
      "[comprovante] AVISO: só a conta de serviço está configurada — ela não tem cota para upload em Drive pessoal. O David precisa autorizar em /oauth/start.",
    );
  }
  await startServer(PORT, app);
  scheduleCleanup(db, DATA_DIR, () => app.getDriveClient());
}
