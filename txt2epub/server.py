#!/usr/bin/env python3
"""Local-only web interface for txt_to_epub (Python 3.10+)."""
from __future__ import annotations

import argparse
import base64
import binascii
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote, urlsplit

if __package__:
    from .txt_to_epub import MAX_FILE_BYTES, MAX_COVER_BYTES, convert_bytes
else:
    from txt_to_epub import MAX_FILE_BYTES, MAX_COVER_BYTES, convert_bytes

WEB_ROOT = Path(__file__).resolve().parent / "web"
MAX_REQUEST_BYTES = ((MAX_FILE_BYTES + 2) // 3) * 4 + ((MAX_COVER_BYTES + 2) // 3) * 4 + 16_384
STATIC_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
}


class Handler(BaseHTTPRequestHandler):
    server_version = "TxtToEpub/1.0"

    def setup(self) -> None:
        super().setup()
        self.connection.settimeout(30)

    def respond(self, status: int, body: bytes, content_type: str,
                headers: dict[str, str] | None = None) -> None:
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
        for key, value in (headers or {}).items():
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def error(self, status: int, message: str) -> None:
        self.respond(status, json.dumps({"error": message}, ensure_ascii=False).encode("utf-8"),
                     "application/json; charset=utf-8")

    def allowed_host(self) -> bool:
        # Restrict this local utility to loopback names, including against DNS rebinding.
        port = self.server.server_port
        allowed = {f"127.0.0.1:{port}", f"localhost:{port}"}
        if port == 80:
            allowed.update({"127.0.0.1", "localhost"})
        return self.headers.get("Host", "").lower() in allowed

    def do_GET(self) -> None:
        if not self.allowed_host():
            self.error(403, "请通过本机 localhost 或 127.0.0.1 地址访问。")
            return
        route = STATIC_FILES.get(urlsplit(self.path).path)
        if route is None:
            self.error(404, "页面不存在。")
            return
        filename, content_type = route
        try:
            data = (WEB_ROOT / filename).read_bytes()
        except OSError:
            self.error(500, "界面文件缺失，请检查 web 目录。")
            return
        self.respond(200, data, content_type)

    do_HEAD = do_GET

    def do_POST(self) -> None:
        if not self.allowed_host():
            self.error(403, "请通过本机 localhost 或 127.0.0.1 地址访问。")
            return
        if urlsplit(self.path).path != "/api/convert":
            self.error(404, "接口不存在。")
            return
        origin = self.headers.get("Origin")
        expected = "http://" + self.headers.get("Host", "")
        if (origin is not None and origin != expected) or self.headers.get("Sec-Fetch-Site") == "cross-site":
            self.error(403, "不允许跨站转换请求。")
            return
        if self.headers.get("Content-Type", "").split(";")[0].strip().lower() != "application/json":
            self.error(415, "请求须使用 application/json。")
            return
        if self.headers.get("Transfer-Encoding"):
            self.error(400, "不支持分块上传。")
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self.error(400, "无效的 Content-Length。")
            return
        if length <= 0:
            self.error(400, "请求内容不能为空。")
            return
        if length > MAX_REQUEST_BYTES:
            self.error(413, "请求过大：TXT 上限 10 MiB，封面上限 5 MiB。")
            return
        try:
            body = self.rfile.read(length)
            if len(body) != length:
                raise ValueError("上传不完整，请重试。")
            payload = json.loads(body)
            if not isinstance(payload, dict):
                raise ValueError("请求格式错误。")
            filename = payload.get("filename", "")
            if not isinstance(filename, str) or not filename.lower().endswith(".txt") or len(filename) > 255:
                raise ValueError("请选择 .txt 文件，且文件名不超过 255 个字符。")
            content = payload.get("content")
            if not isinstance(content, str):
                raise ValueError("缺少文件数据。")
            try:
                data = base64.b64decode(content, validate=True)
            except (ValueError, binascii.Error):
                raise ValueError("文件数据不是有效的 Base64。") from None
            if len(data) > MAX_FILE_BYTES:
                self.error(413, "上传文件不能超过 10 MiB。")
                return
            default_title = Path(filename.replace("\\", "/")).stem
            title = payload.get("title", "")
            if not isinstance(title, str):
                raise ValueError("书名必须是文本。")
            split = payload.get("split_chapters", True)
            if not isinstance(split, bool):
                raise ValueError("分章选项必须为布尔值。")
            encoding = payload.get("encoding", "auto")
            if not isinstance(encoding, str):
                raise ValueError("编码必须是文本。")
            cover = None
            cover_payload = payload.get("cover")
            if cover_payload is not None:
                if not isinstance(cover_payload, dict):
                    raise ValueError("封面数据格式错误。")
                cover_filename = cover_payload.get("filename")
                cover_content = cover_payload.get("content")
                if not isinstance(cover_filename, str) or not cover_filename.strip() or len(cover_filename) > 255:
                    raise ValueError("封面文件名无效，须为 1–255 个字符。")
                if not isinstance(cover_content, str):
                    raise ValueError("缺少封面文件数据。")
                if len(cover_content) > ((MAX_COVER_BYTES + 2) // 3) * 4:
                    self.error(413, "封面图片不能超过 5 MiB。")
                    return
                try:
                    cover = base64.b64decode(cover_content, validate=True)
                except (ValueError, binascii.Error):
                    raise ValueError("封面数据不是有效的 Base64。") from None
                if len(cover) > MAX_COVER_BYTES:
                    self.error(413, "封面图片不能超过 5 MiB。")
                    return
            result = convert_bytes(data, title=title.strip() or default_title,
                                   author=payload.get("author", "佚名"),
                                   language=payload.get("language", "zh-CN"),
                                   encoding=encoding, split_chapters=split, cover=cover)
        except (ValueError, UnicodeError, RecursionError) as exc:
            message = "请求不是有效的 JSON。" if isinstance(exc, (json.JSONDecodeError, RecursionError)) else str(exc)
            self.error(400, message)
            return
        except TimeoutError:
            self.error(408, "上传超时，请重试。")
            return
        download_name = (title.strip() or default_title)[:200] + ".epub"
        self.respond(200, result.data, "application/epub+zip", {
            "Content-Disposition": f"attachment; filename=book.epub; filename*=UTF-8''{quote(download_name, safe='', errors='replace')}",
            "X-Chapter-Count": str(result.chapter_count),
            "X-Detected-Encoding": result.encoding,
        })


def main() -> None:
    parser = argparse.ArgumentParser(description="启动本机 TXT 转 EPUB 网页")
    parser.add_argument("--port", type=int, default=8000, help="端口，默认 8000")
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("端口须在 1–65535 之间。")
    try:
        server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    except OSError as exc:
        parser.exit(1, f"启动失败：{exc}；端口被占用时可用 --port 8001。\n")
    print(f"TXT → EPUB 已启动：http://127.0.0.1:{server.server_port}\n按 Ctrl+C 停止。", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
