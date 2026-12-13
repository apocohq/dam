// TEST_OVERVIEW: An update can name the version it replaces. The library then
// TEST_OVERVIEW: refuses it with CONFLICT when the artifact has moved on, and the
// TEST_OVERVIEW: message names the live version, so an Agent re-reads and retries
// TEST_OVERVIEW: instead of overwriting a newer revision. The agent's
// TEST_OVERVIEW: update_artifact tool takes the version as `expected_version`.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";

import {
  createMcpSession,
  type McpSessionDeps,
} from "../../apps/harness-api-server/mcp-endpoint.js";
import type {
  ArtifactLibraryRepository,
  ArtifactRow,
} from "../../modules/artifact-library/infrastructure/artifact-library-repository.js";
import { createArtifactLibraryService } from "../../modules/artifact-library/services/artifact-library-service.js";
import type { ArtifactService } from "../../modules/artifacts/services/artifact-service.js";

function row(overrides: Partial<ArtifactRow> = {}): ArtifactRow {
  return {
    id: "a1",
    owner: "o1",
    agentId: "agent-1",
    folderId: null,
    sourcePath: null,
    icon: null,
    title: "Roadmap",
    slug: "slug-a",
    kind: "markdown",
    contentType: "text/markdown",
    fileName: "roadmap.md",
    storageRef: "library/o1/a1/v1/roadmap.md",
    sizeBytes: 10,
    version: 1,
    visibility: "private",
    interactive: false,
    expiresAt: null,
    viewCount: 0,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  };
}

interface Library {
  rows: ArtifactRow[];
  racingWrite?: Partial<ArtifactRow> | "delete";
}

function repoOver(library: Library): ArtifactLibraryRepository {
  const find = (id: string, owner: string) =>
    library.rows.find((r) => r.id === id && r.owner === owner) ?? null;
  const race = (id: string, owner: string) => {
    const pending = library.racingWrite;
    library.racingWrite = undefined;
    if (pending === "delete")
      library.rows = library.rows.filter((r) => r.id !== id);
    else if (pending) Object.assign(find(id, owner) ?? {}, pending);
  };
  const compareAndSet = (
    id: string,
    owner: string,
    expected: number | undefined,
    patch: Partial<ArtifactRow>,
  ) => {
    race(id, owner);
    const found = find(id, owner);
    if (!found || (expected !== undefined && found.version !== expected))
      return Promise.resolve(null);
    Object.assign(found, patch);
    return Promise.resolve(found);
  };
  return new Proxy({} as ArtifactLibraryRepository, {
    get: (_target, method: string) => {
      if (method === "getArtifact")
        return (id: string, owner: string) => Promise.resolve(find(id, owner));
      if (method === "updateArtifact")
        return (
          id: string,
          owner: string,
          patch: Partial<ArtifactRow>,
          expected?: number,
        ) => compareAndSet(id, owner, expected, patch);
      if (method === "advanceVersion")
        return (
          id: string,
          owner: string,
          expected: number,
          patch: Partial<ArtifactRow>,
        ) => compareAndSet(id, owner, expected, patch);
      if (method === "listViewers") return () => Promise.resolve([]);
      throw new Error(`${method} is not expected`);
    },
  });
}

function serviceOver(
  library: Library,
  artifacts = {
    put: () => Promise.resolve(),
    delete: () => Promise.resolve(),
  } as unknown as ArtifactService,
) {
  return createArtifactLibraryService({
    repo: repoOver(library),
    artifacts,
    owner: "o1",
    shareBaseUrl: "https://share.example.com",
    surface: "mcp",
    ensureReady: () => Promise.resolve(),
    agentApi: { request: () => Promise.reject(new Error("unused")) },
    prompts: { deliver: () => Promise.reject(new Error("unused")) },
  });
}

/** UNIT_BOUNDARY_DESCRIPTION: an object store that records which keys an update wrote and which it deleted. */
function objectsRecorded() {
  const written: string[] = [];
  const deleted: string[] = [];
  const service = {
    put: ({ key }: { key: string }) => {
      written.push(key);
      return Promise.resolve();
    },
    verifyUpload: () =>
      Promise.resolve({ contentType: "text/markdown", sizeBytes: 6 }),
    delete: (key: string) => {
      deleted.push(key);
      return Promise.resolve();
    },
  } as unknown as ArtifactService;
  return { written, deleted, service };
}

describe("an update that names the version it replaces", () => {
  // TEST_SCENARIO: An Agent read version 2, and the owner has since saved version 3; its revision is refused and the message names version 3, so the Agent knows what to re-read.
  it("is refused with the live version when the artifact has moved on", async () => {
    const library = { rows: [row({ version: 3 })] };
    await expect(
      serviceOver(library).update(
        "a1",
        { content: "# stale", expectedVersion: 2 },
        { agentId: "agent-1" },
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("version 3"),
    });
    expect(library.rows[0]!.version).toBe(3);
  });

  it("publishes the next version when it names the live one", async () => {
    const library = { rows: [row({ version: 3 })] };
    await expect(
      serviceOver(library).update(
        "a1",
        { content: "# fresh", expectedVersion: 3 },
        { agentId: "agent-1" },
      ),
    ).resolves.toMatchObject({ version: 4 });
  });

  // TEST_SCENARIO: Two revisions pass the version check together and the repository's compare-and-set lets only one in; the loser's message names the version the winner wrote.
  it("names the winner's version when a concurrent revision got in first", async () => {
    const library: Library = {
      rows: [row({ version: 3 })],
      racingWrite: { version: 4 },
    };
    await expect(
      serviceOver(library).update(
        "a1",
        { content: "# mine", expectedVersion: 3 },
        { agentId: "agent-1" },
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("version 4"),
    });
  });

  it("names the winner's version for a concurrent revision that named none", async () => {
    const library: Library = {
      rows: [row({ version: 3 })],
      racingWrite: { version: 4 },
    };
    await expect(
      serviceOver(library).update("a1", { content: "# mine" }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("version 4"),
    });
  });

  // TEST_SCENARIO: Two Agents publish the same upload as the next version; the refused one leaves the upload in place, because the winner's version now points at it.
  it("leaves a staged upload in place when it is refused", async () => {
    const objects = objectsRecorded();
    const library: Library = {
      rows: [row({ version: 3 })],
      racingWrite: { version: 4 },
    };
    await expect(
      serviceOver(library, objects.service).update(
        "a1",
        { uploadRef: "library/o1/staging/u1/roadmap.md", expectedVersion: 3 },
        { agentId: "agent-1" },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(objects.deleted).toEqual([]);
  });

  it("removes the object it wrote itself when it is refused", async () => {
    const objects = objectsRecorded();
    const library: Library = {
      rows: [row({ version: 3 })],
      racingWrite: { version: 4 },
    };
    await expect(
      serviceOver(library, objects.service).update(
        "a1",
        { content: "# mine", expectedVersion: 3 },
        { agentId: "agent-1" },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(objects.written).toHaveLength(1);
    expect(objects.written[0]).toMatch(/^library\/o1\/a1\/v4-/);
    expect(objects.deleted).toEqual(objects.written);
  });

  it("is not found when the artifact was deleted under it", async () => {
    const library: Library = {
      rows: [row({ version: 3 })],
      racingWrite: "delete",
    };
    await expect(
      serviceOver(library).update("a1", { title: "Plan", expectedVersion: 3 }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});

describe("a metadata edit that names the version it replaces", () => {
  it("is refused with the live version when the artifact has moved on", async () => {
    const library = { rows: [row({ version: 3 })] };
    await expect(
      serviceOver(library).update("a1", { title: "Plan", expectedVersion: 2 }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("version 3"),
    });
    expect(library.rows[0]!.title).toBe("Roadmap");
  });

  // TEST_SCENARIO: A new version lands after the edit's check but before its write; the write names the version in its own UPDATE, so the rename is refused rather than applied over the newer revision.
  it("is refused when a revision lands between its check and its write", async () => {
    const library: Library = {
      rows: [row({ version: 3 })],
      racingWrite: { version: 4 },
    };
    await expect(
      serviceOver(library).update("a1", { title: "Plan", expectedVersion: 3 }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: expect.stringContaining("version 4"),
    });
    expect(library.rows[0]!.title).toBe("Roadmap");
  });

  it("edits in place and keeps the version when it names the live one", async () => {
    const library = { rows: [row({ version: 3 })] };
    await expect(
      serviceOver(library).update("a1", { title: "Plan", expectedVersion: 3 }),
    ).resolves.toMatchObject({ title: "Plan", version: 3 });
  });
});

async function mcpClientOver(library: Library) {
  const session = createMcpSession("agent-1", {
    channelManager: {},
    k8s: { namespace: "platform" },
    maxArtifactBytes: 10 * 1024 * 1024,
    artifactLibrary: serviceOver(library),
  } as unknown as McpSessionDeps);
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await session.server.connect(serverTransport);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientTransport);
  return client;
}

function text(result: Awaited<ReturnType<Client["callTool"]>>): string {
  return (result.content as { text: string }[])[0]!.text;
}

describe("the agent's update_artifact tool takes the version it replaces", () => {
  // TEST_SCENARIO: The tool tells an Agent the loop: read `version` from get_artifact, pass it, and on a conflict read again before retrying.
  it("offers an optional expected_version and explains the loop", async () => {
    const client = await mcpClientOver({ rows: [] });
    const { tools } = await client.listTools();
    const update = tools.find((t) => t.name === "update_artifact")!;
    const properties = update.inputSchema.properties as Record<
      string,
      { type?: string; exclusiveMinimum?: number }
    >;
    expect(properties.expected_version).toMatchObject({ type: "integer" });
    expect(update.inputSchema.required).not.toContain("expected_version");
    expect(update.description).toContain("`expected_version`");
    expect(update.description).toContain("get_artifact");
    expect(update.description).toContain("conflict");
  });

  // TEST_SCENARIO: An Agent publishes over a version it read before the owner saved a newer one; the tool refuses, names the live version and leaves the artifact as it was.
  it("refuses a stale version and names the live one", async () => {
    const library = { rows: [row({ version: 3 })] };
    const client = await mcpClientOver(library);
    const result = await client.callTool({
      name: "update_artifact",
      arguments: { id: "a1", content: "# stale", expected_version: 2 },
    });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("version 3");
    expect(library.rows[0]!.version).toBe(3);
  });

  it("publishes when the version it names is the live one", async () => {
    const library = { rows: [row({ version: 3 })] };
    const client = await mcpClientOver(library);
    const result = await client.callTool({
      name: "update_artifact",
      arguments: { id: "a1", content: "# fresh", expected_version: 3 },
    });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(text(result))).toMatchObject({ version: 4 });
  });

  it.each([0, -1, 1.5])("refuses %j as a version", async (version) => {
    const library = { rows: [row({ version: 3 })] };
    const client = await mcpClientOver(library);
    const result = await client.callTool({
      name: "update_artifact",
      arguments: { id: "a1", content: "# x", expected_version: version },
    });
    expect(result.isError).toBe(true);
    expect(library.rows[0]!.version).toBe(3);
  });
});
