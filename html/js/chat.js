import { api, streamChat } from './api.js';
import { loadSettings, state } from './state.js';
import { toChatMessages } from './parser.js';
import { renderMarkdown } from './markdown.js';

export function renderMessages(messages) {
  const list = document.getElementById('messageList');
  if (!messages.length) {
    list.innerHTML = '<div class="empty-state"><h2>没有可显示的消息</h2><p>该会话可能只包含系统消息。</p></div>';
    renderThreadNavigator(list);
    return;
  }
  list.innerHTML = messages.map((message, index) => renderMessage(message, index)).join('');
  bindCodeCopyButtons(list);
  renderThreadNavigator(list);
  list.scrollTop = list.scrollHeight;
}

function summarizeForNav(content) {
  return String(content || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 28);
}

function renderMessage(message, index) {
  const navText = message.role === 'user' ? summarizeForNav(message.content) : '';
  return `
    <article class="message-row ${message.role}" id="message-${index}" data-nav-text="${escapeAttribute(navText)}">
      <div class="bubble markdown-body">
        ${message.content ? renderMarkdown(message.content, { contentReferences: message.contentReferences || [] }) : ''}
        ${renderMediaItems(message.media || [])}
      </div>
    </article>
  `;
}

function renderMediaItems(mediaItems) {
  if (!mediaItems.length) return '';
  return `<div class="message-media-grid">${mediaItems.map((item, index) => renderMediaItem(item, index)).join('')}</div>`;
}

function renderMediaItem(item, index) {
  const title = `生成图片 ${index + 1}`;
  const size = [item.width, item.height].filter(Boolean).join(' x ');
  const bytes = item.sizeBytes ? `${(Number(item.sizeBytes) / 1024 / 1024).toFixed(2)} MB` : '';
  const meta = [size, bytes, item.orientation].filter(Boolean).join(' · ');
  const url = item.url && !String(item.url).startsWith('sediment://') && !String(item.url).startsWith('file-service://')
    ? item.url
    : '';
  const preview = url
    ? `<img src="${escapeAttribute(url)}" alt="${escapeAttribute(title)}" loading="lazy">`
    : `<div class="media-placeholder" aria-label="图片资产指针">
        <span>IMAGE</span>
        <small>${escapeAttribute(size || '本地无图片文件')}</small>
      </div>`;
  return `
    <figure class="media-card">
      ${preview}
      <figcaption>
        <!--<strong>${escapeAttribute(title)}</strong>-->
        ${meta ? `<span>${escapeAttribute(meta)}</span>` : ''}
        ${item.genId ? `<code>gen_id: ${escapeAttribute(item.genId)}</code>` : ''}
        ${item.assetPointer ? `<!-- <code>${escapeAttribute(item.assetPointer)}</code> -->` : ''}
      </figcaption>
    </figure>
  `;
}

function escapeAttribute(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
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

function renderThreadNavigator(list) {
  document.querySelector('.thread-nav')?.remove();
  const userRows = [...list.querySelectorAll('.message-row.user[data-nav-text]')]
    .filter(row => row.dataset.navText);
  if (userRows.length < 2) return;

  const nav = document.createElement('nav');
  nav.className = 'thread-nav';
  nav.setAttribute('aria-label', '对话快捷导航');
  nav.innerHTML = `
    <div class="thread-nav-rail">
      ${userRows.map((row, index) => `<button class="thread-nav-tick ${index === 0 ? 'active' : ''}" type="button" data-index="${index}" data-target="${row.id}" aria-label="${escapeAttribute(row.dataset.navText)}"></button>`).join('')}
    </div>
    <div class="thread-nav-panel">
      ${userRows.map((row, index) => `
        <button class="thread-nav-item ${index === 0 ? 'active' : ''}" type="button" data-index="${index}" data-target="${row.id}">
          <span>${escapeAttribute(row.dataset.navText)}</span>
          <i></i>
        </button>
      `).join('')}
    </div>
  `;
  nav.addEventListener('click', event => {
    const button = event.target.closest('[data-target]');
    if (!button) return;
    const target = document.getElementById(button.dataset.target);
    if (target) {
      lockThreadNavActive(nav, Number(button.dataset.index));
      scrollMessageToTop(list, target);
    }
  });
  bindThreadNavScrollSync(nav, list);
  document.body.appendChild(nav);
}

function setThreadNavActive(nav, activeIndex) {
  nav.querySelectorAll('[data-index]').forEach(item => {
    item.classList.toggle('active', Number(item.dataset.index) === activeIndex);
  });
}

function lockThreadNavActive(nav, activeIndex) {
  if (nav._activeLockTimer) clearTimeout(nav._activeLockTimer);
  nav.dataset.lockedIndex = String(activeIndex);
  setThreadNavActive(nav, activeIndex);
  nav._activeLockTimer = setTimeout(() => {
    delete nav.dataset.lockedIndex;
  }, 900);
}

function updateThreadNavActiveOnScroll(nav, list) {
  if (nav.dataset.lockedIndex !== undefined) {
    setThreadNavActive(nav, Number(nav.dataset.lockedIndex));
    return;
  }
  const userRows = [...list.querySelectorAll('.message-row.user[data-nav-text]')];
  const anchorTop = list.scrollHeight > list.clientHeight + 1
    ? list.getBoundingClientRect().top + 16
    : 16;
  let activeIndex = 0;
  let bestDistance = Number.POSITIVE_INFINITY;
  userRows.forEach((row, index) => {
    const distance = Math.abs(row.getBoundingClientRect().top - anchorTop);
    if (distance < bestDistance) {
      bestDistance = distance;
      activeIndex = index;
    }
  });
  setThreadNavActive(nav, activeIndex);
}

function bindThreadNavScrollSync(nav, list) {
  let pending = false;
  const sync = () => {
    if (pending) return;
    pending = true;
    requestAnimationFrame(() => {
      pending = false;
      updateThreadNavActiveOnScroll(nav, list);
    });
  };
  list.addEventListener('scroll', sync, { passive: true });
  window.addEventListener('scroll', sync, { passive: true });
}

function scrollMessageToTop(list, target) {
  const topPadding = 12;
  if (list.scrollHeight > list.clientHeight + 1) {
    const listRect = list.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const nextTop = list.scrollTop + targetRect.top - listRect.top - topPadding;
    list.scrollTo({ top: Math.max(0, nextTop), behavior: 'smooth' });
    return;
  }

  const pageTop = target.getBoundingClientRect().top + window.scrollY - topPadding;
  window.scrollTo({ top: Math.max(0, pageTop), behavior: 'smooth' });
}

function createStreamingMarkdownRenderer(target) {
  let latestText = '';
  let pending = false;

  const render = () => {
    pending = false;
    target.innerHTML = renderMarkdown(latestText);
    bindCodeCopyButtons(target);
    document.getElementById('messageList').scrollTop = document.getElementById('messageList').scrollHeight;
  };

  return {
    update(text) {
      latestText = text;
      if (pending) return;
      pending = true;
      requestAnimationFrame(render);
    },
    flush(text = latestText) {
      latestText = text;
      render();
    },
  };
}

async function typeText(target, text) {
  const renderer = createStreamingMarkdownRenderer(target);
  let current = '';
  for (const char of text) {
    current += char;
    renderer.update(current);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  renderer.flush(current);
}

export async function sendCurrentMessage(userText, options = {}) {
  if (!state.currentExport || !state.currentConversationPath) throw new Error('请先选择一个会话');
  const settings = loadSettings();
  if (!settings.baseUrl || !settings.apiKey || !settings.model) throw new Error('请先完成 AI 配置');

  const userBubble = appendLiveMessage('user');
  userBubble.innerHTML = renderMarkdown(userText);
  const assistantBubble = appendLiveMessage('assistant');
  const streamingRenderer = createStreamingMarkdownRenderer(assistantBubble);

  const payload = {
    baseUrl: settings.baseUrl,
    apiKey: settings.apiKey,
    model: settings.model,
    messages: options.messages || toChatMessages(state.messages, userText),
  };

  let assistantText = '';
  if (settings.responseMode === 'json') {
    const result = await api.chatJson(payload);
    assistantText = result.content || '';
    await typeText(assistantBubble, assistantText);
  } else {
    await streamChat(payload, async (delta) => {
      assistantText += delta;
      streamingRenderer.update(assistantText);
    });
    streamingRenderer.flush(assistantText);
  }

  const saved = await api.saveTurn({
    file: state.currentExport,
    path: state.currentConversationPath,
    userText,
    assistantText,
  });
  state.messages = saved.messages;
}
