/**
 * The two-question word check after the 16 words are written down (owner, 2 Dec 2026). Each round
 * asks for one numbered word (1 to 16, the two numbers different) with four words to tap: the right
 * one and three others, all different, taken from the phrase's other words (so knowing the list is
 * not enough, the order matters) or, if the phrase has too few distinct words, from the BIP39 list.
 * A wrong answer sends the person back to the words; the next try makes two new questions.
 */
import { BIP39_ENGLISH, recoveryWords } from '@x2f/auth-client';

export const QUIZ_ROUNDS = 2;
const CHOICES = 6; // owner, 2 Dec 2026: six words to pick from, as in Cake Wallet

export interface QuizRound {
  /** 1-based word number asked for. */
  n: number;
  answer: string;
  /** Four different words in shown order, the answer among them. */
  choices: string[];
}

/** A random whole number in [0, max), bias-free, from `getRandomValues`. */
export function randomIndex(max: number): number {
  const limit = Math.floor(0x1_0000_0000 / max) * max;
  const r = new Uint32Array(1);
  for (;;) {
    globalThis.crypto.getRandomValues(r);
    if (r[0]! < limit) return r[0]! % max;
  }
}

function shuffle<T>(xs: T[], rand: (max: number) => number): T[] {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

function pickOthers(pool: readonly string[], not: Set<string>, count: number, rand: (max: number) => number): string[] {
  const left = shuffle(
    [...new Set(pool)].filter((w) => !not.has(w)),
    rand,
  );
  return left.slice(0, count);
}

/** Two rounds for `phrase`. `rand(max)` gives a whole number in [0, max) (crypto by default). */
export function makeQuiz(phrase: string, rand: (max: number) => number = randomIndex): QuizRound[] {
  const words = recoveryWords(phrase);
  const positions = shuffle(
    words.map((_, i) => i),
    rand,
  ).slice(0, QUIZ_ROUNDS);
  return positions.map((i) => {
    const answer = words[i]!;
    const not = new Set([answer]);
    const others = pickOthers(words, not, CHOICES - 1, rand);
    for (const w of others) not.add(w);
    // A phrase of repeated words: fill from the whole list.
    while (others.length < CHOICES - 1) {
      const w = BIP39_ENGLISH[rand(BIP39_ENGLISH.length)]!;
      if (!not.has(w)) {
        not.add(w);
        others.push(w);
      }
    }
    return { n: i + 1, answer, choices: shuffle([answer, ...others], rand) };
  });
}
