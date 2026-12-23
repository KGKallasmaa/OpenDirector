(() => {
  const byId = id => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  function apply(view) {
    if (!view) return;
    const locale = view.locale === 'zh-CN' ? 'zh-CN' : 'en-US';
    document.documentElement.lang = locale;
    document.documentElement.dataset.theme = view.theme === 'dark' ? 'dark' : 'light';
    const title = view.title || 'OpenDirector';
    document.title = title;
    byId('title').textContent = title;
    byId('detail').textContent = view.detail || '';
    const error = view.state === 'error';
    byId('progress').hidden = error;
    byId('actions').hidden = !error;
    const strings = view.strings || {};
    byId('retry').textContent = strings.retry || '';
    byId('logs').textContent = strings.logs || '';
    byId('quit').textContent = strings.quit || '';
  }
  window.startupUpdate = apply;
  apply({
    locale: params.get('locale'),
    theme: params.get('theme'),
    state: params.get('state'),
    title: params.get('title'),
    detail: params.get('detail'),
    strings: {
      retry: params.get('retry'),
      logs: params.get('logs'),
      quit: params.get('quit'),
    },
  });
  for (const button of document.querySelectorAll('[data-action]')) {
    button.addEventListener('click', () => {
      location.href = 'opendirector://startup/action/' + button.dataset.action;
    });
  }
})();
