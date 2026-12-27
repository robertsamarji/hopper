import type {
  AgyPromptTurnOptions,
  AgyPromptTurnResult,
  AgySummarizeTurnOptions,
  AgySummarizeTurnResult,
  AgyTurnTransport,
} from "../agy-turn-transport.ts";

export interface FakeAgyTurnTransportHandlers {
  promptTurn?: (options: AgyPromptTurnOptions) => Promise<AgyPromptTurnResult>;
  summarizeTurn?: (
    options: AgySummarizeTurnOptions
  ) => Promise<AgySummarizeTurnResult>;
}

export type FakeAgyTurnTransportCall =
  | { method: "promptTurn"; options: AgyPromptTurnOptions }
  | { method: "summarizeTurn"; options: AgySummarizeTurnOptions };

export interface FakeAgyTurnTransport {
  transport: AgyTurnTransport;
  calls: FakeAgyTurnTransportCall[];
  promptCalls: AgyPromptTurnOptions[];
  summarizeCalls: AgySummarizeTurnOptions[];
}

export const createFakeAgyTurnTransport = (
  handlers: FakeAgyTurnTransportHandlers = {}
): FakeAgyTurnTransport => {
  const calls: FakeAgyTurnTransportCall[] = [];
  const promptCalls: AgyPromptTurnOptions[] = [];
  const summarizeCalls: AgySummarizeTurnOptions[] = [];

  const transport: AgyTurnTransport = {
    promptTurn: async (options) => {
      if (handlers.promptTurn === undefined) {
        throw new Error(
          "Fake AgyTurnTransport.promptTurn was called without a stub."
        );
      }

      calls.push({ method: "promptTurn", options });
      promptCalls.push(options);

      return await handlers.promptTurn(options);
    },
    summarizeTurn: async (options) => {
      if (handlers.summarizeTurn === undefined) {
        throw new Error(
          "Fake AgyTurnTransport.summarizeTurn was called without a stub."
        );
      }

      calls.push({ method: "summarizeTurn", options });
      summarizeCalls.push(options);

      return await handlers.summarizeTurn(options);
    },
  };

  return {
    transport,
    calls,
    promptCalls,
    summarizeCalls,
  };
};
