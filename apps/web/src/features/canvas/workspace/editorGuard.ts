export interface EditorGuardHandle {
  prepareClose?: () => Promise<boolean>;
  prepareAssistant?: () => Promise<boolean>;
}

export interface EditorGuardController {
  register: (guard: EditorGuardHandle | null) => void;
  clear: () => void;
  requestClose: () => boolean | Promise<boolean>;
  prepareForAssistant: () => Promise<boolean>;
}

export function createEditorGuardController(
  closeEditor: () => boolean | void,
): EditorGuardController {
  let activeGuard: EditorGuardHandle | null = null;

  return {
    register(guard) {
      activeGuard = guard;
    },
    clear() {
      activeGuard = null;
    },
    requestClose() {
      const guard = activeGuard;
      const prepare = guard?.prepareClose;
      if (!prepare) {
        return closeEditor() !== false;
      }
      return Promise.resolve(prepare()).then((allowed) => {
        if (!allowed || activeGuard !== guard) return false;
        return closeEditor() !== false;
      });
    },
    async prepareForAssistant() {
      const prepare = activeGuard?.prepareAssistant;
      return prepare ? await prepare() : true;
    },
  };
}
