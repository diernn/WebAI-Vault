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
  const fields = {
    responseMode: document.getElementById('responseMode'),
    baseUrl: document.getElementById('baseUrl'),
    apiKey: document.getElementById('apiKey'),
    model: document.getElementById('model'),
  };

  function fill() {
    const settings = loadSettings();
    Object.entries(fields).forEach(([key, input]) => {
      input.value = settings[key] ?? '';
    });
  }

  openButton.addEventListener('click', () => {
    fill();
    dialog.hidden = false;
    fields.baseUrl.focus();
  });

  closeButton.addEventListener('click', () => {
    dialog.hidden = true;
  });

  dialog.addEventListener('click', (event) => {
    if (event.target === dialog) dialog.hidden = true;
  });

  saveButton.addEventListener('click', (event) => {
    event.preventDefault();
    saveSettings({
      responseMode: fields.responseMode.value,
      baseUrl: fields.baseUrl.value.trim(),
      apiKey: fields.apiKey.value.trim(),
      model: fields.model.value.trim(),
    });
    dialog.hidden = true;
    showToast('AI 配置已保存', 'success');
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

  fill();
}
