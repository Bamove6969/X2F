// The recovery code is 16 words since the owner's proposal of 2 Dec 2026 (BIP39 English list; it
// was 64 symbols). The recovery-code words outside sign-up: the notice after a recovery-code login, and the new code
// shown once after it (RecoveryCode board; owner G32, S-111). Owner, 26 Nov 2026: no passwords and
// no 24-hour holds; a recovery-code login may change every login method for an hour. COPY-UNSIGNED.

/**
 * A used recovery code is burned (owner S-111, p11-36, 9 Nov 2026: "tell them that this recovery
 * code is now burned and in the security settings, they should go and generate a new recovery
 * code").
 */
export const BURNED_CODE_COPY = {
  title: 'Your recovery code is now burned',
  body: 'The recovery code you just used will never work again. Go to Security settings for a new recovery code.',
  link: 'Go to Security',
  done: 'Done',
} as const;

/**
 * Owner, 26 Nov 2026: "use very strong language on the recovery code screen when signing up about
 * the importance and what can be done with it if someone else were to get it". Shown on sign-up
 * before the code is made; the tick is needed before the code is shown. COPY-UNSIGNED (owner to
 * approve before merge).
 */
export const SIGNUP_CODE_WARNING = {
  title: 'Anyone with this code can take over your account',
  points: [
    'Whoever has this code can log in as you. They do not need your passkey, security key, PGP key or authenticator app.',
    'They can remove every one of your login methods and replace them with their own, shutting you out of your own account. Without help from our moderators, you may not be able to get back in.',
    'Once in, they can see your open trades, chat as you and change the wallets your coins are paid to.',
    'X2F staff will never ask for this code. Never type it into a chat or an email, and never keep it in a screenshot, a photo or a cloud note.',
    // Owner, 2 Dec 2026 (the 16-word code). COPY-UNSIGNED
    'This is not a wallet seed. Never type it into a wallet.',
    'You have one recovery code at a time. If anyone else may have seen it, make a new one in Security settings straight away. That cancels this one.',
  ],
  ack: 'I understand that anyone with this code can take over my account, and I will keep it secret.',
} as const;

/** The new recovery code (RecoveryCode board, reminder and show steps; owner G32). */
export const NEW_CODE_COPY = {
  title: 'Write down your new recovery code',
  why: 'You used your recovery code, so X2F made you a new one. It is shown only once, here.',
  emergency:
    'A recovery code is your emergency way back in. Anyone who has it can log in as you, log you out everywhere and replace every login method on your account, so keep it secret.',
  ready: 'Have paper ready before you show it.',
  show: 'Show my new code',
  save: 'Write it down now and keep it apart from your phone, your security keys and your PGP key. You will not see it again.',
  done: 'Done',
  gone: 'There is no new code to show here. It was probably shown on another device first.',
  failed: 'Could not show your code. Try again.',
  bannerText: 'You have a new recovery code to write down.',
  bannerLink: 'Go to Security',
} as const;

/**
 * The 16 words as a numbered list, and the two-question check after "I've written it down" (owner,
 * 2 Dec 2026: a word quiz in the pattern of Cake Wallet's and Stack Wallet's seed check: one
 * numbered question at a time, six words to pick from and an orange Next, then a passed screen). X2F's own wording.
 * COPY-UNSIGNED
 */
export const WORDS_COPY = {
  listLabel: 'Your recovery code, 16 words',
  written: "I've written it down",
  // Owner, 2 Dec 2026: a copy button under the words, as in Cake Wallet. COPY-UNSIGNED
  copy: 'Copy words',
  copied: 'Copied. Paste them somewhere offline. Your clipboard is cleared in 60 seconds.',
  copyFailed: 'Could not copy. Write the words down by hand.',
  next: 'Next',
  quizTitle: 'Check your recovery code',
  quizLead: 'Tap the right word from what you wrote down.',
  progress: (round: number, of: number) => `Question ${round} of ${of}`,
  question: (n: number) => `What is the ${ordinal(n)} word of your recovery code?`,
  choices: (n: number) => `Choices for word #${n}`,
  wrong: (n: number) => `That was not the ${ordinal(n)} word. Check your words against what you wrote down, then answer two new questions.`,
  passedTitle: 'You passed',
  passedBody: 'You wrote your recovery code down correctly. Keep the paper somewhere safe, apart from your phone and your security keys.',
  passedNext: 'Continue',
} as const;

/** 1st, 2nd, 3rd, 4th ... 11th, 12th, 13th ... 16th: the word numbers in WORDS_COPY. COPY-UNSIGNED */
export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  const last = n % 10;
  return `${n}${last === 1 ? 'st' : last === 2 ? 'nd' : last === 3 ? 'rd' : 'th'}`;
}
