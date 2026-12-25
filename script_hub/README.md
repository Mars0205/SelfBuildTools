# 脚本工具箱

本机统一入口：搜索、分类、收藏、添加网页工具和命令脚本，并在同一个服务内使用 TXT 转 EPUB。使用 Python 3.10+ 标准库，无第三方依赖。

## 启动

```bash
cd ~/selfbuild_tools
python3 script_hub/server.py
```

打开 **http://127.0.0.1:8080**，按 Ctrl+C 停止。端口冲突时使用 `--port 8081`。此站点独立于 DSH，不修改聊天界面。

只需启动入口服务，不需要再启动单独的 EPUB 服务。原来的独立转换服务仍然可以使用。

## 已接入的工具

- **TXT 转 EPUB**：站内直接上传 TXT、上传封面、转换并下载电子书，地址 `/tools/txt2epub/`。支持返回工具箱。
- **Listening Archive · 年度专辑**：地址 `/tools/listening-archive/`。首次使用或修改后从仓库根目录运行 `(cd listening-archive && npm ci && npm run build)`，入口服务直接读取构建结果，无需另开服务。详见[画廊说明](../listening-archive/README.md)。

默认列表以 [工具配置](tools.json) 为准。其他脚本可通过“添加工具”登记网页或命令入口；仅登记命令不会自动执行脚本。

## GitHub Pages 静态模式

线上入口：https://mars0205.github.io/SelfBuildTools/ 。Pages 不运行 Python；构建产物读取静态工具配置，新增/删除入口仅保存到当前浏览器，不写回仓库。要同步给所有访问者，修改仓库中的 [工具配置](tools.json) 后推送 main。

EPUB 在浏览器 Web Worker 内转换，文本和封面不上传。网站不依赖 CDN。构建与发布见 [仓库说明](../README.md)。

## 添加自己的工具

点击首页“添加工具”：

1. 填写名称、说明、分类及标签。
2. 选择“网页链接”，填写已有工具的 HTTP(S) 地址，或同站以单个 `/` 开头的路径。链接不会自动替你启动其他网站。
3. 或选择“命令脚本”，填写运行命令及使用须知；可以包含切换工作目录的命令。页面提供查看与复制，不执行命令。
4. 保存后写入 [工具配置](tools.json)，刷新或重启后仍保留。自定义工具可删除，内置工具不能在页面删除。

收藏仅保存在当前浏览器的 localStorage 中。更换浏览器或清除站点数据会丢失收藏，不影响工具配置。

## 通过配置接入

也可编辑 [工具配置](tools.json) 的 `tools` 数组，示例：

```json
{
  "id": "my-script",
  "name": "我的脚本",
  "description": "整理文件的命令入口",
  "category": "文件工具",
  "tags": ["Python"],
  "kind": "command",
  "command": "cd /path/to/project\npython3 my_script.py",
  "notes": "请确认工作目录及备份后运行。"
}
```

网页工具将 `kind` 改为 `link`，用 `url` 替换 `command`。工具 ID 只能含小写字母、数字和连字符，且不能重复。配置修改后点击刷新列表即可，无需重启服务；请不要与网页保存同时编辑配置。

若希望像 EPUB 一样在网页上传文件并运行某个脚本，需要为该脚本编写受限的后端适配器及操作页面，再在 [入口服务](server.py) 中注册路由；仅在配置中填写命令不会自动生成运行界面。

可用 `--config /path/to/tools.json` 指定另一个已有配置。请仅启动一个服务实例修改同一份配置；当前使用线程锁和同目录原子替换，未提供跨进程锁。

## 本地 API

- `GET /api/tools`：读取工具列表及工作目录。
- `POST /api/tools`：新增 link/command 工具，JSON 字段同上，无需提供 ID。
- `DELETE /api/tools/<id>`：删除非内置工具，需 `Content-Type: application/json`。
- `POST /tools/txt2epub/api/convert`：复用原来的 EPUB 转换接口，包含封面功能。

名称最长 80 字、说明 500 字、分类 30 字、最多 8 个标签，每标签 24 字；命令和使用须知各 4000 字。最多 200 个工具，配置不超过 1 MiB，新增请求不超过 64 KiB。

## 安全与范围

- 服务仅监听 `127.0.0.1`，限制 Host 和跨站修改，不适合直接暴露到互联网。
- 不扫描或运行任意脚本、不提供 shell/API 运行器，不把工作目录作为静态目录公开。
- 新增网址拒绝 javascript/data/file 等协议、协议相对地址和反斜杠。
- 工具配置明文存盘，请勿在命令、链接或备注中保存密码、令牌。
- 图片和 TXT 转换限制仍遵循 [转换器说明](../txt2epub/README.md)。

## 验证

```bash
cd ~/selfbuild_tools/script_hub
python3 -m unittest -v
node --check web/app.js
node --test test_web.js

# 原转换器回归测试（单独进程）
cd ~/selfbuild_tools/txt2epub
python3 -m unittest -v
node --test test_web.js
```

Python 为接口与存储测试，Node 测试为无依赖前端状态模拟，并非真实浏览器截图或阅读器兼容性验证。
