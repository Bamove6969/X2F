// The two-question word check (owner, 2 Dec 2026): two different word numbers, four different
// words each with the right one among them, drawn from the phrase's own words.
import { describe, expect, it } from 'vitest';
import { makeQuiz, QUIZ_ROUNDS, randomIndex } from '../src/screens/settings/recoveryQuiz.js';
import { PHRASE } from './recoveryWordsHelper.js';

describe('makeQuiz', () => {
  it('asks two different numbers 1 to 16, each with six different words, the right one among them', () => {
    const words = PHRASE.split(' ');
    const seen = new Set<number>();
    for (let i = 0; i < 500; i++) {
      const quiz = makeQuiz(PHRASE);
      expect(quiz).toHaveLength(QUIZ_ROUNDS);
      expect(quiz[0]!.n).not.toBe(quiz[1]!.n);
      for (const q of quiz) {
        seen.add(q.n);
        expect(q.answer).toBe(words[q.n - 1]);
        expect(q.choices).toHaveLength(6);
        expect(new Set(q.choices).size).toBe(6);
        expect(q.choices).toContain(q.answer);
        // The other words come from the phrase itself.
        for (const c of q.choices) expect(words).toContain(c);
      }
    }
    // Every word number comes up.
    expect(seen.size).toBe(16);
  });

  it('the right word is not always in the same place', () => {
    const places = new Set<number>();
    for (let i = 0; i < 200; i++) for (const q of makeQuiz(PHRASE)) places.add(q.choices.indexOf(q.answer));
    expect(places).toEqual(new Set([0, 1, 2, 3, 4, 5]));
  });

  it('a phrase of one repeated word still gets six different words (filled from the list)', () => {
    const same = Array.from({ length: 16 }, () => 'acid').join(' ');
    for (const q of makeQuiz(same)) {
      expect(q.answer).toBe('acid');
      expect(new Set(q.choices).size).toBe(6);
      expect(q.choices).toContain('acid');
    }
  });

  it('randomIndex stays in range', () => {
    for (let i = 0; i < 1000; i++) {
      const r = randomIndex(7);
      expect(r).toBeGreaterThanOrEqual(0);
      expect(r).toBeLessThan(7);
    }
  });
});
