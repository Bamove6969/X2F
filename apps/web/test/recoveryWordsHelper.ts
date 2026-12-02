// Shared by the recovery-code tests (owner proposal, 2 Dec 2026: 16 words and a two-question word
// check). `answer` taps the right word (or a wrong one) on the quiz screen that is up.
import { expect } from 'vitest';
import { fire } from './render.js';

/** Two server codes of 16 BIP39 words (already in normalized form). */
export const PHRASE = 'abandon ability able about above absent absorb abstract absurd abuse access accident account accuse achieve acid';
export const PHRASE_2 = 'zoo zone zero youth young you yellow year wrong write wrist wreck wrap worth worry world';

const byPart = (host: ParentNode, part: string) => host.querySelector<HTMLElement>(`[data-part="${part}"]`);
const click = (el: Element | null) => fire(el!, new MouseEvent('click', { bubbles: true }));

/** The words of the numbered list `part`, in order. */
export function listedWords(host: ParentNode, part = 'recovery-code'): string[] {
  return [...host.querySelectorAll(`[data-part="${part}"] .x2f-words__w`)].map((e) => e.textContent ?? '');
}

/** The quiz screen that is up: its word number and its four choices. */
export function question(host: ParentNode): { n: number; round: number; choices: string[] } {
  const q = byPart(host, 'recovery-quiz')!;
  expect(q).not.toBeNull();
  return {
    n: Number(q.getAttribute('data-n')),
    round: Number(q.getAttribute('data-round')),
    choices: [...q.querySelectorAll('[data-part="quiz-choice"]')].map((b) => b.getAttribute('data-word')!),
  };
}

/** Taps the right word for the question that is up (or a wrong one with `wrong`); returns the word number asked. */
export function answer(host: ParentNode, phrase: string, o: { wrong?: boolean } = {}): number {
  const { n, choices } = question(host);
  const right = phrase.split(' ')[n - 1]!;
  const pick = o.wrong ? choices.find((c) => c !== right)! : right;
  click(host.querySelector(`[data-part="quiz-choice"][data-word="${pick}"]`));
  click(host.querySelector('[data-part="quiz-next"]'));
  return n;
}

/** From the words screen: tick, Next, two right answers; leaves the passed screen up. */
export function passQuiz(host: ParentNode, phrase: string): void {
  const tick = byPart(host, 'recovery-written') as HTMLInputElement;
  if (!tick.checked) click(tick);
  click(byPart(host, 'recovery-next'));
  answer(host, phrase);
  answer(host, phrase);
  expect(byPart(host, 'quiz-passed')).not.toBeNull();
}
