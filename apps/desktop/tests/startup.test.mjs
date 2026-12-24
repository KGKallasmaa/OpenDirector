import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import {
  createStartupController,
  presentWindow,
  startupActionFromURL,
  startupView,
  startupWindowCloseAction,
} from '../src/startup.mjs';
import { createMigrationIpc } from '../src/migration-ipc.mjs';
import { ownedURL, trustedSenderEvent } from '../src/host.mjs';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function fakeWindow() {
  let destroyed = false;
  const current = {
    minimized: false,
    visible: false,
    showCount: 0,
    focusCount: 0,
    restoreCount: 0,
    isDestroyed: () => destroyed,
    isMinimized: () => current.minimized,
    show() { current.visible = true; current.showCount += 1; },
    focus() { current.focusCount += 1; },
    restore() { current.minimized = false; current.restoreCount += 1; },
    hide() { current.visible = false; },
    minimize() { current.minimized = true; },
    destroy() { destroyed = true; current.visible = false; },
  };
  return current;
}

test('startup window is visible and localized before the Host becomes ready', async () => {
  for (const locale of ['en-US', 'zh-CN']) {
    const ready = deferred();
    const windows = [];
    let spawns = 0;
    const controller = createStartupController({
      createStartupWindow: view => {
        const current = fakeWindow();
        current.view = view;
        current.visible = true;
        windows.push(current);
        return current;
      },
      updateStartupWindow: (current, view) => { current.view = view; },
      startHost: async () => {
        spawns += 1;
        return { host: { id: spawns }, ready: ready.promise };
      },
      openMain: async () => {},
      stopHost: async () => {},
      openDiagnostics: async () => {},
      quit: async () => {},
      viewFor: (state, detail) => startupView({ locale, state, detail, theme: 'dark' }),
      log: () => {},
    });
    const running = controller.start();
    assert.equal(spawns, 1);
    assert.equal(controller.state, 'starting');
    assert.equal(windows.length, 1);
    assert.equal(windows[0].visible, true);
    assert.equal(windows[0].view.state, 'starting');
    assert.equal(windows[0].view.theme, 'dark');
    assert.equal(windows[0].view.brand, 'OpenDirector');
    assert.equal(windows[0].view.title, locale === 'zh-CN' ? '正在启动本地服务' : 'Starting local service');
    if (locale === 'zh-CN') assert.match(windows[0].view.detail, /首次启动可能需要一点时间/);
    else assert.match(windows[0].view.detail, /First startup after installation/);
    assert.equal(windows[0].view.guidance, '');
    assert.equal(windows[0].view.diagnostics, null);
    ready.resolve({});
    await running;
    assert.equal(controller.state, 'ready');
  }
});

test('presenting during cold start restores and focuses the same window with one Host', async () => {
  const ready = deferred();
  const windows = [];
  let spawns = 0;
  const mainWindow = fakeWindow();
  const controller = createStartupController({
    createStartupWindow: view => {
      const current = fakeWindow();
      current.view = view;
      current.visible = true;
      windows.push(current);
      return current;
    },
    updateStartupWindow: (current, view) => { current.view = view; },
    startHost: async () => {
      spawns += 1;
      return { host: { id: spawns }, ready: ready.promise };
    },
    openMain: async ({ startupWindow }) => {
      assert.equal(startupWindow, windows[0]);
      startupWindow.destroy();
      mainWindow.visible = true;
    },
    stopHost: async () => {},
    openDiagnostics: async () => {},
    quit: async () => {},
    viewFor: state => startupView({ locale: 'en-US', state }),
    getMainWindow: () => mainWindow,
    log: () => {},
  });
  const running = controller.start();
  assert.equal(spawns, 1);
  assert.equal(windows.length, 1);
  windows[0].hide();
  windows[0].minimize();
  controller.present();
  controller.present();
  assert.equal(windows.length, 1);
  assert.equal(spawns, 1);
  assert.equal(windows[0].visible, true);
  assert.equal(windows[0].minimized, false);
  assert.equal(windows[0].restoreCount, 1);
  assert.ok(windows[0].focusCount >= 2);
  ready.resolve({});
  await running;
  assert.equal(controller.state, 'ready');
  assert.equal(windows.length, 1);
  mainWindow.hide();
  mainWindow.minimize();
  controller.present();
  assert.equal(mainWindow.visible, true);
  assert.equal(mainWindow.minimized, false);
  assert.ok(mainWindow.focusCount >= 1);
  assert.equal(spawns, 1);
});

test('activation before the startup window exists is applied to that window', () => {
  const windows = [];
  const controller = createStartupController({
    createStartupWindow: view => {
      const current = fakeWindow();
      current.view = view;
      windows.push(current);
      return current;
    },
    startHost: async () => ({ host: {}, ready: new Promise(() => {}) }),
    openMain: async () => {},
    stopHost: async () => {},
    openDiagnostics: async () => {},
    quit: async () => {},
    viewFor: state => startupView({ locale: 'en-US', state }),
  });
  controller.present();
  controller.start();
  assert.equal(windows.length, 1);
  assert.equal(windows[0].visible, true);
  assert.ok(windows[0].focusCount >= 1);
});

test('startup timeout and failure show localized recovery actions and invoke them', async () => {
  for (const locale of ['en-US', 'zh-CN']) {
    const ready = deferred();
    const windows = [];
    let diagnostics = 0;
    let quit = 0;
    const controller = createStartupController({
      createStartupWindow: view => {
        const current = fakeWindow();
        current.view = view;
        current.visible = true;
        windows.push(current);
        return current;
      },
      updateStartupWindow: (current, view) => { current.view = view; },
      startHost: async () => ({ host: { id: 1 }, ready: ready.promise }),
      openMain: async () => {},
      stopHost: async () => {},
      openDiagnostics: async () => { diagnostics += 1; },
      quit: async () => { quit += 1; },
      viewFor: (state, detail) => startupView({ locale, state, detail, logFile: '/tmp/desktop.log' }),
      log: () => {},
    });
    const running = controller.start();
    ready.reject(new Error('Host startup timed out'));
    await running;
    assert.equal(controller.state, 'error');
    assert.equal(windows.length, 1);
    const view = windows[0].view;
    assert.equal(view.state, 'error');
    assert.equal(view.title, locale === 'zh-CN' ? 'OpenDirector 无法启动' : 'OpenDirector could not start');
    assert.equal(view.strings.retry, locale === 'zh-CN' ? '重试' : 'Retry');
    assert.equal(view.strings.logs, locale === 'zh-CN' ? '打开诊断目录' : 'Open diagnostics folder');
    assert.equal(view.strings.quit, locale === 'zh-CN' ? '退出' : 'Quit');
    assert.match(view.detail, locale === 'zh-CN' ? /本地服务未能在规定时间内启动/ : /did not start in time/);
    assert.doesNotMatch(view.detail, /Host startup timed out/);
    assert.doesNotMatch(view.detail, /desktop\.log/);
    assert.match(view.guidance, locale === 'zh-CN' ? /重试.*诊断目录/ : /Retry.*diagnostics folder/);
    assert.equal(view.diagnostics.path, '/tmp/desktop.log');
    assert.equal(view.diagnostics.label, locale === 'zh-CN' ? '诊断详情' : 'Diagnostics details');
    assert.equal(view.diagnostics.logLabel, locale === 'zh-CN' ? '诊断日志' : 'Diagnostics log');
    assert.equal(view.diagnostics.copyPath, locale === 'zh-CN' ? '复制路径' : 'Copy path');
    assert.equal(view.diagnostics.copied, locale === 'zh-CN' ? '已复制' : 'Copied');
    assert.equal(diagnostics, 0);
    assert.equal(quit, 0);
    await controller.perform('logs');
    assert.equal(diagnostics, 1);
    await controller.perform('quit');
    assert.equal(quit, 1);
    await controller.perform('unknown');
    assert.equal(diagnostics, 1);
    assert.equal(quit, 1);
  }
});

test('known startup failures are localized without leaking raw English details', () => {
  const cases = [
    ['Host startup timed out', /did not start in time/, /未能在规定时间内启动/],
    ['Host exited (1)', /stopped before it was ready \(exit code 1\)/, /在就绪前停止（退出码 1）/],
    ['Invalid runtime Python path', /bundled runtime is incomplete/, /内置运行时不完整/],
    ['Runtime platform does not match this application', /does not match this platform/, /与当前系统平台不匹配/],
    ['Host message exceeds the control limit', /invalid startup message/, /无效的启动消息/],
    ['unexpected internal detail', /could not start/, /未能启动/],
  ];
  for (const [detail, en, zh] of cases) {
    const english = startupView({ locale: 'en-US', state: 'error', detail, logFile: '/logs/desktop.log' });
    const chinese = startupView({ locale: 'zh-CN', state: 'error', detail, logFile: '/logs/desktop.log' });
    assert.match(english.detail, en);
    assert.match(chinese.detail, zh);
    assert.doesNotMatch(english.detail, /\.log.*internal detail/);
    assert.doesNotMatch(chinese.detail, /Host |Invalid runtime|Runtime platform|control limit|internal detail/);
    assert.doesNotMatch(english.detail, /\/logs\/desktop\.log/);
    assert.doesNotMatch(chinese.detail, /\/logs\/desktop\.log/);
    assert.equal(english.diagnostics.path, '/logs/desktop.log');
    assert.equal(chinese.diagnostics.path, '/logs/desktop.log');
    assert.match(english.guidance, /Select Retry/);
    assert.match(chinese.guidance, /重试/);
  }
});

test('long log paths stay in diagnostics instead of crowding the main message', () => {
  const longPath = '/Users/very-long-user-name/' + 'nested-folder-for-diagnostics-and-logs/'.repeat(8) + 'desktop.log';
  for (const locale of ['en-US', 'zh-CN']) {
    const view = startupView({ locale, state: 'error', detail: 'Host startup timed out', logFile: longPath });
    assert.equal(view.diagnostics.path, longPath);
    assert.ok(!view.title.includes(longPath));
    assert.ok(!view.detail.includes(longPath));
    assert.ok(!view.guidance.includes(longPath));
  }
});

test('startup page keeps brand assets and unbroken, left-aligned diagnostics layout', () => {
  const html = readFileSync(fileURLToPath(new URL('../src/startup.html', import.meta.url)), 'utf8');
  const css = readFileSync(fileURLToPath(new URL('../src/startup.css', import.meta.url)), 'utf8');
  const logo = readFileSync(fileURLToPath(new URL('../src/open_director_logo.png', import.meta.url)));
  assert.equal(logo.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.match(html, /src="open_director_logo\.png"/);
  assert.match(html, /id="brand"/);
  assert.match(html, /<details class="diagnostics" id="diagnostics" hidden>/);
  assert.match(css, /\.diagnostics summary \{[^}]*white-space: nowrap;/s);
  assert.match(css, /\.diagnostics-log-label \{[^}]*white-space: nowrap;/s);
  assert.match(css, /\.log-path \{[^}]*overflow-x: auto;[^}]*text-align: left;[^}]*white-space: pre;/s);
  assert.doesNotMatch(css, /\.log-path \{[^}]*text-align:\s*center/s);
  assert.match(css, /\.diagnostics-body \{[^}]*max-height:\s*\d+px;[^}]*overflow-y: auto;/s);
  const shortLayout = /@media \(max-height: 340px\) \{([\s\S]*?)\n\}/.exec(css);
  assert.ok(shortLayout, 'short-height layout media query is missing');
  assert.match(shortLayout[1], /\.diagnostics-body \{[^}]*max-height:\s*\d+px;/s);
  assert.match(css, /PingFang SC/);
  assert.match(css, /@keyframes slide/);
});

test('startup failure restores and focuses a hidden or minimized startup window', async () => {
  const ready = deferred();
  const windows = [];
  const controller = createStartupController({
    createStartupWindow: view => {
      const current = fakeWindow();
      current.view = view;
      current.visible = true;
      windows.push(current);
      return current;
    },
    updateStartupWindow: (current, view) => { current.view = view; },
    startHost: async () => ({ host: { id: 1 }, ready: ready.promise }),
    openMain: async () => {},
    stopHost: async () => {},
    openDiagnostics: async () => {},
    quit: async () => {},
    viewFor: (state, detail) => startupView({ locale: 'zh-CN', state, detail }),
  });
  const running = controller.start();
  const current = windows[0];
  current.hide();
  current.minimize();
  const before = { show: current.showCount, focus: current.focusCount, restore: current.restoreCount };
  ready.reject(new Error('Host startup timed out'));
  await running;
  assert.equal(controller.state, 'error');
  assert.equal(current.visible, true);
  assert.equal(current.minimized, false);
  assert.ok(current.showCount > before.show);
  assert.ok(current.focusCount > before.focus);
  assert.ok(current.restoreCount > before.restore);
  assert.equal(startupWindowCloseAction('error'), 'quit');
  assert.equal(startupWindowCloseAction('starting'), 'hide');
  assert.equal(startupWindowCloseAction('ready'), 'hide');
});

test('quit during a pending startHost stops the Host returned after quit', async () => {
  const spawnGate = deferred();
  let quitting = false;
  const stopped = [];
  const windows = [];
  const controller = createStartupController({
    createStartupWindow: view => {
      const current = fakeWindow();
      current.view = view;
      current.visible = true;
      windows.push(current);
      return current;
    },
    updateStartupWindow: (current, view) => { current.view = view; },
    startHost: async () => spawnGate.promise,
    openMain: async () => { throw new Error('openMain must not run after quit'); },
    stopHost: async host => { stopped.push(host); },
    openDiagnostics: async () => {},
    quit: async () => { quitting = true; },
    viewFor: state => startupView({ locale: 'en-US', state }),
    isQuitting: () => quitting,
  });
  const running = controller.start();
  await controller.perform('quit');
  spawnGate.resolve({ host: { id: 7 }, ready: new Promise(() => {}) });
  await running;
  assert.deepEqual(stopped, [{ id: 7 }]);
  assert.equal(controller.state, 'starting');
  assert.equal(controller.host, undefined);
});

test('openMain failure shows the error state and retry can succeed later', async () => {
  const firstReady = deferred();
  const secondReady = deferred();
  const windows = [];
  let opens = 0;
  const controller = createStartupController({
    createStartupWindow: view => {
      const current = fakeWindow();
      current.view = view;
      current.visible = true;
      windows.push(current);
      return current;
    },
    updateStartupWindow: (current, view) => { current.view = view; },
    startHost: async () => ({ host: { id: opens + 1 }, ready: opens === 0 ? firstReady.promise : secondReady.promise }),
    openMain: async () => {
      opens += 1;
      if (opens === 1) throw new Error('main load failed');
    },
    stopHost: async () => {},
    openDiagnostics: async () => {},
    quit: async () => {},
    viewFor: (state, detail) => startupView({ locale: 'en-US', state, detail }),
  });
  const running = controller.start();
  firstReady.resolve({});
  await running;
  assert.equal(controller.state, 'error');
  assert.equal(windows[0].view.state, 'error');
  const retrying = controller.retry();
  secondReady.resolve({});
  await retrying;
  assert.equal(controller.state, 'ready');
  assert.equal(opens, 2);
});

test('migration IPC handler is registered once and dispatches to the latest handler', async () => {
  const handlers = new Map();
  let registrations = 0;
  const ipcMain = {
    handle(channel, handler) {
      registrations += 1;
      if (handlers.has(channel)) throw new Error('duplicate handler');
      handlers.set(channel, handler);
    },
  };
  const ipc = createMigrationIpc(ipcMain);
  const first = async () => 'first';
  const second = async () => 'second';
  ipc.set(first);
  ipc.set(second);
  assert.equal(registrations, 1);
  assert.equal(await handlers.get('migration:action')({}, 'detect'), 'second');
  ipc.clear(second);
  assert.equal(await handlers.get('migration:action')({}, 'detect'), undefined);
  ipc.set(first);
  assert.equal(registrations, 1);
  assert.equal(await handlers.get('migration:action')({}, 'detect'), 'first');
});

test('startup page script applies localized views, diagnostics, copy, and action URLs', async () => {
  const ids = ['startup', 'brand', 'title', 'detail', 'guidance', 'progress', 'actions',
    'diagnostics', 'diagnostics-label', 'log-label', 'log-path', 'copy-path', 'retry', 'logs', 'quit'];
  const elements = Object.fromEntries(ids.map(id => [id, {
    textContent: '', hidden: false, dataset: {}, attrs: {},
    setAttribute(name, value) { this.attrs[name] = value; },
    listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; },
  }]));
  const buttons = ['retry', 'logs', 'quit'].map(action => ({
    dataset: { action }, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; },
  }));
  const document = {
    documentElement: { lang: '', dataset: {} },
    title: '',
    getElementById: id => elements[id],
    querySelectorAll: selector => selector === '[data-action]' ? buttons : [],
    createRange: () => ({ selectNodeContents() {} }),
  };
  const view = {
    locale: 'zh-CN', theme: 'dark', state: 'error', brand: 'OpenDirector',
    title: 'OpenDirector 无法启动', detail: '本地服务未能在规定时间内启动。',
    guidance: '请选择“重试”再次尝试；如果问题仍然存在，可打开诊断目录查看日志。',
    diagnostics: {
      label: '诊断详情', logLabel: '诊断日志', path: '/very/long/path/desktop.log',
      copyPath: '复制路径', copied: '已复制',
    },
    strings: { retry: '重试', logs: '打开诊断目录', quit: '退出' },
  };
  const location = { search: '?view=' + encodeURIComponent(JSON.stringify(view)), href: 'file:///startup.html' };
  const window = { selection: null, getSelection: () => null };
  let clipboardText = '';
  let pendingTimer;
  const navigator = { clipboard: { writeText: async text => { clipboardText = text; } } };
  const source = readFileSync(fileURLToPath(new URL('../src/startup.js', import.meta.url)), 'utf8');
  vm.runInNewContext(source, {
    window, document, location, URLSearchParams, navigator,
    setTimeout: fn => { pendingTimer = fn; return 1; }, clearTimeout: () => {},
  });
  assert.equal(document.documentElement.lang, 'zh-CN');
  assert.equal(document.documentElement.dataset.theme, 'dark');
  assert.equal(document.documentElement.dataset.state, 'error');
  assert.equal(elements.startup.dataset.state, 'error');
  assert.equal(document.title, 'OpenDirector');
  assert.equal(elements.brand.textContent, 'OpenDirector');
  assert.equal(elements.title.textContent, 'OpenDirector 无法启动');
  assert.equal(elements.detail.textContent, '本地服务未能在规定时间内启动。');
  assert.equal(elements.guidance.hidden, false);
  assert.match(elements.guidance.textContent, /诊断目录/);
  assert.equal(elements.progress.hidden, true);
  assert.equal(elements.progress.attrs['aria-label'], 'OpenDirector 无法启动');
  assert.equal(elements.actions.hidden, false);
  assert.equal(elements.diagnostics.hidden, false);
  assert.equal(elements['diagnostics-label'].textContent, '诊断详情');
  assert.equal(elements['log-label'].textContent, '诊断日志');
  assert.equal(elements['log-path'].textContent, '/very/long/path/desktop.log');
  assert.equal(elements['copy-path'].textContent, '复制路径');
  assert.equal(elements.retry.textContent, '重试');
  await elements['copy-path'].listeners.click();
  assert.equal(clipboardText, '/very/long/path/desktop.log');
  assert.equal(elements['copy-path'].textContent, '已复制');
  pendingTimer();
  assert.equal(elements['copy-path'].textContent, '复制路径');
  window.startupUpdate({
    locale: 'en-US', theme: 'light', state: 'starting', brand: 'OpenDirector',
    title: 'Starting local service', detail: 'First startup after installation can take a moment.',
    guidance: '', diagnostics: null, strings: { retry: 'Retry', logs: 'Open diagnostics folder', quit: 'Quit' },
  });
  assert.equal(document.documentElement.lang, 'en-US');
  assert.equal(document.documentElement.dataset.theme, 'light');
  assert.equal(document.documentElement.dataset.state, 'starting');
  assert.equal(elements.guidance.hidden, true);
  assert.equal(elements.progress.hidden, false);
  assert.equal(elements.actions.hidden, true);
  assert.equal(elements.diagnostics.hidden, true);
  buttons[0].listeners.click();
  assert.equal(location.href, 'opendirector://startup/action/retry');
});

test('retry stops the failed Host before spawning its replacement', async () => {
  const firstReady = deferred();
  const secondReady = deferred();
  const stopGate = deferred();
  const events = [];
  const windows = [];
  let spawns = 0;
  const controller = createStartupController({
    createStartupWindow: view => {
      const current = fakeWindow();
      current.view = view;
      current.visible = true;
      windows.push(current);
      return current;
    },
    updateStartupWindow: (current, view) => { current.view = view; },
    startHost: async () => {
      spawns += 1;
      const id = spawns;
      events.push(`spawn:${id}`);
      return { host: { id }, ready: id === 1 ? firstReady.promise : secondReady.promise };
    },
    stopHost: async host => {
      events.push(`stop:${host.id}`);
      await stopGate.promise;
      events.push(`stopped:${host.id}`);
    },
    openMain: async ({ host }) => {
      events.push(`open:${host.id}`);
    },
    openDiagnostics: async () => {},
    quit: async () => {},
    viewFor: state => startupView({ locale: 'en-US', state }),
    log: () => {},
  });
  const running = controller.start();
  firstReady.reject(new Error('Host startup timed out'));
  await running;
  assert.equal(controller.state, 'error');
  assert.deepEqual(events, ['spawn:1']);
  assert.equal(windows.length, 1);

  const retrying = controller.retry();
  const duplicate = controller.retry();
  assert.equal(windows[0].view.state, 'starting');
  assert.deepEqual(events, ['spawn:1', 'stop:1']);
  assert.equal(spawns, 1);
  stopGate.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['spawn:1', 'stop:1', 'stopped:1', 'spawn:2']);
  secondReady.resolve({});
  await Promise.all([retrying, duplicate]);
  assert.equal(controller.state, 'ready');
  assert.deepEqual(events, ['spawn:1', 'stop:1', 'stopped:1', 'spawn:2', 'open:2']);
});

test('startup page actions use only exact unprivileged navigation URLs', () => {
  assert.equal(startupActionFromURL('opendirector://startup/action/retry'), 'retry');
  assert.equal(startupActionFromURL('opendirector://startup/action/logs'), 'logs');
  assert.equal(startupActionFromURL('opendirector://startup/action/quit'), 'quit');
  for (const value of [
    'opendirector://startup/action/retry?x=1',
    'opendirector://startup/action/retry#x',
    'opendirector://startup:8080/action/retry',
    'opendirector://startup/action/other',
    'opendirector://startup/action/retry/extra',
    'opendirector://app/action/retry',
    'file:///tmp/startup.html',
    'https://example.test/action/retry',
    '', null, undefined,
  ]) {
    assert.equal(startupActionFromURL(value), null, String(value));
  }
});

test('startup pages and file URLs stay outside trusted desktop IPC origins', () => {
  const main = {
    isDestroyed: () => false,
    webContents: {
      mainFrame: { url: 'opendirector://app/' },
    },
  };
  const event = { sender: main.webContents, senderFrame: main.webContents.mainFrame };
  assert.equal(trustedSenderEvent(event, main), true);
  assert.equal(trustedSenderEvent(event, null), false);
  assert.equal(trustedSenderEvent({ ...event, sender: {} }, main), false);
  assert.equal(trustedSenderEvent({ ...event, senderFrame: {} }, main), false);
  for (const url of [
    'file:///opt/OpenDirector/apps/desktop/src/startup.html',
    'opendirector://startup/action/retry',
    'opendirector://app:8080/',
    'https://example.test/',
    'about:blank',
    '',
  ]) {
    main.webContents.mainFrame.url = url;
    assert.equal(trustedSenderEvent(event, main), false, url);
    assert.equal(ownedURL(url), false, url);
  }
  assert.equal(ownedURL('opendirector://app/'), true);
  assert.equal(presentWindow(null), false);
  const window = fakeWindow();
  window.hide();
  window.minimize();
  assert.equal(presentWindow(window), true);
  assert.equal(window.visible, true);
  assert.equal(window.minimized, false);
  assert.equal(window.focusCount, 1);
});
