import { AiActionType, AiProvider } from '@prisma/client';
import { z } from 'zod';
import type { ToolSet } from 'ai';
import {
  AiAssistantService,
  assistantInstructions,
} from './ai-assistant.service';
import type { SpaceTool } from '../space-tools/space-tool';
import { emptyDetails } from '../space-tools/space-tool';
import type { AiStreamOptions } from './ai.service';

function buildService(options: {
  provider?: AiProvider;
  onStream?: (tools: ToolSet) => Promise<unknown[]>;
}) {
  const created: unknown[] = [];
  const createCategory: SpaceTool = {
    name: 'create_category',
    title: 'Create a category',
    description: 'Creates one',
    input: z.object({ name: z.string() }),
    access: 'write',
    run: (_ctx, input) =>
      Promise.resolve({
        result: { ok: true },
        record: {
          type: AiActionType.CREATE_CATEGORY,
          walletId: null,
          categoryId: null,
          details: {
            ...emptyDetails(),
            name: (input as { name: string }).name,
          },
        },
      }),
  };
  const overview: SpaceTool = {
    name: 'get_space_overview',
    title: 'Overview',
    description: 'The space',
    input: z.object({}),
    access: 'read',
    run: () => Promise.resolve({ result: { wallets: [] } }),
  };
  const toolResults: unknown[] = [];
  const prisma = {
    user: { findUniqueOrThrow: vi.fn().mockResolvedValue({ locale: 'uk' }) },
    $transaction: vi.fn((fn: (tx: unknown) => Promise<void>) =>
      fn({
        aiConversation: { create: vi.fn() },
        aiMessage: {
          create: vi.fn((args: unknown) => {
            created.push(args);
            return Promise.resolve();
          }),
        },
      }),
    ),
  };
  const ai = {
    stream: vi.fn(async (opts: AiStreamOptions) => {
      toolResults.push(...(await options.onStream!(opts.tools!)));
      return { text: 'Done', provider: AiProvider.OPENAI, model: 'm' };
    }),
  };
  const service = new AiAssistantService(
    prisma as never,
    {
      resolveCredentials: vi.fn().mockResolvedValue({
        provider: options.provider ?? AiProvider.OPENAI,
        model: 'm',
      }),
    } as never,
    ai as never,
    {
      tools: [overview, createCategory],
      find: (name: string) =>
        [overview, createCategory].find((t) => t.name === name),
    } as never,
  );
  return { service, created, toolResults, ai };
}

const sink = { start: vi.fn(), text: vi.fn(), action: vi.fn() };
const input = { userId: 'u1', spaceId: 's1', content: 'Hi' };

describe('AiAssistantService', () => {
  it('refuses the local model before streaming: it cannot use tools', async () => {
    const { service, ai } = buildService({ provider: AiProvider.OLLAMA });

    await expect(service.start(input)).rejects.toMatchObject({
      response: expect.objectContaining({
        code: 'AI_PROVIDER_TOOLS_UNSUPPORTED',
      }) as unknown,
    });
    expect(ai.stream).not.toHaveBeenCalled();
  });

  it('stops changing things after 10 changes in one answer', async () => {
    const { service, created, toolResults } = buildService({
      onStream: async (tools) => {
        const results: unknown[] = [];
        for (let i = 0; i < 11; i++) {
          results.push(
            await tools.create_category.execute!({ name: `c${i}` }, {
              toolCallId: `t${i}`,
              messages: [],
              context: {},
            } as never),
          );
        }
        return results;
      },
    });

    const prepared = await service.start(input);
    await prepared.run(sink);

    expect(toolResults.slice(0, 10)).toEqual(
      Array.from({ length: 10 }, () => expect.objectContaining({ ok: true })),
    );
    expect(toolResults[10]).toMatchObject({ error: 'TOO_MANY_CHANGES' });
    expect(sink.action).toHaveBeenCalledTimes(10);
    const assistant = created[1] as {
      data: { content: string; actions: { create: unknown[] } };
    };
    expect(assistant.data.content).toBe('Done');
    expect(assistant.data.actions.create).toHaveLength(10);
  });
});

describe('assistantInstructions', () => {
  it("follows the language of the user's message, falling back to their locale", () => {
    const text = assistantInstructions({}, 'Europe/Kyiv', 'Ukrainian');
    expect(text).toContain(
      "reply in the language of the user's latest message (if unclear, in Ukrainian)",
    );
    // Notes land in the transaction list, so they follow it too.
    expect(text).toContain('Write notes you pass to tools');
  });
});
