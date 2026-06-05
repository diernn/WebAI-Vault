const fs = require('fs');
const path = require('path');
const assert = require('assert');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');
const api = fs.readFileSync(path.join(__dirname, '..', 'js', 'api.js'), 'utf8');
const settings = fs.readFileSync(path.join(__dirname, '..', 'js', 'settings.js'), 'utf8');
const state = fs.readFileSync(path.join(__dirname, '..', 'js', 'state.js'), 'utf8');
const modal = fs.readFileSync(path.join(__dirname, '..', 'js', 'modal.js'), 'utf8');

assert(!html.includes('<dialog'), '不能继续使用原生 dialog');
assert(!app.includes('alert('), 'app.js 不能使用原生 alert');
assert(!settings.includes('showModal'), 'settings.js 不能使用原生 showModal');
assert(html.includes('系统设置'), '设置入口必须显示为系统设置');
assert(html.includes('云存储配置'), '系统设置必须包含云存储配置 tab');
assert(html.includes('cloudProvider') && html.includes('cloudAccessKeySecret'), '云存储配置必须包含 OSS/COS provider 和密钥字段');
assert(settings.includes('loadSystemSettings') && settings.includes('saveSystemSettings'), '系统设置必须通过服务端 API 持久化');
assert(settings.includes('activeCloudProvider') && settings.includes('configs.oss') && settings.includes('configs.cos'), 'OSS/COS 云存储配置必须按供应商独立保存并随切换加载');
assert(state.includes('READER_POSITION_KEY'), '本地阅读器必须持久化上次阅读位置');
assert(state.includes('loadReaderPosition') && state.includes('saveReaderPosition'), '必须提供阅读位置读取和保存函数');
assert(app.includes('loadReaderPosition') && app.includes('saveReaderPosition'), 'app.js 必须使用阅读位置记忆');
assert(app.includes('restoreReaderPosition'), '刷新后必须尝试恢复上次帐号、会话和滚动位置');
assert(app.includes('messageScrollTop'), '阅读位置必须记录消息滚动位置');
assert(app.includes('messageList.addEventListener(\'scroll\''), '滚动阅读时必须持续保存阅读位置');
assert(app.includes('result.sync?.downloaded') && app.includes('云端同步失败'), '读取帐号列表时必须展示云端自动同步结果');
assert(api.includes('syncCloudExports') && api.includes('/api/cloud-sync'), '前端 API 必须提供手动云端同步封装');
assert(modal.includes('export function showAppModal'), '必须提供拟态 modal');
assert(modal.includes('export function showToast'), '必须提供拟态 toast');

console.log('modal tests passed');
