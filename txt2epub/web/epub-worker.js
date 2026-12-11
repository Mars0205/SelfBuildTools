"use strict";
importScripts("epub-browser.js");
self.onmessage = async (event) => {
  try {
    const { data, options } = event.data;
    const result = await self.TxtEpubBrowser.convertBytes(new Uint8Array(data), { ...options, cover: options.cover ? new Uint8Array(options.cover) : null });
    self.postMessage({ data: result.data.buffer, encoding: result.encoding, chapter_count: result.chapter_count }, [result.data.buffer]);
  } catch (error) {
    self.postMessage({ error: error?.message || "转换失败，请检查文本与封面文件。" });
  }
};
