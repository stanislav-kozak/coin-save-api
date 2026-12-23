import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import {
  McpServer,
  createMcpHandler,
  type McpHttpHandler,
  type McpRequestContext,
} from '@modelcontextprotocol/server';
import {
  toNodeHandler,
  type NodeMcpRequestHandler,
} from '@modelcontextprotocol/node';
import { DEFAULT_TIME_ZONE } from '../common/utils/time-zone';
import { SpaceToolsService } from '../space-tools/space-tools.service';
import {
  toToolError,
  type SpaceTool,
  type SpaceToolContext,
} from '../space-tools/space-tool';

/** What the bearer token resolved to, carried in AuthInfo.extra. */
export interface McpPrincipal {
  userId: string;
  spaceId: string;
}

const INSTRUCTIONS = [
  'CoinSave is a family budget tracker. This connection acts as the user in one space.',
  'Call get_space_overview first: it gives the ids, currencies, balances and limits the other tools need.',
  "Amounts are in the wallet's currency; category limits in the category's limitCurrency.",
  "Dates are calendar days (YYYY-MM-DD) in the Europe/Kyiv time zone unless the user's request says otherwise.",
  'set_wallet_balance records an adjustment for the difference, it is neither income nor an expense; add_income records money received.',
  'Never guess amounts, wallets or dates the user did not give: ask.',
].join('\n');

/**
 * The MCP server (Streamable HTTP at /api/mcp): the space tools of
 * SpaceToolsService, served statelessly (a fresh server instance per
 * request) for both the 2026-07-28 and the 2025 protocol revisions.
 * Clients confirm tool calls with the user themselves, so every tool runs
 * directly here; the annotations say which ones move money.
 */
@Injectable()
export class McpService implements OnModuleDestroy {
  private readonly logger = new Logger(McpService.name);
  private readonly handler: McpHttpHandler;
  readonly handle: NodeMcpRequestHandler;

  constructor(private readonly spaceTools: SpaceToolsService) {
    const onerror = (error: Error) =>
      this.logger.warn(`MCP request failed: ${error.message}`);
    this.handler = createMcpHandler((ctx) => this.server(ctx), {
      onerror,
      logger: {
        debug: () => undefined,
        info: () => undefined,
        warn: (message: unknown) => this.logger.warn(String(message)),
        error: (message: unknown) => this.logger.error(String(message)),
      } as never,
      maxRequestBodySize: 256 * 1024,
    });
    this.handle = toNodeHandler(this.handler, {
      onerror,
      maxRequestBodySize: 256 * 1024,
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.handler.close();
  }

  private server(ctx: McpRequestContext): McpServer {
    const principal = ctx.authInfo?.extra as McpPrincipal | undefined;
    const server = new McpServer(
      { name: 'coinsave', title: 'CoinSave', version: '1.0.0' },
      { instructions: INSTRUCTIONS },
    );
    if (!principal) return server;
    const toolContext: SpaceToolContext = {
      spaceId: principal.spaceId,
      userId: principal.userId,
      timeZone: DEFAULT_TIME_ZONE,
    };
    for (const tool of this.spaceTools.tools) {
      server.registerTool(
        tool.name,
        {
          title: tool.title,
          description: tool.description,
          inputSchema: tool.input as never,
          annotations: annotations(tool),
        },
        (async (input: unknown) =>
          this.call(tool, toolContext, input)) as never,
      );
    }
    return server;
  }

  private async call(tool: SpaceTool, ctx: SpaceToolContext, input: unknown) {
    try {
      const { result } = await tool.run(ctx, input ?? {});
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result) }],
        structuredContent: result,
      };
    } catch (error) {
      const toolError = toToolError(error);
      if (!toolError) {
        this.logger.error(
          `MCP tool ${tool.name} failed: ${(error as Error).message}`,
          (error as Error).stack,
        );
      }
      // The model reads the error and can correct the call.
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              toolError ?? {
                error: 'INTERNAL_ERROR',
                message: 'Internal server error',
              },
            ),
          },
        ],
        isError: true,
      };
    }
  }
}

function annotations(tool: SpaceTool) {
  const idempotent = [
    'set_category_limit',
    'set_category_archived',
    'set_wallet_balance',
  ].includes(tool.name);
  return {
    title: tool.title,
    readOnlyHint: tool.access === 'read',
    // Balances and income move money: clients should ask first.
    destructiveHint: tool.access === 'confirm',
    idempotentHint: tool.access === 'read' || idempotent,
    openWorldHint: false,
  };
}
