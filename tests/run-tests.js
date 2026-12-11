// Testes do Comprovante de Entrega — node:test, sem tocar no Drive real.
//  - Unitários: nomes de pastas/arquivos do Drive, retenção, PIN.
//  - Drive real (classe DriveClient) com uma API falsa em memória:
//    hierarquia ano/mês, upload com o nome certo, lixeira individual.
//  - API: servidor real em porta efêmera + DATA_DIR temporário, com o
//    Drive falso — cobre PIN, envio, upload em 2º plano, retry,
//    histórico, limpeza de retenção e o caminho "Drive não configurado".
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import vm from "node:vm";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  yearOf, monthFolderName, photoFileName, retentionCutoff, isExpired, RETENTION_DAYS,
} from "../server/src/drive-names.js";
import { hashPin, verifyPin, isValidPin } from "../server/src/auth.js";
import { openDb } from "../server/src/db.js";
import { createDriveClient, DriveClient } from "../server/src/drive.js";
import {
  submitReceipt, uploadReceiptJob, retryUpload, cleanupExpiredReceipts, listReceipts,
} from "../server/src/receipts.js";
import { createApp, startServer } from "../server/src/server.js";

const FOLDER_MIME = "application/vnd.google-apps.folder";
const FAKE_KEY_JSON = JSON.stringify({
  client_email: "teste@projeto.iam.gserviceaccount.com",
  private_key: "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----\n",
});

// ------------------------- helpers -------------------------
function tempDir() {
  return mkdtempSync(join(tmpdir(), "comprovante-test-"));
}

const TINY_JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]).toString("base64");

function photo(i = 0) {
  return { dataBase64: TINY_JPEG_BASE64, mimeType: "image/jpeg" };
}

// API falsa do Drive em memória (mesma forma do googleapis v3).
function createFakeDriveApi({ seedRoot = true } = {}) {
  const files = new Map();
  const calls = { list: [], create: [], get: [], update: [] };
  let seq = 0;
  if (seedRoot) {
    files.set("folder-root", {
      id: "folder-root", name: "Comprovantes de Entrega", mimeType: FOLDER_MIME,
      parents: [], trashed: false, webViewLink: "https://drive.google.com/drive/folders/folder-root",
    });
  }
  const api = {
    files: {
      async list({ q }) {
        calls.list.push(q);
        const name = q.match(/name = '([^']+)'/)?.[1];
        const parent = q.match(/'([^']+)' in parents/)?.[1];
        const out = [...files.values()].filter((f) =>
          (!name || f.name === name) &&
          (!parent || f.parents.includes(parent)) &&
          f.mimeType === FOLDER_MIME && !f.trashed);
        return { data: { files: out.map(({ id, name: n }) => ({ id, name: n })) } };
      },
      async create({ requestBody, media }) {
        calls.create.push({ requestBody, hasMedia: Boolean(media) });
        const id = `file-${++seq}`;
        const file = {
          id, name: requestBody.name, mimeType: requestBody.mimeType,
          parents: requestBody.parents ?? [], trashed: false,
          webViewLink: `https://drive.google.com/drive/folders/${id}`,
        };
        files.set(id, file);
        return { data: { id } };
      },
      async get({ fileId }) {
        calls.get.push(fileId);
        const f = files.get(fileId);
        if (!f) throw Object.assign(new Error("not found"), { code: 404 });
        return { data: f };
      },
      async update({ fileId, requestBody }) {
        calls.update.push({ fileId, requestBody });
        const f = files.get(fileId);
        if (!f) throw Object.assign(new Error("not found"), { code: 404 });
        Object.assign(f, requestBody);
        return { data: f };
      },
    },
  };
  return { api, files, calls };
}

function realDriveClient(fake, rootFolderId = null) {
  return createDriveClient({
    credentialsJson: FAKE_KEY_JSON,
    rootFolderId,
    driveApi: fake.api,
  });
}

async function boot(drive = null) {
  const dir = tempDir();
  const db = openDb(dir);
  const app = createApp({ db, drive, dataDir: dir });
  const server = await startServer(0, app, dir);
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, db, dir,
    async close() {
      await new Promise((r) => server.close(r));
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function api(base, path, { method = "GET", token = null, body = null } = {}) {
  const headers = { "Content-Type": "application/json" };
  if (token) headers["x-pin-token"] = token;
  const res = await fetch(base + path, {
    method, headers,
    body: body === null ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function loginAs(t, base, pin = "123456") {
  const setup = await api(base, "/api/pin-setup", { method: "POST", body: { pin } });
  if (setup.status === 200) return setup.data.token;
  const login = await api(base, "/api/pin-verify", { method: "POST", body: { pin } });
  assert.equal(login.status, 200, `login: ${JSON.stringify(login.data)}`);
  return login.data.token;
}

async function waitFor(fn, label, timeoutMs = 15000) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeoutMs) throw new Error(`timeout esperando: ${label}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

// ------------------------- unit: nomes do Drive -------------------------
describe("nomes do Drive (server/src/drive-names.js)", () => {
  it("pasta do mês em português para os 12 meses (fuso America/Sao_Paulo)", () => {
    const expected = [
      "01 - janeiro", "02 - fevereiro", "03 - março", "04 - abril",
      "05 - maio", "06 - junho", "07 - julho", "08 - agosto",
      "09 - setembro", "10 - outubro", "11 - novembro", "12 - dezembro",
    ];
    for (let m = 0; m < 12; m++) {
      // dia 15, meio-dia em SP — sem risco de virar o mês no fuso.
      const d = new Date(Date.UTC(2026, m, 15, 15, 0, 0));
      assert.equal(monthFolderName(d), expected[m], `mês ${m + 1}`);
      assert.equal(yearOf(d), "2026");
    }
  });

  it("nome da foto leva o número da venda + letra A–D", () => {
    assert.equal(photoFileName("12345", 0), "12345 - foto A.jpg");
    assert.equal(photoFileName("12345", 1), "12345 - foto B.jpg");
    assert.equal(photoFileName("12345", 2), "12345 - foto C.jpg");
    assert.equal(photoFileName("12345", 3), "12345 - foto D.jpg");
    assert.equal(photoFileName("987", 0), "987 - foto A.jpg");
  });

  it("retenção padrão é 180 dias; cutoff e isExpired conferem", () => {
    assert.equal(RETENTION_DAYS, 180);
    const now = new Date("2026-12-10T12:00:00-03:00");
    const cutoff = retentionCutoff(180, now);
    assert.equal(cutoff.toISOString(), new Date(now.getTime() - 180 * 86_400_000).toISOString());
    assert.equal(isExpired(new Date(now.getTime() - 181 * 86_400_000).toISOString(), 180, now), true);
    assert.equal(isExpired(new Date(now.getTime() - 179 * 86_400_000).toISOString(), 180, now), false);
    assert.equal(isExpired(null, 180, now), false);
  });
});

// ------------------------- unit: PIN -------------------------
describe("PIN (server/src/auth.js)", () => {
  it("só 4 a 6 dígitos; hash nunca é o PIN; certo verifica, errado recusa", () => {
    assert.equal(isValidPin("1234"), true);
    assert.equal(isValidPin("123456"), true);
    assert.equal(isValidPin("123"), false);
    assert.equal(isValidPin("1234567"), false);
    assert.equal(isValidPin("12a4"), false);
    assert.equal(isValidPin(""), false);
    const { salt, hash } = hashPin("123456");
    assert.notEqual(hash, "123456");
    assert.equal(verifyPin("123456", salt, hash), true);
    assert.equal(verifyPin("654321", salt, hash), false);
    assert.equal(verifyPin("123456", salt, "00".repeat(32)), false);
    assert.equal(verifyPin("123", salt, hash), false, "PIN curto nem chega a comparar");
  });
});

// ------------------------- Drive real com API falsa -------------------------
describe("DriveClient com API falsa", () => {
  it("createDriveClient sem chave devolve null; com JSON inválido também", () => {
    assert.equal(createDriveClient({}), null);
    assert.equal(createDriveClient({ credentialsJson: "" }), null);
    assert.equal(createDriveClient({ credentialsJson: "não-json" }), null);
    assert.equal(createDriveClient({ credentialsJson: JSON.stringify({ client_email: "x" }) }), null);
  });

  it("ensureRoot acha a pasta compartilhada 'Comprovantes de Entrega'", async () => {
    const fake = createFakeDriveApi();
    const drive = realDriveClient(fake);
    assert.ok(drive.configured);
    assert.equal(await drive.ensureRoot(), "folder-root");
  });

  it("ensureRoot sem a pasta compartilhada dá erro claro (não cria pasta no Drive da conta)", async () => {
    const fake = createFakeDriveApi({ seedRoot: false });
    const drive = realDriveClient(fake);
    await assert.rejects(() => drive.ensureRoot(), /não encontrada no Drive/);
  });

  it("ensureMonthFolder cria ano e mês sob a raiz, sem pasta por venda", async () => {
    const fake = createFakeDriveApi();
    const drive = realDriveClient(fake);
    const d = new Date(Date.UTC(2026, 11, 10, 15, 0, 0)); // 10/12/2026 em SP
    const { yearId, monthId } = await drive.ensureMonthFolder(d);
    assert.equal(fake.files.get(yearId).name, "2026");
    assert.deepEqual(fake.files.get(yearId).parents, ["folder-root"]);
    assert.equal(fake.files.get(monthId).name, "12 - dezembro");
    assert.deepEqual(fake.files.get(monthId).parents, [yearId]);
    // Idempotente: segunda vez reutiliza as pastas.
    const again = await drive.ensureMonthFolder(d);
    assert.equal(again.monthId, monthId);
    assert.equal(fake.calls.create.filter((c) => c.requestBody.mimeType === FOLDER_MIME).length, 2);
  });

  it("uploadPhoto cria o arquivo na pasta do mês com o nome certo; trashFile só o arquivo", async () => {
    const fake = createFakeDriveApi();
    const drive = realDriveClient(fake);
    const { monthId } = await drive.ensureMonthFolder(new Date(Date.UTC(2026, 11, 10, 15, 0, 0)));
    const id = await drive.uploadPhoto({
      folderId: monthId, name: "12345 - foto A.jpg", buffer: Buffer.from("foto"),
    });
    const file = fake.files.get(id);
    assert.equal(file.name, "12345 - foto A.jpg");
    assert.deepEqual(file.parents, [monthId]);
    assert.equal(await drive.getFolderLink(monthId), `https://drive.google.com/drive/folders/${monthId}`);
    await drive.trashFile(id);
    assert.equal(fake.files.get(id).trashed, true);
    assert.equal(fake.files.get(monthId).trashed, false, "a pasta do mês não foi para a lixeira");
  });

  it("DRIVE_ROOT_FOLDER_ID configurado usa o id direto (sem procurar por nome)", async () => {
    const fake = createFakeDriveApi({ seedRoot: false });
    fake.files.set("id-da-pasta", {
      id: "id-da-pasta", name: "Qualquer nome", mimeType: FOLDER_MIME,
      parents: [], trashed: false, webViewLink: "https://x/id-da-pasta",
    });
    const drive = realDriveClient(fake, "id-da-pasta");
    assert.equal(await drive.ensureRoot(), "id-da-pasta");
    assert.equal(fake.calls.list.length, 0, "não procurou por nome");
  });
});

// ------------------------- API: PIN -------------------------
describe("API: PIN", () => {
  it("pin-status começa sem PIN; setup cria e devolve token; segundo setup dá 409; PIN curto dá 400", async (t) => {
    const env = await boot(null);
    t.after(() => env.close());
    const before = await api(env.base, "/api/pin-status");
    assert.equal(before.status, 200);
    assert.equal(before.data.pinSet, false);
    assert.equal(before.data.retentionDays, 180);
    assert.equal(before.data.driveConfigured, false, "sem Drive neste boot");

    const bad = await api(env.base, "/api/pin-setup", { method: "POST", body: { pin: "123" } });
    assert.equal(bad.status, 400);

    const setup = await api(env.base, "/api/pin-setup", { method: "POST", body: { pin: "123456" } });
    assert.equal(setup.status, 200);
    assert.ok(setup.data.token);

    const again = await api(env.base, "/api/pin-setup", { method: "POST", body: { pin: "654321" } });
    assert.equal(again.status, 409);

    const wrong = await api(env.base, "/api/pin-verify", { method: "POST", body: { pin: "000000" } });
    assert.equal(wrong.status, 401);
    const ok = await api(env.base, "/api/pin-verify", { method: "POST", body: { pin: "123456" } });
    assert.equal(ok.status, 200);
    assert.ok(ok.data.token);

    const anon = await api(env.base, "/api/receipts");
    assert.equal(anon.status, 401, "histórico sem token recusa");
    const me = await api(env.base, "/api/receipts", { token: setup.data.token });
    assert.equal(me.status, 200);
    assert.deepEqual(me.data.receipts, []);
  });

  it("logout invalida o token", async (t) => {
    const env = await boot(null);
    t.after(() => env.close());
    const token = await loginAs(t, env.base);
    const out = await api(env.base, "/api/pin-logout", { method: "POST", token });
    assert.equal(out.status, 200);
    const after = await api(env.base, "/api/receipts", { token });
    assert.equal(after.status, 401);
  });
});

// ------------------------- API: envio + upload (Drive falso) -------------------------
describe("API: envio e upload ao Drive", () => {
  it("envio cria o comprovante pendente e o upload em 2º plano marca enviado com link e nomes certos", async (t) => {
    const fake = createFakeDriveApi();
    const drive = realDriveClient(fake);
    const env = await boot(drive);
    t.after(() => env.close());
    const token = await loginAs(t, env.base);
    const status = await api(env.base, "/api/pin-status");
    assert.equal(status.data.driveConfigured, true);

    const sent = await api(env.base, "/api/receipts", {
      method: "POST", token,
      body: { orderNumber: "12345", photos: [photo(0), photo(1)] },
    });
    assert.equal(sent.status, 201, JSON.stringify(sent.data));
    assert.equal(sent.data.receipt.orderNumber, "12345");
    assert.equal(sent.data.receipt.photoCount, 2);
    assert.equal(sent.data.receipt.status, "pendente");

    const done = await waitFor(async () => {
      const r = await api(env.base, `/api/receipts/${sent.data.receipt.id}`, { token });
      return r.data.receipt.status === "enviado" ? r.data.receipt : null;
    }, "upload ao Drive falso concluir");
    assert.equal(done.driveFolderLink, `https://drive.google.com/drive/folders/${done.driveFolderId}`);
    assert.equal(done.driveFileIds.length, 2);

    // Hierarquia: raiz → ano → mês; fotos direto na pasta do mês.
    const monthFolder = fake.files.get(done.driveFolderId);
    assert.equal(monthFolder.name, "12 - dezembro");
    const yearFolder = fake.files.get(monthFolder.parents[0]);
    assert.equal(yearFolder.name, "2026");
    assert.deepEqual(yearFolder.parents, ["folder-root"]);
    const uploaded = done.driveFileIds.map((id) => fake.files.get(id));
    assert.deepEqual(uploaded.map((f) => f.name), ["12345 - foto A.jpg", "12345 - foto B.jpg"]);
    assert.ok(uploaded.every((f) => f.parents[0] === done.driveFolderId), "fotos direto na pasta do mês");
    // Cópias locais apagadas depois do envio (o arquivo passou pelo
    // diretório temporário deste teste — sem o dataDir injetado, o
    // teste anterior passava sem verificar nada).
    assert.equal(existsSync(join(env.dir, "uploads", `receipt-${sent.data.receipt.id}-1.jpg`)), false);
    assert.equal(existsSync(join(env.dir, "uploads", `receipt-${sent.data.receipt.id}-2.jpg`)), false);
  });

  it("validação: sem número, sem foto e com 5 fotos dá 400", async (t) => {
    const env = await boot(null);
    t.after(() => env.close());
    const token = await loginAs(t, env.base);
    for (const body of [
      { orderNumber: "", photos: [photo()] },
      { orderNumber: "12345", photos: [] },
      { orderNumber: "12345", photos: [photo(), photo(), photo(), photo(), photo()] },
      { orderNumber: "x".repeat(31), photos: [photo()] },
    ]) {
      const r = await api(env.base, "/api/receipts", { method: "POST", token, body });
      assert.equal(r.status, 400, JSON.stringify(body));
    }
  });

  it("sem Drive configurado, o envio fica com erro claro e o servidor não quebra", async (t) => {
    const env = await boot(null); // drive = null → não configurado
    t.after(() => env.close());
    const token = await loginAs(t, env.base);
    const sent = await api(env.base, "/api/receipts", {
      method: "POST", token,
      body: { orderNumber: "99999", photos: [photo()] },
    });
    assert.equal(sent.status, 201);
    const failed = await waitFor(async () => {
      const r = await api(env.base, `/api/receipts/${sent.data.receipt.id}`, { token });
      return r.data.receipt.status === "erro" ? r.data.receipt : null;
    }, "upload falhar por falta de Drive");
    assert.match(failed.error, /Drive não conectado/);
    // O histórico continua funcionando.
    const list = await api(env.base, "/api/receipts", { token });
    assert.equal(list.data.receipts[0].orderNumber, "99999");
  });

  it("retry: upload que falha na 1ª vez é retentado e vira enviado; retry de enviado dá 409", async (t) => {
    const fake = createFakeDriveApi();
    const drive = realDriveClient(fake);
    // Faz o 1º upload falhar (simula a pasta sem acesso) e depois funcionar.
    const realUpload = drive.uploadPhoto.bind(drive);
    let attempts = 0;
    drive.uploadPhoto = async (args) => {
      attempts++;
      if (attempts === 1) throw new Error("acesso negado (simulado)");
      return realUpload(args);
    };
    const env = await boot(drive);
    t.after(() => env.close());
    const token = await loginAs(t, env.base);
    const sent = await api(env.base, "/api/receipts", {
      method: "POST", token,
      body: { orderNumber: "777", photos: [photo()] },
    });
    const failed = await waitFor(async () => {
      const r = await api(env.base, `/api/receipts/${sent.data.receipt.id}`, { token });
      return r.data.receipt.status === "erro" ? r.data.receipt : null;
    }, "1ª tentativa falhar");
    assert.match(failed.error, /acesso negado/);
    const retried = await api(env.base, `/api/receipts/${sent.data.receipt.id}/retry`, {
      method: "POST", token, body: {},
    });
    assert.equal(retried.status, 200, JSON.stringify(retried.data));
    const done = await waitFor(async () => {
      const r = await api(env.base, `/api/receipts/${sent.data.receipt.id}`, { token });
      return r.data.receipt.status === "enviado" ? r.data.receipt : null;
    }, "retry concluir");
    assert.equal(done.driveFileIds.length, 1);
    const again = await api(env.base, `/api/receipts/${sent.data.receipt.id}/retry`, {
      method: "POST", token, body: {},
    });
    assert.equal(again.status, 409, "enviado não precisa de novo envio");
  });

  it("histórico: mais recentes primeiro; DTO só expõe o necessário", async (t) => {
    const fake = createFakeDriveApi();
    const env = await boot(realDriveClient(fake));
    t.after(() => env.close());
    const token = await loginAs(t, env.base);
    for (const n of ["111", "222"]) {
      await api(env.base, "/api/receipts", {
        method: "POST", token, body: { orderNumber: n, photos: [photo()] },
      });
    }
    const list = await waitFor(async () => {
      const r = await api(env.base, "/api/receipts", { token });
      return r.data.receipts.length === 2 && r.data.receipts.every((x) => x.status === "enviado")
        ? r.data.receipts
        : null;
    }, "dois envios concluírem");
    assert.deepEqual(list.map((r) => r.orderNumber), ["222", "111"]);
    assert.ok(!("blobKeys" in list[0]), "o DTO não vaza chaves internas");
  });
});

// ------------------------- API: limpeza de retenção -------------------------
describe("limpeza de retenção (180 dias)", () => {
  it("apaga os arquivos do comprovante velho um a um, marca expirado e NUNCA toca na pasta do mês", async (t) => {
    const fake = createFakeDriveApi();
    const drive = realDriveClient(fake);
    const env = await boot(drive);
    t.after(() => env.close());
    const token = await loginAs(t, env.base);

    async function sendAndWait(orderNumber) {
      const sent = await api(env.base, "/api/receipts", {
        method: "POST", token, body: { orderNumber, photos: [photo(), photo()] },
      });
      return waitFor(async () => {
        const r = await api(env.base, `/api/receipts/${sent.data.receipt.id}`, { token });
        return r.data.receipt.status === "enviado" ? r.data.receipt : null;
      }, `envio ${orderNumber} concluir`);
    }
    const old = await sendAndWait("100");
    const recent = await sendAndWait("200");
    // Envelhece só o primeiro: uploaded_at há 181 dias.
    const oldDate = new Date(Date.now() - 181 * 86_400_000).toISOString();
    env.db.prepare("UPDATE receipts SET uploaded_at = ? WHERE id = ?").run(oldDate, old.id);

    const { cleanupExpiredReceipts: cleanup } = await import("../server/src/receipts.js");
    const result = await cleanup(env.db, env.dir, drive);
    assert.deepEqual(result, { expirados: 1, arquivos: 2, driveConfigurado: true });

    // Só os arquivos do comprovante velho foram para a lixeira.
    assert.deepEqual(fake.calls.update.map((c) => c.fileId).sort(), [...old.driveFileIds].sort());
    for (const id of old.driveFileIds) assert.equal(fake.files.get(id).trashed, true);
    assert.equal(fake.files.get(old.driveFolderId).trashed, false, "a pasta do mês continua");
    for (const id of recent.driveFileIds) assert.equal(fake.files.get(id).trashed, false);
    const rows = listReceipts(env.db, 10);
    assert.equal(rows.find((r) => r.id === old.id).status, "expirado");
    assert.equal(rows.find((r) => r.id === recent.id).status, "enviado");
  });

  it("sem Drive configurado a limpeza não marca nada", async (t) => {
    const env = await boot(null);
    t.after(() => env.close());
    const { cleanupExpiredReceipts: cleanup } = await import("../server/src/receipts.js");
    const result = await cleanup(env.db, env.dir, null);
    assert.deepEqual(result, { expirados: 0, arquivos: 0, driveConfigurado: false });
  });
});

// ------------------------- estáticos e saúde -------------------------
describe("estáticos e saúde", () => {
  it("GET / serve o site com os textos certos e sem seção de Ajustes", async (t) => {
    const env = await boot(null);
    t.after(() => env.close());
    const res = await fetch(`${env.base}/`);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.match(html, /Comprovante de Entrega/);
    assert.match(html, /Fotografar o canhoto/);
    assert.match(html, /Enviar comprovante/);
    assert.match(html, /created by Muse/);
    assert.match(html, /logo\.png/);
    assert.doesNotMatch(html, /Ajustes/, "sem seção de Ajustes");
    assert.doesNotMatch(html, /Trocar o PIN/, "sem troca de PIN na tela");
    const css = await fetch(`${env.base}/styles.css`);
    assert.equal(css.status, 200);
    const js = await fetch(`${env.base}/app.js`);
    assert.equal(js.status, 200);
    const logo = await fetch(`${env.base}/logo.png`);
    assert.equal(logo.status, 200);
    const health = await fetch(`${env.base}/healthz`);
    assert.deepEqual(await health.json(), { ok: true });
  });
});

// ------------------------- OAuth do Drive -------------------------
describe("OAuth do Google Drive", () => {
  it("createDriveClient prefere OAuth quando há refresh token", () => {
    const fake = createFakeDriveApi();
    const drive = createDriveClient({
      credentialsJson: FAKE_KEY_JSON,
      oauth: { clientId: "id", clientSecret: "segredo", refreshToken: "token" },
      driveApi: fake.api,
    });
    assert.equal(drive.mode, "oauth");
    const semToken = createDriveClient({
      credentialsJson: FAKE_KEY_JSON,
      oauth: { clientId: "id", clientSecret: "segredo", refreshToken: null },
      driveApi: fake.api,
    });
    assert.equal(semToken.mode, "service-account");
  });

  it("fluxo: PIN errado recusa, PIN certo redireciona ao Google, callback guarda o token", async (t) => {
    const dir = tempDir();
    const db = openDb(dir);
    const app = createApp({
      db, drive: null, dataDir: dir,
      oauth: {
        clientId: "cliente-teste",
        clientSecret: "segredo-teste",
        publicBaseUrl: "https://exemplo.test",
        exchangeCode: async (code) => {
          assert.equal(code, "codigo-teste");
          return "refresh-token-teste";
        },
      },
    });
    const server = await startServer(0, app, dir);
    t.after(async () => {
      await new Promise((r) => server.close(r));
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${server.address().port}`;
    await loginAs(t, base);

    const startPage = await fetch(`${base}/oauth/start`);
    assert.equal(startPage.status, 200);
    assert.match(await startPage.text(), /Conectar o Google Drive/);

    const wrong = await fetch(`${base}/oauth/start`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "pin=000000",
      redirect: "manual",
    });
    assert.equal(wrong.status, 401);

    const ok = await fetch(`${base}/oauth/start`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "pin=123456",
      redirect: "manual",
    });
    assert.equal(ok.status, 302);
    const location = ok.headers.get("location");
    assert.match(location, /^https:\/\/accounts\.google\.com\//);
    const state = new URL(location).searchParams.get("state");
    assert.ok(state);
    assert.equal(
      new URL(location).searchParams.get("redirect_uri"),
      "https://exemplo.test/oauth/callback",
    );

    const badState = await fetch(`${base}/oauth/callback?code=codigo-teste&state=errado`);
    assert.equal(badState.status, 400);

    const callback = await fetch(`${base}/oauth/callback?code=codigo-teste&state=${state}`);
    assert.equal(callback.status, 200);
    assert.match(await callback.text(), /Drive conectado/);

    const status = await api(base, "/api/pin-status");
    assert.equal(status.data.driveOAuthConnected, true);
    assert.equal(status.data.driveOAuthReady, true);

    const again = await fetch(`${base}/oauth/start`);
    assert.match(await again.text(), /já conectado/);
  });
});

// ------------------------- modo offline (PWA + fila) -------------------------
describe("modo offline: idempotência e data da captura", () => {
  it("reenvio do mesmo clientReceiptId devolve o mesmo comprovante, sem duplicar foto nem upload", async (t) => {
    const fake = createFakeDriveApi();
    const env = await boot(realDriveClient(fake));
    t.after(() => env.close());
    const token = await loginAs(t, env.base);
    const body = {
      orderNumber: "54321",
      photos: [photo()],
      clientReceiptId: "11111111-2222-4333-8444-555555555555",
      capturedAt: new Date().toISOString(),
    };
    const first = await api(env.base, "/api/receipts", { method: "POST", token, body });
    assert.equal(first.status, 201, JSON.stringify(first.data));
    assert.equal(first.data.receipt.clientReceiptId, body.clientReceiptId);
    const done = await waitFor(async () => {
      const r = await api(env.base, `/api/receipts/${first.data.receipt.id}`, { token });
      return r.data.receipt.status === "enviado" ? r.data.receipt : null;
    }, "1ª sincronização concluir");

    // Celular sincroniza de novo (resposta anterior se perdeu no caminho).
    const again = await api(env.base, "/api/receipts", { method: "POST", token, body });
    assert.equal(again.status, 201);
    assert.equal(again.data.receipt.id, first.data.receipt.id, "mesmo registro");
    assert.equal(again.data.receipt.status, "enviado");
    const list = await api(env.base, "/api/receipts", { token });
    assert.equal(list.data.receipts.length, 1, "um comprovante só no histórico");
    const uploaded = [...fake.files.values()].filter((f) => f.name === "54321 - foto A.jpg");
    assert.equal(uploaded.length, 1, "uma foto só no Drive");
    assert.equal(done.driveFileIds.length, 1);
  });

  it("capturedAt de outro mês vira created_at e a foto cai na pasta daquele mês", async (t) => {
    const fake = createFakeDriveApi();
    const env = await boot(realDriveClient(fake));
    t.after(() => env.close());
    const token = await loginAs(t, env.base);
    // Captura ~45 dias atrás (entrega sem sinal, sincronizou depois).
    const captured = new Date(Date.now() - 45 * 86_400_000);
    const sent = await api(env.base, "/api/receipts", {
      method: "POST", token,
      body: {
        orderNumber: "60001",
        photos: [photo()],
        clientReceiptId: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
        capturedAt: captured.toISOString(),
      },
    });
    assert.equal(sent.status, 201, JSON.stringify(sent.data));
    assert.equal(sent.data.receipt.createdAt, captured.toISOString());
    const done = await waitFor(async () => {
      const r = await api(env.base, `/api/receipts/${sent.data.receipt.id}`, { token });
      return r.data.receipt.status === "enviado" ? r.data.receipt : null;
    }, "upload do comprovante atrasado concluir");
    const monthFolder = fake.files.get(done.driveFolderId);
    assert.equal(monthFolder.name, monthFolderName(captured), "pasta do mês da entrega");
    const yearFolder = fake.files.get(monthFolder.parents[0]);
    assert.equal(yearFolder.name, yearOf(captured));
  });

  it("capturedAt inválido, futuro demais ou antigo demais usa o agora; clientReceiptId inválido dá 400", async (t) => {
    const env = await boot(null);
    t.after(() => env.close());
    const token = await loginAs(t, env.base);
    const before = Date.now();
    for (const capturedAt of [
      "não-é-data",
      new Date(Date.now() + 30 * 86_400_000).toISOString(),
      new Date(Date.now() - 800 * 86_400_000).toISOString(),
    ]) {
      const sent = await api(env.base, "/api/receipts", {
        method: "POST", token,
        body: { orderNumber: "60002", photos: [photo()], capturedAt },
      });
      assert.equal(sent.status, 201);
      const created = new Date(sent.data.receipt.createdAt).getTime();
      assert.ok(created >= before && created <= Date.now() + 5000, `created_at ~ agora (${capturedAt})`);
    }
    const bad = await api(env.base, "/api/receipts", {
      method: "POST", token,
      body: { orderNumber: "60003", photos: [photo()], clientReceiptId: "id com espaço!" },
    });
    assert.equal(bad.status, 400);
  });

  it("manifest e service worker são servidos; home referencia os dois", async (t) => {
    const env = await boot(null);
    t.after(() => env.close());
    const manifestRes = await fetch(`${env.base}/manifest.webmanifest`);
    assert.equal(manifestRes.status, 200);
    assert.match(manifestRes.headers.get("content-type"), /manifest\+json/);
    const manifest = await manifestRes.json();
    assert.equal(manifest.name, "Comprovante de Entrega — Veranum");
    assert.equal(manifest.display, "standalone");
    assert.ok(manifest.icons.some((i) => i.sizes === "192x192"));
    assert.ok(manifest.icons.some((i) => i.sizes === "512x512"));
    assert.ok(manifest.icons.some((i) => i.purpose === "maskable"));
    for (const icon of manifest.icons) {
      const res = await fetch(env.base + icon.src);
      assert.equal(res.status, 200, icon.src);
      assert.match(res.headers.get("content-type"), /image\/png/);
    }
    const swRes = await fetch(`${env.base}/sw.js`);
    assert.equal(swRes.status, 200);
    assert.match(swRes.headers.get("cache-control"), /no-cache/);
    const sw = await swRes.text();
    assert.match(sw, /\/api\//, "service worker trata /api/ à parte");
    assert.match(sw, /nunca cache/i);
    const offlineRes = await fetch(`${env.base}/offline.js`);
    assert.equal(offlineRes.status, 200);
    const home = await (await fetch(`${env.base}/`)).text();
    assert.match(home, /rel="manifest"/);
    assert.match(home, /theme-color/);
    assert.match(home, /offline\.js/);
    assert.match(home, /Instalar no celular/);
    assert.doesNotMatch(home, /sem salvar no celular/, "texto antigo saiu");
  });
});

// Fila + cofre do cliente, rodando o client/offline.js de verdade com
// localStorage de mentira (reserva) e o WebCrypto do Node.
describe("cliente offline (client/offline.js)", () => {
  function loadOffline() {
    const store = new Map();
    const localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };
    const sandbox = { console, btoa, atob, TextEncoder, TextDecoder, setTimeout };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    const code = readFileSync(new URL("../client/offline.js", import.meta.url), "utf8");
    vm.runInContext(code, sandbox);
    const offline = sandbox.EntregaOffline.makeOffline({
      localStorage,
      crypto: globalThis.crypto,
    });
    return { offline, store, EntregaOffline: sandbox.EntregaOffline };
  }

  it("fila: adiciona, lista em ordem de captura, atualiza e remove", async () => {
    const { offline, EntregaOffline } = loadOffline();
    const id1 = EntregaOffline.newClientReceiptId({ crypto: globalThis.crypto });
    const id2 = EntregaOffline.newClientReceiptId({ crypto: globalThis.crypto });
    assert.match(id1, /^[0-9a-f-]{36}$/);
    await offline.queueAdd({
      clientReceiptId: id2, orderNumber: "222", photos: [photo()],
      capturedAt: "2026-12-11T15:00:00.000Z", status: "pendente", attempts: 0,
    });
    await offline.queueAdd({
      clientReceiptId: id1, orderNumber: "111", photos: [photo()],
      capturedAt: "2026-12-11T12:00:00.000Z", status: "pendente", attempts: 0,
    });
    assert.deepEqual([...(await offline.queueList())].map((i) => i.orderNumber), ["111", "222"]);
    await offline.queueUpdate(id1, { attempts: 2, lastError: "sem sinal" });
    const updated = (await offline.queueList()).find((i) => i.clientReceiptId === id1);
    assert.equal(updated.attempts, 2);
    await offline.queueRemove(id1);
    assert.deepEqual([...(await offline.queueList())].map((i) => i.orderNumber), ["222"]);
  });

  it("cofre: PIN certo abre o token, PIN errado não; token puro não fica gravado", async () => {
    const { offline, store } = loadOffline();
    assert.equal(await offline.vaultExists(), false);
    assert.equal(await offline.vaultUnlock("123456"), null, "sem cofre, sem token");
    await offline.vaultSave("123456", "token-de-teste-abc");
    assert.equal(await offline.vaultExists(), true);
    assert.equal(await offline.vaultUnlock("123456"), "token-de-teste-abc");
    assert.equal(await offline.vaultUnlock("654321"), null, "PIN errado não abre");
    assert.equal(await offline.vaultUnlock("12345"), null);
    const gravado = [...store.values()].join(" ");
    assert.doesNotMatch(gravado, /token-de-teste-abc/, "token não fica em texto puro");
  });
});
