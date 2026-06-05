import { loadSettings, saveSettings } from './state.js';
import { api } from './api.js';
import { showToast } from './modal.js';

export function initSettingsDialog() {
  const dialog = document.getElementById('settingsDialog');
  const openButton = document.getElementById('settingsButton');
  const closeButton = document.getElementById('closeSettings');
  const saveButton = document.getElementById('saveSettings');
  const testButton = document.getElementById('testSettings');
  const statusEl = document.getElementById('settingsStatus');
  const cloudStatus = document.getElementById('cloudStatus');
  const saveCloudButton = document.getElementById('saveCloudSettings');
  const promptSelect = document.getElementById('promptSelect');
  const promptEditor = document.getElementById('promptEditor');
  const promptStatus = document.getElementById('promptStatus');
  const savePromptButton = document.getElementById('savePrompt');
  const tabs = [...document.querySelectorAll('.settings-tab')];
  const panels = [...document.querySelectorAll('.settings-tab-panel')];
  const fields = {
    responseMode: document.getElementById('responseMode'),
    baseUrl: document.getElementById('baseUrl'),
    apiKey: document.getElementById('apiKey'),
    model: document.getElementById('model'),
  };
  const cloudFields = {
    enabled: document.getElementById('cloudEnabled'),
    provider: document.getElementById('cloudProvider'),
    accessKeyId: document.getElementById('cloudAccessKeyId'),
    accessKeySecret: document.getElementById('cloudAccessKeySecret'),
    bucket: document.getElementById('cloudBucket'),
    region: document.getElementById('cloudRegion'),
    endpoint: document.getElementById('cloudEndpoint'),
    signedUrlExpires: document.getElementById('cloudSignedUrlExpires'),
  };
  let activeCloudProvider = 'oss';

  function emptyCloudConfig() {
    return {
      enabled: false,
      accessKeyId: '',
      accessKeySecret: '',
      bucket: '',
      region: '',
      endpoint: '',
      signedUrlExpires: 3600,
    };
  }

  function normalizeCloudStorage(storage = {}) {
    const activeProvider = (storage.activeProvider || storage.provider) === 'cos' ? 'cos' : 'oss';
    const configs = storage.configs || {};
    const legacyProvider = storage.provider === 'cos' ? 'cos' : 'oss';
    const legacyConfig = storage.accessKeyId || storage.accessKeySecret || storage.bucket
      ? {
        enabled: storage.enabled,
        accessKeyId: storage.accessKeyId,
        accessKeySecret: storage.accessKeySecret,
        bucket: storage.bucket,
        region: storage.region,
        endpoint: storage.endpoint,
        signedUrlExpires: storage.signedUrlExpires,
      }
      : null;
    return {
      provider: activeProvider,
      activeProvider,
      configs: {
        oss: { ...emptyCloudConfig(), ...(configs.oss || (legacyProvider === 'oss' ? legacyConfig : null) || {}) },
        cos: { ...emptyCloudConfig(), ...(configs.cos || (legacyProvider === 'cos' ? legacyConfig : null) || {}) },
      },
    };
  }

  async function loadSystemSettings() {
    try {
      const remote = await api.loadSystemSettings();
      saveSettings(remote);
      return { ...loadSettings(), ...remote };
    } catch (_) {
      return loadSettings();
    }
  }

  function fill(settings = loadSettings()) {
    Object.entries(fields).forEach(([key, input]) => {
      input.value = settings[key] ?? '';
    });
    fillCloudProvider(normalizeCloudStorage(settings.cloudStorage));
  }

  function fillCloudProvider(storage, provider = storage.activeProvider) {
    const normalized = normalizeCloudStorage(storage);
    const selected = provider === 'cos' ? 'cos' : 'oss';
    const cloud = normalized.configs[selected] || emptyCloudConfig();
    activeCloudProvider = selected;
    cloudFields.provider.value = selected;
    cloudFields.enabled.checked = !!cloud.enabled;
    cloudFields.accessKeyId.value = cloud.accessKeyId || '';
    cloudFields.accessKeySecret.value = cloud.accessKeySecret || '';
    cloudFields.bucket.value = cloud.bucket || '';
    cloudFields.region.value = cloud.region || '';
    cloudFields.endpoint.value = cloud.endpoint || '';
    cloudFields.signedUrlExpires.value = Number(cloud.signedUrlExpires || 3600);
  }

  function readModelSettings() {
    return {
      responseMode: fields.responseMode.value,
      baseUrl: fields.baseUrl.value.trim(),
      apiKey: fields.apiKey.value.trim(),
      model: fields.model.value.trim(),
    };
  }

  function readCloudSettings(provider = activeCloudProvider) {
    const currentProvider = provider === 'cos' ? 'cos' : 'oss';
    const storage = normalizeCloudStorage(loadSettings().cloudStorage);
    storage.activeProvider = currentProvider;
    storage.provider = currentProvider;
    storage.configs[currentProvider] = {
      enabled: cloudFields.enabled.checked,
      accessKeyId: cloudFields.accessKeyId.value.trim(),
      accessKeySecret: cloudFields.accessKeySecret.value.trim(),
      bucket: cloudFields.bucket.value.trim(),
      region: cloudFields.region.value.trim(),
      endpoint: cloudFields.endpoint.value.trim(),
      signedUrlExpires: Math.max(60, Number(cloudFields.signedUrlExpires.value || 3600)),
    };
    return storage;
  }

  async function persistSettings(partial) {
    const next = { ...loadSettings(), ...partial };
    saveSettings(next);
    const saved = await api.saveSystemSettings(next);
    saveSettings(saved);
    return saved;
  }

  function switchTab(tabName) {
    tabs.forEach(tab => tab.classList.toggle('active', tab.dataset.tab === tabName));
    panels.forEach(panel => panel.classList.toggle('active', panel.dataset.panel === tabName));
  }

  async function loadPromptList() {
    const result = await api.listPrompts();
    promptSelect.innerHTML = result.prompts.map(prompt => (
      `<option value="${prompt.id}">${prompt.title}</option>`
    )).join('');
    if (result.prompts[0]) await loadSelectedPrompt();
  }

  async function loadSelectedPrompt() {
    if (!promptSelect.value) {
      promptEditor.value = '';
      return;
    }
    promptStatus.textContent = '读取中...';
    const result = await api.loadPrompt(promptSelect.value);
    promptEditor.value = result.content;
    promptStatus.textContent = '';
  }

  openButton.addEventListener('click', () => {
    fill();
    dialog.hidden = false;
    fields.baseUrl.focus();
    loadSystemSettings().then(fill).catch(() => {});
    loadPromptList().catch(error => {
      promptStatus.textContent = `提示词读取失败：${error.message}`;
    });
  });

  closeButton.addEventListener('click', () => {
    dialog.hidden = true;
  });

  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.hidden = true;
  });

  tabs.forEach(tab => {
    tab.addEventListener('click', () => switchTab(tab.dataset.tab));
  });

  promptSelect.addEventListener('change', () => {
    loadSelectedPrompt().catch(error => {
      promptStatus.textContent = `读取失败：${error.message}`;
    });
  });

  cloudFields.provider.addEventListener('change', () => {
    const selected = cloudFields.provider.value === 'cos' ? 'cos' : 'oss';
    const storage = readCloudSettings(activeCloudProvider);
    storage.activeProvider = selected;
    storage.provider = selected;
    const nextSettings = { ...loadSettings(), cloudStorage: storage };
    saveSettings(nextSettings);
    fillCloudProvider(storage, selected);
    cloudStatus.textContent = selected === 'cos' ? '已切换到腾讯云 COS 配置' : '已切换到阿里云 OSS 配置';
  });

  saveButton.addEventListener('click', async (event) => {
    event.preventDefault();
    statusEl.textContent = '保存中...';
    try {
      await persistSettings({ ...readModelSettings(), cloudStorage: readCloudSettings() });
      statusEl.textContent = '已保存';
      dialog.hidden = true;
      showToast('系统设置已保存', 'success');
    } catch (error) {
      statusEl.textContent = `保存失败：${error.message}`;
      showToast(`保存失败：${error.message}`, 'error');
    }
  });

  saveCloudButton.addEventListener('click', async (event) => {
    event.preventDefault();
    cloudStatus.textContent = '保存中...';
    try {
      await persistSettings({ ...readModelSettings(), cloudStorage: readCloudSettings() });
      cloudStatus.textContent = '已保存，刷新会话后签名 URL 生效';
      showToast('云存储配置已保存', 'success');
    } catch (error) {
      cloudStatus.textContent = `保存失败：${error.message}`;
      showToast(`保存失败：${error.message}`, 'error');
    }
  });

  testButton.addEventListener('click', async (event) => {
    event.preventDefault();
    statusEl.textContent = '测试中...';
    try {
      const result = await api.testAi({
        baseUrl: fields.baseUrl.value.trim(),
        apiKey: fields.apiKey.value.trim(),
        model: fields.model.value.trim(),
      });
      statusEl.textContent = result.ok ? '连接正常' : '测试失败';
      if (result.ok) showToast('AI 配置连接正常', 'success');
    } catch (error) {
      statusEl.textContent = `测试失败：${error.message}`;
      showToast(`测试失败：${error.message}`, 'error');
    }
  });

  savePromptButton.addEventListener('click', async (event) => {
    event.preventDefault();
    if (!promptSelect.value) return;
    promptStatus.textContent = '保存中...';
    try {
      await api.savePrompt({
        id: promptSelect.value,
        content: promptEditor.value,
      });
      promptStatus.textContent = '已保存';
      showToast('提示词已保存', 'success');
      window.dispatchEvent(new CustomEvent('PROMPTS_UPDATED'));
    } catch (error) {
      promptStatus.textContent = `保存失败：${error.message}`;
      showToast(`保存失败：${error.message}`, 'error');
    }
  });

  fill();
  loadSystemSettings().then(fill).catch(() => {});
}
