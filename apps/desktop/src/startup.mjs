import { messages as defaultMessages } from './locale.mjs';

export function startupActionFromURL(value) {
  if (typeof value !== 'string') return null;
  const url = URL.parse(value);
  if (!url || url.protocol !== 'opendirector:' || url.hostname !== 'startup' ||
      url.port || url.username || url.password || url.search || url.hash) return null;
  const match = /^\/action\/(retry|logs|quit)$/.exec(url.pathname);
  return match ? match[1] : null;
}

function localizedStartupFailure(copy, detail) {
  if (detail === 'Host startup timed out') return copy.startupTimeout;
  const exited = /^Host exited \((.*)\)$/.exec(detail);
  if (exited) return copy.startupExited.replace('{code}', exited[1]);
  if (detail === 'Invalid runtime Python path') return copy.startupInvalidRuntime;
  if (detail === 'Runtime platform does not match this application') return copy.startupPlatformMismatch;
  if (detail === 'Host message exceeds the control limit') return copy.startupControlMessage;
  return copy.startupErrorSummary;
}

export function startupView({ locale, state, detail = '', theme = 'light', logFile = '', messages = defaultMessages }) {
  const resolvedLocale = locale && messages[locale] ? locale : 'en-US';
  const copy = messages[resolvedLocale];
  const error = state === 'error';
  return {
    locale: resolvedLocale,
    theme: theme === 'dark' ? 'dark' : 'light',
    state: error ? 'error' : 'starting',
    brand: copy.app,
    title: error ? copy.startup : copy.startupStarting,
    detail: error ? localizedStartupFailure(copy, detail) : copy.startupWaiting,
    guidance: error ? copy.startupRecovery : '',
    diagnostics: error && logFile ? {
      label: copy.startupDiagnosticsDetails,
      logLabel: copy.startupDiagnosticsLog,
      path: logFile,
      copyPath: copy.startupCopyPath,
      copied: copy.startupCopied,
    } : null,
    strings: {
      retry: copy.retry,
      logs: copy.logs,
      quit: copy.quit,
    },
  };
}

export function startupWindowCloseAction(state) {
  return state === 'error' ? 'quit' : 'hide';
}

export function presentWindow(current) {
  if (!current || current.isDestroyed?.()) return false;
  if (current.isMinimized?.()) current.restore?.();
  current.show?.();
  current.focus?.();
  return true;
}

export function createStartupController({
  createStartupWindow,
  updateStartupWindow = () => {},
  destroyWindow = current => current?.destroy?.(),
  startHost,
  openMain,
  stopHost,
  openDiagnostics,
  quit,
  viewFor,
  getMainWindow = () => null,
  log = () => {},
  isQuitting = () => false,
}) {
  let state = 'idle';
  let busy = false;
  let startupWindow;
  let host;
  let pendingPresent = false;
  let activeRun = Promise.resolve();

  function liveMainWindow() {
    const current = getMainWindow?.();
    return current && !current.isDestroyed?.() ? current : null;
  }

  function activeWindow() {
    if (startupWindow && !startupWindow.isDestroyed?.()) return startupWindow;
    return liveMainWindow();
  }

  function present() {
    if (isQuitting()) return;
    const current = activeWindow();
    if (!current) {
      pendingPresent = true;
      return;
    }
    presentWindow(current);
  }

  async function run() {
    if (busy || isQuitting()) return;
    busy = true;
    try {
      if (host) {
        const failed = host;
        log('Startup: stopping failed local service');
        await stopHost(failed);
        if (host === failed) host = undefined;
      }
      if (isQuitting()) return;
      const attempt = await startHost();
      if (isQuitting()) {
        if (attempt?.host) {
          log('Startup: stopping local service spawned during quit');
          await stopHost(attempt.host);
        }
        return;
      }
      host = attempt.host;
      log('Startup: local service spawned');
      const ready = await attempt.ready;
      if (isQuitting()) return;
      log('Startup: local service ready');
      await openMain({ host: attempt.host, ready, startupWindow });
      if (isQuitting()) return;
      state = 'ready';
      if (startupWindow && !startupWindow.isDestroyed?.()) destroyWindow(startupWindow);
      startupWindow = undefined;
    } catch (error) {
      if (isQuitting()) return;
      state = 'error';
      const detail = error?.message ?? String(error);
      log(`Startup: local service failed: ${detail}`);
      if (!startupWindow || startupWindow.isDestroyed?.()) {
        startupWindow = createStartupWindow(viewFor('error', detail));
      } else {
        updateStartupWindow(startupWindow, viewFor('error', detail));
      }
      presentWindow(startupWindow);
    } finally {
      busy = false;
    }
  }

  function start() {
    if (state !== 'idle') return activeRun;
    state = 'starting';
    startupWindow = createStartupWindow(viewFor('starting'));
    if (pendingPresent) {
      pendingPresent = false;
      presentWindow(startupWindow);
    }
    activeRun = run();
    return activeRun;
  }

  async function retry() {
    if (busy || state !== 'error' || isQuitting()) return;
    state = 'starting';
    log('Startup: retry requested');
    if (!startupWindow || startupWindow.isDestroyed?.()) {
      startupWindow = createStartupWindow(viewFor('starting'));
    } else {
      updateStartupWindow(startupWindow, viewFor('starting'));
    }
    return run();
  }

  async function perform(action) {
    if (action === 'retry') return retry();
    if (action === 'logs') {
      log('Startup: opening diagnostics folder');
      return openDiagnostics();
    }
    if (action === 'quit') {
      log('Startup: quit requested');
      return quit();
    }
  }

  return {
    start,
    retry,
    perform,
    present,
    get state() { return state; },
    get host() { return host; },
  };
}
