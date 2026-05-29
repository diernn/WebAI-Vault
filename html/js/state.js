const SETTINGS_KEY = 'chatgpt-export-reader-settings';

export const state = {
  exports: [],
  conversations: [],
  currentExport: '',
  currentConversationPath: '',
  currentConversation: null,
  messages: [],
};

export function loadSettings() {
  const fallback = {
    responseMode: 'sse',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o-mini',
    temperature: 0.7,
  };
  try {
    return { ...fallback, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}') };
  } catch (_) {
    return fallback;
  }
}

export function saveSettings(settings) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
}
