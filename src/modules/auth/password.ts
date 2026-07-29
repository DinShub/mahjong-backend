/**
 * Password hashing and the password policy.
 *
 * Spec: `docs/06-backend.md` §2 (`auth`) — *"argon2id, 12+ char minimum, breach-list check"*;
 * `docs/11-nonfunctional.md` §6.
 *
 * argon2id, not bcrypt: bcrypt silently truncates at 72 bytes and has no memory-hardness, which is
 * the property that matters against a GPU. The parameters below are OWASP's second recommended
 * profile (19 MiB, t=2, p=1) — the one chosen so a single hash stays under ~50 ms on a server-class
 * core, because a login endpoint that takes half a second is a denial-of-service surface of its own.
 *
 * The hash string carries its own parameters (`$argon2id$v=19$m=19456,t=2,p=1$…`), so raising them
 * later re-hashes on next login rather than invalidating everyone: {@link needsRehash}.
 */

import { Algorithm, hash, verify } from '@node-rs/argon2';

import { BASE_WORDS, COMMON_PASSWORDS } from './breach-list.js';

/** OWASP's argon2id profile, second variant. */
export const ARGON2_OPTIONS = Object.freeze({
  algorithm: Algorithm.Argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
});

export const PASSWORD_MIN_LENGTH = 12;
/**
 * A ceiling exists so a megabyte of "password" cannot be turned into server-side memory-hard work
 * on demand. 128 is far above any real passphrase.
 */
export const PASSWORD_MAX_LENGTH = 128;

export type PasswordProblem =
  'too-short' | 'too-long' | 'breached' | 'contains-identifier' | 'not-enough-variety';

export interface PasswordCheck {
  ok: boolean;
  problems: PasswordProblem[];
}

/** Normalise for comparison against the breach list: case- and separator-insensitive. */
function fold(password: string): string {
  return password.toLowerCase().replace(/[\s._\-!@#$%^&*()+=]/g, '');
}

/** The substitutions every cracker's rule set undoes first. */
const LEET: Readonly<Record<string, string>> = {
  '@': 'a',
  '4': 'a',
  '8': 'b',
  '(': 'c',
  '3': 'e',
  '6': 'g',
  '1': 'i',
  '!': 'i',
  '|': 'i',
  '0': 'o',
  '5': 's',
  $: 's',
  '7': 't',
  '+': 't',
  '2': 'z',
};

/**
 * The alphabetic cores of a password — two of them, because one reading is never enough.
 *
 * `P@ssw0rd!` only reduces to `password` if the digits are read as letters. `sunshine2024!` only
 * reduces to `sunshine` if they are read as a *year* and dropped. A password is only ever one of
 * those things, but which one is not knowable from here, so both are produced and either matching
 * is enough.
 */
function cores(password: string): [leetUndone: string, digitsDropped: string] {
  const lower = password.toLowerCase();
  const substitute = (allowDigits: boolean): string =>
    [...lower]
      .map((character) => {
        if (!allowDigits && character >= '0' && character <= '9') return '';
        return LEET[character] ?? character;
      })
      .join('')
      .replace(/[^a-z]/g, '');
  return [substitute(true), substitute(false)];
}

/**
 * How much padding is allowed after a base word before it stops counting as that word.
 *
 * `sunshine123` and `P@ssw0rd!` are the same password as `sunshine` and `password` to anything
 * that will be run against a dump, and a length rule alone waves both through. Four is the point
 * where the padding starts being the password: `mahjongtiles` is not `mahjong`.
 */
const MAX_PADDING = 4;

function isBreached(password: string): boolean {
  if (COMMON_PASSWORDS.has(fold(password))) return true;
  return cores(password).some((alphabetic) =>
    BASE_WORDS.some(
      (base) => alphabetic.startsWith(base) && alphabetic.length - base.length <= MAX_PADDING,
    ),
  );
}

/**
 * How many distinct characters the password uses, as a fraction of its length.
 *
 * This is the only "complexity" rule here, and it is deliberately not the classic
 * upper/lower/digit/symbol quartet: NIST 800-63B dropped composition rules because they push people
 * towards `Password1!`. What it does catch is `aaaaaaaaaaaa` and `123412341234`, which clear a
 * length check and nothing else.
 */
function variety(password: string): number {
  return new Set(password).size / password.length;
}

const MIN_VARIETY = 0.34;

/**
 * Check a password against the policy.
 *
 * `identifiers` are the display name and the email local part: a password that contains either is
 * the first thing an attacker tries, and it is invisible to a breach list.
 */
export function checkPassword(
  password: string,
  identifiers: readonly string[] = [],
): PasswordCheck {
  const problems: PasswordProblem[] = [];

  if (password.length < PASSWORD_MIN_LENGTH) problems.push('too-short');
  if (password.length > PASSWORD_MAX_LENGTH) problems.push('too-long');

  if (isBreached(password)) problems.push('breached');

  const folded = fold(password);
  for (const identifier of identifiers) {
    const foldedIdentifier = fold(identifier);
    if (foldedIdentifier.length >= 3 && folded.includes(foldedIdentifier)) {
      problems.push('contains-identifier');
      break;
    }
  }

  if (password.length > 0 && variety(password) < MIN_VARIETY) problems.push('not-enough-variety');

  return { ok: problems.length === 0, problems };
}

export function describeProblems(problems: readonly PasswordProblem[]): string {
  const messages: Record<PasswordProblem, string> = {
    'too-short': `must be at least ${String(PASSWORD_MIN_LENGTH)} characters`,
    'too-long': `must be at most ${String(PASSWORD_MAX_LENGTH)} characters`,
    breached: 'appears in a list of commonly breached passwords',
    'contains-identifier': 'must not contain your display name or email address',
    'not-enough-variety': 'repeats too few distinct characters',
  };
  return problems.map((problem) => messages[problem]).join('; ');
}

export function hashPassword(password: string): Promise<string> {
  return hash(password, ARGON2_OPTIONS);
}

/**
 * Verify a password against a stored hash.
 *
 * Returns `false` rather than throwing on a malformed hash: a corrupted row must fail the login,
 * not the request pipeline, and the caller cannot tell the two apart anyway.
 */
export async function verifyPassword(storedHash: string, password: string): Promise<boolean> {
  try {
    return await verify(storedHash, password, ARGON2_OPTIONS);
  } catch {
    return false;
  }
}

/**
 * Whether a stored hash was produced with weaker parameters than the ones we use now.
 *
 * Called after a *successful* login, which is the only moment the plaintext is available to
 * re-hash with. Parsing rather than string-comparing so an unrelated salt or a different argon2
 * build does not trigger a pointless re-hash.
 */
export function needsRehash(storedHash: string): boolean {
  const match = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$/.exec(storedHash);
  if (match === null) return true;
  const [, memory, time, parallelism] = match;
  return (
    Number(memory) < ARGON2_OPTIONS.memoryCost ||
    Number(time) < ARGON2_OPTIONS.timeCost ||
    Number(parallelism) < ARGON2_OPTIONS.parallelism
  );
}
