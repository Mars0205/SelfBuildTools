import json
import re
import subprocess
import tempfile
import unittest
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin, urlsplit

from build_site import build, normalize_base

ROOT = Path(__file__).resolve().parent
SOURCE = ROOT if (ROOT / "script_hub").is_dir() else ROOT.parent


class Resources(HTMLParser):
    def __init__(self):
        super().__init__()
        self.urls = []

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "script" and "src" in attrs:
            self.urls.append(attrs["src"])
        if tag == "link" and attrs.get("rel") == "stylesheet":
            self.urls.append(attrs["href"])


class StaticBuildTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.output = Path(self.folder.name) / "site"

    def tearDown(self):
        self.folder.cleanup()

    def test_builds_portal_converter_and_worker_with_config_before_app(self):
        build(SOURCE, self.output, "/SelfBuildTools/")
        for relative in ["index.html", "tools/txt2epub/index.html"]:
            page = (self.output / relative).read_text(encoding="utf-8")
            self.assertIn('data-mode="static"', page)
            self.assertLess(page.index("site-config.js"), page.index("app.js"))
        self.assertIn("convertBytes", (self.output / "tools/txt2epub/epub-worker.js").read_text())
        self.assertIn("TxtEpubBrowser", (self.output / "tools/txt2epub/epub-browser.js").read_text())
        self.assertTrue((self.output / ".nojekyll").is_file())

    def test_all_html_assets_resolve_under_repository_subpath(self):
        build(SOURCE, self.output, "/SelfBuildTools/")
        for relative in ["index.html", "tools/txt2epub/index.html"]:
            parser = Resources()
            parser.feed((self.output / relative).read_text(encoding="utf-8"))
            base = "https://mars0205.github.io/SelfBuildTools/" + relative
            for reference in parser.urls:
                url = urlsplit(urljoin(base, reference))
                self.assertEqual(url.netloc, "mars0205.github.io")
                self.assertTrue(url.path.startswith("/SelfBuildTools/"), reference)
                self.assertTrue((self.output / url.path[len("/SelfBuildTools/"):]).is_file(), reference)

    def test_configuration_is_static_valid_js_and_preserves_registry(self):
        build(SOURCE, self.output, "/SelfBuildTools/")
        self.assertEqual(json.loads((self.output / "tools.json").read_text()), json.loads((SOURCE / "script_hub/tools.json").read_text()))
        for relative in ["site-config.js", "tools/txt2epub/site-config.js"]:
            path = self.output / relative
            text = path.read_text()
            self.assertIn('"basePath": "/SelfBuildTools/"', text)
            subprocess.run(["node", "--check", str(path)], check=True, capture_output=True)

    def test_root_site_base_supported(self):
        build(SOURCE, self.output, "/")
        self.assertIn('"basePath": "/"', (self.output / "site-config.js").read_text())

    def test_build_includes_only_public_asset_allowlist(self):
        build(SOURCE, self.output, "/SelfBuildTools/")
        names = {path.relative_to(self.output).as_posix() for path in self.output.rglob("*") if path.is_file()}
        expected = {"index.html", "app.js", "style.css", "site-config.js", "tools.json", ".nojekyll"}
        expected |= {"tools/txt2epub/" + name for name in ["index.html", "app.js", "style.css", "site-config.js", "epub-browser.js", "epub-worker.js"]}
        self.assertEqual(names, expected)

    def test_refuses_to_overwrite_existing_output(self):
        self.output.mkdir()
        marker = self.output / "user-data.txt"
        marker.write_text("keep")
        with self.assertRaises(ValueError):
            build(SOURCE, self.output, "/SelfBuildTools/")
        self.assertEqual(marker.read_text(), "keep")

    def test_reject_invalid_base_paths(self):
        for value in ["SelfBuildTools", "//", "/../", "/./", "/a/../", "/a b/", "/<script>/", "/a", "/a\\b/"]:
            with self.subTest(value=value), self.assertRaises(ValueError):
                normalize_base(value)
        self.assertEqual(normalize_base("/A-b_2.v1/"), "/A-b_2.v1/")


if __name__ == "__main__":
    unittest.main()
