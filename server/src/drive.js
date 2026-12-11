// Cliente do Google Drive com CONTA DE SERVIÇO (produção).
//
// No artefato da Muse o upload usa o conector google_drive (conta do
// David). Na Railway não existe esse conector, por isso aqui o acesso
// é pela API do Drive com uma conta de serviço:
//   GOOGLE_SERVICE_ACCOUNT_JSON — a chave JSON da conta de serviço
//     (o conteúdo inteiro do arquivo, como variável de ambiente).
//     NUNCA colocar a chave em código, arquivo ou GitHub.
//   DRIVE_ROOT_FOLDER_ID — (opcional) o id da pasta "Comprovantes de
//     Entrega" no Drive do David. Se não vier, o cliente procura uma
//     pasta com esse nome que o David compartilhou com o e-mail da
//     conta de serviço; se não achar, falha com erro claro em vez de
//     criar uma pasta no Drive da conta de serviço (que o David não veria).
//
// Sem a chave configurada, createDriveClient devolve null e o resto do
// sistema continua funcionando: o comprovante fica 'pendente'/'erro'
// com a mensagem "Drive não configurado" — o servidor nunca quebra
// por falta de credencial.
//
// Pastas: Comprovantes de Entrega / <ano> / "<MM> - <mês>" — as fotos
// vão DIRETO dentro da pasta do mês, sem pasta por venda (David,
// 10/12/2026). A limpeza de retenção apaga os ARQUIVOS um a um,
// nunca a pasta do mês (que é compartilhada).
import { google } from "googleapis";
import { Readable } from "node:stream";
import { ROOT_FOLDER_NAME, monthFolderName, yearOf } from "./drive-names.js";

const FOLDER_MIME = "application/vnd.google-apps.folder";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";

function parseCredentials(json) {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json);
    if (!parsed.client_email || !parsed.private_key) return null;
    return parsed;
  } catch {
    return null;
  }
}

// Devolve null quando não configurado (sem chave ou chave inválida).
// Recebe o objeto googleapis injetado nos testes (driveApi) para não
// depender da rede; em produção usa o googleapis de verdade.
export function createDriveClient({ credentialsJson, rootFolderId, driveApi = null } = {}) {
  const credentials = parseCredentials(credentialsJson);
  if (!credentials) return null;
  const auth = new google.auth.JWT({
    email: credentials.client_email,
    key: credentials.private_key,
    scopes: [DRIVE_SCOPE],
  });
  const api = driveApi ?? google.drive({ version: "v3", auth });
  return new DriveClient(api, rootFolderId ?? null);
}

export class DriveClient {
  constructor(api, rootFolderId) {
    this.api = api;
    this.rootFolderId = rootFolderId;
    this.rootResolved = null;
    this.configured = true;
  }

  async listFoldersByName(name, parentId = null) {
    const qParts = [
      `name = '${name.replace(/'/g, "\\'")}'`,
      `mimeType = '${FOLDER_MIME}'`,
      "trashed = false",
    ];
    if (parentId) qParts.push(`'${parentId}' in parents`);
    const res = await this.api.files.list({
      q: qParts.join(" and "),
      fields: "files(id, name)",
      pageSize: 10,
    });
    return res.data.files ?? [];
  }

  async createFolder(name, parentId) {
    const res = await this.api.files.create({
      requestBody: { name, mimeType: FOLDER_MIME, parents: [parentId] },
      fields: "id",
    });
    return res.data.id;
  }

  async findOrCreateFolder(name, parentId) {
    const found = await this.listFoldersByName(name, parentId);
    if (found[0]?.id) return found[0].id;
    return this.createFolder(name, parentId);
  }

  // Resolve a pasta-raiz ("Comprovantes de Entrega"): id configurado,
  // ou a pasta compartilhada com a conta de serviço. Erro claro se
  // não existir — nunca cria pasta nova no Drive da conta de serviço.
  async ensureRoot() {
    if (this.rootResolved) return this.rootResolved;
    if (this.rootFolderId) {
      const res = await this.api.files.get({
        fileId: this.rootFolderId,
        fields: "id, name, mimeType",
      });
      if (res.data.mimeType !== FOLDER_MIME) {
        throw new Error("DRIVE_ROOT_FOLDER_ID não é uma pasta no Drive.");
      }
      this.rootResolved = this.rootFolderId;
      return this.rootResolved;
    }
    const found = await this.listFoldersByName(ROOT_FOLDER_NAME);
    if (!found[0]?.id) {
      throw new Error(
        `Pasta "${ROOT_FOLDER_NAME}" não encontrada no Drive. Compartilhe-a com o e-mail da conta de serviço (com acesso de editor) ou configure DRIVE_ROOT_FOLDER_ID.`,
      );
    }
    this.rootResolved = found[0].id;
    return this.rootResolved;
  }

  // Pasta do ano e do mês da data (fuso America/Sao_Paulo).
  async ensureMonthFolder(date) {
    const rootId = await this.ensureRoot();
    const yearId = await this.findOrCreateFolder(yearOf(date), rootId);
    const monthId = await this.findOrCreateFolder(monthFolderName(date), yearId);
    return { yearId, monthId };
  }

  async getFolderLink(folderId) {
    const res = await this.api.files.get({ fileId: folderId, fields: "webViewLink" });
    return res.data.webViewLink ?? null;
  }

  async uploadPhoto({ folderId, name, buffer, mimeType = "image/jpeg" }) {
    const res = await this.api.files.create({
      requestBody: { name, parents: [folderId] },
      media: { mimeType, body: Readable.from(buffer) },
      fields: "id",
    });
    if (!res.data.id) throw new Error("O Drive não devolveu o id do arquivo enviado.");
    return res.data.id;
  }

  // Move UM arquivo para a lixeira. Nunca recebe id de pasta.
  async trashFile(fileId) {
    await this.api.files.update({ fileId, requestBody: { trashed: true } });
  }
}
