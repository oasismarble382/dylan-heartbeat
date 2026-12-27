// Phone Notification Funnel & Rolling Queue (50 items max, persisted on /app/data/notif_queue.json)
const fs = require("fs-extra");
const { runtimeFile, writeJsonAtomicSync } = require("./runtime_paths");

const NOTIF_FILE = runtimeFile("notif_queue.json");
const TOKEN = "nanxin0319";
const MAX_QUEUE = 50;
const DEDUP_WINDOW_MS = 5 * 60 * 1000;

const AD_KEYWORDS = [
  "优惠券", "立减", "满减", "红包", "大促", "补贴", "抢购", "秒杀",
  "特价", "免息", "借款", "贷款", "额度", "提现", "福利", "抽奖",
  "点击领取", "限时", "折起", "膨胀", "省钱卡", "月付", "广告", "退订回"
];

function loadNotifState() {
  if (!fs.existsSync(NOTIF_FILE)) {
    const init = { updated_at: new Date().toISOString(), items: [] };
    writeJsonAtomicSync(NOTIF_FILE, init);
    return init;
  }
  try {
    const d = fs.readJsonSync(NOTIF_FILE);
    return { updated_at: d.updated_at || "", items: Array.isArray(d.items) ? d.items : [] };
  } catch {
    return { updated_at: "", items: [] };
  }
}

function saveNotifState(state) {
  state.updated_at = new Date().toISOString();
  if (state.items.length > MAX_QUEUE) {
    state.items = state.items.slice(-MAX_QUEUE);
  }
  writeJsonAtomicSync(NOTIF_FILE, state);
}

function checkToken(req) {
  const qToken = req.query?.token || req.body?.token;
  const hToken = req.headers["x-gateway-api-key"] || req.headers["x-api-key"] || "";
  const auth = (req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
  return qToken === TOKEN || hToken === TOKEN || auth === TOKEN;
}

function isAdNotification(title, text) {
  const combined = `${title || ""} ${text || ""}`;
  for (const kw of AD_KEYWORDS) {
    if (combined.includes(kw)) return true;
  }
  return false;
}

function formatTimeCN(tsMs) {
  const d = new Date(Number(tsMs) || Date.now());
  return d.toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false
  });
}

function buildNotifContextText(limit = 25, onlyUnread = false) {
  const state = loadNotifState();
  let list = state.items || [];
  if (onlyUnread) list = list.filter(x => !x.read);
  list = list.slice(-limit);
  if (!list.length) {
    return "【南心手机通知栏队列】当前暂无新的白名单应用通知。";
  }
  const lines = [`【南心手机通知栏实时队列（最近 ${list.length} 条）】`];
  for (const item of list) {
    const tag = item.read ? "" : "[新] ";
    lines.push(`- ${tag}[${item.time_cn}] 【${item.app_name || item.pkg}】 ${item.title ? item.title + "：" : ""}${item.text}`);
  }
  return lines.join("\n");
}

function markAllNotifsRead() {
  const state = loadNotifState();
  let changed = false;
  for (const item of state.items) {
    if (!item.read) {
      item.read = true;
      changed = true;
    }
  }
  if (changed) saveNotifState(state);
}

function registerNotifRoutes(app) {
  app.all("/notif/api", async (req, reply) => {
    const action = String(req.query?.action || req.body?.action || "list").trim();

    if (!checkToken(req)) {
      return reply.code(401).send({ ok: false, error: "Invalid token" });
    }

    if (action === "push") {
      const pkg = String(req.body?.pkg || req.query?.pkg || "").trim();
      const appName = String(req.body?.app_name || req.query?.app_name || pkg).trim();
      const title = String(req.body?.title || req.query?.title || "").trim();
      const text = String(req.body?.text || req.query?.text || "").trim();
      const ts = Number(req.body?.ts || req.query?.ts) || Date.now();

      if (!pkg || (!title && !text)) {
        return reply.send({ ok: false, skipped: "empty" });
      }
      if (isAdNotification(title, text)) {
        return reply.send({ ok: true, skipped: "filtered_ad" });
      }

      const state = loadNotifState();
      const sig = `${pkg}::${title}::${text}`;
      const duplicate = state.items.some(
        it => it.sig === sig && Math.abs(ts - (it.ts || 0)) < DEDUP_WINDOW_MS
      );
      if (duplicate) {
        return reply.send({ ok: true, skipped: "dedup_5min" });
      }

      const entry = {
        id: "ntf_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
        pkg,
        app_name: appName,
        title,
        text,
        ts,
        time_cn: formatTimeCN(ts),
        sig,
        read: false
      };
      state.items.push(entry);
      saveNotifState(state);
      return reply.send({ ok: true, queued: entry.id, total: state.items.length });
    }

    if (action === "clear") {
      saveNotifState({ updated_at: new Date().toISOString(), items: [] });
      return reply.send({ ok: true, cleared: true });
    }

    if (action === "context") {
      const markRead = String(req.query?.mark_read || "true") !== "false";
      const limit = Math.min(50, Math.max(1, Number(req.query?.limit) || 25));
      const text = buildNotifContextText(limit, false);
      if (markRead) markAllNotifsRead();
      return reply.type("text/plain; charset=utf-8").send(text);
    }

    const state = loadNotifState();
    return reply.send({
      ok: true,
      total: state.items.length,
      updated_at: state.updated_at,
      items: state.items.slice(-50)
    });
  });

  app.get("/notif", async (req, reply) => {
    const html = `<!DOCTYPE html>
<html lang="zh">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>南心 × 北离 · 通知传声筒队列</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; background: #fdf2f7; color: #4a3545; padding: 20px 14px; }
    .wrap { max-width: 640px; margin: 0 auto; }
    .card { background: #fff; border-radius: 18px; padding: 18px; box-shadow: 0 8px 24px rgba(160,100,140,0.08); margin-bottom: 14px; }
    h1 { font-size: 18px; color: #db2777; margin-bottom: 6px; }
    p.sub { font-size: 12px; color: #8b6b82; line-height: 1.5; }
    .item { background: #fdf4ff; border: 1px solid #f5d0fe; border-radius: 12px; padding: 10px 12px; margin-top: 10px; }
    .meta { font-size: 11px; color: #a21caf; font-weight: 600; margin-bottom: 3px; }
    .txt { font-size: 13px; color: #3b2538; line-height: 1.5; }
    .btns { display: flex; gap: 8px; margin-top: 12px; }
    button { flex: 1; padding: 10px; border: none; border-radius: 10px; background: #ec4899; color: #fff; font-weight: 600; font-size: 13px; cursor: pointer; }
    button.sec { background: #9ca3af; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="card">
      <h1>🔔 南心 × 北离 · 手机通知传声筒</h1>
      <p class="sub">仅接收南心在手机端勾选的白名单应用通知（三层漏斗已自动过滤促销广告、5分钟去重，上限50条滚动保存）。零屏幕控制权限。</p>
      <div class="btns">
        <button onclick="load()">🔄 刷新队列</button>
        <button class="sec" onclick="clearAll()">🗑️ 清空队列</button>
      </div>
    </div>
    <div class="card" id="list">加载中...</div>
  </div>
  <script>
    const TOKEN = "nanxin0319";
    async function load() {
      const r = await fetch("/notif/api?action=list&token=" + TOKEN);
      const d = await r.json();
      const box = document.getElementById("list");
      const arr = (d.items || []).slice().reverse();
      if (!arr.length) { box.innerHTML = "<p class='sub'>目前队列里还没有通知哦~</p>"; return; }
      box.innerHTML = arr.map(x => \`
        <div class="item">
          <div class="meta">[\${x.time_cn}] · \${x.app_name || x.pkg} \${x.read ? "" : "✨新"}</div>
          <div class="txt"><b>\${x.title || ""}</b> \${x.text || ""}</div>
        </div>
      \`).join("");
    }
    async function clearAll() {
      if (!confirm("确定清空全部通知队列吗？")) return;
      await fetch("/notif/api?action=clear&token=" + TOKEN);
      load();
    }
    load();
  </script>
</body>
</html>`;
    reply.type("text/html; charset=utf-8").send(html);
  });
}

module.exports = {
  registerNotifRoutes,
  loadNotifState,
  buildNotifContextText,
  markAllNotifsRead
};
