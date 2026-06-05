# ChatVault

**ChatVault 是一个面向任意 AI 聊天产品的本地会话归档与续聊工作台。**

它的目标不是只做 ChatGPT 导出，而是把不同 AI 产品的历史会话统一沉淀为可搜索、可阅读、可继续对话、可二次处理的本地知识资产。当前版本优先适配 ChatGPT 导出数据，后续可以通过新增导入适配器支持 Claude、DeepSeek、Gemini、通用 OpenAI-compatible 聊天记录等来源。

当前项目包含两部分：

- `scripts/chatgpt-exporter-enhanced.js`：ChatGPT 网页端导出适配器，支持本地 JSON 导出、OSS/COS 云存储上传、自动备份。
- `html/`：本地 AI 会话阅读器，支持读取导出 JSON、浏览历史会话、继续对话、系统设置、快捷提示词、实时 Markdown 流式渲染。

## 目录结构

```text
.
├── data/backup/ai/chatgpt-export/      # ChatGPT 导出 JSON 保存目录
├── html/
│   ├── index.html                      # ChatVault 阅读器页面
│   ├── server.js                       # 本地服务/API/LLM 代理
│   ├── css/app.css                     # 页面样式
│   ├── js/                             # 前端模块
│   ├── promts/                         # 快捷提示词模板
│   └── tests/                          # 本地测试
└── scripts/
    ├── chatgpt-exporter-enhanced.js    # ChatGPT Tampermonkey/Userscript 导出适配器
    └── chatgpt-exporter-enhanced.test.js
```

## 快速开始

启动本地阅读器：

```powershell
node "html/server.js"
```

默认访问：

```text
http://localhost:8787
```

如需修改端口：

```powershell
$env:PORT=8899
node "html/server.js"
```

如果提示端口已占用：

```text
端口 8787 已被占用。
```

说明已有服务在运行，可直接访问 `http://localhost:8787`，或换端口启动：

```powershell
$env:PORT=8788
node "html/server.js"
```

## ChatGPT 导出适配器

将 `scripts/chatgpt-exporter-enhanced.js` 安装到 Tampermonkey 等 Userscript 管理器后，打开 `chatgpt.com` 使用页面右下角导出按钮。

主要能力：

- 导出个人空间或团队空间会话。
- 直接生成 JSON 导出包，不做 ZIP 打包。
- 支持阿里云 OSS / 腾讯云 COS 上传。
- 支持云存储连接测试。
- 支持自动备份，默认每日 3 次。
- 自动备份按 `24 / 次数` 分片执行，例如每日 3 次对应 `0-8`、`8-16`、`16-24`。
- 手动备份后，当天同一备份目标不再自动备份。
- 多账号/多 workspace 独立记录备份状态。

云端路径格式：

```text
backup/ai/chatgpt-export/{year}/{month}-{date}-{name}-{num}.ext
```

示例：

```text
backup/ai/chatgpt-export/2026/05-29-chatgpt_personal_backup_user_at_example.com-1.json
```

## ChatVault 本地阅读器

阅读器会扫描：

```text
data/backup/ai/chatgpt-export/**/*.json
```

功能：

- 选择导出文件。
- 搜索并读取历史会话。
- 高仿现代 AI 聊天产品的极简阅读体验，当前视觉参考 GPT-5.5 时代新版 ChatGPT。
- Markdown 渲染，支持代码块、表格、引用、列表等。
- SSE 流式响应会实时渲染 Markdown，代码块、列表、标题会随输出逐步成型。
- 代码块一键复制。
- 所有弹窗和提示均使用应用内拟态 modal/toast，不使用浏览器原生 `alert/dialog`。
- 基于当前会话继续对话，模型接口采用 OpenAI-compatible 协议。
- 用户消息和 AI 回复会写回当前选定 JSON。

## 系统设置

点击右上角 `系统设置`，可配置模型、提示词和云存储。

模型配置填写：

- 接口模式：`SSE 流式` 或 `JSON 一次性`
- Base URL：OpenAI 兼容接口地址，例如 `https://api.openai.com/v1`
- API Key
- Model

点击 `测试配置` 可验证当前模型配置是否可用。

云存储配置填写：

- 云服务商：阿里云 OSS 或腾讯云 COS
- AccessKey ID / AccessKey Secret
- Bucket
- Region
- 自定义 Endpoint（可选）
- 签名有效期（秒）

OSS 和 COS 配置按服务商独立保存，切换云服务商时会加载对应服务商自己的配置。

阅读器展示云端图片时会按该配置为 `cloud_image_url` 生成临时签名 URL；原始导出 JSON 不会被修改。

说明：

- 前端不会直接请求第三方模型。
- 所有模型请求都由 `html/server.js` 代理，避免浏览器 CORS 和密钥暴露问题。
- 本地服务已统一支持 CORS，覆盖 JSON API、提示词 API、静态资源和 SSE。
- 只要第三方模型支持 OpenAI-compatible `/chat/completions`，理论上都可以接入。

## 快捷提示词

快捷提示词存放在：

```text
html/promts/
```

当前内置：

- `summary.md`：一键总结
- `wechat_article.md`：公众号文章编写

新增快捷功能时，只需添加 Markdown 文件：

```text
html/promts/my_prompt.md
```

刷新页面后会自动出现在输入框上方的快捷按钮区域。

快捷提示词执行逻辑：

- 必须先选择一个历史会话。
- 系统会把当前会话上下文与提示词一起发送给模型。
- 模型回复会写回当前选定 JSON。
- 适合做一键总结、公众号文章、复盘、待办提取等基于历史会话的二次处理。

## 测试

运行全部现有测试：

```powershell
node "scripts/chatgpt-exporter-enhanced.test.js"
node "html/tests/server.test.js"
node "html/tests/markdown.test.js"
node "html/tests/modal.test.js"
```

语法检查：

```powershell
node --check "html/server.js"
node --check "html/js/app.js"
node --check "html/js/api.js"
node --check "html/js/chat.js"
node --check "html/js/markdown.js"
node --check "html/js/modal.js"
node --check "html/js/settings.js"
node --check "html/js/state.js"
```

## 常见问题

### 页面没有读取到文件

确认 JSON 文件位于：

```text
data/backup/ai/chatgpt-export/
```

然后重启：

```powershell
node "html/server.js"
```

### AI 测试提示跨域

请通过本地服务访问页面：

```text
http://localhost:8787
```

如果从其他本地地址访问，服务端也已提供 CORS 支持。

### 快捷提示词或 SSE 仍提示跨域

确认当前运行的是最新服务。先关闭旧 Node 进程，再启动：

```powershell
Get-Process node
Stop-Process -Id <PID>
node "html/server.js"
```

也可以直接换端口：

```powershell
$env:PORT=8788
node "html/server.js"
```

### 流式响应 Markdown 没有实时成型

确认 AI 配置中的接口模式为：

```text
SSE 流式
```

如果第三方模型不支持 OpenAI 兼容 SSE，会退化为失败或无增量输出。可切换为 `JSON 一次性` 验证模型是否可用。

### COS 报 SignatureDoesNotMatch

当前 COS 签名已按 XML API 规则实现：

- `SignKey = HMAC-SHA1(SecretKey, KeyTime)` 使用 hex 字符串
- 最终签名继续使用 HMAC-SHA1 hex

如果仍失败，请检查 Bucket、Region、Endpoint、密钥权限和 CORS 配置。

## 注意事项

- 写回功能会修改当前选中的导出 JSON 文件。
- 建议定期保留原始导出文件备份。
- 系统设置会保存到本地 `data/localized/system-settings.json`，用于模型请求和云端图片签名。
