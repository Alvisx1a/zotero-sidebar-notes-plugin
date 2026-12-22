# 侧栏笔记插件（Zotero Sidebar Notes）

Zotero PDF 阅读器右侧的块式阅读笔记插件。在 PDF 中选中文字即可插入“原文摘录 + 评论 + 回到原文”引用卡片；笔记使用成熟的开源块式编辑器 [BlockNote](https://www.blocknote.com/)（基于 ProseMirror/Tiptap），支持像 Notion 一样输入、回车、拖动引用块排序，并可一键导出 Word 文档。

当前版本：**v0.8.0**（Zotero 7–10，Windows Zotero 10.0.11 实测）

## 功能

- **引用文本**：在 PDF 里拖选文字，点浮出的“引用文本”，插入原文摘录和可跳回原文位置的回链（不创建永久高亮批注）。
- **一键导入左侧标注**：把当前 PDF 的所有高亮/下划线及评论按顺序导入笔记末尾，摘录后紧跟评论；已导入过的自动跳过。
- **拖入标注**：从 Zotero 左侧标注列表拖动一条标注到右侧笔记，蓝色落点线显示将插入到哪个块之间。
- **块式编辑器**：使用 BlockNote，普通文字连续成段；鼠标移到块左侧会出现六点拖动手柄，可上下拖动引用卡片/段落并落在任意块之间（包括最后一行下方）。
- **导出 Word（.docx）**：点“导出”弹出小窗口，可选择目录；也可以勾选“直接保存到这篇论文条目下”，作为论文的子附件保存在 Zotero 文献库中。导出内容包含标题、摘录、评论和可点击回原文链接。
- **多标签同步**：同一篇 PDF 打开多个标签时共享同一份笔记，实时同步。
- **纯本地**：笔记保存在 Zotero 数据目录下的 `cornell-notes/<附件key>.json`；不联网、不调用 AI、不上传内容。

## 安装

1. 从本仓库 [Releases](../../releases) 或 `dist/` 下载最新 XPI，例如 `cornell-reading-notes-0.8.0.xpi`。
2. 打开 Zotero → 菜单 **工具 → 插件** → 右上角齿轮 → **Install Plugin From File… / 从文件安装插件…**。
3. 选择下载的 `.xpi` 文件并重启 Zotero。
4. 打开任意 PDF，右侧即出现“侧栏笔记插件”面板。

> 也可以直接把 `dist/cornell-reading-notes-0.8.0.xpi` 复制到 Zotero 配置目录的 `extensions/cornell-reading-notes@local.dsh.xpi`，但推荐用 Zotero 自带的插件安装界面。

## 使用提示

- 普通输入、回车、中文输入法由 BlockNote/浏览器原生处理。
- 移动引用卡片：把鼠标移到卡片左侧（或段落左侧），等六点手柄出现后按住它上下拖动；蓝色横线表示落点，松手完成移动。
- 在 PDF 中选字点“引用文本”生成的引用块会插入到笔记中，之后可用拖动手柄移动到任意位置。
- Word 导出的“回到原文”链接仍为 `zotero://` 链接，需在装有 Zotero 的电脑上打开。

## 目录结构

```
manifest.json / bootstrap.js      Zotero 插件清单与入口
content/cornell.js                主逻辑（保存、回链、导入导出、BlockNote 桥接）
content/editor-bundle.js/.css     离线打包的 BlockNote 编辑器（React/TipTap/Mantine）
content/editor-css.js             样式注入脚本
editor-src/                       编辑器源码（React + BlockNote + esbuild 打包脚本）
build.py                          生成并校验 dist/*.xpi
dist/                             已构建的 XPI 安装包
```

## 从源码构建

主插件打包（只需要 Python）：

```powershell
python build.py
```

修改编辑器源码后重新打包：

```powershell
cd editor-src
npm ci
node build.mjs
cd ..
python build.py
```

## 已知限制

- 暂不支持在笔记中粘贴图片或文字环绕排版。
- 纯图片/手写且没有文字或评论的标注不会导入（有评论时会导入评论和回链）。
- 编辑器基于 BlockNote 0.58.0，打包体积约 1.66 MB；首次打开面板会有约 0.1–0.2 秒的初始化。

## 第三方组件

本插件离线打包了开源组件，详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 与 `licenses/` 目录。插件自身业务代码位于 `content/cornell.js`、`bootstrap.js` 与 `editor-src/src/`。

## 许可证

- 插件自身代码（`content/cornell.js`、`bootstrap.js`、`editor-src/src/` 等）采用 **MIT License**，见 [LICENSE](LICENSE)。
- 编辑器界面打包的第三方开源组件遵循各自许可证（BlockNote 为 MPL-2.0，React、Mantine 等为 MIT），原始许可证全文见 `licenses/`，来源与版本见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 及 `editor-src/package-lock.json`。

## 免责声明

- 本插件是个人开发的非官方项目，与 Zotero 官方、BlockNote 官方、Mantine 官方及其关联方**没有任何隶属、合作或背书关系**；文中提及的产品名称仅用于说明兼容性。
- 插件按 **“现状（AS IS）”** 提供，不附带任何明示或默示的担保。虽然已做隔离自测，但任何软件都可能存在缺陷，使用前请自行备份笔记文件与配置，因使用本插件造成的数据丢失或其他损失由使用者自行承担（法律不允许排除的责任除外）。
- 在升级或重装插件前，请先备份 Zotero 数据目录下的 `cornell-notes` 文件夹以及你自己的文献库。

## 隐私声明

- 本插件**纯本地运行**：不联网、不收集、不上传你的笔记、PDF 内容、批注或使用数据，也不调用任何 AI 服务。
- 笔记保存在你本机 Zotero 数据目录的 `cornell-notes/<附件key>.json` 中。
- “导出”生成的 Word 文档只写入你选择的本地文件夹，或在本机保存为 Zotero 参考文献条目下的子附件；不会发送到网络。
- 插件打包的编辑器脚本（BlockNote/React 等）已随插件离线安装，不加载远程脚本或远程字体。
