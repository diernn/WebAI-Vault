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
  bindMediaGallerySwitchers(list);
  bindUserMessageExpanders(list);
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
  const userToggle = message.role === 'user'
    ? '<button class="user-message-toggle" type="button" aria-expanded="false">展开⌄</button>'
    : '';
  return `
    <article class="message-row ${message.role} ${message.role === 'user' ? 'collapsed' : ''}" id="message-${index}" data-nav-text="${escapeAttribute(navText)}">
      <div class="bubble markdown-body">
        ${message.content ? renderMarkdown(message.content, { contentReferences: message.contentReferences || [] }) : ''}
        ${renderMediaItems(message.media || [])}
      </div>
      ${userToggle}
    </article>
  `;
}

function renderMediaItems(mediaItems) {
  if (!mediaItems.length) return '';
  if (mediaItems.length === 1) {
    return `<div class="message-media-grid single">${renderMediaItem(mediaItems[0], 0, 'single')}</div>`;
  }
  const [primary] = mediaItems;
  return `
    <div class="message-media-gallery">
      ${renderMediaItem(primary, 0, 'primary')}
      <div class="message-media-thumbs">
        ${mediaItems.map((item, index) => renderMediaItem(item, index, index === 0 ? 'thumb active' : 'thumb')).join('')}
      </div>
    </div>
  `;
}

function renderMediaItem(item, index, variant = '') {
  const title = `生成图片 ${index + 1}`;
  const size = [item.width, item.height].filter(Boolean).join(' x ');
  const url = item.url && !String(item.url).startsWith('sediment://') && !String(item.url).startsWith('file-service://')
    ? item.url
    : '';
  const preview = url
    ? `<img src="${escapeAttribute(url)}" data-full-src="${escapeAttribute(url)}" alt="${escapeAttribute(title)}" loading="lazy">`
    : `<div class="media-placeholder" aria-label="图片资产指针">
        <span>IMAGE</span>
        <small>${escapeAttribute(size || '本地无图片文件')}</small>
      </div>`;
  return `
    <figure class="media-card ${escapeAttribute(variant)} ${escapeAttribute(item.orientation || '')}">
      ${preview}
    </figure>
  `;
}

function bindMediaGallerySwitchers(root) {
  root.querySelectorAll('.message-media-gallery').forEach(gallery => {
    const primaryImg = gallery.querySelector('.media-card.primary img');
    if (!primaryImg) return;
    const thumbCards = [...gallery.querySelectorAll('.message-media-thumbs .media-card')];
    thumbCards.forEach(card => {
      const thumbImg = card.querySelector('img');
      if (!thumbImg) return;
      card.setAttribute('role', 'button');
      card.setAttribute('tabindex', '0');
      card.setAttribute('aria-label', thumbImg.alt || '切换图片');
      const activate = () => {
        const nextSrc = thumbImg.getAttribute('data-full-src') || thumbImg.getAttribute('src') || '';
        const nextAlt = thumbImg.getAttribute('alt') || '';
        if (!nextSrc) return;
        primaryImg.setAttribute('src', nextSrc);
        primaryImg.setAttribute('data-full-src', nextSrc);
        primaryImg.setAttribute('alt', nextAlt);
        thumbCards.forEach(item => item.classList.remove('active'));
        card.classList.add('active');
      };
      card.addEventListener('click', activate);
      card.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        activate();
      });
    });
  });
}

function bindUserMessageExpanders(root) {
  root.querySelectorAll('.message-row.user').forEach(row => {
    const bubble = row.querySelector('.bubble');
    const toggle = row.querySelector('.user-message-toggle');
    if (!bubble || !toggle) return;
    if (bubble.scrollHeight <= bubble.clientHeight + 1) {
      row.classList.remove('collapsed');
      toggle.hidden = true;
      return;
    }
    toggle.hidden = false;
    toggle.addEventListener('click', () => {
      const expanded = row.classList.toggle('expanded');
      row.classList.toggle('collapsed', !expanded);
      toggle.setAttribute('aria-expanded', String(expanded));
      toggle.textContent = expanded ? '收起⌃' : '展开⌄';
    });
  });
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
  row.innerHTML = role === 'user'
    ? '<div class="bubble markdown-body"></div><button class="user-message-toggle" type="button" aria-expanded="false" hidden>展开⌄</button>'
    : '<div class="bubble markdown-body"></div>';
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
