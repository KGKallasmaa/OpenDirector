import { workspaceFolderControls } from "../../backend/folders";
import type { FolderKey, FolderLocations, FolderSource } from "../../backend/folders";
import { useEffect, useState } from "react";
import { FolderPicker } from "./FolderPicker";
import { CanvasIcon } from "./CanvasIcon";
import { errorMessage, json, request as apiRequest } from "../../backend/api";
import { useI18n } from "../../i18n/I18nProvider";

export function WorkspaceSettings({ deployment = false }: { deployment?: boolean }) {
  const { t } = useI18n();
  const [locations, setLocations] = useState<FolderLocations>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState<FolderKey | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    apiRequest<FolderLocations>("/settings/folders", { signal: controller.signal })
      .then(setLocations)
      .catch(reason => {
        if (!controller.signal.aborted) setError(errorMessage(reason));
      });
    return () => controller.abort();
  }, []);

  async function save(key: FolderKey, value: string | null) {
    setBusy(true);
    setError("");
    try {
      setLocations(await apiRequest<FolderLocations>("/settings/folders", json("PUT", { key, path: value })));
      setEditing(null);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  }

  function sourceLabel(source: FolderSource, compact = false) {
    if (source === "user") return t("settings.folderUser");
    if (source === "default") return t("settings.folderDefault");
    return compact ? t("settings.folderEnvShort") : t("settings.folderEnv", { variable: source });
  }

  const fields = [
    ["OPENDIRECTOR_ROOT", "settings.workspace", "settings.workspaceHint"],
    ["HF_HOME", "settings.hfHome", "settings.hfHomeHint"],
    ["COMFY_RUNTIME_ROOT", "settings.comfyRuntime", "settings.comfyRuntimeHint"],
  ] as const;
  return (
    <>
      {fields.map(([key, label, hint]) => {
        const location = locations?.[key];
        if (!location) return null;
        const controls = workspaceFolderControls({ key, location, deployment });
        return (
          <div key={key} className="cw-settings-field cw-workspace-field" role="group" aria-label={t(label)}>
            <div className="cw-folder-info">
              <details open={deployment}>
                <summary onKeyDown={event => {
                  if (event.key === " ") event.stopPropagation();
                }}>
                  <strong>{t(label)}</strong>
                  <span className="cw-folder-path">{location.current}</span>
                  <span className="cw-folder-source">{sourceLabel(location.source, true)}</span>
                  <CanvasIcon name="chevronDown" size={14} />
                </summary>
                <p>{t("settings.folderCurrent", { source: sourceLabel(location.source) })}</p>
                {location.cache && location.cacheSource && (
                  <p>{t("settings.hfCache", { path: location.cache, source: sourceLabel(location.cacheSource) })}</p>
                )}
                <p>{t(hint)}</p>
                {location.custom && !editing && (controls.overrideNote || controls.canReset) && (
                  <button className="cw-settings-button cw-settings-button-quiet"
                    disabled={busy || !!controls.overrideNote} onClick={() => void save(key, null)}>
                    {t("settings.workspaceReset")}
                  </button>
                )}
              </details>
              {controls.overrideNote && (
                <p className="cw-settings-notice" role="note">
                  {t("settings.workspaceProjectsOverride", controls.overrideNote)}
                </p>
              )}
              {location.restartRequired && location.change === "folder" && location.nextCache && location.nextCacheSource && (
                <p>{t("settings.hfCacheNext", { path: location.nextCache, source: sourceLabel(location.nextCacheSource) })}</p>
              )}
              {location.restartRequired && (
                <p role="status">
                  {location.change === "folder"
                    ? t("settings.workspaceNext", { path: location.next, source: sourceLabel(location.nextSource) })
                    : location.nextCache && location.nextCacheSource && t("settings.hfCacheNext", {
                        path: location.nextCache, source: sourceLabel(location.nextCacheSource),
                      })}
                </p>
              )}
            </div>
            {(controls.canChoose || controls.overrideNote) && (
              <button className="cw-settings-button" disabled={busy || !!controls.overrideNote}
                onClick={() => { setError(""); setEditing(key); }}>
                {t("settings.workspaceChoose")}
              </button>
            )}
          </div>
        );
      })}
      {editing && <FolderPicker folderKey={editing} busy={busy} saveError={error}
        onSelect={value => void save(editing, value)}
        onClose={() => { setEditing(null); setError(""); }} />}
      {!editing && error && <div className="cw-settings-notice" role="alert">{error}</div>}
    </>
  );
}
