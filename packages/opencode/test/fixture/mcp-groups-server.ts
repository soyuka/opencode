import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
  type ServerCapabilities,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js"
import { Effect } from "effect"

export const EXTENSION = "io.modelcontextprotocol/groups"
export const META = { "io.modelcontextprotocol/clientCapabilities": { extensions: { [EXTENSION]: {} } } }

export const tool = (name: string): Tool => ({
  name,
  description: `${name} tool`,
  inputSchema: { type: "object", properties: {} },
})

const GROUPS = {
  books: {
    instructions: "Books are identified by their IRI.",
    tools: [tool("read_book"), tool("create_book")],
    groups: [{ name: "reviews", description: "Book reviews" }],
  },
  reviews: { tools: [tool("read_review"), tool("read_book")] },
} as Record<string, { instructions?: string; tools: Tool[]; groups?: Array<{ name: string; description: string }> }>

export type Wire = { method: string; params?: Record<string, any> }

export function groupsServer(input: { extension: boolean }) {
  const capabilities: ServerCapabilities = input.extension
    ? { tools: { listChanged: true }, extensions: { [EXTENSION]: {} } }
    : { tools: { listChanged: true } }
  return Effect.acquireRelease(
    Effect.promise(async () => {
      const wire: Wire[] = []
      const flat = [tool("read_api_resource")]
      const makeProtocol = async () => {
        const protocol = new Server({ name: "groups", version: "1.0.0" }, { capabilities })
        protocol.setRequestHandler(ListToolsRequestSchema, () => Promise.resolve({ tools: flat }))
        protocol.setRequestHandler(CallToolRequestSchema, (request) =>
          Promise.resolve({ content: [{ type: "text", text: `called ${request.params.name}` }] }),
        )
        if (input.extension)
          protocol.fallbackRequestHandler = async (request) => {
            if (request.method === "groups/list")
              return request.params?.cursor === "page-2"
                ? { groups: [{ name: "authors", description: "Author operations" }] }
                : { groups: [{ name: "books", title: "Books", description: "Book operations" }], nextCursor: "page-2" }
            const name = String(request.params?.name)
            const group = request.method === "groups/get" ? GROUPS[name] : undefined
            if (!group) throw new McpError(-32002, `Unknown group: ${name}`)
            return group
          }
        const transport = new WebStandardStreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          enableJsonResponse: true,
        })
        await protocol.connect(transport)
        return { protocol, transport }
      }
      let current = await makeProtocol()
      const http = Bun.serve({
        port: 0,
        async fetch(request) {
          if (request.method === "POST") {
            const body = await request.clone().json()
            const messages: Wire[] = Array.isArray(body) ? body : [body]
            if (messages.some((message) => message.method === "initialize")) current = await makeProtocol()
            for (const message of messages)
              if (message.method) wire.push({ method: message.method, params: message.params })
          }
          return current.transport.handleRequest(request)
        },
      })
      return {
        wire,
        flat,
        url: http.url.toString(),
        sendToolListChanged: () => current.protocol.sendToolListChanged(),
        close: async () => {
          await current.protocol.close().catch(() => {})
          http.stop(true)
        },
      }
    }),
    (server) => Effect.promise(server.close),
  )
}
