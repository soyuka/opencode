import { expect } from "bun:test"
import { LayerNode } from "@opencode-ai/core/effect/layer-node"
import { Effect } from "effect"
import { MCP } from "../../src/mcp/index"
import { McpCatalog } from "../../src/mcp/catalog"
import { EventV2Bridge } from "../../src/event-v2-bridge"
import { EXTENSION, META, groupsServer, tool, type Wire } from "../fixture/mcp-groups-server"
import { pollWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(LayerNode.compile(LayerNode.group([MCP.node, EventV2Bridge.node])))

const remote = (url: string) => ({ type: "remote" as const, url, oauth: false as const })
const groupsOn = { config: { experimental: { mcp_groups: true } } }
const options = { toolCallId: "call_1", abortSignal: new AbortController().signal, messages: [] } as any

const execute = (entry: MCP.McpTool, args: Record<string, unknown>) =>
  Effect.promise(() => McpCatalog.convertTool(entry.def, entry.client, entry.timeout).execute!(args, options))

const methods = (wire: Wire[]) => wire.map((message) => message.method)

it.instance("flag off: initialize, tools/list and tools/call are stock", () =>
  Effect.gen(function* () {
    const server = yield* groupsServer({ extension: true })
    const mcp = yield* MCP.Service
    yield* mcp.add("api", remote(server.url))

    const tools = yield* mcp.tools()
    expect(Object.keys(tools)).toEqual(["api_read_api_resource"])
    yield* execute(tools["api_read_api_resource"], {})

    expect(methods(server.wire)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"])
    expect(server.wire[0].params?.capabilities).toEqual({ roots: {} })
    expect(server.wire[2].params).toBeUndefined()
    expect(server.wire[3].params?._meta).toEqual({ progressToken: expect.anything() })
  }),
)

it.instance(
  "flag on, server without the extension: stock behaviour besides the declared capability",
  () =>
    Effect.gen(function* () {
      const server = yield* groupsServer({ extension: false })
      const mcp = yield* MCP.Service
      yield* mcp.add("api", remote(server.url))

      const tools = yield* mcp.tools()
      expect(Object.keys(tools)).toEqual(["api_read_api_resource"])
      yield* execute(tools["api_read_api_resource"], {})

      expect(methods(server.wire)).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/call"])
      expect(server.wire[0].params?.capabilities).toEqual({ roots: {}, extensions: { [EXTENSION]: {} } })
      expect(server.wire[2].params).toBeUndefined()
      expect(server.wire[3].params?._meta).toEqual({ progressToken: expect.anything() })
    }),
  groupsOn,
)

it.instance(
  "flag on with the extension: lists groups, exposes load_group and loads a group",
  () =>
    Effect.gen(function* () {
      const server = yield* groupsServer({ extension: true })
      const mcp = yield* MCP.Service
      const events = yield* EventV2Bridge.Service
      const changed: unknown[] = []
      const off = yield* events.listen((event) => {
        if (event.type === MCP.ToolsChanged.type) changed.push(event)
        return Effect.void
      })
      yield* Effect.addFinalizer(() => off)
      yield* mcp.add("book-api", remote(server.url))

      expect(server.wire[0].params?.capabilities).toEqual({ roots: {}, extensions: { [EXTENSION]: {} } })
      expect(methods(server.wire)).toEqual([
        "initialize",
        "notifications/initialized",
        "groups/list",
        "groups/list",
        "tools/list",
      ])
      expect(server.wire[2].params).toEqual({ _meta: META })
      expect(server.wire[3].params).toEqual({ cursor: "page-2", _meta: META })
      expect(server.wire[4].params).toEqual({ _meta: META })

      const tools = yield* mcp.tools()
      expect(Object.keys(tools)).toEqual(["book-api_read_api_resource", "book-api_load_group"])
      const loader = tools["book-api_load_group"].def
      expect(loader.description).toContain("- books: Book operations")
      expect(loader.description).toContain("- authors: Author operations")
      expect(loader.inputSchema).toEqual({
        type: "object",
        properties: { name: { type: "string", enum: ["books", "authors"] } },
        required: ["name"],
      })

      yield* execute(tools["book-api_read_api_resource"], {})
      expect(server.wire.at(-1)?.method).toBe("tools/call")
      expect(server.wire.at(-1)?.params?._meta).toEqual({ ...META, progressToken: expect.anything() })

      const before = server.wire.length
      const output = yield* execute(tools["book-api_load_group"], { name: "books" })
      const text = [
        "Books are identified by their IRI.",
        "Loaded tools: book-api_read_book, book-api_create_book",
        "Child groups:\n- reviews: Book reviews",
      ].join("\n\n")
      expect(output).toEqual({ content: [{ type: "text", text }] })
      expect(server.wire.slice(before)).toEqual([{ method: "groups/get", params: { name: "books", _meta: META } }])
      expect(changed).toHaveLength(1)

      const loaded = yield* mcp.tools()
      expect(Object.keys(loaded)).toEqual([
        "book-api_read_api_resource",
        "book-api_read_book",
        "book-api_create_book",
        "book-api_load_group",
      ])
      expect(loaded["book-api_load_group"].def.inputSchema.properties).toEqual({
        name: { type: "string", enum: ["books", "authors", "reviews"] },
      })

      yield* execute(loaded["book-api_read_book"], {})
      expect(server.wire.at(-1)).toMatchObject({ method: "tools/call", params: { name: "read_book", _meta: META } })

      const again = yield* execute(loaded["book-api_load_group"], { name: "books" })
      expect(again).toEqual({ content: [{ type: "text", text }] })
      expect(server.wire.at(-1)?.method).toBe("tools/call")

      const reviews = yield* execute(loaded["book-api_load_group"], { name: "reviews" })
      expect(reviews).toEqual({
        content: [{ type: "text", text: "Loaded tools: book-api_read_review, book-api_read_book" }],
      })
      expect(Object.keys(yield* mcp.tools())).toEqual([
        "book-api_read_api_resource",
        "book-api_read_book",
        "book-api_create_book",
        "book-api_read_review",
        "book-api_load_group",
      ])

      const listed = server.wire.length
      server.flat.push(tool("read_author"))
      yield* Effect.promise(server.sendToolListChanged)
      yield* pollWithTimeout(
        Effect.gen(function* () {
          const keys = Object.keys(yield* mcp.tools())
          return keys.includes("book-api_read_author") ? keys : undefined
        }),
        "list_changed refresh did not happen",
      )
      expect(server.wire.slice(listed)).toEqual([{ method: "tools/list", params: { _meta: META } }])
      expect(Object.keys(yield* mcp.tools())).toEqual([
        "book-api_read_api_resource",
        "book-api_read_author",
        "book-api_read_book",
        "book-api_create_book",
        "book-api_read_review",
        "book-api_load_group",
      ])
    }),
  groupsOn,
)

it.instance(
  "flag on: unknown group surfaces the server error",
  () =>
    Effect.gen(function* () {
      const server = yield* groupsServer({ extension: true })
      const mcp = yield* MCP.Service
      yield* mcp.add("book-api", remote(server.url))
      const tools = yield* mcp.tools()
      const exit = yield* Effect.exit(
        Effect.tryPromise(() =>
          McpCatalog.convertTool(tools["book-api_load_group"].def, tools["book-api_load_group"].client).execute!(
            { name: "nope" },
            options,
          ),
        ),
      )
      expect(exit._tag).toBe("Failure")
      expect(Object.keys(yield* mcp.tools())).toEqual(["book-api_read_api_resource", "book-api_load_group"])
    }),
  groupsOn,
)

it.instance(
  "flag on: loaded groups survive a reconnect",
  () =>
    Effect.gen(function* () {
      const server = yield* groupsServer({ extension: true })
      const mcp = yield* MCP.Service
      yield* mcp.add("book-api", remote(server.url))
      yield* execute((yield* mcp.tools())["book-api_load_group"], { name: "books" })

      yield* mcp.connect("book-api")

      expect(Object.keys(yield* mcp.tools())).toEqual([
        "book-api_read_api_resource",
        "book-api_read_book",
        "book-api_create_book",
        "book-api_load_group",
      ])
      expect(methods(server.wire).filter((method) => method === "groups/get")).toHaveLength(1)
    }),
  groupsOn,
)

it.instance(
  "search catalog: load_group lists no group and find_groups looks them up",
  () =>
    Effect.gen(function* () {
      const server = yield* groupsServer({ extension: true })
      const mcp = yield* MCP.Service
      yield* mcp.add("book-api", remote(server.url))

      const tools = yield* mcp.tools()
      expect(Object.keys(tools)).toEqual(["book-api_read_api_resource", "book-api_find_groups", "book-api_load_group"])
      const loader = tools["book-api_load_group"].def
      expect(loader.description).not.toContain("books")
      expect(loader.inputSchema).toEqual({
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      })

      const found = yield* execute(tools["book-api_find_groups"], { query: "Books" })
      expect(found).toEqual({ content: [{ type: "text", text: "- books: Book operations" }] })
      expect(tools["book-api_find_groups"].def.description).toContain("An empty query lists every group name.")
      const none = yield* execute(tools["book-api_find_groups"], { query: "invoices" })
      expect(none).toEqual({ content: [{ type: "text", text: "No group matches invoices. Groups: books, authors" }] })
      for (const query of ["", "*", "a"]) {
        const all = yield* execute(tools["book-api_find_groups"], { query })
        expect(all).toEqual({ content: [{ type: "text", text: "Groups: books, authors" }] })
      }
      expect(methods(server.wire).filter((method) => method === "tools/call")).toHaveLength(0)

      yield* execute(tools["book-api_load_group"], { name: "books" })
      expect(Object.keys(yield* mcp.tools())).toEqual([
        "book-api_read_api_resource",
        "book-api_read_book",
        "book-api_create_book",
        "book-api_find_groups",
        "book-api_load_group",
      ])
      const child = yield* execute(tools["book-api_find_groups"], { query: "create review" })
      expect(child).toEqual({ content: [{ type: "text", text: "- reviews: Book reviews" }] })
      const ranked = yield* execute(tools["book-api_find_groups"], { query: "book reviews" })
      expect(ranked).toEqual({ content: [{ type: "text", text: "- reviews: Book reviews\n- books: Book operations" }] })
    }),
  { config: { experimental: { mcp_groups: true, mcp_groups_catalog: "search" } } },
)
