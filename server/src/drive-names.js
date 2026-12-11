// Nomes de pastas e arquivos do Drive — funções puras e testáveis.
// Organização decidida pelo David (10/12/2026):
//   Comprovantes de Entrega / <ano> / "<MM> - <mês>" / fotos direto aqui
// Sem pasta por venda: o nome da foto começa com o número da venda
// (crescente), então as fotos ficam em ordem e fáceis de localizar.
// Retenção: 180 dias (David, 10/12/2026).
import { fileURLToPath } from "node:url";

export const RETENTION_DAYS = Number(process.env.RETENTION_DAYS ?? 180);
export const DAY_MS = 86_400_000;
export const ROOT_FOLDER_NAME = "Comprovantes de Entrega";
export const PHOTO_LETTERS = ["A", "B", "C", "D"];
export const MAX_PHOTOS = 4;

const MONTH_NAMES_PT = [
  "janeiro", "fevereiro", "março", "abril", "maio", "junho",
  "julho", "agosto", "setembro", "outubro", "novembro", "dezembro",
];

// Ano e mês da data no fuso do David (America/Sao_Paulo), como no artefato.
function yearMonthParts(date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "numeric",
  }).formatToParts(date);
  const year = parts.find((p) => p.type === "year")?.value ?? String(date.getFullYear());
  const monthNum = Number(parts.find((p) => p.type === "month")?.value ?? date.getMonth() + 1);
  return { year, monthNum };
}

export function yearOf(date) {
  return yearMonthParts(date).year;
}

// Ex.: "12 - dezembro".
export function monthFolderName(date) {
  const { monthNum } = yearMonthParts(date);
  return `${String(monthNum).padStart(2, "0")} - ${MONTH_NAMES_PT[monthNum - 1] ?? ""}`;
}

// Ex.: "12345 - foto A.jpg".
export function photoFileName(orderNumber, index) {
  const letter = PHOTO_LETTERS[index] ?? String(index + 1);
  return `${orderNumber} - foto ${letter}.jpg`;
}

export function retentionCutoff(retentionDays = RETENTION_DAYS, now = new Date()) {
  return new Date(now.getTime() - retentionDays * DAY_MS);
}

export function isExpired(uploadedAt, retentionDays = RETENTION_DAYS, now = new Date()) {
  if (!uploadedAt) return false;
  return new Date(uploadedAt).getTime() < retentionCutoff(retentionDays, now).getTime();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  console.log("ano:", yearOf(new Date()));
  console.log("mês:", monthFolderName(new Date()));
  console.log("foto:", photoFileName("12345", 0));
  console.log("retenção (dias):", RETENTION_DAYS);
}
