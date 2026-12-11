// Cliente do Google Drive (produção) — OAuth do próprio David.
//
// ATENÇÃO (aprendido em 11/12/2026, no primeiro envio real): conta de
// serviço NÃO tem cota de armazenamento e o Google recusa criar
// arquivo no Drive pessoal de outra pessoa ("Service Accounts do not
// have storage quota"), mesmo com a pasta compartilhada como editor.
// Por isso o upload em produção é como o próprio David, via OAuth:
//   GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET — cliente
//     OAuth "Web application" do projeto no Google Cloud (variáveis
//     de ambiente na Railway; NUNCA em código, arquivo ou GitHub).
//   O refresh token NÃO vai em variável: o David autoriza uma vez em
//     /oauth/start (com o PIN do site) e o token fica guardado só no
//     banco do volume (settings.google_refresh_token).
//   DRIVE_ROOT_FOLDER_ID — (opcional) o id da pasta "Comprovantes de
//     Entrega" no Drive do David. Se não vier, procura uma pasta com
//     esse nome no Drive dele.
// A conta de serviço (GOOGLE_SERVICE_ACCOUNT_JSON) continua aceita
// como reserva para leitura/organização, mas não serve para upload
// em Drive pessoal — o OAuth tem prioridade sempre que houver token.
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

// Cliente OAuth2 do Google (para gerar a URL de autorização e trocar
// o código pelo refresh token). redirectUri precisa estar cadastrada
// no cliente OAuth no Google Cloud Console, igualzinha.
export function createOAuth2Client({ clientId, clientSecret, redirectUri } = {}) {
  if (!clientId || !clientSecret) return null;
  return new google.auth.OAuth2(clientId, clientSecret, redirectUri);
}

export function oauthConfigured({ clientId, clientSecret } = {}) {
  return Boolean(clientId && clientSecret);
}

// Devolve null quando não configurado.
// Prioridade: OAuth do David (refresh token presente) > conta de
// serviço. Recebe a API injetada nos testes (driveApi).
export function createDriveClient({
  credentialsJson,
  oauth = null,
  rootFolderId,
  driveApi = null,
} = {}) {
  if (oauth?.clientId && oauth?.clientSecret && oauth?.refreshToken) {
    const auth = createOAuth2Client(oauth);
    auth.setCredentials({ refresh_token: oauth.refreshToken });
    const api = driveApi ?? google.drive({ version: "v3", auth });
    const client = new DriveClient(api, rootFolderId ?? null);
    client.mode = "oauth";
    return client;
  }
  const credentials = parseCredentials(credentialsJson);
  if (!credentials) return null;
  const auth = new google.auth.JWT({
    email: credentials.client_email,
    key: credentials.private_key,
    scopes: [DRIVE_SCOPE],
  });
  const api = driveApi ?? google.drive({ version: "v3", auth });
  const client = new DriveClient(api, rootFolderId ?? null);
  client.mode = "service-account";
  return client;
}

export { DRIVE_SCOPE };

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
        `Pasta "${ROOT_FOLDER_NAME}" não encontrada no Drive. Crie a pasta no Drive ou configure DRIVE_ROOT_FOLDER_ID.`,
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
