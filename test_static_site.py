import json
import re
import shutil
import subprocess
import tempfile
import unittest
from html.parser import HTMLParser
from pathlib import Path
from urllib.parse import urljoin, urlsplit

from build_site import build, normalize_base
from script_hub.archive_assets import PUBLIC_TYPES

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
    @classmethod
    def setUpClass(cls):
        # Keep the packager testable before the first Vite build. CI and normal
        # post-build runs check the actual hashed bundle instead of the fixture.
        cls.source = SOURCE
        if not (SOURCE / 'listening-archive/dist/index.html').is_file():
            fixture = tempfile.TemporaryDirectory()
            cls.addClassCleanup(fixture.cleanup)
            cls.source = Path(fixture.name)
            for name in ('script_hub/web', 'txt2epub/web'):
                shutil.copytree(SOURCE / name, cls.source / name)
            shutil.copyfile(SOURCE / 'script_hub/tools.json', cls.source / 'script_hub/tools.json')
            dist = cls.source / 'listening-archive/dist'
            (dist / 'assets').mkdir(parents=True)
            (dist / 'index.html').write_text('<script src="./assets/main.js"></script>')
            (dist / 'assets/main.js').write_text('void 0')
            (dist / 'secret.py').write_text('')
            (dist / '.private.json').write_text('{}')

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.output = Path(self.folder.name) / "site"

    def tearDown(self):
        self.folder.cleanup()

    def test_builds_portal_converter_and_worker_with_config_before_app(self):
        build(self.source, self.output, "/SelfBuildTools/")
        for relative in ["index.html", "tools/txt2epub/index.html"]:
            page = (self.output / relative).read_text(encoding="utf-8")
            self.assertIn('data-mode="static"', page)
            self.assertLess(page.index("site-config.js"), page.index("app.js"))
        self.assertIn("convertBytes", (self.output / "tools/txt2epub/epub-worker.js").read_text())
        self.assertIn("TxtEpubBrowser", (self.output / "tools/txt2epub/epub-browser.js").read_text())
        self.assertTrue((self.output / ".nojekyll").is_file())

    def test_all_html_assets_resolve_under_repository_subpath(self):
        build(self.source, self.output, "/SelfBuildTools/")
        for relative in ["index.html", "tools/txt2epub/index.html", "tools/listening-archive/index.html"]:
            parser = Resources()
            parser.feed((self.output / relative).read_text(encoding="utf-8"))
            base = "https://mars0205.github.io/SelfBuildTools/" + relative
            for reference in parser.urls:
                url = urlsplit(urljoin(base, reference))
                self.assertEqual(url.netloc, "mars0205.github.io")
                self.assertTrue(url.path.startswith("/SelfBuildTools/"), reference)
                self.assertTrue((self.output / url.path[len("/SelfBuildTools/"):]).is_file(), reference)

    def test_configuration_is_static_valid_js_and_preserves_registry(self):
        build(self.source, self.output, "/SelfBuildTools/")
        self.assertEqual(json.loads((self.output / "tools.json").read_text()), json.loads((SOURCE / "script_hub/tools.json").read_text()))
        for relative in ["site-config.js", "tools/txt2epub/site-config.js"]:
            path = self.output / relative
            text = path.read_text()
            self.assertIn('"basePath": "/SelfBuildTools/"', text)
            subprocess.run(["node", "--check", str(path)], check=True, capture_output=True)

    def test_root_site_base_supported(self):
        build(self.source, self.output, "/")
        self.assertIn('"basePath": "/"', (self.output / "site-config.js").read_text())

    def test_build_includes_only_public_asset_allowlist(self):
        build(self.source, self.output, "/SelfBuildTools/")
        names = {path.relative_to(self.output).as_posix() for path in self.output.rglob("*") if path.is_file()}
        expected = {"index.html", "app.js", "style.css", "site-config.js", "tools.json", ".nojekyll"}
        expected |= {"tools/txt2epub/" + name for name in ["index.html", "app.js", "style.css", "site-config.js", "epub-browser.js", "epub-worker.js"]}
        archive = self.source / 'listening-archive/dist'
        for path in archive.rglob('*'):
            relative = path.relative_to(archive)
            if (path.is_file() and not path.is_symlink() and not any(part.startswith('.') for part in relative.parts)
                    and path.suffix.lower() in PUBLIC_TYPES):
                expected.add('tools/listening-archive/' + relative.as_posix())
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
