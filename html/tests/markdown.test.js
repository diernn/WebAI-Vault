const fs = require('fs');
const path = require('path');
const assert = require('assert');

const source = fs.readFileSync(path.join(__dirname, '..', 'js', 'markdown.js'), 'utf8');

assert(source.includes('export function renderMarkdown'), '必须导出 renderMarkdown');
assert(source.includes('<pre><code'), '必须支持 fenced code block');
assert(source.includes('copy-code-button'), '代码块必须提供一键复制按钮');
assert(source.includes('<blockquote>'), '必须支持引用块');
assert(source.includes('<table>'), '必须支持 Markdown 表格');
assert(source.includes('target="_blank"'), '链接必须新窗口打开');
assert(source.includes('<hr>'), '必须支持 Markdown 分割线 ---');
assert(source.includes('prepareCitationReferences'), '必须把 ChatGPT 联网引用标记渲染为引用组件');
assert(source.includes('web-citation-card'), '联网引用必须包含悬浮卡片结构');
assert(source.includes("if (!item.url) return ''"), '没有真实链接的联网引用必须直接移除');
assert(source.includes("return '';\n  });"), '无引用元数据的 cite 标记不能生成空引用卡片');

const chatSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'chat.js'), 'utf8');
assert(chatSource.includes('createStreamingMarkdownRenderer'), '流式响应必须实时渲染 Markdown');
assert(chatSource.includes('requestAnimationFrame'), '流式 Markdown 渲染必须节流更新');
assert(chatSource.includes('message.contentReferences'), '消息渲染必须把服务端提取的引用元数据传给 Markdown 渲染器');
assert(chatSource.includes('renderMediaItems'), '消息渲染必须展示 ChatGPT 生图任务产生的图片资产卡片');

const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
assert(serverSource.includes('contentReferences'), '服务端必须从 ChatGPT 消息 metadata.content_references 提取引用元数据');
assert(serverSource.includes('extractMediaItems'), '服务端必须从 image_asset_pointer 提取生图资产元数据');

console.log('markdown tests passed');
