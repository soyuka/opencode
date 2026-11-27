import { Client, type ClientOptions } from "@modelcontextprotocol/sdk/client/index.js"
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js"
import type { AnySchema, SchemaOutput } from "@modelcontextprotocol/sdk/server/zod-compat.js"
import {
  InitializeResultSchema,
  PaginatedResultSchema,
  PromptSchema,
  ResourceSchema,
  ResultSchema,
  ToolSchema,
  type CallToolResult,
  type ClientRequest,
  type Request,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js"
import { McpCatalog } from "./catalog"

export const EXTENSION = "io.modelcontextprotocol/groups"
export const LOAD_TOOL = "load_group"

const META = { "io.modelcontextprotocol/clientCapabilities": { extensions: { [EXTENSION]: {} } } }
const SCOPED = new Set(["tools/list", "tools/call", "groups/list", "groups/get"])

// Built from SDK schemas only: the SDK bundles its own zod, whose types do not mix with ours.
const GroupSchema = PromptSchema.pick({ name: true, title: true, description: true, _meta: true }).loose()
type Group = SchemaOutput<typeof GroupSchema>

const ListGroupsResultSchema = PaginatedResultSchema.extend({ groups: GroupSchema.array() })

const GetGroupResultSchema = ResultSchema.extend({
  instructions: InitializeResultSchema.shape.instructions,
  tools: ToolSchema.omit({ outputSchema: true }).array().optional(),
  prompts: PromptSchema.array().optional(),
  resources: ResourceSchema.array().optional(),
  groups: GroupSchema.array().optional(),
})
type GetGroupResult = SchemaOutput<typeof GetGroupResultSchema>

/** Groups loaded on a server, kept across reconnects of that server. */
export type Loaded = Map<string, GetGroupResult>

export function options(base: ClientOptions): ClientOptions {
  return { ...base, capabilities: { ...base.capabilities, extensions: { [EXTENSION]: {} } } }
}

const line = (group: Group) => `- ${group.name}: ${group.description ?? group.title ?? ""}`

export class GroupsClient extends Client {
  private server = ""
  private onToolsChanged?: () => Promise<void>
  private loaded: Loaded = new Map()
  private groups: Group[] = []
  private listed: Tool[] = []
  private pending: Tool[] = []

  get enabled() {
    return !!this.getServerCapabilities()?.extensions?.[EXTENSION]
  }

  attach(server: string, loaded: Loaded, onToolsChanged: () => Promise<void>) {
    this.server = server
    this.loaded = loaded
    this.onToolsChanged = onToolsChanged
  }

  override async connect(...args: Parameters<Client["connect"]>) {
    await super.connect(...args)
    if (!this.enabled) return
    this.groups = await McpCatalog.paginate(
      (cursor) =>
        this.request(
          { method: "groups/list", params: cursor === undefined ? undefined : { cursor } },
          ListGroupsResultSchema,
        ),
      (result) => result.groups,
    )
  }

  override request<T extends AnySchema>(
    request: ClientRequest | Request,
    resultSchema: T,
    options?: RequestOptions,
  ): Promise<SchemaOutput<T>> {
    if (!this.enabled || !SCOPED.has(request.method)) return super.request(request, resultSchema, options)
    if (request.method === "tools/call" && request.params?.name === LOAD_TOOL) {
      const args = request.params.arguments as Record<string, unknown> | undefined
      return this.load(args?.name, options) as Promise<SchemaOutput<T>>
    }
    const scoped = { ...request, params: { ...request.params, _meta: { ...request.params?._meta, ...META } } }
    const result = super.request(scoped, resultSchema, options)
    if (request.method !== "tools/list") return result
    return result.then((page) => this.track(request, page as { tools: Tool[]; nextCursor?: string }) as SchemaOutput<T>)
  }

  defs() {
    return this.merge(this.listed)
  }

  private track(request: ClientRequest | Request, page: { tools: Tool[]; nextCursor?: string }) {
    if ((request.params as { cursor?: string } | undefined)?.cursor === undefined) this.pending = []
    this.pending.push(...page.tools)
    if (page.nextCursor !== undefined) return page
    this.listed = this.pending
    return { ...page, tools: [...page.tools, ...this.merge(this.listed).slice(this.listed.length)] }
  }

  private catalog() {
    const groups = new Map(this.groups.map((group) => [group.name, group]))
    for (const result of this.loaded.values())
      for (const group of result.groups ?? []) if (!groups.has(group.name)) groups.set(group.name, group)
    return [...groups.values()]
  }

  private merge(listed: Tool[]) {
    const groups = this.catalog()
    if (groups.length === 0) return listed
    const tools = new Map(listed.map((tool) => [tool.name, tool]))
    for (const result of this.loaded.values())
      for (const tool of result.tools ?? []) if (!tools.has(tool.name)) tools.set(tool.name, tool as Tool)
    tools.delete(LOAD_TOOL)
    return [
      ...tools.values(),
      {
        name: LOAD_TOOL,
        description: [
          "Load a group of this server's tools so they become callable in your next step. Available groups:",
          ...groups.map(line),
        ].join("\n"),
        inputSchema: {
          type: "object" as const,
          properties: { name: { type: "string", enum: groups.map((group) => group.name) } },
          required: ["name"],
        },
      },
    ]
  }

  private async load(name: unknown, options?: RequestOptions): Promise<CallToolResult> {
    if (typeof name !== "string") throw new Error(`${LOAD_TOOL} requires a group name`)
    const cached = this.loaded.get(name)
    if (cached) return this.describe(cached)
    const result = await super.request({ method: "groups/get", params: { name, _meta: META } }, GetGroupResultSchema, {
      signal: options?.signal,
      timeout: options?.timeout,
    })
    this.loaded.set(name, result)
    await this.onToolsChanged?.()
    return this.describe(result)
  }

  private describe(result: GetGroupResult): CallToolResult {
    const tools = (result.tools ?? []).map((tool) => McpCatalog.toolName(this.server, tool.name))
    const children = result.groups?.length ? ["Child groups:", ...result.groups.map(line)].join("\n") : undefined
    const text = [result.instructions?.trim(), `Loaded tools: ${tools.join(", ")}`, children].filter(Boolean)
    return { content: [{ type: "text", text: text.join("\n\n") }] }
  }
}

export * as McpGroups from "./groups"
