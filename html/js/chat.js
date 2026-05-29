import { api, streamChat } from './api.js';
import { loadSettings, state } from './state.js';
import { toChatMessages } from './parser.js';
import { renderMarkdown } from './markdown.js';

export function renderMessages(messages) {
  const list = document.getElementById('messageList');
  if (!messages.length) {
    list.innerHTML = '<div class="empty-state"><h2>没有可显示的消息</h2><p>该会话可能只包含系统消息。</p></div>';
    return;
  }
  list.innerHTML = messages.map(renderMessage).join('');
  bindCodeCopyButtons(list);
  list.scrollTop = list.scrollHeight;
}

function renderMessage(message) {
  return `
    <article class="message-row ${message.role}">
      <div class="bubble markdown-body">${renderMarkdown(message.content)}</div>
    </article>
  `;
}

function appendLiveMessage(role) {
  const list = document.getElementById('messageList');
  const row = document.createElement('article');
  row.className = `message-row ${role}`;
  row.innerHTML = '<div class="bubble markdown-body"></div>';
  list.appendChild(row);
  list.scrollTop = list.scrollHeight;
  return row.querySelector('.bubble');
}

function bindCodeCopyButtons(root) {
  root.querySelectorAll('.copy-code-button').forEach(button => {
    button.addEventListener('click', async () => {
      const code = button.closest('.code-block')?.querySelector('code')?.textContent || '';
      if (!code) return;
      await navigator.clipboard.writeText(code);
      const oldText = button.textContent;
      button.classList.add('copied');
      button.textContent = '已复制';
      setTimeout(() => {
        button.textContent = oldText;
        button.classList.remove('copied');
      }, 1200);
    });
  });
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
