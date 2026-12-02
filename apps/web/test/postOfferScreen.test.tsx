// @vitest-environment happy-dom
// Post offer rendered against a stubbed API: a refusal of the post itself. Design 12 Nov (CantDoThat
// board, example trade-ban): post opts in to the ban popup (banNotice), so a trade-ban refusal gets
// the ban's title and the way to the ban notice in place of the feedback line.
import { act } from 'react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PostOffer } from '../src/screens/PostOffer.js';
import { fire, render } from './render.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function type(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const settle = async () => {
  for (let i = 0; i < 6; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
};

/** Renders Post offer with one method, fills a valid band, and presses Post offer; the API answers the post with `reply`. */
async function postAnsweredWith(status: number, reply: unknown): Promise<HTMLElement> {
  const methods = { live: [], all: [{ id: 'ZELLE', name: 'Zelle', group: 'Payment apps', giftCard: false, offers: 0, bestRate: null }] };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://x2f.test');
      const json = (b: unknown, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json' } });
      if (url.pathname === '/v1/methods') return json(methods);
      if (url.pathname === '/v1/offers' && init?.method === 'POST') return json(reply, status);
      return json({ error: 'price-unavailable' }, 503);
    }),
  );
  sessionStorage.clear();
  const { host } = render(
    <MemoryRouter initialEntries={['/post?method=ZELLE']}>
      <PostOffer />
    </MemoryRouter>,
  );
  await settle();
  type(host.querySelector<HTMLInputElement>('#USD-1-min')!, '0.5');
  type(host.querySelector<HTMLInputElement>('#USD-1-max')!, '2');
  const post = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Post offer')!;
  expect(post.disabled).toBe(false);
  fire(post, new MouseEvent('click', { bubbles: true }));
  await settle();
  return host;
}

describe('Post offer: a trade-ban refusal', () => {
  it('opens the ban popup: "You can\'t trade right now" and the ban-notice line, not feedback', async () => {
    await postAnsweredWith(403, { error: 'trade-ban', reasonCode: 'abuse', until: null });
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector('h2')?.textContent).toBe("You can't trade right now");
    expect(dialog.querySelector('[data-part="cant-do-message"]')?.textContent).toBe(
      'Your account is permanently banned from trading. Reason: Abuse of other traders. Trades you already started carry on.',
    );
    expect(dialog.querySelector('[data-part="ban-notice-line"]')?.textContent).toBe('Think this is a mistake? See your ban notice to reach a moderator.');
    expect(dialog.querySelector('[data-part="feedback-line"]')).toBeNull();
  });
});
