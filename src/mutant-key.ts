// The key of a mutant, or of a mark of an equivalent mutant, that stays the same across runs on
// the same code (spec 9.5): the file, the text of the line the mutant starts on, the mutator, the
// code it replaced and the replacement. It has no line number, so a mark still holds when lines
// above the code move. judge matches marks to mutants with it, and readPolicy refuses two marks
// with the same key.
export function mutantKey({ file, line_text: lineText, mutator, original, replacement }) {
  return JSON.stringify([file, lineText, mutator, original, replacement]);
}
