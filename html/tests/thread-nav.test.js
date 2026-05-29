const fs = require('fs');
const path = require('path');
const assert = require('assert');

const chatSource = fs.readFileSync(path.join(__dirname, '..', 'js', 'chat.js'), 'utf8');
const cssSource = fs.readFileSync(path.join(__dirname, '..', 'css', 'app.css'), 'utf8');

assert(chatSource.includes('renderThreadNavigator'), '必须渲染右侧快捷导航');
assert(chatSource.includes('data-nav-text'), '用户消息必须提供导航摘要');
assert(chatSource.includes('scrollIntoView'), '快捷导航必须支持点击跳转');
assert(cssSource.includes('.thread-nav'), '必须提供快捷导航样式');
assert(cssSource.includes('.thread-nav-panel'), '必须提供悬浮展开面板样式');

console.log('thread nav tests passed');
