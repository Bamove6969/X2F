/**
 * The 16-word recovery code on screen (owner proposal, 2 Dec 2026), used at sign-up (setup/Backup),
 * in Security settings (RecoveryCodes) and for the new code after a recovery-code login
 * (NewRecoveryCode):
 *
 * - `WordList`: the words numbered 1 to 16, large, 2 columns on a phone and 4 on a wide screen.
 * - `WordCheck`: the words with "I've written it down" and Next, then the two-question check
 *   (`makeQuiz`; the pattern of Cake Wallet's and Stack Wallet's seed check: "Which is word #N?"
 *   and four words to tap), then "You passed" and Continue. A wrong tap goes back to the words with
 *   a plain message; the next Next asks two new questions. The quiz screens never show the words.
 *   Nothing is sent to the server: the check only proves the person wrote the words down.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { recoveryWords } from '@x2f/auth-client';
import { Button, type ButtonVariant } from '../../ui/Button.js';
import { Icon } from '../../ui/icons.js';
import { WORDS_COPY as W } from './recoveryCopy.js';
import { makeQuiz, QUIZ_ROUNDS, type QuizRound } from './recoveryQuiz.js';
import '../screens.css';

export type WordCheckStage = 'show' | 'quiz' | 'passed';

/** Writes to the clipboard; a test passes its own. */
export type ClipboardWrite = (text: string) => Promise<void>;
const clipboardWrite: ClipboardWrite = (text) => navigator.clipboard.writeText(text);
/** How long the copied words stay on the clipboard before it is cleared. */
export const CLIPBOARD_CLEAR_MS = 60_000;

/**
 * Owner, 2 Dec 2026: "Copy words" under the list. The clipboard is cleared again after
 * CLIPBOARD_CLEAR_MS (best effort: only while this page is open), since clipboard managers and
 * cloud clipboards can keep what is copied.
 */
export function CopyWords({ phrase, write = clipboardWrite }: { phrase: string; write?: ClipboardWrite }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const copy = async () => {
    try {
      await write(recoveryWords(phrase).join(' '));
      setState('copied');
      if (timer.current !== null) clearTimeout(timer.current);
      timer.current = setTimeout(() => {
        void write('').catch(() => undefined);
        setState('idle');
      }, CLIPBOARD_CLEAR_MS);
    } catch {
      setState('failed');
    }
  };
  return (
    <div className="x2f-words__copy">
      <Button variant="secondary" onClick={() => void copy()} data-part="recovery-copy">
        {W.copy}
      </Button>
      {state === 'copied' ? (
        <p className="x2f-field__hint" role="status" data-part="recovery-copied">
          {W.copied}
        </p>
      ) : state === 'failed' ? (
        <p className="x2f-error" role="alert" data-part="recovery-copy-failed">
          {W.copyFailed}
        </p>
      ) : null}
    </div>
  );
}

export function WordList({ phrase, part = 'recovery-code' }: { phrase: string; part?: string }) {
  const words = recoveryWords(phrase);
  return (
    <ol className="x2f-words" data-part={part} aria-label={W.listLabel}>
      {words.map((w, i) => (
        <li className="x2f-words__item" key={i} data-n={i + 1}>
          <span className="x2f-words__n" aria-hidden="true">
            {i + 1}
          </span>
          <span className="x2f-words__w">{w}</span>
        </li>
      ))}
    </ol>
  );
}

/** Focuses (and so scrolls to) the element on mount: each quiz screen starts at its heading. */
function useFocusOnMount<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  return ref;
}

function Question({
  round,
  index,
  primary,
  onPick,
}: {
  round: QuizRound;
  index: number;
  primary: ButtonVariant;
  onPick: (word: string) => void;
}) {
  const h = useFocusOnMount<HTMLHeadingElement>();
  // Owner, 2 Dec 2026: tapping a word picks it; the orange Next at the bottom stays faded until a word
  // is picked, then lights up. Any word lights it (lighting only on the right one would give the
  // answer away); Next then checks the pick.
  const [picked, setPicked] = useState<string | null>(null);
  return (
    <div className="x2f-quiz" data-part="recovery-quiz" data-round={index + 1} data-n={round.n}>
      <p className="x2f-quiz__progress" data-part="quiz-progress">
        {W.progress(index + 1, QUIZ_ROUNDS)}
      </p>
      <h2 className="x2f-quiz__title" ref={h} tabIndex={-1}>
        {W.quizTitle}
      </h2>
      <p className="x2f-quiz__lead">{W.quizLead}</p>
      <p className="x2f-quiz__question" data-part="quiz-question" id={`quiz-q-${index}`}>
        {W.question(round.n)}
      </p>
      <div className="x2f-quiz__choices" role="radiogroup" aria-labelledby={`quiz-q-${index}`}>
        {round.choices.map((w) => (
          <button
            type="button"
            role="radio"
            aria-checked={picked === w}
            className={picked === w ? 'x2f-quiz__choice x2f-quiz__choice--picked' : 'x2f-quiz__choice'}
            key={w}
            data-part="quiz-choice"
            data-word={w}
            onClick={() => setPicked(w)}
          >
            {w}
          </button>
        ))}
      </div>
      <Button
        variant={primary}
        className="x2f-quiz__next"
        disabled={picked === null}
        onClick={() => picked !== null && onPick(picked)}
        data-part="quiz-next"
      >
        {W.next}
      </Button>
    </div>
  );
}

function Passed({ primary, onDone }: { primary: ButtonVariant; onDone: () => void }) {
  const h = useFocusOnMount<HTMLHeadingElement>();
  return (
    <div className="x2f-quiz x2f-quiz--passed" data-part="quiz-passed">
      <span className="x2f-quiz__tick" aria-hidden="true">
        <Icon name="check" size={36} stroke={2.5} />
      </span>
      <h2 className="x2f-quiz__title" ref={h} tabIndex={-1}>
        {W.passedTitle}
      </h2>
      <p className="x2f-quiz__lead">{W.passedBody}</p>
      <Button variant={primary} className="x2f-quiz__next" onClick={onDone} data-part="recovery-continue">
        {W.passedNext}
      </Button>
    </div>
  );
}

/** After a wrong tap: the plain message, focused so it is on screen above the words again. */
function WrongLine({ n }: { n: number }) {
  const ref = useFocusOnMount<HTMLParagraphElement>();
  return (
    <p className="x2f-error" role="alert" ref={ref} tabIndex={-1} data-part="quiz-wrong">
      {W.wrong(n)}
    </p>
  );
}

export function WordCheck({
  phrase,
  primary,
  intro,
  part = 'recovery-code',
  onStage,
  onDone,
}: {
  phrase: string;
  primary: ButtonVariant;
  /** Shown above the words on the words screen. */
  intro?: ReactNode;
  /** The list's data-part. */
  part?: string;
  onStage?: ((stage: WordCheckStage) => void) | undefined;
  onDone: () => void;
}) {
  const [stage, setStageState] = useState<WordCheckStage>('show');
  const [written, setWritten] = useState(false);
  const [quiz, setQuiz] = useState<QuizRound[] | null>(null);
  const [round, setRound] = useState(0);
  // The word number answered wrongly last time, shown on the words screen.
  const [wrong, setWrong] = useState<number | null>(null);

  const setStage = (s: WordCheckStage) => {
    setStageState(s);
    onStage?.(s);
  };

  const start = () => {
    setQuiz(makeQuiz(phrase));
    setRound(0);
    setWrong(null);
    setStage('quiz');
  };

  const pick = (word: string) => {
    const q = quiz![round]!;
    if (word !== q.answer) {
      setWrong(q.n);
      setQuiz(null);
      setStage('show');
      return;
    }
    if (round + 1 < QUIZ_ROUNDS) setRound(round + 1);
    else setStage('passed');
  };

  if (stage === 'passed') return <Passed primary={primary} onDone={onDone} />;
  if (stage === 'quiz' && quiz !== null) {
    return (
      <div className="x2f-field" data-screen-part="quiz">
        <Question key={round} round={quiz[round]!} index={round} primary={primary} onPick={pick} />
      </div>
    );
  }
  return (
    <div className="x2f-field" data-screen-part="show">
      {wrong !== null ? <WrongLine n={wrong} /> : null}
      {intro}
      <WordList phrase={phrase} part={part} />
      <CopyWords phrase={phrase} />
      <label className="x2f-check x2f-check--tap">
        <input type="checkbox" checked={written} onChange={(e) => setWritten(e.target.checked)} data-part="recovery-written" />
        {/* Owner's words (S-017). */}
        <span>{W.written}</span>
      </label>
      <Button variant={primary} disabled={!written} onClick={start} data-part="recovery-next">
        {W.next}
      </Button>
    </div>
  );
}
