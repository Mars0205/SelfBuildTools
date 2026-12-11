"""Run with: python3 -m unittest -v"""
import base64
import codecs
import http.client
import io
import json
import subprocess
import struct
import zlib
import sys
import tempfile
import threading
import unittest
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

from server import Handler, MAX_REQUEST_BYTES, ThreadingHTTPServer
from txt_to_epub import MAX_FILE_BYTES, MAX_COVER_BYTES, SECTION_CHARS, convert_bytes, decode_text, split_text, inspect_cover

ROOT = Path(__file__).resolve().parent
SAMPLE = "这是一段前言。\n\n第一章 启程\n你好，世界。<>&\n第二章 归来\n故事结束。"


def png_chunk(kind, payload):
    return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", zlib.crc32(kind + payload) & 0xffffffff)


def make_png(width=2, height=3):
    return (b"\x89PNG\r\n\x1a\n"
            + png_chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + png_chunk(b"IDAT", zlib.compress(b"\x00\x32\x64\x4b\x32\x64\x4b" * 3))
            + png_chunk(b"IEND", b""))


PNG_COVER = make_png()
# Real baseline JPEG fixture, generated once; tests do not require Pillow.
JPEG_COVER = base64.b64decode(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAADAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAwX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCRAGlv/9k="
)
PROGRESSIVE_JPEG = base64.b64decode(
    "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wgARCAADAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAVAQEBAAAAAAAAAAAAAAAAAAACBP/aAAwDAQACEAMQAAABkAy//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABAD/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPxB//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPxB//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxB//9k="
)


class ConverterTests(unittest.TestCase):
    def test_epub_structure_and_escape(self):
        result = convert_bytes(SAMPLE.encode(), title='书名 <&> "', author="作者 & 朋友")
        self.assertEqual(result.chapter_count, 3)
        with zipfile.ZipFile(io.BytesIO(result.data)) as archive:
            self.assertIsNone(archive.testzip())
            first = archive.infolist()[0]
            self.assertEqual(first.filename, "mimetype")
            self.assertEqual(first.compress_type, zipfile.ZIP_STORED)
            self.assertEqual(first.extra, b"")
            self.assertEqual(archive.read(first), b"application/epub+zip")
            for name in archive.namelist():
                if name.endswith((".xml", ".opf", ".xhtml", ".ncx")):
                    ET.fromstring(archive.read(name))
            opf = ET.fromstring(archive.read("OEBPS/content.opf"))
            ns = {"o": "http://www.idpf.org/2007/opf", "dc": "http://purl.org/dc/elements/1.1/"}
            self.assertEqual(opf.find("o:metadata/dc:title", ns).text, '书名 <&> "')
            self.assertEqual(opf.get("version"), "3.0")
            manifest = opf.findall("o:manifest/o:item", ns)
            ids = {item.get("id") for item in manifest}
            self.assertEqual(len(ids), len(manifest))
            for item in manifest:
                self.assertIn("OEBPS/" + item.get("href"), archive.namelist())
            for item in opf.findall("o:spine/o:itemref", ns):
                self.assertIn(item.get("idref"), ids)
            self.assertIn("&lt;&gt;&amp;", archive.read("OEBPS/chapter-0002.xhtml").decode())
            nav = ET.fromstring(archive.read("OEBPS/nav.xhtml"))
            self.assertEqual(len(nav.findall(".//{http://www.w3.org/1999/xhtml}a")), 3)

    def test_encodings(self):
        for encoding in ("utf-8", "utf-8-sig", "gb18030", "utf-16", "utf-32"):
            with self.subTest(encoding=encoding):
                text, detected = decode_text(SAMPLE.encode(encoding))
                self.assertEqual(text, SAMPLE)
                self.assertEqual(detected, "utf-8" if encoding == "utf-8-sig" else encoding)
        traditional = "第一章 出發\n這是一本書。"
        self.assertEqual(decode_text(traditional.encode("big5"), "big5")[0], traditional)

    def test_split_headings(self):
        sections = split_text("序言\n开头\n第1章 开始\n正文\nChapter II Ending\n结束\n## 附录\n内容")
        self.assertEqual([title for title, _ in sections], ["序言", "第1章 开始", "Chapter II Ending", "附录"])

    def test_headings_only_are_kept(self):
        self.assertEqual(split_text("第一章\n第二章"), [("第一章", []), ("第二章", [])])

    def test_plain_text_and_no_split(self):
        self.assertEqual(split_text("普通文本\r\n下一行"), [("正文", ["普通文本", "下一行"])])
        result = convert_bytes(SAMPLE.encode(), split_chapters=False)
        self.assertEqual(result.chapter_count, 1)

    def test_large_section_is_bounded_without_losing_text(self):
        source = "字" * (SECTION_CHARS * 2 + 37)
        sections = split_text(source)
        self.assertEqual(len(sections), 3)
        self.assertEqual("".join(p for _, lines in sections for p in lines), source)
        self.assertTrue(all(sum(map(len, lines)) <= SECTION_CHARS for _, lines in sections))

    def test_reject_empty_binary_and_bad_encoding(self):
        for data, encoding in [(b"", "auto"), (b" \n\t", "auto"), (b"a\x00b", "auto"),
                               (b"\xff", "utf-8"), (b"hello", "latin-1")]:
            with self.subTest(data=data, encoding=encoding), self.assertRaises(ValueError):
                decode_text(data, encoding)

    def test_size_limit(self):
        with self.assertRaisesRegex(ValueError, "10 MiB"):
            convert_bytes(b"x" * (MAX_FILE_BYTES + 1))

    def test_xml_invalid_characters_removed(self):
        result = convert_bytes("正文\x01内容😀".encode(), title="书\x08名")
        with zipfile.ZipFile(io.BytesIO(result.data)) as archive:
            page = ET.fromstring(archive.read("OEBPS/chapter-0001.xhtml"))
            self.assertIn("正文内容😀", "".join(page.itertext()))

    def test_metadata_validation(self):
        for options in ({"title": "a" * 201}, {"author": None}, {"language": 'zh"<>'}):
            with self.subTest(options=options), self.assertRaises(ValueError):
                convert_bytes(b"text", **options)

    def test_covers_embedded_with_metadata_and_first_spine_page(self):
        for image, extension, mime in [(PNG_COVER, "png", "image/png"),
                                       (JPEG_COVER, "jpg", "image/jpeg"),
                                       (PROGRESSIVE_JPEG, "jpg", "image/jpeg")]:
            with self.subTest(extension=extension):
                self.assertEqual(inspect_cover(image), (extension, mime))
                result = convert_bytes(SAMPLE.encode(), title="封面 <&> 测试", cover=image)
                self.assertEqual(result.chapter_count, 3)
                with zipfile.ZipFile(io.BytesIO(result.data)) as archive:
                    self.assertEqual(archive.read(f"OEBPS/cover.{extension}"), image)
                    self.assertIsNone(archive.testzip())
                    for name in archive.namelist():
                        if name.endswith((".xml", ".opf", ".xhtml", ".ncx")):
                            ET.fromstring(archive.read(name))
                    opf = ET.fromstring(archive.read("OEBPS/content.opf"))
                    ns = {"o": "http://www.idpf.org/2007/opf"}
                    cover_item = opf.find('o:manifest/o:item[@properties="cover-image"]', ns)
                    self.assertEqual(cover_item.get("href"), f"cover.{extension}")
                    self.assertEqual(cover_item.get("media-type"), mime)
                    self.assertEqual(opf.find('o:metadata/o:meta[@name="cover"]', ns).get("content"), cover_item.get("id"))
                    self.assertEqual(opf.find("o:spine/o:itemref", ns).get("idref"), "cover-page")
                    page = ET.fromstring(archive.read("OEBPS/cover.xhtml"))
                    img = page.find(".//{http://www.w3.org/1999/xhtml}img")
                    self.assertEqual(img.get("src"), cover_item.get("href"))
                    self.assertEqual(img.get("alt"), "封面 <&> 测试的封面")
                    for item in opf.findall("o:manifest/o:item", ns):
                        self.assertIn("OEBPS/" + item.get("href"), archive.namelist())

    def test_no_cover_is_backward_compatible(self):
        result = convert_bytes(b"text", cover=None)
        with zipfile.ZipFile(io.BytesIO(result.data)) as archive:
            self.assertFalse(any("cover" in name for name in archive.namelist()))
            self.assertNotIn(b"cover-image", archive.read("OEBPS/content.opf"))

    def test_reject_invalid_and_truncated_covers(self):
        images = [b"", b"not an image", b"<svg/>", b"GIF89a", PNG_COVER[:24],
                  PNG_COVER[:-1], PNG_COVER[:40] + bytes([PNG_COVER[40] ^ 1]) + PNG_COVER[41:],
                  JPEG_COVER[:20], JPEG_COVER[:-2], b"\xff\xd8\xff\xd9", "text"]
        for image in images:
            with self.subTest(image=str(image)[:40]), self.assertRaises(ValueError):
                convert_bytes(b"text", cover=image)

    def test_cover_size_limit_and_exact_boundary(self):
        with self.assertRaisesRegex(ValueError, "5 MiB"):
            inspect_cover(b"x" * (MAX_COVER_BYTES + 1))
        padding = png_chunk(b"tEXt", b"note\x00" + b"x" * (MAX_COVER_BYTES - len(PNG_COVER) - 17))
        boundary_png = PNG_COVER[:33] + padding + PNG_COVER[33:]
        self.assertEqual(len(boundary_png), MAX_COVER_BYTES)
        self.assertEqual(inspect_cover(boundary_png), ("png", "image/png"))

    def test_cover_dimensions_limit(self):
        for width, height in [(0, 2), (10001, 1), (1, 10001), (8000, 6000)]:
            with self.subTest(width=width, height=height), self.assertRaisesRegex(ValueError, "尺寸"):
                inspect_cover(make_png(width, height))

    def test_cli_cover(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "book.txt"
            image = Path(folder) / "cover.png"
            source.write_text(SAMPLE, encoding="utf-8")
            image.write_bytes(PNG_COVER)
            command = [sys.executable, str(ROOT / "txt_to_epub.py"), str(source), "--cover", str(image)]
            result = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            with zipfile.ZipFile(source.with_suffix(".epub")) as archive:
                self.assertEqual(archive.read("OEBPS/cover.png"), PNG_COVER)
            image.write_bytes(b"invalid")
            failed = subprocess.run(command + ["--force"], capture_output=True, text=True)
            self.assertEqual(failed.returncode, 2)
            with zipfile.ZipFile(source.with_suffix(".epub")) as archive:
                self.assertEqual(archive.read("OEBPS/cover.png"), PNG_COVER)

    def test_cli_and_overwrite_protection(self):
        with tempfile.TemporaryDirectory() as folder:
            source = Path(folder) / "测试.txt"
            source.write_text(SAMPLE, encoding="utf-8")
            command = [sys.executable, str(ROOT / "txt_to_epub.py"), str(source), "--author", "测试作者"]
            first = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(first.returncode, 0, first.stderr)
            target = source.with_suffix(".epub")
            original = target.read_bytes()
            second = subprocess.run(command, capture_output=True, text=True)
            self.assertEqual(second.returncode, 2)
            self.assertEqual(target.read_bytes(), original)
            forced = subprocess.run(command + ["--force"], capture_output=True, text=True)
            self.assertEqual(forced.returncode, 0, forced.stderr)


class QuietHandler(Handler):
    def log_message(self, *args):
        pass


class WebTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()

    def request(self, method, path, body=None, headers=None):
        conn = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=10)
        try:
            conn.request(method, path, body, headers or {})
            response = conn.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            conn.close()

    def payload(self, **options):
        return {"filename": "示例.txt", "content": base64.b64encode(SAMPLE.encode()).decode(), **options}

    def post(self, payload, headers=None):
        return self.request("POST", "/api/convert", json.dumps(payload),
                            {"Content-Type": "application/json", **(headers or {})})

    def test_static_routes_and_head(self):
        for path, mime in [("/", "text/html"), ("/style.css", "text/css"), ("/app.js", "text/javascript")]:
            with self.subTest(path=path):
                status, headers, body = self.request("GET", path)
                self.assertEqual(status, 200)
                self.assertTrue(headers["Content-Type"].startswith(mime))
                self.assertGreater(len(body), 0)
                self.assertIn("Content-Security-Policy", headers)
        status, headers, body = self.request("HEAD", "/")
        self.assertEqual(status, 200)
        self.assertEqual(body, b"")
        self.assertGreater(int(headers["Content-Length"]), 0)

    def test_download_epub(self):
        status, headers, body = self.post(self.payload(title="书名", author="作者"))
        self.assertEqual(status, 200, body)
        self.assertEqual(headers["Content-Type"], "application/epub+zip")
        self.assertEqual(headers["X-Chapter-Count"], "3")
        self.assertEqual(headers["X-Detected-Encoding"], "utf-8")
        self.assertIn("filename*=UTF-8''", headers["Content-Disposition"])
        with zipfile.ZipFile(io.BytesIO(body)) as archive:
            self.assertIsNone(archive.testzip())

    def test_unicode_metadata_is_safe_for_download_header(self):
        status, headers, body = self.post(self.payload(title="书\ud800名"))
        self.assertEqual(status, 200, body)
        self.assertIn("filename*=UTF-8", headers["Content-Disposition"])
        with zipfile.ZipFile(io.BytesIO(body)) as archive:
            ET.fromstring(archive.read("OEBPS/content.opf"))

    def test_cover_upload(self):
        for image in (PNG_COVER, JPEG_COVER, PROGRESSIVE_JPEG):
            # File content, not the user-supplied suffix, determines EPUB media type.
            cover = {"filename": "封面.jpg", "content": base64.b64encode(image).decode()}
            status, headers, body = self.post(self.payload(cover=cover))
            self.assertEqual(status, 200, body)
            ext, _ = inspect_cover(image)
            with zipfile.ZipFile(io.BytesIO(body)) as archive:
                self.assertEqual(archive.read(f"OEBPS/cover.{ext}"), image)
        self.assertEqual(self.post(self.payload(cover=None))[0], 200)
        _, headers, _ = self.request("GET", "/")
        self.assertIn("blob:", headers["Content-Security-Policy"])

    def test_invalid_cover_uploads(self):
        covers = [[], "abc", {}, {"filename": "a.png", "content": "?"},
                  {"filename": "a.png", "content": ""}, {"filename": "a.png", "content": 123},
                  {"filename": [], "content": "dGV4dA=="},
                  {"filename": "a.png", "content": base64.b64encode(b"<svg/>").decode()},
                  {"filename": "a.png", "content": base64.b64encode(make_png(10001, 1)).decode()}]
        for cover in covers:
            with self.subTest(cover=str(cover)[:70]):
                status, _, body = self.post(self.payload(cover=cover))
                self.assertEqual(status, 400, body)
                self.assertIsInstance(json.loads(body)["error"], str)

    def test_oversized_cover_upload(self):
        cover = {"filename": "large.png", "content": base64.b64encode(b"x" * (MAX_COVER_BYTES + 1)).decode()}
        self.assertEqual(self.post(self.payload(cover=cover))[0], 413)

    def test_bad_requests(self):
        cases = [[], {}, self.payload(content="?!"), self.payload(filename="a.pdf"),
                 self.payload(content=""), self.payload(split_chapters="yes"),
                 self.payload(author=[]), self.payload(title=15), self.payload(encoding=[]),
                 self.payload(language="not valid")]
        for payload in cases:
            with self.subTest(payload=str(payload)[:80]):
                status, _, body = self.post(payload)
                self.assertEqual(status, 400, body)
                self.assertIsInstance(json.loads(body)["error"], str)

    def test_malformed_json(self):
        status, _, _ = self.request("POST", "/api/convert", b"{", {"Content-Type": "application/json"})
        self.assertEqual(status, 400)

    def test_reject_cross_site_and_bad_host(self):
        self.assertEqual(self.post(self.payload(), {"Origin": "https://evil.example"})[0], 403)
        self.assertEqual(self.post(self.payload(), {"Sec-Fetch-Site": "cross-site"})[0], 403)
        self.assertEqual(self.request("GET", "/", headers={"Host": "evil.example"})[0], 403)

    def test_unknown_route_and_path_traversal(self):
        self.assertEqual(self.request("GET", "/../txt_to_epub.py")[0], 404)
        self.assertEqual(self.request("GET", "/%2e%2e/server.py")[0], 404)
        self.assertEqual(self.request("POST", "/missing", b"{}")[0], 404)

    def test_wrong_content_type_and_oversized_request(self):
        self.assertEqual(self.request("POST", "/api/convert", b"{}")[0], 415)
        status, _, _ = self.request("POST", "/api/convert", b"{}", {
            "Content-Type": "application/json", "Content-Length": str(MAX_REQUEST_BYTES + 1)})
        self.assertEqual(status, 413)


if __name__ == "__main__":
    unittest.main()
