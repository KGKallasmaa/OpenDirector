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
    assert.equal(windows[0].view.title, locale === 'zh-CN' ? '正在启动 OpenDirector' : 'Starting OpenDirector');
    if (locale === 'zh-CN') assert.match(windows[0].view.detail, /等待本地服务就绪/);
    else assert.match(windows[0].view.detail, /Waiting for the local service/);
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
    assert.match(view.detail, locale === 'zh-CN' ? /诊断日志：\/tmp\/desktop\.log/ : /diagnostics log: \/tmp\/desktop\.log/);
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
    assert.match(english.detail, /diagnostics log: \/logs\/desktop\.log/);
    assert.match(chinese.detail, /诊断日志：\/logs\/desktop\.log/);
  }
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

test('startup page script applies localized query views, updates, and action URLs', () => {
  const elements = Object.fromEntries(['title', 'detail', 'progress', 'actions', 'retry', 'logs', 'quit']
    .map(id => [id, { textContent: '', hidden: false, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; } }]));
  const buttons = ['retry', 'logs', 'quit'].map(action => ({
    dataset: { action }, listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; },
  }));
  const document = {
    documentElement: { lang: '', dataset: {} },
    title: '',
    getElementById: id => elements[id],
    querySelectorAll: selector => selector === '[data-action]' ? buttons : [],
  };
  const location = { search: '?locale=zh-CN&theme=dark&state=error&title=%E6%97%A0%E6%B3%95%E5%90%AF%E5%8A%A8&detail=%E8%AF%A6%E6%83%85&retry=%E9%87%8D%E8%AF%95&logs=%E6%97%A5%E5%BF%97&quit=%E9%80%80%E5%87%BA', href: 'file:///startup.html' };
  const window = {};
  const source = readFileSync(fileURLToPath(new URL('../src/startup.js', import.meta.url)), 'utf8');
  vm.runInNewContext(source, { window, document, location, URLSearchParams });
  assert.equal(document.documentElement.lang, 'zh-CN');
  assert.equal(document.documentElement.dataset.theme, 'dark');
  assert.equal(elements.title.textContent, '无法启动');
  assert.equal(elements.detail.textContent, '详情');
  assert.equal(elements.progress.hidden, true);
  assert.equal(elements.actions.hidden, false);
  assert.equal(elements.retry.textContent, '重试');
  window.startupUpdate({ locale: 'en-US', theme: 'light', state: 'starting', title: 'Starting', detail: 'Waiting', strings: { retry: 'Retry', logs: 'Logs', quit: 'Quit' } });
  assert.equal(document.documentElement.lang, 'en-US');
  assert.equal(document.documentElement.dataset.theme, 'light');
  assert.equal(elements.progress.hidden, false);
  assert.equal(elements.actions.hidden, true);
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
