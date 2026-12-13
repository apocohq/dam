/**
 * TEST_OVERVIEW: real-PostgreSQL check that an artifact update naming the version it
 * replaces lets exactly one writer in, run by
 * `mise run //packages/api-server:test:artifact-update-concurrency` against a
 * disposable database with this branch's migrations applied.
 *
 * Each pair starts two updates naming the same version through two library
 * services on separate connection pools, as two api-server replicas would.
 * Both pass the service's version check and stage their bytes before either
 * writes, so the repository's compare-and-set alone decides the winner.
 *
 * The later sections keep the bytes in one object store both replicas share,
 * and read the winner back through the service, so a refused writer that
 * removes an object the winner still points at shows up as unreadable content.
 */
import { createDb, sql } from "db";
import { generateSlug } from "../src/modules/artifact-library/domain/share-crypto.js";
import { stagingKey } from "../src/modules/artifact-library/domain/storage-key.js";
import { createArtifactLibraryRepository } from "../src/modules/artifact-library/infrastructure/artifact-library-repository.js";
import { createArtifactLibraryService } from "../src/modules/artifact-library/services/artifact-library-service.js";
import type { ArtifactStore } from "../src/modules/artifacts/domain/artifact-store.js";
import {
  type ArtifactService,
  createArtifactService,
} from "../src/modules/artifacts/services/artifact-service.js";

const url = process.env.ARTIFACT_UPDATE_DATABASE_URL;
if (!url) {
  process.stderr.write(
    "ARTIFACT_UPDATE_DATABASE_URL must point at a disposable database with the migrations applied\n",
  );
  process.exit(2);
}

const PAIRS = 25;
const OWNER = `owner-${Date.now()}`;

const replicaA = createDb(url);
const replicaB = createDb(url);
const setupRepo = createArtifactLibraryRepository(replicaA.db);

const failures: string[] = [];
let checked = 0;
function check(name: string, ok: boolean, detail = "") {
  checked += 1;
  if (ok) process.stdout.write(`  ok   ${name}\n`);
  else {
    failures.push(`${name}${detail ? `: ${detail}` : ""}`);
    process.stdout.write(`  FAIL ${name}${detail ? `: ${detail}` : ""}\n`);
  }
}

/** UNIT_BOUNDARY_DESCRIPTION: holds every caller until the given number have arrived, so two updates reach their writes together. */
function meetingPoint(parties: number): () => Promise<void> {
  let arrived = 0;
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return () => {
    arrived += 1;
    if (arrived === parties) open();
    return opened;
  };
}

/** UNIT_BOUNDARY_DESCRIPTION: the object store both replicas share, holding bytes in memory so a deleted object reads back as missing. */
function sharedObjectStore() {
  const objects = new Map<string, { content: Buffer; contentType: string }>();
  const store: Partial<ArtifactStore> = {
    put: async ({ key, content, contentType }) => {
      objects.set(key, { content, contentType });
    },
    get: async (key) => {
      const found = objects.get(key);
      return found
        ? {
            key,
            ...found,
            sizeBytes: found.content.byteLength,
            createdAt: new Date(),
          }
        : null;
    },
    head: async (key) => {
      const found = objects.get(key);
      return found
        ? { contentType: found.contentType, sizeBytes: found.content.byteLength }
        : null;
    },
    delete: async (key) => {
      objects.delete(key);
    },
  };
  return {
    keys: () => [...objects.keys()],
    stage(text: string): string {
      const key = stagingKey(OWNER, "upload.md");
      objects.set(key, {
        content: Buffer.from(text, "utf8"),
        contentType: "text/markdown",
      });
      return key;
    },
    service: createArtifactService({
      store: store as ArtifactStore,
      maxBytes: 1024 * 1024,
    }),
  };
}

function libraryOn(
  db: ReturnType<typeof createDb>["db"],
  options: {
    beforePut?: () => Promise<void>;
    beforeMetadataWrite?: () => Promise<void>;
    objects?: ReturnType<typeof sharedObjectStore>;
    afterUploadFound?: () => Promise<void>;
  } = {},
) {
  const repo = createArtifactLibraryRepository(db);
  const shared = options.objects?.service;
  const artifacts = (
    shared
      ? {
          ...shared,
          put: async (input: Parameters<ArtifactService["put"]>[0]) => {
            await options.beforePut?.();
            await shared.put(input);
          },
          verifyUpload: async (key: string) => {
            const stat = await shared.verifyUpload(key);
            await options.afterUploadFound?.();
            return stat;
          },
        }
      : {
          put: async () => {
            await options.beforePut?.();
          },
          delete: () => Promise.resolve(),
        }
  ) as unknown as ArtifactService;
  return createArtifactLibraryService({
    repo: {
      ...repo,
      updateArtifact: async (...args) => {
        await options.beforeMetadataWrite?.();
        return repo.updateArtifact(...args);
      },
    },
    artifacts,
    owner: OWNER,
    shareBaseUrl: "https://share.example.com",
    surface: "mcp",
    ensureReady: () => Promise.resolve(),
    agentApi: { request: () => Promise.reject(new Error("unused")) },
    prompts: { deliver: () => Promise.reject(new Error("unused")) },
  });
}

let seq = 0;
async function artifact(): Promise<string> {
  const id = `a-${Date.now()}-${++seq}`;
  await setupRepo.insertArtifact(
    {
      id,
      owner: OWNER,
      agentId: null,
      folderId: null,
      sourcePath: null,
      icon: null,
      title: "Roadmap",
      slug: generateSlug(),
      kind: "markdown",
      contentType: "text/markdown",
      fileName: "roadmap.md",
      storageRef: `library/${OWNER}/${id}/v1/roadmap.md`,
      sizeBytes: 1,
      version: 1,
      visibility: "private",
      interactive: false,
      expiresAt: null,
    },
    "agent",
  );
  return id;
}

async function stored(id: string) {
  const [head] = (await replicaA.db.execute(sql`
    SELECT version, title, storage_ref FROM library_artifacts WHERE id = ${id}
  `)) as unknown as { version: number; title: string; storage_ref: string }[];
  const versions = (await replicaA.db.execute(sql`
    SELECT version FROM library_artifact_versions
    WHERE artifact_id = ${id} ORDER BY version
  `)) as unknown as { version: number }[];
  return { head, versions: versions.map((v) => v.version) };
}

function refusal(outcome: PromiseSettledResult<unknown>) {
  if (outcome.status !== "rejected") return null;
  const error = outcome.reason as { code?: string; message?: string };
  return { code: error.code, message: error.message ?? String(error) };
}

async function main() {
  process.stdout.write(
    `${PAIRS} pairs of revisions naming the same version\n`,
  );
  {
    const wrong: string[] = [];
    for (let pair = 0; pair < PAIRS; pair++) {
      const id = await artifact();
      const bothStaged = meetingPoint(2);
      const outcomes = await Promise.allSettled([
        libraryOn(replicaA.db, { beforePut: bothStaged }).update(
          id,
          { content: "# from A", expectedVersion: 1 },
          { agentId: "agent-a" },
        ),
        libraryOn(replicaB.db, { beforePut: bothStaged }).update(
          id,
          { content: "# from B", expectedVersion: 1 },
          { agentId: "agent-b" },
        ),
      ]);
      const winners = outcomes.filter((o) => o.status === "fulfilled");
      const refusals = outcomes.map(refusal).filter((r) => r !== null);
      const after = await stored(id);
      const ok =
        winners.length === 1 &&
        refusals.length === 1 &&
        refusals[0]!.code === "CONFLICT" &&
        refusals[0]!.message.includes("version 2") &&
        after.head?.version === 2 &&
        after.versions.join(",") === "1,2";
      if (!ok)
        wrong.push(
          JSON.stringify({
            pair,
            winners: winners.length,
            refusals,
            after,
          }),
        );
    }
    check(
      "each pair yields exactly one new version, and the other is refused naming it",
      wrong.length === 0,
      `${wrong.length} of ${PAIRS} pairs wrong; first: ${wrong[0] ?? ""}`,
    );
  }

  process.stdout.write(
    `${PAIRS} renames naming the version a concurrent revision replaced\n`,
  );
  {
    const wrong: string[] = [];
    for (let pair = 0; pair < PAIRS; pair++) {
      const id = await artifact();
      let markChecked!: () => void;
      const renameChecked = new Promise<void>((r) => (markChecked = r));
      let published!: () => void;
      const revisionCommitted = new Promise<void>((r) => (published = r));
      const rename = libraryOn(replicaB.db, {
        beforeMetadataWrite: () => {
          markChecked();
          return revisionCommitted;
        },
      }).update(id, { title: "Plan", expectedVersion: 1 });
      rename.then(markChecked, markChecked);
      const revision = renameChecked
        .then(() =>
          libraryOn(replicaA.db).update(
            id,
            { content: "# newer", expectedVersion: 1 },
            { agentId: "agent-a" },
          ),
        )
        .finally(published);
      const [renamed, revised] = await Promise.allSettled([rename, revision]);
      const refused = refusal(renamed);
      const after = await stored(id);
      const ok =
        revised.status === "fulfilled" &&
        refused?.code === "CONFLICT" &&
        refused.message.includes("version 2") &&
        after.head?.title === "Roadmap" &&
        after.head?.version === 2;
      if (!ok)
        wrong.push(
          JSON.stringify({
            pair,
            revised: revised.status,
            refused,
            after,
          }),
        );
    }
    check(
      "a rename checked before a revision committed is refused naming it, and the title stays",
      wrong.length === 0,
      `${wrong.length} of ${PAIRS} pairs wrong; first: ${wrong[0] ?? ""}`,
    );
  }

  process.stdout.write(
    `${PAIRS} pairs of revisions naming the same version and the same upload\n`,
  );
  {
    const wrong: string[] = [];
    for (let pair = 0; pair < PAIRS; pair++) {
      const objects = sharedObjectStore();
      const id = await artifact();
      const text = `# one upload, pair ${pair}`;
      const uploadRef = objects.stage(text);
      const bothFound = meetingPoint(2);
      const outcomes = await Promise.allSettled([
        libraryOn(replicaA.db, { objects, afterUploadFound: bothFound }).update(
          id,
          { uploadRef, expectedVersion: 1 },
          { agentId: "agent-a" },
        ),
        libraryOn(replicaB.db, { objects, afterUploadFound: bothFound }).update(
          id,
          { uploadRef, expectedVersion: 1 },
          { agentId: "agent-b" },
        ),
      ]);
      const winners = outcomes.filter((o) => o.status === "fulfilled");
      const refusals = outcomes.map(refusal).filter((r) => r !== null);
      const after = await stored(id);
      const readBack = await libraryOn(replicaA.db, { objects }).getContent(id);
      const ok =
        winners.length === 1 &&
        refusals.length === 1 &&
        refusals[0]!.code === "CONFLICT" &&
        refusals[0]!.message.includes("version 2") &&
        after.head?.version === 2 &&
        after.versions.join(",") === "1,2" &&
        readBack?.content === text;
      if (!ok)
        wrong.push(
          JSON.stringify({
            pair,
            winners: winners.length,
            refusals,
            after,
            readBack: readBack?.content ?? null,
          }),
        );
    }
    check(
      "each pair yields one new version, the other is refused, and the winner's bytes read back",
      wrong.length === 0,
      `${wrong.length} of ${PAIRS} pairs wrong; first: ${wrong[0] ?? ""}`,
    );
  }

  process.stdout.write(
    `${PAIRS} refused writers retrying with their own upload\n`,
  );
  {
    const wrong: string[] = [];
    for (let pair = 0; pair < PAIRS; pair++) {
      const objects = sharedObjectStore();
      const id = await artifact();
      const bothFound = meetingPoint(2);
      const writers = [
        { db: replicaA.db, agentId: "agent-a", text: `# A, pair ${pair}` },
        { db: replicaB.db, agentId: "agent-b", text: `# B, pair ${pair}` },
      ].map((w) => ({ ...w, uploadRef: objects.stage(w.text) }));
      const outcomes = await Promise.allSettled(
        writers.map((w) =>
          libraryOn(w.db, { objects, afterUploadFound: bothFound }).update(
            id,
            { uploadRef: w.uploadRef, expectedVersion: 1 },
            { agentId: w.agentId },
          ),
        ),
      );
      const refusedAt = outcomes.findIndex((o) => o.status === "rejected");
      const winners = outcomes.filter((o) => o.status === "fulfilled");
      if (refusedAt === -1 || winners.length !== 1) {
        wrong.push(JSON.stringify({ pair, outcomes: outcomes.map(refusal) }));
        continue;
      }
      const loser = writers[refusedAt]!;
      const winner = writers[1 - refusedAt]!;
      const library = libraryOn(loser.db, { objects });
      const reread = await library.get(id);
      const retry = await library
        .update(
          id,
          { uploadRef: loser.uploadRef, expectedVersion: reread?.version },
          { agentId: loser.agentId },
        )
        .then(
          (artifact) => ({ version: artifact.version, error: null }),
          (error: Error) => ({ version: null, error: error.message }),
        );
      const after = await stored(id);
      const latest = await library.getContent(id);
      const versionTwo = await library.getContent(id, 2);
      const ok =
        reread?.version === 2 &&
        retry.version === 3 &&
        after.versions.join(",") === "1,2,3" &&
        latest?.content === loser.text &&
        versionTwo?.content === winner.text;
      if (!ok)
        wrong.push(
          JSON.stringify({
            pair,
            reread: reread?.version ?? null,
            retry,
            after,
            latest: latest?.content ?? null,
            version2: versionTwo?.content ?? null,
          }),
        );
    }
    check(
      "a refused writer re-reads, retries with its own upload, and publishes the next version with its bytes",
      wrong.length === 0,
      `${wrong.length} of ${PAIRS} pairs wrong; first: ${wrong[0] ?? ""}`,
    );
  }

  process.stdout.write(
    `${PAIRS} pairs of inline revisions leaving no object behind\n`,
  );
  {
    const wrong: string[] = [];
    for (let pair = 0; pair < PAIRS; pair++) {
      const objects = sharedObjectStore();
      const id = await artifact();
      const bothStaged = meetingPoint(2);
      const outcomes = await Promise.allSettled([
        libraryOn(replicaA.db, { objects, beforePut: bothStaged }).update(
          id,
          { content: "# from A", expectedVersion: 1 },
          { agentId: "agent-a" },
        ),
        libraryOn(replicaB.db, { objects, beforePut: bothStaged }).update(
          id,
          { content: "# from B", expectedVersion: 1 },
          { agentId: "agent-b" },
        ),
      ]);
      const winners = outcomes.filter((o) => o.status === "fulfilled");
      const after = await stored(id);
      const written = objects
        .keys()
        .filter((key) => key.startsWith(`library/${OWNER}/${id}/v2`));
      const ok =
        winners.length === 1 &&
        written.length === 1 &&
        written[0] === after.head?.storage_ref;
      if (!ok)
        wrong.push(
          JSON.stringify({ pair, winners: winners.length, written, after }),
        );
    }
    check(
      "a refused inline revision leaves no object under its own version key",
      wrong.length === 0,
      `${wrong.length} of ${PAIRS} pairs wrong; first: ${wrong[0] ?? ""}`,
    );
  }
}

try {
  await main();
} finally {
  await replicaA.sql.end({ timeout: 0 });
  await replicaB.sql.end({ timeout: 0 });
}

process.stdout.write(
  failures.length === 0
    ? `\nall ${checked} checks passed\n`
    : `\n${failures.length} of ${checked} checks failed:\n${failures.map((f) => `  - ${f}`).join("\n")}\n`,
);
process.exit(failures.length === 0 ? 0 : 1);
