// PIN de acesso do site — mesmo padrão de senha do PDV
// (~/workspace/pdv-railway/server/src/auth.js): o PIN nunca é guardado,
// só o hash PBKDF2-SHA256 (100 mil iterações) com salt aleatório.
// O David cria o PIN na primeira abertura do site (nunca via chat,
// nunca em arquivo). Quem usa o site fica com um token aleatório
// (30 dias) no navegador — o PIN não vai em cada requisição.
// Troca de PIN: não existe na tela (decisão do David, 10/12/2026 —
// se precisar trocar, ele pede para a Muse). Para resetar, rode
// scripts/reset-pin.js com DATA_DIR apontando para o volume.
import { pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";

const ITERATIONS = 100000;
const KEY_LEN = 32;
const SALT_LEN = 16;
const SESSION_DAYS = 30;
const PIN_RE = /^\d{4,6}$/;

export function isValidPin(pin) {
  return typeof pin === "string" && PIN_RE.test(pin);
}

export function hashPin(pin, saltHex = null) {
  const salt = saltHex ?? randomBytes(SALT_LEN).toString("hex");
  const hash = pbkdf2Sync(pin, Buffer.from(salt, "hex"), ITERATIONS, KEY_LEN, "sha256");
  return { salt, hash: hash.toString("hex") };
}

export function verifyPin(pin, salt, hash) {
  if (!salt || !hash || !isValidPin(pin)) return false;
  const attempt = pbkdf2Sync(pin, Buffer.from(salt, "hex"), ITERATIONS, KEY_LEN, "sha256");
  const expected = Buffer.from(hash, "hex");
  if (attempt.length !== expected.length) return false;
  return timingSafeEqual(attempt, expected);
}

function newSession(db) {
  const token = randomBytes(32).toString("hex");
  const now = new Date();
  const expires = new Date(now.getTime() + SESSION_DAYS * 24 * 60 * 60 * 1000);
  db.prepare(
    "INSERT INTO pin_sessions (token, created_at, expires_at) VALUES (?, ?, ?)",
  ).run(token, now.toISOString(), expires.toISOString());
  return token;
}

export function pinStatus(db) {
  const row = db.prepare("SELECT pin_hash FROM settings WHERE id = 1").get();
  return { pinSet: Boolean(row?.pin_hash) };
}

export function setupPin(db, pin) {
  if (!isValidPin(pin)) {
    throw Object.assign(new Error("O PIN deve ter de 4 a 6 dígitos."), { status: 400 });
  }
  const row = db.prepare("SELECT pin_hash FROM settings WHERE id = 1").get();
  if (row?.pin_hash) {
    throw Object.assign(
      new Error("O PIN já foi criado. Para trocar, peça para a Muse."),
      { status: 409 },
    );
  }
  const { salt, hash } = hashPin(pin);
  db.prepare("UPDATE settings SET pin_salt = ?, pin_hash = ? WHERE id = 1").run(salt, hash);
  return { token: newSession(db) };
}

export function loginPin(db, pin) {
  if (!isValidPin(pin)) {
    throw Object.assign(new Error("PIN incorreto."), { status: 401 });
  }
  const row = db.prepare("SELECT pin_salt, pin_hash FROM settings WHERE id = 1").get();
  if (!row?.pin_hash) {
    throw Object.assign(new Error("O PIN ainda não foi criado."), { status: 401 });
  }
  if (!verifyPin(pin, row.pin_salt, row.pin_hash)) {
    throw Object.assign(new Error("PIN incorreto."), { status: 401 });
  }
  return { token: newSession(db) };
}

export function logoutPin(db, token) {
  if (token) db.prepare("DELETE FROM pin_sessions WHERE token = ?").run(token);
}

export function sessionFromToken(db, token) {
  if (!token) return null;
  const row = db
    .prepare("SELECT token FROM pin_sessions WHERE token = ? AND expires_at > ?")
    .get(token, new Date().toISOString());
  return row ? { token: row.token } : null;
}
