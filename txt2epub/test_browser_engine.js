'use strict';
// Run: node --test test_browser_engine.js (Node built-ins only, no Python needed).
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const vm = require('node:vm');
const { deflateSync } = require('node:zlib');
const { convertBytes } = require('./web/epub-browser.js');
const encode = value => new TextEncoder().encode(value);
const MAX_TXT = 10 * 1024 * 1024;
const MAX_COVER = 5 * 1024 * 1024;
const SAMPLE = '这是一段前言。\n\n第一章 启程\n你好，世界。<>&\n第二章 归来\n故事结束。';

// Independent bit-at-a-time CRC, not the engine's table implementation.
function crc32(data) {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}
function unzip(input) {
  assert.ok(input instanceof Uint8Array);
  const data = Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  const end = data.length - 22;
  assert.equal(data.readUInt32LE(end), 0x06054b50);
  assert.equal(data.readUInt16LE(end + 4), 0);
  assert.equal(data.readUInt16LE(end + 6), 0);
  const count = data.readUInt16LE(end + 10);
  assert.equal(data.readUInt16LE(end + 8), count);
  assert.equal(data.readUInt16LE(end + 20), 0);
  const centralOffset = data.readUInt32LE(end + 16);
  assert.equal(centralOffset + data.readUInt32LE(end + 12), end);
  const files = new Map();
  let central = centralOffset, offset = 0;
  for (let i = 0; i < count; i++) {
    assert.equal(data.readUInt32LE(offset), 0x04034b50);
    const flags = data.readUInt16LE(offset + 6), method = data.readUInt16LE(offset + 8);
    assert.equal(flags, 0x800); assert.equal(method, 0);
    const crc = data.readUInt32LE(offset + 14), size = data.readUInt32LE(offset + 22);
    assert.equal(data.readUInt32LE(offset + 18), size);
    const nameLength = data.readUInt16LE(offset + 26), extraLength = data.readUInt16LE(offset + 28);
    assert.equal(extraLength, 0);
    const name = data.toString('utf8', offset + 30, offset + 30 + nameLength);
    const start = offset + 30 + nameLength + extraLength, content = data.subarray(start, start + size);
    assert.equal(content.length, size); assert.equal(crc32(content), crc, name + ' CRC');
    assert.ok(!files.has(name)); files.set(name, content);
    assert.equal(data.readUInt32LE(central), 0x02014b50);
    assert.equal(data.readUInt16LE(central + 8), flags);
    assert.equal(data.readUInt16LE(central + 10), method);
    assert.equal(data.readUInt32LE(central + 16), crc);
    assert.equal(data.readUInt32LE(central + 20), size);
    assert.equal(data.readUInt32LE(central + 24), size);
    assert.equal(data.readUInt16LE(central + 28), nameLength);
    assert.equal(data.readUInt16LE(central + 30), 0);
    assert.equal(data.readUInt16LE(central + 32), 0);
    assert.equal(data.readUInt32LE(central + 42), offset);
    assert.equal(data.toString('utf8', central + 46, central + 46 + nameLength), name);
    central += 46 + nameLength; offset = start + size;
  }
  assert.equal(offset, centralOffset); assert.equal(central, end);
  assert.equal(files.keys().next().value, 'mimetype');
  assert.equal(files.get('mimetype').toString(), 'application/epub+zip');
  return files;
}
const book = (source = SAMPLE, opts) => {
  const result = convertBytes(typeof source === 'string' ? encode(source) : source, opts);
  return { result, files: unzip(result.data) };
};
const xml = (files, name) => files.get('OEBPS/' + name).toString('utf8');
const chapterTexts = files => [...files].filter(([name]) => /chapter-\d+\.xhtml$/.test(name)).map(([, data]) => data.toString());
const headings = files => chapterTexts(files).map(text => text.match(/<h1>(.*?)<\/h1>/s)[1]);
const paragraphs = files => chapterTexts(files).flatMap(text => [...text.matchAll(/<p>(.*?)<\/p>/gs)].map(match => match[1]));
function attrs(tag) {
  return Object.fromEntries([...tag.matchAll(/([\w:-]+)="([^"]*)"/g)].map(match => [match[1], match[2]]));
}
function validateReferences(files) {
  const opf = xml(files, 'content.opf');
  const items = [...opf.matchAll(/<item\s[^>]*\/>/g)].map(match => attrs(match[0]));
  const byId = new Map(items.map(item => [item.id, item]));
  assert.equal(byId.size, items.length);
  for (const item of items) assert.ok(files.has('OEBPS/' + item.href), item.href);
  for (const match of opf.matchAll(/<itemref\s[^>]*\/>/g)) assert.ok(byId.has(attrs(match[0]).idref));
  assert.equal(byId.get('nav').properties, 'nav');
  for (const match of xml(files, 'nav.xhtml').matchAll(/<a href="([^"]*)">/g)) assert.ok(files.has('OEBPS/' + match[1]));
  for (const match of xml(files, 'toc.ncx').matchAll(/<content src="([^"]*)"\/>/g)) assert.ok(files.has('OEBPS/' + match[1]));
}
function pngChunk(kind, payload) {
  const body = Buffer.concat([Buffer.from(kind), payload]), output = Buffer.alloc(payload.length + 12);
  output.writeUInt32BE(payload.length); body.copy(output, 4); output.writeUInt32BE(crc32(body), output.length - 4);
  return output;
}
function makePNG(width = 2, height = 3, { depth = 8, color = 2, compression = 0, filter = 0, interlace = 0 } = {}) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width); ihdr.writeUInt32BE(height, 4);
  ihdr.set([depth, color, compression, filter, interlace], 8);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(Buffer.from([0, 50, 100, 75, 50, 100, 75, 0, 50, 100, 75, 50, 100, 75, 0, 50, 100, 75, 50, 100, 75]))), pngChunk('IEND', Buffer.alloc(0))]);
}
const PNG = makePNG();
// Real 2x3 baseline and progressive JPEG fixtures; no image decoder is needed.
const JPEG = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAADAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAb/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAwX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCRAGlv/9k=', 'base64');
const PROGRESSIVE = Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wgARCAADAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAVAQEBAAAAAAAAAAAAAAAAAAACBP/aAAwDAQACEAMQAAABkAy//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABBQJ//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPwF//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPwF//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAGPwJ//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPyF//9oADAMBAAIAAwAAABAD/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAwEBPxB//8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAgBAgEBPxB//8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxB//9k=', 'base64');
function utf16(text, little) {
  const output = Buffer.from('\ufeff' + text, 'utf16le');
  return little ? output : output.swap16();
}
function utf32(text, little) {
  const points = [0xfeff, ...Array.from(text, char => char.codePointAt(0))];
  const output = Buffer.alloc(points.length * 4);
  points.forEach((point, index) => little ? output.writeUInt32LE(point, index * 4) : output.writeUInt32BE(point, index * 4));
  return output;
}

test('exports synchronous API globally and via CommonJS; ZIP CRC and EPUB 3 references', () => {
  assert.equal(globalThis.TxtEpubBrowser.convertBytes, convertBytes);
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  const { result, files } = book(SAMPLE, { title: '书名 <&> "', author: '作者 & 朋友', language: 'zh-Hant-TW' });
  assert.equal(result.encoding, 'utf-8'); assert.equal(result.chapter_count, 3);
  const opf = xml(files, 'content.opf');
  assert.match(opf, /version="3\.0" unique-identifier="book-id"/);
  assert.match(opf, /<dc:title>书名 &lt;&amp;&gt; &quot;<\/dc:title>/);
  assert.match(opf, /<dc:creator>作者 &amp; 朋友<\/dc:creator>/);
  assert.match(opf, /<dc:language>zh-Hant-TW<\/dc:language>/);
  assert.match(opf, /<dc:identifier id="book-id">urn:uuid:[0-9a-f-]{36}<\/dc:identifier>/);
  assert.match(opf, /<meta property="dcterms:modified">\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ<\/meta>/);
  assert.match(opf, /<spine toc="ncx"><itemref idref="title"\/><itemref idref="nav"\/>/);
  assert.match(files.get('META-INF/container.xml').toString(), /full-path="OEBPS\/content.opf"/);
  assert.match(xml(files, 'title.xhtml'), /<h1>书名 &lt;&amp;&gt; &quot;<\/h1>/);
  assert.match(xml(files, 'chapter-0002.xhtml'), /&lt;&gt;&amp;/);
  assert.deepEqual(headings(files), ['前言', '第一章 启程', '第二章 归来']);
  assert.equal([...xml(files, 'nav.xhtml').matchAll(/<a /g)].length, 3);
  assert.equal([...xml(files, 'toc.ncx').matchAll(/<navPoint /g)].length, 3);
  assert.match(xml(files, 'toc.ncx'), /<navPoint id="nav-3" playOrder="3">/);
  assert.ok(![...files.keys()].some(name => name.includes('cover')));
  validateReferences(files);
  const damaged = result.data.slice(); damaged[38] ^= 1;
  assert.throws(() => unzip(damaged), /CRC/);
});

test('XML escaping, invalid scalar cleanup, and plain-text markup never become HTML', () => {
  const { files } = book('## 标题 <&>\r\n<script>alert("x")</script> & &#60;\r正文\x01\x08内容😀\ufffe\uffff',
    { title: '  书\x08名\ud800😀  ', author: "A'B" });
  assert.match(xml(files, 'content.opf'), /<dc:title>书名😀<\/dc:title>/);
  assert.match(xml(files, 'content.opf'), /<dc:creator>A&#x27;B<\/dc:creator>/);
  const chapter = chapterTexts(files).join('');
  assert.match(chapter, /<h1>标题 &lt;&amp;&gt;<\/h1>/);
  assert.match(chapter, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; &amp; &amp;#60;/);
  assert.match(chapter, /正文内容😀/);
  assert.doesNotMatch(chapter, /<script|[\x01\x08\ufffe\uffff]/);
  const unicodeSeparators = book('一\u0085二\u2028三\u2029四').files;
  assert.deepEqual(paragraphs(unicodeSeparators), ['一', '二', '三', '四']);
});

test('chapter detection mirrors Python including empty chapters and disabled splitting', () => {
  const input = '序言\n开头\n第1章 开始\n正文\nChapter II Ending\n结束\n## 附录\n内容\nPart 3 Finish\nBook IV Last\n尾声：后来';
  assert.deepEqual(headings(book(input).files), ['序言', '第1章 开始', 'Chapter II Ending', '附录', 'Part 3 Finish', 'Book IV Last', '尾声：后来']);
  assert.deepEqual(headings(book('第一章\n第二章').files), ['第一章', '第二章']);
  const plain = book(SAMPLE, { split_chapters: false });
  assert.equal(plain.result.chapter_count, 1); assert.deepEqual(headings(plain.files), ['正文']);
  assert.match(paragraphs(plain.files).join(''), /第一章 启程/);
  assert.equal(book('# ' + 'a'.repeat(119)).result.chapter_count, 1);
  assert.deepEqual(headings(book('# ' + 'a'.repeat(119)).files), ['正文']);
  assert.deepEqual(headings(book('Chapter zzz\nordinary').files), ['正文']);
  assert.deepEqual(headings(book('Chapter 1你好\nordinary').files), ['正文']);
  assert.deepEqual(headings(book('第１２章 出发\n正文').files), ['第１２章 出发']);
});

test('40000-scalar continuation sections preserve text, including astral characters', () => {
  for (const source of ['字'.repeat(80037), '😀'.repeat(80037), 'a'.repeat(39999) + '😀'.repeat(2)]) {
    const { files, result } = book(source, { split_chapters: false });
    assert.equal(result.chapter_count, Math.ceil(Array.from(source).length / 40000));
    assert.equal(paragraphs(files).join(''), source);
    for (const p of paragraphs(files)) assert.ok(Array.from(p).length <= 40000);
    assert.match(headings(files)[1], /正文（续 2）/);
  }
  const { files } = book('第一章\n' + 'x'.repeat(39999) + '\nzz\n' + 'x'.repeat(40000));
  assert.deepEqual(headings(files), ['第一章', '第一章（续 2）', '第一章（续 3）']);
});

test('UTF-8 BOM and UTF-16/32 BOM in both byte orders are detected strictly', () => {
  const source = '第一章\n正文😀';
  const cases = [[encode(source), 'utf-8'], [encode('\ufeff\ufeff' + source), 'utf-8'],
    [utf16(source, true), 'utf-16'], [utf16(source, false), 'utf-16'],
    [utf32(source, true), 'utf-32'], [utf32(source, false), 'utf-32']];
  for (const [data, encoding] of cases) {
    const converted = book(data);
    assert.equal(converted.result.encoding, encoding);
    assert.deepEqual(headings(converted.files), ['第一章']);
    assert.deepEqual(paragraphs(converted.files), ['正文😀']);
  }
  assert.equal(book(utf16(source, false), { encoding: 'utf-16' }).result.encoding, 'utf-16');
  assert.equal(book(encode('\ufeff' + source), { encoding: 'utf-8' }).result.encoding, 'utf-8');
});

test('GB18030 and explicit Big5; auto keeps Python deterministic ambiguity', () => {
  const gb = Buffer.from('b5dad2bbd5c220c6f4b3cc0ac4e3bac3a3accac0bde7a1a39439fc36', 'hex');
  const big5 = Buffer.from('b2c4a440b3b920a558b56f0ab36fac4fa440a5bbaed1a143', 'hex');
  for (const encoding of ['auto', 'gb18030']) {
    const { result, files } = book(gb, { encoding });
    assert.equal(result.encoding, 'gb18030'); assert.deepEqual(headings(files), ['第一章 启程']);
    assert.deepEqual(paragraphs(files), ['你好，世界。😀']);
  }
  const explicit = book(big5, { encoding: 'big5' });
  assert.equal(explicit.result.encoding, 'big5');
  assert.deepEqual(headings(explicit.files), ['第一章 出發']);
  assert.deepEqual(paragraphs(explicit.files), ['這是一本書。']);
  const ambiguous = book(big5);
  assert.equal(ambiguous.result.encoding, 'gb18030');
  assert.deepEqual(paragraphs(ambiguous.files), ['材彻 祇', '硂琌セ']);
});

test('rejects empty, binary, unsupported and malformed strict-decoder input', () => {
  const cases = [[new Uint8Array(), {}], [encode(' \t\r\n'), {}], [encode('\ufeff\x01'), {}],
    [encode('abc\0def'), {}], [Buffer.from([0xff]), {}], [Buffer.from([0xff]), { encoding: 'utf-8' }],
    [Buffer.from([0xc3, 0x28]), { encoding: 'utf-8' }], [Buffer.from([0x81]), { encoding: 'gb18030' }],
    [Buffer.from([0xa4]), { encoding: 'big5' }], [Buffer.from('hello', 'utf16le'), { encoding: 'utf-16' }],
    [Buffer.from([0xff, 0xfe, 0x61]), {}], [Buffer.from([0xfe, 0xff, 0xd8, 0]), {}],
    [Buffer.from([0xff, 0xfe, 0, 0, 0]), {}], [utf32('\ud800', true), {}],
    [Buffer.from([0, 0, 0xfe, 0xff, 0, 0x11, 0, 0]), {}], [encode('text'), { encoding: 'latin-1' }]];
  cases.push([Buffer.from([0x80]), {}], [Buffer.from([0xff]), { encoding: 'big5' }],
    [Buffer.from([0x80]), { encoding: 'gb18030' }], [Buffer.from([0x81, 0x40]), { encoding: 'big5' }]);
  for (const [data, opts] of cases) assert.throws(() => convertBytes(data, opts), JSON.stringify(opts) + ' ' + Buffer.from(data).toString('hex'));
  for (const data of [null, 'text', new ArrayBuffer(3), [1, 2]]) assert.throws(() => convertBytes(data), /Uint8Array/);
  assert.throws(() => convertBytes(encode('A\0')), /空字符/); // No heuristic UTF-16 without BOM.
});

test('metadata defaults, Unicode scalar limits, language and option validation', () => {
  const opf = xml(book('text', { title: ' \x01 ', author: '', language: '' }).files, 'content.opf');
  assert.match(opf, /<dc:title>未命名<\/dc:title>/); assert.match(opf, /<dc:creator>佚名<\/dc:creator>/);
  assert.match(opf, /<dc:language>zh-CN<\/dc:language>/);
  assert.match(xml(book('text', { title: '😀'.repeat(200) }).files, 'content.opf'), /😀/);
  for (const opts of [{ title: 'a'.repeat(201) }, { title: '😀'.repeat(201) }, { author: null }, { title: 1 },
    { language: 'zh"<>' }, { language: 'x' }, { language: 'zh_CN' }, { language: 'englishhh' }, null, []]) {
    assert.throws(() => convertBytes(encode('text'), opts));
  }
});

test('PNG, baseline JPEG and progressive JPEG covers are intact and first in spine', () => {
  for (const [cover, extension, mime] of [[PNG, 'png', 'image/png'], [JPEG, 'jpg', 'image/jpeg'], [PROGRESSIVE, 'jpg', 'image/jpeg']]) {
    const { files, result } = book(SAMPLE, { title: '封面 <&> "', cover });
    assert.equal(result.chapter_count, 3);
    assert.deepEqual(files.get('OEBPS/cover.' + extension), cover);
    const opf = xml(files, 'content.opf');
    assert.match(opf, new RegExp('<item id="cover-image" href="cover\\.' + extension + '" media-type="' + mime + '" properties="cover-image"/>'));
    assert.match(opf, /<meta name="cover" content="cover-image"\/>/);
    assert.match(opf, /<spine toc="ncx"><itemref idref="cover-page"\/><itemref idref="title"\/>/);
    assert.match(xml(files, 'cover.xhtml'), /epub:type="cover"/);
    assert.match(xml(files, 'cover.xhtml'), /alt="封面 &lt;&amp;&gt; &quot;的封面"/);
    validateReferences(files);
  }
});

test('rejects invalid, truncated, corrupt and unsupported cover formats', () => {
  const corrupt = Buffer.from(PNG); corrupt[40] ^= 1;
  const hugeChunk = Buffer.from(PNG); hugeChunk.writeUInt32BE(0xffffffff, 8);
  const noData = Buffer.concat([PNG.subarray(0, 33), pngChunk('IEND', Buffer.alloc(0))]);
  const duplicateHeader = Buffer.concat([PNG.subarray(0, 33), PNG.subarray(8)]);
  const cases = [new Uint8Array(), encode('not an image'), encode('<svg/>'), encode('GIF89a'), PNG.subarray(0, 24), PNG.subarray(0, -1),
    corrupt, hugeChunk, noData, duplicateHeader, Buffer.concat([PNG, Buffer.from([0])]),
    makePNG(2, 3, { depth: 3 }), makePNG(2, 3, { color: 5 }), makePNG(2, 3, { compression: 1 }),
    makePNG(2, 3, { filter: 1 }), makePNG(2, 3, { interlace: 2 }), JPEG.subarray(0, 20), JPEG.subarray(0, -2),
    Buffer.from([0xff, 0xd8, 0xff, 0xd9]), Buffer.from([0xff, 0xd8, 0xff]), 'text', new ArrayBuffer(2)];
  for (const cover of cases) assert.throws(() => convertBytes(encode('text'), { cover }));
  const wrongFrame = Buffer.from(JPEG), frame = wrongFrame.indexOf(Buffer.from([0xff, 0xc0]));
  assert.ok(frame >= 0); wrongFrame[frame + 4] = 12;
  assert.throws(() => convertBytes(encode('text'), { cover: wrongFrame }), /JPEG/);
});

test('cover dimension boundaries match Python structural validation', () => {
  for (const [width, height] of [[0, 2], [10001, 1], [1, 10001], [8000, 6000]]) {
    assert.throws(() => convertBytes(encode('text'), { cover: makePNG(width, height) }), /尺寸/);
  }
  for (const [width, height] of [[10000, 1], [10000, 4000], [1, 10000]]) {
    assert.ok(convertBytes(encode('text'), { cover: makePNG(width, height) }).data.length > 0);
  }
  const oversizedJPEG = Buffer.from(JPEG), frame = oversizedJPEG.indexOf(Buffer.from([0xff, 0xc0]));
  oversizedJPEG.writeUInt16BE(10001, frame + 7);
  assert.throws(() => convertBytes(encode('text'), { cover: oversizedJPEG }), /尺寸/);
});

test('TXT 10 MiB and cover 5 MiB exact limits are inclusive', () => {
  assert.throws(() => convertBytes(new Uint8Array(MAX_TXT + 1)), /10 MiB/);
  assert.throws(() => convertBytes(encode('text'), { cover: new Uint8Array(MAX_COVER + 1) }), /5 MiB/);
  const input = new Uint8Array(MAX_TXT).fill(120), converted = book(input);
  assert.equal(converted.result.chapter_count, Math.ceil(MAX_TXT / 40000));
  assert.equal(paragraphs(converted.files).join('').length, MAX_TXT);
  const padding = pngChunk('tEXt', Buffer.alloc(MAX_COVER - PNG.length - 12, 120));
  const cover = Buffer.concat([PNG.subarray(0, 33), padding, PNG.subarray(33)]);
  assert.equal(cover.length, MAX_COVER);
  const withCover = book('text', { cover });
  assert.deepEqual(withCover.files.get('OEBPS/cover.png'), cover);
});

test('Uint8Array subviews respect offsets and inputs are never mutated', () => {
  const data = Buffer.concat([Buffer.from([0, 0]), encode(SAMPLE), Buffer.from([0])]);
  const cover = Buffer.concat([Buffer.from([0]), PNG, Buffer.from([0])]);
  const originalData = Buffer.from(data), originalCover = Buffer.from(cover);
  const { files, result } = book(data.subarray(2, -1), { cover: cover.subarray(1, -1) });
  assert.equal(result.chapter_count, 3); assert.deepEqual(files.get('OEBPS/cover.png'), PNG);
  assert.deepEqual(data, originalData); assert.deepEqual(cover, originalCover);
});

test('runs as a browser/Worker script without DOM, require, network, or crypto', () => {
  const source = readFileSync(require.resolve('./web/epub-browser.js'), 'utf8');
  const context = vm.createContext({ TextEncoder, TextDecoder, Uint8Array });
  vm.runInContext(source, context, { filename: 'epub-browser.js' });
  assert.equal(typeof context.TxtEpubBrowser.convertBytes, 'function');
  const first = context.TxtEpubBrowser.convertBytes(encode('text'));
  const second = context.TxtEpubBrowser.convertBytes(encode('text'));
  const identifier = result => xml(unzip(result.data), 'content.opf').match(/<dc:identifier id="book-id">(.*?)<\/dc:identifier>/)[1];
  assert.match(identifier(first), /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(identifier(first), identifier(second));
});

test('too many ZIP members fails clearly rather than producing a corrupt archive', () => {
  assert.throws(() => convertBytes(encode('第一章\n'.repeat(65536))), /65535/);
});
