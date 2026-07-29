/**
 * The breach list.
 *
 * `docs/06-backend.md` §2 asks registration to run a *"breach-list check"*. This is the embedded
 * one: the passwords that appear at the top of every credential dump, folded to lowercase with
 * separators stripped (see `password.ts` → `fold`), so `P@ssw0rd!` and `password` collide the way
 * a cracker's rule set makes them collide.
 *
 * **What this is not.** It is not Have I Been Pwned. HIBP's range API answers a k-anonymity query
 * — the first five characters of the SHA-1 — without revealing the password, and it covers
 * hundreds of millions of hashes rather than the few hundred here. That is the right thing to add,
 * and it belongs behind this same function so the call sites do not change; what stops it being
 * here today is that it is a network dependency on the registration path, which needs a timeout, a
 * cache and a decision about what to do when it is down. A local list has none of those problems
 * and catches the passwords that actually get chosen.
 *
 * Everything below is 12+ characters or a substring people pad to 12: shorter entries would never
 * be reached, since `PASSWORD_MIN_LENGTH` rejects them first.
 */

const ENTRIES = [
  // Long-form classics that clear a 12-character minimum.
  'password',
  'passwords',
  'password1',
  'password12',
  'password123',
  'password1234',
  'password12345',
  'password123456',
  'passwordpassword',
  'passw0rd',
  'passw0rd123',
  'p@ssword',
  'p@ssw0rd',
  'p@ssw0rd123',
  'mypassword',
  'mypassword123',
  'newpassword',
  'newpassword123',
  'changepassword',
  'changeme',
  'changeme123',
  'letmein',
  'letmein123',
  'letmeinnow',
  'welcome',
  'welcome1',
  'welcome123',
  'welcome1234',
  'welcometothejungle',
  'iloveyou',
  'iloveyou1',
  'iloveyou123',
  'iloveyouforever',
  'trustno1',
  'trustnobody',
  'sunshine',
  'sunshine123',
  'princess',
  'princess123',
  'superman',
  'superman123',
  'batman123',
  'pokemon123',
  'starwars',
  'starwars123',
  'football',
  'football123',
  'baseball',
  'baseball123',
  'basketball',
  'liverpool',
  'liverpool1',
  'manchesterunited',
  'computer',
  'computer123',
  'internet',
  'internet123',
  'whatever',
  'whatever123',
  'jordan23',
  'michael1',
  'nintendo',
  'playstation',
  'minecraft',
  'minecraft123',
  'dragon123',
  'monkey123',
  'shadow123',
  'master123',
  'ninja123',
  'access123',
  'secret123',
  'freedom123',
  'flower123',
  'summer2024',
  'summer2025',
  'winter2024',
  'winter2025',
  'spring2024',
  'autumn2024',
  'january2024',
  'december2024',

  // Keyboard walks, long enough to survive the length rule.
  'qwertyuiop',
  'qwertyuiop123',
  'qwerty123456',
  'qwerty1234567',
  'qwertyasdfgh',
  'asdfghjkl',
  'asdfghjkl123',
  'zxcvbnm123',
  '1qaz2wsx3edc',
  '1q2w3e4r5t6y',
  'qazwsxedcrfv',
  'qweasdzxc123',
  '123456789012',
  '1234567890123',
  '12345678901234',
  '123456789abc',
  '1234567890ab',
  '098765432112',
  '000000000000',
  '111111111111',
  '121212121212',
  '112233445566',
  'abcdefghijkl',
  'abcd1234abcd',
  'abc123abc123',

  // Domain-flavoured — the first thing a player of this particular game reaches for.
  'mahjong123',
  'mahjongmahjong',
  'riichimahjong',
  'riichi123456',
  'tenhoutenhou',
  'majsoul12345',
  'yakumanyakuman',
  'tsumotsumotsumo',

  // Service- and role-shaped defaults.
  'administrator',
  'administrator1',
  'admin1234567',
  'adminadmin123',
  'root12345678',
  'default12345',
  'testtest1234',
  'test12345678',
  'guest1234567',
  'user12345678',
  'temppassword',
  'temporary123',
] as const;

/** Folded entries, for a constant-time-enough `has()` on the registration path. */
export const COMMON_PASSWORDS: ReadonlySet<string> = new Set(ENTRIES);

/**
 * Word *stems*, checked against the leet-undone alphabetic core of a password with a short-padding
 * allowance (`password.ts` → `isBreached`).
 *
 * The list above catches a password exactly; this catches the far commoner shape, which is one of
 * these plus a year, an exclamation mark, or a digit — the transformations a cracking rule set
 * applies before it has finished loading. Every entry here is a word people build passwords out
 * of, not a password: `sun` is not here, `sunshine` is.
 */
export const BASE_WORDS: readonly string[] = Object.freeze([
  'password',
  'passwort',
  'letmein',
  'welcome',
  'iloveyou',
  'trustno',
  'sunshine',
  'princess',
  'superman',
  'batman',
  'pokemon',
  'starwars',
  'football',
  'baseball',
  'basketball',
  'liverpool',
  'chelsea',
  'arsenal',
  'computer',
  'internet',
  'whatever',
  'nintendo',
  'playstation',
  'minecraft',
  'dragon',
  'monkey',
  'shadow',
  'master',
  'ninja',
  'secret',
  'freedom',
  'flower',
  'qwerty',
  'qwertyuiop',
  'asdfgh',
  'asdfghjkl',
  'zxcvbn',
  'abcdef',
  'administrator',
  'mahjong',
  'riichi',
  'tenhou',
  'majsoul',
  'yakuman',
  'changeme',
  'temppassword',
  'testtest',
]);
