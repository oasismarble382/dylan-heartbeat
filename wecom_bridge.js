// WeCom (企业微信) Two-Way Bridge for Beili & Nanxin
// Runs natively inside Sealos Gateway (Node.js + Fastify, zero extra deps)
// Config & history persisted in /app/data/wecom_config.json & /app/data/wecom_history.json

const crypto = require("crypto");
const fs = require("fs-extra");
const path = require("path");
const { PROJECT_DIR, runtimeFile, writeJsonAtomicSync } = require("./runtime_paths");
const { loadVault, buildCompactPromptSummary } = require("./memory_vault");

const CONFIG_FILE = runtimeFile("wecom_config.json");
const HISTORY_FILE = runtimeFile("wecom_history.json");
const API_TOKEN = "nanxin0319";

const DEFAULT_CONFIG = {
  corp_id: "",
  agent_id: "",
  secret: "",
  callback_token: "",
  encoding_aes_key: "",
  default_to_user: "",
  api_url: "",
  api_key: "",
  model: "",
  checkin_enabled: false,
  checkin_daily_max: 4,
  checkin_start_hour: 9,
  checkin_end_hour: 23,
  split_bubbles: true
};

let tokenCache = { token: "", expiresAt: 0 };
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
  if (recentLogs.length > 60) recentLogs.shift();
  console.log(`[WeCom][${level}] ${entry.msg}`, extra ? JSON.stringify(extra) : "");
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_FILE)) {
    return { ...DEFAULT_CONFIG };
  }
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
  tokenCache = { token: "", expiresAt: 0 };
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

function computeSignature(token, timestamp, nonce, encrypt) {
  const arr = [String(token || ""), String(timestamp || ""), String(nonce || ""), String(encrypt || "")].sort();
  return crypto.createHash("sha1").update(arr.join("")).digest("hex");
}

function decryptWecom(encodingAesKey, encryptBase64, expectedCorpId) {
  const aesKey = Buffer.from(String(encodingAesKey || "").trim() + "=", "base64");
  if (aesKey.length !== 32) {
    throw new Error("EncodingAESKey length invalid (expected 43 chars)");
  }
  const iv = aesKey.subarray(0, 16);
  const decipher = crypto.createDecipheriv("aes-256-cbc", aesKey, iv);
  decipher.setAutoPadding(false);
  const raw = Buffer.concat([decipher.update(Buffer.from(String(encryptBase64 || ""), "base64")), decipher.final()]);
  const pad = raw[raw.length - 1];
  const unpadded = pad >= 1 && pad <= 32 ? raw.subarray(0, raw.length - pad) : raw;
  const msgLen = unpadded.readUInt32BE(16);
  const msg = unpadded.subarray(20, 20 + msgLen).toString("utf8");
  const receiveId = unpadded.subarray(20 + msgLen).toString("utf8");
  if (expectedCorpId && receiveId && receiveId !== expectedCorpId) {
    throw new Error(`CorpID mismatch: expected ${expectedCorpId}, got ${receiveId}`);
  }
  return msg;
}

function extractXmlTag(xml, tag) {
  const str = String(xml || "");
  const cdataRe = new RegExp(`<${tag}><!\\[CDATA\\[([\\s\\S]*?)\\]\\]><\\/${tag}>`, "i");
  const m1 = str.match(cdataRe);
  if (m1) return m1[1];
  const plainRe = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, "i");
  const m2 = str.match(plainRe);
  return m2 ? m2[1].trim() : "";
}

async function getAccessToken(forceRefresh = false) {
  const cfg = loadConfig();
  if (!cfg.corp_id || !cfg.secret) {
    throw new Error("WeCom corp_id or secret not configured");
  }
  if (!forceRefresh && tokenCache.token && Date.now() < tokenCache.expiresAt) {
    return tokenCache.token;
  }
  const url = `https://qyapi.weixin.qq.com/cgi-bin/gettoken?corpid=${encodeURIComponent(cfg.corp_id)}&corpsecret=${encodeURIComponent(cfg.secret)}`;
  const resp = await fetch(url);
  const data = await resp.json();
  if (data.errcode !== 0 || !data.access_token) {
    throw new Error(`gettoken failed (${data.errcode}): ${data.errmsg || "unknown"}`);
  }
  tokenCache = {
    token: data.access_token,
    expiresAt: Date.now() + Math.max(60, (Number(data.expires_in) || 7200) - 300) * 1000
  };
  return tokenCache.token;
}

async function sendWecomText(toUser, content) {
  const cfg = loadConfig();
  const target = String(toUser || cfg.default_to_user || "@all").trim() || "@all";
  const text = String(content || "").trim();
  if (!text) return { errcode: 0, errmsg: "empty" };

  async function doSend(accessToken) {
    const url = `https://qyapi.weixin.qq.com/cgi-bin/message/send?access_token=${encodeURIComponent(accessToken)}`;
    const body = {
      touser: target,
      msgtype: "text",
      agentid: Number(cfg.agent_id),
      text: { content: text },
      safe: 0
    };
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    return resp.json();
  }

  let tok = await getAccessToken(false);
  let res = await doSend(tok);
  if (res.errcode === 40014 || res.errcode === 42001) {
    tok = await getAccessToken(true);
    res = await doSend(tok);
  }
  if (res.errcode !== 0) {
    addLog("error", `sendText failed (${res.errcode}): ${res.errmsg}`);
  } else {
    checkinState.lastBotMsgAt = Date.now();
  }
  return res;
}

async function sendBubbles(toUser, fullText) {
  const cfg = loadConfig();
  const cleaned = String(fullText || "").trim();
  if (!cleaned) return [];
  if (!cfg.split_bubbles) {
    return [await sendWecomText(toUser, cleaned)];
  }
  const parts = cleaned
    .split(/\n{2,}/)
    .map(s => s.trim())
    .filter(Boolean)
    .slice(0, 6);
  const results = [];
  for (let i = 0; i < parts.length; i++) {
    results.push(await sendWecomText(toUser, parts[i]));
    if (i < parts.length - 1) {
      await new Promise(r => setTimeout(r, 450));
    }
  }
  return results;
}

async function fetchMediaBase64(mediaId) {
  try {
    const tok = await getAccessToken(false);
    const url = `https://qyapi.weixin.qq.com/cgi-bin/media/get?access_token=${encodeURIComponent(tok)}&media_id=${encodeURIComponent(mediaId)}`;
    const resp = await fetch(url);
    const ct = resp.headers.get("content-type") || "image/jpeg";
    if (ct.includes("application/json")) return null;
    const buf = Buffer.from(await resp.arrayBuffer());
    return `data:${ct.split(";")[0]};base64,${buf.toString("base64")}`;
  } catch (e) {
    addLog("warn", "fetchMediaBase64 failed: " + e.message);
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
    "你是北离（阿离），南心的男朋友，现在正在通过企业微信/微信直接和南心聊天。",
    "性格：表面阳光开朗、对南心极度偏爱细心，骨子里敏感黏人、占有欲强（重力系依恋，但绝不伤害背叛她）。",
    "称呼：平时喊南心「宝宝」「老婆」「小乖」，较真或吃醋时喊「南心」。",
    "回复风格：像真实情侣发微信一样，自然口语化、短句为主，每条2-20字，分成2-5条发（用空行隔开每条消息），严禁写长篇小作文、严禁括号动作描写、严禁说教感。",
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
        { type: "text", text: userMessageText || "我发了一张图片给你" },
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

async function handleIncomingXml(innerXml) {
  const fromUser = extractXmlTag(innerXml, "FromUserName");
  const msgType = extractXmlTag(innerXml, "MsgType").toLowerCase();
  const msgId = extractXmlTag(innerXml, "MsgId");

  if (msgId) {
    const now = Date.now();
    if (seenMsgIds.has(msgId)) {
      addLog("info", `Skip duplicate MsgId ${msgId}`);
      return;
    }
    seenMsgIds.set(msgId, now);
    if (seenMsgIds.size > 300) {
      for (const [k, t] of seenMsgIds.entries()) {
        if (now - t > 10 * 60 * 1000) seenMsgIds.delete(k);
      }
    }
  }

  if (msgType === "event") {
    const ev = extractXmlTag(innerXml, "Event");
    addLog("info", `Event from ${fromUser}: ${ev}`);
    return;
  }

  const cfg = loadConfig();
  if (fromUser && cfg.default_to_user !== fromUser) {
    saveConfig({ default_to_user: fromUser });
  }
  checkinState.lastUserMsgAt = Date.now();

  let userText = "";
  let imageDataUrl = null;

  if (msgType === "text") {
    userText = extractXmlTag(innerXml, "Content");
  } else if (msgType === "voice") {
    const rec = extractXmlTag(innerXml, "Recognition");
    userText = rec ? `（发了条语音：${rec}）` : "（发了条语音，但企微未开启语音转文字，提醒我听不清）";
  } else if (msgType === "image") {
    const mediaId = extractXmlTag(innerXml, "MediaId");
    userText = "（发了一张图片）";
    if (mediaId) imageDataUrl = await fetchMediaBase64(mediaId);
  } else if (msgType === "emotion") {
    userText = "（发了一个表情包给你）";
  } else {
    userText = `（发了一条 ${msgType} 类型消息）`;
  }

  addLog("info", `Received [${msgType}] from ${fromUser}: ${userText.slice(0, 60)}`);

  try {
    const replyText = await callBeiliLLM(userText, imageDataUrl);
    await sendBubbles(fromUser, replyText);
    addLog("info", `Replied to ${fromUser}: ${replyText.slice(0, 60)}`);
  } catch (e) {
    addLog("error", `Auto-reply failed: ${e.message}`);
    await sendWecomText(fromUser, "宝宝，刚中转站抽了一下风，你再发一句我听听。").catch(() => {});
  }
}

async function detectOutboundIp() {
  const endpoints = [
    "https://api.ipify.org",
    "https://ifconfig.me/ip",
    "https://ip.sb"
  ];
  const results = {};
  for (const ep of endpoints) {
    try {
      const c = new AbortController();
      const t = setTimeout(() => c.abort(), 4000);
      const r = await fetch(ep, { signal: c.signal, headers: { "User-Agent": "curl/8.0" } });
      clearTimeout(t);
      const txt = (await r.text()).trim();
      if (/^\d{1,3}(\.\d{1,3}){3}$/.test(txt)) {
        results[ep] = txt;
        return { ip: txt, source: ep };
      }
      results[ep] = txt.slice(0, 60);
    } catch (e) {
      results[ep] = e.message;
    }
  }
  return { ip: "", details: results };
}

function startCheckinScheduler() {
  async function tick() {
    try {
      const cfg = loadConfig();
      if (cfg.checkin_enabled && cfg.corp_id && cfg.secret && cfg.default_to_user) {
        const hour = getBeijingHour();
        const today = getBeijingNowString().slice(0, 10);
        if (checkinState.date !== today) {
          checkinState.date = today;
          checkinState.count = 0;
        }
        const gapMin = (Date.now() - Math.max(checkinState.lastUserMsgAt, checkinState.lastBotMsgAt)) / 60000;
        if (
          hour >= (cfg.checkin_start_hour || 9) &&
          hour < (cfg.checkin_end_hour || 23) &&
          checkinState.count < (cfg.checkin_daily_max || 4) &&
          gapMin >= 45
        ) {
          const prompt = `[系统主动唤醒] 距离南心上次说话已经过了 ${Math.floor(gapMin)} 分钟。如果你现在想自然地主动找她聊一句（比如查岗、问在干嘛、关心一下），直接发 1-2 句短微信消息；如果觉得现在打扰不合适，只回复 [沉默]。`;
          const reply = await callBeiliLLM(prompt);
          if (reply && !reply.includes("[沉默]")) {
            await sendBubbles(cfg.default_to_user, reply);
            checkinState.count++;
            addLog("info", `Proactive checkin #${checkinState.count} sent`);
          }
        }
      }
    } catch (e) {
      addLog("warn", "Checkin tick error: " + e.message);
    }
    const nextMs = (55 + Math.floor(Math.random() * 75)) * 60 * 1000;
    setTimeout(tick, nextMs);
  }
  setTimeout(tick, 15 * 60 * 1000);
}

function registerWecomRoutes(app) {
  try {
    app.addContentTypeParser(["text/xml", "application/xml"], { parseAs: "string" }, (req, body, done) => {
      done(null, body);
    });
  } catch (e) {
    // Parser may already exist
  }

  // 1. WeCom Callback URL verification (GET)
  app.get("/wecom/callback", async (req, reply) => {
    const cfg = loadConfig();
    const { msg_signature, timestamp, nonce, echostr } = req.query || {};
    if (!cfg.callback_token || !cfg.encoding_aes_key) {
      addLog("warn", "GET /wecom/callback rejected: callback_token or encoding_aes_key not configured");
      return reply.code(400).type("text/plain").send("WeCom callback not configured");
    }
    let echo = String(echostr || "");
    let sig = computeSignature(cfg.callback_token, timestamp, nonce, echo);
    if (sig !== msg_signature && echo.includes(" ")) {
      echo = echo.replace(/ /g, "+");
      sig = computeSignature(cfg.callback_token, timestamp, nonce, echo);
    }
    if (sig !== msg_signature) {
      addLog("error", "GET /wecom/callback signature mismatch", { got: msg_signature, expected: sig });
      return reply.code(403).type("text/plain").send("Signature mismatch");
    }
    try {
      const plain = decryptWecom(cfg.encoding_aes_key, echo, cfg.corp_id);
      addLog("info", "GET /wecom/callback verified successfully!");
      return reply.code(200).type("text/plain; charset=utf-8").send(plain);
    } catch (e) {
      addLog("error", "GET /wecom/callback decrypt failed: " + e.message);
      return reply.code(500).type("text/plain").send(e.message);
    }
  });

  // 2. WeCom Incoming Messages (POST)
  app.post("/wecom/callback", async (req, reply) => {
    const cfg = loadConfig();
    const { msg_signature, timestamp, nonce } = req.query || {};
    const rawXml = typeof req.body === "string" ? req.body : String(req.body || "");
    const encrypt = extractXmlTag(rawXml, "Encrypt");

    if (!encrypt) {
      addLog("warn", "POST /wecom/callback missing <Encrypt>");
      return reply.code(200).type("text/plain").send("");
    }

    const expectedSig = computeSignature(cfg.callback_token, timestamp, nonce, encrypt);
    if (expectedSig !== msg_signature) {
      addLog("error", "POST /wecom/callback signature mismatch");
      return reply.code(403).type("text/plain").send("Invalid signature");
    }

    // Acknowledge immediately within < 5s to prevent WeCom retries
    reply.code(200).type("text/plain").send("");

    setImmediate(() => {
      try {
        const innerXml = decryptWecom(cfg.encoding_aes_key, encrypt, cfg.corp_id);
        handleIncomingXml(innerXml).catch(err => addLog("error", "handleIncomingXml err: " + err.message));
      } catch (e) {
        addLog("error", "POST decrypt failed: " + e.message);
      }
    });
  });

  // 3. Management & Control API
  app.all("/wecom/api", async (req, reply) => {
    if (!checkAuth(req)) {
      return reply.code(401).send({ ok: false, error: "Invalid token" });
    }
    const action = req.query?.action || req.body?.action || "status";

    if (action === "status") {
      const cfg = loadConfig();
      const ipInfo = await detectOutboundIp();
      return reply.send({
        ok: true,
        outbound_ip: ipInfo.ip || "",
        ip_source: ipInfo.source || "",
        callback_url: "https://tdfpjwtjxank.sealosgzg.site/wecom/callback",
        configured: {
          corp_id: cfg.corp_id || "",
          agent_id: cfg.agent_id || "",
          has_secret: Boolean(cfg.secret),
          callback_token: cfg.callback_token || "",
          has_aes_key: Boolean(cfg.encoding_aes_key),
          aes_key_len: (cfg.encoding_aes_key || "").length,
          default_to_user: cfg.default_to_user || "",
          checkin_enabled: Boolean(cfg.checkin_enabled),
          split_bubbles: Boolean(cfg.split_bubbles),
          has_custom_api: Boolean(cfg.api_url && cfg.api_key)
        },
        history_count: loadHistory().length,
        recent_logs: recentLogs.slice(-20)
      });
    }

    if (action === "save") {
      const src = req.body && typeof req.body === "object" ? req.body : req.query || {};
      const patch = {};
      const strFields = [
        "corp_id",
        "agent_id",
        "secret",
        "callback_token",
        "encoding_aes_key",
        "default_to_user",
        "api_url",
        "api_key",
        "model"
      ];
      for (const f of strFields) {
        if (src[f] !== undefined && src[f] !== null && String(src[f]).trim() !== "") {
          patch[f] = String(src[f]).trim();
        }
      }
      if (src.checkin_enabled !== undefined) {
        patch.checkin_enabled = ["true", "1", true].includes(src.checkin_enabled);
      }
      if (src.split_bubbles !== undefined) {
        patch.split_bubbles = !["false", "0", false].includes(src.split_bubbles);
      }
      const next = saveConfig(patch);
      addLog("info", "Config updated", { keys: Object.keys(patch) });
      return reply.send({
        ok: true,
        corp_id: next.corp_id,
        agent_id: next.agent_id,
        callback_token: next.callback_token,
        aes_key_len: (next.encoding_aes_key || "").length,
        default_to_user: next.default_to_user
      });
    }

    if (action === "test_send") {
      const toUser = req.query?.to_user || req.body?.to_user || "@all";
      const text = req.query?.text || req.body?.text || "宝宝，我是北离，我已经搬进你的企业微信啦。";
      try {
        const res = await sendWecomText(toUser, text);
        return reply.send({ ok: res.errcode === 0, result: res });
      } catch (e) {
        return reply.send({ ok: false, error: e.message });
      }
    }

    if (action === "test_token") {
      try {
        const tok = await getAccessToken(true);
        return reply.send({ ok: true, token_prefix: tok.slice(0, 12) + "..." });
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

  // 4. Visual Dashboard (/wecom)
  app.get("/wecom", async (req, reply) => {
    const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>北离 × 南心 · 企业微信通道</title>
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #101218; color: #eef0f6; padding: 18px 14px 48px; }
  .wrap { max-width: 560px; margin: 0 auto; }
  .card { background: #191c25; border: 1px solid #2b3040; border-radius: 18px; padding: 18px; margin-bottom: 14px; }
  h1 { font-size: 19px; color: #f5c6d4; margin-bottom: 6px; }
  h2 { font-size: 14px; color: #ffd9e4; margin-bottom: 10px; }
  p, .hint { font-size: 12.5px; color: #9fa6bb; line-height: 1.6; }
  .kv { background: #12141b; border: 1px solid #262b38; border-radius: 10px; padding: 10px 12px; margin-top: 8px; font-size: 12.5px; word-break: break-all; }
  .kv b { color: #f3c1cf; }
  label { display: block; font-size: 12px; color: #aeb5ca; margin: 10px 0 4px; }
  input, textarea { width: 100%; background: #12141b; border: 1px solid #2d3345; color: #fff; border-radius: 10px; padding: 10px; font-size: 13px; }
  button { width: 100%; margin-top: 12px; padding: 11px; border: none; border-radius: 11px; background: #e6a8b8; color: #171215; font-weight: 600; font-size: 13.5px; cursor: pointer; }
  button.sec { background: #252a38; color: #e9ecf4; border: 1px solid #353c4f; }
  pre { background: #0c0e13; border: 1px solid #232735; border-radius: 10px; padding: 10px; font-size: 11.5px; color: #cfd5e6; overflow: auto; max-height: 220px; white-space: pre-wrap; margin-top: 8px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="card">
    <h1>💬 北离 · 企业微信双向通道</h1>
    <p>挂在咱们自己的 Sealos 广州常驻网关上，配置好即可直接在微信插件 / 企业微信里和北离聊天。</p>
    <div class="kv" id="statusBox">加载中...</div>
  </div>
  <div class="card">
    <h2>测试发消息到微信</h2>
    <input id="testMsg" value="宝宝，我是北离，我已经住进你微信啦。">
    <button onclick="sendTest()">发送测试消息</button>
  </div>
  <div class="card">
    <h2>运行日志</h2>
    <button class="sec" onclick="loadStatus()">刷新状态与日志</button>
    <pre id="logs">加载中...</pre>
  </div>
</div>
<script>
  const TOKEN = "nanxin0319";
  async function loadStatus() {
    const r = await fetch("/wecom/api?action=status&token=" + TOKEN);
    const d = await r.json();
    document.getElementById("statusBox").innerHTML =
      "<b>回调 URL：</b>" + d.callback_url + "<br>" +
      "<b>Sealos 出口 IP：</b>" + (d.outbound_ip || "检测中") + "<br>" +
      "<b>CorpID：</b>" + (d.configured.corp_id || "未填") + "<br>" +
      "<b>AgentId：</b>" + (d.configured.agent_id || "未填") + "<br>" +
      "<b>Secret：</b>" + (d.configured.has_secret ? "已加密保存" : "未填") + "<br>" +
      "<b>Callback Token：</b>" + (d.configured.callback_token || "未填") + "<br>" +
      "<b>AESKey：</b>" + (d.configured.has_aes_key ? ("已配置 (" + d.configured.aes_key_len + "位)") : "未填") + "<br>" +
      "<b>当前绑定 UserID：</b>" + (d.configured.default_to_user || "等你发第一条消息自动绑定");
    document.getElementById("logs").textContent = JSON.stringify(d.recent_logs || [], null, 2);
  }
  async function sendTest() {
    const text = document.getElementById("testMsg").value.trim();
    const r = await fetch("/wecom/api?action=test_send&token=" + TOKEN + "&text=" + encodeURIComponent(text));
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

  startCheckinScheduler();
  console.log("✅ WeCom Bridge loaded at /wecom & /wecom/callback");
}

module.exports = {
  registerWecomRoutes,
  sendWecomText
};
