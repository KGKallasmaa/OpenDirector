import { lazy, Suspense } from "react";

import { previewImageSelection } from "../../../backend/imageSelections";
import type { SettingsModelKind } from "../../providers/ModelServiceForm";
import type { ToolSetup } from "../../providers/ToolModelSetup";
import { isImageActionTool } from "../../media-tools/toolCatalog";
import { VideoActionEditor } from "../../media-tools/VideoActionEditor";
import { resolveComposite } from "../../media-tools/videoSelection";
import { NodeTaskPanel } from "../NodeTaskPanel";
import { usesPresetGenerationNode } from "../workspaceInteraction.ts";
import type { WorkspaceRuntime } from "./runtimeTypes.ts";

const ImageActionEditor = lazy(() =>
  import("../../media-tools/ImageActionEditor").then((m) => ({
    default: m.ImageActionEditor,
  })),
);

export interface NodeActionDockProps {
  rt: WorkspaceRuntime;
  actionCapability: WorkspaceRuntime["toolCatalog"]["capabilities"][keyof WorkspaceRuntime["toolCatalog"]["capabilities"]] | undefined;
  actionSetup?: ToolSetup;
  modelSetupFor: (
    requirement:
      | string
      | WorkspaceRuntime["toolCatalog"]["capabilities"][keyof WorkspaceRuntime["toolCatalog"]["capabilities"]]
      | undefined,
  ) => ToolSetup | undefined;
  onOpenModelSettings: (kind: SettingsModelKind | null) => void;
}

export function NodeActionDock({
  rt,
  actionCapability,
  actionSetup,
  modelSetupFor,
  onOpenModelSettings,
}: NodeActionDockProps) {
  const {
    actionMedia,
    actionNode,
    activeAction,
    addLinkedOutputs,
    closeAction,
    composerElement,
    doc,
    importActionResults,
    interacting,
    openEditor,
    references,
    runPresetGeneration,
    runToolTask,
    saveActionDraft,
    selectionPresentation,
    selectionSource,
    setActionMedia,
    setMaskTool,
    spacePressed,
    toolCatalog,
  } = rt;

  if (!activeAction || !actionNode) return null;

  const hidden =
    interacting ||
    references.connecting ||
    spacePressed ||
    !selectionPresentation.visible;

  return (
    <>
      <div
        ref={setActionMedia}
        className="cw-action-media-host"
        style={selectionPresentation.mediaRect ?? undefined}
        data-hidden={hidden}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            closeAction();
          }
          event.stopPropagation();
        }}
      />
      <div
        ref={composerElement}
        className="cw-composer-dock cw-node-action-dock"
        data-tool={activeAction.tool}
        style={{
          ...selectionPresentation.placement?.composer,
          width:
            activeAction.tool === "image-presets"
              ? Math.min(470, selectionPresentation.composerWidth)
              : selectionPresentation.composerWidth,
          maxHeight: selectionPresentation.composerMaxHeight,
          transform: selectionPresentation.composerTransform,
        }}
        data-interacting={hidden}
        inert={hidden}
      >
        {isImageActionTool(activeAction.tool) ? (
          <Suspense fallback={null}>
            <ImageActionEditor
              modelSetup={actionSetup}
              modelSetupFor={modelSetupFor}
              key={activeAction.token}
              node={actionNode}
              tool={activeAction.tool}
              draft={actionNode.data.taskDraft}
              mediaContainer={actionMedia}
              onDraftChange={(task) => saveActionDraft(activeAction, task)}
              onImportResults={(task) =>
                importActionResults(activeAction, task)
              }
              onApply={(outputs, task) =>
                addLinkedOutputs(activeAction, outputs, task)
              }
              onGenerate={
                actionCapability?.available
                  ? (task) => void runToolTask(activeAction, task)
                  : undefined
              }
              unavailableReason={actionCapability?.reason}
              models={
                actionCapability?.models?.["image.edit"] ??
                toolCatalog.models["image.edit"]
              }
              selectionUnavailableReason={toolCatalog.selectionPreview.reason}
              onPreviewSelection={
                toolCatalog.selectionPreview.available && actionNode.data.src
                  ? async (query, signal) => {
                      const src = actionNode.data.src!;
                      const cached = selectionSource.current;
                      const result = await previewImageSelection(
                        {
                          documentId: doc.id,
                          documentTitle: doc.title,
                          source: {
                            kind: "image",
                            title: actionNode.data.title,
                            src,
                          },
                          sourceAssetId:
                            cached?.documentId === doc.id &&
                            cached.nodeId === actionNode.id &&
                            cached.src === src
                              ? cached.assetId
                              : undefined,
                          ...query,
                        },
                        signal,
                      );
                      signal.throwIfAborted();
                      selectionSource.current = {
                        documentId: doc.id,
                        nodeId: actionNode.id,
                        src,
                        assetId: result.sourceAssetId,
                      };
                      return result;
                    }
                  : undefined
              }
              onClose={closeAction}
            />
          </Suspense>
        ) : actionNode.type === "video" &&
          activeAction.tool !== "audio-transcribe" ? (
          <VideoActionEditor
            key={activeAction.token}
            node={actionNode}
            tool={activeAction.tool}
            fields={actionCapability?.fields}
            composite={
              activeAction.composite
                ? resolveComposite(activeAction.composite, actionNode, doc.nodes)
                : undefined
            }
            initialParameters={activeAction.parameters}
            draft={actionNode.data.taskDraft}
            mediaContainer={actionMedia}
            onDraftChange={(task) => saveActionDraft(activeAction, task)}
            onImportResults={(task) => importActionResults(activeAction, task)}
            onApply={(outputs, task) =>
              addLinkedOutputs(activeAction, outputs, task)
            }
            onGenerate={
              actionCapability?.available
                ? (task) => void runToolTask(activeAction, task)
                : undefined
            }
            unavailableReason={actionCapability?.reason}
            modelSetup={actionSetup}
            onClose={closeAction}
          />
        ) : (
          <NodeTaskPanel
            onTranscriptionSettings={() => onOpenModelSettings("audio")}
            modelSetup={actionSetup}
            key={activeAction.token}
            node={actionNode}
            nodes={doc.nodes}
            tool={activeAction.tool}
            draft={actionNode.data.taskDraft}
            initialParameters={activeAction.parameters}
            onDraftChange={(task) => saveActionDraft(activeAction, task)}
            onImportResults={(task) => importActionResults(activeAction, task)}
            onClose={closeAction}
            onEditSelection={() => {
              setMaskTool(activeAction.tool);
              openEditor(actionNode, "mask");
            }}
            capability={actionCapability}
            onGenerate={(task) =>
              usesPresetGenerationNode(
                task,
                toolCatalog.capabilities["image-presets"]?.fields,
              )
                ? void runPresetGeneration(activeAction, task)
                : void runToolTask(activeAction, task)
            }
          />
        )}
      </div>
    </>
  );
}
