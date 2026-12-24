import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/server';
import { type AuditDetails, annotate, type ErrorClass } from '../audit/audit.js';
import type { ToolContext } from '../mcp/context.js';
import { isTadoError } from '../tado/errors.js';

/** Annotations for read tools: they change nothing in tado. */
export const READ_ONLY: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

/**
 * Annotations for write tools that are easy to undo (a manual setting that ends by itself, or a
 * resume). Repeating one sets the same state again.
 */
export const WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

/**
 * Annotations for write tools that add an entry (undone by deleting it). Not idempotent: a repeat
 * adds a second entry.
 */
export const WRITE_ADD: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

/** Annotations for write tools that are harder to undo (replacing a schedule, all rooms off). */
export const WRITE_DESTRUCTIVE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: true,
};

/** A successful tool result carrying JSON (pretty-printed text plus structured content). */
export function jsonResult(data: Record<string, unknown>, details?: AuditDetails): CallToolResult {
  const result: CallToolResult = {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
  return details === undefined ? result : annotate(result, { details });
}

/** A tool-level error the model can see and react to (not a protocol error). */
export function errorResult(message: string, errorClass?: ErrorClass): CallToolResult {
  const result: CallToolResult = { content: [{ type: 'text', text: message }], isError: true };
  return errorClass === undefined ? result : annotate(result, { errorClass });
}

/**
 * Runs a tool body and maps tado failures to tool errors in one place. Messages are ours, never
 * tado's own text, and say what the user can do about it.
 */
export async function runTool(
  context: ToolContext,
  tool: string,
  body: () => Promise<CallToolResult>,
  options: { write?: boolean } = {},
): Promise<CallToolResult> {
  const write = options.write === true;
  try {
    return await body();
  } catch (error) {
    if (isTadoError(error)) {
      switch (error.kind) {
        case 'auth':
          return errorResult(
            'tado refused the saved sign-in. Ask the user to reconnect this server and approve ' +
              'the sign-in in tado again.',
            'auth',
          );
        case 'forbidden':
          return errorResult(
            'tado refused access to this. It may need a tado subscription (Auto-Assist).',
            'forbidden',
          );
        case 'not_found':
          return errorResult(
            'tado has no such home, room or device. Call list_homes for homeIds and list_rooms ' +
              'for roomIds and device serial numbers.',
            'not_found',
          );
        case 'rate_limited': {
          if (!error.dailyQuota) {
            return errorResult(
              'tado is asking for fewer calls to this service right now. Try again later' +
                (write ? '; nothing was changed.' : '.'),
              'quota',
            );
          }
          const wait =
            error.retryAfterSeconds === undefined || error.retryAfterSeconds <= 0
              ? 'later'
              : `in about ${Math.ceil(error.retryAfterSeconds / 60)} minutes`;
          return errorResult(
            `The tado API quota for today is used up. It refills ${wait}; get_api_usage shows ` +
              'the details.',
            'quota',
          );
        }
        case 'invalid':
          // Our own messages (e.g. "pass homeId"), never tado's text.
          return errorResult(error.message, 'invalid');
        case 'rejected':
          return errorResult(
            write
              ? 'tado refused this change. It may not apply right now (for example, nothing to ' +
                  'resume, or a feature this home lacks); check the current state and try again.'
              : 'tado refused this request. Check the ids and arguments.',
            'invalid',
          );
        case 'upstream':
          break;
      }
    }
    context.logger.error('tool failed', { tool, error });
    return errorResult(
      write
        ? 'Could not reach tado, so the change may or may not have been made. Check the current ' +
            'state before trying again.'
        : 'Could not reach tado. Try again in a minute.',
      isTadoError(error) ? 'upstream' : 'internal',
    );
  }
}
