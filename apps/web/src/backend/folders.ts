export type FolderKey = "OPENDIRECTOR_ROOT" | "HF_HOME";
export const folderTitles = {
  OPENDIRECTOR_ROOT: "settings.workspace",
  HF_HOME: "settings.hfHome",
} as const;
export type FolderLocations = Partial<Record<FolderKey, WorkspaceLocation>>;

export type FolderSource = "user" | "default" | FolderKey | "HF_HUB_CACHE" | "XDG_CACHE_HOME" | "OPENDIRECTOR_DESKTOP_DATA" | "OPENDIRECTOR_PROJECT_HOME";

export interface DiskSpace {
  freeBytes: number;
  totalBytes: number;
}

interface WorkspaceLocation {
  disk?: DiskSpace | null;
  nextDisk?: DiskSpace | null;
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
