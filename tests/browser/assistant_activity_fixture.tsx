import { createElement, useState } from "react";
import type { CanvasNode } from "../../apps/web/src/features/providers/model";
import { createRoot } from "react-dom/client";
import type { ChatMessage } from "../../apps/web/src/backend/chat";
import { CanvasIcon } from "../../apps/web/src/features/canvas/CanvasIcon";
import { QuestionAnswerPanel } from "../../apps/web/src/features/assistant/QuestionAnswerPanel";
import {
  applyComposerAnswerInput, clearQuestionDraft, readQuestionDraft, writeQuestionDraft,
  type QuestionAnswerDraftItem,
} from "../../apps/web/src/features/assistant/questionAnswerDrafts";
import { AssistantReply } from "../../apps/web/src/features/assistant/AssistantReply";
import { setActiveLocale, translate } from "../../apps/web/src/i18n/messages";
import type { Translate } from "../../apps/web/src/i18n/I18nProvider";
import type { Locale } from "../../apps/web/src/i18n/types";
import "../../apps/web/src/features/assistant/assistant-experience.css";
import "../../apps/web/src/features/assistant/assistant-panel.css";

export function mountReply(element: HTMLElement) {
  setActiveLocale("en-US");
  const root = createRoot(element);
  return {
    render(message: ChatMessage, thinking = false, locale: Locale = "en-US", interactive = false, compacting = false) {
      setActiveLocale(locale);
      const t = ((key, params) => translate(locale, key, params)) as Translate;
      root.render(createElement(AssistantReply, { message, thinking, compacting, t, onSuggestion: interactive ? () => {} : undefined }));
    },
    renderPlacement(message: ChatMessage, projectId: string, visibleNodes: CanvasNode[]) {
      const canvas = { projectId, visibleNodes, locate: (id: string) => { element.dataset.located = id; } };
      root.render(createElement(AssistantReply, { message, thinking: false, canvas }));
    },
    unmount() { root.unmount(); },
  };
}

const draftKey = ["activity", "chat", "request"] as const;

type QuestionMode = "standard" | "pending" | "composer" | "long-impact";

function QuestionFixture({ mode }: { mode: QuestionMode }) {
  const holdSubmission = mode !== "standard";
  const optionId = (id: string, n: number) => mode === "composer" ? String(n) : id + n;
  const [index, setIndex] = useState(0);
  const [draft, setDraft] = useState(() => readQuestionDraft(...draftKey));
  const [submitted, setSubmitted] = useState<string[]>();
  const questionIds = holdSubmission ? ["color", "pace"] : ["pace", "duration", "shots", "color"];
  const result = submitted && <output data-question-submitted>{submitted.join(",")}</output>;
  if (submitted && !holdSubmission) return result;
  const editing = draft[questionIds[index]]?.composerText;
  const updateDraft = (id: string, update: (item: QuestionAnswerDraftItem | undefined) => QuestionAnswerDraftItem) => {
    const next = { ...draft, [id]: update(draft[id]) };
    writeQuestionDraft(...draftKey, next);
    setDraft(next);
    return next;
  };
  const panel = (
    <QuestionAnswerPanel
      decision={{
        requestId: "request", taskId: "task", conversationId: "chat", turnId: "turn",
        messageId: "message", stage: "planning", planRevision: 1, status: "waiting_input",
        questions: questionIds.map((id) => ({
          id, question: id, multiSelect: id === "shots",
          required: id === "color",
          defaultOptionIds: id === "pace" ? [optionId(id, 8)] : id === "shots" ? [optionId(id, 2)] : [],
          defaultText: id === "duration" ? "Match the soundtrack" : null,
          options: (id === "pace" ? [1, 2, 3, 4, 5, 6, 7, 8] : [1, 2, 3]).map((n) => ({
            id: optionId(id, n), label: String(n),
            impact: mode === "long-impact" && n === 8 ? "快速切换，带动节奏。".repeat(50) : id,
          })),
        })),
      }}
      submitting={Boolean(submitted)}
      activeIndex={index}
      onChangeIndex={setIndex}
      draft={draft}
      onUpdateDraft={updateDraft}
      onSubmit={(_, answers) => {
        if (!holdSubmission) clearQuestionDraft(...draftKey);
        setSubmitted(answers.map((answer) => answer.source));
      }}
      onEditCustomInComposer={mode === "composer"
        ? (id, text) => updateDraft(id, (item) => applyComposerAnswerInput(item, text))
        : undefined}
      onDefer={() => {}}
    />
  );
  return (
    <>
      {panel}
      {editing && <output data-question-editor>{editing}</output>}
      {result}
    </>
  );
}

export function mountQuestions(element: HTMLElement, mode: QuestionMode = "standard") {
  createRoot(element).render(
    <>
      <QuestionFixture mode={mode} />
      <div hidden>
        <CanvasIcon name="check" data-reference-icon="check" />
        <CanvasIcon name="arrowRight" data-reference-icon="arrowRight" />
      </div>
    </>,
  );
}
