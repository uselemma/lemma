import { Lemma, type LemmaClientOptions } from "./client";
import { describeError } from "./error-message";

export type FrameworkIntegration = "vercelAI()" | "LemmaMastraExporter";

/** Client options every framework integration accepts. */
export type IntegrationClientOptions = Pick<
  LemmaClientOptions,
  | "apiKey"
  | "projectId"
  | "baseUrl"
  | "fetch"
  | "release"
  | "environment"
  | "tags"
  | "gzip"
  | "beforeSend"
  | "maxPayloadBytes"
  | "deduplicateSpanInputs"
> & { lemma?: Lemma };

// Process-wide, so a misconfigured deployment logs one line per integration
// instead of one per run.
const reportedIntegrations = new Set<FrameworkIntegration>();

/**
 * Return a getter for the client a framework integration sends with:
 * `options.lemma`, or one built from the options and environment on first
 * use.
 *
 * The getter never throws, because framework callbacks swallow or misreport
 * a throw. Until construction succeeds it returns undefined and retries on
 * the next call; the first failure, usually a missing `LEMMA_API_KEY` or
 * `LEMMA_PROJECT_ID`, logs one `console.error` per process per integration.
 */
export function integrationClientGetter(
  integration: FrameworkIntegration,
  options: IntegrationClientOptions,
): () => Lemma | undefined {
  const { lemma: provided, ...clientOptions } = options;
  let lemma = provided;
  return () => {
    if (lemma) return lemma;
    try {
      lemma = new Lemma(clientOptions);
    } catch (error) {
      reportClientError(integration, error);
    }
    return lemma;
  };
}

function reportClientError(integration: FrameworkIntegration, error: unknown) {
  if (reportedIntegrations.has(integration)) return;
  reportedIntegrations.add(integration);
  // The client's own message names the missing variable or bad option.
  const cause = describeError(error).replace(/^@uselemma\/tracing:\s*/, "");
  console.error(
    `@uselemma/tracing: ${integration} can't send traces: ${cause}. Set LEMMA_API_KEY and LEMMA_PROJECT_ID (and LEMMA_BASE_URL if you use one) in this runtime's environment, or pass apiKey, projectId and baseUrl in its options. It drops traces until this is fixed; this error is logged once per process.`,
  );
}

/** Forget earlier reports; used by tests that share one process. */
export function resetIntegrationClientErrors(): void {
  reportedIntegrations.clear();
}
