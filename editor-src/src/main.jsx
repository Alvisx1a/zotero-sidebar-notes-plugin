import React, { useEffect, useMemo, useRef } from "react";
import { createRoot } from "react-dom/client";
import { BlockNoteSchema, defaultBlockSpecs } from "@blocknote/core";
import { zh } from "@blocknote/core/locales";
import { useCreateBlockNote, createReactBlockSpec } from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
import "@blocknote/core/style.css";
import "@blocknote/mantine/style.css";
import "./custom.css";

const esc = (s) => String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const token = () => (window.__CQ_INIT__ && window.__CQ_INIT__.token) || "";
function notifyParent(msg) {
  try { msg.token = msg.token || token(); } catch (e) {}
  try { window.parent.postMessage(msg, "*"); } catch (e) {}
  try { if (typeof window.__CQ_NOTIFY__ === "function") window.__CQ_NOTIFY__(msg); } catch (e) {}
}

const QuoteBlock = createReactBlockSpec(
  {
    type: "quoteItem",
    propSchema: {
      text: { default: "" },
      comment: { default: "" },
      page: { default: "" },
      pageIndex: { default: "" },
      annotationKey: { default: "" },
      positionEnc: { default: "" },
      href: { default: "" },
      linkText: { default: "↩ 回到原文" },
      attKey: { default: "" }
    },
    content: "none"
  },
  {
    render: (props) => {
      const p = props.block.props || {};
      const editable = props.editor.isEditable;
      const onBack = (e) => {
        e.preventDefault(); e.stopPropagation();
        notifyParent({
          type: "cq-open-backlink",
          payload: { page: p.page || "", pageIndex: p.pageIndex || "", annotationKey: p.annotationKey || "", positionEnc: p.positionEnc || "", href: p.href || "" }
        });
      };
      const onRemove = (e) => {
        e.preventDefault(); e.stopPropagation();
        if (!props.editor.isEditable) return;
        try { props.editor.removeBlocks([props.block.id]); } catch (err) {}
      };
      return (
        <div className="cq-bn-quote" contentEditable={false} data-cq-quote="1">
          {p.text ? <blockquote className="cq-bn-blockquote">{p.text}</blockquote> : null}
          {p.comment ? <div className="cq-bn-comment">{p.comment}</div> : null}
          <div className="cq-bn-linkline">
            <a href={p.href || "#"} onClick={onBack} title="点击跳回原文选中位置">{p.linkText || "↩ 回到原文"}</a>
            {editable ? <button type="button" className="cq-bn-remove" aria-label="删除引用" title="删除这条引用" onClick={onRemove}>×</button> : null}
          </div>
        </div>
      );
    }
  }
);

const schema = BlockNoteSchema.create({
  blockSpecs: { ...defaultBlockSpecs, quoteItem: QuoteBlock() }
});

const dictionary = {
  ...zh,
  placeholders: { ...zh.placeholders, default: "在这里记笔记…（左侧选中文字可点「引用文本」，引用卡片可按住左侧手柄上下拖动）" }
};

function inlineText(inline) {
  if (!inline) return "";
  if (typeof inline === "string") return inline;
  if (inline.type === "text") return inline.text || "";
  if (inline.type === "link") return (inline.content || []).map(inlineText).join("");
  if (inline.type === "hardBreak") return "\n";
  if (Array.isArray(inline.content)) return inline.content.map(inlineText).join("");
  return inline.text || "";
}

function blockToHtml(block) {
  if (!block) return "";
  if (block.type === "quoteItem") {
    const p = block.props || {};
    let html = '<div class="cq-quote-item" contenteditable="false" draggable="true">';
    if (p.text) html += '<blockquote class="cq-quote-block" contenteditable="false">' + esc(p.text) + '</blockquote>';
    if (p.comment) html += '<div class="cq-annotation-comment" contenteditable="false">' + esc(p.comment) + '</div>';
    html += '<div class="cq-link-line" contenteditable="false"><a class="cq-backlink" data-page="' + esc(p.page || "") + '" data-page-index="' + esc(p.pageIndex || "") + '" data-annotation="' + esc(p.annotationKey || "") + '" data-position="' + esc(p.positionEnc || "") + '" href="' + esc(p.href || "#") + '">' + esc(p.linkText || "↩ 回到原文") + '</a><button type="button" class="cq-quote-remove" contenteditable="false" aria-label="删除引用">×</button></div></div>';
    return html;
  }
  const raw = (block.content || []).map(inlineText).join("");
  return String(raw).replace(/\r/g, "").split("\n").map((line) => '<div class="cq-block cq-paragraph">' + esc(line) + '</div>').join("");
}

function blocksToHtml(editor) {
  try { return (editor.document || []).map(blockToHtml).join(""); } catch (e) { return ""; }
}

function htmlToBlocks(html) {
  const root = document.createElement("div");
  root.innerHTML = html || "";
  const blocks = [];
  for (const child of Array.from(root.children)) {
    if (child.classList.contains("cq-quote-item")) {
      const bq = child.querySelector("blockquote.cq-quote-block");
      const cm = child.querySelector(".cq-annotation-comment");
      const a = child.querySelector("a.cq-backlink");
      const page = a ? (a.getAttribute("data-page") || "") : "";
      const pageIndex = a ? (a.getAttribute("data-page-index") || "") : "";
      const annotationKey = a ? (a.getAttribute("data-annotation") || "") : "";
      const attKey = (window.__CQ_INIT__ && window.__CQ_INIT__.attKey) || "";
      let href = a ? (a.getAttribute("href") || a.href || "") : "";
      if (!href && attKey) href = "zotero://open-pdf/library/items/" + encodeURIComponent(attKey) + (page ? "?page=" + encodeURIComponent(page) : "") + (annotationKey ? (page ? "&" : "?") + "annotation=" + encodeURIComponent(annotationKey) : "");
      const linkText = a && a.textContent ? a.textContent : ("↩ 回到原文" + (page ? " · 第 " + page + " 页" : ""));
      blocks.push({
        type: "quoteItem",
        props: {
          text: bq ? (bq.textContent || "") : "",
          comment: cm ? (cm.textContent || "") : "",
          page, pageIndex, annotationKey,
          positionEnc: a ? (a.getAttribute("data-position") || "") : "",
          href,
          linkText,
          attKey
        }
      });
    } else {
      const raw = (child.textContent || "").replace(/\u00a0/g, " ");
      for (const line of raw.replace(/\r/g, "").split("\n")) {
        blocks.push({ type: "paragraph", content: line ? [{ type: "text", text: line, styles: {} }] : [] });
      }
    }
  }
  if (!blocks.length) blocks.push({ type: "paragraph", content: [] });
  return blocks;
}

// ====== 外部拖入（左侧标注）与落点线 ======
let leftDragKey = "";
let dropLineEl = null;
function api() { return window.__CQ_EDITOR__; }
function editorDocIds() {
  try { return new Set((api()._editor.document || []).map((b) => b.id)); } catch (e) { return new Set(); }
}
function blockOuterEls() {
  const ids = editorDocIds();
  return Array.from(document.querySelectorAll('[data-node-type="blockOuter"][data-id], .bn-block-outer[data-id]')).filter((el) => ids.has(el.getAttribute("data-id")));
}
function computeDropTarget(y) {
  const els = blockOuterEls();
  for (const el of els) {
    const r = el.getBoundingClientRect();
    if (y < r.top + r.height / 2) return { blockId: el.getAttribute("data-id"), placement: "before", rect: r };
  }
  const last = els[els.length - 1];
  return { blockId: last ? last.getAttribute("data-id") : null, placement: "after", rect: last ? last.getBoundingClientRect() : null };
}
function showDropLine(target) {
  if (!dropLineEl) {
    dropLineEl = document.createElement("div");
    dropLineEl.className = "cq-bn-dropline";
    document.body.appendChild(dropLineEl);
  }
  if (!target || !target.rect) { dropLineEl.style.display = "none"; return; }
  const r = target.rect;
  dropLineEl.style.display = "block";
  dropLineEl.style.left = Math.max(0, r.left) + "px";
  dropLineEl.style.width = Math.max(30, r.width) + "px";
  dropLineEl.style.top = (target.placement === "before" ? r.top - 2 : r.bottom - 2) + "px";
}
function clearDropLine() { if (dropLineEl) dropLineEl.style.display = "none"; }

window.addEventListener("message", (ev) => {
  const d = ev.data || {};
  if (d.type === "cq-left-drag-key") leftDragKey = d.key || "";
  else if (d.type === "cq-clear-drag") leftDragKey = "";
});
document.addEventListener("dragover", (ev) => {
  if (!leftDragKey) return;
  ev.preventDefault();
  if (ev.dataTransfer) ev.dataTransfer.dropEffect = "copy";
  const t = computeDropTarget(ev.clientY);
  showDropLine(t);
}, true);
document.addEventListener("drop", (ev) => {
  if (!leftDragKey) return;
  ev.preventDefault(); ev.stopPropagation();
  const key = leftDragKey;
  const t = computeDropTarget(ev.clientY);
  leftDragKey = ""; clearDropLine();
  notifyParent({ type: "cq-drop-annotation", key, blockId: t.blockId, placement: t.placement });
}, true);
document.addEventListener("dragend", () => { leftDragKey = ""; clearDropLine(); }, true);

window.__CQ_EDITOR__ = {
  _editor: null,
  _suppress: null,
  isReady() { return !!this._editor; },
  attach(editor, suppressRef) { this._editor = editor; this._suppress = suppressRef; },
  getHtml() { return this._editor ? blocksToHtml(this._editor) : ""; },
  setHtml(html) {
    if (!this._editor) return false;
    this._suppress.current = true;
    try {
      this._editor.replaceBlocks(this._editor.document, htmlToBlocks(html));
      return true;
    } catch (e) { return false; }
    finally { window.setTimeout(() => { if (this._suppress) this._suppress.current = false; }, 60); }
  },
  setEditable(editable) { if (this._editor) this._editor.isEditable = !!editable; },
  insertQuote(data, opts) {
    try {
      if (!this._editor) return false;
      const blocks = this._editor.document || [];
      if (!blocks.length) return false;
      const q = {
        type: "quoteItem",
        props: {
          text: String(data.text || ""), comment: String(data.comment || ""), page: String(data.page || ""),
          pageIndex: data.pageIndex != null ? String(data.pageIndex) : "", annotationKey: String(data.annotationKey || ""),
          positionEnc: String(data.positionEnc || ""), href: String(data.href || "#"),
          linkText: String(data.linkText || "↩ 回到原文"), attKey: String(data.attKey || "")
        }
      };
      let refId = blocks[blocks.length - 1].id;
      let placement = "after";
      if (opts && opts.blockId && this._editor.getBlock(opts.blockId)) {
        refId = opts.blockId;
        placement = opts.placement === "before" ? "before" : "after";
      }
      this._editor.insertBlocks([q], refId, placement);
      return true;
    } catch (e) { return false; }
  },
  ping() { notifyParent({ type: "cq-ping" }); },
  focus() { try { if (this._editor) this._editor.focus(); } catch (e) {} }
};

function App() {
  const init = window.__CQ_INIT__ || {};
  const initialBlocks = useMemo(() => htmlToBlocks(init.html || ""), []);
  const editor = useCreateBlockNote({ schema, initialContent: initialBlocks, dictionary, animations: false });
  const suppressRef = useRef(false);
  useEffect(() => {
    window.__CQ_EDITOR__.attach(editor, suppressRef);
    if (init.editable === false) editor.isEditable = false;
    let lastEmitted = "";
    const unsub = editor.onChange(() => {
      if (suppressRef.current) return;
      const html = blocksToHtml(editor);
      if (html === lastEmitted) return;
      lastEmitted = html;
      notifyParent({ type: "cq-change", html });
    });
    try { if (init.dark) document.documentElement.classList.add("cq-dark"); } catch (e) {}
    return () => { try { if (typeof unsub === "function") unsub(); } catch (e) {} };
  }, [editor]);
  return (
    <div className="cq-bn-root">
      <BlockNoteView
        editor={editor}
        theme={init.dark ? "dark" : "light"}
        formattingToolbar={false}
        linkToolbar={false}
        slashMenu={false}
        filePanel={false}
        tableHandles={false}
        emojiPicker={false}
        comments={false}
        sideMenu={true}
      />
    </div>
  );
}

const rootEl = document.getElementById("root");
createRoot(rootEl).render(<App />);
