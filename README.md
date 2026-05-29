# AI Exporter

本项目包含两部分：

- `scripts/chatgpt-exporter-enhanced.js`：ChatGPT 网页端导出脚本，支持本地 JSON 导出、OSS/COS 云存储上传、自动备份。
- `html/`：本地 ChatGPT 导出阅读器，支持读取导出 JSON、浏览历史会话、继续对话、AI 配置测试、快捷提示词。

## 目录结构

```text
.
├── data/backup/ai/chatgpt-export/      # ChatGPT 导出 JSON 保存目录
├── html/
│   ├── index.html                      # 阅读器页面
│   ├── server.js                       # 本地服务/API/LLM 代理
│   ├── css/app.css                     # 页面样式
│   ├── js/                             # 前端模块
│   ├── promts/                         # 快捷提示词模板
│   └── tests/                          # 本地测试
└── scripts/
    ├── chatgpt-exporter-enhanced.js    # Tampermonkey/Userscript 导出脚本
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

## 导出脚本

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

## 本地阅读器

阅读器会扫描：

```text
data/backup/ai/chatgpt-export/**/*.json
```

功能：

- 选择导出文件。
- 搜索并读取历史会话。
- 高仿新版 ChatGPT 页面风格。
- Markdown 渲染，支持代码块、表格、引用、列表等。
- 代码块一键复制。
- 基于当前会话继续对话。
- 用户消息和 AI 回复会写回当前选定 JSON。

## AI 配置

点击右上角 `AI 配置`，填写：

- 接口模式：`SSE 流式` 或 `JSON 一次性`
- Base URL：OpenAI 兼容接口地址，例如 `https://api.openai.com/v1`
- API Key
- Model

点击 `测试配置` 可验证当前模型配置是否可用。

说明：

- 前端不会直接请求第三方模型。
- 所有模型请求都由 `html/server.js` 代理，避免浏览器 CORS 和密钥暴露问题。
- 本地服务已支持 CORS，允许从不同本地来源访问 API。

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

### COS 报 SignatureDoesNotMatch

当前 COS 签名已按 XML API 规则实现：

- `SignKey = HMAC-SHA1(SecretKey, KeyTime)` 使用 hex 字符串
- 最终签名继续使用 HMAC-SHA1 hex

如果仍失败，请检查 Bucket、Region、Endpoint、密钥权限和 CORS 配置。

## 注意事项

- 写回功能会修改当前选中的导出 JSON 文件。
- 建议定期保留原始导出文件备份。
- API Key 仅保存在当前浏览器 `localStorage`，模型请求由本地服务代理发出。
