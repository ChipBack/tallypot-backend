const MAX_LENGTH = 40;
/** Invisible characters, and those that reverse text, can disguise a name. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Cs}]/u;

/** Tidies a name someone typed. Returns nothing if we cannot accept it. */
export function cleanName(text: string): string | undefined {
  const name = text.normalize("NFC").trim().replace(/\s+/g, " ");
  if (name === "" || [...name].length > MAX_LENGTH || HIDDEN.test(name)) return undefined;
  return name;
}
