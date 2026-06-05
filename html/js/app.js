import { api } from './api.js';
import { loadReaderPosition, saveReaderPosition, state } from './state.js';
import { formatTime, toChatMessages } from './parser.js';
import { initSettingsDialog } from './settings.js';
import { renderMessages, sendCurrentMessage } from './chat.js';
import { showAppModal, showToast } from './modal.js';

const exportSelect = document.getElementById('exportSelect');
const conversationList = document.getElementById('conversationList');
const searchInput = document.getElementById('conversationSearch');
const titleEl = document.getElementById('conversationTitle');
const metaEl = document.getElementById('conversationMeta');
const composerForm = document.getElementById('composerForm');
const promptInput = document.getElementById('promptInput');
const sendButton = document.getElementById('sendButton');
const promptActions = document.getElementById('promptActions');
const messageList = document.getElementById('messageList');
let pendingReaderPosition = loadReaderPosition();
let savePositionTimer = null;

function setMeta(text) {
  metaEl.textContent = text;
}

function renderExportOptions() {
  exportSelect.innerHTML = state.exports.map(file => (
    `<option value="${file.id}">${file.name}</option>`
  )).join('');
}

function renderConversationList() {
  const keyword = searchInput.value.trim().toLowerCase();
  const items = state.conversations.filter(item => {
    if (!keyword) return true;
    return `${item.title} ${item.preview}`.toLowerCase().includes(keyword);
  });
  conversationList.innerHTML = items.map(item => `
    <button class="conversation-item ${item.path === state.currentConversationPath ? 'active' : ''}" data-path="${encodeURIComponent(item.path)}">
      <div class="conversation-title">${escapeHtml(item.title)}</div>
      <div class="conversation-preview">${escapeHtml(item.preview || '无预览')}</div>
    </button>
  `).join('');
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function persistReaderPosition(overrides = {}) {
  saveReaderPosition({
    currentExport: state.currentExport,
    currentConversationPath: state.currentConversationPath,
    messageScrollTop: messageList.scrollTop,
    ...overrides,
  });
}

function scheduleReaderPositionSave() {
  if (!state.currentExport) return;
  if (savePositionTimer) clearTimeout(savePositionTimer);
  savePositionTimer = setTimeout(() => {
    persistReaderPosition();
  }, 150);
}

function restoreReaderPosition(scrollTop) {
  if (!Number.isFinite(Number(scrollTop))) return;
  requestAnimationFrame(() => {
    messageList.scrollTop = Math.max(0, Number(scrollTop || 0));
  });
}

async function loadExports() {
  const result = await api.listExports();
  if (result.sync?.downloaded > 0) {
    showToast(`已同步 ${result.sync.downloaded} 个云端备份`, 'success');
  } else if (result.sync?.ok === false) {
    showToast(`云端同步失败：${result.sync.error}`, 'error');
  }
  state.exports = result.files.sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt));
  renderExportOptions();
  const savedExport = state.exports.find(item => item.id === pendingReaderPosition.currentExport);
  const initialExport = savedExport || state.exports[0];
  if (initialExport) {
    state.currentExport = initialExport.id;
    exportSelect.value = state.currentExport;
    await loadConversations(state.currentExport, { restore: !!savedExport });
  } else {
    titleEl.textContent = '没有找到导出记录';
    setMeta('请先将云端 JSON 备份下载到 data/backup/ai/chatgpt-export。');
  }
}

async function loadConversations(fileId, options = {}) {
  const exportFile = state.exports.find(item => item.id === fileId);
  setMeta(exportFile ? `正在读取 ${exportFile.name}` : '正在读取本地帐号库...');
  state.currentExport = fileId;
  state.currentConversationPath = '';
  state.currentConversation = null;
  const result = await api.listConversations(fileId);
  state.conversations = result.conversations;
  renderConversationList();
  titleEl.textContent = '选择一个历史记录';
  setMeta(exportFile ? `${exportFile.name} · ${state.conversations.length} 个会话` : `已读取 ${state.conversations.length} 个会话`);
  renderMessages([]);
  const shouldRestoreConversation = options.restore && pendingReaderPosition.currentExport === fileId;
  const savedConversation = shouldRestoreConversation
    ? state.conversations.find(item => item.path === pendingReaderPosition.currentConversationPath)
    : null;
  if (savedConversation) {
    await loadConversation(savedConversation.path, { restoreScrollTop: pendingReaderPosition.messageScrollTop });
    return;
  }
  persistReaderPosition({ currentConversationPath: '', messageScrollTop: 0 });
}

async function loadConversation(path, options = {}) {
  const result = await api.loadConversation(state.currentExport, path);
  state.currentConversationPath = path;
  state.currentConversation = result.conversation;
  state.messages = result.messages;
  titleEl.textContent = state.currentConversation.title || '未命名会话';
  setMeta(`${state.messages.length} 条消息 · ${formatTime(state.currentConversation.update_time || state.currentConversation.create_time)}`);
  renderConversationList();
  renderMessages(state.messages);
  if (options.restoreScrollTop !== undefined) {
    restoreReaderPosition(options.restoreScrollTop);
  } else {
    persistReaderPosition({ messageScrollTop: 0 });
  }
}

async function loadPromptActions() {
  const result = await api.listPrompts();
  promptActions.innerHTML = result.prompts.map(prompt => (
    `<button type="button" class="prompt-action" data-id="${prompt.id}">${escapeHtml(prompt.title)}</button>`
  )).join('');
}

exportSelect.addEventListener('change', () => {
  pendingReaderPosition = { currentExport: exportSelect.value, currentConversationPath: '', messageScrollTop: 0 };
  loadConversations(exportSelect.value);
});
searchInput.addEventListener('input', renderConversationList);
conversationList.addEventListener('click', (event) => {
  const button = event.target.closest('.conversation-item');
  if (!button) return;
  loadConversation(decodeURIComponent(button.dataset.path));
});
messageList.addEventListener('scroll', scheduleReaderPositionSave, { passive: true });

promptActions.addEventListener('click', async (event) => {
  const button = event.target.closest('.prompt-action');
  if (!button) return;
  if (!state.currentConversationPath) {
    showAppModal({ title: '请选择会话', message: '快捷提示词需要基于当前选定会话执行。' });
    return;
  }
  button.disabled = true;
  try {
    const result = await api.loadPrompt(button.dataset.id);
    const promptText = result.content.trim();
    const messages = toChatMessages(state.messages);
    messages.push({
      role: 'user',
      content: `${promptText}\n\n请基于上面的当前会话内容执行。`,
    });
    await sendCurrentMessage(promptText, { messages });
  } catch (error) {
    showAppModal({ title: '执行失败', message: error.message, tone: 'error' });
  } finally {
    button.disabled = false;
  }
});

promptInput.addEventListener('input', () => {
  promptInput.style.height = 'auto';
  promptInput.style.height = `${Math.min(promptInput.scrollHeight, 180)}px`;
});

composerForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = promptInput.value.trim();
  if (!text) return;
  promptInput.value = '';
  promptInput.style.height = 'auto';
  sendButton.disabled = true;
  try {
    await sendCurrentMessage(text);
  } catch (error) {
    showAppModal({ title: '发送失败', message: error.message, tone: 'error' });
  } finally {
    sendButton.disabled = false;
  }
});

initSettingsDialog();
function refreshPromptActions() {
  return loadPromptActions().catch(error => {
    promptActions.innerHTML = `<span class="prompt-error">${escapeHtml(error.message)}</span>`;
  });
}

window.addEventListener('PROMPTS_UPDATED', refreshPromptActions);

refreshPromptActions().catch(error => {
  promptActions.innerHTML = `<span class="prompt-error">${escapeHtml(error.message)}</span>`;
});
loadExports().catch(error => {
  titleEl.textContent = '读取失败';
  setMeta(error.message);
});
