#!/usr/bin/env python3
"""Assemble the hub, EPUB converter and prebuilt Listening Archive for Pages."""
from __future__ import annotations
import argparse
import json
import re
import shutil
from pathlib import Path

from script_hub.archive_assets import ARCHIVE, public_asset

ROOT = Path(__file__).resolve().parent


def normalize_base(value):
    if not re.fullmatch(r"/(?:[A-Za-z0-9._-]+/)*", value) or any(part in (".", "..") for part in value.split("/")):
        raise ValueError("base-path must be / or /RepositoryName/ (no dot segments).")
    return value


def build(source, output, base_path):
    source, output = Path(source).resolve(), Path(output).resolve()
    base_path = normalize_base(base_path)
    if output.exists() and (not output.is_dir() or any(output.iterdir())):
        raise ValueError("Output must be a new or empty directory; existing files will not be removed.")
    hub = source / "script_hub" / "web"
    converter = source / "txt2epub" / "web"
    hub_html = (hub / "index.html").read_text(encoding="utf-8")
    converter_html = (converter / "index.html").read_text(encoding="utf-8")
    hub_anchor, converter_anchor = '<script src="./app.js" defer></script>', '<script src="app.js" defer></script>'
    if hub_anchor not in hub_html or converter_anchor not in converter_html:
        raise ValueError("Missing expected app script markers; source HTML changed.")
    document = json.loads((source / "script_hub" / "tools.json").read_text(encoding="utf-8"))
    if not isinstance(document, dict) or not isinstance(document.get("tools"), list):
        raise ValueError("Tool registry must contain a tools array.")
    required = [(hub / name, output / name) for name in ("app.js", "style.css")]
    target_converter = output / "tools" / "txt2epub"
    required += [(converter / name, target_converter / name) for name in ("app.js", "style.css", "epub-browser.js", "epub-worker.js")]
    dist = source / ARCHIVE / 'dist'
    if public_asset(dist, 'index.html') is None:
        raise ValueError('Build Listening Archive first: cd listening-archive && npm ci && npm run build')
    for file in dist.rglob('*'):
        relative = file.relative_to(dist)
        if public_asset(dist, relative.as_posix()):
            required.append((file, output / 'tools' / ARCHIVE / relative))
    for origin, _ in required:
        if not origin.is_file() or origin.is_symlink():
            raise ValueError(f"Missing or symlinked required asset: {origin.name}")
    output.mkdir(parents=True, exist_ok=True)
    target_converter.mkdir(parents=True, exist_ok=True)
    for origin, target in required:
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(origin, target)
    config = "window.SELFBUILD_SITE = " + json.dumps({"mode": "static", "basePath": base_path, "registryUrl": "tools.json"}, ensure_ascii=True) + ";\n"
    for directory in (output, target_converter):
        (directory / "site-config.js").write_text(config, encoding="utf-8")
    script = '<script src="./site-config.js" defer></script>\n  '
    hub_html = hub_html.replace('<html lang="zh-CN">', '<html lang="zh-CN" data-mode="static">', 1).replace(hub_anchor, script + hub_anchor, 1)
    converter_html = converter_html.replace('<html lang="zh-CN">', '<html lang="zh-CN" data-mode="static">', 1).replace(converter_anchor, script + converter_anchor, 1)
    (output / "index.html").write_text(hub_html, encoding="utf-8")
    (target_converter / "index.html").write_text(converter_html, encoding="utf-8")
    (output / "tools.json").write_text(json.dumps({"tools": document["tools"]}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    (output / ".nojekyll").write_text("", encoding="utf-8")
    return output


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-root", type=Path, default=ROOT)
    parser.add_argument("--output", type=Path, default=ROOT / "_site")
    parser.add_argument("--base-path", default="/SelfBuildTools/")
    args = parser.parse_args()
    try:
        output = build(args.source_root, args.output, args.base_path)
    except (OSError, ValueError) as exc:
        parser.exit(1, f"Build failed: {exc}\n")
    print(f"Static site built: {output} (base path {args.base_path})")


if __name__ == "__main__":
    main()
