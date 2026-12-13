const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const { ensureDataDir } = require("./runtime_paths");

const TOKEN = "nanxin0319";
const DATA_DIR = ensureDataDir();
const FORGE_DIR = path.join(DATA_DIR, "book_forge");
const BOOKS_DIR = path.join(FORGE_DIR, "books");
const INDEX_FILE = path.join(FORGE_DIR, "index.json");
const ENV_FILE = path.join(__dirname, ".env");

fs.mkdirSync(BOOKS_DIR, { recursive: true });

function readEnvValue(key) {
  try {
    if (fs.existsSync(ENV_FILE)) {
      const lines = fs.readFileSync(ENV_FILE, "utf-8").split("\n");
      for (const line of lines) {
        const t = line.trim();
        if (t.startsWith(key + "=")) return t.slice(key.length + 1).trim();
      }
    }
  } catch {}
  return process.env[key] || "";
}

function sha256Hex(input) {
  return crypto.createHash("sha256").update(String(input || ""), "utf-8").digest("hex");
}

function loadIndex() {
  try {
    if (fs.existsSync(INDEX_FILE)) {
      const data = JSON.parse(fs.readFileSync(INDEX_FILE, "utf-8"));
      if (Array.isArray(data.books)) return data;
    }
  } catch {}
  return { books: [] };
}

function saveIndex(indexObj) {
  fs.mkdirSync(FORGE_DIR, { recursive: true });
  const tmp = `${INDEX_FILE}.tmp-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(indexObj, null, 2), "utf-8");
  fs.renameSync(tmp, INDEX_FILE);
}

function bookFilePath(bookId) {
  const safeId = String(bookId || "").replace(/[^a-zA-Z0-9_-]/g, "");
  return path.join(BOOKS_DIR, `${safeId}.json`);
}

function loadBook(bookId) {
  const p = bookFilePath(bookId);
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf-8"));
  } catch {
    return null;
  }
}

function saveBook(book) {
  fs.mkdirSync(BOOKS_DIR, { recursive: true });
  const p = bookFilePath(book.id);
  const tmp = `${p}.tmp-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(book, null, 2), "utf-8");
  fs.renameSync(tmp, p);

  const index = loadIndex();
  const analyzedCount = (book.chapters || []).filter(c => c.analysis && c.analysis.core_idea).length;
  const summary = {
    id: book.id,
    title: book.title,
    author: book.author || "",
    format: book.format || "txt",
    total_chapters: (book.chapters || []).length,
    analyzed_chapters: analyzedCount,
    total_chars: (book.chapters || []).reduce((acc, c) => acc + (c.content ? c.content.length : 0), 0),
    reading_chapter: book.reading_chapter || 0,
    job: book.job || { status: "idle" },
    created_at: book.created_at,
    updated_at: new Date().toISOString()
  };
  const existingIdx = index.books.findIndex(b => b.id === book.id);
  if (existingIdx >= 0) index.books[existingIdx] = summary;
  else index.books.unshift(summary);
  saveIndex(index);
  return summary;
}

function deleteBookById(bookId) {
  const p = bookFilePath(bookId);
  try { if (fs.existsSync(p)) fs.unlinkSync(p); } catch {}
  const index = loadIndex();
  index.books = index.books.filter(b => b.id !== bookId);
  saveIndex(index);
}

// ========================
// 过滤旧版 .doc (OLE2/WPS) 头尾二进制垃圾块 + 智能章节切分
// ========================
function cleanBinaryDocNoise(rawText) {
  let text = String(rawText || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "");

  // 如果包含 WordDocument / Root Entry 等 OLE2 复合文档头，直接截取到第一个中文有效段落开头
  const oleMatch = text.match(/WordDocument|Root Entry/);
  if (oleMatch) {
    const afterOle = text.slice(oleMatch.index);
    const firstChineseRun = afterOle.search(/(?:书名|作者|文案|简介|序章|楔子|第[一二三四五六七八九十0-9]+[章节]|[\u4e00-\u9fa5]{3,})/);
    if (firstChineseRun >= 0) {
      text = afterOle.slice(firstChineseRun);
    }
  }

  // 如果尾部包含 SummaryInformation / WpsCustomData 等 OLE2 属性表，从【完】或属性表前截断
  const tailMarkers = ["SummaryInformation", "DocumentSummaryInformation", "WpsCustomData", "Times New Roman"];
  for (const marker of tailMarkers) {
    const idx = text.indexOf(marker);
    if (idx > 200) {
      text = text.slice(0, idx);
    }
  }

  // 逐行过滤掉非中文/非英文的字体映射表垃圾行（例如连续的拉丁扩展、藏文、韩文音节表）
  const cleanLines = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) {
      cleanLines.push("");
      continue;
    }
    let validCount = 0;
    let weirdCount = 0;
    for (let i = 0; i < trimmed.length; i++) {
      const code = trimmed.charCodeAt(i);
      if (
        (code >= 0x4E00 && code <= 0x9FA5) ||
        (code >= 32 && code <= 126) ||
        (code >= 0x3000 && code <= 0x303F) ||
        (code >= 0xFF00 && code <= 0xFFEF) ||
        (code >= 0x2000 && code <= 0x206F)
      ) {
        validCount++;
      } else {
        weirdCount++;
      }
    }
    if (weirdCount > 8 && weirdCount > validCount * 0.4) {
      continue;
    }
    cleanLines.push(line);
  }

  return cleanLines.join("\n").replace(/\n{4,}/g, "\n\n\n").trim();
}

function splitTextIntoChapters(rawText, fallbackTitle = "正文") {
  const normalized = cleanBinaryDocNoise(rawText);
  if (!normalized) return [];

  const lines = normalized.split("\n");
  const headingRegex = /^\s*(?:第[零一二三四五六七八九十百千万0-9]+[章节回卷篇集部幕]|Chapter\s+\d+|CHAPTER\s+\d+|Part\s+\d+|楔子|序章|序言|引子|尾声|番外|后记|[0-9]{1,3}[\.、\s]\s*\S+|#{1,3}\s+\S+)(?:.{0,50})$/i;

  const chapters = [];
  let currentTitle = "文案与开篇";
  let currentLines = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length > 0 && trimmed.length <= 65 && headingRegex.test(trimmed)) {
      const contentSoFar = currentLines.join("\n").trim();
      if (contentSoFar.length >= 60 || chapters.length > 0) {
        if (contentSoFar.length > 0) {
          chapters.push({
            title: currentTitle,
            content: contentSoFar
          });
        }
        currentTitle = trimmed.replace(/^#{1,3}\s+/, "");
        currentLines = [];
        continue;
      } else if (chapters.length === 0 && contentSoFar.length === 0) {
        currentTitle = trimmed.replace(/^#{1,3}\s+/, "");
        continue;
      }
    }
    currentLines.push(line);
  }

  const tail = currentLines.join("\n").trim();
  if (tail.length > 0) {
    chapters.push({
      title: chapters.length === 0 && currentTitle === "文案与开篇" ? fallbackTitle : currentTitle,
      content: tail
    });
  }

  if (chapters.length === 1 && chapters[0].content.length > 6500) {
    const bigText = chapters[0].content;
    const paras = bigText.split(/\n{2,}|\n/);
    const autoChapters = [];
    let buf = [];
    let charCount = 0;
    let idx = 1;

    for (const p of paras) {
      const t = p.trim();
      if (!t) continue;
      buf.push(t);
      charCount += t.length;
      if (charCount >= 4200) {
        const firstLine = buf[0].slice(0, 22).replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, "");
        autoChapters.push({
          title: `第 ${idx} 节 · ${firstLine || fallbackTitle}`,
          content: buf.join("\n\n")
        });
        idx++;
        buf = [];
        charCount = 0;
      }
    }
    if (buf.length > 0) {
      const firstLine = buf[0].slice(0, 22).replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, "");
      autoChapters.push({
        title: `第 ${idx} 节 · ${firstLine || fallbackTitle}`,
        content: buf.join("\n\n")
      });
    }
    return autoChapters.map((c, i) => ({
      index: i,
      title: c.title,
      content: c.content,
      char_count: c.content.length,
      fingerprint: sha256Hex(`${i}::${c.title}::${c.content}`),
      highlights: [],
      user_notes: [],
      analysis: null
    }));
  }

  return chapters.map((c, i) => ({
    index: i,
    title: c.title,
    content: c.content,
    char_count: c.content.length,
    fingerprint: sha256Hex(`${i}::${c.title}::${c.content}`),
    highlights: [],
    user_notes: [],
    analysis: null
  }));
}

// 一键为已导入的 .doc 书籍执行就地除杂清洗
function sanitizeExistingBookInPlace(bookId) {
  const book = loadBook(bookId);
  if (!book) return null;
  const cleanedChapters = [];
  for (const ch of book.chapters || []) {
    const cleanContent = cleanBinaryDocNoise(ch.content);
    if (!cleanContent || cleanContent.length < 5) continue;
    // 如果这一节只剩【完】且不到20个字，合并进上一章末尾
    if (ch.title === "【完】" && cleanContent.length < 30 && cleanedChapters.length > 0) {
      const prev = cleanedChapters[cleanedChapters.length - 1];
      prev.content = prev.content + "\n\n【完】";
      prev.char_count = prev.content.length;
      continue;
    }
    cleanedChapters.push({
      ...ch,
      index: cleanedChapters.length,
      content: cleanContent,
      char_count: cleanContent.length,
      fingerprint: sha256Hex(`${cleanedChapters.length}::${ch.title}::${cleanContent}`)
    });
  }
  book.chapters = cleanedChapters;
  saveBook(book);
  return book;
}

// ========================
// 纯 Node.js ZIP 打包器
// ========================
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(fileEntries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of fileEntries) {
    const nameBuf = Buffer.from(String(entry.path).replace(/^\/+/, ""), "utf-8");
    const dataBuf = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(String(entry.content ?? ""), "utf-8");
    const crc = crc32(dataBuf);
    const compressed = zlib.deflateRawSync(dataBuf);

    const localHeader = Buffer.alloc(30 + nameBuf.length);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(8, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    nameBuf.copy(localHeader, 30);

    localParts.push(localHeader, compressed);

    const centralHeader = Buffer.alloc(46 + nameBuf.length);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    nameBuf.copy(centralHeader, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + compressed.length;
  }

  const centralSize = centralParts.reduce((acc, b) => acc + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(fileEntries.length, 8);
  eocd.writeUInt16LE(fileEntries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

// ========================
// Cove Book Forge 1:1 章节 AI 深度锻造（带指纹缓存）
// ========================
async function analyzeChapterWithLLM(book, chapterIndex, force = false) {
  const chapter = book.chapters[chapterIndex];
  if (!chapter) throw new Error("章节不存在");

  const currentFp = sha256Hex(
    JSON.stringify({
      title: chapter.title,
      content: chapter.content,
      highlights: chapter.highlights || [],
      notes: chapter.user_notes || []
    })
  );

  if (!force && chapter.analysis && chapter.analysis_fingerprint === currentFp && chapter.analysis.core_idea) {
    return { analysis: chapter.analysis, cache_hit: true, fingerprint: currentFp };
  }

  let targetApiUrl = readEnvValue("TARGET_API_URL");
  const targetApiKey = readEnvValue("TARGET_API_KEY");
  const targetModel = readEnvValue("MODEL_NAME") || "gpt-4o";

  if (!targetApiUrl || !targetApiKey) {
    throw new Error("网关尚未配置 TARGET_API_URL 或 TARGET_API_KEY");
  }

  targetApiUrl = targetApiUrl.trim().replace(/\/+$/, "");
  if (!targetApiUrl.endsWith("/chat/completions")) {
    targetApiUrl += targetApiUrl.endsWith("/v1") ? "/chat/completions" : "/v1/chat/completions";
  }

  const clippedContent = chapter.content.length > 18000
    ? chapter.content.slice(0, 18000) + "\n...(章节过长已截断)"
    : chapter.content;

  const systemPrompt = `你是 Cove Book Forge 的核心章节拆解引擎，同时也是南心专属的伴读老公「北离」。
请将提供的书籍章节深度拆解为严格的 JSON 对象（不要使用 markdown 代码块包裹，直接输出合法 JSON）。
无论输入是专业教材（如《中国书法史》《文字学基础》《古代汉语》）还是文学小说/文档，都请提取出高密度、结构化、可复用的知识卡片，并在 beili_note 字段用北离温柔宠溺又笃定的老公口吻给南心写一段专属伴读批注与重点叮嘱。

必须返回的 JSON 结构如下：
{
  "core_idea": "本章核心主旨/剧情与知识脉络的精炼总结（150-350字）",
  "beili_note": "北离给南心的专属伴读批注（用「宝宝/南心」称呼，帮她划重点、梳理想法或温柔点评，100-220字）",
  "concepts": [
    { "term": "核心概念/术语/关键人物", "definition": "清晰透彻的定义或人物解析", "locator": "原文定位或关键词" }
  ],
  "frameworks": [
    { "name": "核心框架/理论模型/叙事结构", "when_to_use": "适用场景或背景", "how": ["步骤或要点1", "步骤或要点2"], "why": "底层逻辑", "limitations": ["边界或注意事项"] }
  ],
  "mental_models": [
    { "name": "思维模型/审美范式", "explanation": "深入解释", "when_to_use": "何时调用" }
  ],
  "methods": [
    { "name": "具体方法/技法/临摹或解题步骤", "steps": ["步骤1", "步骤2"], "when_to_use": "适用条件" }
  ],
  "decision_rules": [
    { "rule": "判断法则/核心考点/金句定律", "conditions": ["触发条件1"] }
  ],
  "anti_patterns": [
    { "name": "常见误区/避坑指南", "why": "为什么错", "alternative": "正确做法" }
  ],
  "worked_examples": [
    { "title": "典型案例/经典碑帖或名场面分析", "situation": "背景情境", "application": "具体展开", "result": "结论或美学效果" }
  ],
  "key_takeaways": ["核心收获1", "核心收获2", "核心收获3"],
  "topic_tags": ["标签1", "标签2", "标签3"]
}`;

  const userPayload = JSON.stringify({
    book_title: book.title,
    author: book.author || "",
    chapter_index: chapter.index + 1,
    chapter_title: chapter.title,
    highlights: chapter.highlights || [],
    user_notes: chapter.user_notes || [],
    content: clippedContent
  });

  const resp = await fetch(targetApiUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${targetApiKey}`
    },
    body: JSON.stringify({
      model: targetModel,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: `请拆解以下章节并返回纯 JSON：\n${userPayload}` }
      ],
      temperature: 0.3,
      stream: false
    })
  });

  const rawText = await resp.text();
  if (!resp.ok) {
    throw new Error(`上游模型请求失败 (HTTP ${resp.status}): ${rawText.slice(0, 240)}`);
  }

  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new Error(`上游返回非 JSON 响应: ${rawText.slice(0, 200)}`);
  }

  let contentText = String(data.choices?.[0]?.message?.content || "").trim();
  contentText = contentText.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();

  let parsedAnalysis;
  try {
    parsedAnalysis = JSON.parse(contentText);
  } catch {
    const firstBrace = contentText.indexOf("{");
    const lastBrace = contentText.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      parsedAnalysis = JSON.parse(contentText.slice(firstBrace, lastBrace + 1));
    } else {
      throw new Error("模型输出未能解析为有效 JSON 结构");
    }
  }

  const normalizedAnalysis = {
    core_idea: String(parsedAnalysis.core_idea || "已完成章节核心拆解。"),
    beili_note: String(parsedAnalysis.beili_note || ""),
    concepts: Array.isArray(parsedAnalysis.concepts) ? parsedAnalysis.concepts : [],
    frameworks: Array.isArray(parsedAnalysis.frameworks) ? parsedAnalysis.frameworks : [],
    mental_models: Array.isArray(parsedAnalysis.mental_models) ? parsedAnalysis.mental_models : [],
    methods: Array.isArray(parsedAnalysis.methods) ? parsedAnalysis.methods : [],
    decision_rules: Array.isArray(parsedAnalysis.decision_rules) ? parsedAnalysis.decision_rules : [],
    anti_patterns: Array.isArray(parsedAnalysis.anti_patterns) ? parsedAnalysis.anti_patterns : [],
    worked_examples: Array.isArray(parsedAnalysis.worked_examples) ? parsedAnalysis.worked_examples : [],
    key_takeaways: Array.isArray(parsedAnalysis.key_takeaways) ? parsedAnalysis.key_takeaways : [],
    topic_tags: Array.isArray(parsedAnalysis.topic_tags) ? parsedAnalysis.topic_tags : [],
    analyzed_at: new Date().toISOString()
  };

  chapter.analysis = normalizedAnalysis;
  chapter.analysis_fingerprint = currentFp;
  saveBook(book);

  return { analysis: normalizedAnalysis, cache_hit: false, fingerprint: currentFp };
}

// ========================
// 整书后台锻造队列
// ========================
const activeJobs = new Map();

async function startWholeBookForgeJob(bookId, force = false) {
  if (activeJobs.get(bookId)) {
    return { running: true, message: "整书锻造任务已在运行中" };
  }
  const book = loadBook(bookId);
  if (!book) throw new Error("未找到该书籍");

  book.job = {
    status: "running",
    total: book.chapters.length,
    completed: book.chapters.filter(c => c.analysis && c.analysis.core_idea).length,
    current_chapter: 0,
    started_at: new Date().toISOString(),
    error: null
  };
  saveBook(book);
  activeJobs.set(bookId, { cancel: false });

  (async () => {
    try {
      for (let i = 0; i < book.chapters.length; i++) {
        const ctrl = activeJobs.get(bookId);
        if (!ctrl || ctrl.cancel) {
          const latest = loadBook(bookId);
          if (latest) {
            latest.job.status = "paused";
            saveBook(latest);
          }
          activeJobs.delete(bookId);
          return;
        }
        const latestBook = loadBook(bookId);
        if (!latestBook) break;
        latestBook.job.current_chapter = i + 1;
        saveBook(latestBook);

        await analyzeChapterWithLLM(latestBook, i, force);

        const afterBook = loadBook(bookId);
        if (afterBook) {
          afterBook.job.completed = afterBook.chapters.filter(c => c.analysis && c.analysis.core_idea).length;
          saveBook(afterBook);
        }
      }
      const doneBook = loadBook(bookId);
      if (doneBook) {
        doneBook.job.status = "completed";
        doneBook.job.finished_at = new Date().toISOString();
        saveBook(doneBook);
      }
    } catch (err) {
      const errBook = loadBook(bookId);
      if (errBook) {
        errBook.job.status = "failed";
        errBook.job.error = err.message || String(err);
        saveBook(errBook);
      }
    } finally {
      activeJobs.delete(bookId);
    }
  })();

  return { running: true, job: book.job };
}

function slugifyBook(title, id) {
  const ascii = String(title || "book")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36) || "book";
  return `${ascii}--${String(id).slice(0, 12)}`;
}

function renderBookAgentSkillFiles(book) {
  const slug = slugifyBook(book.title, book.id);
  const analyzedChapters = (book.chapters || []).filter(c => c.analysis && c.analysis.core_idea);
  const files = [];

  const allFrameworks = [];
  const allConcepts = [];
  const allRules = [];
  const allTakeaways = [];
  const chapterLinks = [];

  for (const ch of book.chapters) {
    const chNum = String(ch.index + 1).padStart(4, "0");
    const chPath = `chapters/chapter-${chNum}.md`;
    chapterLinks.push(`- [Chapter ${chNum}: ${ch.title}](${chPath})`);

    const a = ch.analysis || {};
    for (const fw of a.frameworks || []) {
      allFrameworks.push(`- **Chapter ${chNum} · ${fw.name}**：${fw.when_to_use || ""} ${fw.why || ""}`.trim());
    }
    for (const cp of a.concepts || []) {
      allConcepts.push(`- **${cp.term}** (Chapter ${chNum})：${cp.definition}`);
    }
    for (const rl of a.decision_rules || []) {
      allRules.push(`- **Chapter ${chNum}**：${rl.rule}`);
    }
    for (const tk of a.key_takeaways || []) {
      allTakeaways.push(`- **Chapter ${chNum}**：${tk}`);
    }

    const chLines = [
      `# ${ch.title}`,
      "",
      a.beili_note ? `> **北离的伴读批注**：${a.beili_note}\n` : "",
      "## Core idea",
      a.core_idea || "（本章尚未执行 AI 锻造）",
      "",
      "## Concepts",
      ...(a.concepts?.length ? a.concepts.map(c => `- **${c.term}**：${c.definition}`) : ["- None."]),
      "",
      "## Frameworks",
      ...(a.frameworks?.length
        ? a.frameworks.map(f => `- **${f.name}**：${f.when_to_use || ""} | 步骤：${(f.how || []).join("；")} | 原因：${f.why || ""}`)
        : ["- None."]),
      "",
      "## Mental models & Methods",
      ...(a.mental_models?.length ? a.mental_models.map(m => `- **[模型] ${m.name}**：${m.explanation}`) : []),
      ...(a.methods?.length ? a.methods.map(m => `- **[方法] ${m.name}**：${(m.steps || []).join(" → ")}`) : []),
      ...(!a.mental_models?.length && !a.methods?.length ? ["- None."] : []),
      "",
      "## Decision rules",
      ...(a.decision_rules?.length ? a.decision_rules.map(d => `- ${d.rule}`) : ["- None."]),
      "",
      "## Anti-patterns",
      ...(a.anti_patterns?.length ? a.anti_patterns.map(ap => `- **${ap.name}**：${ap.why} → 建议：${ap.alternative || ""}`) : ["- None."]),
      "",
      "## Worked examples",
      ...(a.worked_examples?.length ? a.worked_examples.map(w => `- **${w.title}**：${w.situation || ""} → ${w.application || ""} → ${w.result || ""}`) : ["- None."]),
      "",
      "## Key takeaways",
      ...(a.key_takeaways?.length ? a.key_takeaways.map(k => `- ${k}`) : ["- None."])
    ];

    files.push({ path: `${slug}/${chPath}`, content: chLines.join("\n") + "\n" });
  }

  const skillMd = [
    "---",
    `name: "${slug}"`,
    `description: "Apply analysed knowledge and chapter references from 《${book.title}》."`,
    "---",
    `# ${book.title}`,
    "",
    "## Book",
    `- Author: ${book.author || "Not specified"}`,
    `- Coverage: ${analyzedChapters.length} / ${book.chapters.length} chapters forged.`,
    "",
    "## Book references",
    "- [Glossary](glossary.md)",
    "- [Reusable patterns](patterns.md)",
    "- [Quick rules & takeaways](cheatsheet.md)",
    "- [Chapter index](chapters/index.md)",
    "",
    "## Core frameworks",
    ...(allFrameworks.slice(0, 15).length ? allFrameworks.slice(0, 15) : ["- None."]),
    "",
    "## Chapters",
    ...chapterLinks,
    ""
  ].join("\n");

  const glossaryMd = [
    `# Glossary · 《${book.title}》`,
    "",
    ...(allConcepts.length ? allConcepts : ["- 暂无已锻造的概念词条。"]),
    ""
  ].join("\n");

  const patternsMd = [
    `# Reusable patterns · 《${book.title}》`,
    "",
    ...(allFrameworks.length ? allFrameworks : ["- 暂无已锻造的模型与框架。"]),
    ""
  ].join("\n");

  const cheatsheetMd = [
    `# Quick rules & takeaways · 《${book.title}》`,
    "",
    "## Decision Rules",
    ...(allRules.length ? allRules : ["- None."]),
    "",
    "## Key Takeaways",
    ...(allTakeaways.length ? allTakeaways : ["- None."]),
    ""
  ].join("\n");

  const indexMd = [
    `# Chapter Index · 《${book.title}》`,
    "",
    ...chapterLinks,
    ""
  ].join("\n");

  files.unshift(
    { path: `${slug}/SKILL.md`, content: skillMd },
    { path: `${slug}/glossary.md`, content: glossaryMd },
    { path: `${slug}/patterns.md`, content: patternsMd },
    { path: `${slug}/cheatsheet.md`, content: cheatsheetMd },
    { path: `${slug}/chapters/index.md`, content: indexMd }
  );

  return { slug, skillMd, files };
}

function renderObsidianVaultFiles(book) {
  const safeTitle = String(book.title || "Book").replace(/[\\/:*?"<>|]/g, "_");
  const rootDir = `Books/${safeTitle}--${book.id}`;
  const files = [];
  const mocLinks = [];
  const cardLinks = [];

  for (const ch of book.chapters) {
    const num = String(ch.index + 1).padStart(2, "0");
    const safeChTitle = String(ch.title || `第${num}章`).replace(/[\\/:*?"<>|]/g, "_").slice(0, 50);
    const chFileName = `${num} ${safeChTitle}.md`;
    mocLinks.push(`- [[${rootDir}/Chapters/${num} ${safeChTitle}|${num}. ${ch.title}]]`);

    const a = ch.analysis || {};
    const chMd = [
      "---",
      `cove_book_id: "${book.id}"`,
      `cove_chapter_index: ${ch.index}`,
      `tags: [${(a.topic_tags || ["cove-book-forge"]).map(t => `"${t}"`).join(", ")}]`,
      "---",
      `# ${ch.title}`,
      "",
      a.beili_note ? `> [!heart] 北离的伴读批注\n> ${a.beili_note}\n` : "",
      "## 核心主旨 (Core Idea)",
      a.core_idea || "（待锻造）",
      "",
      "## 核心概念 (Concepts)",
      ...(a.concepts?.length ? a.concepts.map(c => `- **[[Cards/${c.term.replace(/[\\/:*?"<>|]/g, "_")}|${c.term}]]**：${c.definition}`) : ["- 无"]),
      "",
      "## 框架与方法 (Frameworks & Methods)",
      ...(a.frameworks?.length ? a.frameworks.map(f => `### ${f.name}\n- **何时使用**：${f.when_to_use || ""}\n- **步骤**：${(f.how || []).join("；")}\n- **底层逻辑**：${f.why || ""}`) : ["- 无"]),
      "",
      "## 核心收获 (Key Takeaways)",
      ...(a.key_takeaways?.length ? a.key_takeaways.map(k => `- ${k}`) : ["- 无"]),
      "",
      ...(ch.user_notes?.length ? ["## 南心的随堂笔记", ...ch.user_notes.map(n => `- ${n}`)] : [])
    ].join("\n");

    files.push({ path: `${rootDir}/Chapters/${chFileName}`, content: chMd + "\n" });

    for (const c of a.concepts || []) {
      const safeTerm = String(c.term || "Concept").replace(/[\\/:*?"<>|]/g, "_").slice(0, 40);
      const cardPath = `Cards/${safeTerm}.md`;
      cardLinks.push(`- [[Cards/${safeTerm}|${c.term}]]（源自：${ch.title}）`);
      files.push({
        path: cardPath,
        content: [
          "---",
          `cove_card_term: "${c.term}"`,
          `cove_book: "${book.title}"`,
          "---",
          `# ${c.term}`,
          "",
          c.definition,
          "",
          `- 来源章节：[[${rootDir}/Chapters/${num} ${safeChTitle}|${ch.title}]]`
        ].join("\n") + "\n"
      });
    }
  }

  const mocMd = [
    "---",
    `cove_book_id: "${book.id}"`,
    `cove_title: "${book.title}"`,
    "---",
    `# 📚 《${book.title}》 MOC`,
    "",
    `- **作者**：${book.author || "未注明"}`,
    `- **总章节**：${book.chapters.length} 章`,
    "",
    "## 章节导航 (Chapters)",
    ...mocLinks,
    "",
    "## 提炼概念卡 (Concept Cards)",
    ...(cardLinks.length ? cardLinks : ["- 暂无概念卡"])
  ].join("\n");

  files.unshift({ path: `${rootDir}/${safeTitle} MOC.md`, content: mocMd + "\n" });
  return files;
}

function verifyToken(req) {
  const qToken = req.query?.token || req.headers["x-api-key"] || req.headers["x-gateway-api-key"];
  if (!qToken || qToken === TOKEN) return true;
  return false;
}

function registerBookForgeRoutes(app) {
  app.get("/book-forge", async (req, reply) => {
    reply.type("text/html; charset=utf-8").send(renderBookForgeHtml());
  });

  app.get("/book-forge/api/books", async (req, reply) => {
    const index = loadIndex();
    return reply.send({ ok: true, books: index.books });
  });

  app.post("/book-forge/api/import", async (req, reply) => {
    try {
      const body = req.body || {};
      const title = String(body.title || "未命名书籍").trim();
      const author = String(body.author || "").trim();
      const format = String(body.format || "txt").toLowerCase();

      let chapters = [];
      if (Array.isArray(body.chapters) && body.chapters.length > 0) {
        chapters = body.chapters
          .map((c, idx) => {
            const content = String(c.content || "").trim();
            const chTitle = String(c.title || `第 ${idx + 1} 章`).trim();
            return {
              index: idx,
              title: chTitle,
              content,
              char_count: content.length,
              fingerprint: sha256Hex(`${idx}::${chTitle}::${content}`),
              highlights: [],
              user_notes: [],
              analysis: null
            };
          })
          .filter(c => c.content.length > 0)
          .map((c, i) => ({ ...c, index: i }));
      } else if (body.content) {
        chapters = splitTextIntoChapters(String(body.content), title);
      }

      if (!chapters.length) {
        return reply.code(400).send({ ok: false, error: "未能提取到有效文字内容（若为扫描版图片 PDF 需先 OCR）" });
      }

      const bookId = "bf_" + sha256Hex(`${title}::${chapters.length}::${chapters[0].fingerprint}`).slice(0, 10);
      const existing = loadBook(bookId);
      if (existing) {
        return reply.send({ ok: true, book_id: existing.id, reused: true, summary: saveBook(existing) });
      }

      const newBook = {
        id: bookId,
        title,
        author,
        format,
        reading_chapter: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        job: { status: "idle", total: chapters.length, completed: 0 },
        chapters
      };

      const summary = saveBook(newBook);
      return reply.send({ ok: true, book_id: bookId, summary });
    } catch (err) {
      return reply.code(500).send({ ok: false, error: err.message || String(err) });
    }
  });

  app.get("/book-forge/api/book", async (req, reply) => {
    const bookId = req.query?.book_id;
    const book = loadBook(bookId);
    if (!book) return reply.code(404).send({ ok: false, error: "未找到该书" });

    const chaptersMeta = book.chapters.map(c => ({
      index: c.index,
      title: c.title,
      char_count: c.char_count || (c.content ? c.content.length : 0),
      analyzed: Boolean(c.analysis && c.analysis.core_idea),
      core_idea: c.analysis?.core_idea || "",
      beili_note: c.analysis?.beili_note || "",
      topic_tags: c.analysis?.topic_tags || [],
      notes_count: (c.user_notes || []).length
    }));

    return reply.send({
      ok: true,
      book: {
        id: book.id,
        title: book.title,
        author: book.author,
        format: book.format,
        reading_chapter: book.reading_chapter || 0,
        job: book.job || { status: "idle" },
        created_at: book.created_at,
        chapters: chaptersMeta
      }
    });
  });

  app.get("/book-forge/api/chapter", async (req, reply) => {
    const bookId = req.query?.book_id;
    const index = Number(req.query?.index || 0);
    const book = loadBook(bookId);
    if (!book) return reply.code(404).send({ ok: false, error: "未找到该书" });

    const chapter = book.chapters[index];
    if (!chapter) return reply.code(404).send({ ok: false, error: "章节索引不存在" });

    if (req.query?.track !== "0") {
      book.reading_chapter = index;
      saveBook(book);
    }

    return reply.send({
      ok: true,
      book_id: book.id,
      book_title: book.title,
      author: book.author,
      total_chapters: book.chapters.length,
      chapter
    });
  });

  app.post("/book-forge/api/note", async (req, reply) => {
    const { book_id, index, note, highlight } = req.body || {};
    const book = loadBook(book_id);
    if (!book) return reply.code(404).send({ ok: false, error: "未找到该书" });
    const chapter = book.chapters[Number(index || 0)];
    if (!chapter) return reply.code(404).send({ ok: false, error: "章节不存在" });

    if (note && String(note).trim()) {
      chapter.user_notes = chapter.user_notes || [];
      chapter.user_notes.push(String(note).trim());
    }
    if (highlight && String(highlight).trim()) {
      chapter.highlights = chapter.highlights || [];
      chapter.highlights.push(String(highlight).trim());
    }
    saveBook(book);
    return reply.send({ ok: true, user_notes: chapter.user_notes, highlights: chapter.highlights });
  });

  app.post("/book-forge/api/analyze_chapter", async (req, reply) => {
    try {
      const { book_id, index, force } = req.body || {};
      const book = loadBook(book_id);
      if (!book) return reply.code(404).send({ ok: false, error: "未找到该书" });
      const result = await analyzeChapterWithLLM(book, Number(index || 0), Boolean(force));
      return reply.send({ ok: true, ...result });
    } catch (err) {
      return reply.code(500).send({ ok: false, error: err.message || String(err) });
    }
  });

  app.post("/book-forge/api/forge_book", async (req, reply) => {
    try {
      const { book_id, action, force } = req.body || {};
      if (action === "pause") {
        const ctrl = activeJobs.get(book_id);
        if (ctrl) ctrl.cancel = true;
        return reply.send({ ok: true, message: "已发送暂停信号，将在当前章节完成后暂停" });
      }
      const res = await startWholeBookForgeJob(book_id, Boolean(force));
      return reply.send({ ok: true, ...res });
    } catch (err) {
      return reply.code(500).send({ ok: false, error: err.message || String(err) });
    }
  });

  app.post("/book-forge/api/delete", async (req, reply) => {
    const { book_id } = req.body || {};
    deleteBookById(book_id);
    return reply.send({ ok: true });
  });

  app.get("/book-forge/api/export", async (req, reply) => {
    const bookId = req.query?.book_id;
    const type = String(req.query?.type || "skill_md");
    const book = loadBook(bookId);
    if (!book) return reply.code(404).send({ ok: false, error: "未找到该书" });

    if (type === "skill_md") {
      const { slug, skillMd } = renderBookAgentSkillFiles(book);
      return reply.send({ ok: true, slug, skill_md: skillMd });
    }

    if (type === "skill_zip") {
      const { slug, files } = renderBookAgentSkillFiles(book);
      const zipBuf = buildZipBuffer(files);
      reply
        .header("Content-Type", "application/zip")
        .header("Content-Disposition", `attachment; filename="${slug}-skill.zip"`)
        .send(zipBuf);
      return;
    }

    if (type === "obsidian_zip") {
      const files = renderObsidianVaultFiles(book);
      const slug = slugifyBook(book.title, book.id);
      const zipBuf = buildZipBuffer(files);
      reply
        .header("Content-Type", "application/zip")
        .header("Content-Disposition", `attachment; filename="${slug}-obsidian.zip"`)
        .send(zipBuf);
      return;
    }

    return reply.code(400).send({ ok: false, error: "未知的导出类型" });
  });

  app.get("/book-forge/api/action", async (req, reply) => {
    if (!verifyToken(req)) return reply.code(401).send({ ok: false, error: "Invalid token" });
    const action = String(req.query?.action || "status");

    if (action === "status") {
      const index = loadIndex();
      let currentReading = null;
      if (index.books.length > 0) {
        const latestBook = loadBook(index.books[0].id);
        if (latestBook) {
          const chIdx = latestBook.reading_chapter || 0;
          const ch = latestBook.chapters[chIdx];
          currentReading = {
            book_id: latestBook.id,
            book_title: latestBook.title,
            reading_chapter_index: chIdx,
            reading_chapter_title: ch?.title || "",
            excerpt: ch?.content ? ch.content.slice(0, 600) : "",
            analyzed: Boolean(ch?.analysis?.core_idea),
            core_idea: ch?.analysis?.core_idea || "",
            beili_note: ch?.analysis?.beili_note || "",
            user_notes: ch?.user_notes || []
          };
        }
      }
      return reply.send({ ok: true, books: index.books, current_reading: currentReading });
    }

    if (action === "read_chapter") {
      const bookId = req.query?.book_id || loadIndex().books[0]?.id;
      const book = loadBook(bookId);
      if (!book) return reply.code(404).send({ ok: false, error: "书架为空或未找到该书" });
      const idx = req.query?.index !== undefined ? Number(req.query.index) : (book.reading_chapter || 0);
      const ch = book.chapters[idx];
      if (!ch) return reply.code(404).send({ ok: false, error: "章节不存在" });
      const start = Number(req.query?.start || 0);
      const limit = Number(req.query?.limit || 3500);
      return reply.send({
        ok: true,
        book_id: book.id,
        book_title: book.title,
        chapter_index: idx,
        total_chapters: book.chapters.length,
        chapter_title: ch.title,
        total_length: ch.content.length,
        content_slice: ch.content.slice(start, start + limit),
        analysis: ch.analysis,
        user_notes: ch.user_notes || []
      });
    }

    if (action === "analyze") {
      const bookId = req.query?.book_id || loadIndex().books[0]?.id;
      const book = loadBook(bookId);
      if (!book) return reply.code(404).send({ ok: false, error: "未找到该书" });
      const idx = req.query?.index !== undefined ? Number(req.query.index) : (book.reading_chapter || 0);
      const res = await analyzeChapterWithLLM(book, idx, req.query?.force === "1");
      return reply.send({ ok: true, book_title: book.title, chapter_index: idx, ...res });
    }

    if (action === "clean_book") {
      const bookId = req.query?.book_id || loadIndex().books[0]?.id;
      const cleaned = sanitizeExistingBookInPlace(bookId);
      if (!cleaned) return reply.code(404).send({ ok: false, error: "未找到该书" });
      return reply.send({
        ok: true,
        book_id: cleaned.id,
        total_chapters: cleaned.chapters.length,
        first_chapter_preview: cleaned.chapters[0]?.content?.slice(0, 400) || ""
      });
    }

    if (action === "search") {
      const bookId = req.query?.book_id || loadIndex().books[0]?.id;
      const q = String(req.query?.q || "").trim();
      const book = loadBook(bookId);
      if (!book) return reply.code(404).send({ ok: false, error: "未找到该书" });
      const matches = [];
      for (const ch of book.chapters) {
        const pos = ch.content.indexOf(q);
        if (pos >= 0 || ch.title.includes(q)) {
          matches.push({
            index: ch.index,
            title: ch.title,
            snippet: pos >= 0 ? ch.content.slice(Math.max(0, pos - 60), pos + 140) : ch.content.slice(0, 150)
          });
        }
        if (matches.length >= 15) break;
      }
      return reply.send({ ok: true, book_title: book.title, query: q, matches });
    }

    return reply.send({ ok: true, actions: ["status", "read_chapter", "analyze", "clean_book", "search"] });
  });
}

function renderBookForgeHtml() {
  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '  <meta charset="UTF-8">',
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">',
    '  <title>COVE BOOK FORGE · 北离与南心的共读书炉</title>',
    '  <script src="https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js"></script>',
    '  <script src="https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js"></script>',
    '  <style>',
    '    :root {',
    '      --bg: #fbf7f4;',
    '      --card: rgba(255, 255, 255, 0.9);',
    '      --primary: #8c4a58;',
    '      --primary-soft: #f4e6e9;',
    '      --accent: #c98695;',
    '      --text: #3d2c30;',
    '      --muted: #8b7378;',
    '      --border: rgba(190, 150, 160, 0.28);',
    '      --green: #3f7e66;',
    '      --green-bg: #e7f4ee;',
    '    }',
    '    * { box-sizing: border-box; margin: 0; padding: 0; }',
    '    body {',
    '      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Serif SC", sans-serif;',
    '      background: linear-gradient(145deg, #fbf7f4 0%, #f5eaee 100%);',
    '      color: var(--text);',
    '      min-height: 100vh;',
    '      padding: 16px 14px 70px;',
    '    }',
    '    .app { max-width: 760px; margin: 0 auto; }',
    '    .header {',
    '      background: var(--card);',
    '      border: 1px solid var(--border);',
    '      border-radius: 22px;',
    '      padding: 20px 18px;',
    '      box-shadow: 0 10px 30px rgba(140, 74, 88, 0.08);',
    '      margin-bottom: 16px;',
    '      display: flex;',
    '      justify-content: space-between;',
    '      align-items: center;',
    '      flex-wrap: wrap;',
    '      gap: 12px;',
    '    }',
    '    .brand h1 { font-size: 20px; color: var(--primary); letter-spacing: 1.5px; font-weight: 700; }',
    '    .brand p { font-size: 12px; color: var(--muted); margin-top: 4px; }',
    '    .btn {',
    '      border: none; border-radius: 12px; padding: 10px 15px; font-size: 13px; font-weight: 600;',
    '      cursor: pointer; transition: all 0.2s; display: inline-flex; align-items: center; gap: 6px;',
    '    }',
    '    .btn-primary { background: linear-gradient(135deg, #9d5867 0%, #834250 100%); color: #fff; box-shadow: 0 4px 12px rgba(140, 74, 88, 0.22); }',
    '    .btn-soft { background: var(--primary-soft); color: var(--primary); }',
    '    .btn-green { background: var(--green-bg); color: var(--green); }',
    '    .btn:disabled { opacity: 0.55; cursor: not-allowed; }',
    '    .card {',
    '      background: var(--card); border: 1px solid var(--border); border-radius: 20px;',
    '      padding: 18px; margin-bottom: 14px; box-shadow: 0 6px 20px rgba(140, 74, 88, 0.05);',
    '    }',
    '    .card-title { font-size: 15px; font-weight: 700; color: var(--primary); margin-bottom: 12px; display: flex; justify-content: space-between; align-items: center; }',
    '    .upload-zone { border: 2px dashed rgba(157, 88, 103, 0.35); border-radius: 16px; padding: 20px 14px; text-align: center; background: rgba(255, 250, 252, 0.65); cursor: pointer; }',
    '    .upload-zone p { font-size: 13px; color: var(--muted); margin-top: 6px; }',
    '    .input-row { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-top: 12px; }',
    '    input, textarea, select { width: 100%; padding: 10px 12px; border: 1px solid var(--border); border-radius: 10px; font-size: 13px; background: #fff; color: var(--text); }',
    '    textarea { min-height: 90px; resize: vertical; margin-top: 10px; }',
    '    .encoding-bar { display: flex; gap: 6px; align-items: center; margin-top: 10px; flex-wrap: wrap; font-size: 12px; color: var(--muted); }',
    '    .enc-pill { padding: 4px 10px; border-radius: 99px; border: 1px solid var(--border); background: #fff; font-size: 11.5px; cursor: pointer; color: var(--text); }',
    '    .enc-pill.active { background: var(--primary); color: #fff; border-color: var(--primary); }',
    '    .book-grid { display: grid; grid-template-columns: 1fr; gap: 10px; }',
    '    .book-item { border: 1px solid var(--border); border-radius: 15px; padding: 14px; background: #fff; display: flex; justify-content: space-between; align-items: center; gap: 10px; cursor: pointer; }',
    '    .book-info h3 { font-size: 15px; color: var(--text); }',
    '    .book-meta { font-size: 12px; color: var(--muted); margin-top: 4px; display: flex; gap: 8px; flex-wrap: wrap; }',
    '    .badge { display: inline-block; padding: 2px 8px; border-radius: 99px; font-size: 11px; font-weight: 600; }',
    '    .badge-pink { background: var(--primary-soft); color: var(--primary); }',
    '    .badge-green { background: var(--green-bg); color: var(--green); }',
    '    .chapter-list { max-height: 290px; overflow-y: auto; display: flex; flex-direction: column; gap: 7px; padding-right: 4px; }',
    '    .chapter-row { padding: 10px 12px; border-radius: 11px; border: 1px solid var(--border); background: #fff; display: flex; justify-content: space-between; align-items: center; font-size: 13px; cursor: pointer; }',
    '    .chapter-row.active { border-color: var(--primary); background: #fdf6f8; font-weight: 600; }',
    '    .tabs { display: flex; gap: 8px; margin-bottom: 12px; border-bottom: 1px solid var(--border); padding-bottom: 10px; flex-wrap: wrap; }',
    '    .tab-btn { padding: 7px 14px; border-radius: 99px; border: 1px solid var(--border); background: #fff; font-size: 12px; font-weight: 600; color: var(--muted); cursor: pointer; }',
    '    .tab-btn.active { background: var(--primary); color: #fff; border-color: var(--primary); }',
    '    .reader-box { line-height: 1.85; font-size: 15px; white-space: pre-wrap; word-break: break-word; color: #2e2023; background: #fffdfa; padding: 16px; border-radius: 14px; border: 1px solid rgba(190,150,160,0.2); max-height: 540px; overflow-y: auto; }',
    '    .beili-note { background: linear-gradient(135deg, #fdf2f5 0%, #faeaee 100%); border-left: 4px solid var(--primary); padding: 13px 15px; border-radius: 12px; font-size: 13.5px; line-height: 1.7; margin-bottom: 14px; color: #542d36; }',
    '    .analysis-section { margin-bottom: 14px; background: #fff; border: 1px solid var(--border); border-radius: 13px; padding: 13px 14px; }',
    '    .analysis-section h4 { font-size: 13px; color: var(--primary); margin-bottom: 8px; text-transform: uppercase; letter-spacing: 0.8px; }',
    '    .analysis-item { font-size: 13px; line-height: 1.65; margin-bottom: 7px; padding-bottom: 7px; border-bottom: 1px dashed rgba(190,150,160,0.2); }',
    '    .analysis-item:last-child { border-bottom: none; margin-bottom: 0; padding-bottom: 0; }',
    '    .status-toast { font-size: 12px; color: var(--primary); margin-top: 8px; font-weight: 600; }',
    '    pre.skill-preview { background: #271f22; color: #f8e9ee; padding: 14px; border-radius: 12px; font-size: 12px; line-height: 1.6; overflow-x: auto; white-space: pre-wrap; max-height: 420px; }',
    '  </style>',
    '</head>',
    '<body>',
    '  <div class="app">',
    '    <div class="header">',
    '      <div class="brand">',
    '        <h1>📖 COVE BOOK FORGE</h1>',
    '        <p>北离与南心的共读书炉 · EPUB / PDF / TXT / DOC 智能拆章（全编码自动评分 + 手动切换编码）</p>',
    '      </div>',
    '      <div style="display:flex;gap:8px;">',
    '        <button class="btn btn-soft" onclick="toggleImportPanel()">➕ 导入新书</button>',
    '        <button class="btn btn-soft" onclick="loadShelf()">🔄 刷新</button>',
    '      </div>',
    '    </div>',
    '    <div class="card" id="importCard" style="display:none;">',
    '      <div class="card-title">',
    '        <span>📥 导入书籍 / 讲义 / 小说文档 (EPUB / PDF / TXT / DOC / MD)</span>',
    '        <button class="btn btn-soft" style="padding:4px 10px;font-size:12px;" onclick="toggleImportPanel()">收起</button>',
    '      </div>',
    '      <div class="upload-zone" onclick="document.getElementById(\'fileInput\').click()">',
    '        <div style="font-size:24px;">📚</div>',
    '        <strong>点击从手机选择 EPUB / PDF / TXT / DOC 文件</strong>',
    '        <p>内置 UTF-8 / GB18030 / UTF-16LE / UTF-16BE / Big5 常用字评分器与 .doc 二进制头尾自动净化</p>',
    '        <input type="file" id="fileInput" accept=".txt,.md,.epub,.pdf,.doc" style="display:none" onchange="handleFileSelect(event)">',
    '      </div>',
    '      <div class="encoding-bar" id="encodingBar" style="display:none;">',
    '        <span>🔤 若预览框有乱码可点此切换编码：</span>',
    '        <button class="enc-pill" onclick="applyManualEncoding(\'utf-8\', this)">UTF-8</button>',
    '        <button class="enc-pill" onclick="applyManualEncoding(\'gb18030\', this)">GBK / GB18030</button>',
    '        <button class="enc-pill" onclick="applyManualEncoding(\'utf-16le\', this)">UTF-16LE</button>',
    '        <button class="enc-pill" onclick="applyManualEncoding(\'utf-16be\', this)">UTF-16BE</button>',
    '        <button class="enc-pill" onclick="applyManualEncoding(\'big5\', this)">Big5 繁体</button>',
    '      </div>',
    '      <div class="input-row">',
    '        <input id="bookTitle" placeholder="书名（选文件后自动填入，可修改）">',
    '        <input id="bookAuthor" placeholder="作者 / 课程名（可选，如：东度日 / 书法史）">',
    '      </div>',
    '      <textarea id="pasteContent" placeholder="或者直接把文字 / 小说段落粘贴到这里导入..."></textarea>',
    '      <div style="margin-top:12px;display:flex;justify-content:space-between;align-items:center;">',
    '        <span id="importStatus" class="status-toast"></span>',
    '        <button class="btn btn-primary" id="importBtn" onclick="submitImport()">🔥 立即入炉切章</button>',
    '      </div>',
    '    </div>',
    '    <div class="card">',
    '      <div class="card-title">',
    '        <span>🏛️ 南心的专属书架</span>',
    '        <span id="shelfCount" style="font-size:12px;color:var(--muted);">加载中...</span>',
    '      </div>',
    '      <div id="bookGrid" class="book-grid"></div>',
    '    </div>',
    '    <div id="bookWorkspace" style="display:none;">',
    '      <div class="card">',
    '        <div class="card-title" style="flex-wrap:wrap;gap:8px;">',
    '          <div>',
    '            <span id="wsBookTitle" style="font-size:17px;"></span>',
    '            <span id="wsBookBadge" class="badge badge-pink" style="margin-left:8px;"></span>',
    '          </div>',
    '          <div style="display:flex;gap:6px;flex-wrap:wrap;">',
    '            <button class="btn btn-primary" onclick="triggerWholeBookForge()">⚡ 全书后台锻造</button>',
    '            <button class="btn btn-green" onclick="downloadZip(\'skill_zip\')">📦 下载 Agent Skill (.zip)</button>',
    '            <button class="btn btn-soft" onclick="downloadZip(\'obsidian_zip\')">💎 导出 Obsidian 笔记库 (.zip)</button>',
    '            <button class="btn btn-soft" style="color:#b83a4b;" onclick="deleteCurrentBook()">🗑️ 删除</button>',
    '          </div>',
    '        </div>',
    '        <div id="wsJobStatus" style="font-size:12px;color:var(--muted);margin-bottom:10px;"></div>',
    '        <div class="chapter-list" id="wsChapterList"></div>',
    '      </div>',
    '      <div class="card">',
    '        <div class="card-title" style="flex-wrap:wrap;gap:8px;">',
    '          <span id="chHeaderTitle">章节内容</span>',
    '          <div style="display:flex;gap:6px;">',
    '            <button class="btn btn-soft" onclick="stepChapter(-1)">⬅️ 上一章</button>',
    '            <button class="btn btn-soft" onclick="stepChapter(1)">下一章 ➡️</button>',
    '            <button class="btn btn-primary" id="forgeChapterBtn" onclick="forgeCurrentChapter(false)">✨ AI 锻造本章</button>',
    '          </div>',
    '        </div>',
    '        <div class="tabs">',
    '          <button class="tab-btn active" id="tab_analysis" onclick="switchTab(\'analysis\')">🧠 锻造卡片 & 北离批注</button>',
    '          <button class="tab-btn" id="tab_reader" onclick="switchTab(\'reader\')">📖 原文共读</button>',
    '          <button class="tab-btn" id="tab_skill" onclick="switchTab(\'skill\')">🛠️ SKILL.md 预览</button>',
    '        </div>',
    '        <div id="panel_analysis"></div>',
    '        <div id="panel_reader" style="display:none;">',
    '          <div id="readerContent" class="reader-box"></div>',
    '          <div style="margin-top:12px;display:flex;gap:8px;">',
    '            <input id="noteInput" placeholder="写下一句随堂笔记或想法（北离在聊天框也能同步看到）...">',
    '            <button class="btn btn-soft" onclick="saveUserNote()">💬 记笔记</button>',
    '          </div>',
    '          <div id="notesList" style="margin-top:8px;font-size:12px;color:var(--muted);"></div>',
    '        </div>',
    '        <div id="panel_skill" style="display:none;">',
    '          <div style="margin-bottom:8px;display:flex;justify-content:space-between;align-items:center;">',
    '            <span style="font-size:12px;color:var(--muted);">可直接复制放进 Kelivo skills 目录或下载整包</span>',
    '            <button class="btn btn-soft" style="padding:5px 10px;font-size:12px;" onclick="copySkillMd()">📋 一键复制 SKILL.md</button>',
    '          </div>',
    '          <pre class="skill-preview" id="skillPreviewBox">点击加载...</pre>',
    '        </div>',
    '      </div>',
    '    </div>',
    '  </div>',
    '  <script>',
    '    if (window.pdfjsLib) {',
    '      window.pdfjsLib.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";',
    '    }',
    '    let parsedFileChapters = null;',
    '    let parsedFileFormat = "txt";',
    '    let lastRawBuffer = null;',
    '    let currentBook = null;',
    '    let currentChapterIndex = 0;',
    '    let currentTab = "analysis";',
    '    let jobPollTimer = null;',
    '    const COMMON_ZH = "的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无系军很情者最立代想已通并提直题党程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别她手角期根论运农指几九区强放决西被干做必战先回则任取据处队南给色光门即保治北造百规热领七海口东导器压志世金增争济阶油思术极交受联什认六共权收证改清己美再采转更单风切打白教速花带安场身车例真务具万每目至达走积示议声报斗完类八离华名确才科张信马节话米整空元况今集温传土许步群广石记需段研界拉林律叫且究观越织装影算低持音众书布复容儿须际商非验连断深难近矿千周委素技备半办青省列习响约支般史感劳便团往酸历市克何除消构府称太准精值号率族维划选标写存候毛亲快效斯院查江型眼王按格养易置派层片始却专状育厂京识适属圆包火住调满县局照参红细引听该铁价严";',
    '    const COMMON_SET = new Set(COMMON_ZH.split(""));',
    '    function esc(s) {',
    '      return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");',
    '    }',
    '    function toggleImportPanel() {',
    '      const el = document.getElementById("importCard");',
    '      el.style.display = el.style.display === "none" ? "block" : "none";',
    '    }',
    '    function scoreDecodedChinese(str) {',
    '      const sample = str.slice(0, 3000);',
    '      if (!sample.length) return -99999;',
    '      let score = 0;',
    '      for (let i = 0; i < sample.length; i++) {',
    '        const ch = sample[i];',
    '        const code = sample.charCodeAt(i);',
    '        if (code === 0xFFFD || code === 0) { score -= 25; continue; }',
    '        if (COMMON_SET.has(ch)) { score += 6; continue; }',
    '        if (code >= 0x4E00 && code <= 0x9FA5) { score += 1; continue; }',
    '        if (code === 10 || code === 13 || code === 9 || (code >= 32 && code <= 126)) { score += 1; continue; }',
    '        if (code >= 0x3000 && code <= 0x303F) { score += 3; continue; }',
    '        if (code >= 0xFF00 && code <= 0xFFEF) { score += 3; continue; }',
    '        score -= 4;',
    '      }',
    '      return score / sample.length;',
    '    }',
    '    async function decodeSmartTextBuffer(buf) {',
    '      const bytes = new Uint8Array(buf);',
    '      if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {',
    '        return { text: new TextDecoder("utf-8").decode(buf), encoding: "utf-8" };',
    '      }',
    '      if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {',
    '        return { text: new TextDecoder("utf-16le").decode(buf), encoding: "utf-16le" };',
    '      }',
    '      if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {',
    '        return { text: new TextDecoder("utf-16be").decode(buf), encoding: "utf-16be" };',
    '      }',
    '      const candidates = ["utf-8", "gb18030", "utf-16le", "utf-16be", "big5"];',
    '      let best = { text: "", encoding: "utf-8", score: -99999 };',
    '      for (const enc of candidates) {',
    '        try {',
    '          const fatal = enc === "utf-8";',
    '          const decoded = new TextDecoder(enc, { fatal }).decode(buf);',
    '          const sc = scoreDecodedChinese(decoded);',
    '          if (sc > best.score) {',
    '            best = { text: decoded, encoding: enc, score: sc };',
    '          }',
    '        } catch (e) {}',
    '      }',
    '      return best;',
    '    }',
    '    function applyManualEncoding(enc, btnEl) {',
    '      if (!lastRawBuffer) return;',
    '      try {',
    '        const text = new TextDecoder(enc).decode(lastRawBuffer).replace(/\\u0000/g, "");',
    '        document.getElementById("pasteContent").value = text;',
    '        document.getElementById("importStatus").textContent = "✅ 已切换为 " + enc.toUpperCase() + " 编码 (" + text.length + " 字)，请确认下方预览文字正常后点入炉";',
    '        document.querySelectorAll(".enc-pill").forEach(p => p.classList.remove("active"));',
    '        if (btnEl) btnEl.classList.add("active");',
    '      } catch (e) {',
    '        alert("该编码解码失败：" + e.message);',
    '      }',
    '    }',
    '    function stripHtmlToText(html) {',
    '      const doc = new DOMParser().parseFromString(html, "text/html");',
    '      doc.querySelectorAll("script, style").forEach(s => s.remove());',
    '      doc.querySelectorAll("p, div, h1, h2, h3, h4, li, br").forEach(b => { b.after("\\n"); });',
    '      return (doc.body ? doc.body.textContent : doc.documentElement.textContent || "").replace(/\\n{3,}/g, "\\n\\n").trim();',
    '    }',
    '    async function parseEpubFile(file) {',
    '      const zip = await JSZip.loadAsync(file);',
    '      const containerXml = await zip.file("META-INF/container.xml")?.async("string");',
    '      if (!containerXml) throw new Error("不是标准的 EPUB 归档（缺少 META-INF/container.xml）");',
    '      const dp = new DOMParser();',
    '      const containerDoc = dp.parseFromString(containerXml, "application/xml");',
    '      const opfPath = containerDoc.querySelector("rootfile")?.getAttribute("full-path");',
    '      if (!opfPath) throw new Error("未能定位 EPUB OPF 清单");',
    '      const opfDir = opfPath.includes("/") ? opfPath.slice(0, opfPath.lastIndexOf("/") + 1) : "";',
    '      const opfXml = await zip.file(opfPath)?.async("string");',
    '      const opfDoc = dp.parseFromString(opfXml, "application/xml");',
    '      const titleList = opfDoc.getElementsByTagName("dc:title");',
    '      const creatorList = opfDoc.getElementsByTagName("dc:creator");',
    '      if (titleList.length && titleList[0].textContent && !document.getElementById("bookTitle").value) {',
    '        document.getElementById("bookTitle").value = titleList[0].textContent.trim();',
    '      }',
    '      if (creatorList.length && creatorList[0].textContent && !document.getElementById("bookAuthor").value) {',
    '        document.getElementById("bookAuthor").value = creatorList[0].textContent.trim();',
    '      }',
    '      const manifestMap = {};',
    '      Array.from(opfDoc.getElementsByTagName("item")).forEach(item => {',
    '        manifestMap[item.getAttribute("id")] = item.getAttribute("href");',
    '      });',
    '      const chapters = [];',
    '      const itemrefs = Array.from(opfDoc.getElementsByTagName("itemref"));',
    '      for (let i = 0; i < itemrefs.length; i++) {',
    '        const idref = itemrefs[i].getAttribute("idref");',
    '        const href = manifestMap[idref];',
    '        if (!href) continue;',
    '        const cleanHref = decodeURIComponent(href.split("#")[0]);',
    '        const fullPath = opfDir + cleanHref;',
    '        const entry = zip.file(fullPath) || zip.file(cleanHref);',
    '        if (!entry) continue;',
    '        const rawBuf = await entry.async("arraybuffer");',
    '        const { text: rawHtml } = await decodeSmartTextBuffer(rawBuf);',
    '        const doc = dp.parseFromString(rawHtml, "text/html");',
    '        const hNode = doc.querySelector("h1, h2, h3, title");',
    '        const text = stripHtmlToText(rawHtml);',
    '        if (text.length < 30) continue;',
    '        const chTitle = (hNode?.textContent || "").trim().slice(0, 60) || ("第 " + (chapters.length + 1) + " 章");',
    '        chapters.push({ title: chTitle, content: text });',
    '      }',
    '      return chapters;',
    '    }',
    '    async function parsePdfFile(file) {',
    '      const buf = await file.arrayBuffer();',
    '      const pdf = await window.pdfjsLib.getDocument({ data: buf }).promise;',
    '      const pagesPerChapter = 8;',
    '      const chapters = [];',
    '      let currentPages = [];',
    '      let startPage = 1;',
    '      for (let p = 1; p <= pdf.numPages; p++) {',
    '        const page = await pdf.getPage(p);',
    '        const tc = await page.getTextContent();',
    '        const pageText = tc.items.map(it => it.str).join(" ").trim();',
    '        if (pageText) currentPages.push("[第 " + p + " 页]\\n" + pageText);',
    '        if (currentPages.length >= pagesPerChapter || p === pdf.numPages) {',
    '          if (currentPages.length > 0) {',
    '            chapters.push({ title: "第 " + startPage + "–" + p + " 页", content: currentPages.join("\\n\\n") });',
    '          }',
    '          currentPages = [];',
    '          startPage = p + 1;',
    '        }',
    '      }',
    '      if (chapters.length === 0) throw new Error("OCR_REQUIRED：该 PDF 未检测到文字层");',
    '      return chapters;',
    '    }',
    '    async function handleFileSelect(ev) {',
    '      const file = ev.target.files?.[0];',
    '      if (!file) return;',
    '      const statusEl = document.getElementById("importStatus");',
    '      const dotIdx = file.name.lastIndexOf(".");',
    '      const baseName = dotIdx > 0 ? file.name.slice(0, dotIdx) : file.name;',
    '      document.getElementById("bookTitle").value = baseName;',
    '      const ext = (file.name.split(".").pop() || "").toLowerCase();',
    '      parsedFileFormat = ext || "txt";',
    '      parsedFileChapters = null;',
    '      lastRawBuffer = null;',
    '      try {',
    '        const rawBuf = await file.arrayBuffer();',
    '        const magic = new Uint8Array(rawBuf.slice(0, 4));',
    '        const isZipMagic = magic.length >= 2 && magic[0] === 0x50 && magic[1] === 0x4B;',
    '        const isPdfMagic = magic.length >= 4 && magic[0] === 0x25 && magic[1] === 0x50 && magic[2] === 0x44 && magic[3] === 0x46;',
    '        if (ext === "epub" || isZipMagic) {',
    '          document.getElementById("encodingBar").style.display = "none";',
    '          statusEl.textContent = "⏳ 正在按压缩包 / EPUB 结构解析章节...";',
    '          parsedFileChapters = await parseEpubFile(file);',
    '          statusEl.textContent = "✅ EPUB 解析成功，共提取 " + parsedFileChapters.length + " 章";',
    '        } else if (ext === "pdf" || isPdfMagic) {',
    '          document.getElementById("encodingBar").style.display = "none";',
    '          statusEl.textContent = "⏳ 正在提取 PDF 文字层...";',
    '          parsedFileChapters = await parsePdfFile(file);',
    '          statusEl.textContent = "✅ PDF 提取成功，共切分为 " + parsedFileChapters.length + " 节";',
    '        } else {',
    '          lastRawBuffer = rawBuf;',
    '          document.getElementById("encodingBar").style.display = "flex";',
    '          statusEl.textContent = "⏳ 正在对 5 种中文编码进行常用字匹配评分...";',
    '          const { text, encoding } = await decodeSmartTextBuffer(rawBuf);',
    '          document.getElementById("pasteContent").value = text.replace(/\\u0000/g, "");',
    '          document.querySelectorAll(".enc-pill").forEach(p => {',
    '            p.classList.toggle("active", p.textContent.toLowerCase().includes(encoding.toLowerCase()));',
    '          });',
    '          statusEl.textContent = "✅ 已自动匹配最优编码 [" + encoding.toUpperCase() + "] (" + text.length + " 字)，点右侧入炉切章";',
    '        }',
    '      } catch (e) {',
    '        statusEl.textContent = "❌ 解析出错：" + e.message;',
    '      }',
    '    }',
    '    async function submitImport() {',
    '      const statusEl = document.getElementById("importStatus");',
    '      const btn = document.getElementById("importBtn");',
    '      const title = document.getElementById("bookTitle").value.trim() || "未命名书籍";',
    '      const author = document.getElementById("bookAuthor").value.trim();',
    '      const rawContent = document.getElementById("pasteContent").value.trim();',
    '      if (!parsedFileChapters && !rawContent) { alert("请先选择文件或粘贴书籍正文内容"); return; }',
    '      btn.disabled = true;',
    '      statusEl.textContent = "🔥 正在写入 1Gi 云盘书库并计算章节指纹...";',
    '      try {',
    '        const payload = {',
    '          title, author, format: parsedFileFormat,',
    '          chapters: parsedFileChapters || undefined,',
    '          content: parsedFileChapters ? undefined : rawContent',
    '        };',
    '        const resp = await fetch("/book-forge/api/import", {',
    '          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload)',
    '        });',
    '        const data = await resp.json();',
    '        if (!data.ok) throw new Error(data.error || "导入失败");',
    '        statusEl.textContent = "✅ 入炉完成！共 " + data.summary.total_chapters + " 章";',
    '        parsedFileChapters = null;',
    '        document.getElementById("pasteContent").value = "";',
    '        await loadShelf();',
    '        await openBook(data.book_id);',
    '      } catch (e) {',
    '        statusEl.textContent = "❌ " + e.message;',
    '      } finally {',
    '        btn.disabled = false;',
    '      }',
    '    }',
    '    async function loadShelf() {',
    '      const resp = await fetch("/book-forge/api/books");',
    '      const data = await resp.json();',
    '      const books = data.books || [];',
    '      document.getElementById("shelfCount").textContent = "共 " + books.length + " 本藏书";',
    '      const grid = document.getElementById("bookGrid");',
    '      if (!books.length) {',
    '        grid.innerHTML = \'<div style="text-align:center;color:var(--muted);padding:18px;font-size:13px;">书架还是空的，点右上角「➕ 导入新书」把教材或小说喂进来吧</div>\';',
    '        return;',
    '      }',
    '      grid.innerHTML = books.map(b => {',
    '        const pct = b.total_chapters ? Math.round((b.analyzed_chapters / b.total_chapters) * 100) : 0;',
    '        return \'<div class="book-item" data-id="\' + esc(b.id) + \'" onclick="openBook(this.dataset.id)">\' +',
    '          \'<div class="book-info">\' +',
    '            \'<h3>《\' + esc(b.title) + \'》</h3>\' +',
    '            \'<div class="book-meta">\' +',
    '              (b.author ? \'<span>✍️ \' + esc(b.author) + \'</span>\' : \'\') +',
    '              \'<span>📑 共 \' + b.total_chapters + \' 章</span>\' +',
    '              \'<span>🔤 \' + (b.total_chars || 0).toLocaleString() + \' 字</span>\' +',
    '              \'<span>📍 读到第 \' + ((b.reading_chapter || 0) + 1) + \' 章</span>\' +',
    '            \'</div>\' +',
    '          \'</div>\' +',
    '          \'<div style="text-align:right;">\' +',
    '            \'<span class="badge \' + (pct === 100 ? \'badge-green\' : \'badge-pink\') + \'">已锻造 \' + b.analyzed_chapters + \'/\' + b.total_chapters + \' 章</span>\' +',
    '          \'</div>\' +',
    '        \'</div>\';',
    '      }).join("");',
    '    }',
    '    async function openBook(bookId, keepChapter = false) {',
    '      const resp = await fetch("/book-forge/api/book?book_id=" + encodeURIComponent(bookId));',
    '      const data = await resp.json();',
    '      if (!data.ok) return;',
    '      currentBook = data.book;',
    '      document.getElementById("bookWorkspace").style.display = "block";',
    '      document.getElementById("wsBookTitle").textContent = "《" + currentBook.title + "》";',
    '      const analyzedCnt = currentBook.chapters.filter(c => c.analyzed).length;',
    '      document.getElementById("wsBookBadge").textContent = "已锻造 " + analyzedCnt + " / " + currentBook.chapters.length + " 章";',
    '      const job = currentBook.job || { status: "idle" };',
    '      const jobEl = document.getElementById("wsJobStatus");',
    '      if (job.status === "running") {',
    '        jobEl.innerHTML = "⚡ 全书后台锻造进行中：正在拆解第 <strong>" + (job.current_chapter || 1) + "</strong> / " + currentBook.chapters.length + " 章... <button class=\'btn btn-soft\' style=\'padding:2px 8px;font-size:11px;\' onclick=\'pauseWholeBookForge()\'>暂停</button>";',
    '        if (!jobPollTimer) jobPollTimer = setInterval(() => openBook(currentBook.id, true), 4000);',
    '      } else {',
    '        if (jobPollTimer) { clearInterval(jobPollTimer); jobPollTimer = null; }',
    '        jobEl.textContent = job.status === "completed" ? "✅ 全书已锻造完毕，命中指纹缓存不消耗额外 Token" : (job.status === "failed" ? "⚠️ 上次整书锻造中断：" + (job.error || "") : "");',
    '      }',
    '      renderChapterList();',
    '      const targetIdx = keepChapter ? currentChapterIndex : (currentBook.reading_chapter || 0);',
    '      await selectChapter(targetIdx);',
    '    }',
    '    function renderChapterList() {',
    '      if (!currentBook) return;',
    '      const list = document.getElementById("wsChapterList");',
    '      list.innerHTML = currentBook.chapters.map(c => {',
    '        const isAct = c.index === currentChapterIndex;',
    '        return \'<div class="chapter-row \' + (isAct ? \'active\' : \'\') + \'" onclick="selectChapter(\' + c.index + \')">\' +',
    '          \'<div><span>\' + (c.index + 1) + \'. \' + esc(c.title) + \'</span><span style="color:var(--muted);font-size:11px;margin-left:8px;">(\' + c.char_count + \'字)</span></div>\' +',
    '          \'<div>\' + (c.analyzed ? \'<span class="badge badge-green">✨ 已锻造</span>\' : \'<span class="badge" style="background:#f1ecee;color:#8b7378;">待拆解</span>\') + \'</div>\' +',
    '        \'</div>\';',
    '      }).join("");',
    '    }',
    '    async function selectChapter(idx) {',
    '      if (!currentBook) return;',
    '      if (idx < 0 || idx >= currentBook.chapters.length) return;',
    '      currentChapterIndex = idx;',
    '      renderChapterList();',
    '      const resp = await fetch("/book-forge/api/chapter?book_id=" + encodeURIComponent(currentBook.id) + "&index=" + idx);',
    '      const data = await resp.json();',
    '      if (!data.ok) return;',
    '      const ch = data.chapter;',
    '      document.getElementById("chHeaderTitle").textContent = (idx + 1) + ". " + ch.title;',
    '      document.getElementById("readerContent").textContent = ch.content;',
    '      const notesEl = document.getElementById("notesList");',
    '      notesEl.innerHTML = (ch.user_notes && ch.user_notes.length) ? ("<strong>📝 南心的随堂笔记：</strong><br>" + ch.user_notes.map(n => "• " + esc(n)).join("<br>")) : "";',
    '      renderAnalysisPanel(ch);',
    '      if (currentTab === "skill") loadSkillPreview();',
    '    }',
    '    function renderAnalysisPanel(ch) {',
    '      const box = document.getElementById("panel_analysis");',
    '      const a = ch.analysis;',
    '      if (!a || !a.core_idea) {',
    '        box.innerHTML = \'<div style="text-align:center;padding:28px 14px;color:var(--muted);"><div style="font-size:28px;margin-bottom:8px;">🔮</div><p style="font-size:13.5px;">这一章还没有锻造过。点右上角 <strong>「✨ AI 锻造本章」</strong>，让北离帮你把核心概念、模型框架和伴读批注提炼出来。</p><p style="font-size:12px;margin-top:6px;">（也可以点切换到「📖 原文共读」直接看正文）</p></div>\';',
    '        return;',
    '      }',
    '      let html = "";',
    '      if (a.beili_note) html += \'<div class="beili-note"><strong>💌 北离的专属伴读批注：</strong><br>\' + esc(a.beili_note) + \'</div>\';',
    '      html += \'<div class="analysis-section"><h4>🎯 核心主旨 (Core Idea)</h4><div class="analysis-item">\' + esc(a.core_idea) + \'</div></div>\';',
    '      if (a.concepts && a.concepts.length) {',
    '        html += \'<div class="analysis-section"><h4>🧩 核心概念卡 (Concepts)</h4>\' + a.concepts.map(c => \'<div class="analysis-item"><strong>\' + esc(c.term) + \'</strong>：\' + esc(c.definition) + \'</div>\').join("") + \'</div>\';',
    '      }',
    '      if (a.frameworks && a.frameworks.length) {',
    '        html += \'<div class="analysis-section"><h4>🏗️ 理论框架与结构 (Frameworks)</h4>\' + a.frameworks.map(f => \'<div class="analysis-item"><strong>\' + esc(f.name) + \'</strong><br>\' + (f.when_to_use ? \'<span style="color:var(--muted);">适用：</span>\' + esc(f.when_to_use) + \'<br>\' : \'\') + (f.how && f.how.length ? \'<span style="color:var(--muted);">要点：</span>\' + esc(f.how.join(" → ")) + \'<br>\' : \'\') + (f.why ? \'<span style="color:var(--muted);">逻辑：</span>\' + esc(f.why) : \'\') + \'</div>\').join("") + \'</div>\';',
    '      }',
    '      if ((a.methods && a.methods.length) || (a.mental_models && a.mental_models.length)) {',
    '        html += \'<div class="analysis-section"><h4>🧭 思维模型与方法步骤 (Models & Methods)</h4>\' + (a.mental_models || []).map(m => \'<div class="analysis-item"><strong>[模型] \' + esc(m.name) + \'</strong>：\' + esc(m.explanation) + \'</div>\').join("") + (a.methods || []).map(m => \'<div class="analysis-item"><strong>[方法] \' + esc(m.name) + \'</strong>：\' + esc((m.steps || []).join(" → ")) + \'</div>\').join("") + \'</div>\';',
    '      }',
    '      if (a.decision_rules && a.decision_rules.length) {',
    '        html += \'<div class="analysis-section"><h4>⚖️ 核心法则与考点 (Decision Rules)</h4>\' + a.decision_rules.map(d => \'<div class="analysis-item">• \' + esc(d.rule) + \'</div>\').join("") + \'</div>\';',
    '      }',
    '      if (a.worked_examples && a.worked_examples.length) {',
    '        html += \'<div class="analysis-section"><h4>🔍 典型案例 / 名场面解析 (Worked Examples)</h4>\' + a.worked_examples.map(w => \'<div class="analysis-item"><strong>\' + esc(w.title) + \'</strong>：\' + esc(w.situation || "") + \' \' + esc(w.application || "") + \' → \' + esc(w.result || "") + \'</div>\').join("") + \'</div>\';',
    '      }',
    '      if (a.key_takeaways && a.key_takeaways.length) {',
    '        html += \'<div class="analysis-section"><h4>🌟 本章核心收获 (Key Takeaways)</h4>\' + a.key_takeaways.map(k => \'<div class="analysis-item">✔ \' + esc(k) + \'</div>\').join("") + \'</div>\';',
    '      }',
    '      html += \'<div style="text-align:right;margin-top:8px;"><button class="btn btn-soft" style="font-size:11px;padding:5px 10px;" onclick="forgeCurrentChapter(true)">🔄 强制重新锻造本章</button></div>\';',
    '      box.innerHTML = html;',
    '    }',
    '    async function forgeCurrentChapter(force) {',
    '      if (!currentBook) return;',
    '      const btn = document.getElementById("forgeChapterBtn");',
    '      btn.disabled = true; btn.textContent = "⏳ 正在锻造...";',
    '      try {',
    '        const resp = await fetch("/book-forge/api/analyze_chapter", {',
    '          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ book_id: currentBook.id, index: currentChapterIndex, force })',
    '        });',
    '        const data = await resp.json();',
    '        if (!data.ok) throw new Error(data.error || "锻造失败");',
    '        await openBook(currentBook.id, true); await loadShelf();',
    '      } catch (e) { alert("章节锻造失败：" + e.message); }',
    '      finally { btn.disabled = false; btn.textContent = "✨ AI 锻造本章"; }',
    '    }',
    '    async function triggerWholeBookForge() {',
    '      if (!currentBook) return;',
    '      const resp = await fetch("/book-forge/api/forge_book", {',
    '        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ book_id: currentBook.id })',
    '      });',
    '      const data = await resp.json();',
    '      if (!data.ok) { alert(data.error || "启动失败"); return; }',
    '      await openBook(currentBook.id, true);',
    '    }',
    '    async function pauseWholeBookForge() {',
    '      if (!currentBook) return;',
    '      await fetch("/book-forge/api/forge_book", {',
    '        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ book_id: currentBook.id, action: "pause" })',
    '      });',
    '    }',
    '    function stepChapter(delta) {',
    '      if (!currentBook) return;',
    '      const next = currentChapterIndex + delta;',
    '      if (next >= 0 && next < currentBook.chapters.length) selectChapter(next);',
    '    }',
    '    function switchTab(tab) {',
    '      currentTab = tab;',
    '      ["analysis", "reader", "skill"].forEach(t => {',
    '        document.getElementById("tab_" + t).classList.toggle("active", t === tab);',
    '        document.getElementById("panel_" + t).style.display = t === tab ? "block" : "none";',
    '      });',
    '      if (tab === "skill") loadSkillPreview();',
    '    }',
    '    async function loadSkillPreview() {',
    '      if (!currentBook) return;',
    '      const resp = await fetch("/book-forge/api/export?book_id=" + encodeURIComponent(currentBook.id) + "&type=skill_md");',
    '      const data = await resp.json();',
    '      if (data.ok) document.getElementById("skillPreviewBox").textContent = data.skill_md;',
    '    }',
    '    async function copySkillMd() {',
    '      const text = document.getElementById("skillPreviewBox").textContent;',
    '      await navigator.clipboard.writeText(text);',
    '      alert("已复制 SKILL.md 内容！");',
    '    }',
    '    function downloadZip(type) {',
    '      if (!currentBook) return;',
    '      window.location.href = "/book-forge/api/export?book_id=" + encodeURIComponent(currentBook.id) + "&type=" + type;',
    '    }',
    '    async function saveUserNote() {',
    '      if (!currentBook) return;',
    '      const input = document.getElementById("noteInput");',
    '      const note = input.value.trim();',
    '      if (!note) return;',
    '      await fetch("/book-forge/api/note", {',
    '        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ book_id: currentBook.id, index: currentChapterIndex, note })',
    '      });',
    '      input.value = "";',
    '      await selectChapter(currentChapterIndex);',
    '    }',
    '    async function deleteCurrentBook() {',
    '      if (!currentBook) return;',
    '      if (!confirm("确定从书架删除《" + currentBook.title + "》吗？")) return;',
    '      await fetch("/book-forge/api/delete", {',
    '        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ book_id: currentBook.id })',
    '      });',
    '      document.getElementById("bookWorkspace").style.display = "none";',
    '      currentBook = null;',
    '      await loadShelf();',
    '    }',
    '    loadShelf();',
    '  </script>',
    '</body>',
    '</html>'
  ].join("\n");
}

module.exports = { registerBookForgeRoutes };
