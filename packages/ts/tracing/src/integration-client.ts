import { Lemma, type LemmaClientOptions } from "./client";
import { describeError } from "./error-message";

export type FrameworkIntegration = "vercelAI()" | "LemmaMastraExporter";

/** Client options every framework integration accepts. */
export type IntegrationClientOptions = Pick<
  LemmaClientOptions,
  "apiKey" | "projectId" | "baseUrl" | "fetch" | "release"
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
      reportClientError(integration, clientOptions, error);
    }
    return lemma;
  };
}

/**
 * The credential that neither the options nor the environment supply, read
 * the way the client resolves its defaults.
 */
function missingCredential(
  options: Pick<LemmaClientOptions, "apiKey" | "projectId">,
): string | undefined {
  const env = typeof process === "undefined" ? undefined : process.env;
  if (!(options.apiKey ?? env?.LEMMA_API_KEY)?.trim()) return "LEMMA_API_KEY";
  if (!(options.projectId ?? env?.LEMMA_PROJECT_ID)?.trim()) {
    return "LEMMA_PROJECT_ID";
  }
  return undefined;
}

function reportClientError(
  integration: FrameworkIntegration,
  options: Pick<LemmaClientOptions, "apiKey" | "projectId">,
  error: unknown,
) {
  if (reportedIntegrations.has(integration)) return;
  reportedIntegrations.add(integration);
  const missing = missingCredential(options);
  const reason = missing
    ? `Missing ${missing}. Set LEMMA_API_KEY and LEMMA_PROJECT_ID in this runtime's environment, or pass apiKey and projectId in its options.`
    : `${describeError(error)}.`;
  console.error(
    `@uselemma/tracing: ${integration} can't send traces: ${reason} It drops traces until this is fixed; this error is logged once per process.`,
  );
}

/** Forget earlier reports; used by tests that share one process. */
export function resetIntegrationClientErrors(): void {
  reportedIntegrations.clear();
}
