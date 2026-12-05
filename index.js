// ══════════════════════════════════════════════════════════════
//  index.js — 303-XMD Bot Server (Repo A — Render Ready)
// ══════════════════════════════════════════════════════════════

"use strict";

// ✅ Load environment variables for Render
require("dotenv").config();

const express = require("express");
const crypto = require("crypto");
const pino = require("pino");
const {
  default: makeWASocket,
  DisconnectReason,
  Browsers,
  makeCacheableSignalKeyStore,
  fetchLatestWaWebVersion, // ✅ FIX: Uses latest WA version to prevent "Couldn't link device"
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

// ── Process-level safety ──────────────────────────────────
process.on("uncaughtException", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(`\n❌ Port already in use.\n`);
    process.exit(1);
  }
  console.error("Uncaught Exception:", err);
});
process.on("unhandledRejection", (reason) => {
  console.error("Unhandled Rejection:", reason);
});

// ── Sessions ──────────────────────────────────────────────
const sessions = new Map();
let reservedSlots = 0;
const atCapacity = () => sessions.size + reservedSlots >= CONFIG.MAX_SESSIONS;
function reserveSlot() { if (atCapacity()) return false; reservedSlots++; return true; }
function releaseSlot() { if (reservedSlots > 0) reservedSlots--; }

// ══════════════════════════════════════════════════════════════
//  BOOT SOCKET (per user)
// ══════════════════════════════════════════════════════════════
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
    
    // ✅ FIX: Fetch latest WA version
    const { version } = await fetchLatestWaWebVersion();
    console.log(`[${sessionId}] Using WA version: ${version.join('.')}`);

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
      try { await onPresenceUpdate({ conn, presence: p, sessionId, config: s.config }); }
      catch (e) { console.error(`[${sessionId}] presence:`, e.message); }
    });
    conn.ev.on("call", async (calls) => {
      try { await onCall({ conn, calls, sessionId, config: s.config }); }
      catch (e) { console.error(`[${sessionId}] call:`, e.message); }
    });
    conn.ev.on("messages.update", async (updates) => {
      try {
        const deletes = updates.filter(
          (u) => u?.update && u.update.message === null &&
            (u.update.messageStubType === 1 || Array.isArray(u.update.messageStubParameters))
        );
        if (deletes.length) await onMessageDelete({ conn, deletes, sessionId, config: s.config });
      } catch (e) { console.error(`[${sessionId}] delete:`, e.message); }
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

        if (isNewSession) {
          try {
            const num = conn.user?.id.split(":")[0].split("@")[0];
            const bname = sessionConfig.botName || CONFIG.BOT_NAME;
            const bver  = sessionConfig.version  || CONFIG.VERSION;
            const bpre  = sessionConfig.prefix   || CONFIG.PREFIX;
            const bmode = sessionConfig.workMode || CONFIG.WORK_MODE;
            const bfoot = sessionConfig.footer   || CONFIG.FOOTER;
            await conn.sendMessage(`${num}@s.whatsapp.net`, {
              text: `👋 *${bname}* is online!\n\n📦 Version: *v${bver}*\n🔑 Session: *${sessionId}*\n⚙️ Prefix: *${bpre}*\n🌐 Mode: *${bmode}*\n\n_${bfoot}_`,
            });
          } catch {}
        }
      }

      if (connection === "close") {
        s.socketReady = false;
        s.conn = null;
        s.bootPromise = null;
        const code = lastDisconnect?.error?.output?.statusCode;
        console.log(`❌ [${sessionId}] closed. code=${code}`);

        if (code === 401 || code === DisconnectReason.loggedOut) {
          sessions.delete(sessionId);
          try { await wipeSession(sessionId); } catch {}
          return;
        }
        if (code === 440) return;

        if (s.reconnectTimer) clearTimeout(s.reconnectTimer);
        s.reconnectTimer = setTimeout(() => {
          s.reconnectTimer = null;
          if (sessions.has(sessionId)) {
            bootSocket(sessionId).catch((e) => console.error(`[${sessionId}] reconnect:`, e.message));
          }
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitForSocketOpen(conn, timeoutMs = 60000) {
  if (conn.user) return;
  if (conn.ws?.isOpen) return;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      conn.ev.off("connection.update", onUpdate);
      reject(new Error("Socket not ready (timeout)."));
    }, timeoutMs);
    function onUpdate(u) {
      if (u?.connection === "connecting" || u?.qr || u?.connection === "open") {
        clearTimeout(timer);
        conn.ev.off("connection.update", onUpdate);
        resolve();
      }
    }
    conn.ev.on("connection.update", onUpdate);
  });
}

async function requestPairingCode(sessionId, phoneNumber) {
  const conn = await bootSocket(sessionId);
  const s = sessions.get(sessionId);
  if (!s) throw new Error("Session vanished.");
  if (conn.user) throw new Error("Session already paired.");
  await waitForSocketOpen(conn);
  if (s.pairing && s.pairingNumber === phoneNumber) return s.pairing;

  let code;
  try {
    code = await conn.requestPairingCode(phoneNumber);
  } catch (e1) {
    await sleep(1500);
    code = await conn.requestPairingCode(phoneNumber);
  }
  const formatted = code.match(/.{1,4}/g)?.join("-") || code;
  s.pairing = formatted; s.pairingNumber = phoneNumber;
  return formatted;
}

// ══════════════════════════════════════════════════════════════
//  EXPRESS (Internal API for Repo B)
// ══════════════════════════════════════════════════════════════
const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "16kb" }));

// ✅ Middleware to enforce the INTERNAL_API_KEY from Repo B
function auth(req, res) {
  const key = req.headers["x-internal-key"];
  if (key !== process.env.INTERNAL_API_KEY) {
    res.status(401).json({ error: "Unauthorized" });
    return false;
  }
  return true;
}

app.get("/internal/health", (req, res) => {
  if (!auth(req, res)) return;
  res.json({ ok: true, bot: CONFIG.BOT_NAME, version: CONFIG.VERSION, sessions: sessions.size, capacity: CONFIG.MAX_SESSIONS });
});

app.post("/internal/pair", async (req, res) => {
  if (!auth(req, res)) return;
  
  let reserved = false;
  let sessionId = null;
  try {
    if (!reserveSlot()) return res.status(503).json({ error: "Server at capacity" });
    reserved = true;

    const phone = String(req.body?.phone || "").replace(/[^0-9]/g, "");
    if (phone.length < 10 || phone.length > 15 || !/^[1-9]\d{9,14}$/.test(phone)) {
      return res.status(400).json({ error: "Invalid phone number" });
    }
    const customName = String(req.body?.botName || "").slice(0, 30);
    sessionId = crypto.randomBytes(16).toString("hex");

    await saveSessionConfig(sessionId, {
      botName: customName || CONFIG.BOT_NAME, footer: CONFIG.FOOTER, version: CONFIG.VERSION,
      prefix: CONFIG.PREFIX, ownerNumber: phone, ownerName: CONFIG.OWNER_NAME,
      workMode: CONFIG.WORK_MODE, overrides: {}, global: { ...DEFAULT_GLOBAL },
    });

    const client = await getMongo();
    await client.db(CONFIG.DB_NAME).collection("authState").updateOne(
      { _id: `${sessionId}:meta` },
      { $set: { value: { jid: null, linkedAt: null, pending: true, createdAt: Date.now() } } },
      { upsert: true }
    );

    let code;
    try {
      code = await requestPairingCode(sessionId, phone);
    } catch (pairErr) {
      try { await wipeSession(sessionId); } catch {}
      sessions.delete(sessionId);
      return res.status(500).json({ error: pairErr.message || "Pairing failed" });
    }

    return res.json({ success: true, sessionId, code, bot: customName || CONFIG.BOT_NAME });
  } catch (e) {
    if (sessionId) {
      try { await wipeSession(sessionId); } catch {}
      sessions.delete(sessionId);
    }
    return res.status(500).json({ error: e.message });
  } finally {
    if (reserved) releaseSlot();
  }
});

app.get("/internal/status/:sessionId", (req, res) => {
  if (!auth(req, res)) return;
  const s = sessions.get(req.params.sessionId);
  if (!s) return res.status(404).json({ error: "Unknown session" });
  res.json({
    bot: s.config?.botName || CONFIG.BOT_NAME, version: s.config?.version || CONFIG.VERSION,
    connected: !!s.conn?.user, jid: s.conn?.user?.id || null, socketReady: s.socketReady,
  });
});

app.post("/internal/config/:sessionId", async (req, res) => {
  if (!auth(req, res)) return;
  try {
    const s = sessions.get(req.params.sessionId);
    if (!s) return res.status(404).json({ error: "Unknown session" });
    const patch = {};
    if (req.body?.prefix) patch.prefix = String(req.body.prefix).slice(0, 3);
    if (req.body?.botName) patch.botName = String(req.body.botName).slice(0, 30);
    if (req.body?.workMode) patch.workMode = String(req.body.workMode).toLowerCase();
    
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: "No valid fields" });

    await saveSessionConfig(req.params.sessionId, patch);
    s.config = (await getSessionConfig(req.params.sessionId)) || {};
    return res.json({ success: true, config: s.config });
  } catch (e) { return res.status(500).json({ error: e.message }); }
});

app.get("/internal/commands", (req, res) => {
  if (!auth(req, res)) return;
  res.json(presenter.listCommands().filter((c) => !c.hidden && !c.ownerOnly));
});

app.post("/internal/reload", async (req, res) => {
  if (!auth(req, res)) return;
  await presenter._reload();
  res.json({ success: true, commands: presenter.listCommands().length });
});

// ✅ CRITICAL: Bind to 0.0.0.0 and use Render's PORT
const PORT = Number(process.env.PORT || 4000);
const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`🤖 Bot server running on port ${PORT}`);
});
server.on("error", (err) => {
  if (err.code === "EADDRINUSE") process.exit(1);
  console.error("Server error:", err);
});

// ══════════════════════════════════════════════════════════════
//  RESUME ON BOOT & REAPER
// ══════════════════════════════════════════════════════════════
(async () => {
  try {
    const client = await getMongo();
    const metas = await client.db(CONFIG.DB_NAME).collection("authState")
      .find({ _id: { $regex: ":meta$" }, "value.pending": { $ne: true } })
      .sort({ "value.linkedAt": -1 }).limit(CONFIG.MAX_SESSIONS).toArray();

    for (const meta of metas) {
      const sessionId = meta._id.replace(/:meta$/, "");
      if (sessions.has(sessionId) || sessions.size >= CONFIG.MAX_SESSIONS) continue;
      console.log(`🔄 resuming ${sessionId}`);
      bootSocket(sessionId).catch((e) => console.error(`resume ${sessionId}:`, e.message));
    }
  } catch (e) { console.error("resume boot:", e.message); }
})();

setInterval(async () => {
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
}, 60 * 60 * 1000);