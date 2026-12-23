import { z } from 'zod';
import { app, BrowserWindow, dialog, ipcMain, Menu, net, powerMonitor, protocol, session, shell, nativeTheme } from 'electron';
import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { migrationWizard } from './migration-wizard.mjs';
import { migrationMessages } from './migration-locale.mjs';
import { createUpdates } from './updates.mjs';
import { Host, ownedURL, proxyRequest, trustedSenderEvent, videoPlayback } from './host.mjs';
import { resolveHostEnv } from './environment.mjs';
import { messages, localeFor } from './locale.mjs';
import { createStartupController, presentWindow, startupActionFromURL, startupView, startupWindowCloseAction } from './startup.mjs';
import { commandPath } from './command.mjs';
import { showCommandGuide } from './command-guide.mjs';
import { permissionGranted } from './permissions.mjs';

app.setName('OpenDirector');
const desktopChrome = ['darwin', 'win32'].includes(process.platform);
const captionHeight = 48;
const here = dirname(fileURLToPath(import.meta.url));
const runtime = app.isPackaged ? join(process.resourcesPath, 'runtime') : join(here, '..', 'runtime');
const isolated = process.env.OPENDIRECTOR_DESKTOP_DATA;
if (isolated) app.setPath('userData', isolated);
protocol.registerSchemesAsPrivileged([{ scheme: 'opendirector', privileges: {
  standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true,
} }]);
let host;
const playback = videoPlayback();
let window;
let startupWindow;
let startupController;
let ownedSession;
let projectSubscription;
let migration;
let workspace;
let migrationAvailable = false;
let preferredLegacyProject;
let managingCommand = false;
let exporting = false;
let quitting = false;
let quitPending = false;
let pendingActivation = false;
let locale = localeFor(app.getLocale());
const text = () => messages[locale];
const userData = app.getPath('userData');
const logs = join(userData, 'logs');
const deferredMigration = join(userData, 'legacy-migration-deferred');
let migrationDeferred = false;
mkdirSync(logs, { recursive: true });
const logFile = join(logs, 'desktop.log');
const log = createWriteStream(logFile, { flags: 'a', mode: 0o600 });
try { locale = localeFor(readFileSync(join(userData, 'locale'), 'utf8')); }
catch (error) { if (error.code !== 'ENOENT') log.write(`Locale read failed: ${error.message}\n`); }

try { migrationDeferred = readFileSync(deferredMigration, 'utf8') === 'true'; }
catch (error) { if (error.code !== 'ENOENT') log.write('Legacy migration preference could not be read\n'); }

const updates = createUpdates({
  directory: userData, packaged: app.isPackaged, current: app.getVersion(),
  log: message => log.write(`Updates: ${message}\n`),
  notify: snapshot => {
    if (window && !window.isDestroyed()) window.webContents.send('updates:changed', snapshot);
  },
});

const quitRequest = process.argv.find(arg => arg.startsWith('--opendirector-quit='));
if (!app.requestSingleInstanceLock(quitRequest ? { quitRequest } : {}) || quitRequest) app.quit();
else {
  app.on('second-instance', (_event, _argv, _directory, data) => {
    if (!data?.quitRequest) return showMainWindow();
    if (host?.child.pid && data.quitRequest === `--opendirector-quit=${process.pid},${host.child.pid}`) app.quit();
  });
  app.on('activate', showMainWindow);
  app.whenReady().then(start).catch(fatal);
}

function liveWindow() {
  return window && !window.isDestroyed() ? window : null;
}

function showMainWindow() {
  if (quitting) return;
  if (startupController) {
    startupController.present();
    return;
  }
  pendingActivation = true;
}

function destroyMainWindow() {
  for (const current of [liveWindow(), startupWindow]) {
    if (current && !current.isDestroyed()) current.destroy();
  }
  window = undefined;
  startupWindow = undefined;
}

function trusted(event) {
  return trustedSenderEvent(event, liveWindow());
}
ipcMain.on('desktop:locale', (event, value) => {
  if (!trusted(event) || !['en-US', 'zh-CN'].includes(value)) return;
  locale = value;
  writeFileSync(join(userData, 'locale'), value, { mode: 0o600 });
  migration?.localize();
  menu();
});
ipcMain.on('desktop:theme', (event, value) => {
  if (trusted(event) && ['light', 'dark'].includes(value)) { nativeTheme.themeSource = value;
    if (process.platform === 'win32') window.setTitleBarOverlay(windowsCaption());
    applyBackdrop(); }
});
ipcMain.on('desktop:session', (event, value) => {
  const parsed = z.uuid().safeParse(value);
  if (trusted(event) && parsed.success) host.registerSession(parsed.data);
});
ipcMain.handle('desktop:video-playback', (event, project, asset, revision) => {
  if (trusted(event)) return playback.issue(project, asset, revision);
});
ipcMain.on('desktop:legacy-project', (event, value) => {
  const parsed = z.uuid().safeParse(value);
  if (trusted(event) && parsed.success) preferredLegacyProject ??= parsed.data;
});
ipcMain.on('desktop:exporting', (event, value) => {
  if (trusted(event) && typeof value === 'boolean') exporting = value;
});

function migrationAction() {
  return { label: migrationMessages[locale].title, click: () => migration?.open(),
    enabled: !!migration && migrationAvailable };
}

ipcMain.handle('updates:snapshot', event => trusted(event) && updates.snapshot());
ipcMain.handle('updates:check', event => trusted(event) && updates.check());
ipcMain.handle('updates:automatic', (event, value) =>
  trusted(event) && typeof value === 'boolean' && updates.setAutomatic(value));
ipcMain.handle('updates:skip', (event, version) =>
  trusted(event) && typeof version === 'string' && updates.skip(version));
ipcMain.handle('updates:open', async (event, kind, version) => {
  if (!trusted(event) || !['download', 'release', 'releases'].includes(kind)) return false;
  const url = updates.target(kind, version);
  if (!url) return false;
  try {
    await shell.openExternal(url);
    return true;
  } catch {
    return false;
  }
});

function checkUpdatesItem() {
  return { id: 'check-updates', label: text().checkUpdates, click: () => {
    if (!window || window.isDestroyed()) return;
    window.show();
    window.webContents.send('updates:menu');
    void updates.check();
  } };
}

function commandAction() {
  return { label: text().command, click: manageCommand };
}

function desktopActions() {
  return [
    checkUpdatesItem(),
    migrationAction(),
    commandAction(),
    { label: text().data, enabled: !!workspace, click: () => shell.openPath(workspace) },
    { label: text().logs, click: () => shell.openPath(logs) },
  ];
}

ipcMain.on('desktop:more', event => {
  if (trusted(event) && desktopChrome) Menu.buildFromTemplate(desktopActions()).popup({ window });
});

function windowsCaption() {
  const dark = nativeTheme.shouldUseDarkColors;
  return { height: captionHeight, color: dark ? '#141414' : '#f7f8fa', symbolColor: dark ? '#eceef2' : '#30343c' };
}

function menu() {
  const editing = ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll'].map(role => ({ role, label: text()[role] }));
  const view = [
    { role: 'togglefullscreen', label: text().fullscreen },
    { role: 'toggleDevTools', label: text().devtools },
  ];
  const quit = { label: text().quit, accelerator: 'CmdOrCtrl+Q', click: () => app.quit() };
  const shortcuts = [...editing, ...view, quit].map(item => ({ ...item, visible: false, acceleratorWorksWhenHidden: true }));
  if (process.platform === 'win32') {
    Menu.setApplicationMenu(Menu.buildFromTemplate(shortcuts));
    return;
  }
  const about = { role: 'about', label: text().app };
  Menu.setApplicationMenu(Menu.buildFromTemplate(process.platform === 'darwin' ? [
    { label: text().app, submenu: [about, checkUpdatesItem(), migrationAction(), commandAction(), quit, ...shortcuts.slice(0, -1)] },
  ] : [
    { label: text().app, submenu: [about, ...desktopActions(), quit] },
    { label: text().edit, submenu: editing },
    { label: text().view, submenu: view },
  ]));
}

async function manageCommand() {
  if (managingCommand) return;
  managingCommand = true;
  try {
    await showCommandGuide({
      show: options => dialog.showMessageBox(window, options),
      text: text(),
      destination: commandPath(homedir()),
      launcher: join(runtime, 'bin', process.platform === 'win32' ? 'opendirector.cmd' : 'opendirector'),
      log,
    });
  } finally {
    managingCommand = false;
  }
}

function startupViewFor(state, detail = '') {
  return startupView({
    locale, state, detail, messages, logFile,
    theme: nativeTheme.shouldUseDarkColors ? 'dark' : 'light',
  });
}

const startupViews = new WeakMap();

function applyStartupView(current, view) {
  if (!current || current.isDestroyed()) return;
  startupViews.set(current, view);
  if (current.webContents.isLoadingMainFrame?.()) return;
  void current.webContents.executeJavaScript(`window.startupUpdate?.(${JSON.stringify(view)});`)
    .catch(error => log.write(`Startup page update failed: ${error.message}\n`));
}

function createStartupWindow(view) {
  const current = new BrowserWindow({
    width: 520, height: 360, minWidth: 420, minHeight: 300, show: true,
    title: 'OpenDirector', autoHideMenuBar: true,
    backgroundColor: view.theme === 'dark' ? '#141414' : '#f7f8fa',
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true },
  });
  startupWindow = current;
  current.setMenuBarVisibility(false);
  current.removeMenu();
  startupViews.set(current, view);
  current.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  current.webContents.on('will-navigate', (event, url) => {
    const action = startupActionFromURL(url);
    event.preventDefault();
    if (action) void startupController?.perform(action);
  });
  current.webContents.on('did-finish-load', () => {
    const latest = startupViews.get(current);
    if (latest) applyStartupView(current, latest);
  });
  current.webContents.on('render-process-gone', (_event, { reason, exitCode }) => {
    log.write(`Startup page exited: reason=${reason} exitCode=${exitCode}\n`);
  });
  current.on('close', event => {
    if (quitting) return;
    event.preventDefault();
    if (startupWindowCloseAction(startupController?.state) === 'quit') {
      void startupController?.perform('quit');
    } else {
      current.hide();
    }
  });
  current.on('closed', () => {
    startupViews.delete(current);
    if (startupWindow === current) startupWindow = undefined;
  });
  void current.loadFile(join(here, 'startup.html'), { query: {
    locale: view.locale, theme: view.theme, state: view.state,
    title: view.title, detail: view.detail,
    retry: view.strings.retry, logs: view.strings.logs, quit: view.strings.quit,
  } }).catch(error => log.write(`Startup page failed to load: ${error.message}\n`));
  if (pendingActivation) {
    pendingActivation = false;
    presentWindow(current);
  }
  return current;
}

function updateStartupWindow(current, view) {
  applyStartupView(current, view);
}

function configureOwnedSession() {
  if (ownedSession) return ownedSession;
  ownedSession = session.fromPartition('persist:opendirector');
  ownedSession.setPermissionCheckHandler((_contents, permission, requestingOrigin) =>
    permissionGranted(permission, requestingOrigin));
  ownedSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const live = liveWindow();
    const renderer = live !== null && contents === live.webContents && details.isMainFrame;
    callback(renderer && (permission === 'fullscreen' ?
      ownedURL(details.requestingUrl) : permissionGranted(permission, details.requestingUrl)));
  });
  ownedSession.protocol.handle('opendirector', request => proxyRequest(request, host, async (url, options) => {
    const pathname = new URL(url).pathname;
    if (options.method === 'GET' && /^\/api\/creation\/projects\/[^/]+\/subscribe$/.test(pathname)) {
      // Chromium can leave the upstream stream open after the renderer switches projects.
      projectSubscription?.abort();
      projectSubscription = new AbortController();
      options.signal = AbortSignal.any([options.signal, projectSubscription.signal]);
    }
    // Electron net.fetch buffers request streams internally. The private Host
    // upload uses Node fetch to send the body incrementally over loopback.
    // Asset reads use it too so large response bodies reach the renderer.
    const assetMedia = options.method === 'GET' &&
      /^\/api\/creation\/projects\/[^/]+\/assets\/[^/]+\/content$/.test(pathname);
    return options.duplex || assetMedia ? fetch(url, options) : net.fetch(url, options);
  }, playback));
  ownedSession.on('will-download', (_event, item) => item.setSaveDialogOptions({ title: text().save }));
  return ownedSession;
}

async function openApplication({ host: activeHost, ready, startupWindow: startWindow }) {
  ({ workspace, migrationAvailable } = ready);
  const owned = configureOwnedSession();
  const mainWindow = new BrowserWindow({ width: 1440, height: 960, minWidth: 800, minHeight: 600, show: false, title: 'OpenDirector',
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 18 },
      vibrancy: 'sidebar', visualEffectState: 'active', backgroundColor: '#00000000' } : {}),
    ...(process.platform === 'win32' ? { titleBarStyle: 'hidden', titleBarOverlay: windowsCaption() } : {}),
    webPreferences: { session: owned, preload: join(here, 'preload.cjs'), nodeIntegration: false,
      contextIsolation: true, sandbox: true, webSecurity: true },
  });
  window = mainWindow;
  try {
    mainWindow.on('closed', () => {
      projectSubscription?.abort();
      projectSubscription = undefined;
      if (window === mainWindow) window = undefined;
    });
    if (process.platform === 'win32') mainWindow.setMenuBarVisibility(false);
    if (desktopChrome) {
      const fullscreen = value => liveWindow()?.webContents.send('desktop:fullscreen', value);
      mainWindow.on('enter-full-screen', () => fullscreen(true));
      mainWindow.on('leave-full-screen', () => fullscreen(false));
      mainWindow.webContents.on('did-finish-load', () => { if (liveWindow()) fullscreen(mainWindow.isFullScreen()); });
      if (process.platform === 'darwin') {
        for (const event of ['minimize', 'hide', 'restore', 'show']) mainWindow.on(event, applyBackdrop);
      }
    }
    const traceURL = url => {
      const target = new URL(url);
      return ownedURL(url) && target.pathname === '/' && target.searchParams.has('traceProject');
    };
    mainWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (traceURL(url)) {
        const trace = new BrowserWindow({
          parent: mainWindow, width: 1100, height: 760,
          webPreferences: { session: owned, nodeIntegration: false,
            contextIsolation: true, sandbox: true, webSecurity: true },
        });
        if (process.platform !== 'darwin') trace.removeMenu();
        trace.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
        trace.webContents.on('will-navigate', (event, target) => {
          if (!traceURL(target)) event.preventDefault();
        });
        void trace.loadURL(url).catch(error => {
          log.write(`Trace window failed: ${error.message}\n`);
          if (!trace.isDestroyed()) trace.destroy();
        });
      } else if (new URL(url).protocol === 'https:') {
        void shell.openExternal(url);
      }
      return { action: 'deny' };
    });
    mainWindow.webContents.on('will-navigate', (event, url) => { if (!ownedURL(url)) event.preventDefault(); });
    mainWindow.webContents.on('render-process-gone', (_event, { reason, exitCode }) => {
      exporting = false;
      log.write(`Renderer exited: reason=${reason} exitCode=${exitCode}\n`);
    });
    mainWindow.on('close', event => { if (!quitting) { event.preventDefault(); mainWindow.hide(); } });
    migration = migrationWizard({
      parent: mainWindow, host: activeHost, getLocale: () => locale, log,
      preferredProject: () => preferredLegacyProject,
      deferred: () => migrationDeferred,
      setDeferred: value => {
        if (value === migrationDeferred) return;
        migrationDeferred = value;
        try { writeFileSync(deferredMigration, String(value), { mode: 0o600 }); }
        catch { log.write('Legacy migration preference could not be saved\n'); }
      },
      onPublished: () => setImmediate(() => {
        liveWindow()?.webContents.send('desktop:migration-done');
      }),
      onClose: () => { if (!quitting) liveWindow()?.focus(); },
    });
    menu();
    await mainWindow.loadURL('opendirector://app/');
    if (quitting || mainWindow.isDestroyed()) {
      if (!mainWindow.isDestroyed()) mainWindow.destroy();
      return;
    }
    if (startWindow && !startWindow.isDestroyed()) startWindow.destroy();
    showMainWindow();
    if (migrationAvailable && !process.argv.includes('--smoke')) {
      void migration.open({ automatic: true });
    }
    return mainWindow;
  } catch (error) {
    migration?.destroy();
    migration = undefined;
    if (!mainWindow.isDestroyed()) mainWindow.destroy();
    if (window === mainWindow) window = undefined;
    throw error;
  }
}

async function quitFromStartup() {
  if (quitting) return;
  quitting = true;
  migration?.destroy();
  destroyMainWindow();
  try {
    await host?.stop();
  } finally {
    host = undefined;
    app.quit();
  }
}

async function start() {
  startupController = createStartupController({
    createStartupWindow,
    updateStartupWindow,
    destroyWindow: current => {
      if (!current || current.isDestroyed()) return;
      current.destroy();
      if (startupWindow === current) startupWindow = undefined;
    },
    startHost: async () => {
      log.write('Startup: preparing local service\n');
      const manifest = JSON.parse(readFileSync(join(runtime, 'manifest.json'), 'utf8'));
      if (typeof manifest.python !== 'string' || manifest.python.startsWith('/') || manifest.python.split(/[\\/]/).includes('..')) throw new Error('Invalid runtime Python path');
      if (manifest.version !== 1 || manifest.platform !== process.platform || manifest.arch !== process.arch) throw new Error('Runtime platform does not match this application');
      const hostEnv = await resolveHostEnv({ runtimeBin: join(runtime, 'bin'), log });
      if (quitting) return { host: undefined, ready: Promise.resolve() };
      hostEnv.OPENDIRECTOR_DESKTOP_USER_DATA = userData;
      const candidate = new Host({ python: join(runtime, manifest.python), log,
        env: { ...hostEnv, OPENDIRECTOR_DESKTOP_EXECUTABLE: process.execPath }, updates,
        onExit: () => { if (!quitting) void fatal(new Error(text().interrupted)); },
      });
      host = candidate;
      log.write('Startup: local service spawned\n');
      return { host: candidate, ready: candidate.ready };
    },
    stopHost: async failed => {
      try { await failed?.stop(); } finally { if (host === failed) host = undefined; }
    },
    openMain: openApplication,
    openDiagnostics: async () => {
      const error = await shell.openPath(logs);
      if (error) log.write(`Could not open diagnostics folder: ${error}\n`);
    },
    quit: quitFromStartup,
    viewFor: startupViewFor,
    getMainWindow: liveWindow,
    log: message => log.write(`${message}\n`),
    isQuitting: () => quitting,
  });
  const starting = startupController.start();
  void updates.start();
  powerMonitor.on('resume', updates.resume);
  app.once('will-quit', updates.stop);
  menu();
  await starting;
  if (quitting) return;
  if (process.argv.includes('--smoke')) {
    try {
      if (!liveWindow()) throw new Error('Desktop did not reach the main window');
      const { smokeWindow } = await import('../scripts/smoke-window.mjs');
      const result = await smokeWindow({ window, host, getLocale: () => locale });
      for (const event of ['activate', 'second-instance']) {
        window.hide();
        app.emit(event);
        if (!window.isVisible()) throw new Error('Live window did not reopen on ' + event);
      }
      quitting = true;
      destroyMainWindow();
      app.emit('activate');
      app.emit('second-instance');
      result.reactivationDuringShutdown = true;
      if (!(await host.stop())) throw new Error('Host exited without confirming session cleanup');
      log.write(`smoke ${JSON.stringify(result)}\n`, error => app.exit(error ? 1 : 0));
    } catch (error) {
      log.write('Desktop smoke test failed\n');
      // CI receives assertion details on stderr. The persistent log contains
      // only a fixed message because errors can include Host response data.
      console.error(error);
      quitting = true;
      destroyMainWindow();
      await host?.stop();
      app.exit(1);
    }
  }
}

function applyBackdrop() {
  if (process.platform !== 'darwin' || !window || window.isDestroyed()) return;
  if (window.isMinimized() || !window.isVisible()) {
    window.setVibrancy(null);
    window.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#202022' : '#eeeef1');
  } else {
    window.setVibrancy('sidebar');
    window.setBackgroundColor('#00000000');
  }
}

async function fatal(error) {
  if (quitting) return;
  log.write(`Host failure: ${error.message}\n`);
  migration?.destroy();
  await host?.stop();
  if (process.argv.includes('--smoke')) { app.exit(1); return; }
  await dialog.showMessageBox({ type: 'error', message: text().startup, detail: `${error.message}\n${logFile}`, buttons: [text().close] });
  quitting = true;
  app.quit();
}

// Keep Electron alive until the explicit quit path finishes stopping the Host.
app.on('window-all-closed', () => {});

app.on('before-quit', event => {
  if (quitting) return;
  event.preventDefault();
  if (quitPending) return;
  quitPending = true;
  void (async () => {
    try {
      const state = await host?.inspect();
      if (exporting || state === null || state && (state.agents || state.generations || state.tools)) {
        const { response } = await dialog.showMessageBox({ type: 'warning', message: text().running,
          buttons: [text().cancel, text().quit], defaultId: 0, cancelId: 0 });
        if (response !== 1) return;
      }
      quitting = true;
      migration?.destroy();
      destroyMainWindow();
      await host?.stop();
      app.quit();
    } finally { quitPending = false; }
  })();
});
