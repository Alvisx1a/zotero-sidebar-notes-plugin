/* 康奈尔阅读笔记 — bootstrap.js（Zotero 7+ 插件入口）
 * 仅负责生命周期：把 content/cornell.js 载入 Zotero 主窗口，并在卸载时清理。
 */
/* global Zotero, Services */

var CornellRootURI = null;
var CornellAddonID = "cornell-reading-notes@local.dsh";

function loadIntoWindow(win) {
  if (!win || win.CornellNotes) return;
  try {
    win.CornellRootURI = CornellRootURI;
    Services.scriptloader.loadSubScript(CornellRootURI + "content/cornell.js", win, { charset: "UTF-8" });
    if (win.CornellNotes && typeof win.CornellNotes.init === "function") {
      win.CornellNotes.init();
    }
  } catch (e) {
    try { Zotero.logError(e); } catch (_) {}
  }
}

async function startup({ id, version, rootURI }, reason) {
  CornellRootURI = rootURI;
  try { await Zotero.initializationPromise; } catch (e) {}
  const win = Zotero.getMainWindow && Zotero.getMainWindow();
  if (win) loadIntoWindow(win);
}

function onMainWindowLoad({ window }) {
  loadIntoWindow(window);
}

function onMainWindowUnload({ window }) {
  try {
    if (window && window.CornellNotes) {
      window.CornellNotes.destroy();
      delete window.CornellNotes;
    }
  } catch (e) {}
}

function shutdown({ id }, reason) {
  if (reason === 2 || reason === "APP_SHUTDOWN") return;
  let wins = [];
  try {
    wins = (Zotero.getMainWindows && Zotero.getMainWindows())
      || (Zotero.getWindows && Zotero.getWindows()) || [];
  } catch (e) {}
  for (const w of wins) onMainWindowUnload({ window: w });
}

function install(data, reason) {}
function uninstall(data, reason) {}
function onPrefsEvent(type, data) {}
