const fs = require('fs');
const path = require('path');
const assert = require('assert');
const { pathToFileURL } = require('url');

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
assert(chatSource.includes('message-media-gallery'), '多张图片必须按 ChatGPT 风格渲染为主图 + 缩略图组');
assert(chatSource.includes("renderMediaItem(primary, 0, 'primary')"), '多图第一张必须作为主图展示');
assert(
  chatSource.includes('mediaItems.map((item, index) =>') &&
  chatSource.includes("index === 0 ? 'thumb active' : 'thumb'"),
  '右侧缩略图必须包含当前主图在内的全部图片'
);
assert(chatSource.includes('bindMediaGallerySwitchers'), '多图缩略图必须绑定点击切换主图行为');
assert(chatSource.includes('data-full-src'), '缩略图必须保存完整图片地址用于切换主图');
assert(chatSource.includes('bindUserMessageExpanders'), '用户长消息必须绑定展开/收起行为');
assert(chatSource.includes('user-message-toggle'), '用户长消息必须提供展开/收起按钮');
assert(!chatSource.includes('<figcaption>'), '图片渲染不应展示尺寸、大小、gen_id 等本地调试元信息');

const cssSource = fs.readFileSync(path.join(__dirname, '..', 'css', 'app.css'), 'utf8');
assert(cssSource.includes('.message-media-gallery .media-card.primary'), '多图主图必须有独立样式');
assert(cssSource.includes('.message-media-thumbs'), '多图缩略图列必须有独立样式');
assert(cssSource.includes('.markdown-body h5') && cssSource.includes('.markdown-body h6'), 'Markdown h5/h6 也必须有标题样式');
assert(cssSource.includes('.message-media-thumbs .media-card.active'), '当前主图对应缩略图必须有 active 状态');
assert(cssSource.includes('--user-bubble-max-height'), '用户侧对话必须设置默认最大展示高度');
assert(cssSource.includes('.message-row.user.collapsed .bubble'), '用户长消息默认必须折叠');
assert(cssSource.includes('.message-row.user.expanded .bubble'), '用户长消息必须支持展开后完整展示');
assert(!cssSource.includes('aspect-ratio: 16 / 9'), '图片展示不能强制 16:9 裁切，应保留原始比例');
assert(!cssSource.includes('object-fit: cover'), '图片和缩略图都不能裁切，必须按原始比例等比缩放');

async function runRenderAssertions() {
  const { renderMarkdown } = await import(pathToFileURL(path.join(__dirname, '..', 'js', 'markdown.js')).href);
  assert(renderMarkdown('##1.目标别设太狠').includes('<h2>1.目标别设太狠</h2>'), '标题标记后没有空格时也必须渲染为 h2');
  assert(renderMarkdown('  ### 细节').includes('<h3>细节</h3>'), '标题前有少量缩进时也必须渲染为 heading');
  assert(renderMarkdown('+ 条目').includes('<ul><li>条目</li></ul>'), '+ 无序列表必须渲染为 ul');
  assert(renderMarkdown('1、第一条').includes('<ol><li>第一条</li></ol>'), '中文顿号有序列表必须渲染为 ol');
}

const serverSource = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
assert(serverSource.includes('contentReferences'), '服务端必须从 ChatGPT 消息 metadata.content_references 提取引用元数据');
assert(serverSource.includes('extractMediaItems'), '服务端必须从 image_asset_pointer 提取生图资产元数据');

runRenderAssertions()
  .then(() => console.log('markdown tests passed'))
  .catch(error => {
    console.error(error);
    process.exit(1);
  });
