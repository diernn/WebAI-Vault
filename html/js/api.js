export async function requestJson(url, options = {}) {
  const response = await fetch(url, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `HTTP ${response.status}`);
  return data;
}

export const api = {
  listExports: () => requestJson('/api/exports'),
  syncCloudExports: () => requestJson('/api/cloud-sync', { method: 'POST' }),
  listConversations: (file) => requestJson(`/api/conversations?file=${encodeURIComponent(file)}`),
  loadConversation: (file, path) => requestJson(`/api/conversation?file=${encodeURIComponent(file)}&path=${encodeURIComponent(path)}`),
  saveTurn: (payload) => requestJson('/api/save-turn', {
    method: 'POST',
    body: JSON.stringify(payload),
  }),
  listPrompts: () => requestJson('/api/prompts'),
  loadPrompt: (id) => requestJson(`/api/prompt?id=${encodeURIComponent(id)}`),
  savePrompt: (payload) => requestJson('/api/save-prompt', {
    method: 'POST',
    body: JSON.stringify(payload),
  }),
  loadSystemSettings: () => requestJson('/api/system-settings'),
  saveSystemSettings: (payload) => requestJson('/api/system-settings', {
    method: 'POST',
    body: JSON.stringify(payload),
  }),
  testAi: (payload) => requestJson('/api/test-ai', {
    method: 'POST',
    body: JSON.stringify(payload),
  }),
  chatJson: (payload) => requestJson('/api/chat-json', {
    method: 'POST',
    body: JSON.stringify(payload),
  }),
};

export async function streamChat(payload, onDelta) {
  const response = await fetch('/api/chat-sse', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const events = buffer.split('\n\n');
    buffer = events.pop() || '';
    for (const event of events) {
      const line = event.split('\n').find(item => item.startsWith('data:'));
      if (!line) continue;
      const data = JSON.parse(line.slice(5).trim());
      if (data.delta) onDelta(data.delta);
    }
  }
}
