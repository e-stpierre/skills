// Command line options shared by the scripts.

/**
 * Reject an option the script does not read. A parser calls it on the name of
 * each option, before its value and before any command runs, so a mistyped
 * option stops the script before it writes or calls anything.
 */
export function requireKnownOption(key, known, ErrorClass) {
  if (!known.has(key)) throw new ErrorClass(`Unknown option: --${key}`, 2);
}
