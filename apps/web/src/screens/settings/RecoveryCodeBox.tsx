import type { TextareaHTMLAttributes } from 'react';
import { codeGroups } from './holdCopy.js';

/**
 * Owner demo note (28 Nov 2026, /setup/backup, on a phone): "Make it so when I hold my finger down
 * on the recovery code and I got select all it only selected the recovery code, not all the text
 * on the page". The code is shown in a read-only text field: inside a form field, the long-press
 * menu's Select All (mobile Safari and Chrome) and Ctrl-A / Cmd-A select only that field's text,
 * where on plain page text they select the whole page. It keeps the code's look: monospace, in
 * groups of four, `perRow` groups to a line; with more than one code, each starts on a new line
 * after a blank one. What it copies is the code with spaces and line breaks, which every
 * recovery-code box takes as typed (`formatRecoveryInput`, `normalizeRecoveryCode`).
 */
export function recoveryCodeLines(codes: readonly string[], perRow: number): string[] {
  const lines: string[] = [];
  codes.forEach((code, n) => {
    if (n > 0) lines.push('');
    const groups = codeGroups(code);
    for (let i = 0; i < groups.length; i += perRow) lines.push(groups.slice(i, i + perRow).join(' '));
  });
  return lines;
}

type BaseProps = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'defaultValue' | 'readOnly' | 'rows' | 'children' | 'aria-label'> & {
  codes: readonly string[];
  perRow?: number;
};

type Props =
  | (BaseProps & {
      /** Read by screen readers as the field's name; the code itself is the field's value. */
      label: string;
      'aria-labelledby'?: never;
    })
  | (BaseProps & {
      label?: never;
      'aria-labelledby': string;
    });

export function RecoveryCodeBox({ codes, perRow = 2, label, className, ...rest }: Props) {
  const lines = recoveryCodeLines(codes, perRow);
  return (
    <textarea
      {...rest}
      className={className === undefined ? 'x2f-codebox' : `x2f-codebox ${className}`}
      readOnly
      rows={lines.length}
      wrap="off"
      value={lines.join('\n')}
      aria-label={label}
      autoComplete="off"
      autoCapitalize="off"
      autoCorrect="off"
      spellCheck={false}
      data-gramm="false"
      data-1p-ignore=""
    />
  );
}
