const fs = require("fs");
const path = require("path");
const { ensureDataDir } = require("./runtime_paths");

const DATA_DIR = ensureDataDir();
const MEMO_DIR = path.join(DATA_DIR, "memo_space");
const MEMO_FILE = path.join(MEMO_DIR, "memos.json");

fs.mkdirSync(MEMO_DIR, { recursive: true });

function defaultState() {
  return {
    space_title: "南心与朋友们的云端备忘录",
    space_subtitle: "Curated by Nanxin · 重要日程与待办不忘",
    announcement: "欢迎来到南心搭建的共享日程空间 ✨ 大家可以把近期重要的日程、聚会约定、考试截点或待办事项贴在下面，支持拍照附图，云端实时同步~",
    items: [
      {
        id: "m_welcome_01",
        title: "✨ 共享日程备忘空间正式上线",
        date: "2026-12-13",
        time: "22:00",
        category: "重要",
        author: "南心",
        note: "大家直接点右上角「＋记一笔」就能上传自己的日程记录和图片啦，重要事项可以点星标置顶，完成了直接打勾！",
        image: "",
        pinned: true,
        done: false,
        likes: 6,
        comments: [
          { author: "南心", text: "试试看顺不顺手~", time: "12-13 22:00" }
        ],
        created_at: new Date().toISOString()
      }
    ]
  };
}

function loadMemoState() {
  try {
    if (fs.existsSync(MEMO_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(MEMO_FILE, "utf-8"));
      if (parsed && Array.isArray(parsed.items)) return parsed;
    }
  } catch {}
  const init = defaultState();
  saveMemoState(init);
  return init;
}

function saveMemoState(state) {
  fs.mkdirSync(MEMO_DIR, { recursive: true });
  const tmp = `${MEMO_FILE}.tmp-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), "utf-8");
  fs.renameSync(tmp, MEMO_FILE);
}

function registerMemoSpaceRoutes(app) {
  app.get("/memo", async (req, reply) => {
    reply.type("text/html; charset=utf-8").send(renderMemoSpaceHtml());
  });

  app.get("/memo/api/list", async (req, reply) => {
    const state = loadMemoState();
    return reply.send({ ok: true, ...state });
  });

  app.post("/memo/api/add", async (req, reply) => {
    try {
      const body = req.body || {};
      const title = String(body.title || "").trim();
      if (!title) return reply.code(400).send({ ok: false, error: "请填写日程或事项标题" });

      const state = loadMemoState();
      const newItem = {
        id: "m_" + Date.now() + "_" + Math.random().toString(36).slice(2, 6),
        title: title.slice(0, 120),
        date: String(body.date || "").trim().slice(0, 20),
        time: String(body.time || "").trim().slice(0, 20),
        category: String(body.category || "日常").trim().slice(0, 16),
        author: String(body.author || "匿名好友").trim().slice(0, 24) || "匿名好友",
        note: String(body.note || "").trim().slice(0, 2000),
        image: String(body.image || "").startsWith("data:image/") ? String(body.image) : "",
        pinned: Boolean(body.pinned),
        done: false,
        likes: 0,
        comments: [],
        created_at: new Date().toISOString()
      };

      state.items.unshift(newItem);
      saveMemoState(state);
      return reply.send({ ok: true, item: newItem });
    } catch (e) {
      return reply.code(500).send({ ok: false, error: e.message || String(e) });
    }
  });

  app.post("/memo/api/toggle", async (req, reply) => {
    const { id, field } = req.body || {};
    const state = loadMemoState();
    const item = state.items.find(it => it.id === id);
    if (!item) return reply.code(404).send({ ok: false, error: "未找到该记录" });

    if (field === "done") item.done = !item.done;
    else if (field === "pinned") item.pinned = !item.pinned;
    else if (field === "like") item.likes = (item.likes || 0) + 1;

    saveMemoState(state);
    return reply.send({ ok: true, item });
  });

  app.post("/memo/api/comment", async (req, reply) => {
    const { id, author, text } = req.body || {};
    const cleanText = String(text || "").trim();
    if (!cleanText) return reply.code(400).send({ ok: false, error: "留言内容不能为空" });

    const state = loadMemoState();
    const item = state.items.find(it => it.id === id);
    if (!item) return reply.code(404).send({ ok: false, error: "未找到该记录" });

    item.comments = item.comments || [];
    const now = new Date();
    const pad = n => String(n).padStart(2, "0");
    const timeStr = `${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
    item.comments.push({
      author: String(author || "好友").trim().slice(0, 20) || "好友",
      text: cleanText.slice(0, 300),
      time: timeStr
    });

    saveMemoState(state);
    return reply.send({ ok: true, item });
  });

  app.post("/memo/api/delete", async (req, reply) => {
    const { id } = req.body || {};
    const state = loadMemoState();
    state.items = state.items.filter(it => it.id !== id);
    saveMemoState(state);
    return reply.send({ ok: true });
  });

  app.post("/memo/api/config", async (req, reply) => {
    const { space_title, announcement } = req.body || {};
    const state = loadMemoState();
    if (space_title !== undefined && String(space_title).trim()) {
      state.space_title = String(space_title).trim().slice(0, 50);
    }
    if (announcement !== undefined) {
      state.announcement = String(announcement).trim().slice(0, 300);
    }
    saveMemoState(state);
    return reply.send({ ok: true, space_title: state.space_title, announcement: state.announcement });
  });
}

function renderMemoSpaceHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>南心的云端共享备忘录 · 重要日程不忘</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Noto+Serif+SC:wght@500;700&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg-top: #fdf8fa;
      --bg-bot: #f4ecf2;
      --card: rgba(255, 255, 255, 0.88);
      --primary: #9c5268;
      --primary-dark: #7d3c50;
      --primary-soft: #f7e8ed;
      --gold: #d99b52;
      --gold-soft: #fdf3e4;
      --green: #428267;
      --green-soft: #e6f4ee;
      --blue: #4e6f9e;
      --blue-soft: #eaf0f8;
      --text: #36272b;
      --muted: #8c757c;
      --border: rgba(185, 140, 155, 0.25);
    }
    * { box-sizing: border-box; margin: 0; padding: 0; -webkit-tap-highlight-color: transparent; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", sans-serif;
      background: linear-gradient(160deg, var(--bg-top) 0%, var(--bg-bot) 100%);
      color: var(--text);
      min-height: 100vh;
      padding: 16px 14px 90px;
    }
    .wrap { max-width: 680px; margin: 0 auto; }

    /* 顶部精致横幅 */
    .hero {
      background: linear-gradient(135deg, rgba(255,255,255,0.92) 0%, rgba(253,242,246,0.9) 100%);
      backdrop-filter: blur(16px);
      -webkit-backdrop-filter: blur(16px);
      border: 1px solid var(--border);
      border-radius: 26px;
      padding: 22px 20px 18px;
      box-shadow: 0 14px 36px rgba(156, 82, 104, 0.09);
      margin-bottom: 14px;
      position: relative;
      overflow: hidden;
    }
    .hero::after {
      content: "✨";
      position: absolute;
      right: 18px;
      top: 16px;
      font-size: 24px;
      opacity: 0.65;
    }
    .hero-tag {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      font-size: 11px;
      font-weight: 600;
      color: var(--primary);
      background: var(--primary-soft);
      padding: 3px 10px;
      border-radius: 99px;
      letter-spacing: 0.8px;
      margin-bottom: 8px;
    }
    .hero h1 {
      font-family: "Noto Serif SC", serif;
      font-size: 22px;
      color: var(--text);
      font-weight: 700;
      letter-spacing: 0.5px;
    }
    .hero-notice {
      margin-top: 10px;
      font-size: 13px;
      line-height: 1.65;
      color: #614950;
      background: rgba(255, 255, 255, 0.72);
      border-radius: 14px;
      padding: 10px 13px;
      border: 1px solid rgba(185, 140, 155, 0.18);
    }

    /* 统计与操作栏 */
    .stats-bar {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 10px;
      margin-bottom: 14px;
    }
    .stat-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 18px;
      padding: 12px 10px;
      text-align: center;
      box-shadow: 0 4px 14px rgba(156, 82, 104, 0.04);
    }
    .stat-num {
      font-size: 20px;
      font-weight: 700;
      color: var(--primary);
    }
    .stat-label {
      font-size: 11px;
      color: var(--muted);
      margin-top: 2px;
    }

    /* 筛选与搜索栏 */
    .toolbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      margin-bottom: 14px;
      flex-wrap: wrap;
    }
    .filter-pills {
      display: flex;
      gap: 6px;
      overflow-x: auto;
      padding-bottom: 2px;
    }
    .pill {
      border: 1px solid var(--border);
      background: rgba(255, 255, 255, 0.85);
      color: var(--muted);
      padding: 7px 13px;
      border-radius: 99px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      white-space: nowrap;
      transition: all 0.2s;
    }
    .pill.active {
      background: var(--primary);
      color: #fff;
      border-color: var(--primary);
      box-shadow: 0 4px 12px rgba(156, 82, 104, 0.25);
    }
    .btn-add {
      background: linear-gradient(135deg, #ad5e75 0%, #8c4358 100%);
      color: #fff;
      border: none;
      border-radius: 99px;
      padding: 9px 16px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      box-shadow: 0 6px 16px rgba(156, 82, 104, 0.25);
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }

    .search-box {
      width: 100%;
      margin-bottom: 14px;
      position: relative;
    }
    .search-box input {
      width: 100%;
      padding: 11px 16px;
      border-radius: 16px;
      border: 1px solid var(--border);
      background: rgba(255, 255, 255, 0.88);
      font-size: 13px;
      color: var(--text);
      outline: none;
    }

    /* 发布表单卡片 */
    .editor-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 22px;
      padding: 18px;
      margin-bottom: 16px;
      box-shadow: 0 10px 28px rgba(156, 82, 104, 0.09);
      display: none;
    }
    .editor-title {
      font-size: 15px;
      font-weight: 700;
      color: var(--primary);
      margin-bottom: 12px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .form-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
      margin-top: 10px;
    }
    .input, .select, .textarea {
      width: 100%;
      padding: 10px 12px;
      border-radius: 12px;
      border: 1px solid var(--border);
      background: #fff;
      font-size: 13px;
      color: var(--text);
      outline: none;
    }
    .textarea {
      min-height: 80px;
      resize: vertical;
      margin-top: 10px;
      font-family: inherit;
    }
    .img-upload-bar {
      margin-top: 10px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }
    .img-btn {
      background: var(--primary-soft);
      color: var(--primary);
      border: none;
      border-radius: 10px;
      padding: 8px 12px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
    }

    /* 备忘录卡片列表 */
    .memo-list {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .memo-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 22px;
      padding: 18px;
      box-shadow: 0 6px 20px rgba(156, 82, 104, 0.05);
      transition: all 0.2s;
      position: relative;
    }
    .memo-card.pinned {
      border: 1.5px solid rgba(217, 155, 82, 0.55);
      background: linear-gradient(180deg, rgba(255,253,249,0.96) 0%, rgba(255,255,255,0.92) 100%);
    }
    .memo-card.done {
      opacity: 0.68;
    }
    .memo-top {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 10px;
    }
    .memo-title-row {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .check-circle {
      width: 22px;
      height: 22px;
      border-radius: 50%;
      border: 2px solid var(--primary);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      font-size: 12px;
      color: #fff;
      flex-shrink: 0;
    }
    .check-circle.checked {
      background: var(--green);
      border-color: var(--green);
    }
    .memo-title {
      font-size: 16px;
      font-weight: 700;
      color: var(--text);
    }
    .memo-card.done .memo-title {
      text-decoration: line-through;
      color: var(--muted);
    }
    .badge {
      font-size: 11px;
      font-weight: 600;
      padding: 2px 9px;
      border-radius: 99px;
    }
    .badge-important { background: #fde8ec; color: #c43b58; }
    .badge-play { background: var(--gold-soft); color: var(--gold); }
    .badge-study { background: var(--blue-soft); color: var(--blue); }
    .badge-daily { background: var(--green-soft); color: var(--green); }
    .badge-pin { background: #fff0d4; color: #b8731a; }

    .memo-meta {
      margin-top: 8px;
      font-size: 12px;
      color: var(--muted);
      display: flex;
      gap: 12px;
      flex-wrap: wrap;
      align-items: center;
    }
    .countdown-tag {
      font-weight: 600;
      color: var(--primary);
      background: var(--primary-soft);
      padding: 1px 8px;
      border-radius: 6px;
    }
    .memo-note {
      margin-top: 10px;
      font-size: 14px;
      line-height: 1.7;
      color: #453338;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .memo-img {
      margin-top: 10px;
      max-width: 100%;
      max-height: 320px;
      border-radius: 14px;
      border: 1px solid var(--border);
      display: block;
    }
    .memo-actions {
      margin-top: 13px;
      padding-top: 10px;
      border-top: 1px dashed rgba(185, 140, 155, 0.25);
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 8px;
    }
    .act-group {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
    }
    .act-btn {
      border: 1px solid var(--border);
      background: #fff;
      color: #634b52;
      padding: 5px 10px;
      border-radius: 99px;
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
    }
    .comments-box {
      margin-top: 10px;
      background: rgba(251, 245, 248, 0.75);
      border-radius: 12px;
      padding: 10px 12px;
      font-size: 12.5px;
    }
    .comment-item {
      margin-bottom: 5px;
      line-height: 1.5;
    }
    .comment-item strong { color: var(--primary); }
    .comment-input-row {
      display: flex;
      gap: 6px;
      margin-top: 8px;
    }
    .comment-input-row input {
      flex: 1;
      padding: 6px 10px;
      border-radius: 8px;
      border: 1px solid var(--border);
      font-size: 12px;
    }
    .footer-sign {
      text-align: center;
      margin-top: 28px;
      font-size: 11.5px;
      color: var(--muted);
      letter-spacing: 0.5px;
    }
  </style>
</head>
<body>
  <div class="wrap">
    <!-- 顶部横幅 -->
    <div class="hero">
      <div class="hero-tag">🌸 NANXIN'S CLOUD MEMO SPACE</div>
      <h1 id="spaceTitle">南心与朋友们的云端备忘录</h1>
      <div class="hero-notice" id="spaceNotice">加载中...</div>
    </div>

    <!-- 实时统计栏 -->
    <div class="stats-bar">
      <div class="stat-card">
        <div class="stat-num" id="statPending">0</div>
        <div class="stat-label">📌 待办不忘</div>
      </div>
      <div class="stat-card">
        <div class="stat-num" id="statPinned">0</div>
        <div class="stat-label">⭐ 星标重要</div>
      </div>
      <div class="stat-card">
        <div class="stat-num" id="statDone">0</div>
        <div class="stat-label">✅ 已达成</div>
      </div>
    </div>

    <!-- 筛选与新建按钮 -->
    <div class="toolbar">
      <div class="filter-pills">
        <button class="pill active" onclick="setFilter('all', this)">全部</button>
        <button class="pill" onclick="setFilter('pending', this)">📌 未完成</button>
        <button class="pill" onclick="setFilter('重要', this)">🔥 重要</button>
        <button class="pill" onclick="setFilter('约玩', this)">🥂 约玩/聚会</button>
        <button class="pill" onclick="setFilter('学业', this)">📚 学业/DDL</button>
        <button class="pill" onclick="setFilter('done', this)">✅ 已完成</button>
      </div>
      <button class="btn-add" onclick="toggleEditor()">＋ 记一笔日程</button>
    </div>

    <div class="search-box">
      <input id="searchInput" placeholder="🔍 搜索日程标题、备注或填写人..." oninput="renderList()">
    </div>

    <!-- 新建日程折叠面板 -->
    <div class="editor-card" id="editorCard">
      <div class="editor-title">
        <span>📝 上传新日程 / 重要备忘</span>
        <button class="act-btn" onclick="toggleEditor()">收起</button>
      </div>
      <input class="input" id="f_title" placeholder="事项标题（例如：周五晚一起吃火锅 / 篆书临摹交作业）">
      <div class="form-grid">
        <input class="input" type="date" id="f_date">
        <input class="input" type="time" id="f_time">
      </div>
      <div class="form-grid">
        <select class="select" id="f_category">
          <option value="重要">🔥 重要不忘</option>
          <option value="约玩">🥂 约玩 / 聚会</option>
          <option value="学业">📚 学业 / 考试</option>
          <option value="日常">🌿 日常备忘</option>
        </select>
        <input class="input" id="f_author" placeholder="你的昵称（如：南心 / 小夏）">
      </div>
      <textarea class="textarea" id="f_note" placeholder="详细备注、地点、要带的东西或注意事项..."></textarea>
      <div class="img-upload-bar">
        <div style="display:flex;align-items:center;gap:10px;">
          <button class="img-btn" onclick="document.getElementById('f_img').click()">📷 附带照片/截图（可选）</button>
          <input type="file" id="f_img" accept="image/*" style="display:none" onchange="handleImgUpload(event)">
          <label style="font-size:12px;color:var(--muted);display:flex;align-items:center;gap:4px;cursor:pointer;">
            <input type="checkbox" id="f_pinned"> ⭐ 星标置顶
          </label>
        </div>
        <button class="btn-add" id="submitBtn" onclick="submitMemo()">✨ 发布上墙</button>
      </div>
      <div id="imgPreviewWrap" style="margin-top:8px;display:none;">
        <img id="imgPreview" style="max-height:120px;border-radius:10px;">
      </div>
    </div>

    <!-- 备忘录列表 -->
    <div class="memo-list" id="memoList"></div>

    <div class="footer-sign">
      Designed & Hosted on Cloud by Nanxin ✨ 实时多端同步
    </div>
  </div>

  <script>
    let allItems = [];
    let currentFilter = "all";
    let uploadedBase64 = "";

    // 自动记住填写的昵称
    const savedName = localStorage.getItem("memo_author_name") || "";
    if (savedName) {
      setTimeout(() => {
        const el = document.getElementById("f_author");
        if (el) el.value = savedName;
      }, 50);
    }

    function esc(s) {
      return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function toggleEditor() {
      const el = document.getElementById("editorCard");
      el.style.display = el.style.display === "block" ? "none" : "block";
      if (el.style.display === "block" && !document.getElementById("f_date").value) {
        const today = new Date();
        const yyyy = today.getFullYear();
        const mm = String(today.getMonth() + 1).padStart(2, "0");
        const dd = String(today.getDate()).padStart(2, "0");
        document.getElementById("f_date").value = yyyy + "-" + mm + "-" + dd;
      }
    }

    function handleImgUpload(ev) {
      const file = ev.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = function(e) {
        const img = new Image();
        img.onload = function() {
          const canvas = document.createElement("canvas");
          const maxDim = 720;
          let w = img.width, h = img.height;
          if (w > maxDim || h > maxDim) {
            if (w > h) { h = Math.round(h * maxDim / w); w = maxDim; }
            else { w = Math.round(w * maxDim / h); h = maxDim; }
          }
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, w, h);
          uploadedBase64 = canvas.toDataURL("image/jpeg", 0.68);
          document.getElementById("imgPreview").src = uploadedBase64;
          document.getElementById("imgPreviewWrap").style.display = "block";
        };
        img.src = e.target.result;
      };
      reader.readAsDataURL(file);
    }

    async function loadMemos() {
      const resp = await fetch("/memo/api/list");
      const data = await resp.json();
      if (!data.ok) return;
      document.getElementById("spaceTitle").textContent = data.space_title || "南心与朋友们的云端备忘录";
      document.getElementById("spaceNotice").textContent = data.announcement || "";
      allItems = data.items || [];
      updateStats();
      renderList();
    }

    function updateStats() {
      const pending = allItems.filter(i => !i.done).length;
      const pinned = allItems.filter(i => i.pinned && !i.done).length;
      const done = allItems.filter(i => i.done).length;
      document.getElementById("statPending").textContent = pending;
      document.getElementById("statPinned").textContent = pinned;
      document.getElementById("statDone").textContent = done;
    }

    function setFilter(f, btn) {
      currentFilter = f;
      document.querySelectorAll(".pill").forEach(p => p.classList.remove("active"));
      if (btn) btn.classList.add("active");
      renderList();
    }

    function computeCountdown(dateStr) {
      if (!dateStr) return "";
      const target = new Date(dateStr + "T00:00:00");
      if (isNaN(target.getTime())) return "";
      const now = new Date();
      const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const diffDays = Math.round((target - today) / 86400000);
      if (diffDays === 0) return "🔥 就是今天";
      if (diffDays === 1) return "⏳ 明天";
      if (diffDays === 2) return "⏳ 后天";
      if (diffDays > 2) return "还有 " + diffDays + " 天";
      return "已过 " + Math.abs(diffDays) + " 天";
    }

    function badgeClass(cat) {
      if (cat === "重要") return "badge-important";
      if (cat === "约玩") return "badge-play";
      if (cat === "学业") return "badge-study";
      return "badge-daily";
    }

    function renderList() {
      const q = document.getElementById("searchInput").value.trim().toLowerCase();
      let list = [...allItems];

      // 排序：未完成在前，置顶在前
      list.sort((a, b) => {
        if (a.done !== b.done) return a.done ? 1 : -1;
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return 0;
      });

      list = list.filter(it => {
        if (currentFilter === "pending" && it.done) return false;
        if (currentFilter === "done" && !it.done) return false;
        if (["重要", "约玩", "学业", "日常"].includes(currentFilter) && it.category !== currentFilter) return false;
        if (q) {
          const hay = (it.title + " " + it.note + " " + it.author + " " + it.category).toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      const box = document.getElementById("memoList");
      if (!list.length) {
        box.innerHTML = '<div style="text-align:center;padding:36px 16px;color:var(--muted);font-size:13.5px;">✨ 当前分类下还没有日程记录，点右上角「＋记一笔日程」添加第一条吧~</div>';
        return;
      }

      box.innerHTML = list.map(it => {
        const cd = !it.done ? computeCountdown(it.date) : "";
        const commentsHtml = (it.comments || []).map(c =>
          '<div class="comment-item"><strong>' + esc(c.author) + '</strong>：' + esc(c.text) + ' <span style="color:var(--muted);font-size:11px;">(' + esc(c.time) + ')</span></div>'
        ).join("");

        return '<div class="memo-card ' + (it.pinned ? 'pinned ' : '') + (it.done ? 'done' : '') + '">' +
          '<div class="memo-top">' +
            '<div class="memo-title-row">' +
              '<div class="check-circle ' + (it.done ? 'checked' : '') + '" onclick="toggleField(\\'' + esc(it.id) + '\\', \\'done\\')">' + (it.done ? '✓' : '') + '</div>' +
              '<span class="memo-title">' + esc(it.title) + '</span>' +
              '<span class="badge ' + badgeClass(it.category) + '">' + esc(it.category || "日常") + '</span>' +
              (it.pinned ? '<span class="badge badge-pin">⭐ 置顶</span>' : '') +
            '</div>' +
          '</div>' +
          '<div class="memo-meta">' +
            '<span>👤 记录人：<strong>' + esc(it.author) + '</strong></span>' +
            (it.date ? '<span>📅 ' + esc(it.date) + (it.time ? ' ' + esc(it.time) : '') + '</span>' : '') +
            (cd ? '<span class="countdown-tag">' + esc(cd) + '</span>' : '') +
          '</div>' +
          (it.note ? '<div class="memo-note">' + esc(it.note) + '</div>' : '') +
          (it.image ? '<img class="memo-img" src="' + esc(it.image) + '">' : '') +
          '<div class="memo-actions">' +
            '<div class="act-group">' +
              '<button class="act-btn" onclick="toggleField(\\'' + esc(it.id) + '\\', \\'pinned\\')">' + (it.pinned ? '取消置顶' : '⭐ 星标置顶') + '</button>' +
              '<button class="act-btn" onclick="toggleField(\\'' + esc(it.id) + '\\', \\'like\\')">❤️ 收到 (' + (it.likes || 0) + ')</button>' +
              '<button class="act-btn" onclick="showCommentInput(\\'' + esc(it.id) + '\\')">💬 补充留言</button>' +
            '</div>' +
            '<button class="act-btn" style="color:#b84a5b;" onclick="deleteMemo(\\'' + esc(it.id) + '\\')">删除</button>' +
          '</div>' +
          '<div class="comments-box" id="cbox_' + esc(it.id) + '" style="' + ((it.comments && it.comments.length) ? 'display:block;' : 'display:none;') + '">' +
            commentsHtml +
            '<div class="comment-input-row" id="crow_' + esc(it.id) + '" style="display:none;">' +
              '<input id="cinput_' + esc(it.id) + '" placeholder="写一句补充或提醒...">' +
              '<button class="act-btn" style="background:var(--primary);color:#fff;" onclick="sendComment(\\'' + esc(it.id) + '\\')">发送</button>' +
            '</div>' +
          '</div>' +
        '</div>';
      }).join("");
    }

    async function submitMemo() {
      const title = document.getElementById("f_title").value.trim();
      const date = document.getElementById("f_date").value;
      const time = document.getElementById("f_time").value;
      const category = document.getElementById("f_category").value;
      const author = document.getElementById("f_author").value.trim() || "好友";
      const note = document.getElementById("f_note").value.trim();
      const pinned = document.getElementById("f_pinned").checked;

      if (!title) { alert("请先填写事项标题哦~"); return; }
      localStorage.setItem("memo_author_name", author);

      const btn = document.getElementById("submitBtn");
      btn.disabled = true;
      btn.textContent = "发布中...";
      try {
        const resp = await fetch("/memo/api/add", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title, date, time, category, author, note, pinned, image: uploadedBase64 })
        });
        const data = await resp.json();
        if (!data.ok) throw new Error(data.error || "发布失败");

        document.getElementById("f_title").value = "";
        document.getElementById("f_note").value = "";
        document.getElementById("f_pinned").checked = false;
        uploadedBase64 = "";
        document.getElementById("imgPreviewWrap").style.display = "none";
        document.getElementById("editorCard").style.display = "none";
        await loadMemos();
      } catch (e) {
        alert(e.message);
      } finally {
        btn.disabled = false;
        btn.textContent = "✨ 发布上墙";
      }
    }

    async function toggleField(id, field) {
      await fetch("/memo/api/toggle", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, field })
      });
      await loadMemos();
    }

    function showCommentInput(id) {
      document.getElementById("cbox_" + id).style.display = "block";
      const row = document.getElementById("crow_" + id);
      row.style.display = "flex";
      document.getElementById("cinput_" + id).focus();
    }

    async function sendComment(id) {
      const input = document.getElementById("cinput_" + id);
      const text = input.value.trim();
      if (!text) return;
      const author = localStorage.getItem("memo_author_name") || document.getElementById("f_author").value.trim() || "好友";
      await fetch("/memo/api/comment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, author, text })
      });
      await loadMemos();
    }

    async function deleteMemo(id) {
      if (!confirm("确定删除这条日程记录吗？")) return;
      await fetch("/memo/api/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id })
      });
      await loadMemos();
    }

    loadMemos();
  </script>
</body>
</html>`;
}

module.exports = { registerMemoSpaceRoutes };
