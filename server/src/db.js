// Banco SQLite do Comprovante de Entrega (node:sqlite, sem dependências
// além do googleapis para o Drive).
// O arquivo vive em DATA_DIR (na Railway, o volume /data).
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export function openDb(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(join(dataDir, "app.db"));
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY,
      pin_salt TEXT,
      pin_hash TEXT,
      retention_days INTEGER NOT NULL DEFAULT 180
    );
    CREATE TABLE IF NOT EXISTS pin_sessions (
      token TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS receipts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_number TEXT NOT NULL,
      photo_count INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pendente',
      drive_folder_id TEXT,
      drive_folder_link TEXT,
      drive_file_ids TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      uploaded_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_receipts_status ON receipts(status);
    CREATE INDEX IF NOT EXISTS idx_receipts_created ON receipts(created_at);
  `);
  // Linha única de configurações (id = 1); retenção padrão 180 dias.
  db.prepare(
    "INSERT INTO settings (id, retention_days) VALUES (1, 180) ON CONFLICT(id) DO NOTHING",
  ).run();
  // Bancos antigos (do artefato, se algum dia migrado) ganham as colunas.
  for (const [table, col, type] of [
    ["receipts", "drive_folder_id", "TEXT"],
    ["receipts", "drive_folder_link", "TEXT"],
    ["receipts", "drive_file_ids", "TEXT"],
    ["receipts", "error", "TEXT"],
    ["receipts", "uploaded_at", "TEXT"],
  ]) {
    const exists = db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .some((r) => r.name === col);
    if (!exists) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
  }
  return db;
}

export function getSettings(db) {
  return db.prepare("SELECT * FROM settings WHERE id = 1").get();
}
