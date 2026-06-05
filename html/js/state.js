const SETTINGS_KEY = 'chatgpt-export-reader-settings';
const READER_POSITION_KEY = 'chatgpt-export-reader-position';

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
    cloudStorage: {
      provider: 'oss',
      activeProvider: 'oss',
      configs: {
        oss: {
          enabled: false,
          accessKeyId: '',
          accessKeySecret: '',
          bucket: '',
          region: '',
          endpoint: '',
          signedUrlExpires: 3600,
        },
        cos: {
          enabled: false,
          accessKeyId: '',
          accessKeySecret: '',
          bucket: '',
          region: '',
          endpoint: '',
          signedUrlExpires: 3600,
        },
      },
    },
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

export function loadReaderPosition() {
  try {
    const saved = JSON.parse(localStorage.getItem(READER_POSITION_KEY) || '{}');
    return {
      currentExport: saved.currentExport || '',
      currentConversationPath: saved.currentConversationPath || '',
      messageScrollTop: Number(saved.messageScrollTop || 0),
      savedAt: saved.savedAt || '',
    };
  } catch (_) {
    return { currentExport: '', currentConversationPath: '', messageScrollTop: 0, savedAt: '' };
  }
}

export function saveReaderPosition(position) {
  localStorage.setItem(READER_POSITION_KEY, JSON.stringify({
    currentExport: position.currentExport || '',
    currentConversationPath: position.currentConversationPath || '',
    messageScrollTop: Math.max(0, Number(position.messageScrollTop || 0)),
    savedAt: new Date().toISOString(),
  }));
}
