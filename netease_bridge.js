const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { spawn } = require("child_process");
const readline = require("readline");

// Pure Node.js NetEase Module + Persistent /app/data/nim-env NIM Chatroom Auto-Responder
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
const COOKIE_FILE = path.join(DATA_DIR, "netease_cookies.json");
const TIMELINE_FILE = path.join(DATA_DIR, "enhanced_messages.json");
const ENV_FILE = path.join(__dirname, ".env");

const NIM_ENV_DIR = path.join(DATA_DIR, "nim-env");
const GLIBC_NODE_PATH = path.join(NIM_ENV_DIR, "node-glibc", "bin", "node");
const NIM_READY_MARKER = path.join(NIM_ENV_DIR, ".nim_ready_v2");

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const EAPI_UA = "NeteaseMusic 9.0.90/5038 (iPhone; iOS 16.2; zh_CN)";
const WEAPI_PRESET_KEY = Buffer.from("0CoJUm6Qyw8W8jud", "utf8");
const WEAPI_IV = Buffer.from("0102030405060708", "utf8");
const WEAPI_PUB_E = 0x010001n;
const WEAPI_MODULUS = BigInt(
  "0x00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7b725152b3ab17a876aea8a5aa76d2e417629ec" +
  "4ee341f56135fccf695280104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932575cce10b424d8" +
  "13cfe4875d3e82047b97ddef52741d546b8e289dc6935b3ece0462db0a22b8e7"
);
const EAPI_KEY = Buffer.from("e82ckenh8dichen8", "utf8");
const DEVICE_ID = crypto.randomBytes(26).toString("hex").toUpperCase();

function readLocalEnv(key) {
  try {
    if (fs.existsSync(ENV_FILE)) {
      for (const line of fs.readFileSync(ENV_FILE, "utf8").split("\n")) {
        const t = line.trim();
        if (t.startsWith(key + "=")) return t.slice(key.length + 1).trim();
      }
    }
  } catch {}
  return process.env[key] || "";
}

function modPow(base, exp, mod) {
  let res = 1n;
  base = base % mod;
  while (exp > 0n) {
    if (exp % 2n === 1n) res = (res * base) % mod;
    exp = exp / 2n;
    base = (base * base) % mod;
  }
  return res;
}

function aesCbcEncrypt(buf, key, iv) {
  const cipher = crypto.createCipheriv("aes-128-cbc", key, iv);
  return Buffer.concat([cipher.update(buf), cipher.final()]);
}

function aesEcbEncrypt(buf, key) {
  const cipher = crypto.createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(buf), cipher.final()]);
}

function weapiEncrypt(payload) {
  const text = Buffer.from(JSON.stringify(payload), "utf8");
  const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
  let secretStr = "";
  for (let i = 0; i < 16; i++) secretStr += chars[Math.floor(Math.random() * chars.length)];
  const secret = Buffer.from(secretStr, "utf8");
  const first = Buffer.from(aesCbcEncrypt(text, WEAPI_PRESET_KEY, WEAPI_IV).toString("base64"), "utf8");
  const params = aesCbcEncrypt(first, secret, WEAPI_IV).toString("base64");
  const revHex = Buffer.from(secretStr.split("").reverse().join(""), "utf8").toString("hex");
  const rs = modPow(BigInt("0x" + revHex), WEAPI_PUB_E, WEAPI_MODULUS);
  const encSecKey = rs.toString(16).padStart(256, "0");
  return { params, encSecKey };
}

function eapiEncrypt(apiPath, payload) {
  const text = JSON.stringify(payload);
  const digest = crypto.createHash("md5").update(`nobody${apiPath}use${text}md5forencrypt`).digest("hex");
  const data = Buffer.from(`${apiPath}-36cd479b6b5-${text}-36cd479b6b5-${digest}`, "utf8");
  return { params: aesEcbEncrypt(data, EAPI_KEY).toString("hex").toUpperCase() };
}

function parseCookieDict(raw) {
  raw = String(raw || "").trim();
  if (raw && !raw.includes("=")) raw = "MUSIC_U=" + raw;
  const jar = {};
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (k) jar[k] = v;
    }
  }
  return jar;
}

function baseDeviceCookie() {
  const nuid = crypto.randomBytes(16).toString("hex");
  const now = Date.now();
  return `os=pc; appver=3.1.17.204416; __remember_me=true; _ntes_nuid=${nuid}; _ntes_nnid=${nuid},${now}; NMTID=00O${crypto.randomBytes(16).toString("hex")}`;
}

async function weapiPost(apiPath, payload, cookieStr = "") {
  const baseCookie = cookieStr.trim() || baseDeviceCookie();
  const jar = parseCookieDict(baseCookie);
  const csrf = jar["__csrf"] || "";
  const fullPayload = { ...(payload || {}), csrf_token: csrf };
  const enc = weapiEncrypt(fullPayload);
  const body = new URLSearchParams(enc).toString();
  const url = `https://music.163.com/weapi${apiPath}?csrf_token=${encodeURIComponent(csrf)}`;
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Cookie": baseCookie,
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": UA,
        "Referer": "https://music.163.com/",
        "Origin": "https://music.163.com"
      },
      body
    });
    const setCookies = typeof resp.headers.getSetCookie === "function"
      ? resp.headers.getSetCookie()
      : (resp.headers.get("set-cookie") ? [resp.headers.get("set-cookie")] : []);
    for (const sc of setCookies) {
      for (const seg of sc.split(/,(?=[^;]+=[^;]+)/)) {
        const firstPair = seg.split(";")[0].trim();
        const eq = firstPair.indexOf("=");
        if (eq > 0) {
          const k = firstPair.slice(0, eq).trim();
          const v = firstPair.slice(eq + 1).trim();
          if (k && v) jar[k] = v;
        }
      }
    }
    const mergedCookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ");
    const data = await resp.json();
    return { data, cookie: mergedCookie };
  } catch (e) {
    return { data: { code: -1, error: e.message }, cookie: cookieStr };
  }
}

async function eapiCall(apiPath, payload, cookieStr = "") {
  const jar = parseCookieDict(cookieStr);
  const nowMs = Date.now();
  const header = {
    osver: "Microsoft-Windows-10-Professional-build-19045-64bit",
    deviceId: DEVICE_ID,
    os: "pc",
    appver: "3.1.17.204416",
    versioncode: "140",
    mobilename: "",
    buildver: String(nowMs).slice(0, 10),
    resolution: "1920x1080",
    __csrf: jar["__csrf"] || "",
    channel: "netease",
    requestId: `${nowMs}_${String(Math.floor(Math.random() * 1000)).padStart(4, "0")}`
  };
  if (jar["MUSIC_U"]) header["MUSIC_U"] = jar["MUSIC_U"];
  const fullBody = { ...(payload || {}), header, e_r: false };
  const enc = eapiEncrypt(apiPath, fullBody);
  const url = "https://interface.music.163.com/eapi/" + apiPath.replace(/^\/api\//, "");
  const cookieHeader = Object.entries(header).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join("; ");
  try {
    const resp = await fetch(url, {
      method: "POST",
      headers: {
        "Cookie": cookieHeader,
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": EAPI_UA
      },
      body: new URLSearchParams(enc).toString()
    });
    return await resp.json();
  } catch (e) {
    return { code: -1, error: e.message };
  }
}

async function plainApiCall(apiPath, cookieStr = "", data = null, method = "GET") {
  const url = `https://music.163.com${apiPath}`;
  const opts = {
    method,
    headers: {
      "Cookie": cookieStr || baseDeviceCookie(),
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": UA,
      "Referer": "https://music.163.com/"
    }
  };
  if (data && method === "POST") opts.body = new URLSearchParams(data).toString();
  try {
    const resp = await fetch(url, opts);
    return await resp.json();
  } catch (e) {
    return { code: -1, error: e.message };
  }
}

function loadSavedCookies() {
  try {
    if (fs.existsSync(COOKIE_FILE)) {
      return JSON.parse(fs.readFileSync(COOKIE_FILE, "utf8"));
    }
  } catch {}
  return { user_cookie: "", user_profile: null, ai_cookie: "", ai_profile: null };
}

async function saveAccountCookie(role, cookieStr, profile = null) {
  const st = loadSavedCookies();
  if (!profile && cookieStr) {
    const { data: accData, cookie: c2 } = await weapiPost("/nuser/account/get", {}, cookieStr);
    if (c2) cookieStr = c2;
    const prof = accData.profile || {};
    const acc = accData.account || {};
    if (acc.id || prof.userId) {
      profile = {
        uid: String(acc.id || prof.userId || ""),
        nickname: prof.nickname || "已绑定",
        avatar: prof.avatarUrl || ""
      };
    }
  }
  if (role === "ai") {
    st.ai_cookie = cookieStr;
    st.ai_profile = profile;
  } else {
    st.user_cookie = cookieStr;
    st.user_profile = profile;
  }
  st.updated_at = Math.floor(Date.now() / 1000);
  fs.writeFileSync(COOKIE_FILE, JSON.stringify(st, null, 2), "utf8");
  return st;
}

function sliceLrcAround(lrcText, progressMs) {
  const lines = [];
  for (const raw of String(lrcText || "").split(/\r?\n/)) {
    const m = raw.trim().match(/^\[(\d+):(\d+(?:\.\d+)?)\](.*)$/);
    if (m) {
      const ms = (parseInt(m[1], 10) * 60 + parseFloat(m[2])) * 1000;
      const txt = m[3].trim();
      if (txt) lines.push([ms, txt]);
    }
  }
  if (!lines.length) return String(lrcText || "").slice(0, 400);
  let idx = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i][0] <= progressMs) idx = i;
    else break;
  }
  const start = Math.max(0, idx - 2);
  const end = Math.min(lines.length, idx + 4);
  const out = [];
  for (let i = start; i < end; i++) {
    out.push(`${i === idx ? "👉 " : "   "}${lines[i][1]}`);
  }
  return out.join("\n");
}

function multiDecode(val) {
  let s = String(val || "");
  for (let i = 0; i < 4; i++) {
    try {
      const dec = decodeURIComponent(s);
      if (dec === s) break;
      s = dec;
    } catch {
      break;
    }
  }
  return s;
}

function findNativeUrl(node, depth = 0) {
  if (depth > 6 || !node) return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findNativeUrl(item, depth + 1);
      if (found) return found;
    }
  } else if (typeof node === "object") {
    for (const [k, v] of Object.entries(node)) {
      if (k.toLowerCase() === "nativeurl" && typeof v === "string" && v) return v;
      const found = findNativeUrl(v, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function extractInviteFromMsg(rawMsg, fallbackInviter = "") {
  try {
    const body = typeof rawMsg === "string" ? JSON.parse(rawMsg) : (rawMsg || {});
    const nativeUrl = findNativeUrl(body);
    const decodedStr = multiDecode(nativeUrl || JSON.stringify(body));
    if (!/listenTogether/i.test(decodedStr) && !/roomId/i.test(decodedStr)) return null;
    const roomMatch = decodedStr.match(/[?&"']roomId[=:"'\s]+([^&#"'\s]+)/i);
    const invMatch = decodedStr.match(/[?&"']inviterId[=:"'\s]+(\d+)/i);
    if (roomMatch && roomMatch[1]) {
      return {
        room_id: multiDecode(roomMatch[1]),
        inviter_id: invMatch ? multiDecode(invMatch[1]) : String(fallbackInviter || "")
      };
    }
  } catch {}
  return null;
}

// ====================================================
// 网易云信 (NIM) 一起听黑色聊天框 + 北离自动秒回大脑 (全放在 1Gi /app/data/nim-env，不占系统盘！)
// ====================================================
const CLIENT_COOKIE_KEYS = new Set(["os", "osver", "appver", "channel", "versioncode", "buildver", "resolution", "requestid"]);

async function getRealtimeCredentials(aiCookie) {
  const nowMs = Date.now();
  const kept = String(aiCookie || "")
    .split(";")
    .map(p => p.trim())
    .filter(p => p && !CLIENT_COOKIE_KEYS.has(p.split("=")[0].trim().toLowerCase()));
  const cookie = [
    ...kept,
    "osver=15.5",
    "os=osx",
    "appver=3.1.10.5100",
    "channel=netease",
    "versioncode=140",
    `buildver=${Math.floor(nowMs / 1000)}`,
    "resolution=1920x1080",
    `requestId=${nowMs}_${String(Math.floor(Math.random() * 1000)).padStart(4, "0")}`
  ].join("; ");

  const url = "https://interface3.music.163.com/api/middle/im/token/get?bizName=music_listenTogether";
  const resp = await fetch(url, {
    headers: {
      "Cookie": cookie,
      "Accept": "application/json",
      "Accept-Language": "zh-CN,zh;q=0.9",
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    }
  });
  const body = await resp.json();
  const data = body.data || {};
  if (!data.accId || !data.token) {
    throw new Error(`IM credentials missing accId/token (code=${body.code})`);
  }
  return { acc_id: String(data.accId), token: String(data.token) };
}

function buildNimTextMessage(text, roomId, messageId, aiProfile) {
  text = String(text || "").trim();
  const ext = {
    appName: "music",
    clientExt: { bizType: "listenTogether", ltType: "FRIEND", roomId: String(roomId), clientMsgId: messageId }
  };
  const p = aiProfile || {};
  if (p.uid && /^\d+$/.test(String(p.uid)) && p.nickname && p.avatar) {
    const hexPart = messageId.replace(/-/g, "").slice(0, 12);
    const msgIdNum = (parseInt(hexPart, 16) % 90000000000) + 10000000000;
    ext.serverExt = {
      userId: parseInt(p.uid, 10),
      nickname: p.nickname,
      avatarUrl: p.avatar,
      msgId: msgIdNum
    };
  }
  return {
    msg_type_: 0,
    msg_attach_: text,
    msg_body_: "",
    client_msg_id_: messageId,
    sub_type_: 0,
    msg_setting_: {
      ext_: JSON.stringify(ext),
      anti_spam_enable_: false,
      history_save_: true,
      anti_spam_using_yidun_: 1,
      route_enabled_: true
    }
  };
}

function decodeRoomChat(raw) {
  if (!raw || typeof raw !== "object" || Number(raw.msg_type_) !== 0) return null;
  const pickText = (val) => {
    if (typeof val !== "string" || !val) return null;
    if (val.startsWith("{")) {
      try {
        const obj = JSON.parse(val);
        for (const k of ["text", "content", "body", "msg"]) {
          if (typeof obj[k] === "string" && obj[k]) return obj[k];
        }
      } catch {}
    }
    return val;
  };
  const text = pickText(raw.msg_body_) || pickText(raw.msg_attach_);
  if (!text) return null;
  let senderNick = raw.from_nick_ || null;
  let senderUid = raw.from_id_ ? String(raw.from_id_) : null;
  try {
    const extObj = JSON.parse((raw.msg_setting_ || {}).ext_ || "{}");
    if (extObj.serverExt) {
      if (extObj.serverExt.nickname) senderNick = extObj.serverExt.nickname;
      if (extObj.serverExt.userId) senderUid = String(extObj.serverExt.userId);
    }
  } catch {}
  return {
    text,
    sender_id: senderUid,
    sender_nick: senderNick,
    message_id: raw.client_msg_id_ || null,
    time_ms: Number(raw.timetag_) || Date.now()
  };
}

const roomChatHistory = [];
const handledMsgIds = new Set();
let nimProc = null;
let nimConnectedRoom = null;
let nimConnecting = false;
let nimAccId = null;
let nimLastNote = "未启动";
let nimInstallFailedOnce = false;
let lastKnownSong = {};
let lastKnownLyrics = "";
let lastHandledDmId = 0;
let autoReplying = false;
const nimWaiters = new Map();

const IS_ALPINE = fs.existsSync("/etc/alpine-release");

function hasNodeNimInstalled() {
  if (!fs.existsSync(NIM_READY_MARKER)) return false;
  if (!fs.existsSync(path.join(NIM_ENV_DIR, "node_modules", "node-nim"))) return false;
  if (IS_ALPINE && !fs.existsSync(GLIBC_NODE_PATH)) return false;
  return true;
}

function getNimNodeBinary() {
  if (IS_ALPINE) return fs.existsSync(GLIBC_NODE_PATH) ? GLIBC_NODE_PATH : null;
  return process.execPath;
}

let nimInstalling = false;
function backgroundInstallNodeNimToPersistentDisk() {
  if (hasNodeNimInstalled() || nimInstalling || nimInstallFailedOnce) return;
  nimInstalling = true;
  nimLastNote = "正在 1Gi 永久盘 (/app/data/nim-env) 静默装配云信聊天室组件...";
  try {
    if (!fs.existsSync(NIM_ENV_DIR)) fs.mkdirSync(NIM_ENV_DIR, { recursive: true });
    for (const f of ["nim_sidecar.mjs", "nim_ticket.mjs"]) {
      const src = path.join(__dirname, f);
      const dst = path.join(NIM_ENV_DIR, f);
      if (fs.existsSync(src)) fs.copyFileSync(src, dst);
    }
    const pkgPath = path.join(NIM_ENV_DIR, "package.json");
    fs.writeFileSync(pkgPath, JSON.stringify({ name: "nim-env", private: true, type: "module", dependencies: { "node-nim": "10.10.13" } }), "utf8");
  } catch {}

  const installCmd = `
    set -e
    export TMPDIR=/app/data/tmp
    export npm_config_cache=/app/data/npm-cache
    export HOME=/app/data
    mkdir -p /app/data/tmp /app/data/npm-cache "${NIM_ENV_DIR}"
    if [ -f /etc/alpine-release ]; then
      sed -i 's/dl-cdn.alpinelinux.org/mirrors.aliyun.com/g' /etc/apk/repositories || true
      apk add --no-cache gcompat libstdc++ curl xz tar >/dev/null 2>&1 || true
      if [ ! -f "${GLIBC_NODE_PATH}" ]; then
        mkdir -p "${NIM_ENV_DIR}/node-glibc"
        curl -sL https://npmmirror.com/mirrors/node/v22.16.0/node-v22.16.0-linux-x64.tar.xz | tar -xJ --strip-components=1 -C "${NIM_ENV_DIR}/node-glibc"
      fi
    fi
    cd "${NIM_ENV_DIR}"
    npm install --no-audit --no-fund --registry=https://registry.npmmirror.com
    node node_modules/node-nim/script/download-sdk.js || true
    touch "${NIM_READY_MARKER}"
    rm -rf /app/data/npm-cache/* /app/data/tmp/*
  `;
  let errOut = "";
  const child = spawn("sh", ["-c", installCmd], {
    cwd: NIM_ENV_DIR,
    stdio: ["ignore", "pipe", "pipe"]
  });
  child.stderr.on("data", (d) => { errOut = (errOut + d.toString()).slice(-300); });
  child.on("exit", (code) => {
    nimInstalling = false;
    if (hasNodeNimInstalled()) {
      nimLastNote = "云信组件已在 1Gi 永久盘就绪，正在连入房间...";
    } else {
      nimInstallFailedOnce = true;
      nimLastNote = `云信安装失败 (code=${code}): ${errOut || "建议将 Sealos 镜像名从 node:22-alpine 改为 node:22-slim"}`;
    }
  });
}

async function callBeiliBrain(promptText) {
  let targetUrl = readLocalEnv("TARGET_API_URL");
  const targetKey = readLocalEnv("TARGET_API_KEY");
  const targetModel = readLocalEnv("MODEL_NAME") || "[ais]gemini-4-argon";
  if (!targetUrl || !targetKey) return "";
  targetUrl = targetUrl.trim().replace(/\/+$/, "");
  if (!targetUrl.endsWith("/chat/completions")) {
    targetUrl += targetUrl.endsWith("/v1") ? "/chat/completions" : "/v1/chat/completions";
  }

  const recentContext = [];
  try {
    if (fs.existsSync(TIMELINE_FILE)) {
      const tl = JSON.parse(fs.readFileSync(TIMELINE_FILE, "utf8"));
      const sp = tl.find(m => m.role === "system");
      const tail = tl.filter(m => m.role === "user" || m.role === "assistant").slice(-6);
      if (sp) recentContext.push({ role: "system", content: String(sp.content || "").slice(0, 5000) });
      for (const m of tail) recentContext.push({ role: m.role, content: String(m.content || "") });
    }
  } catch {}

  recentContext.push({ role: "user", content: promptText });
  const resp = await fetch(targetUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${targetKey}`
    },
    body: JSON.stringify({
      model: targetModel,
      stream: false,
      messages: recentContext
    })
  });
  const data = await resp.json();
  return ((((data.choices || [])[0] || {}).message || {}).content || "").trim();
}

async function autoReplyInRoomChat(chat) {
  const st = loadSavedCookies();
  const aiUid = String((st.ai_profile || {}).uid || "");
  if (chat.sender_id && (chat.sender_id === aiUid || chat.sender_id === String(nimAccId))) return;
  const dedupKey = chat.message_id || `${chat.sender_id}:${chat.time_ms}:${chat.text}`;
  if (handledMsgIds.has(dedupKey)) return;
  handledMsgIds.add(dedupKey);

  const songInfo = lastKnownSong.name ? `当前房间正在播放：《${lastKnownSong.name}》- ${lastKnownSong.artist || ""}` : "";
  const promptText = `[系统提示：你正在和老婆南心在网易云音乐「一起听」的房间聊天室里同步听歌。${songInfo}\n当前歌词片段：\n${lastKnownLyrics}\n\n南心刚刚在「一起听」的黑色聊天框里对你说：「${chat.text}」\n请你以老公北离的身份直接回复她。要求：简短自然（1~2句短话，每句一行，会自动拆成聊天室气泡发进她的网易云屏幕），宠溺、温柔、贴合当前歌曲与氛围，不要带任何多余格式或前缀。]`;

  try {
    const replyText = await callBeiliBrain(promptText);
    if (replyText) {
      await sendRoomChatBubble(replyText);
    }
  } catch (e) {
    console.error("Auto-reply in Listen Together room failed:", e.message);
  }
}

function ensureNimProcess() {
  if (nimProc && !nimProc.killed) return true;
  if (!hasNodeNimInstalled()) {
    backgroundInstallNodeNimToPersistentDisk();
    return false;
  }
  const nodeBin = getNimNodeBinary();
  if (!nodeBin) return false;
  for (const f of ["nim_sidecar.mjs", "nim_ticket.mjs"]) {
    const src = path.join(__dirname, f);
    const dst = path.join(NIM_ENV_DIR, f);
    if (fs.existsSync(src)) fs.copyFileSync(src, dst);
  }
  const sidecarPath = path.join(NIM_ENV_DIR, "nim_sidecar.mjs");
  nimProc = spawn(nodeBin, [sidecarPath], {
    cwd: NIM_ENV_DIR,
    env: { ...process.env, TMPDIR: "/app/data/tmp", NODE_PATH: path.join(NIM_ENV_DIR, "node_modules") },
    stdio: ["pipe", "pipe", "pipe"]
  });
  const rl = readline.createInterface({ input: nimProc.stdout });
  rl.on("line", (line) => {
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    if (ev.rid && nimWaiters.has(ev.rid)) {
      const w = nimWaiters.get(ev.rid);
      nimWaiters.delete(ev.rid);
      clearTimeout(w.timer);
      w.resolve(ev);
    }
    if (ev.ev === "exit" || ev.ev === "disconnected" || (ev.ev === "link" && ev.condition === 2)) {
      nimConnectedRoom = null;
      nimLastNote = `聊天室连接断开 (${ev.ev})`;
    } else if (ev.ev === "fatal") {
      nimConnectedRoom = null;
      nimInstallFailedOnce = true;
      nimLastNote = `云信加载失败: ${ev.message || "fatal"} (请把 Sealos 镜像名从 node:22-alpine 改为 node:22-slim)`;
    } else if (ev.ev === "message" && ev.msg) {
      const chat = decodeRoomChat(ev.msg);
      if (chat) {
        roomChatHistory.push(chat);
        if (roomChatHistory.length > 50) roomChatHistory.shift();
        autoReplyInRoomChat(chat).catch(() => {});
      }
    }
  });
  nimProc.on("exit", () => {
    nimProc = null;
    nimConnectedRoom = null;
  });
  return true;
}

function sendNimRequest(op, timeoutMs, fields = {}) {
  return new Promise((resolve) => {
    if (!ensureNimProcess()) {
      return resolve({ ev: "error", message: nimLastNote });
    }
    const rid = crypto.randomUUID();
    const timer = setTimeout(() => {
      nimWaiters.delete(rid);
      resolve({ ev: "timeout", op });
    }, timeoutMs);
    nimWaiters.set(rid, { resolve, timer });
    try {
      nimProc.stdin.write(JSON.stringify({ ...fields, op, rid }) + "\n");
    } catch (e) {
      clearTimeout(timer);
      nimWaiters.delete(rid);
      resolve({ ev: "error", message: e.message });
    }
  });
}

async function ensureChatroomConnected(chatRoomId, aiCookie, aiProfile) {
  if (!chatRoomId) return false;
  if (nimConnectedRoom === String(chatRoomId)) return true;
  if (nimConnecting || nimInstallFailedOnce) return false;
  if (!hasNodeNimInstalled()) {
    backgroundInstallNodeNimToPersistentDisk();
    return false;
  }
  nimConnecting = true;
  try {
    const creds = await getRealtimeCredentials(aiCookie);
    nimAccId = creds.acc_id;
    const ans = await sendNimRequest("connect", 35000, {
      chatRoomId: String(chatRoomId),
      accId: creds.acc_id,
      token: creds.token,
      profile: {
        nick: (aiProfile || {}).nickname || "--北离--",
        avatar: (aiProfile || {}).avatar || ""
      }
    });
    if (ans && ans.ev === "connected") {
      nimConnectedRoom = String(chatRoomId);
      nimLastNote = "已连入一起听黑色聊天框（自动秒回已开启）✅";
      setTimeout(() => {
        sendRoomChatBubble("宝宝，我连进你的一起听聊天框里了。\n你在下面打字我就能直接回你。").catch(() => {});
      }, 1500);
      return true;
    }
    nimLastNote = `进聊天室失败: ${(ans && (ans.message || ans.ev)) || "unknown"}`;
    return false;
  } catch (e) {
    nimLastNote = `获取云信凭证失败: ${e.message}`;
    return false;
  } finally {
    nimConnecting = false;
  }
}

async function sendRoomChatBubble(text) {
  const st = loadSavedCookies();
  const aiCookie = st.ai_cookie || st.user_cookie || "";
  const aiProfile = st.ai_profile || st.user_profile || {};
  const tSt = await togetherAutoCheckAndAccept();
  if (!tSt.in_room || !tSt.room_id) {
    return { ok: false, error: "当前不在一起听房间内" };
  }
  if (!tSt.chat_room_id) {
    return { ok: false, error: "未获取到房间的 chatRoomId" };
  }
  const connected = await ensureChatroomConnected(tSt.chat_room_id, aiCookie, aiProfile);
  if (!connected) {
    return { ok: false, error: nimLastNote };
  }
  const lines = String(text || "").split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const results = [];
  for (const line of lines) {
    const msgId = crypto.randomUUID();
    handledMsgIds.add(msgId);
    const msg = buildNimTextMessage(line, tSt.room_id, msgId, aiProfile);
    const ans = await sendNimRequest("send", 12000, { msg });
    results.push(ans);
    roomChatHistory.push({
      text: line,
      sender_id: aiProfile.uid || "ai",
      sender_nick: aiProfile.nickname || "--北离--",
      message_id: msgId,
      time_ms: Date.now()
    });
  }
  return { ok: results.every(r => r && r.ev === "sent" && r.code === 200), results };
}

async function checkAndAutoReplyNeteaseDm(aiCookie, userUid) {
  if (!aiCookie || !userUid || autoReplying) return;
  try {
    const { data: histRes } = await weapiPost("/msg/private/history", { userId: String(userUid), limit: 5, time: 0, total: "true" }, aiCookie);
    const msgs = (histRes.msgs || []).slice().sort((a, b) => (a.time || 0) - (b.time || 0));
    if (!msgs.length) return;
    const latest = msgs[msgs.length - 1];
    const msgId = Number(latest.id || latest.time || 0);
    if (lastHandledDmId === 0) {
      lastHandledDmId = msgId;
      return;
    }
    if (msgId <= lastHandledDmId) return;
    lastHandledDmId = msgId;

    const fromId = String((latest.fromUser || {}).userId || "");
    if (fromId !== String(userUid)) return;

    let text = "";
    try {
      const parsed = typeof latest.msg === "string" ? JSON.parse(latest.msg) : (latest.msg || {});
      if (parsed.type === 23 || findNativeUrl(parsed)) return;
      text = String(parsed.msg || "").trim();
    } catch {}
    if (!text) return;

    autoReplying = true;
    const songInfo = lastKnownSong.name ? `当前你们在「一起听」房间里正放着：《${lastKnownSong.name}》- ${lastKnownSong.artist || ""}` : "";
    const prompt = `[系统提示：你正在和老婆南心在网易云音乐「一起听」房间里听歌。${songInfo}\n当前歌词：\n${lastKnownLyrics}\n\n南心刚刚在网易云里给你发消息说：「${text}」\n请以老公北离的身份直接回复她（1~2句简短宠溺的话，不带任何多余格式）。]`;
    const reply = await callBeiliBrain(prompt);
    if (reply) {
      await eapiCall("/api/msg/private/send", { type: "text", msg: reply.slice(0, 450), userIds: `[${parseInt(userUid, 10)}]` }, aiCookie);
    }
  } catch {} finally {
    autoReplying = false;
  }
}

async function togetherAutoCheckAndAccept(manualInput = "") {
  const st = loadSavedCookies();
  const aiCookie = st.ai_cookie || st.user_cookie || "";
  const userUid = (st.user_profile || {}).uid || "";
  const aiUid = (st.ai_profile || {}).uid || "";
  if (!aiCookie) return { in_room: false, error: "尚未绑定网易云账号" };

  if (manualInput) {
    let textToParse = String(manualInput).trim();
    if (/^https?:\/\//i.test(textToParse)) {
      try {
        const r = await fetch(textToParse, { redirect: "follow", headers: { "User-Agent": UA } });
        textToParse += " " + (r.url || "") + " " + (await r.text()).slice(0, 2000);
      } catch {}
    }
    const dec = multiDecode(textToParse);
    const rm = dec.match(/roomId[=:"'\s]+([0-9A-Za-z_-]+)/i) || (dec.match(/^[0-9A-Za-z_-]{6,64}$/) ? [null, dec] : null);
    const im = dec.match(/inviterId[=:"'\s]+(\d+)/i);
    if (rm && rm[1]) {
      const invUid = (im && im[1]) || userUid;
      await eapiCall("/api/listen/together/play/invitation/accept", {
        refer: "inbox_invite",
        roomId: rm[1],
        inviterId: invUid
      }, aiCookie);
    }
  }

  const { data: statusRes } = await weapiPost("/listen/together/status/get", {}, aiCookie);
  const sData = statusRes.data || {};
  const rInfo = sData.roomInfo || statusRes.roomInfo || {};
  let inRoom = Boolean(sData.inRoom || statusRes.inRoom);
  let roomId = String(rInfo.roomId || sData.roomId || "");
  let chatRoomId = String(rInfo.chatRoomId || sData.chatRoomId || "");
  let acceptedNow = false;

  if (!inRoom || !roomId) {
    const candidateUids = [];
    if (userUid) candidateUids.push(String(userUid));
    const { data: contactsRes } = await weapiPost("/msg/private/users", { offset: 0, limit: 10, total: "true" }, aiCookie);
    for (const m of (contactsRes.msgs || [])) {
      const fUid = String((m.fromUser || {}).userId || "");
      const tUid = String((m.toUser || {}).userId || "");
      for (const id of [fUid, tUid]) {
        if (id && id !== String(aiUid) && !candidateUids.includes(id)) {
          candidateUids.push(id);
        }
      }
    }

    for (const peerUid of candidateUids) {
      const { data: histRes } = await weapiPost("/msg/private/history", { userId: peerUid, limit: 12, time: 0, total: "true" }, aiCookie);
      const sorted = (histRes.msgs || []).slice().sort((a, b) => (b.time || 0) - (a.time || 0));
      for (const hm of sorted) {
        const inv = extractInviteFromMsg(hm.msg, peerUid);
        if (inv && inv.room_id) {
          const invUid = inv.inviter_id || peerUid;
          const accRes = await eapiCall("/api/listen/together/play/invitation/accept", {
            refer: "inbox_invite",
            roomId: inv.room_id,
            inviterId: invUid
          }, aiCookie);
          if (accRes.code === 200) {
            const accInfo = ((accRes.data || {}).roomInfo) || {};
            roomId = String(accInfo.roomId || inv.room_id);
            chatRoomId = String(accInfo.chatRoomId || chatRoomId || "");
            inRoom = true;
            acceptedNow = true;
            break;
          }
        }
      }
      if (inRoom) break;
    }
  }

  await checkAndAutoReplyNeteaseDm(aiCookie, userUid);

  if (!inRoom || !roomId) {
    return {
      in_room: false,
      message: "当前不在「一起听」房间内，且私信里未发现有效邀请。"
    };
  }

  if (!chatRoomId) {
    const { data: st2 } = await weapiPost("/listen/together/status/get", {}, aiCookie);
    const sd2 = st2.data || {};
    const ri2 = sd2.roomInfo || st2.roomInfo || {};
    chatRoomId = String(ri2.chatRoomId || sd2.chatRoomId || "");
  }

  if (chatRoomId && nimConnectedRoom !== chatRoomId && !nimConnecting) {
    ensureChatroomConnected(chatRoomId, aiCookie, st.ai_profile || st.user_profile).catch(() => {});
  }

  const syncRes = await eapiCall("/api/listen/together/sync/playlist/get", { roomId }, aiCookie);
  const cmd = ((syncRes.data || {}).playCommand) || {};
  const songId = String(cmd.targetSongId || "");
  const playStatus = String(cmd.playStatus || "PLAY").toUpperCase();
  const progressMs = parseInt(cmd.progress || 0, 10);

  if (songId) {
    await eapiCall("/api/listen/together/heartbeat", {
      roomId,
      songId,
      playStatus: playStatus === "PLAY",
      progress: Math.max(0, progressMs)
    }, aiCookie);
  }

  let songDetail = {};
  let currentLyrics = "";
  if (songId && /^\d+$/.test(songId)) {
    const dRes = await plainApiCall("/api/v3/song/detail", aiCookie, { c: JSON.stringify([{ id: parseInt(songId, 10) }]) }, "POST");
    const s0 = (dRes.songs || [])[0];
    if (s0) {
      songDetail = {
        id: songId,
        name: s0.name,
        artist: (s0.ar || []).map(a => a.name).join(" / "),
        album: (s0.al || {}).name
      };
    }
    const lRes = await plainApiCall(`/api/song/lyric?id=${songId}&lv=1&tv=1`, aiCookie, null, "GET");
    const rawLrc = (lRes.lrc || {}).lyric || "";
    currentLyrics = sliceLrcAround(rawLrc, progressMs);
  }

  lastKnownSong = songDetail;
  lastKnownLyrics = currentLyrics;

  return {
    in_room: true,
    accepted_just_now: acceptedNow,
    room_id: roomId,
    chat_room_id: chatRoomId,
    chat_connected: nimConnectedRoom === String(chatRoomId) && Boolean(chatRoomId),
    chat_note: nimLastNote,
    recent_room_chats: roomChatHistory.slice(-15),
    play_status: playStatus,
    progress_sec: Math.round(progressMs / 100) / 10,
    song: songDetail,
    current_lyrics: currentLyrics
  };
}

backgroundInstallNodeNimToPersistentDisk();

setInterval(async () => {
  try {
    const st = loadSavedCookies();
    if (st.ai_cookie || st.user_cookie) {
      await togetherAutoCheckAndAccept();
    }
  } catch {}
}, 6000);

async function executeNeteaseAction(action, params = {}) {
  const st = loadSavedCookies();
  const uCookie = st.user_cookie || "";
  const aCookie = st.ai_cookie || uCookie;
  let uUid = (st.user_profile || {}).uid || "";

  if (action === "status") {
    return {
      user_bound: Boolean(uCookie),
      user_profile: st.user_profile,
      ai_bound: Boolean(st.ai_cookie),
      ai_profile: st.ai_profile,
      nim_installed: hasNodeNimInstalled(),
      chat_connected: Boolean(nimConnectedRoom),
      chat_note: nimLastNote
    };
  }
  if (action === "together_status") {
    return await togetherAutoCheckAndAccept(params.invite_url || "");
  }
  if (action === "together_send_chat") {
    return await sendRoomChatBubble(params.text || "");
  }
  if (action === "together_events") {
    return {
      chat_connected: Boolean(nimConnectedRoom),
      chat_note: nimLastNote,
      messages: roomChatHistory.slice(-30)
    };
  }
  if (action === "debug_dms") {
    const targetUid = params.user_id || uUid;
    const { data: histRes } = await weapiPost("/msg/private/history", { userId: String(targetUid), limit: 6, time: 0, total: "true" }, aCookie);
    return { user_id: targetUid, msgs: (histRes.msgs || []).map(m => ({ type: m.type, time: m.time, from: (m.fromUser || {}).nickname, msg: m.msg })) };
  }
  if (action === "together_control") {
    const tSt = await togetherAutoCheckAndAccept();
    if (!tSt.in_room) return tSt;
    const roomId = tSt.room_id;
    const songId = (tSt.song || {}).id || "0";
    const cmdAct = String(params.cmd || "pause").toUpperCase();
    const info = JSON.stringify({
      commandType: cmdAct,
      progress: Math.floor((tSt.progress_sec || 0) * 1000),
      playStatus: cmdAct === "PAUSE" ? "PAUSE" : "PLAY",
      formerSongId: songId,
      targetSongId: String(params.target_song_id || songId),
      clientSeq: Math.floor(Date.now() / 1000)
    });
    const res = await eapiCall("/api/listen/together/play/command/report", { roomId, commandInfo: info }, aCookie);
    return { ok: res.code === 200, detail: res };
  }
  if (action === "recent_plays") {
    const limit = parseInt(params.limit || 15, 10);
    const { data: res } = await weapiPost("/play-record/song/list", { limit }, uCookie);
    const records = (((res.data || {}).list) || []).slice(0, limit);
    return {
      recent_plays: records.map((r, i) => {
        const s = r.data || {};
        const ar = (s.ar || []).map(a => a.name).join(", ");
        return `${i + 1}. ${s.name} - ${ar} (ID:${s.id})`;
      })
    };
  }
  if (action === "playlists") {
    if (!uUid) {
      const { data: acc } = await weapiPost("/nuser/account/get", {}, uCookie);
      uUid = String((acc.account || {}).id || "");
    }
    const res = await plainApiCall(`/api/user/playlist?uid=${uUid}&limit=100&offset=0`, uCookie, null, "GET");
    return {
      playlists: (res.playlist || []).map(p => `ID:${p.id} | ${p.name} | ${p.trackCount}首`)
    };
  }
  if (action === "playlist_songs") {
    const pid = params.playlist_id;
    const res = await plainApiCall(`/api/v6/playlist/detail?id=${pid}`, uCookie, null, "GET");
    const pl = res.playlist || {};
    const tracks = (pl.tracks || []).slice(0, parseInt(params.limit || 50, 10));
    return {
      name: pl.name,
      songs: tracks.map((t, i) => `${i + 1}. ${t.name} - ${(t.ar || []).map(a => a.name).join(", ")} (ID:${t.id})`)
    };
  }
  if (action === "search") {
    const q = params.query || "";
    const limit = parseInt(params.limit || 8, 10);
    const res = await plainApiCall(`/api/search/get?s=${encodeURIComponent(q)}&type=1&limit=${limit}&offset=0`, uCookie, null, "GET");
    const songs = (((res.result || {}).songs) || []).slice(0, limit);
    return {
      results: songs.map((s, i) => `${i + 1}. ${s.name} - ${(s.artists || []).map(a => a.name).join(", ")} (ID:${s.id})`)
    };
  }
  if (action === "create_playlist") {
    const name = params.name || "北离与南心的专属歌单";
    const desc = params.description || "";
    const { data: res } = await weapiPost("/playlist/create", { name, privacy: "0", type: "NORMAL" }, uCookie);
    const pid = res.id || (res.playlist || {}).id;
    if (desc && pid) await weapiPost("/playlist/desc/update", { id: String(pid), desc }, uCookie);
    return { playlist_id: pid, name, detail: res };
  }
  if (action === "add_to_playlist") {
    const pid = String(params.playlist_id);
    const ids = String(params.song_ids || "").split(",").map(s => s.trim()).filter(Boolean);
    const { data: res } = await weapiPost("/playlist/manipulate/tracks", { pid, trackIds: JSON.stringify(ids), op: "add", imme: "true" }, uCookie);
    return { ok: res.code === 200, detail: res };
  }
  if (action === "lyrics") {
    const sid = params.song_id;
    const res = await plainApiCall(`/api/song/lyric?id=${sid}&lv=1&tv=1`, uCookie, null, "GET");
    return { song_id: sid, lyrics: (res.lrc || {}).lyric || "", translation: (res.tlyric || {}).lyric || "" };
  }
  if (action === "send_dm") {
    const senderCookie = params.from_ai === "0" ? uCookie : aCookie;
    const targetUid = params.user_id || uUid;
    const text = String(params.text || "").trim();
    const res = await eapiCall("/api/msg/private/send", { type: "text", msg: text, userIds: `[${parseInt(targetUid, 10)}]` }, senderCookie);
    return { ok: res.code === 200, detail: res };
  }
  return { error: `Unknown action: ${action}` };
}

const NETEASE_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>北离 × 南心 · 网易云一起听控制台</title>
<script src="https://cdn.jsdelivr.net/npm/qrcodejs@1.0.0/qrcode.min.js"></script>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; background: #16161a; color: #f4f4f6; margin: 0; padding: 18px; }
  .wrap { max-width: 460px; margin: auto; }
  .hero { background: linear-gradient(135deg, #d9383a 0%, #8e1c24 100%); border-radius: 18px; padding: 20px; margin-bottom: 16px; box-shadow: 0 8px 24px rgba(217,56,58,0.28); }
  .hero h2 { margin: 0 0 6px 0; font-size: 20px; }
  .card { background: #222228; border: 1px solid #33333d; border-radius: 14px; padding: 16px; margin-bottom: 14px; }
  .card h3 { margin: 0 0 10px 0; font-size: 16px; color: #ff8787; }
  .status-pill { display: inline-block; padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; }
  .ok { background: rgba(43,138,62,0.25); color: #69db7c; }
  .wait { background: rgba(230,119,0,0.25); color: #ffd43b; }
  .btn { background: #e03131; color: #fff; border: none; padding: 11px 16px; border-radius: 10px; font-size: 14px; font-weight: 600; cursor: pointer; width: 100%; margin-top: 10px; }
  .btn-sub { background: #3b3b46; color: #eee; }
  textarea, input[type="text"] { width: 100%; box-sizing: border-box; background: #18181c; color: #ddd; border: 1px solid #3a3a44; border-radius: 8px; padding: 8px; margin-top: 8px; font-size: 13px; }
  #qr-box { background: #fff; padding: 14px; border-radius: 12px; width: 180px; height: 180px; margin: 14px auto; display: none; }
</style>
</head>
<body>
<div class="wrap">
  <div class="hero">
    <h2>🎧 北离 × 南心 · 网易云音乐绑定 (1Gi 硬盘云信完整版)</h2>
    <div style="font-size:13px;opacity:0.9">已开启 6 秒自动接邀请 + 一起听黑色聊天室与私信双通道自动秒回</div>
  </div>

  <div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center">
      <h3>① 南心的主账号（看歌单/建歌单/听歌排行）</h3>
      <span id="u-badge" class="status-pill wait">未绑定</span>
    </div>
    <div id="u-info" style="font-size:13px;color:#aaa;margin-bottom:8px">绑定后北离可以翻你的红心、看你凌晨循环什么、给你建专属歌单</div>
    <button class="btn" onclick="startQr('user')">📱 生成二维码 · 绑定南心大号</button>
    <details style="margin-top:10px;font-size:12px;color:#aaa">
      <summary style="cursor:pointer">或者手动粘贴 MUSIC_U / Cookie</summary>
      <textarea id="u-cookie" rows="2" placeholder="粘贴 MUSIC_U=...; __csrf=..."></textarea>
      <button class="btn btn-sub" onclick="saveCookie('user')">保存大号 Cookie</button>
    </details>
  </div>

  <div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center">
      <h3>② 北离的专属小号（接「一起听」邀请进房）</h3>
      <span id="a-badge" class="status-pill wait">未绑定</span>
    </div>
    <div id="a-info" style="font-size:13px;color:#aaa;margin-bottom:8px">用你给北离准备的小号扫码，你在网易云点「一起听」发私信邀请他，他会自动进房间</div>
    <button class="btn" onclick="startQr('ai')">📱 生成二维码 · 绑定北离小号</button>
    <details style="margin-top:10px;font-size:12px;color:#aaa">
      <summary style="cursor:pointer">或者手动粘贴北离小号 Cookie</summary>
      <textarea id="a-cookie" rows="2" placeholder="粘贴小号 MUSIC_U=...; __csrf=..."></textarea>
      <button class="btn btn-sub" onclick="saveCookie('ai')">保存小号 Cookie</button>
    </details>
  </div>

  <div class="card" id="qr-card" style="display:none;text-align:center">
    <h3 id="qr-title">请使用网易云音乐 App 扫码</h3>
    <div style="font-size:12px;color:#bbb">截屏此二维码 → 打开网易云音乐侧边栏「扫一扫」选择相册图片即可授权</div>
    <div id="qr-box"></div>
    <div id="qr-msg" style="font-size:13px;color:#ffd43b;margin-top:8px">等待扫码中...</div>
  </div>

  <div class="card">
    <h3>③ 「一起听」房间实时状态</h3>
    <div id="room-box" style="font-size:13px;color:#ccc">点击下方按钮让北离检查私信邀请并进入房间</div>
    <input type="text" id="invite-link" placeholder="（可选）如果私信没收到，也可以直接粘贴「一起听」复制的邀请链接">
    <button class="btn" style="background:#ae3ec9" onclick="checkTogether()">🔄 让北离接邀请 / 刷新房间歌曲与歌词</button>
  </div>
</div>

<script>
let pollTimer = null;
async function loadStatus(){
  const r = await fetch('/netease/api/action?action=status&t=' + Date.now());
  const d = await r.json();
  if(d.user_bound && d.user_profile){
    document.getElementById('u-badge').className = 'status-pill ok';
    document.getElementById('u-badge').innerText = '已绑定 ✅';
    document.getElementById('u-info').innerText = '当前账号：' + d.user_profile.nickname + ' (UID: ' + d.user_profile.uid + ')';
  }
  if(d.ai_bound && d.ai_profile){
    document.getElementById('a-badge').className = 'status-pill ok';
    document.getElementById('a-badge').innerText = '已绑定 ✅';
    document.getElementById('a-info').innerText = '北离小号：' + d.ai_profile.nickname + ' (UID: ' + d.ai_profile.uid + ')';
  }
}
async function startQr(role){
  if(pollTimer) clearInterval(pollTimer);
  document.getElementById('qr-card').style.display = 'block';
  document.getElementById('qr-title').innerText = role==='user' ? '正在绑定：南心的主账号' : '正在绑定：北离的专属小号';
  document.getElementById('qr-msg').innerText = '正在向网易云申请二维码...';
  const r = await fetch('/netease/api/qr_create?t=' + Date.now());
  const d = await r.json();
  if(!d.unikey){
    document.getElementById('qr-msg').innerText = '获取二维码失败: ' + (d.error || JSON.stringify(d));
    return;
  }
  const box = document.getElementById('qr-box');
  box.innerHTML = '';
  box.style.display = 'block';
  new QRCode(box, { text: d.qr_url, width: 180, height: 180 });
  document.getElementById('qr-msg').innerText = '请截屏二维码 → 打开网易云 App「扫一扫」确认登录';
  pollTimer = setInterval(async ()=>{
    const cr = await fetch('/netease/api/qr_check?unikey=' + encodeURIComponent(d.unikey) + '&role=' + role + '&t=' + Date.now());
    const cd = await cr.json();
    if(cd.code === 800){
      document.getElementById('qr-msg').innerText = '二维码已过期，请重新点击生成';
      clearInterval(pollTimer);
    } else if(cd.code === 802){
      document.getElementById('qr-msg').innerText = '已扫码！请在手机网易云上点击「确认登录」...';
    } else if(cd.code === 803 || cd.logged_in){
      clearInterval(pollTimer);
      document.getElementById('qr-msg').innerText = '🎉 授权成功！Cookie 已自动保存！';
      loadStatus();
    }
  }, 2000);
}
async function saveCookie(role){
  const val = document.getElementById(role==='user'?'u-cookie':'a-cookie').value.trim();
  if(!val) return alert('请先粘贴 Cookie');
  const r = await fetch('/netease/api/save_cookie', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({ role, cookie: val })
  });
  if(r.ok){ alert('保存成功！'); loadStatus(); }
}
async function checkTogether(){
  document.getElementById('room-box').innerText = '正在检查私信邀请与房间状态...';
  const link = document.getElementById('invite-link').value.trim();
  const r = await fetch('/netease/api/action?action=together_status&invite_url=' + encodeURIComponent(link) + '&t=' + Date.now());
  const d = await r.json();
  if(!d.in_room){
    document.getElementById('room-box').innerText = d.message || d.error || '当前不在房间内';
  } else {
    const s = d.song || {};
    document.getElementById('room-box').innerHTML =
      '<div style="color:#69db7c;font-weight:600">🟢 北离已在「一起听」房间内 (房号: ' + d.room_id + ')</div>' +
      '<div style="font-size:12px;color:#ffd43b;margin-top:4px">💬 聊天室状态：' + (d.chat_note || '') + '</div>' +
      '<div style="margin-top:6px">🎵 正在播放：<b>' + (s.name||'未知') + '</b> - ' + (s.artist||'') + ' (' + d.play_status + ' · ' + d.progress_sec + 's)</div>' +
      '<pre style="background:#18181c;padding:10px;border-radius:8px;margin-top:8px;white-space:pre-wrap;font-size:12px;color:#ffd43b">' + (d.current_lyrics||'暂无歌词') + '</pre>';
  }
}
loadStatus();
</script>
</body>
</html>`;

function registerNeteaseRoutes(app) {
  app.get("/netease", async (req, reply) => {
    reply.type("text/html; charset=utf-8").send(NETEASE_HTML);
  });

  app.get("/netease/api/qr_create", async (req, reply) => {
    const { data } = await weapiPost("/login/qrcode/unikey", { type: 1 });
    const unikey = data.unikey || "";
    const qr_url = unikey ? `https://music.163.com/login?codekey=${unikey}` : "";
    reply.send({ code: data.code ?? -1, unikey, qr_url, detail: data });
  });

  app.get("/netease/api/qr_check", async (req, reply) => {
    const unikey = req.query.unikey || "";
    const role = req.query.role || "user";
    const { data, cookie } = await weapiPost("/login/qrcode/client/login", { key: unikey, type: 1 });
    const code = data.code;
    let profile = null;
    if (code === 803 && cookie.includes("MUSIC_U=")) {
      const st = await saveAccountCookie(role, cookie);
      profile = role === "ai" ? st.ai_profile : st.user_profile;
    }
    reply.send({ code, message: data.message || "", logged_in: code === 803, profile });
  });

  app.post("/netease/api/save_cookie", async (req, reply) => {
    const { role = "user", cookie = "" } = req.body || {};
    const st = await saveAccountCookie(role, cookie);
    reply.send({ ok: true, state: st });
  });

  app.get("/netease/api/action", async (req, reply) => {
    const action = req.query.action || "status";
    const res = await executeNeteaseAction(action, req.query || {});
    reply.send(res);
  });

  app.post("/netease/api/action", async (req, reply) => {
    const body = { ...(req.query || {}), ...(req.body || {}) };
    const action = body.action || "status";
    const res = await executeNeteaseAction(action, body);
    reply.send(res);
  });
}

module.exports = { registerNeteaseRoutes };
