import type { DiskSpace, FolderKey, FolderLocations, FolderSource } from "../../backend/folders";
import { useEffect, useState } from "react";
import { FolderPicker } from "./FolderPicker";
import { CanvasIcon } from "./CanvasIcon";
import { errorMessage, json, request as apiRequest } from "../../backend/api";
import { useI18n } from "../../i18n/I18nProvider";

function capacity(bytes: number) {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let index = 0;
  while (bytes >= 1000 && index < units.length - 1) {
    bytes /= 1000;
    index++;
  }
  return `${Number(bytes.toFixed(bytes < 100 ? 1 : 0))} ${units[index]}`;
}

function FolderDisk({ disk }: { disk?: DiskSpace | null }) {
  const { t } = useI18n();
  if (disk === undefined) return null;
  if (!disk) return <span className="cw-folder-disk">{t("settings.diskUnavailable")}</span>;
  const available = disk.freeBytes / disk.totalBytes;
  const percent = Math.round(100 * (1 - available));
  const tone = available <= 0.1 ? "critical" : available <= 0.2 ? "low" : "normal";
  return (
    <span className="cw-folder-disk" data-tone={tone}>
      <span className="cw-disk-track" aria-hidden="true"><span style={{ width: `${percent}%` }} /></span>
      <span>{t("settings.diskSpace", { free: capacity(disk.freeBytes), total: capacity(disk.totalBytes) })}</span>
      <span className="cw-disk-used">{t("settings.diskUsed", { percent })}</span>
    </span>
  );
}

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
  ] as const;
  return (
    <>
      {fields.map(([key, label, hint]) => {
        const location = locations?.[key];
        if (!location) return null;
        return (
          <div key={key} className="cw-settings-field cw-workspace-field" role="group" aria-label={t(label)}>
            <div className="cw-folder-info">
              <details open={deployment}>
                <summary onKeyDown={event => {
                  if (event.key === " ") event.stopPropagation();
                }}>
                  <strong>{t(label)}</strong>
                  <span className="cw-folder-location">
                    <span className="cw-folder-path">{location.current}</span>
                    <FolderDisk disk={location.disk} />
                  </span>
                  <span className="cw-folder-source">{sourceLabel(location.source, true)}</span>
                  <CanvasIcon name="chevronDown" size={14} />
                </summary>
                <p>{t("settings.folderCurrent", { source: sourceLabel(location.source) })}</p>
                {location.cache && location.cacheSource && (
                  <p>{t("settings.hfCache", { path: location.cache, source: sourceLabel(location.cacheSource) })}</p>
                )}
                <p>{t(hint)}</p>
                {location.custom && !editing && (
                  <button className="cw-settings-button cw-settings-button-quiet" disabled={busy} onClick={() => void save(key, null)}>
                    {t("settings.workspaceReset")}
                  </button>
                )}
              </details>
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
                  <FolderDisk disk={location.nextDisk} />
                </p>
              )}
            </div>
            <button className="cw-settings-button" disabled={busy}
              onClick={() => { setError(""); setEditing(key); }}>
              {t("settings.workspaceChoose")}
            </button>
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
