# TXT → EPUB · 纸间

Python 3.10+，只用标准库，无需 pip 安装。提供命令行脚本和独立的中文 Web 界面，不会修改其他项目或当前 DSH 界面。

也可以通过 [脚本工具箱统一入口](../script_hub/README.md) 使用本工具；入口服务已内置转换路由，无需同时启动本服务。

## GitHub Pages 浏览器版

可通过 https://mars0205.github.io/SelfBuildTools/ 进入工具。该版本在浏览器 Web Worker 内生成 EPUB，不上传文本或封面；取消会终止 Worker。需要支持 TextDecoder 和 Web Worker 的现代浏览器。

Python 版保留如下；两种实现的编码自动识别均为启发式，Big5 等有歧义时请手动选择。浏览器版 ZIP 使用无压缩存储，输出可能比 Python 版更大。

## 启动网页（本地 Python 版）

在工作目录下执行：

```bash
cd ~/selfbuild_tools/txt2epub
python3 server.py
```

浏览器打开 **http://127.0.0.1:8000**。选择或拖入 TXT → 可选上传封面并预览 → 确认书名、作者、编码和分章选项 → 转换 → 下载 EPUB。

- 服务默认且仅监听本机，按 **Ctrl+C** 退出。
- 端口被占用：执行 `python3 server.py --port 8001`，再打开 http://127.0.0.1:8001。
- 页面必须通过上述服务打开，不能直接双击 HTML 使用。
- 文件在点击转换后提交给本机 Python 服务，在内存中处理；服务不会将原文或生成文件保存到磁盘，也不请求外部服务。
- 网页的“取消”会停止客户端等待/上传，不保证中止服务端已经开始的转换。

## 命令行转换

在项目目录执行：

```bash
# 快速试用；输出 example.epub
python3 txt_to_epub.py example.txt

# 指定输出、书名和作者
python3 txt_to_epub.py "小说.txt" -o "小说.epub" --title "我的小说" --author "某某"

# 添加封面（JPEG / PNG，最大 5 MiB）
python3 txt_to_epub.py "小说.txt" --cover "封面.jpg"

# 手动指定编码，不按标题分章
python3 txt_to_epub.py "小说.txt" --encoding gb18030 --no-split

# 覆盖已有输出文件（默认不覆盖）
python3 txt_to_epub.py example.txt --force

# 全部参数
python3 txt_to_epub.py --help
```

默认书名使用输入文件名，作者为空时使用“佚名”，语言默认为 zh-CN，可用 `--language en` 等修改。输出目录须预先存在。

## 上传封面

- 点击“选择封面”，支持 `.jpg`、`.jpeg`、`.png`，单张最大 **5 MiB**。封面可选，不上传时保留原有书名页。
- 宽、高各不超过 **10000 像素**，总像素不超过 **4000 万**。建议使用竖版图片；原图按比例展示，不裁剪、不重新编码。
- 选择后可预览、移除或更换。更改封面会使上次下载结果失效，需要重新转换；无效图片须更换或移除后才能转换。
- 浏览器会尝试解码预览，后端检查图片格式、结构、尺寸和大小，不依赖扩展名或客户端 MIME。仅支持 JPEG/PNG，不支持 SVG/GIF/WebP。
- 图片写入 EPUB 内部，并声明 EPUB 3 的 `cover-image` 和兼容旧阅读器的封面元数据，同时添加正文前的封面页。实际书架缩略图显示取决于阅读器。
- Python 调用方式：`convert_bytes(txt_bytes, cover=image_bytes)`；不传 `cover` 时与旧版兼容。
- 若服务已在运行，更新后须停止并重新执行 `python3 server.py`，然后刷新网页。

## 功能与处理规则

- 生成 EPUB 3，包含书名页、目录、正文、基础排版，并附 NCX 目录以兼容部分旧阅读器。
- 自动识别 UTF-8、带 BOM 的 UTF-16/UTF-32，尝试 GB18030（兼容常见 GBK）和 Big5；也可以手动选择 UTF-8、GB18030、UTF-16 或 Big5。
- 编码识别是启发式尝试，**不能保证完全准确**；繁体 Big5 与 GB18030 可能产生歧义，乱码时手动选择。UTF-16 输入须带 BOM。
- 支持“第一章”“第12回”“序言”“Chapter 1”“Chapter IV”“## 标题”等独立行标题；首章前文字作为前言。识别不准时关闭自动分章。
- 无标题的文本作为正文；超长章节按约 40,000 字符拆成续节，避免单个正文文件过大。这也适用于关闭自动分章的情况。
- 每个非空行作为一个段落；空行不保留，首尾空格移除，段落使用首行缩进。不会自动合并因硬换行拆开的句子。
- 自动转义 XML 特殊符号，去除不符合 XML 规范的控制字符。空文件、空白正文、空字符及超过 **10 MiB** 的 TXT 会被拒绝。
- 网页一次转换一个文件；此基础版本不含封面编辑、批量任务、账户或公共部署功能，不适合直接暴露到互联网。

## 测试

```bash
python3 -m unittest -v
node --check web/app.js  # 可选；需要 Node.js
node --test test_web.js  # 可选；Node.js 18+，前端状态模拟测试，无第三方依赖
```

Python 测试覆盖编码、分章、长正文、XML 转义、EPUB ZIP/目录/清单结构、封面嵌入与元数据、CLI 封面参数、上传限制、错误输入及跨站请求保护。Node 测试模拟封面预览、上传、移除、输入锁定、无效图片和异步竞态；不是实际浏览器视觉测试。未使用 EPUBCheck 或真实阅读器做兼容性认证。

## 文件

- [转换脚本](txt_to_epub.py)：可单独复制使用，也可导入 `convert_bytes` 函数。
- [Web 服务](server.py)：本机静态页面和转换接口。
- [网页入口](web/index.html)、[样式](web/style.css)、[交互](web/app.js)。
- [示例文本](example.txt)、[Python 测试](test_txt_to_epub.py)、[前端状态测试](test_web.js)。
