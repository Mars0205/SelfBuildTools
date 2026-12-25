# SelfBuildTools

个人工具箱：统一入口、TXT 转 EPUB 工具包与 Listening Archive 年度音乐画廊。

- **网站**：https://mars0205.github.io/SelfBuildTools/
- **仓库**：https://github.com/Mars0205/SelfBuildTools
- **年度专辑画廊**：[Listening Archive](https://mars0205.github.io/SelfBuildTools/tools/listening-archive/) · [配置、海报与独立部署](listening-archive/README.md)

## 使用方式

### GitHub Pages

打开线上入口即可搜索、收藏和使用 EPUB 转换；TXT 和封面都只在浏览器里处理，不发送给服务器。

Pages 是静态站点，不运行 Python。EPUB 使用无依赖 JavaScript 引擎在 Web Worker 中生成，支持 UTF-8、UTF-16、GB18030/GBK、Big5、自动分章、目录及 JPEG/PNG 封面。自动编码识别可能有歧义，乱码时请手动选择；浏览器版 ZIP 不压缩，生成文件可能较大。

静态站点的新增/删除工具设置及收藏仅保存在当前浏览器。要更新全站默认列表，修改 [工具配置](script_hub/tools.json) 并推送 main。

### 本地入口（Python 3.10+）

```bash
git clone https://github.com/Mars0205/SelfBuildTools.git ~/selfbuild_tools
cd ~/selfbuild_tools
# 画廊首次使用或更新后执行（推荐 Node 24，只使用 EPUB 时可跳过）
(cd listening-archive && npm ci && npm run build)
python3 script_hub/server.py
```

打开 http://127.0.0.1:8080 。本地版配置保存到磁盘，转换使用 Python 标准库，无需 pip 安装。

### 命令行转换

```bash
python3 txt2epub/txt_to_epub.py "小说.txt" --title "我的小说" --author "作者" --cover "封面.jpg"
```

具体用法见 [EPUB 说明](txt2epub/README.md) 与 [入口网站说明](script_hub/README.md)。

## 静态构建与预览

```bash
(cd listening-archive && npm ci && npm run build)
python3 build_site.py --base-path /SelfBuildTools/
# 使用可匹配项目子路径的目录布局：
mkdir -p /tmp/selfbuild-preview
ln -s "$PWD/_site" /tmp/selfbuild-preview/SelfBuildTools
python3 -m http.server 8081 --bind 127.0.0.1 --directory /tmp/selfbuild-preview
```

访问 http://127.0.0.1:8081/SelfBuildTools/ 。构建输出默认为 `_site`，不提交 Git；输出目录若非空会拒绝覆盖，请使用 `--output` 指定新的空目录。自定义域名或根路径部署可改为 `--base-path /`。

## 自动部署

[Pages 工作流](.github/workflows/pages.yml) 在 main 推送后构建画廊，运行测试，打包静态资源，再发布 GitHub Pages。更新榜单时请按[画廊说明](listening-archive/README.md)在本地更新并提交元数据与封面。仓库设置 Settings → Pages → Build and deployment 须选择 **GitHub Actions**。不需要在仓库里保存访问令牌。

## 测试

Python 3.10+、Node.js 22+（不需要 npm install）：

```bash
python3 -m unittest discover -s txt2epub -v
python3 -m unittest discover -s script_hub -v
python3 -m unittest test_static_site -v
node --test txt2epub/test_web.js txt2epub/test_browser_engine.js script_hub/test_web.js
```

两套 Python 测试在不同进程中运行，避免它们的同名本地服务模块相互影响。测试涵盖 EPUB ZIP/目录/封面结构、编码、CLI、静态构建子路径、入口存储与浏览器状态；不等同于所有阅读器或浏览器的兼容性认证。

## 目录与隐私

- [入口网站](script_hub/README.md)：本地 API 与静态前端。
- [EPUB 工具包](txt2epub/README.md)：Python CLI/服务和浏览器转换引擎。
- [Listening Archive](listening-archive/README.md)：可独立构建，也可在综合页 `/tools/listening-archive/` 浏览。
- [构建脚本](build_site.py)：只复制白名单静态资源，不发布 Python、测试、Git 元数据或本机凭据。
- `.gitignore` 排除虚拟环境、缓存、生成的 EPUB、环境变量文件与构建目录。

请勿将密码、令牌、私有文档或包含秘密的工具命令提交至公开仓库。本地服务仅监听回环地址，不适合直接暴露到互联网。
