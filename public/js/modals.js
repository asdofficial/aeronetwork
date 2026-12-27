// Accessible in-app modal, dialog, and toast manager (replaces all window.prompt / window.confirm)

let activeModal = null;
let previousFocus = null;
let toastTimer = null;

function getFocusable(container) {
  return Array.from(
    container.querySelectorAll(
      'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
    )
  ).filter((el) => el.offsetParent !== null);
}

function handleKeyDown(e) {
  if (!activeModal) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeModal(activeModal);
    return;
  }
  if (e.key === 'Tab') {
    const focusable = getFocusable(activeModal);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }
}

document.addEventListener('keydown', handleKeyDown);

export function openModal(modalEl) {
  if (!modalEl) return;
  if (activeModal && activeModal !== modalEl) {
    closeModal(activeModal);
  }
  previousFocus = document.activeElement;
  activeModal = modalEl;
  modalEl.hidden = false;
  modalEl.setAttribute('aria-hidden', 'false');
  const shell = document.getElementById('app-shell');
  if (shell) shell.setAttribute('inert', '');

  const focusable = getFocusable(modalEl);
  if (focusable.length) {
    setTimeout(() => focusable[0].focus(), 10);
  }
}

export function closeModal(modalEl) {
  const target = modalEl || activeModal;
  if (!target) return;
  target.hidden = true;
  target.setAttribute('aria-hidden', 'true');
  if (activeModal === target) {
    activeModal = null;
  }
  const shell = document.getElementById('app-shell');
  if (shell) shell.removeAttribute('inert');
  if (previousFocus && typeof previousFocus.focus === 'function') {
    try { previousFocus.focus(); } catch (_) {}
  }
  previousFocus = null;
}

export function bindModalDismiss(modalEl) {
  if (!modalEl) return;
  modalEl.addEventListener('click', (e) => {
    if (e.target === modalEl || e.target.closest('[data-close-modal]')) {
      closeModal(modalEl);
    }
  });
}

export function confirmDialog({ title, message, confirmText = 'Lanjutkan', cancelText = 'Batal', danger = false }) {
  return new Promise((resolve) => {
    const modal = document.getElementById('dialog-modal');
    const titleEl = document.getElementById('dialog-title');
    const msgEl = document.getElementById('dialog-message');
    const inputWrap = document.getElementById('dialog-input-wrap');
    const btnOk = document.getElementById('dialog-confirm-btn');
    const btnCancel = document.getElementById('dialog-cancel-btn');

    titleEl.textContent = title || 'Konfirmasi';
    msgEl.textContent = message || '';
    inputWrap.hidden = true;
    btnOk.textContent = confirmText;
    btnCancel.textContent = cancelText;
    btnOk.className = danger ? 'btn btn-danger' : 'btn btn-primary';

    const cleanup = (result) => {
      btnOk.onclick = null;
      btnCancel.onclick = null;
      modal.onclick = null;
      closeModal(modal);
      resolve(result);
    };

    btnOk.onclick = () => cleanup(true);
    btnCancel.onclick = () => cleanup(false);
    modal.onclick = (e) => {
      if (e.target === modal || e.target.closest('[data-close-modal]')) cleanup(false);
    };

    openModal(modal);
  });
}

export function promptDialog({ title, message, defaultValue = '', placeholder = '', confirmText = 'Simpan' }) {
  return new Promise((resolve) => {
    const modal = document.getElementById('dialog-modal');
    const titleEl = document.getElementById('dialog-title');
    const msgEl = document.getElementById('dialog-message');
    const inputWrap = document.getElementById('dialog-input-wrap');
    const inputEl = document.getElementById('dialog-input');
    const btnOk = document.getElementById('dialog-confirm-btn');
    const btnCancel = document.getElementById('dialog-cancel-btn');

    titleEl.textContent = title || 'Ubah Nama';
    msgEl.textContent = message || '';
    inputWrap.hidden = false;
    inputEl.value = defaultValue;
    inputEl.placeholder = placeholder;
    btnOk.textContent = confirmText;
    btnCancel.textContent = 'Batal';
    btnOk.className = 'btn btn-primary';

    const cleanup = (result) => {
      btnOk.onclick = null;
      btnCancel.onclick = null;
      inputEl.onkeydown = null;
      modal.onclick = null;
      closeModal(modal);
      resolve(result);
    };

    btnOk.onclick = () => cleanup(inputEl.value.trim());
    btnCancel.onclick = () => cleanup(null);
    inputEl.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        cleanup(inputEl.value.trim());
      }
    };
    modal.onclick = (e) => {
      if (e.target === modal || e.target.closest('[data-close-modal]')) cleanup(null);
    };

    openModal(modal);
    setTimeout(() => {
      inputEl.focus();
      inputEl.select();
    }, 30);
  });
}

export function showToast(message, type = 'info') {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = String(message || '');
  el.dataset.type = type;
  el.hidden = false;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 3600);
}
