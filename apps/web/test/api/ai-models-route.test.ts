import { beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from '@/app/api/ai/models/route';
import { chatGPTAccessToken } from '@/app/api/ai/chatgpt';

vi.mock('@/app/api/ai/chatgpt', () => ({
  CHATGPT_PROVIDER: 'chatgpt',
  chatGPTAccessToken: vi.fn(async () => null),
}));
vi.mock('@/app/api/ai/codex', () => ({
  codexStatus: vi.fn(async () => ({ available: false })),
}));

describe('AI model catalog request trust', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['http://192.0.2.1:3500', 'http://192.0.2.1:3500'],
    ['http://localhost:3500', 'https://example.org'],
  ])('rejects a request to %s from %s before checking credentials', async (target, origin) => {
    const req = new Request(target + '/api/ai/models', { headers: { origin } });
    expect((await GET(req)).status).toBe(403);
    expect(chatGPTAccessToken).not.toHaveBeenCalled();
  });

  it('returns the registry for a same-origin loopback request', async () => {
    const origin = 'http://localhost:3500';
    const res = await GET(new Request(origin + '/api/ai/models?provider=openai', { headers: { origin } }));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ provider: 'openai', source: 'registry' });
    expect(chatGPTAccessToken).toHaveBeenCalledOnce();
  });
});
