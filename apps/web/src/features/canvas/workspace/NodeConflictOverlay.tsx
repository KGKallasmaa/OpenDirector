import { useEffect, useState } from "react";
import type {
  NodeConflictResolution,
  NodeRebaseConflict,
} from "../../../backend/canvasRebase.ts";
import { useT } from "../../../i18n/I18nProvider.tsx";

export function NodeConflictOverlay({
  conflicts,
  onApply,
  onDismiss,
}: {
  conflicts: NodeRebaseConflict[];
  onApply: (choices: Record<string, NodeConflictResolution>) => void;
  onDismiss: () => void;
}) {
  const t = useT();
  const [choices, setChoices] = useState<Record<string, NodeConflictResolution>>(
    () =>
      Object.fromEntries(
        conflicts.map((conflict) => [conflict.nodeId, "keepMine" as const]),
      ),
  );

  useEffect(() => {
    setChoices((previous) => {
      const next: Record<string, NodeConflictResolution> = {};
      for (const conflict of conflicts) {
        next[conflict.nodeId] = previous[conflict.nodeId] ?? "keepMine";
      }
      return next;
    });
  }, [conflicts]);

  if (!conflicts.length) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("canvas.workspace.conflict.title")}
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 1200,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "rgba(9, 11, 16, 0.62)",
        backdropFilter: "blur(6px)",
        padding: "24px",
      }}
    >
      <div
        style={{
          width: "min(520px, 100%)",
          maxHeight: "80vh",
          display: "flex",
          flexDirection: "column",
          gap: "14px",
          padding: "20px",
          borderRadius: "14px",
          background: "#161922",
          border: "1px solid rgba(255, 255, 255, 0.12)",
          boxShadow: "0 24px 64px rgba(0, 0, 0, 0.55)",
          color: "#f1f5f9",
        }}
      >
        <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
          <h3 style={{ margin: 0, fontSize: "16px", fontWeight: 600 }}>
            {t("canvas.workspace.conflict.title")}
          </h3>
          <p
            style={{
              margin: 0,
              fontSize: "13px",
              color: "rgba(226, 232, 240, 0.75)",
              lineHeight: 1.5,
            }}
          >
            {t("canvas.workspace.conflict.subtitle")}
          </p>
        </div>

        <div
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "10px",
            overflowY: "auto",
            paddingRight: "2px",
          }}
        >
          {conflicts.map((conflict) => {
            const selected = choices[conflict.nodeId] ?? "keepMine";
            const summary = [...conflict.groups, ...conflict.fields].join(", ");
            return (
              <div
                key={conflict.nodeId}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "12px",
                  padding: "12px 14px",
                  borderRadius: "10px",
                  background: "rgba(255, 255, 255, 0.04)",
                  border: "1px solid rgba(255, 255, 255, 0.08)",
                }}
              >
                <div style={{ minWidth: 0 }}>
                  <div
                    style={{
                      fontSize: "13px",
                      fontWeight: 600,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {conflict.label || conflict.nodeId}
                  </div>
                  {summary && (
                    <div
                      style={{
                        fontSize: "11px",
                        color: "rgba(148, 163, 184, 0.9)",
                        marginTop: "2px",
                      }}
                    >
                      {summary}
                    </div>
                  )}
                </div>
                <div style={{ display: "flex", gap: "6px", flexShrink: 0 }}>
                  <button
                    type="button"
                    aria-pressed={selected === "keepMine"}
                    onClick={() =>
                      setChoices((prev) => ({
                        ...prev,
                        [conflict.nodeId]: "keepMine",
                      }))
                    }
                    style={{
                      padding: "6px 10px",
                      borderRadius: "8px",
                      fontSize: "12px",
                      cursor: "pointer",
                      border:
                        selected === "keepMine"
                          ? "1px solid rgba(129, 140, 248, 0.8)"
                          : "1px solid rgba(255, 255, 255, 0.14)",
                      background:
                        selected === "keepMine"
                          ? "rgba(99, 102, 241, 0.35)"
                          : "transparent",
                      color: "#f8fafc",
                    }}
                  >
                    {t("canvas.workspace.conflict.keepMine")}
                  </button>
                  <button
                    type="button"
                    aria-pressed={selected === "takeTheirs"}
                    onClick={() =>
                      setChoices((prev) => ({
                        ...prev,
                        [conflict.nodeId]: "takeTheirs",
                      }))
                    }
                    style={{
                      padding: "6px 10px",
                      borderRadius: "8px",
                      fontSize: "12px",
                      cursor: "pointer",
                      border:
                        selected === "takeTheirs"
                          ? "1px solid rgba(56, 189, 248, 0.8)"
                          : "1px solid rgba(255, 255, 255, 0.14)",
                      background:
                        selected === "takeTheirs"
                          ? "rgba(14, 165, 233, 0.3)"
                          : "transparent",
                      color: "#f8fafc",
                    }}
                  >
                    {t("canvas.workspace.conflict.takeTheirs")}
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <div
          style={{
            display: "flex",
            justifyContent: "flex-end",
            gap: "8px",
            marginTop: "4px",
          }}
        >
          <button
            type="button"
            onClick={onDismiss}
            style={{
              padding: "7px 14px",
              borderRadius: "8px",
              fontSize: "13px",
              border: "1px solid rgba(255, 255, 255, 0.16)",
              background: "transparent",
              color: "#cbd5e1",
              cursor: "pointer",
            }}
          >
            {t("canvas.workspace.conflict.dismiss")}
          </button>
          <button
            type="button"
            onClick={() => onApply(choices)}
            style={{
              padding: "7px 14px",
              borderRadius: "8px",
              fontSize: "13px",
              fontWeight: 600,
              border: "1px solid rgba(129, 140, 248, 0.7)",
              background: "rgba(99, 102, 241, 0.85)",
              color: "#ffffff",
              cursor: "pointer",
            }}
          >
            {t("canvas.workspace.conflict.apply")}
          </button>
        </div>
      </div>
    </div>
  );
}
