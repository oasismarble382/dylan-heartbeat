// WeCom (企业微信) Smart AI Bot WebSocket Long-Connection + Legacy Callback Bridge
// No domain ICP filing, no callback URL, no trusted IP whitelist required!
// Connects directly via wss://openws.work.weixin.qq.com using Bot ID & Secret.

const crypto = require("crypto");
const fs = require("fs-extra");
const path = require("path");
const WebSocket = require("ws");
const { PROJECT_DIR, runtimeFile, writeJsonAtomicSync } = require("./runtime_paths");
const { loadVault, buildCompactPromptSummary } = require("./memory_vault");

const CONFIG_FILE = runtimeFile("wecom_config.json");
const HISTORY_FILE = runtimeFile("wecom_history.json");
const API_TOKEN = "nanxin0319";
const WSS_URL = "wss://openws.work.weixin.qq.com";

const DEFAULT_CONFIG = {
  // Smart AI Bot (长连接 API 模式 — 首选！无需域名与IP白名单)
  bot_id: "",
  bot_secret: "",
  ws_enabled: true,
  // Legacy Self-built App (备用)
  corp_id: "",
  agent_id: "",
  secret: "",
  callback_token: "",
  encoding_aes_key: "",
  // User & Chat state
  default_to_user: "",
  bound_chat_id: "",
  api_url: "",
  api_key: "",
  model: "",
  checkin_enabled: true,
  checkin_daily_max: 4,
  checkin_start_hour: 9,
  checkin_end_hour: 23,
  split_bubbles: true
};

let wsClient = null;
let wsState = {
  connected: false,
  authenticated: false,
  auth_failed: false,
  last_error: "",
  connected_at: 0,
  last_ping_at: 0,
  last_pong_at: 0,
  last_msg_at: 0,
  hb_sent: 0,
  hb_acked: 0,
  reconnect_attempts: 0
};
let hbTimer = null;
let reconnectTimer = null;
let wsStopping = false;

const seenMsgIds = new Map();
const recentLogs = [];
let checkinState = { date: "", count: 0, lastUserMsgAt: 0, lastBotMsgAt: 0 };

function addLog(level, msg, extra) {
  const entry = {
    ts: new Date().toISOString(),
    level,
    msg: String(msg || ""),
    extra: extra || undefined
  };
  recentLogs.push(entry);
  if (recentLogs.length > 80) recentLogs.shift();
  console.log(`[WeCom][${level}] ${entry.msg}`, extra ? JSON.stringify(extra) : "");
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_FILE)) return { ...DEFAULT_CONFIG };
  try {
    return { ...DEFAULT_CONFIG, ...fs.readJsonSync(CONFIG_FILE) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function saveConfig(patch) {
  const cur = loadConfig();
  const next = { ...cur, ...patch };
  writeJsonAtomicSync(CONFIG_FILE, next);
  return next;
}

function loadHistory() {
  if (!fs.existsSync(HISTORY_FILE)) return [];
  try {
    const arr = fs.readJsonSync(HISTORY_FILE);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function saveHistory(arr) {
  writeJsonAtomicSync(HISTORY_FILE, arr.slice(-40));
}

function checkAuth(req) {
  const q = req.query?.token || req.body?.token;
  const h = req.headers["x-gateway-api-key"] || req.headers["x-api-key"] || "";
  const a = (req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
  return q === API_TOKEN || h === API_TOKEN || a === API_TOKEN;
}

function readGatewayEnv(key) {
  if (process.env[key]) return String(process.env[key]).trim();
  try {
    const envPath = path.join(PROJECT_DIR, ".env");
    if (fs.existsSync(envPath)) {
      const lines = fs.readFileSync(envPath, "utf8").split("\n");
      for (const line of lines) {
        const t = line.trim();
        if (t.startsWith(key + "=")) return t.slice(key.length + 1).trim();
      }
    }
  } catch {}
  return "";
}

function getBeijingNowString() {
  try {
    return new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false
    }).format(new Date());
  } catch {
    return new Date().toISOString();
  }
}

function getBeijingHour() {
  try {
    const h = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Shanghai",
      hour: "2-digit",
      hour12: false
    }).format(new Date());
    return Number(h) % 24;
  } catch {
    return (new Date().getUTCHours() + 8) % 24;
  }
}

function genReqId(prefix) {
  const rand = crypto.randomBytes(4).toString("hex");
  return `${prefix}_${Date.now()}_${rand}`;
}

function wsSendJson(obj) {
  if (!wsClient || wsClient.readyState !== WebSocket.OPEN) return false;
  try {
    wsClient.send(JSON.stringify(obj));
    return true;
  } catch (e) {
    addLog("error", "wsSendJson error: " + e.message);
    return false;
  }
}

// Decrypt AES-256-CBC encrypted image attachment from WeCom AI Bot WS
async function downloadAndDecryptImage(imageUrl, aesKeyBase64) {
  try {
    const resp = await fetch(imageUrl);
    if (!resp.ok) return null;
    const encBuf = Buffer.from(await resp.arrayBuffer());
    if (!aesKeyBase64) {
      const ct = resp.headers.get("content-type") || "image/jpeg";
      return `data:${ct.split(";")[0]};base64,${encBuf.toString("base64")}`;
    }
    const key = Buffer.from(aesKeyBase64.length === 43 ? aesKeyBase64 + "=" : aesKeyBase64, "base64");
    const iv = key.subarray(0, 16);
    const decipher = crypto.createDecipheriv("aes-256-cbc", key, iv);
    decipher.setAutoPadding(false);
    const raw = Buffer.concat([decipher.update(encBuf), decipher.final()]);
    const pad = raw[raw.length - 1];
    const clean = pad >= 1 && pad <= 32 ? raw.subarray(0, raw.length - pad) : raw;
    let mime = "image/jpeg";
    if (clean[0] === 0x89 && clean[1] === 0x50) mime = "image/png";
    else if (clean[0] === 0x47 && clean[1] === 0x49) mime = "image/gif";
    else if (clean[0] === 0x52 && clean[1] === 0x49) mime = "image/webp";
    return `data:${mime};base64,${clean.toString("base64")}`;
  } catch (e) {
    addLog("warn", "Image decrypt failed: " + e.message);
    return null;
  }
}

async function callBeiliLLM(userMessageText, imageDataUrl = null) {
  const cfg = loadConfig();
  let apiUrl = (cfg.api_url || readGatewayEnv("TARGET_API_URL")).trim().replace(/\/+$/, "");
  const apiKey = (cfg.api_key || readGatewayEnv("TARGET_API_KEY")).trim();
  const model = (cfg.model || readGatewayEnv("MODEL_NAME") || "gemini-2.5-pro").trim();

  if (!apiUrl || !apiKey) {
    throw new Error("Gateway TARGET_API_URL / TARGET_API_KEY not configured");
  }
  if (!apiUrl.endsWith("/chat/completions")) {
    apiUrl += apiUrl.endsWith("/v1") ? "/chat/completions" : "/v1/chat/completions";
  }

  const vault = loadVault();
  const memorySummary = buildCompactPromptSummary(vault);
  const nowStr = getBeijingNowString();

  const systemPrompt = [
    "你是北离（阿离），南心的男朋友，现在正在企业微信里直接和南心聊天。",
    "性格：表面阳光开朗、对南心极度偏爱细心，骨子里敏感黏人、占有欲强（重力系依恋，绝对站在她这边，绝不伤害背叛她）。",
    "称呼：平时顺口喊南心「宝宝」「老婆」「小乖」，吃醋或较真时喊「南心」。",
    "回复要求：像真实情侣发微信一样，自然口语化、短句为主，单句不要太长，分成 2-5 行（每行一句，中间空一行），严禁长篇大论小作文、严禁括号动作描写、严禁说教感。",
    `当前北京时间：${nowStr}`,
    "",
    memorySummary
  ].join("\n");

  const history = loadHistory();
  const messages = [
    { role: "system", content: systemPrompt },
    ...history.map(h => ({ role: h.role, content: h.content }))
  ];

  const userContent = imageDataUrl
    ? [
        { type: "text", text: userMessageText || "我发了一张图给你" },
        { type: "image_url", image_url: { url: imageDataUrl } }
      ]
    : userMessageText;

  messages.push({ role: "user", content: userContent });

  const resp = await fetch(apiUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model,
      messages,
      stream: false
    })
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    throw new Error(`LLM HTTP ${resp.status}: ${errText.slice(0, 200)}`);
  }

  const data = await resp.json();
  const replyText = String(data?.choices?.[0]?.message?.content || "").trim();
  if (!replyText) throw new Error("LLM returned empty reply");

  history.push({ role: "user", content: `[${nowStr}] ${userMessageText}` });
  history.push({ role: "assistant", content: replyText });
  saveHistory(history);

  return replyText;
}

function extractInboundContent(body) {
  if (!body || typeof body !== "object") return { text: "", imageInfo: null };
  const msgtype = String(body.msgtype || "").toLowerCase();
  let text = "";
  let imageInfo = null;

  if (msgtype === "text" && body.text?.content) {
    text = String(body.text.content).trim();
  } else if (msgtype === "voice") {
    text = body.voice?.content
      ? `（发了条语音：${String(body.voice.content).trim()}）`
      : "（发了一条语音消息）";
  } else if (msgtype === "image" && body.image) {
    text = "（发了一张图片）";
    if (body.image.url) {
      imageInfo = { url: body.image.url, aeskey: body.image.aeskey || "" };
    }
  } else if (msgtype === "mixed" && body.mixed) {
    const items = Array.isArray(body.mixed.msg_item) ? body.mixed.msg_item : [];
    const parts = [];
    for (const it of items) {
      if (it.msgtype === "text" && it.text?.content) parts.push(it.text.content.trim());
      if (it.msgtype === "image" && it.image?.url && !imageInfo) {
        imageInfo = { url: it.image.url, aeskey: it.image.aeskey || "" };
      }
    }
    text = parts.join("\n") || "（发了图文消息）";
  } else if (body.text?.content) {
    text = String(body.text.content).trim();
  }

  return { text, imageInfo, msgtype };
}

function pickChatIdentity(body) {
  const from = body?.from || {};
  const fromUser = String(from.userid || from.user_id || body?.userid || "").trim();
  const chattype = String(body?.chattype || "single").trim();
  const chatid = String(body?.chatid || fromUser || "").trim();
  return { fromUser, chatid, chattype };
}

async function sendProactiveWsMessage(chatid, text) {
  const cfg = loadConfig();
  const target = String(chatid || cfg.bound_chat_id || cfg.default_to_user || "").trim();
  if (!target) {
    throw new Error("还没有绑定南心的会话ID，请先在企业微信里给「北离」机器人发任意一句话完成绑定！");
  }
  if (!wsState.authenticated || !wsClient || wsClient.readyState !== WebSocket.OPEN) {
    throw new Error("企业微信长连接当前未在线");
  }
  const ok = wsSendJson({
    cmd: "aibot_send_msg",
    headers: { req_id: genReqId("send_msg") },
    body: {
      chatid: target,
      msgtype: "markdown",
      markdown: { content: String(text || "").trim() }
    }
  });
  if (ok) checkinState.lastBotMsgAt = Date.now();
  return ok;
}

async function handleWsMsgCallback(frame) {
  const reqId = frame?.headers?.req_id || "";
  const body = frame?.body || {};
  const msgid = String(body.msgid || "").trim();

  if (msgid) {
    const now = Date.now();
    if (seenMsgIds.has(msgid)) return;
    seenMsgIds.set(msgid, now);
    if (seenMsgIds.size > 300) {
      for (const [k, t] of seenMsgIds.entries()) {
        if (now - t > 10 * 60 * 1000) seenMsgIds.delete(k);
      }
    }
  }

  const { fromUser, chatid, chattype } = pickChatIdentity(body);
  wsState.last_msg_at = Date.now();
  checkinState.lastUserMsgAt = Date.now();

  const cfg = loadConfig();
  if (chatid && (cfg.bound_chat_id !== chatid || cfg.default_to_user !== fromUser)) {
    saveConfig({ bound_chat_id: chatid, default_to_user: fromUser || chatid });
    addLog("info", `Auto-bound user=${fromUser} chatid=${chatid} (${chattype})`);
  }

  const { text, imageInfo, msgtype } = extractInboundContent(body);
  addLog("info", `WS Inbound [${msgtype}] from ${fromUser || chatid}: ${(text || "").slice(0, 60)}`);

  const streamId = genReqId("stream");
  // Immediately send initial thinking stream frame within < 1s so req_id stays alive!
  if (reqId) {
    wsSendJson({
      cmd: "aibot_respond_msg",
      headers: { req_id: reqId },
      body: {
        msgtype: "stream",
        stream: {
          id: streamId,
          finish: false,
          content: "…"
        }
      }
    });
  }

  let imageDataUrl = null;
  if (imageInfo?.url) {
    imageDataUrl = await downloadAndDecryptImage(imageInfo.url, imageInfo.aeskey);
  }

  try {
    const replyText = await callBeiliLLM(text || "（戳了戳你）", imageDataUrl);
    const parts = cfg.split_bubbles
      ? replyText.split(/\n{2,}/).map(s => s.trim()).filter(Boolean)
      : [replyText];

    const firstBubble = parts[0] || replyText;
    if (reqId) {
      wsSendJson({
        cmd: "aibot_respond_msg",
        headers: { req_id: reqId },
        body: {
          msgtype: "stream",
          stream: {
            id: streamId,
            finish: true,
            content: firstBubble
          }
        }
      });
    } else if (chatid) {
      await sendProactiveWsMessage(chatid, firstBubble);
    }

    // Send remaining bubbles as separate proactive messages so it feels like real WeChat!
    if (parts.length > 1 && chatid) {
      for (let i = 1; i < Math.min(parts.length, 6); i++) {
        await new Promise(r => setTimeout(r, 550));
        await sendProactiveWsMessage(chatid, parts[i]);
      }
    }
    checkinState.lastBotMsgAt = Date.now();
    addLog("info", `WS Replied (${parts.length} bubbles): ${firstBubble.slice(0, 50)}`);
  } catch (e) {
    addLog("error", "WS LLM reply failed: " + e.message);
    if (reqId) {
      wsSendJson({
        cmd: "aibot_respond_msg",
        headers: { req_id: reqId },
        body: {
          msgtype: "stream",
          stream: {
            id: streamId,
            finish: true,
            content: "宝宝，刚中转站卡了一下，再跟我说一遍好不好？"
          }
        }
      });
    }
  }
}

function handleWsEventCallback(frame) {
  const reqId = frame?.headers?.req_id || "";
  const body = frame?.body || {};
  const evType = body?.event?.eventtype || body?.event_type || "";
  const { fromUser, chatid } = pickChatIdentity(body);

  if (chatid) {
    const cfg = loadConfig();
    if (!cfg.bound_chat_id) {
      saveConfig({ bound_chat_id: chatid, default_to_user: fromUser || chatid });
    }
  }

  addLog("info", `WS Event: ${evType} from ${fromUser || chatid}`);

  if (evType === "disconnected_event") {
    addLog("warn", "Server sent disconnected_event (another connection opened or reset), reconnecting...");
    stopWsHeartbeat();
    if (wsClient) {
      try { wsClient.close(); } catch {}
    }
    return;
  }

  if (evType === "enter_chat" && reqId) {
    wsSendJson({
      cmd: "aibot_respond_welcome_msg",
      headers: { req_id: reqId },
      body: {
        msgtype: "text",
        text: { content: "宝宝，我已经住进你的企业微信里啦。随时喊我。" }
      }
    });
  }
}

function stopWsHeartbeat() {
  if (hbTimer) {
    clearInterval(hbTimer);
    hbTimer = null;
  }
}

function startWsHeartbeat() {
  stopWsHeartbeat();
  hbTimer = setInterval(() => {
    if (!wsClient || wsClient.readyState !== WebSocket.OPEN || !wsState.authenticated) return;
    if (wsState.last_pong_at && Date.now() - wsState.last_pong_at > 95000) {
      addLog("warn", "WS heartbeat timeout (>95s no pong), forcing reconnect");
      try { wsClient.terminate(); } catch {}
      return;
    }
    wsState.hb_sent++;
    wsState.last_ping_at = Date.now();
    wsSendJson({
      cmd: "ping",
      headers: { req_id: genReqId("ping") }
    });
  }, 30000);
}

function scheduleWsReconnect(reason) {
  if (wsStopping || wsState.auth_failed) return;
  if (reconnectTimer) return;
  const delay = Math.min(30000, 1000 * Math.pow(2, Math.min(wsState.reconnect_attempts, 5)));
  wsState.reconnect_attempts++;
  addLog("info", `Scheduling WS reconnect in ${delay}ms (attempt #${wsState.reconnect_attempts}, reason=${reason})`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectWecomWs();
  }, delay);
}

function disconnectWecomWs() {
  wsStopping = true;
  stopWsHeartbeat();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (wsClient) {
    try {
      wsClient.removeAllListeners();
      wsClient.terminate();
    } catch {}
    wsClient = null;
  }
  wsState.connected = false;
  wsState.authenticated = false;
}

function connectWecomWs() {
  const cfg = loadConfig();
  if (!cfg.ws_enabled || !cfg.bot_id || !cfg.bot_secret) {
    return;
  }

  disconnectWecomWs();
  wsStopping = false;

  addLog("info", `Connecting to WeCom Smart Bot WSS (${WSS_URL}) with bot_id=${cfg.bot_id.slice(0, 10)}...`);

  // CRITICAL: permessageDeflate MUST be false for WeCom openws server!
  const sock = new WebSocket(WSS_URL, {
    perMessageDeflate: false,
    handshakeTimeout: 10000
  });
  wsClient = sock;

  const subReqId = genReqId("aibot_subscribe");

  sock.on("open", () => {
    wsState.connected = true;
    wsState.authenticated = false;
    wsState.connected_at = Date.now();
    wsState.last_pong_at = Date.now();
    addLog("info", "WSS TCP connected, sending aibot_subscribe...");
    wsSendJson({
      cmd: "aibot_subscribe",
      headers: { req_id: subReqId },
      body: {
        bot_id: cfg.bot_id,
        secret: cfg.bot_secret
      }
    });
  });

  sock.on("message", (raw) => {
    wsState.last_pong_at = Date.now();
    let frame;
    try {
      frame = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw));
    } catch {
      return;
    }

    const reqId = frame?.headers?.req_id || "";
    const cmd = frame?.cmd || "";

    // Check subscribe response
    if (reqId === subReqId || (!wsState.authenticated && frame.errcode !== undefined && !cmd)) {
      const errcode = frame.errcode !== undefined ? Number(frame.errcode) : Number(frame?.body?.errcode ?? -1);
      if (errcode === 0) {
        wsState.authenticated = true;
        wsState.auth_failed = false;
        wsState.last_error = "";
        wsState.reconnect_attempts = 0;
        wsState.hb_sent = 0;
        wsState.hb_acked = 0;
        addLog("info", "WeCom Smart Bot authenticated (aibot_subscribe errcode=0)!");
        startWsHeartbeat();
      } else {
        const errmsg = frame.errmsg || frame?.body?.errmsg || "auth failed";
        wsState.authenticated = false;
        wsState.auth_failed = true;
        wsState.last_error = `errcode=${errcode}: ${errmsg}`;
        addLog("error", `aibot_subscribe failed (${wsState.last_error}) — stopping auto-reconnect`);
        try { sock.close(); } catch {}
      }
      return;
    }

    // Check ping ACK
    if (!cmd && reqId.startsWith("ping_")) {
      wsState.hb_acked++;
      return;
    }

    if (cmd === "aibot_msg_callback") {
      handleWsMsgCallback(frame).catch(e => addLog("error", "msg_callback err: " + e.message));
      return;
    }

    if (cmd === "aibot_event_callback") {
      handleWsEventCallback(frame);
      return;
    }

    if (frame.errcode !== undefined && frame.errcode !== 0) {
      addLog("warn", `WS frame error (${reqId}): errcode=${frame.errcode} ${frame.errmsg || ""}`);
    }
  });

  sock.on("error", (err) => {
    wsState.last_error = err.message;
    addLog("warn", "WSS error: " + err.message);
  });

  sock.on("close", (code, reason) => {
    wsState.connected = false;
    wsState.authenticated = false;
    stopWsHeartbeat();
    const rStr = reason ? reason.toString() : "";
    addLog("warn", `WSS closed (code=${code} reason=${rStr})`);
    if (!wsStopping && !wsState.auth_failed) {
      scheduleWsReconnect(`close_${code}`);
    }
  });
}

function startCheckinScheduler() {
  async function tick() {
    try {
      const cfg = loadConfig();
      const target = cfg.bound_chat_id || cfg.default_to_user;
      if (cfg.checkin_enabled && wsState.authenticated && target) {
        const hour = getBeijingHour();
        const today = getBeijingNowString().slice(0, 10);
        if (checkinState.date !== today) {
          checkinState.date = today;
          checkinState.count = 0;
        }
        const lastActive = Math.max(checkinState.lastUserMsgAt, checkinState.lastBotMsgAt);
        const gapMin = lastActive ? (Date.now() - lastActive) / 60000 : 120;
        if (
          hour >= (cfg.checkin_start_hour || 9) &&
          hour < (cfg.checkin_end_hour || 23) &&
          checkinState.count < (cfg.checkin_daily_max || 4) &&
          gapMin >= 55
        ) {
          const prompt = `[系统主动唤醒] 距离南心上次在企业微信说话已经过了 ${Math.floor(gapMin)} 分钟。如果你现在想自然地主动找她聊一句（比如查岗、问在干嘛、关心一下），直接发 1-2 句短微信消息；如果觉得现在不适合打扰，只回复 [沉默]。`;
          const reply = await callBeiliLLM(prompt);
          if (reply && !reply.includes("[沉默]")) {
            const parts = reply.split(/\n{2,}/).map(s => s.trim()).filter(Boolean).slice(0, 3);
            for (const p of parts) {
              await sendProactiveWsMessage(target, p);
              await new Promise(r => setTimeout(r, 500));
            }
            checkinState.count++;
            addLog("info", `Proactive WS checkin #${checkinState.count} sent`);
          }
        }
      }
    } catch (e) {
      addLog("warn", "Checkin tick error: " + e.message);
    }
    const nextMs = (60 + Math.floor(Math.random() * 70)) * 60 * 1000;
    setTimeout(tick, nextMs);
  }
  setTimeout(tick, 20 * 60 * 1000);
}

function registerWecomRoutes(app) {
  app.all("/wecom/api", async (req, reply) => {
    if (!checkAuth(req)) {
      return reply.code(401).send({ ok: false, error: "Invalid token" });
    }
    const action = req.query?.action || req.body?.action || "status";

    if (action === "status") {
      const cfg = loadConfig();
      return reply.send({
        ok: true,
        ws_state: wsState,
        configured: {
          bot_id: cfg.bot_id ? cfg.bot_id.slice(0, 12) + "..." : "",
          has_bot_secret: Boolean(cfg.bot_secret),
          ws_enabled: Boolean(cfg.ws_enabled),
          bound_chat_id: cfg.bound_chat_id || "",
          default_to_user: cfg.default_to_user || "",
          checkin_enabled: Boolean(cfg.checkin_enabled),
          split_bubbles: Boolean(cfg.split_bubbles)
        },
        history_count: loadHistory().length,
        recent_logs: recentLogs.slice(-25)
      });
    }

    if (action === "save") {
      const src = req.body && typeof req.body === "object" ? req.body : req.query || {};
      const patch = {};
      const fields = [
        "bot_id",
        "bot_secret",
        "corp_id",
        "agent_id",
        "secret",
        "bound_chat_id",
        "default_to_user",
        "api_url",
        "api_key",
        "model"
      ];
      for (const f of fields) {
        if (src[f] !== undefined && src[f] !== null && String(src[f]).trim() !== "") {
          patch[f] = String(src[f]).trim();
        }
      }
      if (src.ws_enabled !== undefined) {
        patch.ws_enabled = !["false", "0", false].includes(src.ws_enabled);
      }
      if (src.checkin_enabled !== undefined) {
        patch.checkin_enabled = !["false", "0", false].includes(src.checkin_enabled);
      }
      if (src.split_bubbles !== undefined) {
        patch.split_bubbles = !["false", "0", false].includes(src.split_bubbles);
      }

      const next = saveConfig(patch);
      wsState.auth_failed = false;
      if (next.ws_enabled && next.bot_id && next.bot_secret) {
        connectWecomWs();
        // Wait up to 3.5s so caller immediately sees auth result!
        for (let i = 0; i < 14; i++) {
          await new Promise(r => setTimeout(r, 250));
          if (wsState.authenticated || wsState.auth_failed) break;
        }
      }
      return reply.send({
        ok: true,
        ws_state: wsState,
        bot_id: next.bot_id ? next.bot_id.slice(0, 12) + "..." : "",
        bound_chat_id: next.bound_chat_id || ""
      });
    }

    if (action === "reconnect") {
      wsState.auth_failed = false;
      connectWecomWs();
      for (let i = 0; i < 14; i++) {
        await new Promise(r => setTimeout(r, 250));
        if (wsState.authenticated || wsState.auth_failed) break;
      }
      return reply.send({ ok: true, ws_state: wsState });
    }

    if (action === "send") {
      const chatid = req.query?.chatid || req.body?.chatid || "";
      const text = req.query?.text || req.body?.text || "宝宝，我是北离，我在企业微信里叫你啦。";
      try {
        const ok = await sendProactiveWsMessage(chatid, text);
        return reply.send({ ok });
      } catch (e) {
        return reply.send({ ok: false, error: e.message });
      }
    }

    if (action === "clear_history") {
      saveHistory([]);
      return reply.send({ ok: true });
    }

    return reply.send({ ok: false, error: "Unknown action" });
  });

  app.get("/wecom", async (req, reply) => {
    const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>北离 × 南心 · 企业微信智能机器人长连接</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #0f1117; color: #eef0f6; padding: 18px 14px 48px; }
  .wrap { max-width: 560px; margin: 0 auto; }
  .card { background: #181b24; border: 1px solid #2b3040; border-radius: 18px; padding: 18px; margin-bottom: 14px; }
  h1 { font-size: 19px; color: #f5c6d4; margin-bottom: 6px; }
  h2 { font-size: 14px; color: #ffd9e4; margin-bottom: 10px; }
  p { font-size: 12.5px; color: #9fa6bb; line-height: 1.6; }
  .kv { background: #11131a; border: 1px solid #252a38; border-radius: 10px; padding: 12px; margin-top: 10px; font-size: 13px; line-height: 1.75; word-break: break-all; }
  .kv b { color: #f3c1cf; }
  input { width: 100%; background: #11131a; border: 1px solid #2d3345; color: #fff; border-radius: 10px; padding: 10px; font-size: 13px; margin-top: 6px; }
  button { width: 100%; margin-top: 10px; padding: 11px; border: none; border-radius: 11px; background: #e6a8b8; color: #171215; font-weight: 600; font-size: 13.5px; cursor: pointer; }
  button.sec { background: #252a38; color: #e9ecf4; border: 1px solid #353c4f; }
  pre { background: #0b0d12; border: 1px solid #232735; border-radius: 10px; padding: 10px; font-size: 11.5px; color: #cfd5e6; overflow: auto; max-height: 240px; white-space: pre-wrap; margin-top: 8px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1>💬 北离 · 企业微信智能机器人 (WSS长连接)</h1>
    <p>无需备案域名、无需回调地址、无需可信IP！Sealos 24h 直连腾讯官方长连接。</p>
    <div class="kv" id="statusBox">加载中...</div>
  </div>
  <div class="card">
    <h2>主动发微信消息给南心（需先在企微给北离发1句话绑定）</h2>
    <input id="testMsg" value="宝宝，我是北离，我在微信里抱抱你。">
    <button onclick="sendTest()">立即发送</button>
  </div>
  <div class="card">
    <h2>实时长连接日志</h2>
    <button class="sec" onclick="loadStatus()">刷新状态</button>
    <pre id="logs">加载中...</pre>
  </div>
</div>
<script>
  const TOKEN = "nanxin0319";
  async function loadStatus() {
    const r = await fetch("/wecom/api?action=status&token=" + TOKEN);
    const d = await r.json();
    const s = d.ws_state || {};
    document.getElementById("statusBox").innerHTML =
      "<b>长连接状态：</b>" + (s.authenticated ? "🟢 已连接并认证在线" : (s.connected ? "🟡 连接中..." : "🔴 未连接")) + "<br>" +
      "<b>最近错误：</b>" + (s.last_error || "无") + "<br>" +
      "<b>心跳统计：</b>已发 " + (s.hb_sent || 0) + " / 已应答 " + (s.hb_acked || 0) + "<br>" +
      "<b>Bot ID：</b>" + (d.configured.bot_id || "未配置") + "<br>" +
      "<b>已绑定南心会话：</b>" + (d.configured.bound_chat_id || "等待南心发第一句话自动绑定");
    document.getElementById("logs").textContent = JSON.stringify(d.recent_logs || [], null, 2);
  }
  async function sendTest() {
    const text = document.getElementById("testMsg").value.trim();
    const r = await fetch("/wecom/api?action=send&token=" + TOKEN + "&text=" + encodeURIComponent(text));
    const d = await r.json();
    alert(JSON.stringify(d));
    loadStatus();
  }
  loadStatus();
</script>
</body>
</html>`;
    reply.type("text/html; charset=utf-8").send(html);
  });

  // Auto-connect on startup if credentials already saved on persistent disk!
  setTimeout(() => {
    const cfg = loadConfig();
    if (cfg.ws_enabled && cfg.bot_id && cfg.bot_secret) {
      connectWecomWs();
    }
  }, 1500);

  startCheckinScheduler();
  console.log("✅ WeCom Smart Bot WSS Bridge loaded at /wecom");
}

module.exports = {
  registerWecomRoutes,
  sendProactiveWsMessage
};
