// Reseta o PIN de acesso: apaga o hash/salt e as sessões, para o David
// criar um PIN novo na primeira abertura do site.
//
// Uso (na Railway, via CLI, com o volume montado):
//   DATA_DIR=/data node scripts/reset-pin.js
// Local:
//   DATA_DIR=/caminho/do/volume node scripts/reset-pin.js
//
// Não existe troca de PIN na tela do site (decisão do David, 10/12/2026
// — se precisar trocar, ele pede para a Muse). Este script é o caminho
// de recuperação quando o PIN é esquecido.
import { openDb } from "../server/src/db.js";
import { resolve } from "node:path";

const dataDir = resolve(process.env.DATA_DIR ?? process.cwd());
const db = openDb(dataDir);
const before = db.prepare("SELECT pin_hash IS NOT NULL AS had FROM settings WHERE id = 1").get();
db.prepare("UPDATE settings SET pin_salt = NULL, pin_hash = NULL WHERE id = 1").run();
db.prepare("DELETE FROM pin_sessions").run();
console.log(
  `PIN resetado em ${dataDir} (havia PIN: ${before?.had ? "sim" : "não"}). O David pode criar um PIN novo na primeira abertura.`,
);
db.close();
