import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { lemmaApiUrl } from "./api.js";
import { appEnvFor } from "./env-file.js";
import { findShadows, shadowNote } from "./env-shadows.js";
import type { Runtime } from "./runtime.js";
import { posix, temporaryDirectories } from "./testing/temp.js";

const tempDir = temporaryDirectories("lemma-setup-shadows-");
const PROJECT_ID = "3f0c6a52-0d6e-4a7b-9a51-2f4e2b9a6c11";
const PRODUCTION = appEnvFor(
  lemmaApiUrl("https://api.uselemma.ai", "--api-url"),
);
const DEV = appEnvFor(lemmaApiUrl("https://dev.api.uselemma.ai", "--api-url"));

const KEEPS =
  "dotenv, `node --env-file`, python-dotenv, Next.js, and Vite keep what the environment sets over .env";

/** What wins over `.env` for Next.js, Vite, and dotenv loaders. */
const DOTENV_SOURCES: Runtime["overriding"] = [
  { kind: "file", file: ".env.development.local" },
  { kind: "file", file: ".env.local" },
  { kind: "file", file: ".env.development" },
  { kind: "environment", keeps: KEEPS },
];

function shadowsIn(
  appDir: string,
  env: NodeJS.ProcessEnv = {},
  appEnv = PRODUCTION,
  overriding = DOTENV_SOURCES,
) {
  return findShadows({ appDir, env, appEnv, overriding });
}

describe("Lemma variables that shadow .env", () => {
  it("finds each file loaded ahead of .env that sets one, in Next.js load order", async () => {
    const appDir = await tempDir();
    await writeFile(
      join(appDir, ".env.local"),
      `OPENAI_API_KEY=sk-1\nLEMMA_API_KEY=lemma_sk_old\nexport LEMMA_PROJECT_ID="${PROJECT_ID}"\n`,
    );
    await writeFile(
      join(appDir, ".env.development.local"),
      "LEMMA_BASE_URL=https://dev.api.uselemma.ai\n",
    );
    await writeFile(join(appDir, ".env.development"), "LEMMA_API_KEY=x\n");
    await expect(shadowsIn(appDir)).resolves.toEqual([
      {
        kind: "file",
        file: ".env.development.local",
        variables: ["LEMMA_BASE_URL"],
      },
      {
        kind: "file",
        file: ".env.local",
        variables: ["LEMMA_API_KEY", "LEMMA_PROJECT_ID"],
      },
      {
        kind: "file",
        file: ".env.development",
        variables: ["LEMMA_API_KEY"],
      },
    ]);
  });

  it("finds the variables the environment setup runs in already sets", async () => {
    const appDir = await tempDir();
    await expect(
      shadowsIn(appDir, { LEMMA_API_KEY: "lemma_sk_shell", PATH: "/usr/bin" }),
    ).resolves.toEqual([
      { kind: "environment", keeps: KEEPS, variables: ["LEMMA_API_KEY"] },
    ]);
  });

  it("counts an empty value of a variable setup writes, which still wins over .env", async () => {
    const appDir = await tempDir();
    await writeFile(join(appDir, ".env.local"), "LEMMA_API_KEY=\nOTHER=1\n");
    await expect(
      shadowsIn(appDir, { LEMMA_PROJECT_ID: "" }),
    ).resolves.toEqual([
      { kind: "file", file: ".env.local", variables: ["LEMMA_API_KEY"] },
      { kind: "environment", keeps: KEEPS, variables: ["LEMMA_PROJECT_ID"] },
    ]);
  });

  it("counts LEMMA_BASE_URL on a production setup only with a value, and always on another API", async () => {
    const appDir = await tempDir();
    await writeFile(join(appDir, ".env.local"), "LEMMA_BASE_URL=\n");
    await expect(
      shadowsIn(appDir, { LEMMA_BASE_URL: "" }),
    ).resolves.toEqual([]);
    await expect(
      shadowsIn(appDir, { LEMMA_BASE_URL: "" }, DEV),
    ).resolves.toHaveLength(2);
    await expect(
      shadowsIn(appDir, { LEMMA_BASE_URL: "http://localhost:8000" }),
    ).resolves.toEqual([
      { kind: "environment", keeps: KEEPS, variables: ["LEMMA_BASE_URL"] },
    ]);
  });

  it("skips a path that is not a regular file", async () => {
    const appDir = await tempDir();
    await mkdir(join(appDir, ".env.development.local"));
    await expect(shadowsIn(appDir)).resolves.toEqual([]);
  });

  it("checks only the sources it is given, in their order", async () => {
    const appDir = await tempDir();
    await writeFile(join(appDir, ".env.local"), "LEMMA_API_KEY=lemma_sk_old\n");
    await writeFile(join(appDir, ".env.development"), "LEMMA_API_KEY=x\n");
    const shell = { LEMMA_API_KEY: "lemma_sk_shell" };
    const local = { kind: "file", file: ".env.local" } as const;
    await expect(
      shadowsIn(appDir, shell, PRODUCTION, [local]),
    ).resolves.toEqual([{ ...local, variables: ["LEMMA_API_KEY"] }]);
    const keeps = "wrangler keeps what the environment sets over .env";
    await expect(
      shadowsIn(appDir, shell, PRODUCTION, [
        local,
        { kind: "environment", keeps },
      ]),
    ).resolves.toEqual([
      { ...local, variables: ["LEMMA_API_KEY"] },
      { kind: "environment", keeps, variables: ["LEMMA_API_KEY"] },
    ]);
    await expect(shadowsIn(appDir, shell, PRODUCTION, [])).resolves.toEqual(
      [],
    );
  });

  it.skipIf(!posix)("reads a symlinked .env.local", async () => {
    const appDir = await tempDir();
    await writeFile(join(appDir, "shared.env"), "LEMMA_API_KEY=lemma_sk_x\n");
    await symlink(join(appDir, "shared.env"), join(appDir, ".env.local"));
    await expect(shadowsIn(appDir)).resolves.toEqual([
      { kind: "file", file: ".env.local", variables: ["LEMMA_API_KEY"] },
    ]);
  });
});

describe("the warning for a shadow", () => {
  it("says to remove a file's variables, never to put the new key there", () => {
    const note = shadowNote({
      kind: "file",
      file: ".env.local",
      variables: ["LEMMA_API_KEY", "LEMMA_PROJECT_ID"],
    });
    expect(note).toBe(
      "Warning: .env.local also sets LEMMA_API_KEY and LEMMA_PROJECT_ID. The app's dev server loads it ahead of .env, so the app would keep those values. Remove LEMMA_API_KEY and LEMMA_PROJECT_ID from .env.local.",
    );
  });

  it("names the wrangler environment a file applies to", () => {
    expect(
      shadowNote({
        kind: "environment-file",
        file: ".env.staging",
        environment: "staging",
        variables: ["LEMMA_PROJECT_ID"],
      }),
    ).toBe(
      "Warning: .env.staging also sets LEMMA_PROJECT_ID. For environment staging (`wrangler dev --env staging`, or `CLOUDFLARE_ENV=staging` with the Cloudflare Vite plugin), wrangler loads it ahead of .env, so the Worker would keep those values. Remove LEMMA_PROJECT_ID from .env.staging.",
    );
  });

  it("says to run the app without exported variables, matching their number", () => {
    expect(
      shadowNote({
        kind: "environment",
        keeps: KEEPS,
        variables: ["LEMMA_API_KEY"],
      }),
    ).toBe(
      "Warning: LEMMA_API_KEY is already set in the environment setup runs in. dotenv, `node --env-file`, python-dotenv, Next.js, and Vite keep what the environment sets over .env, so an app started from this shell would keep those values. Run the app without it, and remove the export where it is set.",
    );
    expect(
      shadowNote({
        kind: "environment",
        keeps: KEEPS,
        variables: ["LEMMA_API_KEY", "LEMMA_PROJECT_ID"],
      }),
    ).toContain(
      "LEMMA_API_KEY and LEMMA_PROJECT_ID are already set in the environment setup runs in.",
    );
    expect(
      shadowNote({
        kind: "environment",
        keeps: KEEPS,
        variables: ["LEMMA_API_KEY", "LEMMA_PROJECT_ID"],
      }),
    ).toContain(
      "Run the app without them, and remove the exports where they are set.",
    );
  });
});
