import type {
  AgyAuthStatus,
  AgyCheckAuthOptions,
  AgyCliStatus,
  AgyDetectCliOptions,
  AgyDiscoverModelsOptions,
  AgyFetchModelsOptions,
  AgyModelCatalogResult,
  AgyReadiness,
} from "../agy-readiness.ts";

export type FakeAgyReadinessStub<TOptions, TResult> =
  | TResult
  | ((options: TOptions) => Promise<TResult> | TResult);

export interface FakeAgyReadinessHandlers {
  detectCli?: FakeAgyReadinessStub<AgyDetectCliOptions, AgyCliStatus>;
  checkAuth?: FakeAgyReadinessStub<AgyCheckAuthOptions, AgyAuthStatus>;
  fetchModels?: FakeAgyReadinessStub<
    AgyFetchModelsOptions,
    AgyModelCatalogResult
  >;
  discoverModels?: FakeAgyReadinessStub<
    AgyDiscoverModelsOptions,
    AgyModelCatalogResult
  >;
}

export type FakeAgyReadinessCall =
  | { method: "detectCli"; options: AgyDetectCliOptions }
  | { method: "checkAuth"; options: AgyCheckAuthOptions }
  | { method: "fetchModels"; options: AgyFetchModelsOptions }
  | { method: "discoverModels"; options: AgyDiscoverModelsOptions };

export interface FakeAgyReadiness {
  readiness: AgyReadiness;
  calls: FakeAgyReadinessCall[];
  detectCliCalls: AgyDetectCliOptions[];
  checkAuthCalls: AgyCheckAuthOptions[];
  fetchModelsCalls: AgyFetchModelsOptions[];
  discoverModelsCalls: AgyDiscoverModelsOptions[];
}

const resolveStatusStub = async <TOptions, TResult extends { status: string }>(
  stub: FakeAgyReadinessStub<TOptions, TResult>,
  options: TOptions
): Promise<TResult> => ("status" in stub ? stub : await stub(options));

const resolveCatalogStub = async <TOptions>(
  stub: FakeAgyReadinessStub<TOptions, AgyModelCatalogResult>,
  options: TOptions
): Promise<AgyModelCatalogResult> =>
  "ok" in stub ? stub : await stub(options);

export const createFakeAgyReadiness = (
  handlers: FakeAgyReadinessHandlers = {}
): FakeAgyReadiness => {
  const calls: FakeAgyReadinessCall[] = [];
  const detectCliCalls: AgyDetectCliOptions[] = [];
  const checkAuthCalls: AgyCheckAuthOptions[] = [];
  const fetchModelsCalls: AgyFetchModelsOptions[] = [];
  const discoverModelsCalls: AgyDiscoverModelsOptions[] = [];

  const readiness: AgyReadiness = {
    detectCli: async (options = {}) => {
      if (handlers.detectCli === undefined) {
        throw new Error(
          "Fake AgyReadiness.detectCli was called without a stub."
        );
      }

      calls.push({ method: "detectCli", options });
      detectCliCalls.push(options);

      return await resolveStatusStub(handlers.detectCli, options);
    },
    checkAuth: async (options = {}) => {
      if (handlers.checkAuth === undefined) {
        throw new Error(
          "Fake AgyReadiness.checkAuth was called without a stub."
        );
      }

      calls.push({ method: "checkAuth", options });
      checkAuthCalls.push(options);

      return await resolveStatusStub(handlers.checkAuth, options);
    },
    fetchModels: async (options = {}) => {
      if (handlers.fetchModels === undefined) {
        throw new Error(
          "Fake AgyReadiness.fetchModels was called without a stub."
        );
      }

      calls.push({ method: "fetchModels", options });
      fetchModelsCalls.push(options);

      return await resolveCatalogStub(handlers.fetchModels, options);
    },
    discoverModels: async (options = {}) => {
      if (handlers.discoverModels === undefined) {
        throw new Error(
          "Fake AgyReadiness.discoverModels was called without a stub."
        );
      }

      calls.push({ method: "discoverModels", options });
      discoverModelsCalls.push(options);

      return await resolveCatalogStub(handlers.discoverModels, options);
    },
  };

  return {
    readiness,
    calls,
    detectCliCalls,
    checkAuthCalls,
    fetchModelsCalls,
    discoverModelsCalls,
  };
};
