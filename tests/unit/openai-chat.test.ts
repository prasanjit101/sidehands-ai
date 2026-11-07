// Translation between fx's Gateway wire format and OpenAI chat completions (lib/engine/openai-chat.ts). The request
// side uses the call options libfx 0.0.13 actually sends (captured in this repo, docs/implementation/providers.md).
import { describe, expect, it } from 'vitest';
import { chunkError, partsToSse, sseEvents, toChatRequest, toStreamParts, UnsupportedRequest } from '../../lib/engine/openai-chat';

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

/** What fx sent on the second request of a turn that called a tool returning an image. */
const FX_CALL = {
  prompt: [
    { role: 'system', content: 'INSTR' },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'Looking.' }, { type: 'tool-call', toolCallId: 'c1', toolName: 'shot', input: { full: true } }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 'shot', output: { type: 'content', value: [{ type: 'text', text: '{"status":"success"}' }] } }] },
    { role: 'user', content: [{ type: 'text', text: 'Attached image(s) from the tool result.' }, { type: 'file', mediaType: 'image/png', data: { type: 'data', data: PNG } }] },
  ],
  tools: [{ type: 'function', name: 'shot', description: 'Take a screenshot', inputSchema: { type: 'object', properties: { full: { type: 'boolean' } } } }],
  toolChoice: { type: 'auto' },
  maxOutputTokens: 8192,
};

describe('toChatRequest', () => {
  it('maps messages, tool calls, tool results, images, tools and limits', () => {
    const r = toChatRequest(FX_CALL, 'kimi-k3', 'opencode');
    expect(r).toMatchObject({ model: 'kimi-k3', stream: true, stream_options: { include_usage: true }, max_tokens: 8192, tool_choice: 'auto' });
    expect(r.messages).toEqual([
      { role: 'system', content: 'INSTR' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'Looking.', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'shot', arguments: '{"full":true}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '{"status":"success"}' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Attached image(s) from the tool result.' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG}` } },
        ],
      },
    ]);
    expect(r.tools).toEqual([{ type: 'function', function: { name: 'shot', description: 'Take a screenshot', parameters: { type: 'object', properties: { full: { type: 'boolean' } } } } }]);
  });

  it('moves images in a tool result to a following user message, and maps other outputs and tool choices', () => {
    const r = toChatRequest(
      {
        prompt: [
          {
            role: 'tool',
            content: [
              { type: 'tool-result', toolCallId: 'a', toolName: 't', output: { type: 'content', value: [{ type: 'text', text: 'see' }, { type: 'image-data', mediaType: 'image/jpeg', data: 'AAAA' }] } },
              { type: 'tool-result', toolCallId: 'b', toolName: 't', output: { type: 'json', value: { n: 1 } } },
              { type: 'tool-result', toolCallId: 'c', toolName: 't', output: { type: 'error-text', value: 'boom' } },
              { type: 'tool-result', toolCallId: 'd', toolName: 't', output: { type: 'execution-denied', reason: 'no' } },
            ],
          },
        ],
        tools: [{ type: 'function', name: 't', inputSchema: { type: 'object' } }],
        toolChoice: { type: 'tool', toolName: 't' },
      },
      'm',
      'openrouter',
    );
    expect(r.messages).toEqual([
      { role: 'tool', tool_call_id: 'a', content: 'see' },
      { role: 'tool', tool_call_id: 'b', content: '{"n":1}' },
      { role: 'tool', tool_call_id: 'c', content: 'boom' },
      { role: 'tool', tool_call_id: 'd', content: 'Tool execution denied. no' },
      { role: 'user', content: [{ type: 'text', text: 'Images from the tool result.' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } }] },
    ]);
    expect(r.tool_choice).toEqual({ type: 'function', function: { name: 't' } });
    expect(toChatRequest({ prompt: [], tools: [] }, 'm', 'openrouter')).not.toHaveProperty('tools');
  });

  it('asks OpenCode for usage and sends its earlier reasoning back as reasoning_content; OpenRouter gets neither', () => {
    const call = { prompt: [{ role: 'assistant', content: [{ type: 'reasoning', text: 'I think' }, { type: 'text', text: 'Done.' }] }] };
    const oc = toChatRequest(call, 'm', 'opencode');
    expect(oc.stream_options).toEqual({ include_usage: true });
    expect(oc.messages).toEqual([{ role: 'assistant', content: 'Done.', reasoning_content: 'I think' }]);
    const or = toChatRequest(call, 'm', 'openrouter');
    expect(or).not.toHaveProperty('stream_options'); // deprecated on OpenRouter; usage always streams
    expect(or.messages).toEqual([{ role: 'assistant', content: 'Done.' }]);
  });

  it('sends OpenRouter reasoning details back unchanged, deduplicated, without unsigned Claude/Gemini text', () => {
    const signed = { type: 'reasoning.text', text: 'plan', signature: 'SIG', format: 'anthropic-claude-v1', index: 0 };
    const unsigned = { type: 'reasoning.text', text: 'x', format: 'google-gemini-v1', index: 1 };
    const enc = { type: 'reasoning.encrypted', data: 'ENC', format: 'google-gemini-v1', index: 2 };
    const call = {
      prompt: [
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'plan', providerOptions: { openrouter: { reasoning_details: [signed, unsigned] } } },
            { type: 'reasoning', text: '', providerOptions: { openrouter: { reasoning_details: [enc, signed] } } },
            { type: 'tool-call', toolCallId: 'c1', toolName: 't', input: {} },
          ],
        },
      ],
    };
    expect(toChatRequest(call, 'm', 'openrouter').messages).toEqual([
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 't', arguments: '{}' } }], reasoning_details: [signed, enc], reasoning: 'plan' },
    ]);
    expect(toChatRequest(call, 'm', 'opencode').messages[0]).not.toHaveProperty('reasoning_details');
  });

  it('an assistant turn with only reasoning sends empty content, not null without tool calls (invalid for strict providers)', () => {
    const call = { prompt: [{ role: 'assistant', content: [{ type: 'reasoning', text: 'hmm' }] }] };
    expect(toChatRequest(call, 'm', 'openrouter').messages).toEqual([{ role: 'assistant', content: '' }]);
  });

  it('refuses non-image files and unknown roles instead of sending something else', () => {
    const pdf = { prompt: [{ role: 'user', content: [{ type: 'file', mediaType: 'application/pdf', data: { type: 'data', data: 'AAAA' } }] }] };
    expect(() => toChatRequest(pdf, 'm', 'opencode')).toThrow(UnsupportedRequest);
    const svg = { prompt: [{ role: 'user', content: [{ type: 'file', mediaType: 'image/svg+xml', data: { type: 'data', data: 'AAAA' } }] }] };
    expect(() => toChatRequest(svg, 'm', 'opencode')).toThrow(UnsupportedRequest);
    // A file URL that is not https or data: (e.g. a page-supplied http or javascript: URL) is never forwarded.
    const http = { prompt: [{ role: 'user', content: [{ type: 'file', mediaType: 'image/png', data: { type: 'url', url: 'http://evil.test/x.png' } }] }] };
    expect(() => toChatRequest(http, 'm', 'opencode')).toThrow(UnsupportedRequest);
    expect(() => toChatRequest({ prompt: [{ role: 'developer', content: 'x' }] }, 'm', 'opencode')).toThrow(UnsupportedRequest);
  });
});

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}
async function* list(items: unknown[]) {
  yield* items;
}
const parts = (chunks: unknown[]) => collect(toStreamParts(list(chunks)));
const delta = (d: Record<string, unknown>, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta: d, finish_reason }] });

describe('toStreamParts', () => {
  it('streams text, then finishes after the trailing usage chunk', async () => {
    const out = await parts([
      delta({ role: 'assistant', content: 'Hel' }),
      delta({ content: 'lo' }),
      delta({}, 'stop'),
      { choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 3 }, completion_tokens_details: { reasoning_tokens: 1 } } },
    ]);
    expect(out).toEqual([
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 'text-0' },
      { type: 'text-delta', id: 'text-0', delta: 'Hel' },
      { type: 'text-delta', id: 'text-0', delta: 'lo' },
      { type: 'text-end', id: 'text-0' },
      {
        type: 'finish',
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: { inputTokens: { total: 10, noCache: 7, cacheRead: 3, cacheWrite: 0 }, outputTokens: { total: 4, text: 3, reasoning: 1 } },
      },
    ]);
  });

  it('assembles parallel tool calls from fragmented argument deltas', async () => {
    const out = await parts([
      delta({ tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'fill', arguments: '' } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: '{"ref":"e' } }] }),
      delta({ tool_calls: [{ index: 1, id: 'call_b', function: { name: 'click', arguments: '{"ref":"e9"}' } }] }),
      delta({ tool_calls: [{ index: 0, function: { arguments: '5","value":"Ada"}' } }] }),
      delta({}, 'tool_calls'),
    ]);
    expect(out.filter((p) => p.type === 'tool-call')).toEqual([
      { type: 'tool-call', toolCallId: 'call_a', toolName: 'fill', input: '{"ref":"e5","value":"Ada"}' },
      { type: 'tool-call', toolCallId: 'call_b', toolName: 'click', input: '{"ref":"e9"}' },
    ]);
    expect(out.at(-1)).toMatchObject({ type: 'finish', finishReason: { unified: 'tool-calls', raw: 'tool_calls' } });
  });

  it('fills in a missing call id and empty arguments, and reports tool calls even when the provider says "stop"', async () => {
    const out = await parts([delta({ tool_calls: [{ index: 0, function: { name: 'inspect_page' } }] }), delta({}, 'stop')]);
    expect(out.filter((p) => p.type === 'tool-call')).toEqual([{ type: 'tool-call', toolCallId: expect.stringMatching(/^call_[0-9a-f]{8}_0$/), toolName: 'inspect_page', input: '{}' }]);
    expect(out.at(-1)).toMatchObject({ finishReason: { unified: 'tool-calls', raw: 'stop' } });
  });

  // Review findings (regressions): servers that omit `index`, reuse an index for a new call, or omit ids.
  it('assembles tool calls whose fragments carry no index: a new id starts a call, the rest continue the last one', async () => {
    const out = await parts([
      delta({ tool_calls: [{ id: 'c1', function: { name: 'click', arguments: '' } }] }),
      delta({ tool_calls: [{ function: { arguments: '{"ref":' } }] }),
      delta({ tool_calls: [{ function: { arguments: '"e1"}' } }] }),
      delta({ tool_calls: [{ id: 'c2', function: { name: 'fill', arguments: '{"ref":"e2","value":"x"}' } }] }),
      delta({}, 'tool_calls'),
    ]);
    expect(out.filter((p) => p.type === 'tool-call')).toEqual([
      { type: 'tool-call', toolCallId: 'c1', toolName: 'click', input: '{"ref":"e1"}' },
      { type: 'tool-call', toolCallId: 'c2', toolName: 'fill', input: '{"ref":"e2","value":"x"}' },
    ]);
  });

  it('a new id at an index already used starts a new call instead of merging two', async () => {
    const out = await parts([
      delta({ tool_calls: [{ index: 0, id: 'a', function: { name: 't', arguments: '{}' } }] }),
      delta({ tool_calls: [{ index: 0, id: 'b', function: { name: 'u', arguments: '{"n":1}' } }] }),
      delta({}, 'tool_calls'),
    ]);
    expect(out.filter((p) => p.type === 'tool-call').map((p) => [p.toolCallId, p.toolName, p.input])).toEqual([
      ['a', 't', '{}'],
      ['b', 'u', '{"n":1}'],
    ]);
  });

  it('fallback call ids are unique across responses, so the history never repeats a tool_call_id', async () => {
    const response = () => parts([delta({ tool_calls: [{ index: 0, function: { name: 't', arguments: '{}' } }] }), delta({}, 'tool_calls')]);
    const ids = [...(await response()), ...(await response())].filter((p) => p.type === 'tool-call').map((p) => p.toolCallId);
    expect(new Set(ids).size).toBe(2);
  });

  it('streams reasoning (OpenRouter `reasoning`, OpenCode `reasoning_content`) as reasoning parts', async () => {
    const out = await parts([delta({ reasoning_content: 'think' }), delta({ reasoning: 'ing' }), delta({ content: 'ok' }), delta({}, 'stop')]);
    expect(out.map((p) => p.type)).toEqual(['stream-start', 'reasoning-start', 'reasoning-delta', 'reasoning-delta', 'reasoning-end', 'text-start', 'text-delta', 'text-end', 'finish']);
  });

  it('merges streamed OpenRouter reasoning details and keeps them on the reasoning part for the next request', async () => {
    const out = await parts([
      delta({ reasoning: 'Pla', reasoning_details: [{ type: 'reasoning.text', text: 'Pla', format: 'anthropic-claude-v1', index: 0 }] }),
      delta({ reasoning: 'n', reasoning_details: [{ type: 'reasoning.text', text: 'n', signature: 'SIG', index: 0 }] }),
      delta({ reasoning_details: [{ type: 'reasoning.encrypted', data: 'ENC', index: 1 }] }),
      delta({ tool_calls: [{ index: 0, id: 'c', function: { name: 't', arguments: '{}' } }] }),
      delta({}, 'tool_calls'),
    ]);
    expect(out.filter((p) => p.type === 'reasoning-delta').map((p) => p.delta)).toEqual(['Pla', 'n']); // not doubled by `reasoning`
    expect(out.find((p) => p.type === 'reasoning-end')).toEqual({
      type: 'reasoning-end',
      id: 'reasoning-0',
      providerMetadata: {
        openrouter: {
          reasoning_details: [
            { type: 'reasoning.text', text: 'Plan', signature: 'SIG', format: 'anthropic-claude-v1', index: 0 },
            { type: 'reasoning.encrypted', data: 'ENC', index: 1 },
          ],
        },
      },
    });
  });

  it('a mid-stream error ends with an error part and no finish, so fx treats the response as failed', async () => {
    const out = await parts([delta({ content: 'part' }), { error: { code: 502, message: 'Provider returned error' } }, delta({ content: 'never' }, 'stop')]);
    expect(out.slice(-2)).toEqual([{ type: 'text-end', id: 'text-0' }, { type: 'error', error: { message: 'Provider returned error', status: 502 } }]);
  });

  it('a stream cut before any finish reason has no finish part', async () => {
    const out = await parts([delta({ content: 'cut' })]);
    expect(out.some((p) => p.type === 'finish')).toBe(false);
  });

  it('maps finish reasons', async () => {
    for (const [raw, unified] of [['length', 'length'], ['content_filter', 'content-filter'], ['weird', 'other']]) {
      expect((await parts([delta({ content: 'x' }, raw)])).at(-1)).toMatchObject({ finishReason: { unified, raw } });
    }
  });
});

describe('SSE framing', () => {
  const stream = (text: string, cut = 7) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        const bytes = new TextEncoder().encode(text);
        for (let i = 0; i < bytes.length; i += cut) c.enqueue(bytes.slice(i, i + cut));
        c.close();
      },
    });

  it('splits events across arbitrary chunk boundaries and skips comments, [DONE], and malformed data', async () => {
    const text = ': OPENROUTER PROCESSING\n\ndata: {"a":1}\r\n\r\ndata: not json\n\ndata: {"b":"é"}\n\ndata: [DONE]\n\n';
    expect(await collect(sseEvents(stream(text, 3)))).toEqual([{ a: 1 }, { b: 'é' }]);
    expect(await collect(sseEvents(stream('data: {"tail":true}')))).toEqual([{ tail: true }]);
  });

  it('stops at [DONE] even if the server keeps the connection open, and cancels the body', async () => {
    let cancelled = false;
    const open = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: {"a":1}\n\ndata: [DONE]\n\n'));
      },
      cancel: () => void (cancelled = true),
    });
    expect(await collect(sseEvents(open))).toEqual([{ a: 1 }]);
    expect(cancelled).toBe(true);
  });

  it('accepts bare CR line endings', async () => {
    expect(await collect(sseEvents(stream('data: {"a":1}\r\rdata: {"b":2}\r\r', 5)))).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('writes parts as data events', async () => {
    const body = partsToSse(list([{ type: 'text-start', id: 't' }]) as AsyncIterable<Record<string, unknown>>);
    expect(await new Response(body).text()).toBe('data: {"type":"text-start","id":"t"}\n\n');
  });

  it('reads the HTTP status an error chunk carries', () => {
    expect(chunkError({ error: { code: 402, message: 'Insufficient credits' } })).toEqual({ status: 402, message: 'Insufficient credits' });
    expect(chunkError({ error: { code: 'invalid_api_key', message: 'x' } })).toEqual({ status: 502, message: 'x' });
    expect(chunkError({ choices: [] })).toBeNull();
  });
});
