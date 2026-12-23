import { EventEmitter } from 'node:events';

export const state = {
  windows: [],
  dialogs: [],
  openedPaths: [],
  ipcHandlers: new Map(),
  failNextLoadURL: false,
};

export const app = new EventEmitter();
const paths = new Map();
app.name = 'OpenDirector';
app.isPackaged = false;
app.quitCalls = 0;
app.exited = false;
app.setName = name => { app.name = name; };
app.setPath = (key, value) => { paths.set(key, value); };
app.getPath = key => {
  if (paths.has(key)) return paths.get(key);
  if (key === 'userData') {
    const value = process.env.FAKE_USER_DATA;
    paths.set(key, value);
    return value;
  }
  return process.env.FAKE_DATA_DIR || '/tmp';
};
app.getLocale = () => process.env.FAKE_LOCALE || 'en-US';
app.getVersion = () => '0.1.9';
app.requestSingleInstanceLock = () => true;
app.whenReady = () => Promise.resolve();
app.quit = () => {
  app.quitCalls += 1;
  const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
  app.emit('before-quit', event);
  if (!event.defaultPrevented) {
    app.exited = true;
    app.emit('will-quit');
    app.emit('quit');
  }
};

export class BrowserWindow extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = options;
    this.title = options.title || '';
    this.destroyed = false;
    this.visible = !!options.show;
    this.minimized = false;
    this.focused = false;
    this.showCount = 0;
    this.focusCount = 0;
    this.restoreCount = 0;
    this.closeCount = 0;
    this.webContents = new EventEmitter();
    const contents = this.webContents;
    contents.sent = [];
    contents.executed = [];
    contents.mainFrame = { url: '' };
    contents.windowOpenHandler = null;
    contents.send = (channel, value) => { contents.sent.push([channel, value]); };
    contents.executeJavaScript = async code => { contents.executed.push(code); };
    contents.isLoadingMainFrame = () => false;
    contents.setWindowOpenHandler = handler => { contents.windowOpenHandler = handler; };
    contents.getURL = () => contents.mainFrame.url;
    contents.loadFile = async (file, options = {}) => {
      contents.loadedFile = file;
      contents.loadedQuery = options.query || {};
      const url = new URL('file://' + file);
      for (const [key, value] of Object.entries(options.query || {})) url.searchParams.set(key, String(value));
      contents.mainFrame.url = url.href;
      contents.emit('did-finish-load');
    };
    contents.loadURL = async url => {
      if (state.failNextLoadURL) {
        state.failNextLoadURL = false;
        throw new Error('ERR_FAKE_LOAD_FAILED');
      }
      contents.loadedURL = url;
      contents.mainFrame.url = url;
      contents.emit('did-finish-load');
    };
    state.windows.push(this);
  }

  loadFile(file, options) { return this.webContents.loadFile(file, options); }
  loadURL(url) { return this.webContents.loadURL(url); }
  show() { this.visible = true; this.showCount += 1; }
  focus() { this.focused = true; this.focusCount += 1; }
  restore() { this.minimized = false; this.restoreCount += 1; }
  hide() { this.visible = false; }
  minimize() { this.minimized = true; }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.visible = false;
    this.emit('closed');
  }
  close() {
    const event = { defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    this.closeCount += 1;
    this.emit('close', event);
    if (!event.defaultPrevented) this.destroy();
    return event.defaultPrevented;
  }
  isDestroyed() { return this.destroyed; }
  isMinimized() { return this.minimized; }
  isVisible() { return this.visible; }
  isFullScreen() { return false; }
  removeMenu() {}
  setMenuBarVisibility(value) { this.menuBarVisible = value; }
  setTitleBarOverlay() {}
  setTitle(value) { this.title = value; }
  setVibrancy() {}
  setBackgroundColor() {}
}

export const dialog = {
  showMessageBox: async (...args) => {
    state.dialogs.push(args);
    return { response: 1 };
  },
};

export const ipcMain = new EventEmitter();
ipcMain.handle = (channel, handler) => {
  if (state.ipcHandlers.has(channel)) {
    throw new Error(`Attempted to register a second handler for '${channel}'`);
  }
  state.ipcHandlers.set(channel, handler);
};

export const Menu = {
  buildFromTemplate: template => ({ template, popup() {}, getMenuItemById: () => null }),
  setApplicationMenu: () => {},
};
export const net = { fetch: async () => new Response(null, { status: 503 }) };
export const powerMonitor = new EventEmitter();
export const protocol = { registerSchemesAsPrivileged: () => {}, handle: () => {} };
export const session = {
  fromPartition: () => {
    const current = new EventEmitter();
    current.setPermissionCheckHandler = () => {};
    current.setPermissionRequestHandler = () => {};
    current.protocol = { handle: () => {} };
    return current;
  },
};
export const shell = {
  openPath: async path => {
    state.openedPaths.push(path);
    return process.env.FAKE_OPENPATH_ERROR || '';
  },
  openExternal: async () => {},
};
export const nativeTheme = { shouldUseDarkColors: false, themeSource: 'system' };
