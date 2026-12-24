(() => {
  const byId = id => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  let copyTimer;
  function setText(id, value) {
    const element = byId(id);
    if (element) element.textContent = value || '';
  }
  function apply(view) {
    if (!view) return;
    const locale = view.locale === 'zh-CN' ? 'zh-CN' : 'en-US';
    document.documentElement.lang = locale;
    document.documentElement.dataset.theme = view.theme === 'dark' ? 'dark' : 'light';
    const state = view.state === 'error' ? 'error' : 'starting';
    document.documentElement.dataset.state = state;
    const startup = byId('startup');
    if (startup) startup.dataset.state = state;
    const brand = view.brand || 'OpenDirector';
    document.title = brand;
    setText('brand', brand);
    const title = view.title || '';
    setText('title', title);
    setText('detail', view.detail || '');
    const guidance = byId('guidance');
    if (guidance) {
      guidance.textContent = view.guidance || '';
      guidance.hidden = !view.guidance;
    }
    const error = state === 'error';
    const progress = byId('progress');
    if (progress) {
      progress.hidden = error;
      progress.setAttribute('aria-label', title || brand);
    }
    const actions = byId('actions');
    if (actions) actions.hidden = !error;
    const strings = view.strings || {};
    setText('retry', strings.retry);
    setText('logs', strings.logs);
    setText('quit', strings.quit);
    const diagnostics = view.diagnostics && view.diagnostics.path ? view.diagnostics : null;
    const details = byId('diagnostics');
    if (details) {
      details.hidden = !diagnostics;
      if (!diagnostics) details.open = false;
      setText('diagnostics-label', diagnostics?.label);
      setText('log-label', diagnostics?.logLabel);
      setText('log-path', diagnostics?.path);
      const copy = byId('copy-path');
      if (copy) {
        copy.hidden = !diagnostics;
        copy.textContent = diagnostics?.copyPath || '';
        copy.dataset.copyText = diagnostics?.copyPath || '';
        copy.dataset.copiedText = diagnostics?.copied || '';
      }
    }
  }
  function queryView() {
    const raw = params.get('view');
    if (raw) {
      try { return JSON.parse(raw); } catch {}
    }
    const logPath = params.get('logPath');
    return {
      locale: params.get('locale'),
      theme: params.get('theme'),
      state: params.get('state'),
      brand: params.get('brand'),
      title: params.get('title'),
      detail: params.get('detail'),
      guidance: params.get('guidance'),
      diagnostics: logPath ? {
        label: params.get('diagnosticsLabel'),
        logLabel: params.get('logLabel'),
        path: logPath,
        copyPath: params.get('copyPath'),
        copied: params.get('copied'),
      } : null,
      strings: {
        retry: params.get('retry'),
        logs: params.get('logs'),
        quit: params.get('quit'),
      },
    };
  }
  async function copyPath() {
    const path = byId('log-path');
    const button = byId('copy-path');
    if (!path || !button) return;
    const text = path.textContent || '';
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch {}
    if (!copied) {
      try {
        const selection = window.getSelection?.();
        const range = document.createRange?.();
        if (selection && range) {
          range.selectNodeContents(path);
          selection.removeAllRanges();
          selection.addRange(range);
        }
        copied = document.execCommand?.('copy') === true;
      } catch { copied = false; }
    }
    if (!copied) return;
    button.textContent = button.dataset.copiedText || button.dataset.copyText || '';
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      button.textContent = button.dataset.copyText || '';
    }, 1600);
  }
  window.startupUpdate = apply;
  apply(queryView());
  for (const button of document.querySelectorAll('[data-action]')) {
    button.addEventListener('click', () => {
      location.href = 'opendirector://startup/action/' + button.dataset.action;
    });
  }
  byId('copy-path')?.addEventListener('click', copyPath);
})();
