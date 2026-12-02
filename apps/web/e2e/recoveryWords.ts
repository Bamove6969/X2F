// The 16-word recovery code and its two-question check (owner proposal, 2 Dec 2026), for the
// specs that pass through it: a stub phrase, and helpers that answer the quiz screen that is up.
import { expect, type Locator, type Page } from '@playwright/test';

/** A server code: 16 BIP39 English words, lower case, single spaces. */
export const PHRASE = 'abandon ability able about above absent absorb abstract absurd abuse access accident account accuse achieve acid';

/** The words of a numbered list, in order. */
export async function listedWords(list: Locator): Promise<string[]> {
  return list.locator('.x2f-words__w').allInnerTexts();
}

/** Taps the right word (or a wrong one) for the question that is up; returns the word number asked. */
export async function answerQuiz(scope: Page | Locator, phrase: string, o: { wrong?: boolean } = {}): Promise<number> {
  const quiz = scope.locator('[data-part="recovery-quiz"]');
  await expect(quiz).toBeVisible();
  const n = Number(await quiz.getAttribute('data-n'));
  const right = phrase.split(' ')[n - 1]!;
  const choices = await quiz.locator('[data-part="quiz-choice"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-word')!));
  expect(choices).toHaveLength(4);
  expect(choices).toContain(right);
  const pick = o.wrong ? choices.find((c) => c !== right)! : right;
  // Owner, 2 Dec 2026: Next stays faded until a word is picked.
  await expect(quiz.locator('[data-part="quiz-next"]')).toBeDisabled();
  await quiz.locator(`[data-part="quiz-choice"][data-word="${pick}"]`).click();
  await expect(quiz.locator('[data-part="quiz-next"]')).toBeEnabled();
  await quiz.locator('[data-part="quiz-next"]').click();
  return n;
}

/** From the words screen: tick "I've written it down", Next, two right answers, then Continue on "You passed". */
export async function passWordQuiz(scope: Page | Locator, phrase: string): Promise<void> {
  const tick = scope.locator('[data-part="recovery-written"]');
  if (!(await tick.isChecked())) await tick.check();
  await scope.locator('[data-part="recovery-next"]').click();
  await answerQuiz(scope, phrase);
  await answerQuiz(scope, phrase);
  await expect(scope.locator('[data-part="quiz-passed"]')).toBeVisible();
  await scope.locator('[data-part="recovery-continue"]').click();
}
