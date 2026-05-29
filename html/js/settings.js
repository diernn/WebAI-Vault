import { loadSettings, saveSettings } from './state.js';

export function initSettingsDialog() {
  const dialog = document.getElementById('settingsDialog');
  const openButton = document.getElementById('settingsButton');
  const saveButton = document.getElementById('saveSettings');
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
    dialog.showModal();
  });

  saveButton.addEventListener('click', (event) => {
    event.preventDefault();
    saveSettings({
      responseMode: fields.responseMode.value,
      baseUrl: fields.baseUrl.value.trim(),
      apiKey: fields.apiKey.value.trim(),
      model: fields.model.value.trim(),
    });
    dialog.close();
  });

  fill();
}
