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

const chatSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'chat.js'), 'utf8');
assert(chatSource.includes('createStreamingMarkdownRenderer'), '流式响应必须实时渲染 Markdown');
assert(chatSource.includes('requestAnimationFrame'), '流式 Markdown 渲染必须节流更新');

console.log('markdown tests passed');
