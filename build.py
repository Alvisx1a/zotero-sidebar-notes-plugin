# -*- coding: utf-8 -*-
"""把插件源码打成可安装的 .xpi（zip 格式），并逐个文件校验哈希。"""
import hashlib, json, os, zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
MANIFEST = os.path.join(HERE, "manifest.json")
with open(MANIFEST, encoding="utf-8") as f:
    VERSION = json.load(f)["version"]
FILES = ["manifest.json", "bootstrap.js", "content/cornell.js", "content/icon48.png", "content/icon96.png",
         "content/editor-bundle.js", "content/editor-css.js", "content/editor-bundle.css"]
ASSET_DIR = os.path.join(HERE, "content", "editor-assets")
if os.path.isdir(ASSET_DIR):
    for _name in sorted(os.listdir(ASSET_DIR)):
        if os.path.isfile(os.path.join(ASSET_DIR, _name)):
            FILES.append("content/editor-assets/" + _name)
OUT = os.path.join(HERE, "dist", "cornell-reading-notes-%s.xpi" % VERSION)

os.makedirs(os.path.dirname(OUT), exist_ok=True)
with zipfile.ZipFile(OUT, "w", zipfile.ZIP_DEFLATED) as z:
    for rel in FILES:
        full = os.path.join(HERE, rel)
        if not os.path.exists(full):
            raise SystemExit("missing file: " + rel)
        z.write(full, rel)

with zipfile.ZipFile(OUT) as z:
    for rel in FILES:
        src_hash = hashlib.sha256(open(os.path.join(HERE, rel), "rb").read()).hexdigest()
        xpi_hash = hashlib.sha256(z.read(rel)).hexdigest()
        if src_hash != xpi_hash:
            raise SystemExit("XPI VERIFY FAILED: " + rel)
print("built and verified: %s | size=%d | version=%s" % (OUT, os.path.getsize(OUT), VERSION))
