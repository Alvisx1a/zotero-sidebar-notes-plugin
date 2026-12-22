/* 康奈尔阅读笔记（Cornell Reading Notes）for Zotero 7+ — v0.3.0
 * 架构：每篇 PDF 一个共享 NoteStore（单一数据源、单一保存队列）+ 多个 View（每个 reader 标签页一个笔记页）。
 *   - 同一篇 PDF 开多个标签页：每个标签都有笔记页；任一边输入/引用/删除，另一边实时同步；不会互相覆盖。
 *   - 界面：右侧只有一张干净的笔记页。
 *   - 引用：在 PDF 里拖选文字 → 选区上方弹“引用文本”按钮 → 点了才保存黄色锚点高亮并插入摘录+回原文链接。
 *   - 删除：每条回链右侧的 × 一下删掉整条引用（摘录+回链），不影响正文。
 *   - 可靠性：原子写(.tmp→替换)、仅轮换有效备份(.bak)、坏主文件自动恢复、读失败禁编辑、保存竞态按修订号续写、退出同步兜底。
 *   - 安全：白名单重建 DOM、回链与删除按钮重新生成、只接受纯文本粘贴/禁止拖入、key/页码严格校验；不联网、不调 DSH、不调 AI。
 */
(function () {
  "use strict";
  if (typeof window === "undefined" || window.CornellNotes) return;

  const PLUGIN_ID = "cornell-reading-notes@local.dsh";
  const HTML_NS = "http://www.w3.org/1999/xhtml";
  const PANE_CLASS = "cornell-notes-pane";
  const ANNOTATION_DRAG_MIME = "application/x-cornell-annotation";
  const NOTE_DIR_NAME = "cornell-notes";
  const MAX_NOTE_HTML = 4_000_000;
  const MAX_QUOTE_CHARS = 20_000;
  const KEY_RE = /^[A-Z0-9]{8}$/;

  const stores = new Map(); // attachmentKey -> NoteStore（单一数据源）
  const views = new Map();  // tabID -> View（一个标签页一个视图）
  let tabObserverID = null;
  let inited = false;
  let destroyed = false;
  let selectionListenerRegistered = false;
  let debugEnabled = false;
  let testWriteDelay = 0;
  let lastExportDir = "";
  let selftestTimer = null;
  const logBuffer = [];

  /* ============================== 调试日志（默认关闭） ============================== */

  function writeLog() {
    if (!debugEnabled) return;
    try {
      const file = Components.classes["@mozilla.org/file/local;1"].createInstance(Components.interfaces.nsIFile);
      file.initWithPath(Zotero.DataDirectory.dir + "\\cornell-notes-debug.log");
      const stream = Components.classes["@mozilla.org/network/file-output-stream;1"].createInstance(Components.interfaces.nsIFileOutputStream);
      stream.init(file, 0x02 | 0x08 | 0x20, -1, 0);
      const data = logBuffer.join("\n") + "\n";
      stream.write(data, data.length);
      stream.close();
    } catch (e) {}
  }
  function log(msg) {
    try {
      Zotero.debug("[CornellNotes] " + msg);
      if (!debugEnabled) return;
      logBuffer.push(new Date().toISOString().slice(11, 23) + "  " + msg);
      if (logBuffer.length > 400) logBuffer.splice(0, logBuffer.length - 300);
      writeLog();
    } catch (e) {}
  }
  function logErr(msg, err) {
    const detail = err && err.name ? err.name + ": " + err.message + " | " + (err.stack || "") : String(err);
    if (debugEnabled) log("ERROR " + msg + " :: " + detail);
    else { try { Zotero.debug("[CornellNotes] ERROR " + msg + " :: " + detail); } catch (e) {} }
  }
  function sleep(ms) { return new Promise((resolve) => window.setTimeout(resolve, ms)); }

  /* ============================== 样式 ============================== */

  const CSS_TEXT = `
.cornell-notes-pane {
  /* 直接复用 Zotero 原生主题变量：颜色/分隔线/文字层级随 Zotero 白天、黑夜主题自动切换 */
  --cq-bg: var(--material-background, var(--color-background, #ffffff));
  --cq-fg: var(--fill-primary, rgba(0, 0, 0, 0.85));
  --cq-muted: var(--fill-secondary, rgba(0, 0, 0, 0.55));
  --cq-subtle: var(--fill-tertiary, rgba(0, 0, 0, 0.25));
  --cq-border: var(--color-panedivider, #dadada);
  --cq-divider: var(--fill-quinary, rgba(0, 0, 0, 0.06));
  --cq-hover: var(--fill-quinary, rgba(0, 0, 0, 0.05));
  --cq-accent: var(--accent-blue, #4072e5);
  --cq-danger: var(--accent-red, #db2c3a);
  --cq-quote-bar: var(--tag-yellow-opaque, #ffd400);
  color-scheme: light dark;
  width: 400px; min-width: 320px; max-width: 42vw; height: 100%; flex: 0 0 auto; align-self: stretch;
  display: flex; flex-direction: column; box-sizing: border-box; overflow: hidden;
  background: var(--cq-bg); color: var(--cq-fg); border-left: 1px solid var(--cq-border);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
  font-size: 13px; line-height: 1.6; text-align: left;
}
@media (prefers-color-scheme: dark) {
  .cornell-notes-pane {
    --cq-bg: var(--material-background, var(--color-background, #1e1e1e));
    --cq-fg: var(--fill-primary, rgba(255, 255, 255, 0.9));
    --cq-muted: var(--fill-secondary, rgba(255, 255, 255, 0.55));
    --cq-subtle: var(--fill-tertiary, rgba(255, 255, 255, 0.3));
    --cq-border: var(--color-panedivider, #404040);
    --cq-divider: var(--fill-quinary, rgba(255, 255, 255, 0.06));
    --cq-hover: var(--fill-quinary, rgba(255, 255, 255, 0.06));
    --cq-accent: var(--accent-azure, #66adff);
    --cq-danger: var(--accent-red, #ff7078);
  }
}
.cornell-notes-pane * { box-sizing: border-box; }
.cornell-notes-pane .cq-header {
  /* 与 Zotero 阅读器工具栏完全同高、同底色、同分隔线：41px */
  flex: 0 0 auto; display: flex; align-items: center; gap: 6px; height: 41px; padding: 0 12px;
  border-bottom: var(--material-panedivider, 1px solid var(--cq-border));
  background: var(--material-toolbar, var(--color-toolbar, transparent));
}
.cornell-notes-pane .cq-title {
  display: inline-flex; align-items: center; gap: 6px; font-size: 13px; font-weight: 600;
  letter-spacing: 0; color: var(--cq-fg);
}
.cornell-notes-pane .cq-title svg { flex: 0 0 auto; opacity: 0.78; }
.cornell-notes-pane .cq-actions { margin-left: auto; display: inline-flex; align-items: center; gap: 4px; }
.cornell-notes-pane .cq-status { margin-left: 0; font-size: 11px; color: var(--cq-muted); white-space: nowrap; max-width: 78px; overflow: hidden; text-overflow: ellipsis; }
.cornell-notes-pane button.cq-clear-btn,
.cornell-notes-pane button.cq-import-btn,
.cornell-notes-pane button.cq-export-btn {
  border: none; border-radius: 4px; background: transparent; color: var(--cq-muted);
  font-size: 11px; line-height: 1.4; padding: 2px 6px; margin: 0; cursor: pointer; white-space: nowrap;
}
.cornell-notes-pane button.cq-clear-btn:hover,
.cornell-notes-pane button.cq-import-btn:hover,
.cornell-notes-pane button.cq-export-btn:hover { background: var(--cq-hover); color: var(--cq-fg); }
.cornell-notes-pane button.cq-import-btn:disabled,
.cornell-notes-pane button.cq-export-btn:disabled { opacity: 0.55; cursor: default; }
.cornell-notes-pane .cq-page-wrap { flex: 1 1 auto; min-height: 0; display: flex; padding: 0; background: transparent; }
.cornell-notes-pane .cq-page.cq-page-frame { padding: 0; overflow: hidden; display: flex; flex-direction: column; cursor: default; }
.cornell-notes-pane .cq-editor-frame { display: block; width: 100%; height: 100%; flex: 1 1 auto; min-height: 0; border: none; background: transparent; }
.cornell-notes-pane .cq-page {
  flex: 1 1 auto; min-height: 0; min-width: 0; overflow-y: auto; padding: 14px 18px 40px;
  border: none; border-radius: 0; background: transparent; box-shadow: none; cursor: text;
  scrollbar-width: thin; scrollbar-color: var(--cq-subtle) transparent;
}
.cornell-notes-pane .cq-notes { min-height: 100%; color: var(--cq-fg); cursor: text; }
.cornell-notes-pane .cq-paragraph {
  outline: none; min-height: 1.75em; margin: 0 0 4px; padding: 0;
  font-size: 14px; line-height: 1.75; color: var(--cq-fg); caret-color: var(--cq-fg);
  white-space: pre-wrap; word-break: break-word; cursor: text;
  display: block; width: 100%; resize: none; overflow: hidden; border: none;
  background: transparent; font-family: inherit; box-sizing: border-box; height: auto;
}
.cornell-notes-pane .cq-notes.is-empty::before {
  content: attr(data-placeholder); color: var(--cq-muted); opacity: 0.9; white-space: pre-wrap;
  pointer-events: none; display: block; margin-bottom: 4px;
}
.cornell-notes-pane .cq-quote-block {
  margin: 10px 0 4px; padding: 8px 10px; border-left: 3px solid var(--cq-quote-bar);
  background: var(--cq-hover); border-radius: 0 4px 4px 0; font-size: 13.5px; line-height: 1.7;
  white-space: pre-wrap; color: var(--cq-fg);
}
.cornell-notes-pane .cq-quote-item { display: block; }
.cornell-notes-pane .cq-annotation-comment {
  margin: 2px 0 4px 2px; padding: 4px 10px 2px 12px;
  border-left: 2px solid var(--cq-border); color: var(--cq-fg);
  font-size: 13px; line-height: 1.7; white-space: pre-wrap; opacity: 0.92;
}
.cornell-notes-pane .cq-link-line { display: flex; align-items: center; gap: 4px; margin: 0 0 4px; line-height: 1.7; }
.cornell-notes-pane a.cq-backlink { color: var(--cq-accent); text-decoration: none; font-size: 12px; cursor: pointer; }
.cornell-notes-pane a.cq-backlink:hover { text-decoration: underline; }
.cornell-notes-pane button.cq-quote-remove {
  flex: 0 0 auto; display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px;
  margin: 0; padding: 0; border: 1px solid transparent; border-radius: 4px; background: transparent;
  color: var(--cq-muted); font-size: 16px; line-height: 1; cursor: pointer;
}
.cornell-notes-pane button.cq-quote-remove:hover { color: var(--cq-danger); background: var(--cq-hover); border-color: transparent; }
.cornell-notes-pane .cq-after { margin: 0 0 8px; min-height: 1.5em; }
.cq-export-overlay {
  position: fixed; inset: 0; z-index: 2147483000; display: flex; align-items: center; justify-content: center;
  background: rgba(0, 0, 0, 0.24);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", "PingFang SC", sans-serif;
  font-size: 13px; line-height: 1.6; color: var(--fill-primary, rgba(0, 0, 0, 0.85)); text-align: left;
}
.cq-export-dialog {
  width: 460px; max-width: 92vw; box-sizing: border-box; padding: 16px 18px 14px;
  background: var(--material-background, var(--color-background, #ffffff));
  border: 1px solid var(--color-panedivider, #dadada); border-radius: 8px;
  box-shadow: 0 8px 28px rgba(0, 0, 0, 0.24);
}
.cq-export-dialog * { box-sizing: border-box; }
.cq-export-title { font-size: 14px; font-weight: 700; margin-bottom: 10px; }
.cq-export-file { font-size: 12px; color: var(--fill-secondary, rgba(0, 0, 0, 0.55)); margin-bottom: 12px; word-break: break-all; }
.cq-export-row { display: flex; align-items: center; gap: 8px; margin-bottom: 12px; }
.cq-export-row.is-disabled { opacity: 0.45; }
.cq-export-label { flex: 0 0 auto; font-size: 12px; }
.cq-export-path {
  flex: 1 1 auto; min-width: 0; height: 28px; padding: 2px 8px; font-size: 12px;
  color: var(--fill-primary, #222); background: var(--fill-senary, rgba(0, 0, 0, 0.03));
  border: 1px solid var(--color-border, rgba(0, 0, 0, 0.18)); border-radius: 4px;
}
.cq-export-dialog button {
  height: 28px; padding: 0 12px; font-size: 12px; border-radius: 5px; cursor: pointer;
  border: 1px solid var(--color-border, rgba(0, 0, 0, 0.18));
  background: var(--fill-quinary, rgba(0, 0, 0, 0.05)); color: var(--fill-primary, #222);
}
.cq-export-dialog button:hover { background: var(--fill-quarternary, rgba(0, 0, 0, 0.1)); }
.cq-export-dialog button:disabled { opacity: 0.5; cursor: default; }
.cq-export-dialog button.cq-export-primary {
  color: #fff; background: var(--accent-blue, #4072e5); border-color: var(--accent-blue, #4072e5);
}
.cq-export-check { display: flex; align-items: flex-start; gap: 7px; font-size: 12px; margin: 2px 0 10px; cursor: pointer; }
.cq-export-check input { margin: 3px 0 0; }
.cq-export-msg { min-height: 18px; font-size: 12px; color: var(--accent-blue, #4072e5); margin-bottom: 10px; word-break: break-all; }
.cq-export-msg.is-error { color: var(--accent-red, #db2c3a); }
.cq-export-actions { display: flex; justify-content: flex-end; gap: 8px; }
`;

  function ensureStyle(doc) {
    if (doc.getElementById("cornell-notes-style")) return;
    const st = doc.createElementNS(HTML_NS, "style");
    st.id = "cornell-notes-style";
    st.textContent = CSS_TEXT;
    (doc.head || doc.documentElement).appendChild(st);
  }

  /* ============================== 纯函数与校验 ============================== */

  function cleanQuote(text) {
    let s = String(text || "").slice(0, MAX_QUOTE_CHARS * 2).replace(/\s+/g, " ").trim();
    const cjk = /([\u3000-\u303f\u3400-\u9fff\uf900-\ufaff])\s+(?=[\u3000-\u303f\u3400-\u9fff\uf900-\ufaff])/g;
    for (let i = 0; i < 10; i++) {
      const next = s.replace(cjk, "$1");
      if (next === s) break;
      s = next;
    }
    s = s.replace(/\s+([，。；：、！？）】》”’])/g, "$1").replace(/([（【《“‘])\s+/g, "$1");
    if (s.length > MAX_QUOTE_CHARS) s = s.slice(0, MAX_QUOTE_CHARS);
    return s.trim();
  }

  function generateKey() {
    try {
      if (Zotero.DataObjectUtilities && typeof Zotero.DataObjectUtilities.generateKey === "function") return Zotero.DataObjectUtilities.generateKey();
    } catch (e) {}
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let k = "";
    const rnd = new Uint8Array(8);
    try { window.crypto.getRandomValues(rnd); } catch (e) { for (let i = 0; i < 8; i++) rnd[i] = Math.floor(Math.random() * 256); }
    for (let i = 0; i < 8; i++) k += chars[rnd[i] % chars.length];
    return k;
  }

  function sanitizePage(page) {
    const s = String(page == null ? "" : page).trim().slice(0, 24);
    return /^[0-9A-Za-z.\- ]+$/.test(s) ? s : "";
  }
  function sanitizeAnnotationKey(k) {
    const s = String(k || "").trim();
    return KEY_RE.test(s) ? s : "";
  }
  function buildBacklinkHref(attKey, page, annotationKey) {
    let href = "zotero://open-pdf/library/items/" + encodeURIComponent(attKey);
    if (page) href += "?page=" + encodeURIComponent(page);
    if (annotationKey) href += (page ? "&" : "?") + "annotation=" + encodeURIComponent(annotationKey);
    return href;
  }
  function cleanAnnotationComment(raw) {
    let s = String(raw == null ? "" : raw);
    if (/<[a-z!/]/i.test(s)) {
      try {
        const d = new window.DOMParser().parseFromString(s, "text/html");
        s = (d.body && d.body.textContent) || s;
      } catch (e) {}
    }
    s = s.replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/[ \t]{2,}/g, " ").trim();
    if (s.length > MAX_QUOTE_CHARS) s = s.slice(0, MAX_QUOTE_CHARS);
    return s;
  }
  // 只保留定位所需的数值几何信息（不存文字/注释，防止属性膨胀或被注入）
  function sanitizePosition(pos) {
    if (!pos || typeof pos !== "object" || Array.isArray(pos)) return null;
    if (!Number.isInteger(pos.pageIndex) || pos.pageIndex < 0 || pos.pageIndex > 100000) return null;
    const out = { pageIndex: pos.pageIndex };
    let hasGeom = false;
    if (Array.isArray(pos.rects) && pos.rects.length && pos.rects.length <= 2000) {
      const rects = [];
      for (const r of pos.rects) {
        if (!Array.isArray(r) || r.length !== 4) continue;
        const nums = r.map(Number);
        if (!nums.every(Number.isFinite)) continue;
        rects.push(nums);
      }
      if (rects.length) { out.rects = rects; hasGeom = true; }
    }
    if (Array.isArray(pos.paths) && pos.paths.length && pos.paths.length <= 2000) {
      const paths = [];
      for (const p of pos.paths) {
        if (!Array.isArray(p) || !p.length || p.length > 20000) continue;
        const nums = p.map(Number);
        if (!nums.every(Number.isFinite)) continue;
        paths.push(nums);
      }
      if (paths.length) { out.paths = paths; hasGeom = true; }
    }
    return hasGeom ? out : null;
  }
  function encodePosition(pos) {
    const clean = sanitizePosition(pos);
    return clean ? encodeURIComponent(JSON.stringify(clean)) : "";
  }
  function decodePosition(raw) {
    try { return sanitizePosition(JSON.parse(decodeURIComponent(String(raw || "")))); } catch (e) { return null; }
  }
  function withTimeout(promise, ms, label) {
    let timer = null;
    const timeout = new Promise((_, reject) => { timer = window.setTimeout(() => reject(new Error(label + " timeout after " + ms + "ms")), ms); });
    return Promise.race([promise, timeout]).finally(() => { if (timer) window.clearTimeout(timer); });
  }

  /* ============================== 安全渲染：白名单 DOM 重建 ============================== */

  const DROP_TAGS = new Set([
    "SCRIPT", "STYLE", "IFRAME", "FRAME", "FRAMESET", "OBJECT", "EMBED", "LINK", "META", "BASE",
    "FORM", "INPUT", "BUTTON", "TEXTAREA", "SELECT", "OPTION", "IMG", "IMAGE", "PICTURE", "SVG", "MATH",
    "VIDEO", "AUDIO", "SOURCE", "TRACK", "CANVAS", "NOSCRIPT", "TEMPLATE", "DIALOG", "DETAILS"
  ]);
  const INLINE_KEEP = new Set(["B", "STRONG", "I", "EM", "U", "SPAN"]);

  function el(doc, tag, cls, text) {
    const node = doc.createElementNS(HTML_NS, tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function makeRemoveButton(doc) {
    const btn = doc.createElementNS(HTML_NS, "button");
    btn.type = "button";
    btn.className = "cq-quote-remove";
    btn.setAttribute("contenteditable", "false");
    btn.setAttribute("aria-label", "删除引用");
    btn.title = "删除这条引用";
    btn.textContent = "×";
    return btn;
  }

  function appendSanitized(doc, srcParent, targetParent, attKey) {
    const children = Array.from(srcParent.childNodes || []);
    for (const node of children) {
      if (node.nodeType === 3) { targetParent.appendChild(doc.createTextNode(node.nodeValue || "")); continue; }
      if (node.nodeType !== 1) continue;
      const tag = String(node.tagName || "").toUpperCase();
      if (DROP_TAGS.has(tag)) continue;

      if (tag === "BLOCKQUOTE") {
        const bq = doc.createElementNS(HTML_NS, "blockquote");
        bq.className = "cq-quote-block";
        bq.setAttribute("contenteditable", "false");
        bq.textContent = node.textContent || "";
        targetParent.appendChild(bq);
        continue;
      }
      if (tag === "A") {
        const cls = String(node.getAttribute("class") || "");
        if (cls.split(/\s+/).includes("cq-backlink")) {
          const ann = sanitizeAnnotationKey(node.getAttribute("data-annotation"));
          const page = sanitizePage(node.getAttribute("data-page"));
          const piRaw = String(node.getAttribute("data-page-index") || "");
          const pageIndex = /^[0-9]{1,6}$/.test(piRaw) ? piRaw : "";
          const pos = decodePosition(node.getAttribute("data-position"));
          const a = doc.createElementNS(HTML_NS, "a");
          a.className = "cq-backlink";
          a.dataset.annotation = ann;
          a.dataset.page = page;
          a.dataset.pageIndex = pageIndex;
          a.dataset.position = pos ? encodePosition(pos) : "";
          a.setAttribute("href", buildBacklinkHref(attKey, page, ann));
          a.textContent = "↩ 回到原文" + (page ? (" · 第 " + page + " 页") : "");
          a.title = "点击跳回原文选中位置";
          targetParent.appendChild(a);
        }
        continue;
      }
      if (tag === "DIV") {
        const cls = String(node.getAttribute("class") || "");
        const clsList = cls.split(/\s+/);
        if (clsList.includes("cq-paragraph")) {
          const p = doc.createElementNS(HTML_NS, "div");
          p.className = "cq-block cq-paragraph";
          p.setAttribute("contenteditable", "true");
          appendSanitized(doc, node, p, attKey);
          if (!p.childNodes.length) p.appendChild(doc.createElementNS(HTML_NS, "br"));
          targetParent.appendChild(p);
          continue;
        }
        if (clsList.includes("cq-annotation-comment")) {
          const cm = doc.createElementNS(HTML_NS, "div");
          cm.className = "cq-annotation-comment";
          cm.setAttribute("contenteditable", "false");
          cm.textContent = node.textContent || "";
          targetParent.appendChild(cm);
          continue;
        }
        if (clsList.includes("cq-quote-item")) {
          const wrap = doc.createElementNS(HTML_NS, "div");
          wrap.className = "cq-quote-item";
          wrap.setAttribute("contenteditable", "false");
          appendSanitized(doc, node, wrap, attKey);
          if (wrap.querySelector("a.cq-backlink")) targetParent.appendChild(wrap);
          continue;
        }
        const div = doc.createElementNS(HTML_NS, "div");
        if (clsList.includes("cq-link-line")) div.className = "cq-link-line";
        appendSanitized(doc, node, div, attKey);
        if (div.className === "cq-link-line" && div.querySelector("a.cq-backlink")) {
          div.setAttribute("contenteditable", "false");
          div.appendChild(makeRemoveButton(doc));
        }
        if (div.childNodes.length) targetParent.appendChild(div);
        continue;
      }
      if (tag === "P") {
        const p = doc.createElementNS(HTML_NS, "p");
        appendSanitized(doc, node, p, attKey);
        if (p.childNodes.length) targetParent.appendChild(p);
        continue;
      }
      if (tag === "BR") { targetParent.appendChild(doc.createElementNS(HTML_NS, "br")); continue; }
      if (INLINE_KEEP.has(tag)) {
        const elm = doc.createElementNS(HTML_NS, tag.toLowerCase());
        appendSanitized(doc, node, elm, attKey);
        targetParent.appendChild(elm);
        continue;
      }
      appendSanitized(doc, node, targetParent, attKey);
    }
  }

  function renderSafeContent(noteEl, html, attKey) {
    const doc = window.document;
    noteEl.textContent = "";
    if (typeof html !== "string" || !html) return;
    if (html.length > MAX_NOTE_HTML) throw new Error("NOTE_TOO_LARGE");
    try {
      const parser = new window.DOMParser();
      const parsed = parser.parseFromString("<!doctype html><html><body>" + html + "</body></html>", "text/html");
      const frag = doc.createDocumentFragment();
      appendSanitized(doc, parsed.body, frag, attKey);
      noteEl.appendChild(frag);
    } catch (e) {
      logErr("renderSafeContent", e);
      try { noteEl.textContent = html.replace(/<[^>]*>/g, " "); } catch (_) {}
    }
  }

  function createParagraph(doc) {
    const d = doc || window.document;
    const p = d.createElementNS(HTML_NS, "textarea");
    p.className = "cq-block cq-paragraph";
    p.rows = 1;
    p.setAttribute("spellcheck", "false");
    p.setAttribute("aria-label", "笔记段落");
    return p;
  }
  function resizeParagraph(p) {
    try { p.style.height = "auto"; p.style.height = Math.max(26, p.scrollHeight || 0) + "px"; } catch (e) {}
  }
  function escapeNoteText(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }
  function serializeNoteBlocks(notes) {
    let html = "";
    for (const ch of Array.from(notes.children || [])) {
      if (ch.classList && ch.classList.contains("cq-paragraph")) {
        html += '<div class="cq-block cq-paragraph">' + escapeNoteText(ch.value || "") + '</div>';
      } else if (ch.classList && (ch.classList.contains("cq-quote-item") || ch.classList.contains("cq-image-block"))) {
        html += ch.outerHTML;
      }
    }
    return html;
  }

  function getParagraphs(notes) {
    try { return Array.from(notes.children || []).filter((x) => x.nodeType === 1 && x.classList && x.classList.contains("cq-paragraph")); }
    catch (e) { return []; }
  }

  function ensureParagraphBoundaries(notes) {
    const doc = notes.ownerDocument;
    if (!notes.firstElementChild || !notes.firstElementChild.classList.contains("cq-paragraph")) {
      notes.insertBefore(createParagraph(doc), notes.firstChild);
    }
    if (!notes.lastElementChild || !notes.lastElementChild.classList.contains("cq-paragraph")) {
      notes.appendChild(createParagraph(doc));
    }
  }

  function setParagraphsEditable(notes, editable) {
    for (const p of getParagraphs(notes)) p.readOnly = !editable;
  }

  // 把任意历史笔记 HTML 归一化成干净的块模型：
  // 每个普通段落是独立的 contenteditable=true 块；引用卡片（摘录+评论+回链）是独立的 contenteditable=false 块。
  function renderNoteBlocks(noteEl, html, attKey) {
    const doc = window.document;
    noteEl.textContent = "";
    if (typeof html === "string" && html.trim() && html.length <= MAX_NOTE_HTML) {
      try {
        const tmp = doc.createElementNS(HTML_NS, "div");
        renderSafeContent(tmp, html, attKey);
        // 旧版平铺的 blockquote + comment/link-line → 包成独立卡片
        for (const bq of Array.from(tmp.querySelectorAll("blockquote.cq-quote-block"))) {
          if (bq.closest(".cq-quote-item")) continue;
          const wrap = el(doc, "div", "cq-quote-item");
          wrap.setAttribute("contenteditable", "false");
          bq.parentNode.insertBefore(wrap, bq);
          wrap.appendChild(bq);
          let nx = wrap.nextSibling;
          while (nx) {
            if (nx.nodeType === 1 && (nx.classList.contains("cq-link-line") || nx.classList.contains("cq-annotation-comment"))) {
              const next2 = nx.nextSibling; wrap.appendChild(nx); nx = next2;
            } else if (nx.nodeType === 3 && !String(nx.nodeValue || "").trim()) { nx = nx.nextSibling; }
            else break;
          }
        }
        for (const line of Array.from(tmp.querySelectorAll(".cq-link-line"))) {
          if (line.closest(".cq-quote-item")) continue;
          const wrap = el(doc, "div", "cq-quote-item");
          wrap.setAttribute("contenteditable", "false");
          line.parentNode.insertBefore(wrap, line);
          wrap.appendChild(line);
        }
        let textBuf = "";
        const flushText = () => {
          if (!textBuf) return;
          const norm = textBuf.replace(/\r/g, "").replace(/\u00a0/g, " ");
          textBuf = "";
          for (const rawLine of norm.split("\n")) {
            const line = rawLine.replace(/[ \t]+$/g, "");
            if (!line.trim()) continue;
            const p = createParagraph(doc);
            p.value = line;
            noteEl.appendChild(p);
            resizeParagraph(p);
          }
        };
        const toText = (n) => {
          if (n.nodeType === 3) return n.nodeValue || "";
          if (n.nodeType !== 1) return "";
          if (n.tagName === "BR") return "\n";
          return Array.from(n.childNodes).map(toText).join("");
        };
        const walk = (node) => {
          if (node.nodeType === 3) { textBuf += node.nodeValue || ""; return; }
          if (node.nodeType !== 1) return;
          if (node.classList.contains("cq-quote-item")) {
            flushText();
            const card = node.cloneNode(true);
            card.setAttribute("contenteditable", "false");
            noteEl.appendChild(card);
            return;
          }
          if (node.classList.contains("cq-paragraph")) {
            flushText();
            const t = toText(node);
            if (t.trim()) { const p = createParagraph(doc); p.value = t; noteEl.appendChild(p); resizeParagraph(p); }
            return;
          }
          if (node.tagName === "BR") { textBuf += "\n"; return; }
          if (["P", "DIV", "LI"].includes(node.tagName)) {
            textBuf += "\n";
            for (const ch of Array.from(node.childNodes)) walk(ch);
            textBuf += "\n";
            return;
          }
          for (const ch of Array.from(node.childNodes)) walk(ch);
        };
        for (const ch of Array.from(tmp.childNodes)) walk(ch);
        flushText();
      } catch (e) {
        logErr("renderNoteBlocks", e);
        try { const p = createParagraph(doc); p.value = String(html).replace(/<[^>]*>/g, " "); noteEl.appendChild(p); resizeParagraph(p); } catch (_) {}
      }
    }
    ensureParagraphBoundaries(noteEl);
  }

  function normalizeLoadedNote(raw) {
    if (!raw || typeof raw !== "object") return null;
    if (typeof raw.content === "string") return raw.content;
    if (raw.notes !== undefined || raw.cue !== undefined || raw.summary !== undefined) {
      const parts = [raw.cue, raw.notes, raw.summary].filter((s) => typeof s === "string" && s.trim());
      return parts.join("<br><br>");
    }
    return null;
  }

  /* ============================== 存储层（每个附件一个 store、单一写队列） ============================== */

  function noteDir() { return PathUtils.join(Zotero.DataDirectory.dir, NOTE_DIR_NAME); }
  function notePath(attachmentKey) { return PathUtils.join(noteDir(), sanitizeAnnotationKey(attachmentKey) + ".json"); }
  function stamp(date) {
    const d = date instanceof Date ? date : new Date();
    const p = (n) => String(n).padStart(2, "0");
    return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
  }

  async function atomicWrite(path, data, isStillCurrent) {
    await IOUtils.makeDirectory(PathUtils.parent(path), { createAncestors: true, ignoreExisting: true });
    // 每次写入使用唯一的临时文件名：异步写与退出同步兜底不会互相踩到对方的 .tmp
    const tmp = path + ".tmp-" + Date.now() + "-" + Math.floor(Math.random() * 1e6);
    await IOUtils.writeUTF8(tmp, data);
    try {
      if (await IOUtils.exists(path)) {
        const prev = JSON.parse(await IOUtils.readUTF8(path));
        const prevHtml = normalizeLoadedNote(prev);
        if (prevHtml !== null && prevHtml.length <= MAX_NOTE_HTML) {
          await IOUtils.copy(path, path + ".bak", { noOverwrite: false });
        }
      }
    } catch (e) { logErr("backup rotation skipped", e); }
    if (isStillCurrent && !isStillCurrent()) {
      try { await IOUtils.remove(tmp, { ignoreAbsent: true }); } catch (e) {}
      return false; // 已被更晚的保存/同步兜底取代，旧快照不得覆盖新内容
    }
    try { await IOUtils.move(tmp, path); }
    catch (e) {
      try {
        if (isStillCurrent && !isStillCurrent()) {
          try { await IOUtils.remove(tmp, { ignoreAbsent: true }); } catch (_) {}
          return false;
        }
        await IOUtils.copy(tmp, path, { noOverwrite: false });
        await IOUtils.remove(tmp, { ignoreAbsent: true });
      } catch (e2) { logErr("atomicWrite fallback failed (tmp kept)", e2); throw e2; }
    }
    return true;
  }

  async function readJsonWithBackup(path, validate) {
    let firstError = null;
    for (const p of [path, path + ".bak"]) {
      try {
        if (!(await IOUtils.exists(p))) continue;
        const parsed = JSON.parse(await IOUtils.readUTF8(p));
        if (validate && !validate(parsed)) { log("skip invalid schema: " + p); continue; }
        if (p !== path) log("loaded from backup: " + p);
        return { data: parsed, fromBackup: p !== path };
      } catch (e) { if (!firstError) firstError = e; logErr("readJson " + p, e); }
    }
    if (firstError) throw firstError;
    return null;
  }

  function syncWriteUTF8(path, data) {
    const file = Components.classes["@mozilla.org/file/local;1"].createInstance(Components.interfaces.nsIFile);
    file.initWithPath(path);
    const dir = file.parent;
    if (dir && !dir.exists()) { try { dir.create(Components.interfaces.nsIFile.DIRECTORY_TYPE, 0o755); } catch (e) {} }
    const stream = Components.classes["@mozilla.org/network/file-output-stream;1"].createInstance(Components.interfaces.nsIFileOutputStream);
    stream.init(file, 0x02 | 0x08 | 0x20, -1, 0);
    const utf8 = unescape(encodeURIComponent(data));
    stream.write(utf8, utf8.length);
    stream.close();
  }

  function setStoreStatus(store, status) {
    store.status = status || "";
    for (const v of store.views) { try { v.els.statusEl.textContent = store.status; } catch (e) {} }
  }

  function createStore(att) {
    return {
      attKey: att.key, attachment: att, attachmentID: att.id, libraryID: att.libraryID,
      views: new Set(), loaded: false, loadPromise: null, loadError: "", status: "",
      content: "", editable: false, rev: 0, dirty: false, saving: false, pendingSave: false,
      saveTimer: null, lastSavedJson: null, fromBackup: false, writeGen: 0, inFlight: null
    };
  }

  async function loadStore(store) {
    try {
      const p = notePath(store.attKey);
      const got = await readJsonWithBackup(p, (d) => normalizeLoadedNote(d) !== null);
      if (!got) {
        const exists = (await IOUtils.exists(p)) || (await IOUtils.exists(p + ".bak"));
        if (exists) {
          store.editable = false;
          store.loadError = "读取笔记失败（已保护原文件）";
          store.status = store.loadError;
          logErr("loadStore", new Error("no valid note or backup; editing disabled"));
          return;
        }
        store.editable = true; store.content = ""; store.dirty = false; store.status = ""; store.fromBackup = false;
        return;
      }
      const html = normalizeLoadedNote(got.data);
      if (html === null) { store.editable = false; store.loadError = "读取笔记失败（已保护原文件）"; store.status = store.loadError; return; }
      if (html.length > MAX_NOTE_HTML) {
        store.editable = false; store.loadError = "笔记过大，未打开（原文件已保留）"; store.status = store.loadError;
        logErr("loadStore", new Error("NOTE_TOO_LARGE")); return;
      }
      store.content = html; store.editable = true; store.dirty = false; store.lastSavedJson = null; store.fromBackup = got.fromBackup;
      store.status = "";
      if (got.data.updatedAt) {
        const t = new Date(got.data.updatedAt);
        if (!Number.isNaN(t.getTime())) store.status = (got.fromBackup ? "已从备份恢复 " : "已保存 ") + stamp(t);
      } else if (got.fromBackup) store.status = "已从备份恢复";
      log("loaded store " + store.attKey + " fromBackup=" + got.fromBackup + " len=" + html.length);
    } catch (e) {
      store.editable = false; store.loadError = "读取笔记失败（已保护原文件）"; store.status = store.loadError;
      logErr("loadStore", e);
    } finally { store.loaded = true; }
  }

  function getOrCreateStore(att) {
    let store = stores.get(att.key);
    if (!store) {
      store = createStore(att);
      stores.set(att.key, store);
      store.loadPromise = loadStore(store);
    }
    return store;
  }

  async function saveStore(store) {
    if (!store || !store.editable) return;
    if (store.saving) { store.pendingSave = true; return store.inFlight; }
    if (store.saveTimer) { window.clearTimeout(store.saveTimer); store.saveTimer = null; }
    if (!store.dirty) return;
    store.saving = true;
    let resolveDone = null;
    const donePromise = new Promise((resolve) => { resolveDone = resolve; });
    store.inFlight = donePromise;
    let failed = false;
    try {
      do {
        store.pendingSave = false;
        const revAtStart = store.rev;
        const content = store.content;
        if (content.length > MAX_NOTE_HTML) throw new Error("NOTE_TOO_LONG");
        const data = {
          version: 2, plugin: PLUGIN_ID, attachmentKey: store.attKey, attachmentItemID: store.attachmentID,
          content, updatedAt: new Date().toISOString()
        };
        const json = JSON.stringify(data);
        if (json === store.lastSavedJson) { store.dirty = false; break; }
        const myGen = ++store.writeGen; // 在等待写盘之前取代次，任何更晚的同步兜底/新保存都会让它过期
        if (debugEnabled && testWriteDelay > 0) await sleep(testWriteDelay);
        const applied = await atomicWrite(notePath(store.attKey), json, () => store.writeGen === myGen);
        if (applied === false) { log("stale save skipped " + store.attKey); break; }
        if (store.rev === revAtStart) {
          store.lastSavedJson = json; store.dirty = false;
        } else {
          store.dirty = true; store.pendingSave = true;
        }
        setStoreStatus(store, store.dirty ? "正在保存…" : ("已保存 " + stamp()));
        log("saved store " + store.attKey + " len=" + content.length + " rev=" + revAtStart);
      } while (store.pendingSave);
    } catch (e) {
      failed = true;
      logErr("saveStore", e);
      setStoreStatus(store, /NOTE_TOO_LONG/.test(String(e && e.message)) ? "笔记过长，未保存（内容仍在此页）" : "保存失败（内容仍在此页）");
      store.dirty = true;
    } finally {
      store.saving = false;
      if (store.inFlight === donePromise) store.inFlight = null;
      if (resolveDone) resolveDone();
    }
    if (!failed && store.dirty && !store.saveTimer) {
      store.saveTimer = window.setTimeout(() => { store.saveTimer = null; saveStore(store); }, 60);
    }
  }

  function scheduleSave(store) {
    store.dirty = true;
    setStoreStatus(store, "正在保存…");
    if (store.saving) { store.pendingSave = true; return; }
    if (store.saveTimer) window.clearTimeout(store.saveTimer);
    store.saveTimer = window.setTimeout(() => { store.saveTimer = null; saveStore(store); }, 400);
  }

  function flushStoreSync(store) {
    try {
      if (!store || !store.editable) return false;
      store.writeGen++; // 使仍在等待的旧异步写在替换前发现自己过期
      const content = store.content;
      if (content.length > MAX_NOTE_HTML) return false;
      const data = {
        version: 2, plugin: PLUGIN_ID, attachmentKey: store.attKey, attachmentItemID: store.attachmentID,
        content, updatedAt: new Date().toISOString()
      };
      const json = JSON.stringify(data);
      if (json === store.lastSavedJson) { store.dirty = false; return true; }
      syncWriteUTF8(notePath(store.attKey), json);
      store.lastSavedJson = json; store.dirty = false;
      log("flushSync saved " + store.attKey);
      return true;
    } catch (e) { logErr("flushStoreSync", e); return false; }
  }

  function onWindowUnload() {
    for (const store of stores.values()) {
      try {
        if (store.saveTimer) { window.clearTimeout(store.saveTimer); store.saveTimer = null; }
        if (store.dirty) flushStoreSync(store);
      } catch (e) {}
    }
  }

  /* ============================== 多视图共享与实时同步 ============================== */

  function updateEmptyState(view) {
    try {
      if (view.blockNote && view._exportRoot) {
        const n = view._exportRoot;
        const hasText = !!(n.textContent || "").trim();
        const hasContent = hasText || !!n.querySelector(".cq-quote-item");
        const cb0 = view.els.clearBtn;
        if (cb0) {
          cb0.style.visibility = hasContent ? "visible" : "hidden";
          if (!hasContent) { cb0.dataset.confirm = "0"; cb0.textContent = "清空"; }
        }
        return;
      }
      const n = view.els.notes;
      if (view.editor && n === view.editor) {
        const hasText = !!(n.textContent || "").trim();
        const hasContent = hasText || !!n.querySelector(".cq-quote-item");
        n.classList.toggle("is-empty", !hasContent);
        const cb0 = view.els.clearBtn;
        if (cb0) {
          cb0.style.visibility = hasContent ? "visible" : "hidden";
          if (!hasContent) { cb0.dataset.confirm = "0"; cb0.textContent = "清空"; }
        }
        return;
      }
      const hasText = getParagraphs(n).some((p) => !!(p.value || "").trim());
      const hasContent = hasText || !!n.querySelector(".cq-quote-item, blockquote, a.cq-backlink");
      n.classList.toggle("is-empty", !hasContent);
      const cb = view.els.clearBtn;
      if (cb) {
        cb.style.visibility = hasContent ? "visible" : "hidden";
        if (!hasContent) { cb.dataset.confirm = "0"; cb.textContent = "清空"; }
      }
    } catch (e) {}
  }

  function inNonEditable(node) {
    try {
      let el = node && node.nodeType === 1 ? node : node && node.parentElement;
      while (el && el.nodeType === 1) {
        const ce = el.getAttribute && el.getAttribute("contenteditable");
        if (ce === "true") return false;
        if (ce === "false") return true;
        el = el.parentElement;
      }
      return false;
    } catch (e) { return false; }
  }

  function isViewActive(view) {
    try {
      if (!view || view.destroyed || !view.els) return false;
      const ae = window.document.activeElement;
      if (!ae) return false;
      if (view.frame && ae === view.frame) { /* 焦点在内嵌编辑器 iframe 内 */ }
      else if (!view.els.notes || !view.els.notes.contains(ae)) return false;
      if (view._synthetic) return true;
      if (window.Zotero_Tabs && window.Zotero_Tabs.selectedID && window.Zotero_Tabs.selectedID !== view.tabID) return false;
      try { if (view.pane && view.pane.getClientRects().length === 0) return false; } catch (e) {}
      return true;
    } catch (e) { return false; }
  }

  function getActiveParagraph(view) {
    try {
      const notes = view.els.notes;
      const ae = window.document.activeElement;
      if (ae && notes.contains(ae) && (ae.tagName || "").toUpperCase() === "TEXTAREA" && ae.classList.contains("cq-paragraph")) return ae;
    } catch (e) {}
    return null;
  }

  function setCaretInParagraph(para, offset, where) {
    try {
      if ((para.tagName || "").toUpperCase() === "TEXTAREA") {
        try { para.focus(); } catch (e) {}
        let pos = where === "start" ? 0 : para.value.length;
        if (offset != null) pos = Math.max(0, Math.min(offset, para.value.length));
        try { para.setSelectionRange(pos, pos); } catch (e) {}
        return null;
      }
      const doc = para.ownerDocument;
      try { para.focus(); } catch (e) {}
      const sel = window.getSelection();
      if (!sel) return null;
      const nodes = [];
      const w = doc.createTreeWalker(para, window.NodeFilter.SHOW_TEXT, {
        acceptNode(n) { return inNonEditable(n) ? window.NodeFilter.FILTER_REJECT : window.NodeFilter.FILTER_ACCEPT; }
      });
      while (w.nextNode()) nodes.push(w.currentNode);
      const r = doc.createRange();
      if (where === "start") { r.selectNodeContents(para); r.collapse(true); }
      else if (where === "end" || offset == null) { r.selectNodeContents(para); r.collapse(false); }
      else {
        let rem = Math.max(0, offset); let placed = false;
        for (const n of nodes) {
          const len = (n.nodeValue || "").length;
          if (rem <= len) { r.setStart(n, rem); r.collapse(true); placed = true; break; }
          rem -= len;
        }
        if (!placed) { r.selectNodeContents(para); r.collapse(false); }
      }
      sel.removeAllRanges();
      sel.addRange(r);
      return r;
    } catch (e) { return null; }
  }

  function focusParagraphAt(para, where) {
    if (!para) return;
    const r = setCaretInParagraph(para, null, where || "end");
    try {
      if (r) {
        const v = para.closest(".cornell-notes-pane");
        // lastRange 由调用方 rememberRange/下一次 selectionchange 更新即可
      }
    } catch (e) {}
  }

  function paraOffset(para, container, offset) {
    try {
      const doc = para.ownerDocument;
      const rr = doc.createRange();
      rr.selectNodeContents(para);
      rr.setEnd(container, offset);
      return rr.toString().length;
    } catch (e) { return 0; }
  }

  function getSelectionOffsets(root) {
    try {
      const ae = window.document.activeElement;
      if (ae && root.contains(ae) && (ae.tagName || "").toUpperCase() === "TEXTAREA" && ae.classList.contains("cq-paragraph")) {
        const paras = getParagraphs(root);
        return { paraIndex: Math.max(0, paras.indexOf(ae)), start: ae.selectionStart || 0, end: ae.selectionEnd || 0 };
      }
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) return null;
      const r = sel.getRangeAt(0);
      if (!root.contains(r.startContainer) || !root.contains(r.endContainer)) return null;
      const se = r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement;
      const para = se && se.closest ? se.closest(".cq-paragraph") : null;
      if (!para || !root.contains(para)) return null;
      const paras = getParagraphs(root);
      return {
        paraIndex: Math.max(0, paras.indexOf(para)),
        start: paraOffset(para, r.startContainer, r.startOffset),
        end: r.collapsed ? paraOffset(para, r.startContainer, r.startOffset) : paraOffset(para, r.endContainer, r.endOffset)
      };
    } catch (e) { return null; }
  }

  function setSelectionOffsets(root, info) {
    try {
      const doc = root.ownerDocument;
      const paras = getParagraphs(root);
      if (!paras.length) return null;
      const idx = Math.min(Math.max((info && info.paraIndex) || 0, 0), paras.length - 1);
      const para = paras[idx];
      if ((para.tagName || "").toUpperCase() === "TEXTAREA") {
        try { para.focus(); } catch (e) {}
        const st = Math.max(0, Math.min((info && info.start) || 0, para.value.length));
        const en = Math.max(st, Math.min(info && info.end != null ? info.end : st, para.value.length));
        try { para.setSelectionRange(st, en); } catch (e) {}
        return null;
      }
      try { para.focus(); } catch (e) {}
      const nodes = [];
      const w = doc.createTreeWalker(para, window.NodeFilter.SHOW_TEXT, {
        acceptNode(n) { return inNonEditable(n) ? window.NodeFilter.FILTER_REJECT : window.NodeFilter.FILTER_ACCEPT; }
      });
      while (w.nextNode()) nodes.push(w.currentNode);
      const findPos = (target) => {
        let rem = Math.max(0, target || 0);
        for (const n of nodes) {
          const len = (n.nodeValue || "").length;
          if (rem <= len) return [n, rem];
          rem -= len;
        }
        if (nodes.length) { const last = nodes[nodes.length - 1]; return [last, (last.nodeValue || "").length]; }
        return [para, para.childNodes.length];
      };
      const r = doc.createRange();
      const [sn, so] = findPos(info ? info.start : 0);
      if (sn === para) { r.setStart(para, para.childNodes.length); r.collapse(true); }
      else {
        r.setStart(sn, so);
        if (info && info.end != null && info.end !== info.start) {
          const [en, eo] = findPos(info.end);
          if (en !== sn || eo >= so) r.setEnd(en, eo); else r.collapse(true);
        } else r.collapse(true);
      }
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      return r;
    } catch (e) { return null; }
  }

  function applyRemoteNow(view) {
    try {
      if (view.destroyed || view.composing || view.pendingRemote == null) return;
      const html = view.pendingRemote;
      view.pendingRemote = null;
      if (view.blockNote) {
        applyBlockNoteRemote(view, html);
        return;
      }
      if (view.editor) {
        renderFrameContent(view, html);
        updateEmptyState(view);
        return;
      }
      const notes = view.els.notes;
      const active = isViewActive(view);
      const sel = active ? getSelectionOffsets(notes) : null;
      renderNoteBlocks(notes, html, view.attKey);
      setParagraphsEditable(notes, !!view.store.editable);
      if (active && sel) {
        const rr = setSelectionOffsets(notes, sel);
        view.lastRange = rr ? rr.cloneRange() : null;
      } else {
        view.lastRange = null;
      }
      updateEmptyState(view);
    } catch (e) { logErr("applyRemoteNow", e); }
  }

  function scheduleRemoteApply(view) {
    if (view.remoteTimer || view.destroyed) return;
    view.remoteTimer = window.setTimeout(() => { view.remoteTimer = null; applyRemoteNow(view); }, 30);
  }

  function pushRemote(view, html) {
    if (view.destroyed) return;
    view.pendingRemote = html;
    if (isViewActive(view) && !view.composing) applyRemoteNow(view);
    else scheduleRemoteApply(view);
  }

  function flushRemote(view) {
    if (view.remoteTimer) { window.clearTimeout(view.remoteTimer); view.remoteTimer = null; }
    if (view._bnPollTimer) { window.clearInterval(view._bnPollTimer); view._bnPollTimer = null; }
    applyRemoteNow(view);
  }

  function applyLocalEdit(view, html) {
    const store = view && view.store;
    if (!store || !store.editable || view.destroyed) return;
    let content = html;
    if (view.blockNote) content = html || (view._exportRoot ? view._exportRoot.innerHTML : "");
    else if (view.editor) content = view.editor.innerHTML;
    else if (view.els && view.els.notes) content = serializeNoteBlocks(view.els.notes);
    store.content = content;
    store.rev++;
    store.dirty = true;
    scheduleSave(store);
    for (const other of store.views) {
      if (other !== view && !other.destroyed) pushRemote(other, content);
    }
  }

  function rememberRange(view) {
    // 段落是 textarea，光标位置直接读 selectionStart；不再依赖主窗口的 DOM Range
    try { getActiveParagraph(view); } catch (e) {}
  }

  function moveToParagraph(view, paraIndex, where, ev) {
    const paras = getParagraphs(view.els.notes);
    if (paraIndex < 0 || paraIndex >= paras.length) return false;
    view._forcedCaret = null;
    focusParagraphAt(paras[paraIndex], where);
    view.lastRange = null;
    try { ev.preventDefault(); ev.stopPropagation(); } catch (e) {}
    return true;
  }

  function handleArrowNavigation(view, ev) {
    try {
      if (ev.shiftKey || ev.ctrlKey || ev.altKey || ev.metaKey || ev.isComposing) return false;
      const para = getActiveParagraph(view);
      if (!para) return false;
      if (para.selectionStart !== para.selectionEnd) return false;
      const paras = getParagraphs(view.els.notes);
      const idx = paras.indexOf(para);
      if (idx < 0) return false;
      const val = para.value || "", pos = para.selectionStart || 0;
      if (ev.key === "ArrowLeft" && pos <= 0) return idx > 0 ? moveToParagraph(view, idx - 1, "end", ev) : false;
      if (ev.key === "ArrowRight" && pos >= val.length) return idx < paras.length - 1 ? moveToParagraph(view, idx + 1, "start", ev) : false;
      if (ev.key === "ArrowUp" && val.lastIndexOf("\n", pos - 1) === -1 && pos <= val.indexOf("\n") + (val.indexOf("\n") < 0 ? val.length + 1 : 0)) return idx > 0 ? moveToParagraph(view, idx - 1, "end", ev) : false;
      if (ev.key === "ArrowDown" && val.indexOf("\n", pos) === -1) return idx < paras.length - 1 ? moveToParagraph(view, idx + 1, "start", ev) : false;
    } catch (e) {}
    return false;
  }

  // 在 Zotero 主窗口里原生 Backspace/Delete 默认行为不可靠：这里自己按标准编辑器语义处理：
  // 有选区 → 删除选区；光标折叠 → 删除光标前(backward)或后(forward)的一个字符；删完走正常 input 同步/保存。
  function manualDelete(view, direction) {
    try {
      if (!view || view.destroyed || !view.store || !view.store.editable) return false;
      const notes = view.els.notes;
      const doc = window.document;
      const sel = window.getSelection();
      if (!sel) return false;
      let range = null;
      const fc = view._forcedCaret;
      if (fc && fc.node && fc.node.isConnected && notes.contains(fc.node)) {
        range = doc.createRange();
        if (fc.node.nodeType === 3) range.setStart(fc.node, Math.max(0, Math.min(fc.offset, (fc.node.nodeValue || "").length)));
        else range.setStart(fc.node, Math.max(0, Math.min(fc.offset, fc.node.childNodes.length)));
        range.collapse(true);
      } else if (sel.rangeCount) {
        range = sel.getRangeAt(0);
      }
      if (!range) return false;
      if (!notes.contains(range.startContainer) || !notes.contains(range.endContainer)) return false;
      const se = range.startContainer.nodeType === 1 ? range.startContainer : range.startContainer.parentElement;
      const para = se && se.closest ? se.closest(".cq-paragraph") : null;
      if (!para || !para.isContentEditable || !notes.contains(para)) return false;

      let caretInfo = null;
      if (!range.collapsed) {
        range.deleteContents();
        range.collapse(true);
        caretInfo = { node: range.startContainer, offset: range.startOffset };
      } else {
        const editableNodes = [];
        const walker = doc.createTreeWalker(para, window.NodeFilter.SHOW_TEXT, {
          acceptNode(n) { return inNonEditable(n) ? window.NodeFilter.FILTER_REJECT : window.NodeFilter.FILTER_ACCEPT; }
        });
        while (walker.nextNode()) { if ((walker.currentNode.nodeValue || "").length) editableNodes.push(walker.currentNode); }
        if (!editableNodes.length) return false;
        const cr = range.cloneRange();
        let tn = null, off = 0;
        if (range.startContainer.nodeType === 3) {
          tn = range.startContainer; off = range.startOffset;
          if (!para.contains(tn) || inNonEditable(tn)) return false;
        } else if (direction === "backward") {
          for (let i = editableNodes.length - 1; i >= 0; i--) {
            if (cr.comparePoint(editableNodes[i], 0) === -1) { tn = editableNodes[i]; off = (tn.nodeValue || "").length; break; }
          }
        } else {
          for (let i = 0; i < editableNodes.length; i++) {
            if (cr.comparePoint(editableNodes[i], 0) === 1) { tn = editableNodes[i]; off = 0; break; }
          }
        }
        if (!tn) return false;
        let str = tn.nodeValue || "";
        off = Math.max(0, Math.min(off, str.length));
        if (direction === "backward") {
          const idx = editableNodes.indexOf(tn);
          if (off === 0) {
            if (idx > 0) { tn = editableNodes[idx - 1]; str = tn.nodeValue || ""; off = str.length; }
            else return false;
          }
          if (off <= 0) return false;
          let start = off - 1;
          if (start > 0) {
            const c = str.charCodeAt(start);
            if (c >= 0xDC00 && c <= 0xDFFF) {
              const pc = str.charCodeAt(start - 1);
              if (pc >= 0xD800 && pc <= 0xDBFF) start--;
            }
          }
          tn.nodeValue = str.slice(0, start) + str.slice(off);
          caretInfo = { node: tn, offset: start };
        } else {
          const idx = editableNodes.indexOf(tn);
          if (off >= str.length) {
            if (idx >= 0 && idx + 1 < editableNodes.length) { tn = editableNodes[idx + 1]; str = tn.nodeValue || ""; off = 0; }
            else return false;
          }
          if (off >= str.length) return false;
          let end = off + 1;
          if (off < str.length - 1) {
            const c = str.charCodeAt(off);
            if (c >= 0xD800 && c <= 0xDBFF) {
              const nc = str.charCodeAt(off + 1);
              if (nc >= 0xDC00 && nc <= 0xDFFF) end++;
            }
          }
          tn.nodeValue = str.slice(0, off) + str.slice(end);
          caretInfo = { node: tn, offset: off };
        }
      }

      if (!(para.textContent || "").length) {
        para.textContent = "";
        para.appendChild(doc.createElement("br"));
        caretInfo = { node: para, offset: 0 };
      }
      updateEmptyState(view);
      applyLocalEdit(view, notes.innerHTML);
      try {
        try { para.focus(); } catch (e) {}
        const nr = doc.createRange();
        const node = caretInfo && caretInfo.node;
        if (node && node.isConnected && para.contains(node)) {
          if (node.nodeType === 3) nr.setStart(node, Math.max(0, Math.min(caretInfo.offset, (node.nodeValue || "").length)));
          else nr.setStart(node, Math.max(0, Math.min(caretInfo.offset, node.childNodes.length)));
        } else {
          nr.selectNodeContents(para);
          nr.collapse(true);
          caretInfo = { node: para, offset: 0 };
        }
        nr.collapse(true);
        sel.removeAllRanges();
        sel.addRange(nr);
        view.lastRange = nr.cloneRange();
        view._forcedCaret = caretInfo;
      } catch (e) {}
      log("manual delete " + direction + " tab=" + view.tabID);
      return true;
    } catch (e) { logErr("manualDelete", e); return false; }
  }

  /* ============================== 插入摘录 + 回链 + × 删除 ============================== */

  function splitParagraphAtRange(para, offset) {
    const doc = para.ownerDocument;
    const afterPara = createParagraph(doc);
    const val = para.value || "";
    const cut = Math.max(0, Math.min(typeof offset === "number" ? offset : val.length, val.length));
    afterPara.value = val.slice(cut);
    para.value = val.slice(0, cut);
    resizeParagraph(para); resizeParagraph(afterPara);
    return afterPara;
  }

  function insertQuote(view, quote) {
    if (!view || !quote || view.destroyed || !view.store || !view.store.editable) return false;
    if (view.blockNote) return blockNoteInsertQuote(view, quote, null);
    if (view.editor) return insertFrameQuote(view, quote, null);
    try {
      flushRemote(view);
      const doc = window.document;
      const notes = view.els.notes;
      const text = cleanQuote(quote.text || "");
      const comment = cleanAnnotationComment(quote.comment || "");
      if (!text && !comment) return false;
      const page = sanitizePage(quote.page);
      const pageIndex = Number.isInteger(quote.pageIndex) ? quote.pageIndex : null;
      const annKey = sanitizeAnnotationKey(quote.key);
      const pos = sanitizePosition(quote.position);
      ensureParagraphBoundaries(notes);

      let para = null, cut = 0;
      const activePara = getActiveParagraph(view);
      if (activePara && !view._appendQuote && notes.contains(activePara)) {
        para = activePara;
        cut = activePara.selectionStart || 0;
      } else {
        const ps = getParagraphs(notes);
        para = ps[ps.length - 1];
        cut = (para.value || "").length;
      }

      const item = el(doc, "div", "cq-quote-item");
      item.setAttribute("contenteditable", "false");
      item.setAttribute("draggable", "true");
      if (text) {
        const bq = el(doc, "blockquote", "cq-quote-block", text);
        bq.setAttribute("contenteditable", "false");
        item.appendChild(bq);
      }
      if (comment) {
        const cm = el(doc, "div", "cq-annotation-comment", comment);
        cm.setAttribute("contenteditable", "false");
        item.appendChild(cm);
      }
      const linkLine = el(doc, "div", "cq-link-line");
      linkLine.setAttribute("contenteditable", "false");
      const a = el(doc, "a", "cq-backlink");
      a.dataset.page = page;
      a.dataset.pageIndex = pageIndex !== null ? String(pageIndex) : "";
      a.dataset.annotation = annKey;
      a.dataset.position = pos ? encodePosition(pos) : "";
      a.setAttribute("href", buildBacklinkHref(view.attKey, page, annKey));
      a.textContent = "↩ 回到原文" + (page ? (" · 第 " + page + " 页") : "");
      a.title = "点击跳回原文选中位置";
      linkLine.appendChild(a);
      linkLine.appendChild(makeRemoveButton(doc));
      item.appendChild(linkLine);

      const afterPara = splitParagraphAtRange(para, cut);
      const parent = para.parentNode || notes;
      parent.insertBefore(item, para.nextSibling);
      parent.insertBefore(afterPara, item.nextSibling);
      ensureParagraphBoundaries(notes);
      resizeParagraph(para); resizeParagraph(afterPara);

      view._forcedCaret = null;
      const setCaret = () => {
        try {
          if (!afterPara.isConnected || view.destroyed) return;
          setCaretInParagraph(afterPara, 0, "start");
        } catch (e) {}
      };
      setCaret();
      window.setTimeout(setCaret, 0);

      updateEmptyState(view);
      applyLocalEdit(view, notes.innerHTML);
      log("quote inserted tab=" + view.tabID + " len=" + text.length + " comment=" + comment.length + " page=" + page + " ann=" + annKey);
      return true;
    } catch (e) { logErr("insertQuote", e); return false; }
  }

  /* ============================== 选区“引用文本”按钮与锚点 ============================== */

  function findViewForReader(reader) {
    try {
      if (reader) {
        if (reader.tabID && views.has(reader.tabID)) return views.get(reader.tabID);
        const attachmentID = reader.itemID || reader._itemID || (reader._item && reader._item.id) || null;
        if (attachmentID) {
          const selID = window.Zotero_Tabs && window.Zotero_Tabs.selectedID;
          if (selID && views.has(selID) && views.get(selID).attachmentID === attachmentID) return views.get(selID);
          for (const v of views.values()) if (v.attachmentID === attachmentID) return v;
        }
      }
    } catch (e) {}
    return null;
  }

  function onRenderTextSelectionPopup(event) {
    try {
      const doc = event && event.doc;
      const params = event && event.params;
      const anim = params && params.annotation;
      if (!doc || !anim || !anim.text || !anim.position) return;
      const view = findViewForReader(event.reader);
      if (!view || view.destroyed || !view.store || !view.store.editable) return;
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "toolbar-button wide-button cq-pick-btn";
      btn.dataset.cqPick = "1";
      btn.textContent = "引用文本";
      btn.title = "把选中的原文和回原文链接插入右侧笔记";
      btn.addEventListener("click", async (ev) => {
        try { ev.preventDefault(); ev.stopPropagation(); } catch (e) {}
        if (btn.disabled) return;
        await quoteSelectionToNote(view, anim, btn);
      });
      event.append(btn);
    } catch (e) { logErr("onRenderTextSelectionPopup", e); }
  }

  async function findExistingAnnotation(view, annotation, rawText) {
    try {
      const ids = await Zotero.DB.columnQueryAsync("SELECT itemID FROM itemAnnotations WHERE parentItemID=?", [view.attachmentID]);
      if (!ids || !ids.length) return null;
      const selPos = annotation.position || {};
      const selRects = JSON.stringify(selPos.rects || null);
      const selPaths = JSON.stringify(selPos.paths || null);
      for (const id of ids) {
        const it = await Zotero.Items.getAsync(id);
        if (!it || it.deleted) continue;
        let isAnn = false;
        try { isAnn = typeof it.isAnnotation === "function" && it.isAnnotation(); } catch (e) {}
        if (!isAnn || (it.annotationText || "") !== rawText) continue;
        let pos = null;
        try { pos = JSON.parse(it.annotationPosition || "null"); } catch (e) {}
        if (!pos || pos.pageIndex !== selPos.pageIndex) continue;
        if (JSON.stringify(pos.rects || null) === selRects && JSON.stringify(pos.paths || null) === selPaths) return it;
      }
    } catch (e) { logErr("findExistingAnnotation", e); }
    return null;
  }

  async function quoteSelectionToNote(view, annotation, btn) {
    if (!view || view.destroyed || view._quoting || views.get(view.tabID) !== view || !view.store || !view.store.editable) return;
    view._quoting = true;
    if (btn) { try { btn.disabled = true; btn.textContent = "正在插入…"; } catch (e) {} }
    try {
      const rawText = annotation && annotation.text ? String(annotation.text) : "";
      const text = cleanQuote(rawText);
      if (!text) { if (btn) { try { btn.textContent = "没有可引用的文字"; } catch (e) {} } return; }
      let page = sanitizePage(annotation.pageLabel);
      let pageIndex = null;
      if (annotation.position && Number.isInteger(annotation.position.pageIndex)) pageIndex = annotation.position.pageIndex + 1;
      if (!page && pageIndex !== null) page = String(pageIndex);
      // 不再创建永久高亮/批注！只把选区几何位置存入回链；点回链时由 Zotero 原生滚动并临时高亮 2 秒。
      const position = sanitizePosition(annotation.position);
      if (view.destroyed || views.get(view.tabID) !== view) return;
      const ok = insertQuote(view, { text, page, pageIndex, position, key: "" });
      if (ok) log("quote inserted with position=" + !!position + " tab=" + view.tabID);
      if (btn) { try { btn.textContent = ok ? "已插入 ✓" : "插入失败"; } catch (e) {} }
    } catch (e) {
      logErr("quoteSelectionToNote", e);
      if (btn) { try { btn.textContent = "插入失败"; } catch (_) {} }
    } finally { view._quoting = false; }
  }

  /* ============================== 导入左侧标注 / 拖拽标注块 ============================== */

  function annotationQuoteData(item) {
    try {
      if (!item) return null;
      let isAnn = false;
      try { isAnn = typeof item.isAnnotation === "function" && item.isAnnotation(); } catch (e) {}
      if (!isAnn) return null;
      const text = item.annotationText ? cleanQuote(item.annotationText) : "";
      const comment = cleanAnnotationComment(item.annotationComment || "");
      let position = null;
      try { position = sanitizePosition(JSON.parse(item.annotationPosition || "null")); } catch (e) {}
      let page = sanitizePage(item.annotationPageLabel);
      let pageIndex = position ? position.pageIndex + 1 : null;
      if (pageIndex === null && /^[0-9]{1,6}$/.test(page)) pageIndex = parseInt(page, 10);
      if (!page && pageIndex !== null) page = String(pageIndex);
      return { text, comment, page, pageIndex, position, key: sanitizeAnnotationKey(item.key) };
    } catch (e) { logErr("annotationQuoteData", e); return null; }
  }

  function insertAnnotationItem(view, item) {
    const data = annotationQuoteData(item);
    if (!data || (!data.text && !data.comment)) return false;
    return insertQuote(view, data);
  }

  async function importAllAnnotations(view, btn) {
    if (!view || view.destroyed || view._importing || !view.store || !view.store.editable) return;
    view._importing = true;
    if (btn) { btn.disabled = true; btn.textContent = "导入中…"; }
    let imported = 0, skipped = 0, failed = 0;
    try {
      const ids = await Zotero.DB.columnQueryAsync(
        "SELECT itemID FROM itemAnnotations WHERE parentItemID=? ORDER BY sortIndex, itemID", [view.attachmentID]
      );
      if (view.destroyed || views.get(view.tabID) !== view || !view.store.editable) return;
      const notes = view.els.notes;
      const existing = new Set();
      for (const a of Array.from(notes.querySelectorAll("a.cq-backlink"))) {
        const k = sanitizeAnnotationKey(a.dataset.annotation);
        if (k) existing.add(k);
      }
      view._forcedCaret = null;
      view._appendQuote = true;
      view.lastRange = null; // 一键导入统一按顺序追加到笔记末尾；原有笔记保留
      for (const id of (ids || [])) {
        try {
          const item = await Zotero.Items.getAsync(id);
          if (!item) continue;
          const key = sanitizeAnnotationKey(item.key);
          if (key && existing.has(key)) { skipped++; continue; }
          if (!insertAnnotationItem(view, item)) continue;
          imported++;
          if (key) existing.add(key);
          await sleep(0);
        } catch (e) { failed++; logErr("import annotation " + id, e); }
      }
      log("import annotations done imported=" + imported + " skipped=" + skipped + " failed=" + failed);
      if (btn) {
        btn.textContent = imported > 0 ? ("已导入 " + imported) : (skipped > 0 ? "无新标注" : "无标注");
      }
    } catch (e) {
      logErr("importAllAnnotations", e);
      if (btn) { try { btn.textContent = "导入失败"; } catch (_) {} }
    } finally {
      view._appendQuote = false;
      view._importing = false;
      window.setTimeout(() => { try { if (btn) { btn.disabled = false; btn.textContent = "导入标注"; } } catch (e) {} }, 1800);
    }
  }

  function attachReaderDrag(view) {
    let attempts = 0;
    const tryAttach = () => {
      if (!view || view.destroyed) return;
      try {
        const reader = Zotero.Reader.getByTabID(view.tabID);
        const doc = reader && reader._iframeWindow && reader._iframeWindow.document;
        if (!doc) {
          if (++attempts < 25) window.setTimeout(tryAttach, 300);
          return;
        }
        if (view._dragDoc === doc) return;
        if (view._dragDoc && view._dragHandler) {
          try { view._dragDoc.removeEventListener("dragstart", view._dragHandler); } catch (e) {}
        }
        view._dragDoc = doc;
        view._dragHandler = (ev) => {
          try {
            const t = ev.target;
            const card = t && t.closest ? t.closest("[data-sidebar-annotation-id]") : null;
            if (!card) return;
            const key = sanitizeAnnotationKey(card.getAttribute("data-sidebar-annotation-id"));
            if (!key || !ev.dataTransfer) return;
            ev.dataTransfer.setData(ANNOTATION_DRAG_MIME, key);
            view._leftDragKey = key;
            try { if (view.frame && view.frame.contentWindow) view.frame.contentWindow.postMessage({ type: "cq-left-drag-key", key }, "*"); } catch (e) {}
            try { ev.dataTransfer.effectAllowed = "copy"; } catch (e) {}
            log("annotation dragstart key=" + key + " tab=" + view.tabID);
          } catch (e) { logErr("reader dragstart", e); }
        };
        doc.addEventListener("dragstart", view._dragHandler);
        if (!view._leftDragEndHandler) {
          view._leftDragEndHandler = () => {
            view._leftDragKey = null;
            try { if (view.frame && view.frame.contentWindow) view.frame.contentWindow.postMessage({ type: "cq-clear-drag" }, "*"); } catch (e) {}
            try { clearFrameDrop(view); } catch (e) {}
          };
          doc.addEventListener("dragend", view._leftDragEndHandler, true);
        }
        log("reader drag listener attached tab=" + view.tabID);
      } catch (e) {
        if (++attempts < 25) window.setTimeout(tryAttach, 300);
      }
    };
    window.setTimeout(tryAttach, 250);
  }

  function rangeFromPointInNotes(view, x, y) {
    const notes = view.els.notes;
    const doc = window.document;
    let r = null;
    try {
      if (typeof doc.caretRangeFromPoint === "function") r = doc.caretRangeFromPoint(x, y);
      else if (typeof doc.caretPositionFromPoint === "function") {
        const p = doc.caretPositionFromPoint(x, y);
        if (p) { r = doc.createRange(); r.setStart(p.offsetNode, p.offset); r.collapse(true); }
      }
    } catch (e) {}
    let para = null;
    if (r && notes.contains(r.startContainer)) {
      const sc = r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement;
      para = sc && sc.closest ? sc.closest(".cq-paragraph") : null;
      if (para && ((para.tagName || "").toUpperCase() !== "TEXTAREA" || para.readOnly)) para = null;
      if (para && (!r.collapsed || !para.contains(r.endContainer))) {
        r = doc.createRange(); r.selectNodeContents(para); r.collapse(false);
      }
    }
    if (!para) {
      const ps = getParagraphs(notes);
      para = ps[ps.length - 1];
      if (!para) { para = createParagraph(doc); notes.appendChild(para); }
      r = doc.createRange(); r.selectNodeContents(para); r.collapse(false);
    }
    return r;
  }

  async function handleAnnotationDrop(view, ev) {
    try {
      const dt = ev.dataTransfer;
      if (!dt) return;
      const key = sanitizeAnnotationKey(dt.getData(ANNOTATION_DRAG_MIME));
      if (!key) return;
      const item = await Zotero.Items.getByLibraryAndKeyAsync(view.libraryID, key);
      if (!item) return;
      let isAnn = false;
      try { isAnn = typeof item.isAnnotation === "function" && item.isAnnotation(); } catch (e) {}
      if (!isAnn) return;
      if (view.destroyed || views.get(view.tabID) !== view || !view.store || !view.store.editable) return;
      flushRemote(view);
      view._forcedCaret = null;
      view.lastRange = rangeFromPointInNotes(view, ev.clientX, ev.clientY);
      const ok = insertAnnotationItem(view, item);
      log("annotation dropped key=" + key + " ok=" + ok + " tab=" + view.tabID);
    } catch (e) { logErr("handleAnnotationDrop", e); }
  }

  /* ============================== 导出为 Word 文档 (.docx) ============================== */

  function xmlEscape(s) {
    return String(s == null ? "" : s)
      .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&apos;");
  }

  function collectExportBlocks(notes) {
    const blocks = [];
    const pushText = (raw, type) => {
      const s = String(raw == null ? "" : raw).replace(/\u00a0/g, " ");
      const parts = s.split(/\r?\n/);
      for (const p of parts) {
        if (type === "normal") blocks.push({ type, text: p });
        else if (p.trim()) blocks.push({ type, text: p });
      }
    };
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) { pushText(node.nodeValue || "", "normal"); return; }
      if (node.nodeType !== 1) return;
      const eln = node;
      const cls = eln.classList || { contains: () => false };
      if (cls.contains("cq-annotation-comment")) { pushText(eln.textContent || "", "comment"); return; }
      if (cls.contains("cq-quote-item")) { for (const ch of Array.from(eln.childNodes)) walk(ch); return; }
      if (eln.tagName === "BLOCKQUOTE" && cls.contains("cq-quote-block")) { pushText(eln.textContent || "", "quote"); return; }
      if (eln.tagName === "A" && cls.contains("cq-backlink")) {
        blocks.push({ type: "link", text: (eln.textContent || "↩ 回到原文").trim(), href: eln.getAttribute("href") || "" });
        return;
      }
      if (cls.contains("cq-link-line")) {
        const a = eln.querySelector("a.cq-backlink");
        if (a) blocks.push({ type: "link", text: (a.textContent || "↩ 回到原文").trim(), href: a.getAttribute("href") || "" });
        return;
      }
      if (cls.contains("cq-after")) {
        const t = (eln.textContent || "").trim();
        if (t) pushText(t, "normal");
        return;
      }
      if (eln.tagName === "BR") return;
      const hasBlock = Array.from(eln.children || []).some((c) => ["P", "DIV", "BLOCKQUOTE"].includes(c.tagName));
      if (hasBlock) { for (const ch of Array.from(eln.childNodes)) walk(ch); }
      else { const t = eln.textContent || ""; if (t.trim()) pushText(t, "normal"); }
    };
    for (const ch of Array.from(notes.childNodes)) walk(ch);
    return blocks.filter((b) => b.type === "link" ? !!b.text : String(b.text || "").trim().length > 0);
  }

  let crcTableCache = null;
  function crc32(bytes) {
    if (!crcTableCache) {
      crcTableCache = new Uint32Array(256);
      for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
        crcTableCache[n] = c >>> 0;
      }
    }
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = crcTableCache[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function zipStoreBytes(files) {
    const enc = new TextEncoder();
    const now = new Date();
    const dosTime = ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5) | ((now.getSeconds() >> 1) & 31);
    const dosDate = (((Math.max(1980, now.getFullYear()) - 1980) & 127) << 9) | (((now.getMonth() + 1) & 15) << 5) | (now.getDate() & 31);
    const localParts = [], centralParts = [];
    let offset = 0;
    for (const f of files) {
      const name = enc.encode(f.name);
      const data = f.data;
      const crc = crc32(data);
      const lh = new Uint8Array(30 + name.length);
      const dv = new DataView(lh.buffer);
      dv.setUint32(0, 0x04034b50, true);
      dv.setUint16(4, 20, true); dv.setUint16(6, 0x0800, true); dv.setUint16(8, 0, true);
      dv.setUint16(10, dosTime, true); dv.setUint16(12, dosDate, true);
      dv.setUint32(14, crc, true); dv.setUint32(18, data.length, true); dv.setUint32(22, data.length, true);
      dv.setUint16(26, name.length, true); dv.setUint16(28, 0, true);
      lh.set(name, 30);
      localParts.push(lh, data);
      const ch = new Uint8Array(46 + name.length);
      const cv = new DataView(ch.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0x0800, true); cv.setUint16(10, 0, true);
      cv.setUint16(12, dosTime, true); cv.setUint16(14, dosDate, true);
      cv.setUint32(16, crc, true); cv.setUint32(20, data.length, true); cv.setUint32(24, data.length, true);
      cv.setUint16(28, name.length, true); cv.setUint16(30, 0, true); cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true); cv.setUint16(36, 0, true); cv.setUint32(38, 0, true); cv.setUint32(42, offset, true);
      ch.set(name, 46);
      centralParts.push(ch);
      offset += lh.length + data.length;
    }
    let cdSize = 0;
    for (const p of centralParts) cdSize += p.length;
    const eocd = new Uint8Array(22);
    const e = new DataView(eocd.buffer);
    e.setUint32(0, 0x06054b50, true); e.setUint16(4, 0, true); e.setUint16(6, 0, true);
    e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
    e.setUint32(12, cdSize, true); e.setUint32(16, offset, true); e.setUint16(20, 0, true);
    const out = new Uint8Array(offset + cdSize + 22);
    let pos = 0;
    for (const p of [...localParts, ...centralParts, eocd]) { out.set(p, pos); pos += p.length; }
    return out;
  }

  function buildDocxBytes(notesOrView, title) {
    const notes = notesOrView && notesOrView.els ? notesOrView.els.notes : notesOrView;
    const blocks = collectExportBlocks(notes);
    const rels = [], relMap = new Map();
    const getRel = (href) => {
      if (!href) return "";
      if (relMap.has(href)) return relMap.get(href);
      const id = "rId" + (relMap.size + 1);
      relMap.set(href, id);
      rels.push({ id, href });
      return id;
    };
    const run = (text) => `<w:r><w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r>`;
    let body = "";
    body += `<w:p><w:pPr><w:spacing w:after="240"/><w:jc w:val="center"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="32"/></w:rPr><w:t xml:space="preserve">${xmlEscape(title || "侧栏笔记")}</w:t></w:r></w:p>`;
    for (const b of blocks) {
      if (b.type === "quote") {
        body += `<w:p><w:pPr><w:pBdr><w:left w:val="single" w:sz="18" w:space="8" w:color="FFD400"/></w:pBdr><w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/><w:spacing w:before="120" w:after="60" w:line="340" w:lineRule="auto"/><w:ind w:left="284" w:right="120"/></w:pPr>${run(b.text)}</w:p>`;
      } else if (b.type === "comment") {
        body += `<w:p><w:pPr><w:pBdr><w:left w:val="single" w:sz="8" w:space="8" w:color="B0B0B0"/></w:pBdr><w:spacing w:after="120" w:line="340" w:lineRule="auto"/><w:ind w:left="284" w:right="120"/></w:pPr><w:r><w:rPr><w:b/><w:color w:val="555555"/></w:rPr><w:t xml:space="preserve">评论：</w:t></w:r>${run(b.text)}</w:p>`;
      } else if (b.type === "link") {
        const rid = getRel(b.href);
        const linkRun = `<w:r><w:rPr><w:color w:val="4072E5"/><w:u w:val="single"/><w:sz w:val="20"/></w:rPr><w:t xml:space="preserve">${xmlEscape(b.text)}</w:t></w:r>`;
        body += `<w:p><w:pPr><w:spacing w:after="160"/><w:ind w:left="284"/></w:pPr>${rid ? `<w:hyperlink r:id="${rid}">${linkRun}</w:hyperlink>` : linkRun}</w:p>`;
      } else if (String(b.text || "").trim()) {
        body += `<w:p><w:pPr><w:spacing w:after="120" w:line="360" w:lineRule="auto"/></w:pPr>${run(b.text)}</w:p>`;
      }
    }
    if (!blocks.length) body += `<w:p><w:r><w:t xml:space="preserve">（这篇笔记还是空的）</w:t></w:r></w:p>`;
    const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`;
    const relsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
      rels.map((r) => `<Relationship Id="${r.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${xmlEscape(r.href)}" TargetMode="External"/>`).join("") +
      `</Relationships>`;
    const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`;
    const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
    const enc = new TextEncoder();
    return zipStoreBytes([
      { name: "[Content_Types].xml", data: enc.encode(contentTypes) },
      { name: "_rels/.rels", data: enc.encode(rootRels) },
      { name: "word/document.xml", data: enc.encode(documentXml) },
      { name: "word/_rels/document.xml.rels", data: enc.encode(relsXml) }
    ]);
  }

  function writeBinaryFile(path, bytes) {
    const file = Components.classes["@mozilla.org/file/local;1"].createInstance(Components.interfaces.nsIFile);
    file.initWithPath(path);
    const stream = Components.classes["@mozilla.org/network/file-output-stream;1"].createInstance(Components.interfaces.nsIFileOutputStream);
    stream.init(file, 0x02 | 0x08 | 0x20, -1, 0);
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      const sub = bytes.subarray(i, Math.min(i + chunk, bytes.length));
      let bin = "";
      for (let j = 0; j < sub.length; j++) bin += String.fromCharCode(sub[j]);
      stream.write(bin, bin.length);
    }
    stream.close();
  }

  function getDefaultExportDir() {
    if (lastExportDir) return lastExportDir;
    try { const p = Zotero.Prefs.get("cornellNotes.lastExportDir"); if (p) { lastExportDir = p; return p; } } catch (e) {}
    try { const docs = Services.dirsvc.get("Docs", Components.interfaces.nsIFile); if (docs && docs.path) { lastExportDir = docs.path; return docs.path; } } catch (e) {}
    return Zotero.DataDirectory.dir;
  }

  function openExportDialog(view, btn) {
    try {
      if (!view || view.destroyed || !view.store) return;
      const doc = window.document;
      const existing = doc.getElementById("cq-export-overlay");
      if (existing) { try { existing.remove(); } catch (e) {} }
      let title = "侧栏笔记";
      try {
        const att = view.attachment;
        const parent = att && att.parentItemID ? Zotero.Items.get(att.parentItemID) : null;
        title = (parent && parent.getField("title")) || (att && att.getField("title")) || title;
      } catch (e) {}
      title = String(title).replace(/[\\/:*?"<>|\r\n]+/g, "_").trim().slice(0, 80) || "侧栏笔记";
      const baseName = (("侧栏笔记-" + title).replace(/[\\/:*?"<>|\r\n]+/g, "_").slice(0, 110)) || "侧栏笔记";

      const overlay = el(doc, "div", "cq-export-overlay");
      overlay.id = "cq-export-overlay";
      const dlg = el(doc, "div", "cq-export-dialog");
      dlg.setAttribute("role", "dialog");
      dlg.setAttribute("aria-modal", "true");
      dlg.setAttribute("aria-label", "导出侧栏笔记");
      dlg.appendChild(el(doc, "div", "cq-export-title", "导出侧栏笔记"));
      dlg.appendChild(el(doc, "div", "cq-export-file", "文件名：" + baseName + ".docx"));

      const dirRow = el(doc, "div", "cq-export-row");
      dirRow.appendChild(el(doc, "span", "cq-export-label", "导出目录"));
      const dirInput = el(doc, "input", "cq-export-path");
      dirInput.type = "text";
      dirInput.readOnly = true;
      dirInput.value = getDefaultExportDir();
      dirInput.title = dirInput.value;
      const chooseBtn = el(doc, "button", "", "选择文件夹…");
      chooseBtn.type = "button";
      dirRow.appendChild(dirInput);
      dirRow.appendChild(chooseBtn);
      dlg.appendChild(dirRow);

      const checkLabel = el(doc, "label", "cq-export-check");
      const cb = el(doc, "input", "");
      cb.type = "checkbox";
      cb.id = "cq-export-to-item";
      checkLabel.appendChild(cb);
      checkLabel.appendChild(doc.createTextNode("直接保存到这篇论文条目下（在文献库的论文条目里作为附件，可折叠展开）"));
      dlg.appendChild(checkLabel);

      const msg = el(doc, "div", "cq-export-msg", "");
      dlg.appendChild(msg);
      const actions = el(doc, "div", "cq-export-actions");
      const cancelBtn = el(doc, "button", "", "取消");
      cancelBtn.type = "button";
      const okBtn = el(doc, "button", "cq-export-primary", "导出");
      okBtn.type = "button";
      actions.appendChild(cancelBtn);
      actions.appendChild(okBtn);
      dlg.appendChild(actions);
      overlay.appendChild(dlg);
      doc.documentElement.appendChild(overlay);

      const onKey = (ev) => {
        if (ev.key === "Escape") {
          try { ev.preventDefault(); ev.stopPropagation(); } catch (e) {}
          close();
        }
      };
      const close = () => {
        try { overlay.remove(); } catch (e) {}
        try { doc.removeEventListener("keydown", onKey, true); } catch (e) {}
      };
      doc.addEventListener("keydown", onKey, true);
      overlay.addEventListener("mousedown", (ev) => { if (ev.target === overlay) close(); });
      cancelBtn.addEventListener("click", (ev) => { ev.preventDefault(); close(); });

      const sync = () => {
        const on = !!cb.checked;
        dirInput.disabled = on;
        chooseBtn.disabled = on;
        dirRow.classList.toggle("is-disabled", on);
      };
      cb.addEventListener("change", sync);

      chooseBtn.addEventListener("click", (ev) => {
        ev.preventDefault();
        try {
          const fp = Components.classes["@mozilla.org/filepicker;1"].createInstance(Components.interfaces.nsIFilePicker);
          fp.init(window, "选择导出目录", fp.modeGetFolder);
          try { const d = dirInput.value; if (d) fp.displayDirectory = Zotero.File.pathToFile(d); } catch (e) {}
          fp.open((rv) => {
            try {
              if (rv !== fp.returnCancel && fp.file && fp.file.path) {
                dirInput.value = fp.file.path;
                dirInput.title = fp.file.path;
                lastExportDir = fp.file.path;
                try { Zotero.Prefs.set("cornellNotes.lastExportDir", lastExportDir); } catch (e) {}
              }
            } catch (e) {}
          });
        } catch (e) {
          logErr("chooseExportDir", e);
          msg.textContent = "选择文件夹失败";
          msg.classList.add("is-error");
        }
      });

      okBtn.addEventListener("click", async (ev) => {
        ev.preventDefault();
        if (okBtn.disabled) return;
        okBtn.disabled = true; cancelBtn.disabled = true; chooseBtn.disabled = true;
        msg.classList.remove("is-error");
        msg.textContent = "正在导出…";
        try {
          const bytes = buildDocxBytes(view, title);
          if (cb.checked) {
            const parentID = (view.attachment && view.attachment.parentItemID) || (view.attachment && view.attachment.id);
            if (!parentID) throw new Error("找不到这篇论文的条目");
            const tmpPath = PathUtils.join(Zotero.DataDirectory.dir, "cornell-notes-export-" + Date.now() + ".docx");
            writeBinaryFile(tmpPath, bytes);
            let attItem = null;
            try {
              attItem = await Zotero.Attachments.importFromFile({
                file: tmpPath, parentItemID: parentID, title: baseName,
                contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
              });
            } finally {
              try { await IOUtils.remove(tmpPath, { ignoreAbsent: true }); } catch (e) {}
            }
            msg.textContent = "已保存到论文条目下（附件）：" + baseName + ".docx";
            log("exported attachment parentID=" + parentID + " key=" + (attItem && attItem.key));
          } else {
            const dir = String(dirInput.value || "").trim();
            if (!dir) throw new Error("请先选择导出目录");
            let filePath = PathUtils.join(dir, baseName + ".docx");
            let n = 1;
            while (await IOUtils.exists(filePath) && n < 300) {
              filePath = PathUtils.join(dir, baseName + " (" + n + ").docx");
              n++;
            }
            writeBinaryFile(filePath, bytes);
            lastExportDir = dir;
            try { Zotero.Prefs.set("cornellNotes.lastExportDir", lastExportDir); } catch (e) {}
            msg.textContent = "已导出到：" + filePath;
            log("exported docx path=" + filePath + " bytes=" + bytes.length);
          }
          okBtn.style.display = "none";
          cancelBtn.disabled = false;
          cancelBtn.textContent = "完成";
        } catch (e) {
          logErr("export dialog", e);
          msg.textContent = "导出失败：" + ((e && e.message) || "未知错误");
          msg.classList.add("is-error");
          okBtn.disabled = false; cancelBtn.disabled = false;
          chooseBtn.disabled = !!cb.checked;
        }
      });
      sync();
      try { okBtn.focus(); } catch (e) {}
    } catch (e) { logErr("openExportDialog", e); }
  }

  // 旧版回链（只有批注 key、没有 data-position）：打开笔记时若永久批注还在，
  // 就把位置抄进回链保存；之后永久批注被删，回链仍能滚动+临时高亮。
  async function upgradeLegacyBacklinks(view) {
    try {
      if (!view || view.destroyed || !view.store || !view.store.editable) return;
      if (!view.els || !view.els.notes) return;
      const links = Array.from(view.els.notes.querySelectorAll("a.cq-backlink")).filter((a) => !decodePosition(a.dataset.position) && sanitizeAnnotationKey(a.dataset.annotation));
      if (!links.length) return;
      let changed = false;
      for (const a of links) {
        try {
          const annItem = await Zotero.Items.getByLibraryAndKeyAsync(view.libraryID, sanitizeAnnotationKey(a.dataset.annotation));
          if (!annItem) continue;
          let p = null;
          try { p = JSON.parse(annItem.annotationPosition || "null"); } catch (e) {}
          const pos = sanitizePosition(p);
          if (pos) { a.dataset.position = encodePosition(pos); changed = true; }
        } catch (e) { logErr("upgradeLegacyBacklinks item", e); }
      }
      if (changed && !view.destroyed && view.store.editable && views.get(view.tabID) === view) {
        applyLocalEdit(view, view.els.notes.innerHTML);
        log("legacy backlink positions upgraded tab=" + view.tabID + " count=" + links.length);
      }
    } catch (e) { logErr("upgradeLegacyBacklinks", e); }
  }

  /* ============================== 视图 DOM 与事件 ============================== */

  const INTERNAL_MOVE_MIME = "application/x-cornell-block";

  function makeFrameParagraph(doc, text) {
    const p = doc.createElement("div");
    p.className = "cq-paragraph";
    p.setAttribute("contenteditable", "true");
    if (text) p.textContent = text; else p.appendChild(doc.createElement("br"));
    return p;
  }

  function isEditableFrameBlock(el) {
    return !!(el && el.nodeType === 1 && !el.classList.contains("cq-quote-item") && el.getAttribute("contenteditable") !== "false");
  }

  function getFrameBlocks(editor) {
    return Array.from(editor.children || []).filter((x) => x.nodeType === 1);
  }

  function ensureFrameParagraphBoundaries(editor) {
    const doc = editor.ownerDocument;
    if (!editor.firstElementChild || !isEditableFrameBlock(editor.firstElementChild)) {
      editor.insertBefore(makeFrameParagraph(doc), editor.firstChild);
    }
    if (!editor.lastElementChild || !isEditableFrameBlock(editor.lastElementChild)) {
      editor.appendChild(makeFrameParagraph(doc));
    }
  }

  function ensureFrameCardSurrounded(card) {
    const doc = card.ownerDocument, parent = card.parentNode;
    if (!card.previousElementSibling || !isEditableFrameBlock(card.previousElementSibling)) {
      parent.insertBefore(makeFrameParagraph(doc), card);
    }
    if (!card.nextElementSibling || !isEditableFrameBlock(card.nextElementSibling)) {
      parent.insertBefore(makeFrameParagraph(doc), card.nextSibling);
    }
  }

  function normalizeNoteFragment(html, attKey) {
    const doc = window.document;
    const out = doc.createElementNS(HTML_NS, "div");
    if (typeof html === "string" && html.trim() && html.length <= MAX_NOTE_HTML) {
      try {
        const tmp = doc.createElementNS(HTML_NS, "div");
        renderSafeContent(tmp, html, attKey);
        for (const bq of Array.from(tmp.querySelectorAll("blockquote.cq-quote-block"))) {
          if (bq.closest(".cq-quote-item")) continue;
          const wrap = el(doc, "div", "cq-quote-item");
          wrap.setAttribute("contenteditable", "false"); wrap.setAttribute("draggable", "true");
          bq.parentNode.insertBefore(wrap, bq); wrap.appendChild(bq);
          let nx = wrap.nextSibling;
          while (nx) {
            if (nx.nodeType === 1 && (nx.classList.contains("cq-link-line") || nx.classList.contains("cq-annotation-comment"))) {
              const n2 = nx.nextSibling; wrap.appendChild(nx); nx = n2;
            } else if (nx.nodeType === 3 && !String(nx.nodeValue || "").trim()) nx = nx.nextSibling;
            else break;
          }
        }
        let textBuf = "";
        const flush = () => {
          if (!textBuf) return;
          const norm = textBuf.replace(/\r/g, "").replace(/\u00a0/g, " ");
          textBuf = "";
          for (const rawLine of norm.split("\n")) {
            const line = rawLine.replace(/[ \t]+$/g, "");
            if (!line.trim()) continue;
            const p = makeFrameParagraph(doc, line);
            out.appendChild(p);
          }
        };
        const toText = (n) => {
          if (n.nodeType === 3) return n.nodeValue || "";
          if (n.nodeType !== 1) return "";
          if (n.tagName.toUpperCase() === "BR") return "\n";
          return Array.from(n.childNodes).map(toText).join("");
        };
        const walk = (node) => {
          if (node.nodeType === 3) { textBuf += node.nodeValue || ""; return; }
          if (node.nodeType !== 1) return;
          if (node.classList.contains("cq-quote-item")) {
            flush(); const card = node.cloneNode(true);
            card.setAttribute("contenteditable", "false"); card.setAttribute("draggable", "true");
            out.appendChild(card); return;
          }
          if (node.classList.contains("cq-paragraph")) {
            flush();
            const t = toText(node);
            for (const ln of t.replace(/\r/g, "").split("\n")) {
              if (ln.trim()) out.appendChild(makeFrameParagraph(doc, ln));
            }
            return;
          }
          const tag = (node.tagName || "").toUpperCase();
          if (tag === "BR") { textBuf += "\n"; return; }
          if (["P", "DIV", "LI"].includes(tag)) {
            textBuf += "\n"; for (const ch of Array.from(node.childNodes)) walk(ch); textBuf += "\n"; return;
          }
          for (const ch of Array.from(node.childNodes)) walk(ch);
        };
        for (const ch of Array.from(tmp.childNodes)) walk(ch);
        flush();
      } catch (e) { logErr("normalizeNoteFragment", e); }
    }
    // 确保块结构：首尾都是可编辑段落
    const kids = Array.from(out.children);
    if (!kids.length) out.appendChild(makeFrameParagraph(doc));
    else {
      if (!isEditableFrameBlock(out.firstElementChild)) out.insertBefore(makeFrameParagraph(doc), out.firstChild);
      if (!isEditableFrameBlock(out.lastElementChild)) out.appendChild(makeFrameParagraph(doc));
    }
    return out;
  }

  function renderFrameContent(view, html) {
    try {
      const editor = view.editor, doc = view.doc;
      if (!editor || !doc) return;
      const clean = normalizeNoteFragment(html, view.attKey);
      const frag = doc.createDocumentFragment();
      for (const ch of Array.from(clean.childNodes)) frag.appendChild(doc.importNode(ch, true));
      editor.textContent = "";
      editor.appendChild(frag);
      splitMultilineFrameParagraphs(editor);
      ensureFrameParagraphBoundaries(editor);
      editor.setAttribute("contenteditable", view.store && view.store.editable ? "true" : "false");
      const editable = !!(view.store && view.store.editable);
      for (const b of editor.querySelectorAll("button.cq-quote-remove")) { b.disabled = !editable; b.style.display = editable ? "" : "none"; }
      for (const card of editor.querySelectorAll(".cq-quote-item")) { card.setAttribute("draggable", editable ? "true" : "false"); }
      editor.classList.toggle("cq-readonly", !editable);
    } catch (e) { logErr("renderFrameContent", e); }
  }

  function splitMultilineFrameParagraphs(editor) {
    try {
      const doc = editor.ownerDocument;
      for (const block of getFrameBlocks(editor).filter(isEditableFrameBlock)) {
        const t = block.textContent || "";
        if (t.indexOf("\n") === -1) continue;
        const lines = t.replace(/\r/g, "").split("\n");
        block.textContent = lines[0] || "";
        if (!block.textContent) block.appendChild(doc.createElement("br"));
        let anchor = block;
        for (let i = 1; i < lines.length; i++) {
          const p = makeFrameParagraph(doc, lines[i]);
          block.parentNode.insertBefore(p, anchor.nextSibling);
          anchor = p;
        }
      }
    } catch (e) { logErr("splitMultilineFrameParagraphs", e); }
  }

  function buildFrameCard(doc, data, attKey) {
    const item = doc.createElement("div");
    item.className = "cq-quote-item";
    item.setAttribute("contenteditable", "false");
    item.setAttribute("draggable", "true");
    if (data.text) {
      const bq = doc.createElement("blockquote");
      bq.className = "cq-quote-block"; bq.setAttribute("contenteditable", "false"); bq.textContent = data.text;
      item.appendChild(bq);
    }
    if (data.comment) {
      const cm = doc.createElement("div");
      cm.className = "cq-annotation-comment"; cm.setAttribute("contenteditable", "false"); cm.textContent = data.comment;
      item.appendChild(cm);
    }
    const line = doc.createElement("div");
    line.className = "cq-link-line"; line.setAttribute("contenteditable", "false");
    const a = doc.createElement("a");
    a.className = "cq-backlink";
    a.dataset.page = data.page || "";
    a.dataset.pageIndex = data.pageIndex != null ? String(data.pageIndex) : "";
    a.dataset.annotation = data.key || "";
    a.dataset.position = data.position ? encodePosition(data.position) : "";
    a.setAttribute("href", buildBacklinkHref(attKey, data.page, data.key));
    a.textContent = "↩ 回到原文" + (data.page ? (" · 第 " + data.page + " 页") : "");
    a.title = "点击跳回原文选中位置";
    line.appendChild(a);
    const btn = doc.createElement("button");
    btn.type = "button"; btn.className = "cq-quote-remove"; btn.setAttribute("aria-label", "删除引用"); btn.title = "删除这条引用"; btn.textContent = "×";
    line.appendChild(btn);
    item.appendChild(line);
    return item;
  }

  function frameFocusBlock(view, block, where) {
    try {
      const doc = view.doc;
      if (!block) return;
      block.focus();
      const r = doc.createRange();
      r.selectNodeContents(block);
      r.collapse(where !== "end");
      const sel = doc.getSelection(); sel.removeAllRanges(); sel.addRange(r);
    } catch (e) {}
  }

  function insertFrameQuote(view, quote, opts) {
    try {
      if (!view || !view.editor || view.destroyed || !view.store || !view.store.editable) return false;
      const doc = view.doc, editor = view.editor;
      const text = cleanQuote(quote.text || ""), comment = cleanAnnotationComment(quote.comment || "");
      if (!text && !comment) return false;
      const data = {
        text, comment,
        page: sanitizePage(quote.page),
        pageIndex: Number.isInteger(quote.pageIndex) ? quote.pageIndex : null,
        key: sanitizeAnnotationKey(quote.key),
        position: sanitizePosition(quote.position)
      };
      const card = buildFrameCard(doc, data, view.attKey);
      const target = opts && opts.block && opts.block.isConnected && editor.contains(opts.block) ? opts.block : null;
      let afterBlock = null;
      if (target && opts.mode === "inside" && isEditableFrameBlock(target)) {
        const tail = splitEditableBlockAtCaret(view, target, opts.container, opts.offset);
        editor.insertBefore(card, tail);
      } else if (target) {
        if (opts.mode === "before") editor.insertBefore(card, target);
        else editor.insertBefore(card, target.nextSibling);
      } else {
        const blocks = getFrameBlocks(editor);
        const last = blocks[blocks.length - 1] || null;
        if (last) editor.insertBefore(card, last.nextSibling); else editor.appendChild(card);
      }
      ensureFrameCardSurrounded(card);
      ensureFrameParagraphBoundaries(editor);
      afterBlock = card.nextElementSibling && isEditableFrameBlock(card.nextElementSibling) ? card.nextElementSibling : null;
      if (afterBlock) frameFocusBlock(view, afterBlock, "start");
      updateEmptyState(view);
      applyLocalEdit(view, editor.innerHTML);
      log("frame quote inserted tab=" + view.tabID + " text=" + text.length + " comment=" + comment.length + " ann=" + data.key);
      return true;
    } catch (e) { logErr("insertFrameQuote", e); return false; }
  }

  function showFrameDrop(view, target) {
    try {
      for (const ch of Array.from(view.editor.children)) ch.classList.remove("drop-before", "drop-after");
      const doc = view.doc;
      let line = view._dropLine;
      if (!line || !line.isConnected) {
        line = doc.createElement("div");
        line.className = "cq-drop-line-frame";
        doc.body.appendChild(line);
        view._dropLine = line;
      }
      if (!target || !target.rect) { line.style.display = "none"; return; }
      const er = view.editor.getBoundingClientRect();
      const left = er.left + 18;
      const top = target.rect.top;
      line.style.display = "block";
      line.style.left = Math.max(0, left) + "px";
      line.style.width = Math.max(20, er.width - 36) + "px";
      line.style.top = Math.max(0, top - 2) + "px";
    } catch (e) {}
  }
  function clearFrameDrop(view) {
    try {
      if (view.editor) for (const ch of Array.from(view.editor.children)) ch.classList.remove("drop-before", "drop-after");
      if (view._dropLine) { view._dropLine.style.display = "none"; try { view._dropLine.remove(); } catch (e) {} view._dropLine = null; }
    } catch (e) {}
  }
  function computeFrameDropTarget(view, x, y) {
    try {
      const doc = view.doc, editor = view.editor;
      let r = null;
      if (typeof doc.caretRangeFromPoint === "function") r = doc.caretRangeFromPoint(x, y);
      else if (typeof doc.caretPositionFromPoint === "function") {
        const pos = doc.caretPositionFromPoint(x, y);
        if (pos) { r = doc.createRange(); r.setStart(pos.offsetNode, pos.offset); r.collapse(true); }
      }
      const rootEl = r ? (r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement) : null;
      const card = rootEl && rootEl.closest ? rootEl.closest(".cq-quote-item") : null;
      if (card && editor.contains(card)) {
        const cr = card.getBoundingClientRect();
        return { block: card, mode: y < cr.top + cr.height / 2 ? "before" : "after", rect: { left: cr.left, top: y < cr.top + cr.height / 2 ? cr.top : cr.bottom, width: cr.width, height: cr.height } };
      }
      const block = r ? editableFrameBlockFromNode(view, r.startContainer) : null;
      if (block && editor.contains(block)) {
        const blockRect = block.getBoundingClientRect();
        if (y > blockRect.bottom + 1) {
          return { block, mode: "after", rect: { left: blockRect.left, top: blockRect.bottom, width: blockRect.width, height: blockRect.height } };
        }
        if (y < blockRect.top - 1) {
          return { block, mode: "before", rect: { left: blockRect.left, top: blockRect.top, width: blockRect.width, height: blockRect.height } };
        }
        const rr = r.cloneRange(); rr.collapse(true);
        let rects = null;
        try { rects = rr.getClientRects(); } catch (e) {}
        let rect = rects && rects.length ? rects[0] : block.getBoundingClientRect();
        return {
          block, mode: "inside", container: r.startContainer, offset: r.startOffset,
          rect: { left: rect.left, top: rect.top, width: rect.width || 1, height: rect.height || 20 }
        };
      }
      const blocks = getFrameBlocks(editor);
      for (const b of blocks) {
        const r0 = b.getBoundingClientRect();
        if (y < r0.top + r0.height / 2) return { block: b, mode: "before", rect: { left: r0.left, top: r0.top, width: r0.width, height: r0.height } };
      }
      const last = blocks[blocks.length - 1] || null;
      const lr = last ? last.getBoundingClientRect() : null;
      return { block: last, mode: "after", rect: lr ? { left: lr.left, top: lr.bottom, width: lr.width, height: lr.height } : null };
    } catch (e) {
      return { block: null, mode: "after", rect: null };
    }
  }

  function splitEditableBlockAtCaret(view, block, container, offset) {
    const doc = view.doc;
    const afterBlock = makeFrameParagraph(doc);
    afterBlock.textContent = "";
    try {
      if (container && block.contains(container)) {
        const off = Math.max(0, Math.min(offset || 0, container.nodeType === 3 ? (container.nodeValue || "").length : container.childNodes.length));
        const r = doc.createRange();
        r.setStart(container, off);
        r.setEnd(block, block.childNodes.length);
        const frag = r.extractContents();
        afterBlock.appendChild(frag);
      }
    } catch (e) { logErr("splitEditableBlockAtCaret", e); }
    if (!(afterBlock.textContent || "").trim() && !afterBlock.querySelector("br")) { afterBlock.textContent = ""; afterBlock.appendChild(doc.createElement("br")); }
    if (!(block.textContent || "").trim() && !block.querySelector("br")) block.appendChild(doc.createElement("br"));
    block.parentNode.insertBefore(afterBlock, block.nextSibling);
    return afterBlock;
  }

  function computeFrameDropTargetByY(view, y) {
    const blocks = getFrameBlocks(view.editor);
    for (const b of blocks) {
      const r = b.getBoundingClientRect();
      if (y < r.top + r.height / 2) return { block: b, mode: "before" };
    }
    return { block: blocks[blocks.length - 1] || null, mode: "after" };
  }

  function moveFrameCardToTarget(view, card, target) {
    try {
      if (!view || !view.editor || !card || !card.isConnected || !target || !target.block) return false;
      if (target.block === card || card.contains(target.block)) return false;
      const editor = view.editor;
      if (target.mode === "inside" && isEditableFrameBlock(target.block)) {
        const afterBlock = splitEditableBlockAtCaret(view, target.block, target.container, target.offset);
        editor.insertBefore(card, afterBlock);
      } else if (target.mode === "before") editor.insertBefore(card, target.block);
      else editor.insertBefore(card, target.block.nextSibling);
      ensureFrameCardSurrounded(card);
      ensureFrameParagraphBoundaries(editor);
      updateEmptyState(view);
      applyLocalEdit(view, editor.innerHTML);
      return true;
    } catch (e) { logErr("moveFrameCardToTarget", e); return false; }
  }

  function editableFrameBlockFromNode(view, node) {
    try {
      let n = node && node.nodeType === 1 ? node : node && node.parentElement;
      while (n && n !== view.editor) {
        if (n.parentNode === view.editor) return isEditableFrameBlock(n) ? n : null;
        n = n.parentElement;
      }
    } catch (e) {}
    return null;
  }

  function frameHandleArrow(view, ev) {
    try {
      if (ev.shiftKey || ev.ctrlKey || ev.altKey || ev.metaKey || ev.isComposing) return false;
      if (!["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(ev.key)) return false;
      const doc = view.doc, sel = doc.getSelection();
      if (!sel || !sel.rangeCount || !sel.isCollapsed) return false;
      const r = sel.getRangeAt(0);
      const block = editableFrameBlockFromNode(view, r.startContainer);
      if (!block) return false;
      const blocks = getFrameBlocks(view.editor).filter(isEditableFrameBlock);
      const idx = blocks.indexOf(block);
      if (idx < 0) return false;
      const before = doc.createRange(); before.selectNodeContents(block); before.setEnd(r.startContainer, r.startOffset);
      const after = doc.createRange(); after.selectNodeContents(block); after.setStart(r.endContainer, r.endOffset);
      const atStart = before.toString().length === 0, atEnd = after.toString().length === 0;
      let dest = null, where = "start";
      if (ev.key === "ArrowLeft" && atStart && idx > 0) { dest = blocks[idx - 1]; where = "end"; }
      else if (ev.key === "ArrowRight" && atEnd && idx < blocks.length - 1) { dest = blocks[idx + 1]; where = "start"; }
      else if (ev.key === "ArrowUp" || ev.key === "ArrowDown") {
        let cr = null;
        try {
          const range = doc.createRange(); range.setStart(r.startContainer, r.startOffset); range.collapse(true);
          const rects = range.getClientRects(); const br = block.getBoundingClientRect();
          if (rects && rects.length) {
            if (ev.key === "ArrowUp" && rects[0].top <= br.top + 6 && idx > 0) { dest = blocks[idx - 1]; where = "end"; }
            if (ev.key === "ArrowDown" && rects[rects.length - 1].bottom >= br.bottom - 6 && idx < blocks.length - 1) { dest = blocks[idx + 1]; where = "start"; }
          }
        } catch (e) {}
      }
      if (!dest) return false;
      ev.preventDefault(); ev.stopPropagation();
      frameFocusBlock(view, dest, where);
      return true;
    } catch (e) { return false; }
  }

  function buildFrameSrcdoc(view) {
    let fg = "#202020", muted = "#777", accent = "#4072e5", quoteBar = "#f2c200", hover = "rgba(0,0,0,.05)", border = "rgba(0,0,0,.1)";
    try {
      const cs = window.getComputedStyle(view.pane);
      fg = cs.getPropertyValue("--cq-fg").trim() || cs.color || fg;
      muted = cs.getPropertyValue("--cq-muted").trim() || muted;
      accent = cs.getPropertyValue("--cq-accent").trim() || accent;
      quoteBar = cs.getPropertyValue("--cq-quote-bar").trim() || quoteBar;
      hover = cs.getPropertyValue("--cq-hover").trim() || hover;
      border = cs.getPropertyValue("--cq-border").trim() || border;
    } catch (e) {}
    const css = `
      *{box-sizing:border-box}
      html,body{margin:0;padding:0;height:100%;background:transparent;}
      body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei","PingFang SC",sans-serif;font-size:15px;line-height:1.8;color:${fg};}
      #editor{position:relative;height:100%;overflow-y:auto;padding:16px 18px 100px;outline:none;border:none;box-shadow:none;white-space:normal;word-break:break-word;cursor:text;caret-color:${fg};scrollbar-width:thin;}
      #editor.is-empty::before{content:attr(data-placeholder);position:absolute;left:18px;right:18px;top:16px;color:${muted};opacity:.85;white-space:pre-wrap;pointer-events:none;}
      #editor > div,#editor > p{margin:0 0 6px;min-height:1.8em;white-space:pre-wrap;word-break:break-word;outline:none;position:relative;}
      .cq-quote-item{display:block;margin:12px 0 8px;position:relative;cursor:grab;border:none;background:transparent;}
      .cq-quote-item.dragging{opacity:.35;}
      .cq-quote-block{margin:0;padding:10px 12px;border-left:3px solid ${quoteBar};background:${hover};border-radius:0 6px 6px 0;font-size:14px;line-height:1.75;white-space:pre-wrap;color:${fg};}
      .cq-annotation-comment{margin:8px 2px 0;padding:0;font-size:14px;line-height:1.7;color:${fg};white-space:pre-wrap;}
      .cq-link-line{display:flex;align-items:center;gap:10px;margin:8px 2px 2px;font-size:12.5px;line-height:1.6;}
      a.cq-backlink{color:${accent};text-decoration:none;cursor:pointer;}
      a.cq-backlink:hover{text-decoration:underline;}
      button.cq-quote-remove{border:none;background:transparent;color:${muted};font-size:16px;line-height:1;padding:2px 6px;margin-left:2px;border-radius:4px;cursor:pointer;}
      button.cq-quote-remove:hover{background:${hover};color:${fg};}
      .drop-before::before{content:"";position:absolute;left:0;right:0;top:-4px;height:3px;background:${accent};border-radius:2px;z-index:5;pointer-events:none;}
      .drop-after::after{content:"";position:absolute;left:0;right:0;bottom:-4px;height:3px;background:${accent};border-radius:2px;z-index:5;pointer-events:none;}
      .cq-drop-line-frame{position:fixed;height:3px;background:${accent};border-radius:2px;z-index:9999;pointer-events:none;box-shadow:0 0 0 1px rgba(255,255,255,.65);display:none;}
      .cq-readonly{cursor:default;}
    `;
    const ph = "在这里记笔记…\n（在左边选中文字后点「引用文本」，或把左侧标注拖进来；引用块可以按住上下拖动）";
    return "<!DOCTYPE html><html><head><meta charset='utf-8'><style>" + css + "</style></head><body><div id='editor' contenteditable='true' spellcheck='false' data-placeholder='" + ph.replace(/'/g, "&#39;") + "' class='is-empty'></div></body></html>";
  }

  function bindFrameEvents(view) {
    const doc = view.doc, editor = view.editor;
    const store = view.store;
    editor.addEventListener("keydown", (ev) => { frameHandleArrow(view, ev); });
    editor.addEventListener("beforeinput", () => {});
    editor.addEventListener("compositionstart", () => { view.composing = true; });
    editor.addEventListener("compositionend", () => { view.composing = false; });
    editor.addEventListener("input", () => {
      editor.classList.remove("is-empty");
      updateEmptyState(view);
      applyLocalEdit(view, editor.innerHTML);
    });
    editor.addEventListener("paste", (ev) => {
      try {
        const text = (ev.clipboardData || window.clipboardData).getData("text/plain");
        if (text == null) return;
        ev.preventDefault();
        const clean = String(text).replace(/\r\n/g, "\n");
        if (doc.execCommand) doc.execCommand("insertText", false, clean);
        else {
          const sel = doc.getSelection(); if (sel && sel.rangeCount) { sel.deleteFromDocument(); sel.getRangeAt(0).insertNode(doc.createTextNode(clean)); sel.collapseToEnd(); }
          editor.dispatchEvent(new Event("input", { bubbles: true }));
        }
      } catch (e) {}
    });
    editor.addEventListener("mousedown", (ev) => { if (ev.target === editor) { const ps = getFrameBlocks(editor).filter(isEditableFrameBlock); if (ps[0]) { ev.preventDefault(); frameFocusBlock(view, ps[0], "start"); } } });
    editor.addEventListener("dragstart", (ev) => {
      try {
        const card = ev.target && ev.target.closest ? ev.target.closest(".cq-quote-item") : null;
        if (!card || !editor.contains(card) || !(store && store.editable)) return;
        view._movingCard = card;
        card.classList.add("dragging");
        if (ev.dataTransfer) { ev.dataTransfer.setData(INTERNAL_MOVE_MIME, "1"); ev.dataTransfer.effectAllowed = "move"; }
      } catch (e) {}
    });
    editor.addEventListener("dragend", () => {
      try { if (view._movingCard) view._movingCard.classList.remove("dragging"); } catch (e) {}
      view._movingCard = null; clearFrameDrop(view);
    });
    const hasDragData = (ev) => {
      try { const types = ev.dataTransfer && ev.dataTransfer.types ? Array.from(ev.dataTransfer.types) : []; return types.includes(ANNOTATION_DRAG_MIME) || types.includes(INTERNAL_MOVE_MIME) || !!view._movingCard || !!view._leftDragKey; } catch (e) { return false; }
    };
    editor.addEventListener("dragover", (ev) => {
      if (!hasDragData(ev)) return;
      ev.preventDefault();
      const target = computeFrameDropTarget(view, ev.clientX, ev.clientY);
      view._dropTarget = target; showFrameDrop(view, target);
      try { if (ev.dataTransfer) ev.dataTransfer.dropEffect = view._movingCard ? "move" : "copy"; } catch (e) {}
    });
    editor.addEventListener("dragleave", (ev) => { try { if (ev.target === editor && !editor.contains(ev.relatedTarget)) { clearFrameDrop(view); view._dropTarget = null; } } catch (e) {} });
    editor.addEventListener("drop", async (ev) => {
      ev.preventDefault();
      const target = computeFrameDropTarget(view, ev.clientX, ev.clientY);
      clearFrameDrop(view); view._dropTarget = null;
      try {
        if (view._movingCard) {
          const card = view._movingCard; view._movingCard.classList.remove("dragging"); view._movingCard = null;
          if (moveFrameCardToTarget(view, card, target)) log("quote reordered tab=" + view.tabID);
          return;
        }
        let key = "";
        try { key = sanitizeAnnotationKey(ev.dataTransfer ? ev.dataTransfer.getData(ANNOTATION_DRAG_MIME) : ""); } catch (e) {}
        if (!key) key = sanitizeAnnotationKey(view._leftDragKey || "");
        view._leftDragKey = null;
        if (!key) return;
        const item = await Zotero.Items.getByLibraryAndKeyAsync(view.libraryID, key);
        if (!item) return;
        let isAnn = false; try { isAnn = typeof item.isAnnotation === "function" && item.isAnnotation(); } catch (e) {}
        if (!isAnn) return;
        const data = annotationQuoteData(item);
        if (!data) return;
        flushRemote(view);
        insertFrameQuote(view, data, { block: target ? target.block : null, mode: target ? target.mode : "after" });
        log("annotation dropped key=" + key + " tab=" + view.tabID);
      } catch (e) { logErr("frame drop", e); }
    });
    editor.addEventListener("click", async (ev) => {
      try {
        const t = ev.target;
        const rm = t && t.closest ? t.closest("button.cq-quote-remove") : null;
        if (rm) {
          ev.preventDefault(); ev.stopPropagation();
          if (!(store && store.editable)) return;
          const card = rm.closest(".cq-quote-item"); if (!card) return;
          const next = card.nextElementSibling, prev = card.previousElementSibling;
          card.remove();
          ensureFrameParagraphBoundaries(editor);
          updateEmptyState(view); applyLocalEdit(view, editor.innerHTML);
          const target = (next && next.isConnected && isEditableFrameBlock(next)) ? next : ((prev && prev.isConnected && isEditableFrameBlock(prev)) ? prev : (getFrameBlocks(editor).find(isEditableFrameBlock) || null));
          if (target) frameFocusBlock(view, target, next ? "start" : "end");
          log("quote removed tab=" + view.tabID);
          return;
        }
        const a = t && t.closest ? t.closest("a.cq-backlink") : null;
        if (!a) return;
        ev.preventDefault(); ev.stopPropagation();
        const pageIndex = parseInt(a.dataset.pageIndex, 10), page = parseInt(a.dataset.page, 10), ann = sanitizeAnnotationKey(a.dataset.annotation);
        const pageLabel = sanitizePage(a.dataset.page);
        let pos = decodePosition(a.dataset.position), loc = null;
        if (pos) loc = { position: pos };
        else {
          if (ann) {
            try {
              const annItem = await Zotero.Items.getByLibraryAndKeyAsync(view.libraryID, ann);
              if (annItem) {
                let pp = null; try { pp = JSON.parse(annItem.annotationPosition || "null"); } catch (e) {}
                const spos = sanitizePosition(pp);
                if (spos) { a.dataset.position = encodePosition(spos); pos = spos; loc = { position: spos }; if (store && store.editable) applyLocalEdit(view, editor.innerHTML); }
              }
            } catch (e) {}
          }
          if (!loc) {
            if (Number.isFinite(pageIndex) && pageIndex > 0) loc = { pageIndex: pageIndex - 1 };
            else if (pageLabel) loc = { pageLabel };
            else if (ann) loc = { annotationID: ann };
            else loc = {};
          }
        }
        await Zotero.Reader.open(view.attachmentID, loc);
        log("backlink clicked tab=" + view.tabID + " mode=" + (loc.position ? ("position pageIndex=" + loc.position.pageIndex) : JSON.stringify(loc)) + " ann=" + ann);
      } catch (e) { logErr("frame click", e); }
    });
    const e = view.els;
    e.clearBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      if (!(store && store.editable)) return;
      if (e.clearBtn.dataset.confirm !== "1") {
        e.clearBtn.dataset.confirm = "1"; e.clearBtn.textContent = "再点一次清空";
        if (view._clearTimer) window.clearTimeout(view._clearTimer);
        view._clearTimer = window.setTimeout(() => { try { if (!view.destroyed) { e.clearBtn.dataset.confirm = "0"; e.clearBtn.textContent = "清空"; } } catch (err) {} }, 2600);
        return;
      }
      if (view._clearTimer) { window.clearTimeout(view._clearTimer); view._clearTimer = null; }
      e.clearBtn.dataset.confirm = "0"; e.clearBtn.textContent = "清空";
      editor.textContent = "";
      const p = makeFrameParagraph(doc); editor.appendChild(p);
      updateEmptyState(view); applyLocalEdit(view, editor.innerHTML);
      try { frameFocusBlock(view, p, "start"); } catch (err) {}
      log("note cleared tab=" + view.tabID);
    });
    e.importBtn.addEventListener("click", (ev) => { ev.preventDefault(); importAllAnnotations(view, e.importBtn); });
    e.exportBtn.addEventListener("click", (ev) => { ev.preventDefault(); openExportDialog(view, e.exportBtn); });
  }

  function initFrameEditor(view) {
    try {
      if (view.destroyed) return;
      const doc = view.frame.contentDocument;
      const editor = doc && doc.getElementById("editor");
      if (!editor) { logErr("initFrameEditor", new Error("editor not found")); return; }
      view.doc = doc; view.editor = editor; view.els.notes = editor;
      renderFrameContent(view, view.store.content || "");
      bindFrameEvents(view);
      updateEmptyState(view);
      log("FRAME READY tab=" + view.tabID + " key=" + view.attKey + " blocks=" + editor.children.length + " cards=" + editor.querySelectorAll(".cq-quote-item").length);
    } catch (e) { logErr("initFrameEditor", e); }
  }

  function setupFrameEditor(view) {
    try {
      const frame = view.els.frame;
      view.frame = frame;
      if (view._frameStarted) return;
      view._frameStarted = true;
      let initTried = false;
      const start = () => {
        if (initTried || view.destroyed) return;
        initTried = true;
        try {
          const doc = frame.contentDocument;
          if (!doc) throw new Error("no frame document");
          doc.open();
          doc.write(buildFrameSrcdoc(view));
          doc.close();
        } catch (e) { logErr("write frame document", e); }
        try { initFrameEditor(view); } catch (e) { logErr("frame init", e); }
      };
      frame.addEventListener("load", () => { if (!initTried) start(); });
      start();
      log("frame document written tab=" + view.tabID);
    } catch (e) { logErr("setupFrameEditor", e); }
  }

  /* ============================== BlockNote 编辑器桥接（成熟开源块编辑器） ============================== */
  let blockNoteAssetCache = null;

  function getBlockNoteAssets() {
    if (!blockNoteAssetCache) {
      blockNoteAssetCache = (async () => {
        const root = window.CornellRootURI;
        if (!root) throw new Error("missing CornellRootURI");
        const js = await Zotero.File.getContentsAsync(root + "content/editor-bundle.js");
        const css = await Zotero.File.getContentsAsync(root + "content/editor-bundle.css");
        return {
          js: String(js || "").replace(/<\/script/gi, "<\\/script"),
          css: String(css || "").replace(/<\/style/gi, "<\\/style")
        };
      })();
    }
    return blockNoteAssetCache;
  }

  function getBlockNoteColors(view) {
    let fg = "#202124", muted = "#777777", accent = "#4072e5", quoteBar = "#f2c200", hover = "rgba(0,0,0,.045)", dark = false;
    try {
      const cs = window.getComputedStyle(view.pane);
      fg = (cs.getPropertyValue("--cq-fg") || cs.color || fg).trim();
      muted = (cs.getPropertyValue("--cq-muted") || muted).trim();
      accent = (cs.getPropertyValue("--cq-accent") || accent).trim();
      quoteBar = (cs.getPropertyValue("--cq-quote-bar") || quoteBar).trim();
      hover = (cs.getPropertyValue("--cq-hover") || hover).trim();
      let r = 32, g = 33, b = 36;
      const m = fg.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
      if (m) { r = +m[1]; g = +m[2]; b = +m[3]; }
      else {
        const h = fg.replace("#", "");
        if (h.length >= 6) { r = parseInt(h.slice(0, 2), 16); g = parseInt(h.slice(2, 4), 16); b = parseInt(h.slice(4, 6), 16); }
      }
      dark = (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5;
    } catch (e) {}
    return { fg, muted, accent, quoteBar, hover, dark };
  }

  function buildBlockNoteDoc(view, root, init) {
    const c = init.colors || {};
    const vars = ":root{--cq-fg:" + (c.fg || "#202124") + ";--cq-muted:" + (c.muted || "#777") + ";--cq-accent:" + (c.accent || "#4072e5") + ";--cq-quote-bar:" + (c.quoteBar || "#f2c200") + ";--cq-hover:" + (c.hover || "rgba(0,0,0,.045)") + ";}";
    const initJson = JSON.stringify(init).replace(/</g, "\\u003c").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
    return "<!DOCTYPE html><html><head><meta charset='utf-8'><style>" + vars + "</style></head><body><div id='root'></div><script>window.__CQ_INIT__=" + initJson + ";</script></body></html>";
  }

  function getBlockNoteApi(view) {
    try {
      if (!view || view.destroyed || !view.frame) return null;
      const w = view.frame.contentWindow;
      if (!w) return null;
      let wr = null;
      try { wr = w.wrappedJSObject || w; } catch (e) { wr = w; }
      const api = wr && wr.__CQ_EDITOR__;
      if (api && typeof api.isReady === "function" && api.isReady()) return api;
      return null;
    } catch (e) { return null; }
  }

  function blockNoteQuoteData(view, quote) {
    try {
      if (!quote) return null;
      const text = cleanQuote(quote.text || "");
      const comment = cleanAnnotationComment(quote.comment || "");
      if (!text && !comment) return null;
      const page = sanitizePage(quote.page);
      const pageIndex = Number.isInteger(quote.pageIndex) ? quote.pageIndex : null;
      const annKey = sanitizeAnnotationKey(quote.key);
      const pos = sanitizePosition(quote.position);
      const href = buildBacklinkHref(view.attKey, page, annKey);
      return {
        text, comment, page,
        pageIndex: pageIndex != null ? String(pageIndex) : "",
        annotationKey: annKey,
        positionEnc: pos ? encodePosition(pos) : "",
        href,
        linkText: "↩ 回到原文" + (page ? (" · 第 " + page + " 页") : ""),
        attKey: view.attKey
      };
    } catch (e) { logErr("blockNoteQuoteData", e); return null; }
  }

  function blockNoteInsertQuote(view, quote, opts) {
    try {
      const api = getBlockNoteApi(view);
      if (!api) { log("bn insertQuote not ready tab=" + view.tabID); return false; }
      const qd = blockNoteQuoteData(view, quote);
      if (!qd) return false;
      const ok = api.insertQuote(qd, opts || null);
      if (ok) log("bn quote inserted tab=" + view.tabID + " text=" + qd.text.length + " comment=" + qd.comment.length + " ann=" + qd.annotationKey);
      return !!ok;
    } catch (e) { logErr("blockNoteInsertQuote", e); return false; }
  }

  function applyBlockNoteRemote(view, html) {
    view._bnHtml = html;
    try { if (view._exportRoot) view._exportRoot.innerHTML = html; } catch (e) {}
    updateEmptyState(view);
    const api = getBlockNoteApi(view);
    if (!api) { view._bnPendingRemote = html; return; }
    try { api.setHtml(html || ""); } catch (e) { logErr("applyBlockNoteRemote", e); }
  }

  async function openBlockNoteBacklink(view, payload) {
    try {
      payload = payload || {};
      const pageIndex = parseInt(payload.pageIndex, 10);
      const ann = sanitizeAnnotationKey(payload.annotationKey);
      const pageLabel = sanitizePage(payload.page);
      let pos = decodePosition(payload.positionEnc);
      let loc = null;
      if (pos) loc = { position: pos };
      else {
        if (ann) {
          try {
            const annItem = await Zotero.Items.getByLibraryAndKeyAsync(view.libraryID, ann);
            if (annItem) {
              let pp = null;
              try { pp = JSON.parse(annItem.annotationPosition || "null"); } catch (e) {}
              const spos = sanitizePosition(pp);
              if (spos) loc = { position: spos };
            }
          } catch (e) { logErr("bn legacy annotation position", e); }
        }
        if (!loc) {
          if (Number.isFinite(pageIndex) && pageIndex > 0) loc = { pageIndex: pageIndex - 1 };
          else if (pageLabel) loc = { pageLabel };
          else if (ann) loc = { annotationID: ann };
          else loc = {};
        }
      }
      await Zotero.Reader.open(view.attachmentID, loc);
      log("bn backlink clicked tab=" + view.tabID + " mode=" + (loc.position ? ("position pageIndex=" + loc.position.pageIndex) : JSON.stringify(loc)) + " ann=" + ann);
    } catch (e) { logErr("openBlockNoteBacklink", e); }
  }

  async function handleBlockNoteDrop(view, data) {
    try {
      const key = sanitizeAnnotationKey(data && data.key);
      if (!key) return;
      const item = await Zotero.Items.getByLibraryAndKeyAsync(view.libraryID, key);
      if (!item) return;
      let isAnn = false;
      try { isAnn = typeof item.isAnnotation === "function" && item.isAnnotation(); } catch (e) {}
      if (!isAnn) return;
      const quote = annotationQuoteData(item);
      if (!quote) return;
      flushRemote(view);
      const opts = data.blockId ? { blockId: data.blockId, placement: data.placement === "before" ? "before" : "after" } : null;
      const ok = blockNoteInsertQuote(view, quote, opts);
      log("bn annotation dropped key=" + key + " ok=" + ok + " tab=" + view.tabID);
    } catch (e) { logErr("handleBlockNoteDrop", e); }
  }

  function handleBlockNoteMessage(view, data) {
    try {
      if (!data || data.token !== view.tabID) return;
      if (data.type === "cq-change") {
        const html = String(data.html || "");
        if (html === view._bnHtml) return;
        view._bnHtml = html;
        if (view._exportRoot) view._exportRoot.innerHTML = html;
        updateEmptyState(view);
        applyLocalEdit(view, html);
      } else if (data.type === "cq-open-backlink") {
        openBlockNoteBacklink(view, data.payload).catch((e) => logErr("bn backlink async", e));
      } else if (data.type === "cq-drop-annotation") {
        handleBlockNoteDrop(view, data).catch((e) => logErr("bn drop async", e));
      } else if (data.type === "cq-ping") {
        view._bnPinged = true;
        log("bn ping received tab=" + view.tabID);
      }
    } catch (e) { logErr("handleBlockNoteMessage", e); }
  }

  function waitForBlockNoteReady(view, started) {
    if (view.destroyed) return;
    const api = getBlockNoteApi(view);
    if (api) {
      view._bnReady = true;
      view._bnAttachMs = Date.now() - started;
      let blockCount = -1, blockTypes = "";
      try { blockCount = api._editor.document.length; blockTypes = api._editor.document.map((b) => b.type).join(","); } catch (e) {}
      log("BN READY tab=" + view.tabID + " ms=" + view._bnAttachMs + " blocks=" + blockCount + " types=" + blockTypes);
      startBlockNotePoll(view);
      if (view._bnPendingRemote != null) {
        const html = view._bnPendingRemote; view._bnPendingRemote = null;
        applyBlockNoteRemote(view, html);
      }
      return;
    }
    if (Date.now() - started > 15000) {
      logErr("waitForBlockNoteReady timeout", new Error("tab=" + view.tabID + " windowKeys=" + (() => { try { const w = view.frame.contentWindow; return Object.keys(w.wrappedJSObject || w).join(",").slice(0, 200); } catch (e) { return "err"; } })()));
      return;
    }
    window.setTimeout(() => waitForBlockNoteReady(view, started), 40);
  }

  function bindBlockNoteHeader(view) {
    if (view._bnHeaderBound) return;
    view._bnHeaderBound = true;
    const e = view.els, store = view.store;
    e.clearBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      if (!(store && store.editable)) return;
      if (e.clearBtn.dataset.confirm !== "1") {
        e.clearBtn.dataset.confirm = "1";
        e.clearBtn.textContent = "再点一次清空";
        if (view._clearTimer) window.clearTimeout(view._clearTimer);
        view._clearTimer = window.setTimeout(() => { try { if (!view.destroyed) { e.clearBtn.dataset.confirm = "0"; e.clearBtn.textContent = "清空"; } } catch (err) {} }, 2600);
        return;
      }
      if (view._clearTimer) { window.clearTimeout(view._clearTimer); view._clearTimer = null; }
      e.clearBtn.dataset.confirm = "0";
      e.clearBtn.textContent = "清空";
      const api = getBlockNoteApi(view);
      if (!api) return;
      const empty = '<div class="cq-block cq-paragraph"></div>';
      try { api.setHtml(""); } catch (err) { logErr("bn clear", err); }
      view._bnHtml = empty;
      if (view._exportRoot) view._exportRoot.innerHTML = empty;
      updateEmptyState(view);
      applyLocalEdit(view, empty);
      try { api.focus(); } catch (err) {}
      log("note cleared (BlockNote) tab=" + view.tabID);
    });
    e.importBtn.addEventListener("click", (ev) => { ev.preventDefault(); importAllAnnotations(view, e.importBtn); });
    e.exportBtn.addEventListener("click", (ev) => { ev.preventDefault(); openExportDialog(view, e.exportBtn); });
  }

  function startBlockNotePoll(view) {
    try {
      if (view._bnPollTimer) window.clearInterval(view._bnPollTimer);
      view._bnLastPollError = false;
      view._bnPollTimer = window.setInterval(() => {
        try {
          if (view.destroyed || !view.store || view.composing) return;
          const api = getBlockNoteApi(view);
          if (!api) return;
          if (api._suppress && api._suppress.current) return;
          const html = api.getHtml();
          if (typeof html === "string" && html && html !== view._bnHtml) {
            view._bnHtml = html;
            if (view._exportRoot) view._exportRoot.innerHTML = html;
            updateEmptyState(view);
            if (view.store.editable) applyLocalEdit(view, html);
          }
        } catch (e) { if (!view._bnLastPollError) { view._bnLastPollError = true; logErr("blockNote poll", e); } }
      }, 120);
    } catch (e) { logErr("startBlockNotePoll", e); }
  }

  function setupBlockNoteEditor(view) {
    try {
      view.blockNote = true;
      view.frame = view.els.frame;
      const store = view.store;
      const clean = normalizeNoteFragment(store.content || "", view.attKey);
      const root = window.document.createElementNS(HTML_NS, "div");
      for (const ch of Array.from(clean.childNodes)) root.appendChild(ch.cloneNode(true));
      view._exportRoot = root;
      view.els.notes = root;
      view._bnHtml = root.innerHTML;
      const colors = getBlockNoteColors(view);
      const init = { html: root.innerHTML, attKey: view.attKey, editable: !!(store && store.editable), dark: colors.dark, colors, token: view.tabID };
      view._bnInit = init;
      view._bnReady = false;
      view._bnMsgHandler = (ev) => {
        try { if (view.frame && ev.source === view.frame.contentWindow) handleBlockNoteMessage(view, ev.data); } catch (e) { logErr("bn message", e); }
      };
      window.addEventListener("message", view._bnMsgHandler);
      bindBlockNoteHeader(view);
      const t0 = Date.now();
      const extRoot = window.CornellRootURI;
      if (!extRoot) throw new Error("missing CornellRootURI");
      const doc = view.frame.contentDocument;
      doc.open();
      doc.write(buildBlockNoteDoc(view, extRoot, init));
      doc.close();
      const fw = view.frame.contentWindow;
      try {
        const wr = fw.wrappedJSObject || fw;
        wr.__CQ_NOTIFY__ = (msg) => { try { handleBlockNoteMessage(view, JSON.parse(JSON.stringify(msg))); } catch (e) { logErr("bn notify", e); } };
      } catch (e) { logErr("install bn notify", e); }
      Services.scriptloader.loadSubScript(extRoot + "content/editor-css.js", fw, { charset: "UTF-8" });
      Services.scriptloader.loadSubScript(extRoot + "content/editor-bundle.js", fw, { charset: "UTF-8" });
      log("bn document written tab=" + view.tabID + " root=" + String(extRoot).slice(0, 140) + " writeMs=" + (Date.now() - t0));
      waitForBlockNoteReady(view, t0);
    } catch (e) { logErr("setupBlockNoteEditor", e); }
  }

  function buildPane(view) {
    const doc = window.document;
    const pane = el(doc, "div", PANE_CLASS);
    pane.dataset.attachmentKey = view.attKey;
    const header = el(doc, "div", "cq-header");
    const title = el(doc, "span", "cq-title");
    try {
      const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 16 16");
      svg.setAttribute("width", "14");
      svg.setAttribute("height", "14");
      svg.setAttribute("fill", "none");
      svg.setAttribute("stroke", "currentColor");
      svg.setAttribute("stroke-width", "1.3");
      svg.setAttribute("stroke-linecap", "round");
      svg.setAttribute("stroke-linejoin", "round");
      svg.setAttribute("aria-hidden", "true");
      const p1 = doc.createElementNS("http://www.w3.org/2000/svg", "path");
      p1.setAttribute("d", "M9.5 2.75l3.75 3.75-7 7H2.5v-3.75z");
      const p2 = doc.createElementNS("http://www.w3.org/2000/svg", "path");
      p2.setAttribute("d", "M8 4.25l3.75 3.75");
      svg.appendChild(p1); svg.appendChild(p2);
      title.appendChild(svg);
    } catch (e) {}
    title.appendChild(doc.createTextNode("侧栏笔记插件"));
    header.appendChild(title);
    const actions = el(doc, "span", "cq-actions");
    const importBtn = el(doc, "button", "cq-import-btn", "导入标注");
    importBtn.type = "button";
    importBtn.title = "把左侧所有高亮/下划线及评论按原顺序导入到笔记末尾（已有笔记保留，已导入的自动跳过）";
    importBtn.setAttribute("aria-label", "导入左侧全部标注");
    actions.appendChild(importBtn);
    const exportBtn = el(doc, "button", "cq-export-btn", "导出");
    exportBtn.type = "button";
    exportBtn.title = "把右侧笔记导出为 Word 文档（.docx）";
    exportBtn.setAttribute("aria-label", "导出笔记为 Word 文档");
    actions.appendChild(exportBtn);
    const clearBtn = el(doc, "button", "cq-clear-btn", "清空");
    clearBtn.type = "button";
    clearBtn.title = "清空整页笔记（需再点一次确认）";
    clearBtn.setAttribute("aria-label", "清空整页笔记");
    clearBtn.style.visibility = "hidden";
    actions.appendChild(clearBtn);
    const status = el(doc, "span", "cq-status", "");
    actions.appendChild(status);
    header.appendChild(actions);
    pane.appendChild(header);
    const wrap = el(doc, "div", "cq-page-wrap");
    const page = el(doc, "div", "cq-page cq-page-frame");
    const frame = doc.createElementNS(HTML_NS, "iframe");
    frame.className = "cq-editor-frame";
    frame.setAttribute("title", "阅读笔记编辑区");
    frame.setAttribute("aria-label", "阅读笔记");
    frame.setAttribute("frameborder", "0");
    page.appendChild(frame);
    wrap.appendChild(page);
    pane.appendChild(wrap);
    return { pane, statusEl: status, frame, notes: null, page, clearBtn, importBtn, exportBtn };
  }

  function bindViewEvents(view) {
    const e = view.els;
    const doc = window.document;
    const notes = e.notes;
    const store = view.store;

    notes.addEventListener("focusin", () => { flushRemote(view); view._forcedCaret = null; });
    notes.addEventListener("keydown", (ev) => {
      flushRemote(view);
      if (ev.defaultPrevented || ev.isComposing) return;
      if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(ev.key)) {
        view._forcedCaret = null;
        if (handleArrowNavigation(view, ev)) return;
        return;
      }
      // Backspace / Delete / Enter / IME 全部交给原生 textarea，不再手动接管
    });
    notes.addEventListener("beforeinput", () => { flushRemote(view); });
    notes.addEventListener("compositionstart", () => { flushRemote(view); view.composing = true; });
    notes.addEventListener("compositionend", () => {
      view.composing = false;
      if (view.pendingRemote != null) scheduleRemoteApply(view);
    });

    notes.addEventListener("input", (ev) => {
      view._forcedCaret = null;
      try { if (ev.target && (ev.target.tagName || "").toUpperCase() === "TEXTAREA") resizeParagraph(ev.target); } catch (e) {}
      updateEmptyState(view);
      applyLocalEdit(view, notes.innerHTML);
    });
    notes.addEventListener("blur", () => { if (store.dirty) saveStore(store); });

    e.clearBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      if (!store.editable) return;
      if (e.clearBtn.dataset.confirm !== "1") {
        e.clearBtn.dataset.confirm = "1";
        e.clearBtn.textContent = "再点一次清空";
        if (view._clearTimer) window.clearTimeout(view._clearTimer);
        view._clearTimer = window.setTimeout(() => {
          try { if (!view.destroyed) { e.clearBtn.dataset.confirm = "0"; e.clearBtn.textContent = "清空"; } } catch (err) {}
        }, 2600);
        return;
      }
      if (view._clearTimer) { window.clearTimeout(view._clearTimer); view._clearTimer = null; }
      e.clearBtn.dataset.confirm = "0";
      e.clearBtn.textContent = "清空";
      notes.textContent = "";
      const fresh = createParagraph(doc);
      fresh.setAttribute("contenteditable", store.editable ? "true" : "false");
      notes.appendChild(fresh);
      updateEmptyState(view);
      applyLocalEdit(view, notes.innerHTML);
      try { fresh.focus(); } catch (err) {}
      log("note cleared tab=" + view.tabID);
    });
    e.importBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      importAllAnnotations(view, e.importBtn);
    });
    e.exportBtn.addEventListener("click", (ev) => {
      ev.preventDefault();
      openExportDialog(view, e.exportBtn);
    });

    // textarea 原生只接受纯文本粘贴，不再拦截
    notes.addEventListener("dragover", (ev) => {
      try {
        const types = ev.dataTransfer && ev.dataTransfer.types ? Array.from(ev.dataTransfer.types) : [];
        ev.preventDefault();
        if (types.includes(ANNOTATION_DRAG_MIME)) ev.dataTransfer.dropEffect = "copy";
        else if (ev.dataTransfer) ev.dataTransfer.dropEffect = "none";
      } catch (e) { ev.preventDefault(); }
    });
    notes.addEventListener("drop", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      handleAnnotationDrop(view, ev);
    });

    view._selHandler = () => rememberRange(view);
    doc.addEventListener("selectionchange", view._selHandler);
    notes.addEventListener("keyup", () => rememberRange(view));
    notes.addEventListener("mouseup", () => rememberRange(view));

    e.page.addEventListener("mousedown", (ev) => {
      if (ev.target !== e.page) return;
      flushRemote(view);
      view._forcedCaret = null;
      ev.preventDefault();
      const ps = getParagraphs(notes);
      const target = ps[ps.length - 1] || null;
      if (target && (target.tagName || "").toUpperCase() === "TEXTAREA" && !target.readOnly) focusParagraphAt(target, "end");
    });

    notes.addEventListener("mousedown", (ev) => {
      flushRemote(view);
      view._forcedCaret = null;
      const t = ev.target;
      if (t === notes) {
        ev.preventDefault();
        const ps = getParagraphs(notes);
        if (!ps.length) return;
        let best = ps[0], bestDist = Infinity;
        for (const p of ps) {
          const r = p.getBoundingClientRect();
          const d = ev.clientY < r.top ? r.top - ev.clientY : (ev.clientY > r.bottom ? ev.clientY - r.bottom : 0);
          if (d < bestDist) { bestDist = d; best = p; }
        }
        if ((best.tagName || "").toUpperCase() === "TEXTAREA" && !best.readOnly) {
          const r = best.getBoundingClientRect();
          focusParagraphAt(best, ev.clientY < r.top ? "start" : "end");
        }
        return;
      }
      if (t && t.closest && t.closest("button.cq-quote-remove")) { ev.preventDefault(); return; }
      const a = t && t.closest ? t.closest("a.cq-backlink") : null;
      if (a) ev.preventDefault(); // 不让点回链把光标放进链接内部
    }, true);

    notes.addEventListener("click", async (ev) => {
      const t = ev.target;
      const rm = t && t.closest ? t.closest("button.cq-quote-remove") : null;
      if (rm) {
        ev.preventDefault(); ev.stopPropagation();
        if (!view.store || !view.store.editable) return;
        const wrap = rm.closest(".cq-quote-item");
        let next = null;
        if (wrap) {
          next = wrap.nextElementSibling;
          wrap.remove();
        } else {
          const line = rm.closest(".cq-link-line");
          if (!line) return;
          const bq = line.previousElementSibling;
          if (bq && bq.classList && bq.classList.contains("cq-quote-block")) bq.remove();
          next = line.nextElementSibling;
          line.remove();
        }
        updateEmptyState(view);
        applyLocalEdit(view, notes.innerHTML);
        ensureParagraphBoundaries(notes);
        log("quote removed tab=" + view.tabID);
        try {
          let target = next && next.isConnected && next.classList && next.classList.contains("cq-paragraph") ? next : null;
          if (!target) { const ps = getParagraphs(notes); target = ps[ps.length - 1] || null; }
          if (target && (target.tagName || "").toUpperCase() === "TEXTAREA") focusParagraphAt(target, "start");
        } catch (err) {}
        return;
      }
      const a = t && t.closest ? t.closest("a.cq-backlink") : null;
      if (!a) return;
      ev.preventDefault(); ev.stopPropagation();
      const pageIndex = parseInt(a.dataset.pageIndex, 10);
      const page = parseInt(a.dataset.page, 10);
      const ann = sanitizeAnnotationKey(a.dataset.annotation);
      try {
        const pageLabel = sanitizePage(a.dataset.page);
        let pos = decodePosition(a.dataset.position);
        let loc = null;
        // 1) 新回链：直接按存下来的文字位置跳转；Zotero 原生会滚动到该处并临时高亮 2 秒
        if (pos) loc = { position: pos };
        else {
          // 2) 旧回链兼容：如果那条永久批注还在，就读取它的位置并写回回链；
          //    以后即使永久批注被删掉，也还能按位置滚动+临时高亮
          if (ann) {
            try {
              const annItem = await Zotero.Items.getByLibraryAndKeyAsync(view.libraryID, ann);
              if (annItem) {
                let p = null;
                try { p = JSON.parse(annItem.annotationPosition || "null"); } catch (e) {}
                const spos = sanitizePosition(p);
                if (spos) {
                  a.dataset.position = encodePosition(spos);
                  pos = spos;
                  loc = { position: spos };
                  if (view.store && view.store.editable) applyLocalEdit(view, notes.innerHTML);
                }
              }
            } catch (e) { logErr("read legacy annotation position", e); }
          }
          // 3) 实在没有位置（例如旧版永久高亮已经被删）：至少按页码跳过去，不再整个没反应
          if (!loc) {
            if (Number.isFinite(pageIndex) && pageIndex > 0) loc = { pageIndex: pageIndex - 1 };
            else if (pageLabel) loc = { pageLabel: pageLabel };
            else if (ann) loc = { annotationID: ann };
            else loc = {};
          }
        }
        await Zotero.Reader.open(view.attachmentID, loc);
        log("backlink clicked tab=" + view.tabID + " mode=" + (loc.position ? ("position pageIndex=" + loc.position.pageIndex) : JSON.stringify(loc)) + " ann=" + ann);
      } catch (err) { logErr("Reader.open", err); }
    }, true);
  }

  function attachView(tabID, store) {
    try {
      if (destroyed) return null;
      const doc = window.document;
      const container = doc.getElementById(tabID);
      if (!container || views.has(tabID)) return null;
      ensureStyle(doc);
      container.style.display = "flex";
      container.style.flexDirection = "row";
      container.style.position = "relative";
      const browser = container.querySelector("browser.reader");
      if (browser) { browser.style.flex = "1 1 auto"; try { browser.setAttribute("flex", "1"); } catch (e) {} }

      const view = {
        tabID, store, attachmentID: store.attachmentID, attKey: store.attKey,
        attachment: store.attachment, libraryID: store.libraryID,
        els: null, pane: null, lastRange: null, destroyed: false, _quoting: false, composing: false,
        pendingRemote: null, remoteTimer: null, _selHandler: null, _synthetic: String(tabID).startsWith("cornell-selftest")
      };
      view.els = buildPane(view);
      view.pane = view.els.pane;
      if (view.els.frame) {
        view.isFrame = true;
        container.appendChild(view.pane);
        view.els.statusEl.textContent = store.status || "";
        views.set(tabID, view);
        store.views.add(view);
        setupBlockNoteEditor(view);
        attachReaderDrag(view);
        log("VIEW ATTACHED (BlockNote) tab=" + tabID + " key=" + store.attKey + " views=" + store.views.size + " editable=" + store.editable + " contentLen=" + (store.content || "").length);
        return view;
      }
      renderNoteBlocks(view.els.notes, store.content || "", store.attKey);
      setParagraphsEditable(view.els.notes, !!store.editable);
      view.els.statusEl.textContent = store.status || "";
      updateEmptyState(view);
      bindViewEvents(view);
      container.appendChild(view.pane);
      views.set(tabID, view);
      store.views.add(view);
      attachReaderDrag(view);
      window.setTimeout(() => { try { if (!view.destroyed) upgradeLegacyBacklinks(view); } catch (e) {} }, 120);
      log("VIEW ATTACHED tab=" + tabID + " key=" + store.attKey + " views=" + store.views.size + " editable=" + store.editable +
        " removeBtns=" + view.els.notes.querySelectorAll("button.cq-quote-remove").length + " contentLen=" + (store.content || "").length);
      try {
        const cs = window.getComputedStyle(view.pane);
        log("VIEW THEME bg=" + cs.backgroundColor + " fg=" + cs.color + " accent=" + cs.getPropertyValue("--cq-accent").trim());
      } catch (e) {}
      return view;
    } catch (e) { logErr("attachView", e); return null; }
  }

  async function destroyView(tabID, removeDom) {
    const view = views.get(tabID);
    if (!view) return;
    view.destroyed = true;
    views.delete(tabID);
    if (view.remoteTimer) { window.clearTimeout(view.remoteTimer); view.remoteTimer = null; }
    if (view._clearTimer) { window.clearTimeout(view._clearTimer); view._clearTimer = null; }
    try { if (view._dragDoc && view._dragHandler) view._dragDoc.removeEventListener("dragstart", view._dragHandler); } catch (e) {}
    view._dragDoc = null; view._dragHandler = null;
    try { if (view._bnMsgHandler) window.removeEventListener("message", view._bnMsgHandler); } catch (e) {}
    view._bnMsgHandler = null;
    view.pendingRemote = null;
    try { if (view._selHandler) window.document.removeEventListener("selectionchange", view._selHandler); } catch (e) {}
    const store = view.store;
    if (store) store.views.delete(view);
    if (store && store.views.size === 0) {
      if (store.saveTimer) { window.clearTimeout(store.saveTimer); store.saveTimer = null; }
      try { if (store.dirty) await saveStore(store); } catch (e) {}
      try { if (store.inFlight) await store.inFlight; } catch (e) {}
      try { if (store.dirty && store.views.size === 0) await saveStore(store); } catch (e) {}
      try { if (store.inFlight) await store.inFlight; } catch (e) {}
      try { if (store.dirty && store.views.size === 0 && !store.saving) flushStoreSync(store); } catch (e) {}
      // 只有确认已经保存成功（dirty=false 且没有在途写）才丢弃内存里的 store；
      // 保存失败时保留该 store（含未保存内容和错误状态），下次打开同一篇时继续重试保存。
      if (store.views.size === 0 && !store.dirty && !store.saving) stores.delete(store.attKey);
      else if (store.views.size === 0) log("store kept with unsaved content after save failure: " + store.attKey);
    }
    if (removeDom !== false) {
      try {
        const container = window.document.getElementById(tabID);
        if (view.pane && view.pane.parentNode) view.pane.parentNode.removeChild(view.pane);
        if (container) {
          const browser = container.querySelector("browser.reader");
          if (browser) { browser.style.flex = ""; try { browser.removeAttribute("flex"); } catch (e) {} }
          container.style.display = ""; container.style.flexDirection = ""; container.style.position = "";
        }
      } catch (e) {}
    }
    log("VIEW REMOVED " + tabID + " left=" + (store ? store.views.size : 0));
  }

  /* ============================== 侧栏生命周期 ============================== */

  function getReaderTabs() {
    try { return (window.Zotero_Tabs && window.Zotero_Tabs._tabs) || []; } catch (e) { return []; }
  }

  async function ensurePane(tabID) {
    if (destroyed || !inited || views.has(tabID)) return;
    try {
      const doc = window.document;
      const container = doc.getElementById(tabID);
      if (!container) return;
      if (container.querySelector("." + PANE_CLASS)) return;
      let browser = null;
      for (let i = 0; i < 15; i++) {
        browser = container.querySelector("browser.reader");
        if (browser) break;
        await sleep(200);
      }
      if (!browser || destroyed || views.has(tabID)) return;

      let reader = null, attachmentID = null;
      try {
        reader = Zotero.Reader.getByTabID(tabID);
        if (reader) attachmentID = reader.itemID || reader._itemID || (reader._item && reader._item.id) || null;
      } catch (e) { logErr("Reader.getByTabID", e); }
      if (!attachmentID) {
        try {
          const t = getReaderTabs().find((x) => x.id === tabID);
          const data = (t && t.data) || {};
          attachmentID = data.itemID || data.attachmentID || null;
        } catch (e) {}
      }
      if (!attachmentID) { log("ensurePane: tab=" + tabID + " no attachmentID"); return; }
      const att = Zotero.Items.get(attachmentID);
      if (!att || !KEY_RE.test(String(att.key || ""))) { log("ensurePane: bad attachment"); return; }
      if (destroyed || views.has(tabID)) return;

      const store = getOrCreateStore(att);
      await store.loadPromise;
      if (destroyed || views.has(tabID) || !doc.getElementById(tabID)) return;
      // await 期间映射可能已被并发清理；重新取当前有效的 store，避免挂到孤儿 store 形成两份互相覆盖
      let currentStore = stores.get(att.key);
      if (!currentStore) {
        currentStore = getOrCreateStore(att);
        await currentStore.loadPromise;
        if (destroyed || views.has(tabID) || !doc.getElementById(tabID)) return;
        currentStore = stores.get(att.key) || currentStore;
      } else if (currentStore !== store && !currentStore.loaded) {
        await currentStore.loadPromise;
        if (destroyed || views.has(tabID) || !doc.getElementById(tabID)) return;
      }
      const view = attachView(tabID, currentStore);
      if (!view) return;
      if (currentStore.dirty) scheduleSave(currentStore);
      window.setTimeout(() => {
        try {
          if (views.get(tabID) === view) {
            const r = view.pane.getBoundingClientRect();
            log("pane rect w=" + Math.round(r.width) + " h=" + Math.round(r.height) + " tab=" + tabID);
          }
        } catch (e) {}
      }, 500);
    } catch (e) { logErr("ensurePane", e); }
  }

  async function handleTabEvent(event, ids) {
    try {
      const tabs = getReaderTabs();
      for (const tabID of ids) {
        if (event === "close" || event === "delete") { await destroyView(tabID, false); continue; }
        if (event === "select" || event === "add" || event === "load") {
          const t = tabs.find((x) => x.id === tabID);
          if (t && t.type && !String(t.type).startsWith("reader")) continue;
          ensurePane(tabID);
        }
      }
    } catch (e) { logErr("handleTabEvent", e); }
  }

  /* ============================== 自测 ============================== */

  function chkLogger() {
    let pass = 0, fail = 0;
    return {
      chk(name, cond) { if (cond) { pass++; log("SELFTEST ok: " + name); } else { fail++; log("SELFTEST FAIL: " + name); } return !!cond; },
      result() { return { pass, fail }; }
    };
  }

  async function runSelfTest() {
    log("SELFTEST start");
    if (destroyed) return;
    const { chk, result } = chkLogger();
    let baseView = views.values().next().value || null;
    let att = baseView && baseView.attachment ? baseView.attachment : null;
    if (!att) { try { att = await Zotero.Items.getByLibraryAndKeyAsync(Zotero.Libraries.userLibraryID, "SCWPRBET"); } catch (e) {} }
    if (!att || !att.id) { log("SELFTEST FAIL no base attachment"); return; }
    try { window.focus(); } catch (e) {}
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let testKey = "CQ"; for (let i = 0; i < 6; i++) testKey += alphabet[Math.floor(Math.random() * alphabet.length)];
    const p = notePath(testKey);
    const testStore = createStore(att); testStore.attKey = testKey; testStore.editable = true; testStore.loaded = true; testStore.loadPromise = Promise.resolve();
    const sample = '<div class="cq-paragraph" contenteditable="true">第一段迁移文字\n第二行迁移文字</div>'
      + '<div class="cq-quote-item" contenteditable="false"><blockquote class="cq-quote-block">旧引用原文ABC</blockquote><div class="cq-annotation-comment">旧评论XYZ</div><div class="cq-link-line"><a class="cq-backlink" data-page="3" data-page-index="3" data-annotation="ABCD2345" data-position="" href="zotero://open-pdf/library/items/SCWPRBET?page=3&amp;annotation=ABCD2345">↩ 回到原文 · 第 3 页</a></div></div>'
      + '<div class="cq-paragraph" contenteditable="true">结尾段落</div>';
    testStore.content = sample;
    let testView = null, testContainer = null, secondView = null, secondContainer = null;
    const waitReady = async (v, ms) => { const t = Date.now(); while (Date.now() - t < ms && !(v && v._bnReady)) await sleep(50); return !!(v && v._bnReady); };
    try {
      const sID = "cornell-selftest-" + Date.now();
      testContainer = window.document.createElement("div"); testContainer.id = sID; testContainer.style.cssText = "position:fixed;left:-12000px;top:0;width:520px;height:760px;";
      window.document.documentElement.appendChild(testContainer);
      testView = attachView(sID, testStore); if (!testView) throw new Error("attach failed");
      const ready = await waitReady(testView, 12000);
      chk("BlockNote editor ready", ready && !!getBlockNoteApi(testView));
      if (!ready) {
        log("SELFTEST DONE pass=" + result().pass + " fail=" + result().fail);
        return;
      }
      await sleep(200);
      const api = getBlockNoteApi(testView), editor = api._editor, doc = testView.frame.contentDocument;
      api.ping();
      await sleep(150);
      chk("editor-to-parent message channel works", !!testView._bnPinged);
      const types0 = editor.document.map((b) => b.type);
      chk("editor DOM is mature block editor (no textarea)", !!doc.querySelector(".bn-editor") && !!doc.querySelector(".ProseMirror") && !doc.querySelector("textarea"));
      chk("legacy HTML migrated into paragraph/quote/paragraph blocks",
        types0[0] === "paragraph" && types0.includes("quoteItem") && types0[types0.length - 1] === "paragraph" &&
        editor.document.some((b) => b.type === "paragraph" && (b.content || []).some((c) => (c.text || "").includes("第一段迁移文字"))) &&
        editor.document.some((b) => b.type === "paragraph" && (b.content || []).some((c) => (c.text || "").includes("第二行迁移文字"))));
      const oldQ = editor.document.find((b) => b.type === "quoteItem");
      log("BN OLDQ " + JSON.stringify(oldQ ? oldQ.props : null));
      log("BN INITHTML " + String(testView._bnInit && testView._bnInit.html || "").replace(/[^\x20-\x7e]/g, "?").slice(0, 700));
      chk("old quote block keeps text/comment/page/backlink", !!oldQ && oldQ.props.text === "旧引用原文ABC" && oldQ.props.comment === "旧评论XYZ" && oldQ.props.page === "3" && oldQ.props.href.startsWith("zotero://open-pdf/"));
      chk("custom quote block rendered in DOM with remove button", !!doc.querySelector(".cq-bn-quote .cq-bn-blockquote") && !!doc.querySelector(".cq-bn-quote .cq-bn-remove") && !!doc.querySelector(".cq-bn-quote .cq-bn-linkline a"));
      const dragHandles = doc.querySelectorAll(".bn-side-menu").length;
      log("BN DEBUG sideMenuNodes=" + dragHandles + " blockOuterEls=" + doc.querySelectorAll('[data-node-type="blockOuter"][data-id], .bn-block-outer[data-id]').length);
      try {
        const b0 = doc.querySelector(".bn-block-content");
        if (b0) { const r0 = b0.getBoundingClientRect(); b0.dispatchEvent(new doc.defaultView.MouseEvent("mousemove", { bubbles: true, clientX: r0.left + 3, clientY: r0.top + 6 })); }
        await sleep(250);
        const sideEls = Array.from(doc.querySelectorAll('[class*="side"], [data-test], [aria-label]')).slice(0, 12).map((el) => el.tagName + "." + String(el.className || "").slice(0, 40) + "[" + (el.getAttribute("aria-label") || el.getAttribute("data-test") || "") + "]");
        log("BN DEBUG sideCandidates=" + sideEls.join(" | "));
      } catch (e) {}

      // 模拟 PDF 选区弹窗 → 点“引用文本” → 插入 BlockNote 引用块
      let popupBtn = null;
      try {
        onRenderTextSelectionPopup({
          reader: { tabID: testView.tabID, itemID: att.id }, doc: window.document,
          params: { annotation: { type: "highlight", text: "弹窗插入测试UPQ", pageLabel: "4", position: { pageIndex: 3, rects: [[72, 100, 200, 118]] } } },
          append: (n) => { popupBtn = n; }
        });
      } catch (e) { logErr("SELFTEST popup", e); }
      chk("PDF selection popup button created", !!popupBtn && popupBtn.textContent === "引用文本");
      if (popupBtn) popupBtn.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
      await sleep(350);
      chk("PDF selection popup inserts quote into BlockNote", editor.document.filter((b) => b.type === "quoteItem").length === 2 && editor.document.some((b) => b.type === "quoteItem" && (b.props.text || "").includes("弹窗插入测试UPQ")));

      // 插入新的「摘录 + 评论 + 回链」引用块
      const ok1 = insertQuote(testView, { text: "新摘录QQQ", comment: "新评论WWW", page: "2", pageIndex: 1, position: { pageIndex: 1, rects: [[72, 100, 200, 118]] }, key: "" });
      await sleep(300);
      chk("insertQuote creates BlockNote quote block with comment", ok1 && editor.document.filter((b) => b.type === "quoteItem").length === 3 && testStore.content.includes("新摘录QQQ") && testStore.content.includes("新评论WWW") && testStore.content.includes("cq-quote-item"));
      // 指定块位置插入到最前（左侧标注拖入的落点逻辑）
      const firstParId = editor.document.find((b) => b.type === "paragraph").id;
      const ok2 = blockNoteInsertQuote(testView, { text: "插到最前ZZZ", comment: "", page: "1", pageIndex: 0, position: null, key: "" }, { blockId: firstParId, placement: "before" });
      await sleep(250);
      chk("quote inserted before target block (drop placement)", ok2 && editor.document[0].type === "quoteItem" && editor.document[0].props.text === "插到最前ZZZ");

      // 删除按钮：走 React 组件 editor.removeBlocks
      const oldCardEl = Array.from(doc.querySelectorAll(".cq-bn-quote")).find((el) => (el.textContent || "").includes("旧评论XYZ"));
      const rmBtn = oldCardEl && oldCardEl.querySelector(".cq-bn-remove");
      if (rmBtn) rmBtn.click();
      await sleep(300);
      chk("remove button deletes only that quote and saves", editor.document.filter((b) => b.type === "quoteItem").length === 3 && !testStore.content.includes("旧引用原文ABC") && !testStore.content.includes("旧评论XYZ"));

      // Word 导出仍能读导出用的结构
      const docx = buildDocxBytes(testView, "BlockNote 测试笔记");
      let docxText = ""; try { docxText = new TextDecoder("utf-8").decode(docx); } catch (e) {}
      chk("Word export contains quote/comment content", docx.length > 1000 && docx[0] === 0x50 && docx[1] === 0x4b && docxText.includes("新摘录QQQ") && docxText.includes("新评论WWW") && docxText.includes("word/document.xml"));

      // 保存 + 第二个视图自动同步
      testStore.dirty = true; await saveStore(testStore);
      let savedOk = false; try { const saved = JSON.parse(await IOUtils.readUTF8(p)); savedOk = saved.content.includes("新摘录QQQ") && saved.content.includes("新评论WWW"); } catch (e) {}
      chk("save stores clean HTML with quotes", savedOk);
      const sID2 = "cornell-selftest2-" + Date.now();
      secondContainer = window.document.createElement("div"); secondContainer.id = sID2; secondContainer.style.cssText = "position:fixed;left:-12000px;top:820px;width:520px;height:760px;";
      window.document.documentElement.appendChild(secondContainer);
      secondView = attachView(sID2, testStore);
      const ready2 = await waitReady(secondView, 12000);
      chk("second view mounts BlockNote with same document", ready2 && !!getBlockNoteApi(secondView) && getBlockNoteApi(secondView)._editor.document.filter((b) => b.type === "quoteItem").length === 3);
      if (ready2) {
        insertQuote(testView, { text: "同步测试SYNC", comment: "", page: "5", pageIndex: 4, position: null, key: "" });
        await sleep(450);
        const syncBlocks = getBlockNoteApi(secondView)._editor.document;
        chk("edit in view A syncs quote to view B", syncBlocks.some((b) => b.type === "quoteItem" && b.props.text === "同步测试SYNC"));
      }
      // 左侧标注拖入（与 iframe 落点消息共用处理逻辑）
      try {
        const fakeDropAnn = { key: "ABCD2345", isAnnotation: () => true, annotationText: "拖入摘录ABC", annotationComment: "拖入评论XYZ", annotationPageLabel: "2", annotationPosition: JSON.stringify({ pageIndex: 1, rects: [[72, 100, 200, 118]] }) };
        const dropQuote = annotationQuoteData(fakeDropAnn);
        const lastId = editor.document[editor.document.length - 1].id;
        const beforeCount = editor.document.filter((b) => b.type === "quoteItem").length;
        const dropOk = blockNoteInsertQuote(testView, dropQuote, { blockId: lastId, placement: "before" });
        await sleep(450);
        chk("annotation drop inserts BlockNote quote at target block", dropOk && editor.document.filter((b) => b.type === "quoteItem").length === beforeCount + 1 && editor.document.some((b) => b.type === "quoteItem" && b.props.comment === "拖入评论XYZ" && b.props.page === "2" && b.props.annotationKey === "ABCD2345"));
      } catch (e) { logErr("SELFTEST drop", e); chk("annotation drop inserts BlockNote quote at target block", false); }
      // 清空按钮（两次确认）
      try {
        testView.els.clearBtn.click();
        await sleep(60);
        testView.els.clearBtn.click();
        await sleep(450);
        chk("clear button empties BlockNote and saves", editor.document.length === 1 && editor.document[0].type === "paragraph" && !testStore.content.includes("cq-quote-item"));
      } catch (e) { logErr("SELFTEST clear", e); chk("clear button empties BlockNote and saves", false); }
      log("SELFTEST DONE pass=" + result().pass + " fail=" + result().fail);
    } catch (e) { logErr("SELFTEST exception", e); }
    finally {
      try { if (testStore.saveTimer) { window.clearTimeout(testStore.saveTimer); testStore.saveTimer = null; } testStore.dirty = false; } catch (e) {}
      try { if (secondView) { await destroyView(secondView.tabID, true); secondView = null; } } catch (e) {}
      try { if (secondContainer && secondContainer.parentNode) secondContainer.parentNode.removeChild(secondContainer); } catch (e) {}
      try { if (testView) { await destroyView(testView.tabID, true); testView = null; } } catch (e) {}
      try { if (testContainer && testContainer.parentNode) testContainer.parentNode.removeChild(testContainer); } catch (e) {}
      for (const f of [p, p + ".bak", p + ".tmp"]) { try { await IOUtils.remove(f, { ignoreAbsent: true }); } catch (e) {} }
      log("SELFTEST ISOLATED CLEANUP done");
    }
  }

  async function bootFlagsAndSelftest() {
    try {
      await IOUtils.makeDirectory(noteDir(), { createAncestors: true, ignoreExisting: true });
      if (await IOUtils.exists(PathUtils.join(noteDir(), "debug.flag"))) debugEnabled = true;
      const flag = PathUtils.join(noteDir(), "selftest.flag");
      if (await IOUtils.exists(flag)) {
        debugEnabled = true;
        await IOUtils.remove(flag, { ignoreAbsent: true });
        selftestTimer = window.setTimeout(() => { selftestTimer = null; runSelfTest(); }, 1000);
      }
    } catch (e) { logErr("bootFlagsAndSelftest", e); }
  }

  /* ============================== 初始化 / 销毁 ============================== */

  async function boot() {
    try {
      await bootFlagsAndSelftest();
      if (destroyed) return;
      log("INIT zotero=" + (Zotero.version || "?") + " debug=" + debugEnabled);
      try {
        if (!selectionListenerRegistered) {
          Zotero.Reader.registerEventListener("renderTextSelectionPopup", onRenderTextSelectionPopup, PLUGIN_ID);
          selectionListenerRegistered = true;
          log("selection popup listener registered");
        }
      } catch (e) { logErr("registerTextSelectionPopup", e); }
      if (!tabObserverID) {
        tabObserverID = Zotero.Notifier.registerObserver({
          notify: (event, type, ids) => { handleTabEvent(event, ids); }
        }, ["tab"], "cornell-notes-tabs", 40);
      }
      const scanReaderTabs = () => {
        if (destroyed) return;
        for (const t of getReaderTabs()) {
          if (t && String(t.type || "").startsWith("reader")) ensurePane(t.id);
        }
      };
      scanReaderTabs();
      // 启动时标签页可能还在恢复；稍后再补扫几次，并在每次 scan 时重新取最新标签列表
      for (const ms of [800, 2000, 4000, 8000]) window.setTimeout(scanReaderTabs, ms);
    } catch (e) { logErr("boot", e); }
  }

  function init() {
    if (inited || destroyed) return;
    inited = true;
    try { ensureStyle(window.document); } catch (e) {}
    try {
      window.addEventListener("beforeunload", onWindowUnload);
      window.addEventListener("unload", onWindowUnload);
    } catch (e) {}
    boot();
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    inited = false;
    if (selftestTimer) { try { window.clearTimeout(selftestTimer); } catch (e) {} selftestTimer = null; }
    try { window.removeEventListener("beforeunload", onWindowUnload); window.removeEventListener("unload", onWindowUnload); } catch (e) {}
    try {
      if (selectionListenerRegistered) {
        Zotero.Reader.unregisterEventListener("renderTextSelectionPopup", onRenderTextSelectionPopup);
        selectionListenerRegistered = false;
      }
    } catch (e) {}
    try { if (tabObserverID) Zotero.Notifier.unregisterObserver(tabObserverID); } catch (e) {}
    tabObserverID = null;
    for (const store of stores.values()) {
      try {
        if (store.saveTimer) { window.clearTimeout(store.saveTimer); store.saveTimer = null; }
        if (store.dirty) flushStoreSync(store);
      } catch (e) {}
    }
    for (const view of Array.from(views.values())) {
      view.destroyed = true;
      if (view.remoteTimer) { try { window.clearTimeout(view.remoteTimer); } catch (e) {} }
      if (view._bnPollTimer) { try { window.clearInterval(view._bnPollTimer); } catch (e) {} }
      try { if (view._selHandler) window.document.removeEventListener("selectionchange", view._selHandler); } catch (e) {}
      try { if (view._dragDoc && view._dragHandler) view._dragDoc.removeEventListener("dragstart", view._dragHandler); } catch (e) {}
      try { if (view._bnMsgHandler) window.removeEventListener("message", view._bnMsgHandler); } catch (e) {}
      try {
        const container = window.document.getElementById(view.tabID);
        if (view.pane && view.pane.parentNode) view.pane.parentNode.removeChild(view.pane);
        if (container) {
          const browser = container.querySelector("browser.reader");
          if (browser) { browser.style.flex = ""; try { browser.removeAttribute("flex"); } catch (e) {} }
          container.style.display = ""; container.style.flexDirection = ""; container.style.position = "";
        }
      } catch (e) {}
    }
    views.clear();
    for (const store of stores.values()) store.views.clear();
    stores.clear();
    log("DESTROY");
  }

  window.CornellNotes = {
    init,
    destroy,
    _debug: {
      stores, views, attachView, destroyView, saveStore, loadStore, applyLocalEdit, flushRemote,
      onRenderTextSelectionPopup, insertQuote, renderSafeContent, cleanQuote, sanitizeAnnotationKey,
      sanitizePage, buildBacklinkHref, normalizeLoadedNote, readJsonWithBackup,
      setWriteDelay: (ms) => { testWriteDelay = ms; }
    }
  };
})();
