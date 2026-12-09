import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ToolContext } from '../mcp/context.js';

/**
 * A group of related tools. `register` is called once per request with that request's context,
 * so handlers can close over `context.tado`.
 *
 * Read tools register with `READ_ONLY` from `./result.ts`; write tools with `WRITE` or
 * `WRITE_DESTRUCTIVE`, and pass `{ write: true }` to `runTool`.
 */
export interface ToolModule {
  readonly name: string;
  register(server: McpServer, context: ToolContext): void;
}
