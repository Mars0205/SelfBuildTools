"""Run from script_hub: python3 -m unittest -v"""
import base64
import concurrent.futures
import http.client
import io
import json
import tempfile
import threading
import unittest
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path
from unittest.mock import patch

from server import Handler, MAX_JSON_BYTES, Registry, ThreadingHTTPServer, validate_tool, validate_url

ROOT = Path(__file__).resolve().parent
DEFAULT = json.dumps({"tools": [
    {"id": "txt2epub", "name": "TXT 转 EPUB", "kind": "builtin", "url": "/tools/txt2epub/", "category": "文档工具"},
    {"id": "sample-command", "name": "示例命令", "kind": "command", "command": "python3 example.py"},
    {"id": "sample-link", "name": "示例链接", "kind": "link", "url": "https://example.com"},
]})


def example(**options):
    return {"name": "测试工具", "kind": "link", "url": "https://example.com/tool", "category": "测试", "tags": ["Python"], **options}


class RegistryTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.path = Path(self.folder.name) / "tools.json"
        self.path.write_text(DEFAULT, encoding="utf-8")
        self.registry = Registry(self.path)

    def tearDown(self):
        self.folder.cleanup()

    def test_defaults(self):
        tools = self.registry.load()
        self.assertEqual(len(tools), 3)
        self.assertEqual(tools[0]["url"], "/tools/txt2epub/")
        self.assertEqual(tools[1]["kind"], "command")

    def test_add_persist_and_delete(self):
        tool = self.registry.add(example())
        self.assertEqual(len(self.registry.load()), 4)
        self.assertEqual(Registry(self.path).load()[-1], tool)
        self.registry.remove(tool["id"])
        self.assertEqual(len(self.registry.load()), 3)

    def test_command_is_only_saved_not_executed(self):
        marker = Path(self.folder.name) / "must-not-exist"
        tool = self.registry.add(example(kind="command", command=f"touch {marker}"))
        self.assertEqual(tool["command"], f"touch {marker}")
        self.assertFalse(marker.exists())

    def test_readonly_builtin_and_unknown_id(self):
        with self.assertRaises(PermissionError):
            self.registry.remove("txt2epub")
        with self.assertRaises(LookupError):
            self.registry.remove("unknown")
        self.assertEqual(len(self.registry.load()), 3)

    def test_url_validation(self):
        for url in ["https://example.com/a?q=test#fragment", "http://127.0.0.1:8000/", "/local/tool/"]:
            self.assertEqual(validate_url(url), url)
        for url in ["javascript:alert(1)", "data:text/html,a", "file:///etc/passwd", "//evil.example", "/\\evil.example", "https://user:pass@example.com", "http:evil.example", "https://", "http://example.com:bad", "https://exa mple.com", "https://exa\nmple.com"]:
            with self.subTest(url=url), self.assertRaises(ValueError):
                validate_url(url)

    def test_invalid_tool_fields(self):
        for payload in [[], example(name=""), example(name="x" * 81), example(tags="tag"),
                        example(tags=["x"] * 9), example(kind="builtin"), example(kind="run"),
                        example(kind="command", command=""), example(name="x\x00y"),
                        example(notes="x\ud800y"), example(category=12), example(tags=[5])]:
            with self.subTest(payload=str(payload)[:90]), self.assertRaises(ValueError):
                self.registry.add(payload)

    def test_concurrent_additions_are_not_lost(self):
        with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
            tools = list(pool.map(lambda i: self.registry.add(example(name=f"tool {i}")), range(15)))
        self.assertEqual(len(self.registry.load()), 18)
        self.assertEqual(len({tool["id"] for tool in tools}), 15)

    def test_bad_configuration_is_not_overwritten(self):
        self.path.write_text("{broken", encoding="utf-8")
        with self.assertRaises(ValueError):
            self.registry.add(example())
        self.assertEqual(self.path.read_text(), "{broken")

    def test_duplicate_ids_rejected(self):
        tool = self.registry.load()[1]
        self.path.write_text(json.dumps({"tools": [tool, tool]}), encoding="utf-8")
        with self.assertRaisesRegex(ValueError, "重复"):
            self.registry.load()


class QuietHandler(Handler):
    def log_message(self, *args):
        pass


class PortalTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.folder = tempfile.TemporaryDirectory()
        cls.path = Path(cls.folder.name) / "tools.json"
        cls.path.write_text(DEFAULT, encoding="utf-8")
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), QuietHandler)
        cls.server.registry = Registry(cls.path)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.thread.join()
        cls.folder.cleanup()

    def setUp(self):
        self.path.write_text(DEFAULT, encoding="utf-8")

    def request(self, method, path, body=None, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=10)
        try:
            connection.request(method, path, body, headers or {})
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()

    def post(self, value, headers=None):
        return self.request("POST", "/api/tools", json.dumps(value), {"Content-Type": "application/json", **(headers or {})})

    def test_list_tools(self):
        status, headers, body = self.request("GET", "/api/tools")
        self.assertEqual(status, 200)
        self.assertEqual(len(json.loads(body)["tools"]), 3)
        self.assertEqual(headers["Cache-Control"], "no-store")

    def test_add_delete_and_persistence(self):
        status, _, body = self.post(example())
        self.assertEqual(status, 201, body)
        tool = json.loads(body)["tool"]
        self.assertEqual(Registry(self.path).load()[-1]["id"], tool["id"])
        status, _, body = self.request("DELETE", "/api/tools/" + tool["id"], headers={"Content-Type": "application/json"})
        self.assertEqual(status, 200, body)
        self.assertTrue(json.loads(body)["ok"])
        self.assertEqual(len(Registry(self.path).load()), 3)

    def test_static_assets(self):
        for path, content_type in [("/", "text/html"), ("/style.css", "text/css"), ("/app.js", "text/javascript")]:
            status, headers, body = self.request("GET", path)
            self.assertEqual(status, 200, body)
            self.assertTrue(headers["Content-Type"].startswith(content_type))
            self.assertGreater(len(body), 0)
        status, headers, body = self.request("HEAD", "/")
        self.assertEqual(status, 200)
        self.assertEqual(body, b"")
        self.assertGreater(int(headers["Content-Length"]), 0)

    def test_epub_mounted_routes(self):
        self.assertEqual(self.request("GET", "/tools/txt2epub")[0], 302)
        for path in ["/tools/txt2epub/", "/tools/txt2epub/index.html", "/tools/txt2epub/style.css", "/tools/txt2epub/app.js"]:
            status, _, body = self.request("GET", path)
            self.assertEqual(status, 200, body)
        _, _, body = self.request("GET", "/tools/txt2epub/app.js")
        self.assertIn(b'fetch("api/convert"', body)
        _, _, body = self.request("HEAD", "/tools/txt2epub/")
        self.assertEqual(body, b"")

    def test_archive_mounted_routes(self):
        base = '/tools/listening-archive/'
        self.assertIn(base, [tool.get('url') for tool in Registry(ROOT / 'tools.json').load()])
        with tempfile.TemporaryDirectory() as tmp, patch('server.WORKSPACE', Path(tmp)):
            self.assertEqual(self.request('GET', base[:-1])[1]['Location'], base)
            self.assertEqual(self.request('GET', base)[0], 503)
            dist = Path(tmp) / 'listening-archive/dist'
            (dist / 'assets').mkdir(parents=True)
            (dist / 'index.html').write_text('archive')
            (dist / 'assets/main.js').write_text('void 0')
            (dist / '.private.json').write_text('{}')
            (dist / 'secret.py').write_text('')
            (dist / 'outside').symlink_to(dist.parent, target_is_directory=True)
            (dist.parent / 'package.json').write_text('{}')
            self.assertEqual(self.request('GET', base)[2], b'archive')
            self.assertEqual(self.request('HEAD', base + 'assets/main.js')[1]['Content-Type'], 'text/javascript; charset=utf-8')
            for path in ['secret.py', '.private.json', 'outside/package.json', '%2e%2e/package.json']:
                self.assertEqual(self.request('GET', base + path)[0], 404)

    def test_epub_conversion_through_portal(self):
        payload = {"filename": "book.txt", "content": base64.b64encode("第一章 开始\n正文".encode()).decode()}
        status, headers, body = self.request("POST", "/tools/txt2epub/api/convert", json.dumps(payload), {"Content-Type": "application/json"})
        self.assertEqual(status, 200, body)
        self.assertEqual(headers["Content-Type"], "application/epub+zip")
        with zipfile.ZipFile(io.BytesIO(body)) as archive:
            self.assertIsNone(archive.testzip())
            ET.fromstring(archive.read("OEBPS/content.opf"))

    def test_protected_builtin_and_absent_tool(self):
        for identifier, expected in [("txt2epub", 403), ("absent", 404)]:
            status, _, _ = self.request("DELETE", "/api/tools/" + identifier, headers={"Content-Type": "application/json"})
            self.assertEqual(status, expected)

    def test_no_arbitrary_run_and_no_file_access(self):
        for path in ["/tools.json", "/server.py", "/../gen_docx_template.py", "/tools/txt2epub/../../server.py", "/web/test_web.js"]:
            self.assertEqual(self.request("GET", path)[0], 404)
        self.assertEqual(self.request("POST", "/api/run", b"{}", {"Content-Type": "application/json"})[0], 404)

    def test_invalid_inputs(self):
        for data in [[], {}, example(url="javascript:alert(1)"), example(kind="builtin")]:
            self.assertEqual(self.post(data)[0], 400)
        self.assertEqual(self.request("POST", "/api/tools", b"{", {"Content-Type": "application/json"})[0], 400)
        self.assertEqual(self.request("POST", "/api/tools", b"{}")[0], 415)
        self.assertEqual(self.request("POST", "/api/tools", b"{}", {"Content-Type": "application/json", "Content-Length": str(MAX_JSON_BYTES + 1)})[0], 413)

    def test_host_and_origin_protection(self):
        self.assertEqual(self.request("GET", "/", headers={"Host": "evil.example"})[0], 403)
        self.assertEqual(self.post(example(), {"Origin": "https://evil.example"})[0], 403)
        self.assertEqual(self.post(example(), {"Sec-Fetch-Site": "cross-site"})[0], 403)
        self.assertEqual(self.request("DELETE", "/api/tools/docx-template", headers={"Content-Type": "application/json", "Origin": "null"})[0], 403)

    def test_bad_config_returns_json(self):
        self.path.write_text("{bad", encoding="utf-8")
        status, _, body = self.request("GET", "/api/tools")
        self.assertEqual(status, 500)
        self.assertIn("error", json.loads(body))


if __name__ == "__main__":
    unittest.main()
