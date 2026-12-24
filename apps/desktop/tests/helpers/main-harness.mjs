import { register } from 'node:module';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

register(new URL('./electron-loader.mjs', import.meta.url));
const electron = await import('electron');
const { app, state } = electron;
await import(pathToFileURL(process.env.FAKE_APP_MAIN).href);

const scenario = process.env.FAKE_SCENARIO;
const countFile = process.env.FAKE_HOST_COUNT;
const hostLogFile = process.env.FAKE_HOST_LOG;
const hostCount = () => {
  try { return Number(readFileSync(countFile, 'utf8')) || 0; } catch { return 0; }
};
const hostLog = () => {
  try { return readFileSync(hostLogFile, 'utf8').trim().split('\n').filter(Boolean); } catch { return []; }
};

async function waitFor(predicate, label, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const isStartup = current => String(current.webContents.loadedFile || '').endsWith('startup.html');
const isMain = current => current.webContents.loadedURL === 'opendirector://app/';
const startupWindow = () => state.windows.find(current => !current.destroyed && isStartup(current));
const mainWindows = () => state.windows.filter(current => !isStartup(current));

function startupView(current) {
  const executed = current.webContents.executed
    .map(code => /^window\.startupUpdate\?\.\((.*)\);$/s.exec(code))
    .filter(Boolean)
    .map(match => JSON.parse(match[1]));
  if (executed.length) return executed.at(-1);
  const query = current.webContents.loadedQuery || {};
  if (query.view) return JSON.parse(query.view);
  return {
    locale: query.locale, theme: query.theme, state: query.state,
    title: query.title, detail: query.detail,
    strings: { retry: query.retry, logs: query.logs, quit: query.quit },
  };
}

function navigate(current, url) {
  const event = {
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
  };
  current.webContents.emit('will-navigate', event, url);
  return event.defaultPrevented;
}

function windowSummary(current) {
  return {
    kind: isStartup(current) ? 'startup' : 'main',
    destroyed: current.destroyed,
    visible: current.visible,
    minimized: current.minimized,
    showCount: current.showCount,
    focusCount: current.focusCount,
    restoreCount: current.restoreCount,
    loadedURL: current.webContents.loadedURL,
  };
}

let result;
if (scenario === 'main-load-fail') {
  state.failNextLoadURL = true;
  const startup = await waitFor(startupWindow, 'startup window');
  const failedView = await waitFor(() => {
    const view = startupView(startup);
    return view.state === 'error' ? view : null;
  }, 'error view after main load failure');
  const afterFailure = state.windows.map(windowSummary);
  const blockedInvalid = navigate(startup, 'https://evil.test/');
  assert(blockedInvalid, 'invalid startup navigation was not prevented');
  assert(navigate(startup, 'opendirector://startup/action/retry'), 'retry navigation was not prevented');
  const main = await waitFor(() => mainWindows().find(current => !current.destroyed && isMain(current)), 'main window after retry');
  await waitFor(() => startup.destroyed, 'startup window destruction');
  result = {
    failedView,
    afterFailure,
    afterRetry: state.windows.map(windowSummary),
    mainLoaded: main.webContents.loadedURL,
    hosts: hostCount(),
    hostLog: hostLog(),
    ipcHandlers: [...state.ipcHandlers.keys()],
  };
} else if (scenario === 'hidden-failure') {
  const startup = await waitFor(startupWindow, 'startup window');
  startup.hide();
  startup.minimize();
  const before = { show: startup.showCount, focus: startup.focusCount, restore: startup.restoreCount };
  const errorView = await waitFor(() => {
    const view = startupView(startup);
    return view.state === 'error' ? view : null;
  }, 'error view');
  const presented = {
    visible: startup.visible,
    minimized: startup.minimized,
    showDelta: startup.showCount - before.show,
    focusDelta: startup.focusCount - before.focus,
    restoreDelta: startup.restoreCount - before.restore,
  };
  const closePrevented = startup.close();
  await waitFor(() => app.exited, 'app quit after closing error window');
  result = {
    errorView,
    presented,
    closePrevented,
    appExited: app.exited,
    windows: state.windows.map(windowSummary),
    hosts: hostCount(),
    hostLog: hostLog(),
  };
} else if (scenario === 'quit-slow') {
  const startup = await waitFor(startupWindow, 'startup window');
  assert(navigate(startup, 'opendirector://startup/action/quit'), 'quit navigation was not prevented');
  await waitFor(() => app.exited, 'app quit while Host preparation is pending');
  await delay(900);
  result = {
    appExited: app.exited,
    hosts: hostCount(),
    hostLog: hostLog(),
    windows: state.windows.map(windowSummary),
  };
} else {
  throw new Error(`Unknown scenario: ${scenario}`);
}

process.stdout.write(JSON.stringify(result));
process.exit(0);

function assert(value, message) {
  if (!value) throw new Error(message);
}
