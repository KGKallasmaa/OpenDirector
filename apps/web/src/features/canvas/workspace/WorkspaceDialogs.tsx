import { lazy, Suspense, type RefObject } from "react";

import type { Translate } from "../../../i18n/I18nProvider.tsx";
import {
  subjectImportSelection,
  subjectTargetIdentity,
} from "../../library/subjectLibraryImport.ts";
import type { CanvasNode } from "../../providers/model.ts";
import type { SettingsModelKind } from "../../providers/ModelServiceForm";
import type { ExampleEntry } from "./example/exampleCatalog.ts";
import type { WorkspaceRuntime } from "./runtimeTypes.ts";
import { helpShortcuts, IconButton } from "./workspaceChrome.tsx";

const AssetLibraryDialog = lazy(() =>
  import("../../library/AssetLibraryDialog").then((m) => ({
    default: m.AssetLibraryDialog,
  })),
);
const SettingsDialog = lazy(() =>
  import("../SettingsDialog").then((m) => ({ default: m.SettingsDialog })),
);
const ExampleCanvasDialog = lazy(() =>
  import("./example/ExampleCanvasDialog.tsx").then((m) => ({
    default: m.ExampleCanvasDialog,
  })),
);
const SubjectImportDialog = lazy(() =>
  import("../../library/SubjectImportDialog").then((m) => ({
    default: m.SubjectImportDialog,
  })),
);

export interface WorkspaceDraftRetryDialogProps {
  retryDialog: RefObject<HTMLDialogElement | null>;
  retry: { id: string; unknown: string } | null;
  readOnly: boolean;
  t: Translate;
  onClearRetry: () => void;
  onFinalizeDraft: (id: string, unknown: string) => void;
}

export function WorkspaceDraftRetryDialog({
  retryDialog,
  retry,
  readOnly,
  t,
  onClearRetry,
  onFinalizeDraft,
}: WorkspaceDraftRetryDialogProps) {
  return (
    <dialog
      ref={retryDialog}
      className="cw-project-dialog"
      aria-labelledby="draft-retry-title"
      onClose={onClearRetry}
    >
      <h2 id="draft-retry-title">{t("generation.history.finalizeDraft")}</h2>
      <p>{t("generation.klingDraft.confirm")}</p>
      <div className="cw-project-dialog-actions">
        <button type="button" onClick={() => retryDialog.current?.close()}>
          {t("common.cancel")}
        </button>
        <button
          type="button"
          className="cw-danger-button"
          disabled={!retry || readOnly}
          onClick={() => {
            retryDialog.current?.close();
            if (retry) onFinalizeDraft(retry.id, retry.unknown);
          }}
        >
          {t("generation.klingDraft.retryPaid")}
        </button>
      </div>
    </dialog>
  );
}

export interface WorkspaceModalDialogsProps {
  rt: WorkspaceRuntime;
  settingsModelKind: SettingsModelKind | null;
  focusVideoLimit: boolean;
  canvasEntryActive: boolean;
  canvasModelReady: () => boolean;
  onResolveCanvasEntry: (ready: boolean) => void;
  onClearFocusVideoLimit: () => void;
  onClearSettingsModelKind: () => void;
  exampleEntries: ExampleEntry[] | null;
  onCloseExamples: () => void;
}

export function WorkspaceModalDialogs({
  rt,
  settingsModelKind,
  focusVideoLimit,
  canvasEntryActive,
  canvasModelReady,
  onResolveCanvasEntry,
  onClearFocusVideoLimit,
  onClearSettingsModelKind,
  exampleEntries,
  onCloseExamples,
}: WorkspaceModalDialogsProps) {
  const {
    backendCatalog,
    help,
    importCanvasArchive,
    setHelp,
    setSettingsOpen,
    settingsOpen,
    t,
    theme,
  } = rt;

  return (
    <>
      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsDialog
            catalog={backendCatalog}
            theme={theme}
            initialCategory={focusVideoLimit ? "general" : "models"}
            initialModelKind={settingsModelKind}
            focusVideoLimit={focusVideoLimit}
            canvasEntry={
              canvasEntryActive
                ? {
                    ready: canvasModelReady(),
                    onContinue: () => {
                      if (!canvasModelReady()) return;
                      setSettingsOpen(false);
                      onClearSettingsModelKind();
                      onResolveCanvasEntry(true);
                    },
                  }
                : undefined
            }
            onClose={() => {
              onClearFocusVideoLimit();
              onResolveCanvasEntry(false);
              onClearSettingsModelKind();
              setSettingsOpen(false);
            }}
          />
        </Suspense>
      )}
      {exampleEntries && (
        <Suspense fallback={null}>
          <ExampleCanvasDialog
            entries={exampleEntries}
            onClose={onCloseExamples}
            onImport={(archive) => importCanvasArchive(archive)}
          />
        </Suspense>
      )}
      {help && (
        <div className="cw-modal-backdrop" onClick={() => setHelp(false)}>
          <section
            className="cw-modal cw-help"
            onClick={(e) => e.stopPropagation()}
            role="dialog"
            aria-label={t("canvas.workspace.help.dialogLabel")}
          >
            <div className="cw-panel-heading">
              <h2>{t("canvas.workspace.help.title")}</h2>
              <IconButton
                name="close"
                label={t("canvas.workspace.help.close")}
                onClick={() => setHelp(false)}
              />
            </div>
            <p>{t("canvas.workspace.help.body")}</p>
            <dl>
              {helpShortcuts(navigator.platform.includes("Mac"), t).map(
                ([name, key]) => (
                  <div key={name}>
                    <dt>{name}</dt>
                    <dd>{key}</dd>
                  </div>
                ),
              )}
            </dl>
          </section>
        </div>
      )}
    </>
  );
}

export interface WorkspaceOverlayDialogsProps {
  rt: WorkspaceRuntime;
  readOnly: boolean;
  framePicker?: (source: CanvasNode) => void;
  onClearFramePicker: () => void;
}

export function WorkspaceOverlayDialogs({
  rt,
  readOnly,
  framePicker,
  onClearFramePicker,
}: WorkspaceOverlayDialogsProps) {
  const {
    backupLibrarySubject,
    confirmSubjectImport,
    doc,
    importCanvasSource,
    importLibrarySubjects,
    insertLibraryItems,
    libraryOpen,
    liveCanvas,
    projectRenaming,
    referenceTarget,
    setLibraryOpen,
    setSubjectImport,
    single,
    subjectImport,
    subjectLibraryBusy,
    switching,
    t,
  } = rt;

  return (
    <>
      {subjectImport && (
        <Suspense fallback={null}>
          <SubjectImportDialog
            projectId={subjectImport.projectId}
            targetId={subjectImport.nodeId}
            initialTab={subjectImport.tab}
            slot={subjectImport.slot}
            targetIssue={
              doc.id !== subjectImport.projectId
                ? t("canvas.workspace.error.projectSwitched")
                : (subjectImportSelection(doc, [subjectImport.nodeId]).issue ??
                  (() => {
                    const target = doc.nodes.find(
                      (node) => node.id === subjectImport.nodeId,
                    );
                    return target &&
                      subjectTargetIdentity(target) !== subjectImport.identity
                      ? t("canvas.workspace.error.subjectTargetChanged")
                      : null;
                  })())
            }
            busy={subjectLibraryBusy || switching || projectRenaming}
            onClose={() => setSubjectImport(null)}
            onConfirm={confirmSubjectImport}
          />
        </Suspense>
      )}
      {libraryOpen && (
        <Suspense fallback={null}>
          <AssetLibraryDialog
            readOnly={readOnly}
            currentId={doc.id}
            liveCanvas={liveCanvas}
            subjectBusy={subjectLibraryBusy || switching || projectRenaming}
            backupSubjectIssue={
              single?.type === "subject" &&
              single.data.subject?.main?.src &&
              single.data.assetState !== "missing"
                ? null
                : t("canvas.workspace.error.selectSingleSubject")
            }
            onImportSubjects={(items) => importLibrarySubjects(items)}
            onBackupSubject={backupLibrarySubject}
            onClose={() => {
              setLibraryOpen(false);
              onClearFramePicker();
              referenceTarget.current = null;
            }}
            frameMode={!!framePicker}
            onImportCanvas={(id, item) =>
              importCanvasSource(id, item, framePicker)
            }
            onInsert={(items) => insertLibraryItems(items, framePicker)}
          />
        </Suspense>
      )}
    </>
  );
}
