const fs = require('fs');
const path = require('path');
const assert = require('assert');

const chatSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'chat.js'), 'utf8');
const cssSource = fs.readFileSync(path.join(__dirname, '..', 'css', 'app.css'), 'utf8');

assert(chatSource.includes('renderThreadNavigator'), '必须渲染右侧快捷导航');
assert(chatSource.includes('data-nav-text'), '用户消息必须提供导航摘要');
assert(chatSource.includes('scrollMessageToTop'), '快捷导航必须按消息滚动容器定位');
assert(chatSource.includes('list.scrollTop'), '快捷导航必须设置消息容器 scrollTop');
assert(chatSource.includes('window.scrollTo'), '消息容器不可滚动时必须回退到页面滚动');
assert(chatSource.includes('setThreadNavActive'), '点击导航后必须同步 active 状态');
assert(chatSource.includes('updateThreadNavActiveOnScroll'), '滚动时必须自动同步 active 状态');
assert(chatSource.includes('lockThreadNavActive'), '点击导航后必须短暂锁定 active，避免滚动同步回弹');
assert(chatSource.includes("item.url && !String(item.url).startsWith('sediment://')"), '生成图片必须允许 /api/export-asset 相对地址渲染');
assert(chatSource.includes('!String(item.url).startsWith(\'file-service://\')'), '生成图片必须允许 http(s) 云端图片地址渲染');
assert(cssSource.includes('.thread-nav'), '必须提供快捷导航样式');
assert(cssSource.includes('.thread-nav-panel'), '必须提供悬浮展开面板样式');

console.log('thread nav tests passed');
