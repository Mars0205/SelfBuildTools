/* Standalone TXT -> EPUB 3. No DOM, network, compression library or dependencies.
 * API: TxtEpubBrowser.convertBytes(Uint8Array, options) ->
 *      { data: Uint8Array, encoding: string, chapter_count: number }
 * Synchronous by design: run in a Worker for large inputs. */
(function (root) {
  'use strict';
  const MAX_FILE_BYTES = 10 * 1024 * 1024;
  const MAX_COVER_BYTES = 5 * 1024 * 1024;
  const SECTION_CHARS = 40000;
  const ENCODINGS = ['auto', 'utf-8', 'gb18030', 'utf-16', 'big5'];
  const CHAPTER = /^(?:第[零〇一二三四五六七八九十百千万两壹贰叁肆伍陆柒捌玖拾佰仟\p{Decimal_Number}]+[章回节卷部篇].*|(?:chapter|part|book)[\s\u0085]+(?:\p{Decimal_Number}+|[ivxlcdm]+)(?![\p{L}\p{N}_]).*|(?:序章|序言|前言|楔子|引子|后记|尾声|终章|结语)(?:[\s\u0085：:　].*)?|#{1,3}[\s\u0085]+.+)$/iu;
  const INVALID_XML = /[^\u0009\u000a\u000d\u0020-\ud7ff\ue000-\ufffd\u{10000}-\u{10ffff}]/gu;
  // Python str.strip(), excluding BOM, which is only stripped at the text start.
  const SPACE_EDGE = /^[\t\n\v\f\r \x1c-\x1f\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+|[\t\n\v\f\r \x1c-\x1f\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/g;
  const utf8 = new TextEncoder();
  const strip = value => value.replace(SPACE_EDGE, '');
  const clean = value => value.replace(INVALID_XML, '');
  const length = value => Array.from(value).length;
  const escape = value => value.replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#x27;'
  })[char]);

  function bytes(value, label) {
    if (!(value instanceof Uint8Array)) throw new Error(label + '必须是 Uint8Array。');
  }
  function starts(data, signature) {
    return signature.every((value, index) => data[index] === value);
  }
  function decodeUTF32(data, little) {
    if (data.length % 4) throw new Error('Invalid UTF-32 length');
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    const parts = [];
    let part = '';
    for (let offset = 4; offset < data.length; offset += 4) {
      const point = view.getUint32(offset, little);
      if (point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) throw new Error('Invalid UTF-32 scalar');
      part += String.fromCodePoint(point);
      if (part.length >= 8192) { parts.push(part); part = ''; }
    }
    parts.push(part);
    return parts.join('');
  }
  function validateLegacyBytes(data, encoding) {
    // WHATWG/ICU decoders accept extensions Python rejects (standalone 0x80
    // in GB18030 and 0xff in Big5). Enforce the Python codecs' byte grammar
    // before decoding; TextDecoder(fatal) still checks assigned mappings.
    for (let i = 0; i < data.length; i++) {
      const lead = data[i];
      if (lead < 0x80) continue;
      const trail = data[++i];
      if (encoding === 'big5') {
        if (!(lead >= 0xa1 && lead <= 0xf9 && ((trail >= 0x40 && trail <= 0x7e) || (trail >= 0xa1 && trail <= 0xfe)))) {
          throw new Error('Invalid Big5 byte sequence');
        }
      } else {
        if (!(lead >= 0x81 && lead <= 0xfe)) throw new Error('Invalid GB18030 lead');
        if (trail >= 0x30 && trail <= 0x39) {
          const third = data[++i], fourth = data[++i];
          if (!(third >= 0x81 && third <= 0xfe && fourth >= 0x30 && fourth <= 0x39)) throw new Error('Invalid GB18030 four-byte sequence');
        } else if (!(trail >= 0x40 && trail <= 0xfe && trail !== 0x7f)) throw new Error('Invalid GB18030 trail');
      }
    }
  }
  function decodeText(data, encoding) {
    bytes(data, 'TXT 数据');
    if (!data.length) throw new Error('TXT 文件为空。');
    if (data.length > MAX_FILE_BYTES) throw new Error('TXT 文件不能超过 10 MiB。');
    if (!ENCODINGS.includes(encoding)) throw new Error('不支持的编码，请选择 auto、utf-8、gb18030、utf-16 或 big5。');
    const utf32LE = starts(data, [0xff, 0xfe, 0, 0]);
    const utf32BE = starts(data, [0, 0, 0xfe, 0xff]);
    const utf16LE = starts(data, [0xff, 0xfe]);
    const utf16BE = starts(data, [0xfe, 0xff]);
    const candidates = encoding !== 'auto' ? [encoding] :
      (utf32LE || utf32BE ? ['utf-32'] : utf16LE || utf16BE ? ['utf-16'] : ['utf-8', 'gb18030', 'big5']);
    let text, detected;
    // Match Python's deterministic order, not a heuristic: ambiguous Big5 needs
    // explicit selection; successful but NUL-containing text is rejected below.
    for (const candidate of candidates) {
      try {
        if (candidate === 'utf-32') text = decodeUTF32(data, utf32LE);
        else if (candidate === 'utf-16') {
          if (!utf16LE && !utf16BE) throw new Error('UTF-16 requires BOM');
          text = new TextDecoder(utf16LE ? 'utf-16le' : 'utf-16be', { fatal: true }).decode(data);
        } else {
          if (candidate === 'gb18030' || candidate === 'big5') validateLegacyBytes(data, candidate);
          text = new TextDecoder(candidate, { fatal: true }).decode(data);
        }
        detected = candidate;
        break;
      } catch (_) { /* Try the next strict decoder, never replace corrupt bytes. */ }
    }
    if (detected === undefined) throw new Error('无法解码文件，请手动选择正确编码；UTF-16 文件需包含 BOM。');
    if (text.includes('\x00')) throw new Error('文件包含空字符，可能不是 TXT，或编码选择有误。');
    text = clean(text).replace(/\r\n?/g, '\n').replace(/^\ufeff+/, '');
    if (!strip(text)) throw new Error('TXT 文件没有可转换的正文。');
    return { text, encoding: detected };
  }
  function splitText(text, enabled) {
    const sections = [];
    let heading = null, paragraphs = [];
    for (let line of text.split(/[\n\u0085\u2028\u2029]/)) {
      line = strip(line);
      if (!line) continue;
      if (enabled && line.length <= 240 && length(line) <= 120 && CHAPTER.test(line)) {
        if (heading !== null || paragraphs.length) sections.push([heading || '前言', paragraphs]);
        heading = line.replace(/^#{1,3}[\s\u0085]+/, '');
        paragraphs = [];
      } else paragraphs.push(line);
    }
    if (heading !== null || paragraphs.length) sections.push([heading || '正文', paragraphs]);
    const bounded = [];
    for (const [title, lines] of sections) {
      let chunk = [], size = 0, part = 1;
      for (const line of lines) {
        // Count Unicode scalars like Python; never split an astral character.
        const points = Array.from(line);
        for (let offset = 0; offset < points.length; offset += SECTION_CHARS) {
          const piece = points.slice(offset, offset + SECTION_CHARS);
          if (chunk.length && size + piece.length > SECTION_CHARS) {
            bounded.push([part === 1 ? title : title + '（续 ' + part + '）', chunk]);
            chunk = []; size = 0; part++;
          }
          chunk.push(piece.join('')); size += piece.length;
        }
      }
      bounded.push([part === 1 ? title : title + '（续 ' + part + '）', chunk]);
    }
    return bounded;
  }
  function metadata(value, label, fallback) {
    if (typeof value !== 'string') throw new Error(label + '必须是文本。');
    value = strip(clean(value)) || fallback;
    if (length(value) > 200) throw new Error(label + '不能超过 200 个字符。');
    return value;
  }

  const CRC_TABLE = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let crc = n;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    CRC_TABLE[n] = crc >>> 0;
  }
  function crc32(data) {
    let crc = 0xffffffff;
    for (let i = 0; i < data.length; i++) crc = CRC_TABLE[(crc ^ data[i]) & 255] ^ (crc >>> 8);
    return (crc ^ 0xffffffff) >>> 0;
  }
  function inspectCover(data) {
    bytes(data, '封面数据');
    if (!data.length) throw new Error('封面文件为空或数据无效。');
    if (data.length > MAX_COVER_BYTES) throw new Error('封面图片不能超过 5 MiB。');
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let width = 0, height = 0, extension, mediaType;
    if (starts(data, [137, 80, 78, 71, 13, 10, 26, 10])) {
      let offset = 8, seenHeader = false, seenData = false, ended = false;
      while (offset + 12 <= data.length) {
        const size = view.getUint32(offset), end = offset + 12 + size;
        if (end > data.length) break;
        const kind = String.fromCharCode(...data.subarray(offset + 4, offset + 8));
        if (crc32(data.subarray(offset + 4, end - 4)) !== view.getUint32(end - 4)) break;
        const p = offset + 8;
        if (!seenHeader) {
          if (kind !== 'IHDR' || size !== 13) break;
          width = view.getUint32(p); height = view.getUint32(p + 4);
          const depths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
          if (!(depths[data[p + 9]] || []).includes(data[p + 8]) || data[p + 10] || data[p + 11] || data[p + 12] > 1) break;
          seenHeader = true;
        } else if (kind === 'IHDR') break;
        if (kind === 'IDAT' && size) seenData = true;
        if (kind === 'IEND') { ended = size === 0 && end === data.length && seenData; break; }
        offset = end;
      }
      if (!ended) throw new Error('PNG 封面结构无效或文件已损坏。');
      extension = 'png'; mediaType = 'image/png';
    } else if (starts(data, [255, 216])) {
      let offset = 2, foundFrame = false, foundScan = false;
      while (offset < data.length) {
        if (data[offset] !== 255) break;
        while (offset < data.length && data[offset] === 255) offset++;
        if (offset >= data.length) break;
        const marker = data[offset++];
        if ([0, 0xd8, 0xd9].includes(marker) || (marker >= 0xd0 && marker <= 0xd7)) break;
        if (offset + 2 > data.length) break;
        const size = view.getUint16(offset);
        if (size < 2 || offset + size > data.length) break;
        const p = offset + 2, segmentSize = size - 2;
        if ([0xc0, 0xc1, 0xc2].includes(marker)) {
          if (segmentSize < 6 || data[p] !== 8 || ![1, 3, 4].includes(data[p + 5]) || segmentSize !== 6 + 3 * data[p + 5]) break;
          height = view.getUint16(p + 1); width = view.getUint16(p + 3); foundFrame = true;
        }
        if (marker === 0xda) {
          foundScan = foundFrame && segmentSize >= 6 && [1, 2, 3, 4].includes(data[p]) &&
            segmentSize === 4 + 2 * data[p] && offset + size < data.length - 2 &&
            data[data.length - 2] === 255 && data[data.length - 1] === 0xd9;
          break;
        }
        offset += size;
      }
      if (!foundScan) throw new Error('JPEG 封面结构无效或文件已损坏。');
      extension = 'jpg'; mediaType = 'image/jpeg';
    } else throw new Error('封面仅支持 JPEG 和 PNG 图片，不支持 SVG、GIF 或其他格式。');
    if (!(width > 0 && width <= 10000 && height > 0 && height <= 10000 && width * height <= 40000000)) {
      throw new Error('封面尺寸无效：宽高须不超过 10000，且总像素不超过 4000 万。');
    }
    return { extension, mediaType };
  }

  // Classic ZIP, store method only. No data descriptors or extra fields. File
  // names are fixed ASCII; flag 0x800 declares UTF-8 for all entries.
  function storeZip(entries) {
    if (entries.length > 65535) throw new Error('章节过多，超过 ZIP 的 65535 个文件限制。');
    const records = entries.map(([name, value]) => {
      const nameBytes = utf8.encode(name), data = typeof value === 'string' ? utf8.encode(value) : value;
      return { nameBytes, data, crc: crc32(data), offset: 0 };
    });
    let localSize = 0, centralSize = 0;
    for (const r of records) { r.offset = localSize; localSize += 30 + r.nameBytes.length + r.data.length; centralSize += 46 + r.nameBytes.length; }
    if (localSize + centralSize + 22 > 0xffffffff) throw new Error('EPUB 超过 ZIP 大小限制。');
    const output = new Uint8Array(localSize + centralSize + 22);
    const view = new DataView(output.buffer);
    const u16 = (p, v) => view.setUint16(p, v, true);
    const u32 = (p, v) => view.setUint32(p, v, true);
    let central = localSize;
    for (const r of records) {
      const p = r.offset, n = r.nameBytes.length, size = r.data.length;
      u32(p, 0x04034b50); u16(p + 4, 20); u16(p + 6, 0x800); u16(p + 8, 0);
      u16(p + 12, 33); // DOS date: 1980-01-01, time 00:00.
      u32(p + 14, r.crc); u32(p + 18, size); u32(p + 22, size); u16(p + 26, n);
      output.set(r.nameBytes, p + 30); output.set(r.data, p + 30 + n);
      u32(central, 0x02014b50); u16(central + 4, 20); u16(central + 6, 20); u16(central + 8, 0x800);
      u16(central + 14, 33); u32(central + 16, r.crc); u32(central + 20, size); u32(central + 24, size);
      u16(central + 28, n); u32(central + 42, p); output.set(r.nameBytes, central + 46);
      central += 46 + n;
    }
    u32(central, 0x06054b50); u16(central + 8, records.length); u16(central + 10, records.length);
    u32(central + 12, centralSize); u32(central + 16, localSize);
    return output;
  }
  function uuid() {
    try { if (root.crypto && typeof root.crypto.randomUUID === 'function') return root.crypto.randomUUID(); } catch (_) { /* Insecure contexts may lack randomUUID. */ }
    const random = new Uint8Array(16);
    try {
      if (!root.crypto || typeof root.crypto.getRandomValues !== 'function') throw new Error('No crypto');
      root.crypto.getRandomValues(random);
    } catch (_) { for (let i = 0; i < 16; i++) random[i] = Math.floor(Math.random() * 256); }
    random[6] = (random[6] & 15) | 64; random[8] = (random[8] & 63) | 128;
    const hex = Array.from(random, byte => byte.toString(16).padStart(2, '0')).join('');
    return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16) + '-' + hex.slice(16, 20) + '-' + hex.slice(20);
  }
  function convertBytes(data, opts = {}) {
    if (opts === null || typeof opts !== 'object' || Array.isArray(opts)) throw new Error('转换选项必须是对象。');
    const title = metadata(opts.title === undefined ? '未命名' : opts.title, '书名', '未命名');
    const author = metadata(opts.author === undefined ? '佚名' : opts.author, '作者', '佚名');
    const language = metadata(opts.language === undefined ? 'zh-CN' : opts.language, '语言', 'zh-CN');
    if (!/^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/.test(language)) throw new Error('语言须为 zh-CN、en 等有效语言标签。');
    const decoded = decodeText(data, opts.encoding === undefined ? 'auto' : opts.encoding);
    const chapters = splitText(decoded.text, opts.split_chapters === undefined ? true : opts.split_chapters);
    const cover = opts.cover === undefined ? null : opts.cover;
    const coverInfo = cover === null ? null : inspectCover(cover);
    if (chapters.length + (coverInfo ? 9 : 7) > 65535) throw new Error('章节过多，超过 ZIP 的 65535 个文件限制。');
    const identifier = 'urn:uuid:' + uuid();
    const modified = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const xml = '<?xml version="1.0" encoding="utf-8"?>\n';
    function xhtml(pageTitle, body, navigation = false) {
      return xml + '<html xmlns="http://www.w3.org/1999/xhtml"' +
        (navigation ? ' xmlns:epub="http://www.idpf.org/2007/ops"' : '') +
        ' xml:lang="' + language + '" lang="' + language + '"><head><title>' + escape(pageTitle) +
        '</title><link rel="stylesheet" type="text/css" href="style.css"/></head><body>' + body + '</body></html>';
    }
    const manifest = [], spine = [], links = [], points = [], pages = [];
    let coverMeta = '', coverSpine = '';
    if (coverInfo) {
      const name = 'cover.' + coverInfo.extension;
      manifest.push('<item id="cover-image" href="' + name + '" media-type="' + coverInfo.mediaType + '" properties="cover-image"/>',
        '<item id="cover-page" href="cover.xhtml" media-type="application/xhtml+xml"/>');
      coverMeta = '<meta name="cover" content="cover-image"/>'; coverSpine = '<itemref idref="cover-page"/>';
      pages.push(['cover.xhtml', xhtml('封面', '<section epub:type="cover" class="cover-page"><img src="' + name + '" alt="' + escape(title) + '的封面"/></section>', true)]);
    }
    chapters.forEach(([heading, paragraphs], index) => {
      const number = index + 1, name = 'chapter-' + String(number).padStart(4, '0') + '.xhtml', id = 'chapter-' + number;
      pages.push([name, xhtml(heading, '<h1>' + escape(heading) + '</h1>' + paragraphs.map(p => '<p>' + escape(p) + '</p>').join(''))]);
      manifest.push('<item id="' + id + '" href="' + name + '" media-type="application/xhtml+xml"/>');
      spine.push('<itemref idref="' + id + '"/>'); links.push('<li><a href="' + name + '">' + escape(heading) + '</a></li>');
      points.push('<navPoint id="nav-' + number + '" playOrder="' + number + '"><navLabel><text>' + escape(heading) + '</text></navLabel><content src="' + name + '"/></navPoint>');
    });
    const opf = xml + '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id" xml:lang="' + language + '">' +
      '<metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="book-id">' + identifier + '</dc:identifier><dc:title>' + escape(title) +
      '</dc:title><dc:creator>' + escape(author) + '</dc:creator><dc:language>' + language + '</dc:language><meta property="dcterms:modified">' + modified + '</meta>' + coverMeta + '</metadata>' +
      '<manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>' +
      '<item id="style" href="style.css" media-type="text/css"/><item id="title" href="title.xhtml" media-type="application/xhtml+xml"/>' + manifest.join('') +
      '</manifest><spine toc="ncx">' + coverSpine + '<itemref idref="title"/><itemref idref="nav"/>' + spine.join('') + '</spine></package>';
    const ncx = xml + '<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head><meta name="dtb:uid" content="' + identifier +
      '"/><meta name="dtb:depth" content="1"/><meta name="dtb:totalPageCount" content="0"/><meta name="dtb:maxPageNumber" content="0"/></head><docTitle><text>' +
      escape(title) + '</text></docTitle><navMap>' + points.join('') + '</navMap></ncx>';
    const entries = [['mimetype', 'application/epub+zip'], ['META-INF/container.xml', xml +
      '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>']];
    if (coverInfo) entries.push(['OEBPS/cover.' + coverInfo.extension, cover]);
    for (const [name, content] of [
      ['content.opf', opf], ['nav.xhtml', xhtml('目录', '<nav epub:type="toc" id="toc"><h1>目录</h1><ol>' + links.join('') + '</ol></nav>', true)], ['toc.ncx', ncx],
      ['title.xhtml', xhtml(title, '<section class="title-page"><h1>' + escape(title) + '</h1><p class="author">' + escape(author) + '</p></section>')],
      ['style.css', 'body { font-family: serif; line-height: 1.8; margin: 5%; }\nh1 { font-size: 1.5em; line-height: 1.4; margin: 1.5em 0; }\np { text-indent: 2em; margin: .6em 0; overflow-wrap: break-word; }\n.cover-page { text-align: center; page-break-after: always; }\n.cover-page img { display: block; max-width: 100%; max-height: 90vh; width: auto; height: auto; margin: 0 auto; }\n.title-page { text-align: center; padding-top: 20%; }\n.author { text-indent: 0; } nav ol { padding-left: 1.5em; } nav li { margin: .5em 0; }\n'],
      ...pages
    ]) entries.push(['OEBPS/' + name, content]);
    return { data: storeZip(entries), encoding: decoded.encoding, chapter_count: chapters.length };
  }
  const api = Object.freeze({ convertBytes });
  root.TxtEpubBrowser = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
