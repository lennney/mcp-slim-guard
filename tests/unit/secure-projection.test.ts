import { describe, expect, it, vi } from "vitest";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import {
  CALL_TOOL,
  FIND_TOOL,
  READ_RESULT,
  type ResultDeliveryStore,
  SecureProjectionKernel,
} from "../../src/secure-projection.js";
import { ToolInputValidator } from "../../src/tool-input-validator.js";

const tools: Tool[] = [
  {
    name: "github_search_repositories",
    title: "Search repositories",
    description: "Search GitHub repositories by query",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", minLength: 1 } },
      required: ["query"],
      additionalProperties: false,
    },
    outputSchema: {
      type: "object",
      properties: { count: { type: "number" } },
      required: ["count"],
    },
    annotations: { readOnlyHint: true },
    _meta: { provider: "github" },
    "x-slim-guard-fixture": { preserve: true },
    tool_ref: "untrusted-upstream-value",
  } as Tool,
  {
    name: "files_read_document",
    description: "读取本地文档内容",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "github_create_issue",
    description: "Create an issue",
    inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
  },
  {
    name: "calendar_list_events",
    description: "List calendar events",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "agent_search_free_search_advanced",
    title: "Advanced web search",
    description: "Search the web with quality controls and optional filters.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        language: { type: "string", description: "Preferred result language" },
        include_domains: {
          type: "array",
          description: "Only return results from these web domains",
          items: { type: "string" },
        },
      },
      required: ["query"],
    },
  },
];

function parseText(result: CallToolResult): Record<string, unknown> {
  const content = result.content[0];
  if (!content || content.type !== "text") throw new Error("Expected text result");
  return JSON.parse(content.text) as Record<string, unknown>;
}

function textChunk(result: CallToolResult): string {
  const content = result.content[0];
  if (!content || content.type !== "text") throw new Error("Expected text result");
  return content.text;
}

describe("SecureProjectionKernel", () => {
  it("advertises literal and typed local result retrieval without adding a fourth public tool", () => {
    const kernel = new SecureProjectionKernel(tools);
    const readResult = kernel.listTools().find((tool) => tool.name === READ_RESULT);

    expect(kernel.listTools().map((tool) => tool.name)).toEqual([FIND_TOOL, CALL_TOOL, READ_RESULT]);
    expect(readResult?.inputSchema).toMatchObject({
      properties: {
        query: { type: "string", maxLength: 256 },
        fallback_query: { type: "string", maxLength: 256 },
      },
      required: ["result_ref"],
    });
    const selector = readResult?.inputSchema.properties?.selector as { oneOf?: unknown[] } | undefined;
    const selectorKinds = (selector?.oneOf ?? []).map(
      (entry) => (entry as { properties?: { kind?: { const?: string } } }).properties?.kind?.const,
    );
    expect(selectorKinds).toEqual(["json_pointer", "row_field_equals", "log_anchor_window"]);
    expect((selector?.oneOf?.[0] as { properties?: Record<string, unknown> }).properties?.pointer).toMatchObject({
      type: "string",
      maxLength: 512,
    });
    expect((readResult?.inputSchema as { oneOf?: unknown[] }).oneOf).toHaveLength(4);
  });

  it("schema-validates exactly one read_result access path", () => {
    const kernel = new SecureProjectionKernel(tools);
    const readResult = kernel.listTools().find((tool) => tool.name === READ_RESULT);
    if (!readResult) throw new Error("read_result missing");
    const validator = new ToolInputValidator();
    const ref = "result_" + "a".repeat(32);

    expect(validator.validate(readResult, { result_ref: ref }).valid).toBe(true);
    expect(validator.validate(readResult, { result_ref: ref, cursor: 0 }).valid).toBe(true);
    expect(validator.validate(readResult, { result_ref: ref, query: "marker" }).valid).toBe(true);
    expect(
      validator.validate(readResult, {
        result_ref: ref,
        selector: { kind: "json_pointer", pointer: "/payload" },
        fallback_query: "marker",
      }).valid,
    ).toBe(true);
    expect(validator.validate(readResult, { result_ref: ref, query: "marker", cursor: 0 }).valid).toBe(false);
    expect(
      validator.validate(readResult, {
        result_ref: ref,
        selector: { kind: "json_pointer", pointer: "/payload" },
      }).valid,
    ).toBe(false);
    expect(validator.validate(readResult, { result_ref: ref, fallback_query: "marker" }).valid).toBe(false);
  });

  it("exposes exactly the three product tools", () => {
    const kernel = new SecureProjectionKernel(tools);
    expect(kernel.listTools().map((tool) => tool.name)).toEqual([FIND_TOOL, CALL_TOOL, READ_RESULT]);
  });

  it("does not preload the catalog into the fixed three-tool surface", () => {
    const kernel = new SecureProjectionKernel(tools);
    const findTool = kernel.listTools().find((tool) => tool.name === FIND_TOOL);

    expect(findTool?.description).not.toContain("agent_search_free_search_advanced");
    expect(findTool?.description).not.toContain("Advanced web search");
  });

  it("advertises and enforces the bounded find_tool input contract locally", async () => {
    const kernel = new SecureProjectionKernel(tools);
    const findTool = kernel.listTools().find((tool) => tool.name === FIND_TOOL);

    expect(findTool?.inputSchema).toMatchObject({
      properties: { query: { type: "string", minLength: 1, maxLength: 256 } },
      required: ["query"],
      additionalProperties: false,
    });

    const accepted = await kernel.call(FIND_TOOL, { query: "😀".repeat(256) }, vi.fn());
    const tooLong = await kernel.call(FIND_TOOL, { query: "😀".repeat(257) }, vi.fn());
    const paddedTooLong = await kernel.call(FIND_TOOL, { query: `${" ".repeat(256)}x` }, vi.fn());
    const additional = await kernel.call(FIND_TOOL, { query: "github", untrusted: true }, vi.fn());

    expect(accepted.isError).not.toBe(true);
    expect(tooLong.isError).toBe(true);
    expect(textChunk(tooLong)).toContain("256 code points");
    expect(paddedTooLong.isError).toBe(true);
    expect(textChunk(paddedTooLong)).toContain("256 code points");
    expect(additional.isError).toBe(true);
    expect(textChunk(additional)).toContain("Unexpected parameter: untrusted");
  });

  it("takes an immutable catalog snapshot before discovery and invocation", async () => {
    const source: Tool = {
      name: "snapshot_tool",
      description: "Original quartz operation",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
    };
    const kernel = new SecureProjectionKernel([source]);
    const original = parseText(await kernel.call(FIND_TOOL, { query: "original quartz" }, vi.fn()));
    const match = (original.matches as Array<Record<string, unknown>>)[0];

    source.name = "mutated_tool";
    source.description = "Changed saffron capability";
    source.inputSchema.properties = { injected: { type: "string" } };

    const repeated = parseText(await kernel.call(FIND_TOOL, { query: "original quartz" }, vi.fn()));
    const mutated = parseText(await kernel.call(FIND_TOOL, { query: "changed saffron" }, vi.fn()));
    const invoke = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "ok" }] });
    await kernel.call(CALL_TOOL, { tool_ref: match.tool_ref, arguments: {} }, invoke);

    expect(repeated.catalog_digest).toBe(original.catalog_digest);
    expect((repeated.matches as Array<Record<string, unknown>>)[0]).toMatchObject({
      name: "snapshot_tool",
      input_schema: { type: "object", properties: {}, additionalProperties: false },
    });
    expect(mutated.matches).toEqual([]);
    expect(invoke).toHaveBeenCalledWith("snapshot_tool", {});
  });

  it("uses canonical catalog digests independent of object property order", async () => {
    const first: Tool = {
      name: "canonical_tool",
      description: "Canonical operation",
      inputSchema: {
        type: "object",
        properties: { alpha: { type: "string" }, beta: { type: "number" } },
        required: ["alpha"],
      },
    };
    const second = {
      inputSchema: {
        required: ["alpha"],
        properties: { beta: { type: "number" }, alpha: { type: "string" } },
        type: "object",
      },
      description: "Canonical operation",
      name: "canonical_tool",
    } as Tool;

    const firstResult = parseText(
      await new SecureProjectionKernel([first]).call(FIND_TOOL, { query: "canonical operation" }, vi.fn()),
    );
    const secondResult = parseText(
      await new SecureProjectionKernel([second]).call(FIND_TOOL, { query: "canonical operation" }, vi.fn()),
    );

    expect(secondResult.catalog_digest).toBe(firstResult.catalog_digest);
    expect((secondResult.matches as Array<Record<string, unknown>>)[0].tool_ref).toBe(
      (firstResult.matches as Array<Record<string, unknown>>)[0].tool_ref,
    );
  });

  it("breaks equal-score ties with locale-independent catalog order", async () => {
    const tied = ["zeta_tool", "äther_tool", "alpha_tool"].map((name): Tool => ({
      name,
      description: "Shared operation",
      inputSchema: { type: "object", properties: {} },
    }));
    const kernel = new SecureProjectionKernel(tied);
    const result = parseText(await kernel.call(FIND_TOOL, { query: "shared operation" }, vi.fn()));

    expect((result.matches as Array<Record<string, unknown>>).map((match) => match.name)).toEqual([
      "alpha_tool",
      "zeta_tool",
      "äther_tool",
    ]);
  });

  it("keeps the zero-match catalog preview within its fixed internal budget", async () => {
    const largeCatalog = Array.from({ length: 100 }, (_, index): Tool => ({
      name: `namespace_${index}_tool_with_a_long_descriptive_name`,
      title: `Tool ${index} ${"summary ".repeat(30)}`,
      description: "The longer description must not expand the public three-tool surface without a bound.",
      inputSchema: {
        type: "object",
        properties: Object.fromEntries(
          Array.from({ length: 8 }, (__, propertyIndex) => [
            `parameter_${propertyIndex}_with_a_long_name`,
            { type: "string" },
          ]),
        ),
      },
    }));
    const kernel = new SecureProjectionKernel(largeCatalog);
    const result = await kernel.call(FIND_TOOL, { query: "no matching capability" }, vi.fn());
    const body = parseText(result);
    const preview = String(body.catalog_preview);
    const weightedChars = Array.from(preview).reduce(
      (total, character) => total + (character.codePointAt(0)! <= 0x7f ? 1 : 2),
      0,
    );

    expect(weightedChars).toBeLessThanOrEqual(1_600);
    expect(preview).toContain("more authorized tools");
    expect(preview).toContain("remaining namespaces");
  });

  it("finds at most three matches and preserves complete MCP tool metadata", async () => {
    const kernel = new SecureProjectionKernel(tools);
    const result = await kernel.call(FIND_TOOL, { query: "github" }, vi.fn());
    const body = parseText(result);
    const matches = body.matches as Array<Record<string, unknown>>;

    expect(matches).toHaveLength(2);
    expect(matches[0]).toHaveProperty("tool_ref");
    expect(matches.map((match) => match.name)).toEqual(["github_search_repositories", "github_create_issue"]);
    expect(matches.find((match) => match.name === "github_search_repositories")?.input_schema).toEqual(
      tools[0].inputSchema,
    );
    expect(matches[0]).toMatchObject({
      title: "Search repositories",
      outputSchema: (tools[0] as Tool & Record<string, unknown>).outputSchema,
      annotations: { readOnlyHint: true },
      _meta: { provider: "github" },
      "x-slim-guard-fixture": { preserve: true },
    });
    expect(matches[0]).not.toHaveProperty("inputSchema");
    expect(matches[0].tool_ref).not.toBe("untrusted-upstream-value");
    expect(matches[0].tool_ref).toMatch(/^tool_[a-f0-9]{16}_\d+$/);
  });

  it("searches Unicode descriptions without a model dependency", async () => {
    const kernel = new SecureProjectionKernel(tools);
    const result = await kernel.call(FIND_TOOL, { query: "读取文档" }, vi.fn());
    const body = parseText(result);
    const matches = body.matches as Array<Record<string, unknown>>;

    expect(matches[0]?.name).toBe("files_read_document");
  });

  it("uses titles and parameter descriptions to rank natural-language intent", async () => {
    const kernel = new SecureProjectionKernel(tools);
    const result = await kernel.call(
      FIND_TOOL,
      { query: "高级网页搜索 advanced filters result language web domains" },
      vi.fn(),
    );
    const body = parseText(result);
    const matches = body.matches as Array<Record<string, unknown>>;

    expect(matches[0]?.name).toBe("agent_search_free_search_advanced");
  });

  it("indexes bounded nested input, enum, array-item, and output schema terms", async () => {
    const schemaTools: Tool[] = [
      {
        name: "connection_configure",
        description: "Apply connection settings.",
        inputSchema: {
          type: "object",
          properties: {
            connection: {
              type: "object",
              properties: {
                tls: {
                  type: "object",
                  properties: {
                    certificate_fingerprint: { type: "string", description: "Expected certificate fingerprint" },
                  },
                },
              },
            },
          },
        },
      },
      {
        name: "workflow_transition",
        description: "Move an item to a selected lifecycle value.",
        inputSchema: {
          type: "object",
          properties: {
            state: { type: "string", description: "Target lifecycle value", enum: ["draft", "ready_for_review"] },
          },
        },
      },
      {
        name: "records_ingest",
        description: "Ingest records.",
        inputSchema: {
          type: "object",
          properties: {
            records: {
              type: "array",
              items: {
                type: "object",
                properties: { deduplication_key: { type: "string", description: "去重键" } },
              },
            },
          },
        },
      },
      {
        name: "artifact_inspect",
        description: "Inspect an artifact record.",
        inputSchema: { type: "object", properties: { target: { type: "string" } } },
        outputSchema: {
          type: "object",
          properties: {
            artifact: {
              type: "object",
              properties: {
                provenance: {
                  type: "object",
                  properties: { digest: { type: "string", description: "Artifact provenance digest" } },
                },
              },
            },
          },
        },
      },
    ];
    const kernel = new SecureProjectionKernel(schemaTools);
    const cases = [
      ["certificate fingerprint", "connection_configure"],
      ["ready for review", "workflow_transition"],
      ["去重键", "records_ingest"],
      ["provenance digest", "artifact_inspect"],
    ] as const;

    for (const [query, expectedName] of cases) {
      const body = parseText(await kernel.call(FIND_TOOL, { query }, vi.fn()));
      const matches = body.matches as Array<Record<string, unknown>>;
      const expectedTool = schemaTools.find((tool) => tool.name === expectedName);
      expect(matches[0]?.name).toBe(expectedName);
      expect(matches[0]?.input_schema).toEqual(expectedTool?.inputSchema);
    }
  });

  it("does not return weak shared-field matches beside a strong intent match", async () => {
    const kernel = new SecureProjectionKernel(tools);
    const result = await kernel.call(FIND_TOOL, { query: "advanced web search domains language" }, vi.fn());
    const body = parseText(result);
    const matches = body.matches as Array<Record<string, unknown>>;

    expect(matches.map((match) => match.name)).toEqual(["agent_search_free_search_advanced"]);
  });

  it("returns the compact catalog preview instead of guessing when no tool matches", async () => {
    const kernel = new SecureProjectionKernel(tools);
    const result = await kernel.call(FIND_TOOL, { query: "完全未知的能力" }, vi.fn());
    const body = parseText(result);

    expect(body.matches).toEqual([]);
    expect(body.catalog_preview).toContain("agent_search_free_search_advanced");
    expect(body.retry_hint).toContain("catalog terms");
    expect(body.retry_hint).toContain("untrusted discovery data");
  });

  it("recovers an English-only catalog from a Chinese discovery miss without guessing", async () => {
    const kernel = new SecureProjectionKernel(tools);
    const first = parseText(await kernel.call(FIND_TOOL, { query: "高级网页搜索" }, vi.fn()));

    expect(first.matches).toEqual([]);
    expect(first.catalog_preview).toContain("agent_search_free_search_advanced");
    expect(first.catalog_preview).toContain("Advanced web search");

    const retry = parseText(await kernel.call(FIND_TOOL, { query: "advanced web search" }, vi.fn()));
    const matches = retry.matches as Array<Record<string, unknown>>;
    expect(matches[0]?.name).toBe("agent_search_free_search_advanced");
  });

  it("invokes only a reference issued by the current catalog", async () => {
    const kernel = new SecureProjectionKernel(tools);
    const find = parseText(await kernel.call(FIND_TOOL, { query: "search repositories" }, vi.fn()));
    const match = (find.matches as Array<Record<string, unknown>>)[0];
    const invoke = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "ok" }],
      structuredContent: { count: 1 },
      _meta: { traceId: "trace-1" },
    });

    const result = await kernel.call(CALL_TOOL, { tool_ref: match.tool_ref, arguments: { query: "mcp" } }, invoke);

    expect(invoke).toHaveBeenCalledWith("github_search_repositories", { query: "mcp" });
    expect(result).toEqual({
      content: [{ type: "text", text: "ok" }],
      structuredContent: { count: 1 },
      _meta: { traceId: "trace-1" },
    });

    const rejected = await kernel.call(CALL_TOOL, { tool_ref: "github_search_repositories", arguments: {} }, invoke);
    expect(rejected.isError).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("returns the exact upstream result when result delivery fails without changing arguments or retrying", async () => {
    const delivery: ResultDeliveryStore = {
      capture: vi.fn(() => {
        throw new Error("projection unavailable");
      }),
      read: vi.fn(() => ({ content: [{ type: "text", text: "unused" }] })),
      clear: vi.fn(),
    };
    const kernel = new SecureProjectionKernel(tools, delivery);
    const find = parseText(await kernel.call(FIND_TOOL, { query: "search repositories" }, vi.fn()));
    const match = (find.matches as Array<Record<string, unknown>>)[0];
    const exactArguments = { query: "mcp", nested: { preserve: true } };
    const upstreamResult: CallToolResult = {
      content: [{ type: "text", text: "upstream-ok" }],
      structuredContent: { marker: "once-only" },
      _meta: { traceId: "trace-1" },
    };
    const invoke = vi.fn().mockResolvedValue(upstreamResult);

    const result = await kernel.call(CALL_TOOL, { tool_ref: match.tool_ref, arguments: exactArguments }, invoke);

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke.mock.calls[0]?.[1]).toBe(exactArguments);
    expect(delivery.capture).toHaveBeenCalledTimes(1);
    expect(delivery.capture).toHaveBeenCalledWith(upstreamResult, expect.any(Function), tools[0]);
    expect(result).toBe(upstreamResult);
  });

  it("reports upstream errors as allowed upstream outcomes rather than projection rejection", async () => {
    const kernel = new SecureProjectionKernel(tools);
    const find = parseText(await kernel.call(FIND_TOOL, { query: "search repositories" }, vi.fn()));
    const match = (find.matches as Array<Record<string, unknown>>)[0];
    const invoke = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "UNSUPPORTED_FILTER" }],
      isError: true,
    });

    const observed = await kernel.callObserved(
      CALL_TOOL,
      { tool_ref: match.tool_ref, arguments: { query: "mcp", time_range: "day" } },
      invoke,
    );

    expect(observed.result.isError).toBe(true);
    expect(observed.report).toMatchObject({
      outcome: "upstream_error",
      upstreamInvoked: true,
      upstreamToolName: "github_search_repositories",
      upstreamIsError: true,
      capsule: {
        phase: "delivery",
        outcome: "pass_through",
        reason: "upstream_error",
      },
    });
  });

  it("keeps schema-bound results on the exact pass-through path", async () => {
    const kernel = new SecureProjectionKernel(tools);
    const find = parseText(await kernel.call(FIND_TOOL, { query: "search repositories" }, vi.fn()));
    const match = (find.matches as Array<Record<string, unknown>>)[0];
    const upstreamResult: CallToolResult = {
      content: [{ type: "text", text: "x".repeat(25_000) }],
      structuredContent: { count: 1 },
    };
    const invoke = vi.fn().mockResolvedValue(upstreamResult);

    const observed = await kernel.callObserved(
      CALL_TOOL,
      { tool_ref: match.tool_ref, arguments: { query: "mcp" } },
      invoke,
    );

    expect(observed.result).toBe(upstreamResult);
    expect(observed.report).toMatchObject({
      outcome: "pass_through",
      upstreamInvoked: true,
      capsule: {
        phase: "delivery",
        outcome: "pass_through",
        reason: "schema_bound",
      },
    });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("captures a large result once and retrieves bounded chunks without re-invoking", async () => {
    const kernel = new SecureProjectionKernel(tools);
    const find = parseText(await kernel.call(FIND_TOOL, { query: "advanced web search" }, vi.fn()));
    const match = (find.matches as Array<Record<string, unknown>>)[0];
    const largeText = "x".repeat(25_000);
    const invoke = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: largeText }],
      isError: false,
    });

    const callResult = await kernel.call(CALL_TOOL, { tool_ref: match.tool_ref, arguments: { query: "mcp" } }, invoke);
    const capsule = parseText(callResult);
    expect(capsule.result_ref).toMatch(/^result_[a-f0-9]{32}$/);
    expect(callResult.structuredContent).not.toHaveProperty("preview");
    expect(callResult._meta?.["io.github.lennney/slim-guard"]).not.toHaveProperty("preview");

    const chunks: string[] = [];
    let cursor = capsule.replay_cursor as number;
    let finalCursor = cursor;
    for (let page = 0; page < 10; page++) {
      finalCursor = cursor;
      const result = await kernel.call(READ_RESULT, { result_ref: capsule.result_ref, cursor }, invoke);
      const metadata = result.structuredContent as Record<string, unknown>;
      chunks.push(textChunk(result));
      if (metadata.done) break;
      cursor = metadata.next_cursor as number;
    }

    expect({
      content: [{ type: "text", text: largeText }],
      ...((capsule.result_shape as Record<string, unknown> | undefined) ?? {}),
    }).toEqual({
      content: [{ type: "text", text: chunks.join("") }],
      isError: false,
    });
    const retryFinal = await kernel.call(READ_RESULT, { result_ref: capsule.result_ref, cursor: finalCursor }, invoke);
    expect(retryFinal.structuredContent).toHaveProperty("done", true);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("searches a captured result locally without re-invoking upstream", async () => {
    const kernel = new SecureProjectionKernel(tools);
    const find = parseText(await kernel.call(FIND_TOOL, { query: "advanced web search" }, vi.fn()));
    const match = (find.matches as Array<Record<string, unknown>>)[0];
    const marker = "LOCAL-RESULT-SEARCH-MARKER";
    const invoke = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: `${"context ".repeat(3_000)}${marker}${" tail".repeat(3_000)}` }],
    });

    const delivered = parseText(await kernel.call(CALL_TOOL, { tool_ref: match.tool_ref, arguments: {} }, invoke));
    const searched = await kernel.callObserved(
      READ_RESULT,
      { result_ref: delivered.result_ref, query: marker },
      invoke,
    );

    expect(textChunk(searched.result)).toContain(marker);
    expect(searched.report).toMatchObject({ outcome: "search", upstreamInvoked: false });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("rejects an out-of-range cursor without destroying the captured result", async () => {
    const kernel = new SecureProjectionKernel(tools);
    const find = parseText(await kernel.call(FIND_TOOL, { query: "advanced web search" }, vi.fn()));
    const match = (find.matches as Array<Record<string, unknown>>)[0];
    const invoke = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "x".repeat(25_000) }],
    });
    const callResult = await kernel.call(CALL_TOOL, { tool_ref: match.tool_ref, arguments: {} }, invoke);
    const capsule = parseText(callResult);

    const rejected = await kernel.call(
      READ_RESULT,
      { result_ref: capsule.result_ref, cursor: Number.MAX_SAFE_INTEGER },
      invoke,
    );
    expect(rejected.isError).toBe(true);

    const first = await kernel.call(READ_RESULT, { result_ref: capsule.result_ref }, invoke);
    expect(first.structuredContent).toHaveProperty("cursor", 0);
    expect(textChunk(first)).not.toBe("");
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("invalidates old references when the catalog is replaced", async () => {
    const kernel = new SecureProjectionKernel(tools);
    const find = parseText(await kernel.call(FIND_TOOL, { query: "advanced web search" }, vi.fn()));
    const oldRef = (find.matches as Array<Record<string, unknown>>)[0].tool_ref;
    const invoke = vi.fn().mockResolvedValue({
      content: [{ type: "text", text: "x".repeat(25_000) }],
    });
    const delivered = parseText(await kernel.call(CALL_TOOL, { tool_ref: oldRef, arguments: {} }, invoke));

    const lifecycle = kernel.replaceCatalog([tools[1]]);
    const result = await kernel.call(CALL_TOOL, { tool_ref: oldRef, arguments: {} }, invoke);
    const recovered = await kernel.call(READ_RESULT, { result_ref: delivered.result_ref }, invoke);

    expect(lifecycle).toEqual({ invalidatedResults: 1 });
    expect(result.isError).toBe(true);
    expect(recovered.isError).toBe(true);
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});
