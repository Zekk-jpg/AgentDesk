import { describe, expect, it } from 'vitest';
import type { Agent, Message } from '../src/shared/domain';
import { checkImages, sniffImage } from '../src/main/services/attachments';
import { planContext, summaryInput, toTranscript } from '../src/main/services/contextBuilder';

let n = 0;
function msg(content: string, extra: Partial<Message> = {}): Message {
  n++;
  return {
    id: `m${n}`,
    conversationId: 'c',
    authorKind: 'user',
    authorId: null,
    authorName: null,
    content,
    status: 'complete',
    error: null,
    runId: null,
    usage: null,
    changeSetId: null,
    attachments: [],
  from: null,
    createdAt: '',
    ...extra
  };
}

const agent = { id: 'a1', name: 'coder' } as Agent;

describe('planContext', () => {
  const ten = Array.from({ length: 10 }, (_, i) => msg(`${i}`.padEnd(100, '.')));

  it('sends everything that fits', () => {
    const plan = planContext(ten, { chars: 1000, messages: 50 });
    expect(plan.recent).toHaveLength(10);
    expect(plan.toSummarize).toEqual([]);
  });

  it('keeps the newest half of the budget and summarizes the rest', () => {
    const plan = planContext(ten, { chars: 900, messages: 50 });
    expect(plan.recent.map((m) => m.content[0])).toEqual(['6', '7', '8', '9']);
    expect(plan.toSummarize.map((m) => m.content[0])).toEqual(['0', '1', '2', '3', '4', '5']);
    expect(plan.fallback).toHaveLength(9);
  });

  it('counts messages and images too, and always keeps the newest message', () => {
    expect(planContext(ten, { chars: 10_000, messages: 4 }).recent).toHaveLength(2);
    const huge = [msg('a'), msg('x'.repeat(5000))];
    expect(planContext(huge, { chars: 100, messages: 50 }).recent).toEqual([huge[1]]);
    const withImage = [msg('a'), msg('b', { attachments: [{ id: 'i', name: 'i.png', mime: 'image/png', size: 1 }] })];
    expect(planContext(withImage, { chars: 3000, messages: 50 }).toSummarize).toHaveLength(1);
  });
});

describe('toTranscript', () => {
  it('turns messages into alternating turns from the agent’s point of view', () => {
    const transcript = toTranscript(
      agent,
      [
        msg('hello', { authorKind: 'agent', authorId: 'a1', authorName: 'coder' }),
        msg('fix it'),
        msg('on it', { authorKind: 'agent', authorId: 'a2', authorName: 'reviewer' }),
        msg('done', { authorKind: 'agent', authorId: 'a1', authorName: 'coder' })
      ],
      new Map()
    );
    expect(transcript).toEqual([
      { role: 'user', content: 'fix it\n\n[@reviewer]: on it' },
      { role: 'assistant', content: 'done' }
    ]);
  });
});

describe('summaryInput', () => {
  it('labels speakers, notes images and includes the previous summary', () => {
    const text = summaryInput('Earlier: set up CI.', [
      msg('look', { attachments: [{ id: 'i', name: 'ui.png', mime: 'image/png', size: 1 }] }),
      msg('x'.repeat(5000), { authorKind: 'agent', authorName: 'coder' })
    ]);
    expect(text).toBe(
      `Summary of the conversation so far:\nEarlier: set up CI.\n\nMessages that came after it:\n\n[User]: [image: ui.png] look\n\n[@coder]: ${'x'.repeat(4000)} […]`
    );
  });
});

describe('image checks', () => {
  const bytes = (...b: number[]) => new Uint8Array([...b, 0, 0, 0, 0, 0, 0, 0, 0]);
  it('recognizes images by their content', () => {
    expect(sniffImage(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toBe('image/png');
    expect(sniffImage(bytes(0xff, 0xd8, 0xff, 0xe0))).toBe('image/jpeg');
    expect(sniffImage(new TextEncoder().encode('GIF89a......'))).toBe('image/gif');
    expect(sniffImage(new TextEncoder().encode('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp');
    expect(sniffImage(new TextEncoder().encode('<svg xmlns=...>'))).toBeNull();
  });

  it('rejects large files and cleans names', () => {
    const big = new Uint8Array(5 * 1024 * 1024 + 1);
    big.set([0xff, 0xd8, 0xff]);
    expect(() => checkImages([{ name: 'big.jpg', data: big }])).toThrow('big.jpg is larger than 5 MB');
    expect(checkImages([{ name: '../x/\nshot.png', data: bytes(0xff, 0xd8, 0xff) }])[0]).toMatchObject({ name: '.. x  shot.png', mime: 'image/jpeg' });
  });
});
