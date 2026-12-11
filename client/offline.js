// Modo offline do Comprovante de Entrega (celular do caminhão).
//
// Duas coisas moram no aparelho:
// 1. A FILA de comprovantes ainda não sincronizados (número da venda +
//    fotos). Fica no IndexedDB — NÃO vai para a galeria do celular —
//    e cada item é apagado assim que o servidor confirma o recebimento.
// 2. O COFRE: o token de sessão criptografado com uma chave derivada
//    do PIN (PBKDF2 + AES-GCM, WebCrypto). Sem internet, o PIN certo
//    descriptografa o token e libera capturar; o PIN errado não abre.
//    O token em texto puro nunca é gravado no aparelho.
//
// Sem IndexedDB, cai para localStorage. Sem WebCrypto, não há cofre
// (o desbloqueio volta a exigir internet, como antes).
(function (global) {
  "use strict";

  const DB_NAME = "comprovante-entrega";
  const DB_VERSION = 1;
  const QUEUE_STORE = "fila";
  const META_STORE = "meta";
  const VAULT_KEY = "cofre";
  const LS_QUEUE = "comprovante-entrega-fila-v1";
  const LS_VAULT = "comprovante-entrega-cofre-v1";
  const PBKDF2_ITERATIONS = 150000;

  function bytesToBase64(bytes) {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  function base64ToBytes(base64) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function makeOffline(env) {
    const indexedDB = env.indexedDB || null;
    const localStorage = env.localStorage || null;
    const subtle = env.crypto && env.crypto.subtle ? env.crypto.subtle : null;
    const randomBytes = (n) => {
      const bytes = new Uint8Array(n);
      env.crypto.getRandomValues(bytes);
      return bytes;
    };

    /* ------------------------------------------------ IndexedDB */
    let dbPromise = null;
    function openDb() {
      if (!indexedDB) return Promise.reject(new Error("sem IndexedDB"));
      if (!dbPromise) {
        dbPromise = new Promise((resolve, reject) => {
          const request = indexedDB.open(DB_NAME, DB_VERSION);
          request.onupgradeneeded = () => {
            const db = request.result;
            if (!db.objectStoreNames.contains(QUEUE_STORE)) {
              db.createObjectStore(QUEUE_STORE, { keyPath: "clientReceiptId" });
            }
            if (!db.objectStoreNames.contains(META_STORE)) {
              db.createObjectStore(META_STORE, { keyPath: "key" });
            }
          };
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      }
      return dbPromise;
    }

    function idb(store, mode, run) {
      return openDb().then(
        (db) =>
          new Promise((resolve, reject) => {
            const tx = db.transaction(store, mode);
            const request = run(tx.objectStore(store));
            tx.oncomplete = () => resolve(request ? request.result : undefined);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
          }),
      );
    }

    /* ------------------------------------------- reserva localStorage */
    function lsRead(key, fallback) {
      try {
        const raw = localStorage && localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch {
        return fallback;
      }
    }
    function lsWrite(key, value) {
      if (!localStorage) throw new Error("sem armazenamento no aparelho");
      localStorage.setItem(key, JSON.stringify(value));
    }

    // Tenta IndexedDB; se o aparelho não tiver (ou falhar), localStorage.
    async function withStore(store, mode, run, fallback) {
      if (indexedDB) {
        try {
          return await idb(store, mode, run);
        } catch {
          /* cai para a reserva */
        }
      }
      return fallback();
    }

    /* ------------------------------------------------------ fila */
    async function queueAdd(item) {
      await withStore(
        QUEUE_STORE,
        "readwrite",
        (store) => store.put(item),
        () => {
          const items = lsRead(LS_QUEUE, []).filter(
            (i) => i.clientReceiptId !== item.clientReceiptId,
          );
          items.push(item);
          lsWrite(LS_QUEUE, items);
        },
      );
      return item;
    }

    async function queueList() {
      const items = await withStore(
        QUEUE_STORE,
        "readonly",
        (store) => store.getAll(),
        () => lsRead(LS_QUEUE, []),
      );
      return (items || []).sort(
        (a, b) => String(a.capturedAt).localeCompare(String(b.capturedAt)),
      );
    }

    async function queueUpdate(clientReceiptId, patch) {
      const items = await queueList();
      const item = items.find((i) => i.clientReceiptId === clientReceiptId);
      if (!item) return null;
      Object.assign(item, patch);
      await queueAdd(item);
      return item;
    }

    async function queueRemove(clientReceiptId) {
      await withStore(
        QUEUE_STORE,
        "readwrite",
        (store) => store.delete(clientReceiptId),
        () => {
          lsWrite(
            LS_QUEUE,
            lsRead(LS_QUEUE, []).filter((i) => i.clientReceiptId !== clientReceiptId),
          );
        },
      );
    }

    /* ----------------------------------------------------- cofre */
    async function vaultRead() {
      const row = await withStore(
        META_STORE,
        "readonly",
        (store) => store.get(VAULT_KEY),
        () => lsRead(LS_VAULT, null),
      );
      return row && row.data ? row : null;
    }

    async function vaultExists() {
      return Boolean(await vaultRead());
    }

    async function deriveKey(pin, salt, iterations) {
      const material = await subtle.importKey(
        "raw",
        new TextEncoder().encode(pin),
        "PBKDF2",
        false,
        ["deriveKey"],
      );
      return subtle.deriveKey(
        { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
        material,
        { name: "AES-GCM", length: 256 },
        false,
        ["encrypt", "decrypt"],
      );
    }

    // Guarda o token criptografado com o PIN. Chamado depois de cada
    // desbloqueio online confirmado pelo servidor.
    async function vaultSave(pin, token) {
      if (!subtle) return false;
      const salt = randomBytes(16);
      const iv = randomBytes(12);
      const key = await deriveKey(pin, salt, PBKDF2_ITERATIONS);
      const plain = new TextEncoder().encode(
        JSON.stringify({ token, savedAt: new Date().toISOString() }),
      );
      const cipher = await subtle.encrypt({ name: "AES-GCM", iv }, key, plain);
      const row = {
        key: VAULT_KEY,
        salt: bytesToBase64(salt),
        iv: bytesToBase64(iv),
        iterations: PBKDF2_ITERATIONS,
        data: bytesToBase64(new Uint8Array(cipher)),
      };
      await withStore(
        META_STORE,
        "readwrite",
        (store) => store.put(row),
        () => lsWrite(LS_VAULT, row),
      );
      return true;
    }

    // PIN certo devolve o token; PIN errado (ou sem cofre) devolve null.
    async function vaultUnlock(pin) {
      if (!subtle) return null;
      const row = await vaultRead();
      if (!row) return null;
      try {
        const key = await deriveKey(
          pin,
          base64ToBytes(row.salt),
          row.iterations || PBKDF2_ITERATIONS,
        );
        const plain = await subtle.decrypt(
          { name: "AES-GCM", iv: base64ToBytes(row.iv) },
          key,
          base64ToBytes(row.data),
        );
        const parsed = JSON.parse(new TextDecoder().decode(plain));
        return parsed && parsed.token ? parsed.token : null;
      } catch {
        return null;
      }
    }

    return {
      hasCrypto: Boolean(subtle),
      queueAdd,
      queueList,
      queueUpdate,
      queueRemove,
      vaultExists,
      vaultSave,
      vaultUnlock,
    };
  }

  function newClientReceiptId(env) {
    const cryptoObj = (env && env.crypto) || global.crypto;
    if (cryptoObj && typeof cryptoObj.randomUUID === "function") {
      return cryptoObj.randomUUID();
    }
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  global.EntregaOffline = { makeOffline, newClientReceiptId };
})(typeof window !== "undefined" ? window : globalThis);
