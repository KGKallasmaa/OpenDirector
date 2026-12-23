import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createStartupController,
  presentWindow,
  startupActionFromURL,
  startupView,
} from '../src/startup.mjs';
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
    assert.match(view.detail, /Host startup timed out/);
    assert.match(view.detail, /\/tmp\/desktop\.log/);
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
