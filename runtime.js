// ══════════════════════════════════════════════════════════════
//  runtime.js — Core bot logic (Baileys, Pairing, Sessions)
// ══════════════════════════════════════════════════════════════

"use strict";

const crypto = require("crypto");
const pino = require("pino");
const {
  default: makeWASocket,
  DisconnectReason,
  Browsers,
  makeCacheableSignalKeyStore,
  fetchLatestWaWebVersion, // ✅ FIXED: Uses the latest WA Web version to prevent state sync errors
} = require("@whiskeysockets/baileys");

const CONFIG = require("./config");
const {
  getMongo,
  useMongoDBAuthState,
  getSessionConfig,
  saveSessionConfig,
  wipeSession,
  listStaleSessions,
  DEFAULT_GLOBAL,
} = require("./db");
const presenter = require("./presenter");
const { handleMessage, onPresenceUpdate, onCall, onMessageDelete } = presenter;

const logger = pino({ level: CONFIG.LOG_LEVEL || "info" });

const sessions = new Map();
let reservedSlots = 0;

const atCapacity = () => sessions.size + reservedSlots >= CONFIG.MAX_SESSIONS;
function reserveSlot() { if (atCapacity()) return false; reservedSlots++; return true; }
function releaseSlot() { if (reservedSlots > 0) reservedSlots--; }

async function bootSocket(sessionId) {
  let s = sessions.get(sessionId);
  if (s?.conn) return s.conn;
  if (s?.bootPromise) return s.bootPromise;

  if (!s) {
    s = {
      conn: null, socketReady: false, bootPromise: null,
      reconnectTimer: null, pairing: null, pairingNumber: null,
      lastSeen: Date.now(), config: null,
    };
    sessions.set(sessionId, s);
  }

  s.bootPromise = (async () => {
    const client = await getMongo();
    const collection = client.db(CONFIG.DB_NAME).collection("authState");
    const { state: waState, saveCreds } = await useMongoDBAuthState(collection, sessionId);
    
    // ✅ FIXED: Fetch latest WA version
    const { version } = await fetchLatestWaWebVersion();
    const isNewSession = !waState.creds.me;

    const sessionConfig = (await getSessionConfig(sessionId)) || {};
    s.config = sessionConfig;

    const conn = makeWASocket({
      version,
      auth: {
        creds: waState.creds,
        keys: makeCacheableSignalKeyStore(waState.keys, logger),
      },
      logger,
      browser: Browsers.macOS("Safari"),
      syncFullHistory: false,
      markOnlineOnConnect: true,
      generateHighQualityLinkPreview: false,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      keepAliveIntervalMs: 25000,
      fireInitQueries: !isNewSession,
      emitOwnEvents: false,
    });

    s.conn = conn;
    conn.ev.on("creds.update", saveCreds);
    conn.ev.on("error", (e) => console.error(`[${sessionId}] socket error:`, e?.message || e));

    conn.ev.on("messages.upsert", async (m) => {
      try {
        if (m.type !== "notify") return;
        s.lastSeen = Date.now();
        for (const msg of m.messages || []) {
          const pm = msg?.message?.protocolMessage;
          if (pm && (pm.type === 0 || pm.type === "REVOKE") && pm.key) {
            try { await onMessageDelete({ conn, deletes: [msg], sessionId, config: s.config }); } catch (e) {}
          }
        }
        await handleMessage({ conn, m, sessionId, config: s.config });
      } catch (e) { console.error(`[${sessionId}] handler:`, e.message); }
    });

    conn.ev.on("presence.update", async (p) => {
      try { await onPresenceUpdate({ conn, presence: p, sessionId, config: s.config }); } catch (e) {}
    });
    conn.ev.on("call", async (calls) => {
      try { await onCall({ conn, calls, sessionId, config: s.config }); } catch (e) {}
    });
    conn.ev.on("messages.update", async (updates) => {
      try {
        const deletes = updates.filter((u) => u?.update && u.update.message === null);
        if (deletes.length) await onMessageDelete({ conn, deletes, sessionId, config: s.config });
      } catch (e) {}
    });

    conn.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect } = update;
      if (connection === "open") {
        s.socketReady = true;
        s.pairing = null; s.pairingNumber = null;
        s.lastSeen = Date.now();
        console.log(`✅ [${sessionId}] connected as ${conn.user?.id}`);
        try {
          await collection.updateOne(
            { _id: `${sessionId}:meta` },
            { $set: { value: { jid: conn.user?.id, linkedAt: Date.now(), bot: sessionConfig.botName, pending: false } } },
            { upsert: true }
          );
        } catch {}
      }
      if (connection === "close") {
        s.socketReady = false;
        s.conn = null;
        s.bootPromise = null;
        const code = lastDisconnect?.error?.output?.statusCode;
        if (code === 401 || code === DisconnectReason.loggedOut) {
          sessions.delete(sessionId);
          try { await wipeSession(sessionId); } catch {}
          return;
        }
        if (code === 440) return;
        if (s.reconnectTimer) clearTimeout(s.reconnectTimer);
        s.reconnectTimer = setTimeout(() => {
          s.reconnectTimer = null;
          if (sessions.has(sessionId)) bootSocket(sessionId).catch(() => {});
        }, 5000);
      }
    });

    return conn;
  })();

  try {
    const conn = await s.bootPromise;
    s.bootPromise = null;
    return conn;
  } catch (e) {
    s.bootPromise = null;
    throw e;
  }
}

async function requestPairingCode(sessionId, phoneNumber) {
  const conn = await bootSocket(sessionId);
  const s = sessions.get(sessionId);
  if (!s) throw new Error("Session vanished.");
  if (conn.user) throw new Error("Session already paired.");
  
  await new Promise((resolve) => setTimeout(resolve, 3000)); // Wait for socket
  
  if (s.pairing && s.pairingNumber === phoneNumber) return s.pairing;

  let code;
  try {
    code = await conn.requestPairingCode(phoneNumber);
  } catch (e1) {
    await new Promise((r) => setTimeout(r, 1500));
    code = await conn.requestPairingCode(phoneNumber);
  }
  const formatted = code.match(/.{1,4}/g)?.join("-") || code;
  s.pairing = formatted; s.pairingNumber = phoneNumber;
  return formatted;
}

async function pair(sessionId, phoneNumber, botName) {
  const phone = String(phoneNumber || "").replace(/\D/g, "");
  if (!/^[1-9]\d{9,14}$/.test(phone)) throw new Error("Invalid phone number");

  await saveSessionConfig(sessionId, {
    botName: botName || CONFIG.BOT_NAME,
    footer: CONFIG.FOOTER,
    version: CONFIG.VERSION,
    prefix: CONFIG.PREFIX,
    ownerNumber: phone,
    ownerName: CONFIG.OWNER_NAME,
    workMode: CONFIG.WORK_MODE,
    overrides: {},
    global: { ...DEFAULT_GLOBAL },
  });

  const client = await getMongo();
  await client.db(CONFIG.DB_NAME).collection("authState").updateOne(
    { _id: `${sessionId}:meta` },
    { $set: { value: { jid: null, linkedAt: null, pending: true, createdAt: Date.now() } } },
    { upsert: true }
  );

  try {
    const code = await requestPairingCode(sessionId, phone);
    return { success: true, sessionId, code };
  } catch (e) {
    try { await wipeSession(sessionId); } catch {}
    sessions.delete(sessionId);
    throw e;
  }
}

async function resumeSessions() {
  try {
    const client = await getMongo();
    const metas = await client.db(CONFIG.DB_NAME).collection("authState")
      .find({ _id: { $regex: ":meta$" }, "value.pending": { $ne: true } })
      .sort({ "value.linkedAt": -1 }).limit(CONFIG.MAX_SESSIONS).toArray();

    for (const meta of metas) {
      const sessionId = meta._id.replace(/:meta$/, "");
      if (sessions.has(sessionId)) continue;
      if (sessions.size >= CONFIG.MAX_SESSIONS) break;
      bootSocket(sessionId).catch(() => {});
    }
  } catch (e) {}
}

async function reapOnce() {
  const now = Date.now();
  for (const [sessionId, s] of sessions.entries()) {
    if (!s.lastSeen || now - s.lastSeen <= CONFIG.SESSION_TTL_MS) continue;
    try { s.conn?.end?.(undefined); } catch {}
    if (s.reconnectTimer) { clearTimeout(s.reconnectTimer); s.reconnectTimer = null; }
    sessions.delete(sessionId);
  }
  try {
    const stale = await listStaleSessions([...sessions.keys()]);
    for (const sid of stale) {
      if (sessions.has(sid)) continue;
      try { await wipeSession(sid); } catch (e) {}
    }
  } catch (e) {}
}

let reaperTimer = null;
function startReaper() {
  if (reaperTimer) return;
  reaperTimer = setInterval(reapOnce, 60 * 60 * 1000);
  reaperTimer.unref?.();
}
function stopReaper() { if (reaperTimer) { clearInterval(reaperTimer); reaperTimer = null; } }

function getStatus(sessionId) {
  const s = sessions.get(sessionId);
  if (!s) return null;
  return {
    bot: s.config?.botName || CONFIG.BOT_NAME,
    version: s.config?.version || CONFIG.VERSION,
    connected: !!s.conn?.user,
    jid: s.conn?.user?.id || null,
    socketReady: s.socketReady,
  };
}

async function updateConfig(sessionId, patch) {
  const s = sessions.get(sessionId);
  if (!s) throw new Error("Unknown session");
  const clean = {};
  if (patch.workMode) clean.workMode = String(patch.workMode).toLowerCase();
  if (patch.prefix) clean.prefix = String(patch.prefix).slice(0, 3);
  if (patch.botName) clean.botName = String(patch.botName).slice(0, 30);
  if (Object.keys(clean).length === 0) throw new Error("No valid fields to update");

  await saveSessionConfig(sessionId, clean);
  s.config = (await getSessionConfig(sessionId)) || {};
  return s.config;
}

function publicCommands() { return presenter.listCommands().filter((c) => !c.hidden && !c.ownerOnly); }
async function reloadCommands() { await presenter._reload(); return presenter.listCommands().length; }
function stats() { return { sessions: sessions.size, reserved: reservedSlots, capacity: CONFIG.MAX_SESSIONS }; }

module.exports = {
  bootSocket, sessions, reserveSlot, releaseSlot,
  pair, getStatus, updateConfig, publicCommands,
  reloadCommands, stats, resumeSessions, startReaper, stopReaper, presenter,
};