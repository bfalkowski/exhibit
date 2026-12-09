// Edits to the text of a JavaScript file that add code and keep every line number: the recorders
// of condition pairs (src/condition-pairs.ts) and of twin values (src/twin-capture.ts).

// The recorder goes after the directives, such as 'use strict', which must stay first, or at the
// start of the line after the `#!` line, or at the start. It adds no line, so line numbers stay.
export function preludeAt(text, ast) {
  const directives = ast.program.directives ?? [];
  if (directives.length > 0) return directives.at(-1).end;
  if (!ast.program.interpreter) return 0;
  const newline = text.indexOf('\n', ast.program.interpreter.end);
  return newline === -1 ? text.length : newline + 1;
}

// Inserts each edit's text at its place. At one place, an opening text of a wider span goes first,
// and a closing text of a narrower span goes first, so nested wraps stay nested.
export function applyEdits(text, edits) {
  const sorted = [...edits].sort((a, b) => b.at - a.at || order(a, b));
  let result = text;
  for (const edit of sorted) result = result.slice(0, edit.at) + edit.text + result.slice(edit.at);
  return result;
}

// The edits are applied from the end, so at one place the edit applied first ends up last.
function order(a, b) {
  if (a.open !== b.open) return a.open ? -1 : 1;
  return a.open ? a.span - b.span : b.span - a.span;
}
