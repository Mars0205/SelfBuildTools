#!/usr/bin/env python3
"""Local script directory and adapters. Never executes shell commands."""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
import threading
import uuid
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parent
WORKSPACE = ROOT.parent
sys.path.insert(0, str(WORKSPACE))
from script_hub.archive_assets import ARCHIVE, ARCHIVE_URL, public_asset
from txt2epub.server import Handler as ConverterHandler

BUILTINS = {'txt2epub': '/tools/txt2epub/', ARCHIVE: ARCHIVE_URL}
MAX_REGISTRY_BYTES = 1024 * 1024
MAX_JSON_BYTES = 64 * 1024
ASSETS = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
}


def text(value, label, limit, *, required=False, multiline=False):
    if not isinstance(value, str):
        raise ValueError(f"{label}必须是文本。")
    value = value.strip()
    if len(value) > limit or (required and not value):
        raise ValueError(f"{label}须为{'1' if required else '0'}–{limit} 个字符。")
    controls = r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\ud800-\udfff]" if multiline else r"[\x00-\x1f\x7f-\x9f\ud800-\udfff]"
    if re.search(controls, value):
        raise ValueError(f"{label}包含无效字符。")
    return value


def validate_url(value):
    value = text(value, "网址", 2048, required=True)
    if re.search(r"[\s\\]", value):
        raise ValueError("网址不能包含空白字符或反斜杠。")
    parsed = urlsplit(value)
    if value.startswith("/") and not value.startswith("//"):
        return value
    if parsed.scheme not in ("http", "https") or not parsed.hostname or parsed.username is not None or parsed.password is not None:
        raise ValueError("网址须为 HTTP(S) 地址或以单个 / 开头的站内路径。")
    try:
        parsed.port
    except ValueError:
        raise ValueError("网址端口无效。") from None
    # Browsers accept some ambiguous forms differently than urllib.
    if not value.lower().startswith(parsed.scheme + "://"):
        raise ValueError("请填写完整的 HTTP(S) 网址。")
    return value


def validate_tool(payload, *, adding=False):
    if not isinstance(payload, dict):
        raise ValueError("工具设置必须是 JSON 对象。")
    kind = payload.get("kind")
    if kind not in (("link", "command") if adding else ("builtin", "link", "command")):
        raise ValueError("工具类型只支持网页链接或命令脚本；内置工具不能通过网页新增。")
    tool = {
        "id": uuid.uuid4().hex if adding else text(payload.get("id"), "工具 ID", 64, required=True),
        "name": text(payload.get("name"), "名称", 80, required=True),
        "description": text(payload.get("description", ""), "说明", 500),
        "category": text(payload.get("category", ""), "分类", 30) or "未分类",
        "kind": kind,
        "notes": text(payload.get("notes", ""), "使用须知", 4000, multiline=True),
    }
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,63}", tool["id"]):
        raise ValueError("工具 ID 仅支持小写字母、数字和连字符。")
    tags = payload.get("tags", [])
    if not isinstance(tags, list) or len(tags) > 8:
        raise ValueError("标签须为数组，最多 8 个。")
    tool["tags"] = list(dict.fromkeys(text(tag, "标签", 24, required=True) for tag in tags))
    if kind == "command":
        tool["command"] = text(payload.get("command"), "命令", 4000, required=True, multiline=True)
    else:
        tool["url"] = validate_url(payload.get("url"))
    if kind == "builtin" and BUILTINS.get(tool["id"]) != tool["url"]:
        raise ValueError("未知内置工具；新增内置工具需先实现后端适配器。")
    return tool


class ProtectedToolError(PermissionError):
    """A built-in adapter cannot be removed through the UI."""


class Registry:
    def __init__(self, path):
        self.path = Path(path).resolve()
        self.lock = threading.RLock()

    def load(self):
        with self.lock:
            with self.path.open("rb") as file:
                data = file.read(MAX_REGISTRY_BYTES + 1)
            if len(data) > MAX_REGISTRY_BYTES:
                raise ValueError("工具配置不能超过 1 MiB。")
            document = json.loads(data)
            if not isinstance(document, dict) or not isinstance(document.get("tools"), list):
                raise ValueError("配置必须包含 tools 数组。")
            if len(document["tools"]) > 200:
                raise ValueError("最多支持 200 个工具。")
            tools = [validate_tool(item) for item in document["tools"]]
            if len({item["id"] for item in tools}) != len(tools):
                raise ValueError("工具 ID 不能重复。")
            return tools

    def save(self, tools):
        # Write completely before replacing the known config path; do not corrupt on failure.
        content = json.dumps({"tools": tools}, ensure_ascii=False, indent=2) + "\n"
        if len(content.encode("utf-8")) > MAX_REGISTRY_BYTES:
            raise ValueError("工具配置不能超过 1 MiB。")
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=self.path.parent,
                                             prefix=".tools-", suffix=".tmp", delete=False) as file:
                temporary = Path(file.name)
                file.write(content)
                file.flush()
                os.fsync(file.fileno())
            os.replace(temporary, self.path)
        finally:
            if temporary is not None and temporary.exists():
                temporary.unlink()

    def add(self, payload):
        tool = validate_tool(payload, adding=True)
        with self.lock:
            tools = self.load()
            if len(tools) >= 200:
                raise ValueError("最多支持 200 个工具。")
            self.save([*tools, tool])
        return tool

    def remove(self, identifier):
        with self.lock:
            tools = self.load()
            tool = next((item for item in tools if item["id"] == identifier), None)
            if tool is None:
                raise LookupError("工具不存在。")
            if tool["kind"] == "builtin":
                raise ProtectedToolError("内置工具不能通过网页删除。")
            self.save([item for item in tools if item["id"] != identifier])


class Handler(ConverterHandler):
    server_version = "ScriptHub/1.0"

    def send_header(self, keyword, value):
        # Only the album editor needs remote search and store artwork.
        if keyword == 'Content-Security-Policy' and urlsplit(self.path).path.startswith(ARCHIVE_URL):
            value = value.replace("connect-src 'self'", "connect-src 'self' https://itunes.apple.com https://musicbrainz.org https://archive.org")
            value = value.replace("img-src 'self'", "img-src 'self' https://*.mzstatic.com https://toolbox.marketingtools.apple.com https://coverartarchive.org https://archive.org https://*.archive.org")
        super().send_header(keyword, value)

    def json(self, status, payload):
        self.respond(status, json.dumps(payload, ensure_ascii=False).encode("utf-8"), "application/json; charset=utf-8")

    def local_request(self, *, mutation=False):
        if not self.allowed_host():
            self.error(403, "请通过本机 localhost 或 127.0.0.1 地址访问。")
            return False
        if mutation:
            origin = self.headers.get("Origin")
            if (origin is not None and origin != "http://" + self.headers.get("Host", "")) or self.headers.get("Sec-Fetch-Site") == "cross-site":
                self.error(403, "不允许跨站修改工具。")
                return False
            if self.headers.get("Content-Type", "").split(";")[0].strip().lower() != "application/json":
                self.error(415, "请求须使用 application/json。")
                return False
            if self.headers.get("Transfer-Encoding"):
                self.error(400, "不支持分块请求。")
                return False
        return True

    def converter(self, method):
        original = self.path
        self.path = original[len("/tools/txt2epub"):]
        try:
            method(self)
        finally:
            self.path = original

    def do_GET(self):
        if not self.local_request():
            return
        route = urlsplit(self.path).path
        if route == "/api/tools":
            try:
                self.json(200, {"tools": self.server.registry.load(), "workspace": str(WORKSPACE)})
            except (OSError, ValueError, RecursionError):
                self.error(500, "读取工具配置失败，请检查 tools.json 的格式与权限。")
            return
        if route + '/' in BUILTINS.values():
            self.respond(302, b"", "text/plain", {"Location": route + '/'})
            return
        if route.startswith(ARCHIVE_URL):
            name = unquote(route[len(ARCHIVE_URL):]) or 'index.html'
            asset = public_asset(WORKSPACE / ARCHIVE / 'dist', name)
            if asset is None:
                if name == 'index.html':
                    self.respond(503, b'Build Listening Archive first: cd listening-archive && npm ci && npm run build', 'text/plain')
                else:
                    self.error(404, '画廊资源不存在。')
                return
            try:
                self.respond(200, asset[0].read_bytes(), asset[1])
            except OSError:
                self.error(500, '读取画廊资源失败。')
            return
        if route.startswith("/tools/txt2epub/"):
            self.converter(ConverterHandler.do_GET)
            return
        asset = ASSETS.get(route)
        if asset is None:
            self.error(404, "页面不存在。")
            return
        try:
            self.respond(200, (ROOT / "web" / asset[0]).read_bytes(), asset[1])
        except OSError:
            self.error(500, "入口页面资源缺失。")

    do_HEAD = do_GET

    def do_POST(self):
        route = urlsplit(self.path).path
        if route == "/tools/txt2epub/api/convert":
            self.converter(ConverterHandler.do_POST)
            return
        if not self.local_request(mutation=True):
            return
        if route != "/api/tools":
            self.error(404, "接口不存在；入口网站不会运行任意命令。")
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self.error(400, "Content-Length 无效。")
            return
        if not 0 < length <= MAX_JSON_BYTES:
            self.error(413 if length > MAX_JSON_BYTES else 400, "工具设置不能为空且不能超过 64 KiB。")
            return
        try:
            body = self.rfile.read(length)
            if len(body) != length:
                raise ValueError("上传不完整。")
            tool = self.server.registry.add(json.loads(body))
        except (ValueError, RecursionError):
            self.error(400, "工具设置无效，请检查字段类型、长度、网址格式及配置文件。")
            return
        except TimeoutError:
            self.error(408, "请求超时。")
            return
        except OSError:
            self.error(500, "保存工具配置失败，请检查写入权限。")
            return
        self.json(201, {"tool": tool})

    def do_DELETE(self):
        if not self.local_request(mutation=True):
            return
        route = urlsplit(self.path).path
        if not route.startswith("/api/tools/"):
            self.error(404, "接口不存在。")
            return
        try:
            self.server.registry.remove(route[len("/api/tools/"):])
        except ProtectedToolError:
            self.error(403, "内置工具不能删除。")
            return
        except LookupError:
            self.error(404, "工具不存在。")
            return
        except (OSError, ValueError, RecursionError):
            self.error(500, "更新工具配置失败，请检查配置与写入权限。")
            return
        self.json(200, {"ok": True})


def main():
    parser = argparse.ArgumentParser(description="启动本机脚本工具箱（无第三方依赖）")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--config", type=Path, default=ROOT / "tools.json")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("端口须在 1–65535 之间。")
    registry = Registry(args.config)
    try:
        registry.load()
        server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    except (OSError, ValueError, RecursionError) as exc:
        parser.exit(1, f"启动失败：{exc}\n请检查配置或使用 --port 8081 更换端口。\n")
    server.registry = registry
    print(f"脚本工具箱：http://127.0.0.1:{args.port}\n配置：{registry.path}\n按 Ctrl+C 停止。", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
