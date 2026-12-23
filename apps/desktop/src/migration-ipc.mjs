export function createMigrationIpc(ipcMain) {
  let registered = false;
  let active;
  return {
    set(handler) {
      active = handler;
      if (!registered) {
        registered = true;
        ipcMain.handle('migration:action', (event, action, value) =>
          active ? active(event, action, value) : undefined);
      }
    },
    clear(handler) {
      if (active === handler) active = undefined;
    },
  };
}
