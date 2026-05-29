import { api, streamChat } from './api.js';
import { loadSettings, state } from './state.js';
import { toChatMessages } from './parser.js';

export function renderMessages(messages) {
  const list = document.getElementById('messageList');
  if (!messages.length) {
    list.innerHTML = '<div class="empty-state"><h2>没有可显示的消息</h2><p>该会话可能只包含系统消息。</p></div>';
    return;
  }
  list.innerHTML = messages.map(renderMessage).join('');
  list.scrollTop = list.scrollHeight;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function renderMessage(message) {
  const label = message.role === 'assistant' ? 'A' : 'U';
  return `
    <article class="message-row ${message.role}">
      <div class="avatar">${label}</div>
      <div class="bubble">${escapeHtml(message.content)}</div>
    </article>
  `;
}

function appendLiveMessage(role) {
  const list = document.getElementById('messageList');
  const row = document.createElement('article');
  row.className = `message-row ${role}`;
  row.innerHTML = `<div class="avatar">${role === 'assistant' ? 'A' : 'U'}</div><div class="bubble"></div>`;
  list.appendChild(row);
  list.scrollTop = list.scrollHeight;
  return row.querySelector('.bubble');
}

async function typeText(target, text) {
  for (const char of text) {
    target.textContent += char;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

export async function sendCurrentMessage(userText) {
  if (!state.currentExport || !state.currentConversationPath) throw new Error('请先选择一个会话');
  const settings = loadSettings();
  if (!settings.baseUrl || !settings.apiKey || !settings.model) throw new Error('请先完成 AI 配置');

  const userBubble = appendLiveMessage('user');
  userBubble.textContent = userText;
  const assistantBubble = appendLiveMessage('assistant');

  const payload = {
    baseUrl: settings.baseUrl,
    apiKey: settings.apiKey,
    model: settings.model,
    temperature: settings.temperature,
    messages: toChatMessages(state.messages, userText),
  };

  let assistantText = '';
  if (settings.responseMode === 'json') {
    const result = await api.chatJson(payload);
    assistantText = result.content || '';
    await typeText(assistantBubble, assistantText);
  } else {
    await streamChat(payload, async (delta) => {
      assistantText += delta;
      assistantBubble.textContent += delta;
      document.getElementById('messageList').scrollTop = document.getElementById('messageList').scrollHeight;
    });
  }

  const saved = await api.saveTurn({
    file: state.currentExport,
    path: state.currentConversationPath,
    userText,
    assistantText,
  });
  state.messages = saved.messages;
}
