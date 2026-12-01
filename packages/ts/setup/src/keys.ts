import { describeApiKey, type Fetch, type LemmaApiUrl } from "./api.js";
import {
  API_KEY_VARIABLE,
  PROJECT_ID_VARIABLE,
  type ExistingIngestKey,
} from "./env-file.js";

type KeyCheck = { verified: string | null; note?: string };

/**
 * The project the env file's key is reported for: only when Lemma confirms an
 * ingest key limited to exactly `LEMMA_PROJECT_ID`, the key the server
 * would mint. Any other key, a project-limited admin key included, is
 * replaced with a new ingest key.
 */
export async function checkIngestKey(input: {
  /** The env file the key is in, which starts each note. */
  file: string;
  existing: ExistingIngestKey;
  apiUrl: LemmaApiUrl;
  fetch: Fetch;
}): Promise<KeyCheck> {
  switch (input.existing.kind) {
    case "none":
      return { verified: null };
    case "unusable":
      return {
        verified: null,
        note: `${input.file}: ${API_KEY_VARIABLE} has no usable ${PROJECT_ID_VARIABLE} to check it against. Setup replaces both after approval.`,
      };
    case "key": {
      const { apiKey, projectId } = input.existing;
      const key = await describeApiKey(input.apiUrl, apiKey, input.fetch);
      if (key?.scope === "ingest" && key.projectId === projectId) {
        return {
          verified: projectId,
          note: `${input.file}: ${API_KEY_VARIABLE} is an ingest key limited to project ${projectId}. Setup keeps it if you approve that project.`,
        };
      }
      return {
        verified: null,
        note: `${input.file}: Lemma did not confirm ${API_KEY_VARIABLE} as an ingest key limited to ${PROJECT_ID_VARIABLE}. Setup replaces both after approval.`,
      };
    }
  }
}
