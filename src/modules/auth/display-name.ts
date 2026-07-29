/**
 * Display names: validation, and the generated ones guests get.
 *
 * `docs/09-database.md` makes `displayNameLower` a unique index and `docs/06-backend.md` §2 asks
 * for *"unique-per-case-folded, profanity-filtered"* names. Two rules beyond the obvious:
 *
 * - **No confusable whitespace or invisibles.** A name that renders identically to another one is
 *   an impersonation vector at a four-player table, where the only thing distinguishing an
 *   opponent is the string above their seat.
 * - **Reserved prefixes.** `Guest-` is generated, and `Bot ` is what `docs/10-bots.md` §5 labels a
 *   bot with — *"never disguise a bot as a human"* cuts both ways, so a human may not take a name
 *   that reads as one.
 */

import { randomInt } from 'node:crypto';

export const DISPLAY_NAME_MIN_LENGTH = 3;
export const DISPLAY_NAME_MAX_LENGTH = 24;

export type DisplayNameProblem =
  'too-short' | 'too-long' | 'illegal-characters' | 'reserved' | 'profanity';

/**
 * A deliberately small list. It is a courtesy filter, not moderation: the real answer to abuse is
 * the reporting flow `docs/09-database.md` reserves, and pretending a word list is that invites
 * exactly the scunthorpe problem the substring check below already risks.
 */
const BLOCKED = ['admin', 'moderator', 'anthropic', 'nigg', 'f4gg', 'fagg', 'rape', 'nazi'];

const RESERVED_PREFIXES = ['guest-', 'bot ', 'bot(', 'deleted player'];

/** Letters, digits, and a small set of joiners. No leading or trailing joiner, no doubles. */
const ALLOWED = /^[\p{L}\p{N}](?:[\p{L}\p{N}]|[ _-](?![ _-]))*[\p{L}\p{N}]$/u;

export function checkDisplayName(name: string): { ok: boolean; problems: DisplayNameProblem[] } {
  const problems: DisplayNameProblem[] = [];
  const lower = name.toLowerCase();

  if (name.length < DISPLAY_NAME_MIN_LENGTH) problems.push('too-short');
  if (name.length > DISPLAY_NAME_MAX_LENGTH) problems.push('too-long');
  if (!ALLOWED.test(name)) problems.push('illegal-characters');
  if (RESERVED_PREFIXES.some((prefix) => lower.startsWith(prefix))) problems.push('reserved');
  if (BLOCKED.some((word) => lower.includes(word))) problems.push('profanity');

  return { ok: problems.length === 0, problems };
}

export function describeDisplayNameProblems(problems: readonly DisplayNameProblem[]): string {
  const messages: Record<DisplayNameProblem, string> = {
    'too-short': `must be at least ${String(DISPLAY_NAME_MIN_LENGTH)} characters`,
    'too-long': `must be at most ${String(DISPLAY_NAME_MAX_LENGTH)} characters`,
    'illegal-characters':
      'may contain letters, digits, and single spaces, hyphens or underscores between them',
    reserved: 'uses a reserved prefix',
    profanity: 'contains a blocked word',
  };
  return problems.map((problem) => messages[problem]).join('; ');
}

/**
 * A generated guest name: `Guest-4821`.
 *
 * Four digits from a CSPRNG rather than a counter — a counter tells every player how many guests
 * the service has ever created, and the number is on screen. Collisions are handled by the caller
 * retrying, which is cheap at these odds and correct at any odds.
 */
export function generateGuestName(random: (max: number) => number = randomInt): string {
  return `Guest-${String(random(10_000)).padStart(4, '0')}`;
}
