const fs = require('fs');
const path = require('path');
const assert = require('assert');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');
const settings = fs.readFileSync(path.join(__dirname, '..', 'js', 'settings.js'), 'utf8');
const modal = fs.readFileSync(path.join(__dirname, '..', 'js', 'modal.js'), 'utf8');

assert(!html.includes('<dialog'), '不能继续使用原生 dialog');
assert(!app.includes('alert('), 'app.js 不能使用原生 alert');
assert(!settings.includes('showModal'), 'settings.js 不能使用原生 showModal');
assert(modal.includes('export function showAppModal'), '必须提供拟态 modal');
assert(modal.includes('export function showToast'), '必须提供拟态 toast');

console.log('modal tests passed');
