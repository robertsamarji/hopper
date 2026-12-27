import type {
  AskAgentQuestionInput,
  FinishCommandAttemptInput,
  FinishCommandStepInput,
  FinishOutcomeHandlerInput,
  FinishPromptStepInput,
  ResolveAgentQuestionInput,
  RunLifecycleObserver,
  StartCommandAttemptInput,
  StartCommandStepInput,
  StartOutcomeHandlerInput,
  StartPromptStepInput,
  StartPromptSummarizationInput,
} from "../run-lifecycle.ts";

export type LifecycleSpyCall =
  | { method: "startPromptStep"; input: StartPromptStepInput }
  | { method: "finishPromptStep"; input: FinishPromptStepInput }
  | { method: "startCommandStep"; input: StartCommandStepInput }
  | { method: "finishCommandStep"; input: FinishCommandStepInput }
  | { method: "recordSharedConversation"; conversationId: string }
  | { method: "recordPromptSession"; conversationId: string }
  | { method: "startPromptSummarization"; input: StartPromptSummarizationInput }
  | { method: "startCommandAttempt"; input: StartCommandAttemptInput }
  | { method: "finishCommandAttempt"; input: FinishCommandAttemptInput }
  | { method: "startOutcomeHandler"; input: StartOutcomeHandlerInput }
  | { method: "finishOutcomeHandler"; input: FinishOutcomeHandlerInput }
  | { method: "askAgentQuestion"; input: AskAgentQuestionInput }
  | { method: "resolveAgentQuestion"; input: ResolveAgentQuestionInput };

export const createLifecycleSpy = (
  onCall?: (call: LifecycleSpyCall) => void
) => {
  const calls: LifecycleSpyCall[] = [];

  const record = (call: LifecycleSpyCall): void => {
    calls.push(call);
    onCall?.(call);
  };

  const observer: RunLifecycleObserver = {
    startPromptStep: (input) => {
      record({ method: "startPromptStep", input });
    },
    finishPromptStep: (input) => {
      record({ method: "finishPromptStep", input });
    },
    startCommandStep: (input) => {
      record({ method: "startCommandStep", input });
    },
    finishCommandStep: (input) => {
      record({ method: "finishCommandStep", input });
    },
    recordSharedConversation: (conversationId) => {
      record({ method: "recordSharedConversation", conversationId });
    },
    recordPromptSession: (conversationId) => {
      record({ method: "recordPromptSession", conversationId });
    },
    startPromptSummarization: (input) => {
      record({ method: "startPromptSummarization", input });
    },
    startCommandAttempt: (input) => {
      record({ method: "startCommandAttempt", input });
    },
    finishCommandAttempt: (input) => {
      record({ method: "finishCommandAttempt", input });
    },
    startOutcomeHandler: (input) => {
      record({ method: "startOutcomeHandler", input });
    },
    finishOutcomeHandler: (input) => {
      record({ method: "finishOutcomeHandler", input });
    },
    askAgentQuestion: (input) => {
      record({ method: "askAgentQuestion", input });
    },
    resolveAgentQuestion: (input) => {
      record({ method: "resolveAgentQuestion", input });
    },
  };

  return { observer, calls };
};
