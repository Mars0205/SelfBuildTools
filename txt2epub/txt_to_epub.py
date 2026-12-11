#!/usr/bin/env python3
"""Convert plain text to EPUB 3 with only the Python standard library."""
from __future__ import annotations

import argparse
import codecs
import io
import re
import uuid
import zipfile
import zlib
from dataclasses import dataclass
from datetime import datetime, timezone
from html import escape
from pathlib import Path

MAX_FILE_BYTES = 10 * 1024 * 1024
MAX_COVER_BYTES = 5 * 1024 * 1024
SECTION_CHARS = 40_000
ENCODINGS = ("auto", "utf-8", "gb18030", "utf-16", "big5")
CHAPTER = re.compile(
    r"^(?:第[零〇一二三四五六七八九十百千万两壹贰叁肆伍陆柒捌玖拾佰仟\d]+[章回节卷部篇](?:.*)"
    r"|(?:chapter|part|book)\s+(?:\d+|[ivxlcdm]+)\b.*"
    r"|(?:序章|序言|前言|楔子|引子|后记|尾声|终章|结语)(?:[\s：:　].*)?"
    r"|#{1,3}\s+.+)$", re.IGNORECASE,
)
INVALID_XML = re.compile("[^\x09\x0a\x0d\x20-\ud7ff\ue000-\ufffd\U00010000-\U0010ffff]")


@dataclass(frozen=True)
class ConversionResult:
    data: bytes
    encoding: str
    chapter_count: int


def decode_text(data: bytes, encoding: str = "auto") -> tuple[str, str]:
    if not data:
        raise ValueError("TXT 文件为空。")
    if len(data) > MAX_FILE_BYTES:
        raise ValueError("TXT 文件不能超过 10 MiB。")
    if encoding not in ENCODINGS:
        raise ValueError("不支持的编码，请选择 auto、utf-8、gb18030、utf-16 或 big5。")
    if encoding == "auto":
        # BOMs must precede the UTF-8 / GB18030 attempts.
        if data.startswith((codecs.BOM_UTF32_LE, codecs.BOM_UTF32_BE)):
            candidates = ("utf-32",)
        elif data.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)):
            candidates = ("utf-16",)
        else:
            candidates = ("utf-8-sig", "gb18030", "big5")
    else:
        candidates = ("utf-8-sig" if encoding == "utf-8" else encoding,)
    for candidate in candidates:
        try:
            text = data.decode(candidate)
            break
        except UnicodeError:
            continue
    else:
        raise ValueError("无法解码文件，请手动选择正确编码；UTF-16 文件需包含 BOM。")
    # A null in decoded text is a common indication of a binary file or wrong encoding.
    if "\x00" in text:
        raise ValueError("文件包含空字符，可能不是 TXT，或编码选择有误。")
    text = INVALID_XML.sub("", text).replace("\r\n", "\n").replace("\r", "\n").lstrip("\ufeff")
    if not text.strip():
        raise ValueError("TXT 文件没有可转换的正文。")
    return text, "utf-8" if candidate == "utf-8-sig" else candidate


def split_text(text: str, enabled: bool = True) -> list[tuple[str, list[str]]]:
    sections: list[tuple[str, list[str]]] = []
    heading: str | None = None
    paragraphs: list[str] = []
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        if enabled and len(line) <= 120 and CHAPTER.fullmatch(line):
            if heading is not None or paragraphs:
                sections.append((heading or "前言", paragraphs))
            heading, paragraphs = re.sub(r"^#{1,3}\s+", "", line), []
        else:
            paragraphs.append(line)
    if heading is not None or paragraphs:
        sections.append((heading or "正文", paragraphs))

    # Bound individual XHTML sizes, including books without recognisable headings.
    bounded: list[tuple[str, list[str]]] = []
    for title, lines in sections:
        chunk: list[str] = []
        size, part = 0, 1
        for line in lines:
            for offset in range(0, len(line), SECTION_CHARS):
                piece = line[offset:offset + SECTION_CHARS]
                if chunk and size + len(piece) > SECTION_CHARS:
                    bounded.append((title if part == 1 else f"{title}（续 {part}）", chunk))
                    chunk, size, part = [], 0, part + 1
                chunk.append(piece)
                size += len(piece)
        bounded.append((title if part == 1 else f"{title}（续 {part}）", chunk))
    return bounded


def metadata(value: str, label: str, default: str = "") -> str:
    if not isinstance(value, str):
        raise ValueError(f"{label}必须是文本。")
    value = INVALID_XML.sub("", value).strip() or default
    if len(value) > 200:
        raise ValueError(f"{label}不能超过 200 个字符。")
    return value


def inspect_cover(data: bytes) -> tuple[str, str]:
    """Check size, image structure and dimensions without decoding pixel data."""
    if not isinstance(data, bytes) or not data:
        raise ValueError("封面文件为空或数据无效。")
    if len(data) > MAX_COVER_BYTES:
        raise ValueError("封面图片不能超过 5 MiB。")
    width = height = 0
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        offset, seen_header, seen_data, ended = 8, False, False, False
        while offset + 12 <= len(data):
            length = int.from_bytes(data[offset:offset + 4], "big")
            kind = data[offset + 4:offset + 8]
            end = offset + 12 + length
            if end > len(data):
                break
            payload = data[offset + 8:offset + 8 + length]
            crc = int.from_bytes(data[end - 4:end], "big")
            if zlib.crc32(kind + payload) & 0xffffffff != crc:
                break
            if not seen_header:
                if kind != b"IHDR" or length != 13:
                    break
                width = int.from_bytes(payload[:4], "big")
                height = int.from_bytes(payload[4:8], "big")
                depths = {0: (1, 2, 4, 8, 16), 2: (8, 16), 3: (1, 2, 4, 8), 4: (8, 16), 6: (8, 16)}
                if payload[8] not in depths.get(payload[9], ()) or payload[10:12] != b"\x00\x00" or payload[12] not in (0, 1):
                    break
                seen_header = True
            elif kind == b"IHDR":
                break
            if kind == b"IDAT" and length:
                seen_data = True
            if kind == b"IEND":
                ended = length == 0 and end == len(data) and seen_data
                break
            offset = end
        if not ended:
            raise ValueError("PNG 封面结构无效或文件已损坏。")
        extension, media_type = "png", "image/png"
    elif data.startswith(b"\xff\xd8"):
        offset, found_frame, found_scan = 2, False, False
        while offset < len(data):
            if data[offset] != 0xff:
                break
            while offset < len(data) and data[offset] == 0xff:
                offset += 1
            if offset >= len(data):
                break
            marker = data[offset]
            offset += 1
            if marker in (0x00, 0xd8, 0xd9) or 0xd0 <= marker <= 0xd7:
                break
            if offset + 2 > len(data):
                break
            length = int.from_bytes(data[offset:offset + 2], "big")
            if length < 2 or offset + length > len(data):
                break
            segment = data[offset + 2:offset + length]
            if marker in (0xc0, 0xc1, 0xc2):
                if len(segment) < 6 or segment[0] != 8 or segment[5] not in (1, 3, 4) or len(segment) != 6 + 3 * segment[5]:
                    break
                height = int.from_bytes(segment[1:3], "big")
                width = int.from_bytes(segment[3:5], "big")
                found_frame = True
            if marker == 0xda:
                found_scan = (found_frame and len(segment) >= 6 and segment[0] in (1, 2, 3, 4)
                              and len(segment) == 4 + 2 * segment[0]
                              and offset + length < len(data) - 2 and data.endswith(b"\xff\xd9"))
                break
            offset += length
        if not found_scan:
            raise ValueError("JPEG 封面结构无效或文件已损坏。")
        extension, media_type = "jpg", "image/jpeg"
    else:
        raise ValueError("封面仅支持 JPEG 和 PNG 图片，不支持 SVG、GIF 或其他格式。")
    if not (0 < width <= 10_000 and 0 < height <= 10_000 and width * height <= 40_000_000):
        raise ValueError("封面尺寸无效：宽高须不超过 10000，且总像素不超过 4000 万。")
    return extension, media_type


def convert_bytes(data: bytes, *, title: str = "未命名", author: str = "佚名",
                  language: str = "zh-CN", encoding: str = "auto",
                  split_chapters: bool = True, cover: bytes | None = None) -> ConversionResult:
    title = metadata(title, "书名", "未命名")
    author = metadata(author, "作者", "佚名")
    language = metadata(language, "语言", "zh-CN")
    if not re.fullmatch(r"[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*", language):
        raise ValueError("语言须为 zh-CN、en 等有效语言标签。")
    text, detected = decode_text(data, encoding)
    chapters = split_text(text, split_chapters)
    cover_info = inspect_cover(cover) if cover is not None else None
    identifier = f"urn:uuid:{uuid.uuid4()}"
    modified = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    esc = escape

    def xhtml(page_title: str, body: str, *, navigation: bool = False) -> str:
        namespace = ' xmlns:epub="http://www.idpf.org/2007/ops"' if navigation else ""
        return (f'<?xml version="1.0" encoding="utf-8"?>\n'
                f'<html xmlns="http://www.w3.org/1999/xhtml"{namespace} xml:lang="{language}" lang="{language}">'
                f'<head><title>{esc(page_title)}</title><link rel="stylesheet" type="text/css" href="style.css"/></head>'
                f'<body>{body}</body></html>')

    manifest, spine, links, ncx_points = [], [], [], []
    pages: dict[str, str] = {}
    cover_meta = cover_spine = ""
    if cover_info is not None:
        extension, media_type = cover_info
        cover_name = f"cover.{extension}"
        manifest.extend([
            f'<item id="cover-image" href="{cover_name}" media-type="{media_type}" properties="cover-image"/>',
            '<item id="cover-page" href="cover.xhtml" media-type="application/xhtml+xml"/>',
        ])
        cover_meta = '<meta name="cover" content="cover-image"/>'
        cover_spine = '<itemref idref="cover-page"/>'
        pages["cover.xhtml"] = xhtml("封面", f'<section epub:type="cover" class="cover-page"><img src="{cover_name}" alt="{esc(title)}的封面"/></section>', navigation=True)
    for index, (heading, paragraphs) in enumerate(chapters, 1):
        filename = f"chapter-{index:04d}.xhtml"
        item_id = f"chapter-{index}"
        body = f'<h1>{esc(heading)}</h1>' + "".join(f'<p>{esc(p)}</p>' for p in paragraphs)
        pages[filename] = xhtml(heading, body)
        manifest.append(f'<item id="{item_id}" href="{filename}" media-type="application/xhtml+xml"/>')
        spine.append(f'<itemref idref="{item_id}"/>')
        links.append(f'<li><a href="{filename}">{esc(heading)}</a></li>')
        ncx_points.append(f'<navPoint id="nav-{index}" playOrder="{index}"><navLabel><text>{esc(heading)}</text></navLabel><content src="{filename}"/></navPoint>')
    nav = xhtml("目录", f'<nav epub:type="toc" id="toc"><h1>目录</h1><ol>{"".join(links)}</ol></nav>', navigation=True)
    title_page = xhtml(title, f'<section class="title-page"><h1>{esc(title)}</h1><p class="author">{esc(author)}</p></section>')
    opf = f'''<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id" xml:lang="{language}">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="book-id">{identifier}</dc:identifier><dc:title>{esc(title)}</dc:title>
<dc:creator>{esc(author)}</dc:creator><dc:language>{language}</dc:language>
<meta property="dcterms:modified">{modified}</meta>{cover_meta}</metadata>
<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
<item id="style" href="style.css" media-type="text/css"/>
<item id="title" href="title.xhtml" media-type="application/xhtml+xml"/>{"".join(manifest)}</manifest>
<spine toc="ncx">{cover_spine}<itemref idref="title"/><itemref idref="nav"/>{"".join(spine)}</spine></package>'''
    ncx = f'''<?xml version="1.0" encoding="utf-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
<head><meta name="dtb:uid" content="{identifier}"/><meta name="dtb:depth" content="1"/>
<meta name="dtb:totalPageCount" content="0"/><meta name="dtb:maxPageNumber" content="0"/></head>
<docTitle><text>{esc(title)}</text></docTitle><navMap>{"".join(ncx_points)}</navMap></ncx>'''
    container = '''<?xml version="1.0" encoding="utf-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles>
<rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
</rootfiles></container>'''
    css = """body { font-family: serif; line-height: 1.8; margin: 5%; }
h1 { font-size: 1.5em; line-height: 1.4; margin: 1.5em 0; }
p { text-indent: 2em; margin: .6em 0; overflow-wrap: break-word; }
.cover-page { text-align: center; page-break-after: always; }
.cover-page img { display: block; max-width: 100%; max-height: 90vh; width: auto; height: auto; margin: 0 auto; }
.title-page { text-align: center; padding-top: 20%; }
.author { text-indent: 0; } nav ol { padding-left: 1.5em; } nav li { margin: .5em 0; }
"""
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        # EPUB requires the first member to be an uncompressed mimetype, without extras.
        archive.writestr("mimetype", b"application/epub+zip", compress_type=zipfile.ZIP_STORED)
        archive.writestr("META-INF/container.xml", container)
        if cover_info is not None:
            archive.writestr(f"OEBPS/cover.{cover_info[0]}", cover)
        for name, content in {"content.opf": opf, "nav.xhtml": nav, "toc.ncx": ncx,
                              "title.xhtml": title_page, "style.css": css, **pages}.items():
            archive.writestr(f"OEBPS/{name}", content.encode("utf-8"))
    return ConversionResult(output.getvalue(), detected, len(chapters))


def main() -> None:
    parser = argparse.ArgumentParser(description="TXT 转 EPUB（无需第三方依赖）")
    parser.add_argument("input", type=Path, help="输入 TXT 文件")
    parser.add_argument("-o", "--output", type=Path, help="输出 EPUB 路径，默认与 TXT 同名")
    parser.add_argument("--title", help="书名，默认使用文件名")
    parser.add_argument("--author", default="佚名", help="作者")
    parser.add_argument("--language", default="zh-CN", help="语言标签，默认 zh-CN")
    parser.add_argument("--encoding", choices=ENCODINGS, default="auto")
    parser.add_argument("--no-split", action="store_true", help="不根据标题自动分章（超长正文仍分页）")
    parser.add_argument("--cover", type=Path, help="可选 JPEG/PNG 封面路径，最大 5 MiB")
    parser.add_argument("--force", action="store_true", help="允许覆盖已有 EPUB")
    args = parser.parse_args()
    output = args.output or args.input.with_suffix(".epub")
    try:
        if output.suffix.lower() != ".epub":
            raise ValueError("输出文件扩展名必须为 .epub。")
        if args.input.resolve() == output.resolve():
            raise ValueError("输入与输出路径不能相同。")
        with args.input.open("rb") as source:
            data = source.read(MAX_FILE_BYTES + 1)
        cover = None
        if args.cover is not None:
            if args.cover.resolve() == output.resolve():
                raise ValueError("输出路径不能与封面文件相同。")
            with args.cover.open("rb") as source:
                cover = source.read(MAX_COVER_BYTES + 1)
        result = convert_bytes(data, title=args.title or args.input.stem, author=args.author,
                               language=args.language, encoding=args.encoding,
                               split_chapters=not args.no_split, cover=cover)
        with output.open("wb" if args.force else "xb") as target:
            target.write(result.data)
    except FileExistsError:
        parser.exit(2, "错误：输出文件已存在；使用 --force 可覆盖。\n")
    except (OSError, ValueError) as exc:
        parser.exit(2, f"错误：{exc}\n")
    print(f"已生成：{output}（{result.chapter_count} 个正文分节，编码 {result.encoding}）")


if __name__ == "__main__":
    main()
