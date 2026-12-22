export type FolderKey = "OPENDIRECTOR_ROOT" | "HF_HOME" | "COMFY_RUNTIME_ROOT";
export const folderTitles = {
  OPENDIRECTOR_ROOT: "settings.workspace",
  HF_HOME: "settings.hfHome",
  COMFY_RUNTIME_ROOT: "settings.comfyRuntime",
} as const;
export type FolderLocations = Partial<Record<FolderKey, WorkspaceLocation>>;

export type FolderSource = "user" | "default" | FolderKey | "LOCALAPPDATA" | "OPENDIRECTOR_LOCAL_MODELS_ROOT" | "HF_HUB_CACHE" | "XDG_CACHE_HOME" | "OPENDIRECTOR_DESKTOP_DATA" | "OPENDIRECTOR_PROJECT_HOME";

interface WorkspaceLocation {
  source: FolderSource;
  nextSource: FolderSource;
  cacheSource?: FolderSource;
  nextCacheSource?: FolderSource;
  cache?: string;
  nextCache?: string;
  current: string;
  next: string;
  custom: boolean;
  restartRequired: boolean;
  change: "folder" | "cache" | null;
  projectsRoot?: string;
  stateRoot?: string;
}

export function workspaceFolderControls({
  key,
  location,
  deployment = false,
}: {
  key: FolderKey;
  location: WorkspaceLocation;
  deployment?: boolean;
}) {
  const overridden = key === "OPENDIRECTOR_ROOT" && !!location.projectsRoot;
  const deploymentBlocked = deployment && key === "OPENDIRECTOR_ROOT";
  return {
    overridden,
    canChoose: !overridden && !deploymentBlocked,
    canReset: !overridden && location.custom && !deploymentBlocked,
    overrideNote: overridden ? { path: location.projectsRoot!, state: location.stateRoot ?? location.current } : null,
  };
}

export interface Location {
  kind: "home" | "system" | "volumes" | "drive" | "folder";
  name?: string;
  path: string;
}

export interface Listing {
  path: string;
  places: Location[];
  trail: Location[];
  children: { name: string; path: string }[];
}
