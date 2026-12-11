"use strict";
// State-machine tests with browser API stubs; no browser or third-party modules needed.
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "web/app.js"), "utf8");
const html = fs.readFileSync(path.join(__dirname, "web/index.html"), "utf8");

function environment(options = {}) {
  class Element {
    constructor() { this.value = ""; this.hidden = false; this.disabled = false; this.checked = true; this.listeners = new Map(); this.attributes = new Map(); this.classes = new Set(); this.classList = { add: (v) => this.classes.add(v), remove: (v) => this.classes.delete(v) }; }
    addEventListener(type, fn) { if (!this.listeners.has(type)) this.listeners.set(type, []); this.listeners.get(type).push(fn); }
    async fire(type) { await Promise.all((this.listeners.get(type) || []).map((fn) => fn({ preventDefault() {} }))); }
    setAttribute(k, v) { this.attributes.set(k, v); }
    removeAttribute(k) { this.attributes.delete(k); delete this[k]; }
    setCustomValidity(value) { this.validationMessage = value; }
    reportValidity() { return true; }
    focus() {}
    click() {}
  }
  const elements = new Map(Array.from(html.matchAll(/id="([^"]+)"/g), (m) => [m[1], new Element()]));
  const el = (id) => { assert.ok(elements.has(id), "Missing element: " + id); return elements.get(id); };
  for (const id of ["result", "error-message", "cover-preview", "cover-remove", "cancel-button"]) el(id).hidden = true;
  el("submit-button").disabled = true;
  el("encoding").value = "auto";
  el("language").value = "zh-CN";
  const images = [], revoked = [], requests = [], workers = [];
  class FakeWorker {
    constructor(url) { this.url = url; workers.push(this); }
    terminate() { this.terminated = true; }
    postMessage(payload) {
      this.payload = payload;
      if (!options.deferWorker) queueMicrotask(() => this.onmessage({ data: { data: new Uint8Array([80, 75, 3, 4]).buffer, chapter_count: 2, encoding: "utf-8" } }));
    }
  }
  let nextUrl = 0;
  class FakeImage extends Element { constructor() { super(); images.push(this); } }
  class Reader {
    readAsDataURL(file) { file.arrayBuffer().then((data) => { if (!this.aborted) { this.result = "data:;base64," + Buffer.from(data).toString("base64"); this.onload?.(); } }); }
    abort() { this.aborted = true; this.onabort?.(); }
  }
  const window = new Element();
  let responder = async () => ({ ok: true, headers: new Map([["Content-Type", "application/epub+zip"], ["X-Chapter-Count", "2"]]), blob: async () => new Blob(["EPUB stub"]) });
  vm.runInNewContext(source, {
    document: { getElementById: el, documentElement: { dataset: {} } }, window, Blob, Uint8Array, Image: FakeImage,
    SELFBUILD_SITE: options.staticMode ? { mode: "static", basePath: "/SelfBuildTools/" } : undefined,
    Worker: FakeWorker,
    FileReader: Reader, AbortController, DOMException,
    URL: { createObjectURL: () => "blob:test-" + ++nextUrl, revokeObjectURL: (url) => revoked.push(url) },
    fetch: async (_url, options) => { requests.push(JSON.parse(options.body)); return responder(); },
  });
  const file = (name, data, type = "") => Object.assign(new Blob([data], { type }), { name });
  const select = async (id, value) => { el(id).files = [value]; await el(id).fire("change"); };
  const png = (name = "封面.png") => file(name, new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), "application/octet-stream");
  const finishImage = (image = images.at(-1), width = 200, height = 300) => { image.naturalWidth = width; image.naturalHeight = height; image.onload(); };
  return { el, images, revoked, requests, workers, file, select, png, finishImage, window, setResponder: (fn) => { responder = fn; } };
}

test("cover is optional and absent cover submits null", async () => {
  const e = environment();
  await e.select("file-input", e.file("book.txt", "第一章 开始"));
  assert.equal(e.el("submit-button").disabled, false);
  await e.el("convert-form").fire("submit");
  assert.equal(e.requests[0].cover, null);
  assert.equal(e.el("result").hidden, false);
});

test("preview gates conversion and cover bytes are included; inputs lock during conversion", async () => {
  const e = environment();
  await e.select("file-input", e.file("book.txt", "正文"));
  const image = e.png();
  await e.select("cover-input", image);
  assert.equal(e.el("submit-button").disabled, true);
  e.finishImage();
  assert.equal(e.el("submit-button").disabled, false);
  assert.equal(e.el("cover-preview").hidden, false);
  const conversion = e.el("convert-form").fire("submit");
  assert.equal(e.el("input-fields").disabled, true);
  await e.el("convert-form").fire("submit");
  await conversion;
  assert.equal(e.requests.length, 1);
  assert.equal(e.requests[0].cover.filename, image.name);
  assert.equal(e.requests[0].cover.content, Buffer.from(await image.arrayBuffer()).toString("base64"));
  assert.equal(e.el("input-fields").disabled, false);
});

test("removing cover revokes preview and EPUB result then submits no cover", async () => {
  const e = environment();
  await e.select("file-input", e.file("book.txt", "正文"));
  await e.select("cover-input", e.png()); e.finishImage();
  const previewUrl = e.el("cover-preview").src;
  await e.el("convert-form").fire("submit");
  const downloadUrl = e.el("download-button").href;
  await e.el("cover-remove").fire("click");
  assert.ok(e.revoked.includes(previewUrl)); assert.ok(e.revoked.includes(downloadUrl));
  assert.equal(e.el("cover-preview").hidden, true); assert.equal(e.el("result").hidden, true);
  await e.el("convert-form").fire("submit");
  assert.equal(e.requests.at(-1).cover, null);
});

test("invalid replacement clears prior cover and blocks until removed", async () => {
  const e = environment();
  await e.select("file-input", e.file("book.txt", "正文"));
  await e.select("cover-input", e.png()); e.finishImage();
  const old = e.el("cover-preview").src;
  await e.select("cover-input", e.file("fake.png", "not an image"));
  assert.ok(e.revoked.includes(old)); assert.equal(e.el("cover-preview").hidden, true);
  assert.equal(e.el("submit-button").disabled, true);
  await e.el("convert-form").fire("submit"); assert.equal(e.requests.length, 0);
  await e.el("cover-remove").fire("click"); assert.equal(e.el("submit-button").disabled, false);
});

test("stale image callbacks cannot replace a newer preview", async () => {
  const e = environment();
  await e.select("cover-input", e.png("old.png"));
  const stale = e.images[0].onload;
  await e.select("cover-input", e.png("new.png"));
  e.finishImage();
  const current = e.el("cover-preview").src;
  stale();
  assert.equal(e.el("cover-preview").src, current);
  assert.equal(e.el("cover-name").textContent, "new.png");
});

test("empty, wrong format and oversized cover are rejected", async () => {
  for (const image of [new Blob([]), new Blob(["bad"]), new Blob([new Uint8Array(5 * 1024 * 1024 + 1)])]) {
    const e = environment();
    await e.select("file-input", e.file("book.txt", "正文"));
    await e.select("cover-input", Object.assign(image, { name: "cover.png" }));
    assert.equal(e.el("submit-button").disabled, true);
    assert.equal(e.el("error-message").hidden, false);
  }
});

test("decode errors and excessive image dimensions prevent submission", async () => {
  for (const dimensions of [[0, 2], [10001, 2], [8000, 6000], null]) {
    const e = environment();
    await e.select("file-input", e.file("book.txt", "正文"));
    await e.select("cover-input", e.png());
    if (dimensions) e.finishImage(e.images.at(-1), ...dimensions);
    else e.images.at(-1).onerror();
    assert.equal(e.el("submit-button").disabled, true);
    assert.equal(e.el("cover-preview").hidden, true);
  }
});

test("page cleanup revokes preview and late loading cannot restore it", async () => {
  const e = environment();
  await e.select("cover-input", e.png());
  const pending = e.images.at(-1).onload;
  await e.window.fire("pagehide"); pending();
  assert.equal(e.revoked.length, 1);
  assert.equal(e.el("cover-preview").hidden, true);
});

test("static Pages mode converts in Worker without uploading and keeps repo back link", async () => {
  const e = environment({ staticMode: true });
  await e.select("file-input", e.file("book.txt", "第一章 开始"));
  await e.select("cover-input", e.png()); e.finishImage();
  await e.el("convert-form").fire("submit");
  assert.equal(e.requests.length, 0);
  assert.equal(e.workers.length, 1);
  assert.equal(e.workers[0].url, "epub-worker.js");
  assert.ok(e.workers[0].payload.options.cover instanceof ArrayBuffer);
  assert.equal(e.workers[0].terminated, true);
  assert.equal(e.el("result").hidden, false);
  assert.equal(e.el("hub-link").href, "/SelfBuildTools/");
  assert.match(e.el("privacy-note").textContent, /不上传/);
});

test("static conversion cancellation terminates Worker and stale messages do not show results", async () => {
  const e = environment({ staticMode: true, deferWorker: true });
  await e.select("file-input", e.file("book.txt", "正文"));
  const conversion = e.el("convert-form").fire("submit");
  await new Promise(setImmediate);
  assert.equal(e.workers.length, 1);
  await e.el("cancel-button").fire("click");
  await conversion;
  assert.equal(e.workers[0].terminated, true);
  e.workers[0].onmessage({ data: { data: new Uint8Array([80, 75]).buffer, chapter_count: 1, encoding: "utf-8" } });
  assert.equal(e.el("result").hidden, true);
  assert.equal(e.el("input-fields").disabled, false);
});
