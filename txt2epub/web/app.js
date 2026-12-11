(() => {
  "use strict";

  const MAX_FILE_SIZE = 10 * 1024 * 1024;
  const MAX_COVER_SIZE = 5 * 1024 * 1024;
  const MAX_COVER_DIMENSION = 10000;
  const MAX_COVER_PIXELS = 40000000;
  const byId = (id) => document.getElementById(id);
  const staticMode = globalThis.SELFBUILD_SITE?.mode === "static" || document.documentElement?.dataset.mode === "static";
  const hubLink = byId("hub-link");
  if (staticMode || window.location?.pathname?.includes("/tools/")) hubLink.hidden = false;
  if (staticMode) {
    hubLink.href = globalThis.SELFBUILD_SITE?.basePath || "../../";
    byId("privacy-note").textContent = "静态模式：文件和封面仅在本浏览器内处理，不上传到服务器。";
  }
  const form = byId("convert-form");
  const fields = byId("input-fields");
  const fileInput = byId("file-input");
  const dropZone = byId("drop-zone");
  const coverInput = byId("cover-input");
  const coverChoose = byId("cover-choose");
  const coverRemove = byId("cover-remove");
  const coverPreview = byId("cover-preview");
  const coverStatus = byId("cover-status");
  const coverPicker = byId("cover-picker");
  const titleInput = byId("book-title");
  const authorInput = byId("book-author");
  const encodingInput = byId("encoding");
  const languageInput = byId("language");
  const splitInput = byId("split-chapters");
  const submitButton = byId("submit-button");
  const submitLabel = byId("submit-label");
  const status = byId("status");
  const errorMessage = byId("error-message");
  const feedback = byId("feedback");
  const cancelButton = byId("cancel-button");
  const result = byId("result");
  const download = byId("download-button");
  let selectedFile = null;
  let busy = false;
  let generation = 0;
  let objectUrl = null;
  let controller = null;
  let dragDepth = 0;
  let coverFile = null;
  let coverState = "empty"; // empty | loading | ready | error
  let coverGeneration = 0;
  let coverUrl = null;
  let coverImage = null;

  function clearDownload() {
    result.hidden = true;
    download.removeAttribute("href");
    download.removeAttribute("download");
    byId("result-details").textContent = "";
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = null;
  }

  function clearError() {
    errorMessage.hidden = true;
    errorMessage.textContent = "";
  }

  function showError(message) {
    errorMessage.textContent = message;
    errorMessage.hidden = false;
  }

  function setBusy(value) {
    busy = value;
    fields.disabled = value;
    updateSubmit();
    feedback.setAttribute("aria-busy", String(value));
    cancelButton.hidden = !value;
    dropZone.classList.remove("is-dragging");
    dragDepth = 0;
    if (value) submitLabel.textContent = "正在转换…";
  }

  function invalidate() {
    generation += 1;
    clearDownload();
    clearError();
    submitLabel.textContent = "转换为 EPUB";
  }

  function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  }

  function updateSubmit() {
    submitButton.disabled = busy || !selectedFile || !["empty", "ready"].includes(coverState);
  }

  function releaseCoverPreview() {
    if (coverImage) {
      coverImage.onload = null;
      coverImage.onerror = null;
      coverImage.removeAttribute("src");
      coverImage = null;
    }
    coverPreview.hidden = true;
    coverPreview.removeAttribute("src");
    if (coverUrl) URL.revokeObjectURL(coverUrl);
    coverUrl = null;
  }

  function clearCover() {
    coverGeneration += 1;
    releaseCoverPreview();
    coverFile = null;
    coverState = "empty";
    coverInput.value = "";
    coverChoose.textContent = "选择封面";
    coverRemove.hidden = true;
    byId("cover-name").textContent = "尚未选择封面";
    byId("cover-size").textContent = "";
    coverStatus.textContent = "将使用默认无封面的排版。";
    coverStatus.classList.remove("is-error");
    coverPicker.setAttribute("aria-busy", "false");
    updateSubmit();
  }

  async function chooseCover(files) {
    if (busy || !files || files.length === 0) return;
    // Never keep a previously valid cover when a replacement is invalid.
    invalidate();
    clearCover();
    const token = coverGeneration;
    const file = files[0];
    coverState = "loading";
    coverChoose.textContent = "更换封面";
    coverRemove.hidden = false;
    byId("cover-name").textContent = file.name;
    byId("cover-size").textContent = formatSize(file.size);
    coverStatus.textContent = "正在检查封面并准备预览…";
    coverPicker.setAttribute("aria-busy", "true");
    status.textContent = "封面检查中，请稍候。";
    updateSubmit();
    const fail = (message) => {
      if (token !== coverGeneration) return;
      releaseCoverPreview();
      coverFile = null;
      coverState = "error";
      coverStatus.textContent = message;
      coverStatus.classList.add("is-error");
      coverPicker.setAttribute("aria-busy", "false");
      showError(message);
      status.textContent = "封面不可用，请更换或移除后再转换。";
      updateSubmit();
    };
    if (files.length !== 1) { fail("一次只能选择一张封面，请重新选择。"); return; }
    if (!/\.(jpe?g|png)$/i.test(file.name)) { fail("请选择 .jpg、.jpeg 或 .png 封面。"); return; }
    if (!file.size) { fail("封面文件为空，请更换或移除。"); return; }
    if (file.size > MAX_COVER_SIZE) { fail("封面超过 5 MiB 上限，请更换或移除。"); return; }
    try {
      // Inspect bytes rather than trusting the browser-supplied MIME type.
      const bytes = new Uint8Array(await file.slice(0, 8).arrayBuffer());
      if (token !== coverGeneration) return;
      const isJpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
      const isPng = [137, 80, 78, 71, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte);
      if (!isJpeg && !isPng) { fail("封面内容不是 JPEG 或 PNG 图片，请更换或移除。"); return; }
      // A verified MIME lets valid images with missing/wrong file.type still decode.
      coverUrl = URL.createObjectURL(new Blob([file], { type: isJpeg ? "image/jpeg" : "image/png" }));
      const image = new Image();
      coverImage = image;
      image.onload = () => {
        if (token !== coverGeneration) return;
        const width = image.naturalWidth;
        const height = image.naturalHeight;
        if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
          fail("无法读取封面的有效尺寸，请更换或移除。");
          return;
        }
        if (width > MAX_COVER_DIMENSION || height > MAX_COVER_DIMENSION || width * height > MAX_COVER_PIXELS) {
          fail("封面尺寸过大：宽高须不超过 10000，且最多 4000 万像素。");
          return;
        }
        image.onload = null;
        image.onerror = null;
        coverImage = null;
        coverFile = file;
        coverState = "ready";
        coverPreview.src = coverUrl;
        coverPreview.hidden = false;
        coverStatus.textContent = `${width} × ${height} 像素 · 封面已就绪。`;
        coverPicker.setAttribute("aria-busy", "false");
        status.textContent = selectedFile ? "封面已就绪，可以转换。" : "封面已就绪，请选择 TXT 文件。";
        updateSubmit();
      };
      image.onerror = () => fail("无法打开这张封面图片，请更换或移除。");
      image.src = coverUrl;
    } catch (_) {
      fail("无法读取封面图片，请重新选择或移除。");
    }
  }

  function chooseFiles(files) {
    if (busy || !files || files.length === 0) return;
    invalidate();
    selectedFile = null;
    titleInput.value = "";
    titleInput.setCustomValidity("");
    byId("file-name").textContent = "尚未选择文件";
    byId("file-size").textContent = "";
    // Clear the native value so the same file can be selected again after an error.
    fileInput.value = "";
    submitButton.disabled = true;
    let problem = "";
    const file = files[0];
    if (files.length !== 1) problem = "一次只能转换一个 TXT 文件，请重新选择。";
    else if (!/\.txt$/i.test(file.name)) problem = "请选择扩展名为 .txt 的文本文件。";
    else if (file.size === 0) problem = "这个文件是空的，请选择有内容的 TXT 文件。";
    else if (file.size > MAX_FILE_SIZE) problem = "文件超过 10 MiB 上限，请缩小文件后重试。";
    if (problem) {
      showError(problem);
      status.textContent = "文件未就绪，请重新选择。";
      return;
    }
    selectedFile = file;
    titleInput.value = file.name.replace(/\.txt$/i, "").slice(0, 200);
    byId("file-name").textContent = file.name;
    byId("file-size").textContent = formatSize(file.size);
    updateSubmit();
    status.textContent = "文件已就绪。确认书籍信息后，即可转换。";
  }

  function safeFilename(title) {
    let name = title.normalize("NFKC")
      .replace(/[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "_")
      .replace(/\.epub$/i, "")
      .replace(/^[.\s]+|[.\s]+$/g, "");
    name = Array.from(name).slice(0, 100).join("").replace(/[.\s]+$/g, "");
    if (!name) name = "电子书";
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = `_${name}`;
    return `${name}.epub`;
  }

  function readBase64(file, signal) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      const abort = () => {
        reader.abort();
        reject(new DOMException("已取消", "AbortError"));
      };
      const cleanup = () => signal.removeEventListener("abort", abort);
      reader.onload = () => {
        cleanup();
        const data = typeof reader.result === "string" ? reader.result : "";
        const separator = data.indexOf(",");
        if (separator < 0) reject(new Error("无法读取文件，请重新选择后重试。"));
        else resolve(data.slice(separator + 1));
      };
      reader.onerror = () => {
        cleanup();
        reject(new Error("文件读取失败，请确认文件仍可访问后重试。"));
      };
      reader.onabort = () => {
        cleanup();
        reject(new DOMException("已取消", "AbortError"));
      };
      if (signal.aborted) { abort(); return; }
      signal.addEventListener("abort", abort, { once: true });
      try { reader.readAsDataURL(file); } catch (error) { cleanup(); reject(error); }
    });
  }

  async function convertLocally(file, selectedCover, options, signal) {
    if (typeof Worker !== "function") throw new Error("当前浏览器不支持 Web Worker，请更换现代浏览器或使用本地 Python 服务。");
    const [textBuffer, coverBuffer] = await Promise.all([
      file.arrayBuffer(), selectedCover ? selectedCover.arrayBuffer() : Promise.resolve(null),
    ]);
    if (signal.aborted) throw new DOMException("已取消", "AbortError");
    return new Promise((resolve, reject) => {
      const worker = new Worker("epub-worker.js");
      const cleanup = () => { signal.removeEventListener("abort", abort); worker.terminate(); };
      const abort = () => { cleanup(); reject(new DOMException("已取消", "AbortError")); };
      worker.onmessage = (event) => {
        cleanup();
        const result = event.data;
        if (!result || result.error) { reject(new Error(result?.error || "浏览器转换失败。")); return; }
        resolve({ blob: new Blob([result.data], { type: "application/epub+zip" }), chapters: String(result.chapter_count), detected: result.encoding });
      };
      worker.onerror = () => { cleanup(); reject(new Error("浏览器转换模块加载失败，请刷新页面重试。")); };
      signal.addEventListener("abort", abort, { once: true });
      try {
        worker.postMessage({ data: textBuffer, options: { ...options, cover: coverBuffer } }, coverBuffer ? [textBuffer, coverBuffer] : [textBuffer]);
      } catch (error) { cleanup(); reject(error); }
    });
  }

  fileInput.addEventListener("change", () => chooseFiles(Array.from(fileInput.files || [])));
  coverChoose.addEventListener("click", () => {
    if (!busy) coverInput.click();
  });
  coverInput.addEventListener("change", () => chooseCover(Array.from(coverInput.files || [])));
  coverRemove.addEventListener("click", () => {
    if (busy) return;
    invalidate();
    clearCover();
    status.textContent = selectedFile ? "封面已移除，可不带封面转换。" : "封面已移除，请选择 TXT 文件。";
    coverChoose.focus();
  });

  for (const input of [titleInput, authorInput, encodingInput, languageInput, splitInput]) {
    const changed = () => {
      // Native controls are locked during conversion; ignore synthetic changes too.
      if (busy) return;
      invalidate();
      titleInput.setCustomValidity("");
      status.textContent = selectedFile ? "设置已更新，请重新转换。" : "选择一本 TXT，开始制作。";
    };
    input.addEventListener("input", changed);
    input.addEventListener("change", changed);
  }

  // Prevent the browser from navigating away when a file misses the drop target.
  for (const type of ["dragover", "drop"]) {
    window.addEventListener(type, (event) => {
      if (Array.from(event.dataTransfer?.types || []).includes("Files")) event.preventDefault();
    });
  }
  dropZone.addEventListener("dragenter", (event) => {
    event.preventDefault();
    if (busy || !Array.from(event.dataTransfer?.types || []).includes("Files")) return;
    dragDepth += 1;
    dropZone.classList.add("is-dragging");
  });
  dropZone.addEventListener("dragover", (event) => {
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = busy ? "none" : "copy";
  });
  dropZone.addEventListener("dragleave", (event) => {
    event.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (!dragDepth) dropZone.classList.remove("is-dragging");
  });
  dropZone.addEventListener("drop", (event) => {
    event.preventDefault();
    dragDepth = 0;
    dropZone.classList.remove("is-dragging");
    chooseFiles(Array.from(event.dataTransfer?.files || []));
  });

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) return;
    invalidate();
    if (!selectedFile) {
      showError("请先选择一个 TXT 文件。");
      fileInput.focus();
      return;
    }
    if (!["empty", "ready"].includes(coverState)) {
      showError(coverState === "loading" ? "封面预览尚未就绪，请稍候再转换。" : "封面不可用，请更换或移除后再转换。");
      coverChoose.focus();
      return;
    }
    const title = titleInput.value.trim();
    titleInput.setCustomValidity(title ? "" : "请填写书名，不能仅包含空格。");
    if (!form.reportValidity()) return;
    // Freeze a snapshot before any asynchronous work; all controls stay disabled.
    const file = selectedFile;
    const selectedCover = coverFile;
    const request = {
      filename: file.name,
      title,
      author: authorInput.value.trim(),
      language: languageInput.value || "zh-CN",
      encoding: encodingInput.value,
      split_chapters: splitInput.checked,
    };
    const token = generation;
    const activeController = new AbortController();
    controller = activeController;
    setBusy(true);
    status.textContent = "正在读取文件，请稍候…";
    cancelButton.focus();
    try {
      let blob, chapters, detected;
      if (staticMode) {
        status.textContent = "正在本浏览器生成电子书，文件不会上传…";
        const local = await convertLocally(file, selectedCover, request, activeController.signal);
        ({ blob, chapters, detected } = local);
      } else {
      const content = await readBase64(file, activeController.signal);
      if (token !== generation) return;
      const cover = selectedCover ? {
        filename: selectedCover.name,
        content: await readBase64(selectedCover, activeController.signal),
      } : null;
      if (token !== generation) return;
      status.textContent = "正在生成电子书，大文件可能需要一些时间…";
      let response;
      try {
        response = await fetch("api/convert", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Accept": "application/epub+zip, application/json" },
          body: JSON.stringify({ ...request, content, cover }),
          signal: activeController.signal,
        });
      } catch (error) {
        if (error.name === "AbortError") throw error;
        throw new Error("无法连接转换服务，请检查网络后点击重试。");
      }
      if (token !== generation) return;
      if (!response.ok) {
        let message = `转换失败（HTTP ${response.status}），请重试。`;
        try {
          const data = await response.json();
          if (typeof data.error === "string" && data.error.trim()) message = data.error;
        } catch (_) { /* Keep a useful fallback for non-JSON service errors. */ }
        throw new Error(message);
      }
      const contentType = (response.headers.get("Content-Type") || "").split(";")[0].trim().toLowerCase();
      if (contentType !== "application/epub+zip") throw new Error("服务返回了非 EPUB 数据，请重试或检查服务配置。");
      blob = await response.blob();
      chapters = response.headers.get("X-Chapter-Count");
      detected = response.headers.get("X-Detected-Encoding");
      }
      if (token !== generation) return;
      if (!blob.size) throw new Error("生成的电子书为空，请重试。");
      objectUrl = URL.createObjectURL(blob);
      download.href = objectUrl;
      download.download = safeFilename(request.title);
      const details = [formatSize(blob.size)];
      if (chapters && /^\d+$/.test(chapters)) details.push(`${chapters} 个章节`);
      if (detected) details.push(`编码：${detected}`);
      byId("result-details").textContent = details.join(" · ");
      result.hidden = false;
      status.textContent = "转换完成，点击下载即可保存。修改设置后需重新转换。";
      submitLabel.textContent = "重新转换";
    } catch (error) {
      if (token !== generation) return;
      clearDownload();
      if (error.name === "AbortError") {
        status.textContent = "转换已取消，可调整设置或重新转换。";
        submitLabel.textContent = "重新转换";
      } else {
        showError(error.message || "转换失败，请重试。");
        status.textContent = "未生成电子书，你可以调整设置或重试。";
        submitLabel.textContent = "重试转换";
      }
    } finally {
      // A canceled older request must never unlock a newer request or show its result.
      if (token === generation) {
        controller = null;
        setBusy(false);
        if (!result.hidden) download.focus();
        else submitButton.focus();
      }
    }
  });

  cancelButton.addEventListener("click", () => {
    if (!busy) return;
    const previousController = controller;
    generation += 1;
    controller = null;
    previousController?.abort();
    clearDownload();
    clearError();
    setBusy(false);
    status.textContent = "转换已取消，可调整设置或重新转换。";
    submitLabel.textContent = "重新转换";
    submitButton.focus();
  });

  window.addEventListener("pagehide", () => {
    generation += 1;
    controller?.abort();
    controller = null;
    clearDownload();
    clearCover();
    setBusy(false);
    submitLabel.textContent = "转换为 EPUB";
    status.textContent = selectedFile ? "文件已就绪，可以重新转换。" : "选择一本 TXT，开始制作。";
  });
})();
