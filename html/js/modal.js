export function showAppModal({ title, message, tone = 'info', actions = [{ label: '知道了', value: true }] }) {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.className = 'app-modal-overlay';
    overlay.innerHTML = `
      <div class="app-modal app-modal-${tone}" role="dialog" aria-modal="true">
        <div class="app-modal-head">
          <h2>${escapeHtml(title)}</h2>
          <button class="app-modal-close" type="button" aria-label="关闭">×</button>
        </div>
        <div class="app-modal-body">${escapeHtml(message)}</div>
        <div class="app-modal-actions">
          ${actions.map((action, index) => `<button type="button" data-index="${index}" class="${index === actions.length - 1 ? 'primary-button' : 'ghost-button'}">${escapeHtml(action.label)}</button>`).join('')}
        </div>
      </div>
    `;

    const close = (value) => {
      overlay.remove();
      resolve(value);
    };

    overlay.querySelector('.app-modal-close').addEventListener('click', () => close(false));
    overlay.addEventListener('click', event => {
      if (event.target === overlay) close(false);
    });
    overlay.querySelectorAll('.app-modal-actions button').forEach(button => {
      button.addEventListener('click', () => {
        const action = actions[Number(button.dataset.index)];
        close(action.value);
      });
    });

    document.body.appendChild(overlay);
    overlay.querySelector('.app-modal-actions button:last-child')?.focus();
  });
}

export function showToast(message, tone = 'info') {
  const toast = document.createElement('div');
  toast.className = `app-toast app-toast-${tone}`;
  toast.textContent = message;
  document.body.appendChild(toast);
  requestAnimationFrame(() => toast.classList.add('visible'));
  setTimeout(() => {
    toast.classList.remove('visible');
    setTimeout(() => toast.remove(), 180);
  }, 2600);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}
