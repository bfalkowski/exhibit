import { parse } from '@babel/parser';
import { applyEdits, preludeAt } from './code-edits.ts';

// Records the values in scope each time a test runs a changed line (spec 9.5, twin values).
//
// addCapture adds a recording call to the text of a changed file, before each statement that
// starts on a changed line. The call reads every name that is in scope there, apart from the
// global ones, through a function for each name. It keeps each number and each string, and one
// level into each object or array, as `name.field` or `name[2]`. A name that cannot be read yet,
// as a `const` before its line, is left out. When the process exits, the recorder writes what it
// saw to the file that EXHIBIT_TWIN_OUT names, as JSON: [{ file, line, samples: [{ path: value }] }].
//
// The call runs before the statement, so the values are the ones from just before the line runs.
// A line stops being recorded after EXHIBIT_TWIN_MAX_HITS calls, so a hot loop does not make the
// test slow. A changed line where no statement starts, such as the second line of a long call,
// gets no call: a line that is not recorded can only hide twins.

const RECORDER = '__exhibitTwins';
const FUNCTIONS = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'ObjectMethod', 'ClassMethod', 'ClassPrivateMethod']);
const STATEMENT = /(Statement|Declaration)$/;
// The places in a node that hold a list of statements, where the call goes before the statement.
// The block body of a function gets the call at its start, after any directive such as
// 'use strict'. A statement in any other place, such as the body of an `if` without braces, or
// the block after `catch` or `else`, gets braces around it with the call.
const LISTS = new Set(['body', 'consequent']);
const SKIPPED = new Set(['loc', 'extra', 'leadingComments', 'trailingComments', 'innerComments']);

// Adds the recording calls to `text`, the code of the file `path`, for the statements that start
// on one of the `lines` ([first, last] ranges). Gives back the new text, with the same lines, or
// `text` as it was when no statement starts on a changed line. Throws when the file does not
// parse.
export function addCapture(text, path, lines) {
  const ast = parse(text, { sourceType: 'unambiguous', allowReturnOutsideFunction: true, allowHashBang: true, errorRecovery: false, plugins: ['jsx'] });
  const changed = (line) => lines.some(([first, last]) => line >= first && line <= last);
  const sites = new Map();
  const walk = (node, ancestors, slot) => {
    if (!node || typeof node.type !== 'string') return;
    const line = node.loc.start.line;
    if (STATEMENT.test(node.type) && changed(line) && !sites.has(line) && !isPartOfStatement(node, slot)) {
      const parent = ancestors.at(-1);
      const place = FUNCTIONS.has(parent?.type) ? 'start' : LISTS.has(slot) && Array.isArray(parent?.[slot]) ? 'before' : 'wrap';
      sites.set(line, { node, place, names: namesInScope(ancestors) });
    }
    const inner = [...ancestors, node];
    for (const [key, value] of Object.entries(node)) {
      if (SKIPPED.has(key)) continue;
      if (Array.isArray(value)) for (const child of value) walk(child, inner, key);
      else if (value && typeof value === 'object' && typeof value.type === 'string') walk(value, inner, key);
    }
  };
  walk(ast.program, [], null);
  if (sites.size === 0) return text;

  const edits = [];
  for (const [line, { node, place, names }] of sites) {
    const read = names.filter((name) => !name.startsWith('__exhibit'));
    const call = `${RECORDER}.r(${JSON.stringify(path)}, ${line}, ${JSON.stringify(read)}, [${read.map((name) => `() => ${name}`).join(', ')}]);`;
    if (place === 'before') {
      edits.push({ at: node.start, text: `${call} `, span: Infinity, open: true });
    } else if (place === 'start') {
      const directives = node.directives ?? [];
      edits.push({ at: directives.length > 0 ? directives.at(-1).end : node.start + 1, text: ` ${call} `, span: Infinity, open: true });
    } else {
      edits.push({ at: node.start, text: `{ ${call} `, span: node.end - node.start, open: true });
      edits.push({ at: node.end, text: ' }', span: node.end - node.start, open: false });
    }
  }
  edits.push({ at: preludeAt(text, ast), text: prelude(), span: Infinity, open: true });
  return applyEdits(text, edits);
}

// A declaration that is part of another statement, such as the `let` in `for (let i = 0; ...)` or
// the `const` after `export`, gets no call of its own. Its statement gets the call.
function isPartOfStatement(node, slot) {
  return slot === 'init' || slot === 'left' || slot === 'declaration';
}

// The names in scope at a statement, from the innermost scope out, each name once: the
// parameters and `var`s of each function around it, the declarations of each block, loop and
// `catch` around it, and the declarations and imports of the file.
function namesInScope(ancestors) {
  const names = [];
  const add = (name) => {
    if (!names.includes(name)) names.push(name);
  };
  for (const node of [...ancestors].reverse()) {
    if (FUNCTIONS.has(node.type)) {
      if (node.type === 'FunctionExpression' && node.id) add(node.id.name);
      for (const param of node.params) for (const name of patternNames(param)) add(name);
      for (const name of hoisted(node.body)) add(name);
    } else if (node.type === 'BlockStatement' || node.type === 'StaticBlock') {
      for (const statement of node.body) for (const name of declared(statement)) add(name);
    } else if (node.type === 'SwitchStatement') {
      for (const item of node.cases) for (const statement of item.consequent) for (const name of declared(statement)) add(name);
    } else if (node.type === 'ForStatement' || node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
      const head = node.init ?? node.left;
      if (head?.type === 'VariableDeclaration') for (const name of declared(head)) add(name);
    } else if (node.type === 'CatchClause' && node.param) {
      for (const name of patternNames(node.param)) add(name);
    } else if (node.type === 'Program') {
      for (const statement of node.body) for (const name of declared(statement)) add(name);
      for (const name of hoisted(node)) add(name);
    }
  }
  return names;
}

// The names that one statement declares in its own block: variables, functions, classes and
// imports, also after `export`.
function declared(statement) {
  switch (statement.type) {
    case 'VariableDeclaration': return statement.declarations.flatMap((item) => patternNames(item.id));
    case 'FunctionDeclaration':
    case 'ClassDeclaration': return statement.id ? [statement.id.name] : [];
    case 'ImportDeclaration': return statement.specifiers.map((item) => item.local.name);
    case 'ExportNamedDeclaration':
    case 'ExportDefaultDeclaration': return statement.declaration ? declared(statement.declaration) : [];
    default: return [];
  }
}

// The `var` names of a function body or a file, in nested blocks too, but not in nested functions.
function hoisted(body) {
  const names = [];
  const walk = (node) => {
    if (!node || typeof node.type !== 'string' || FUNCTIONS.has(node.type)) return;
    if (node.type === 'VariableDeclaration' && node.kind === 'var') names.push(...declared(node));
    for (const [key, value] of Object.entries(node)) {
      if (SKIPPED.has(key)) continue;
      if (Array.isArray(value)) for (const child of value) walk(child);
      else if (value && typeof value === 'object' && typeof value.type === 'string') walk(value);
    }
  };
  walk(body);
  return names;
}

// The names that a parameter or a declaration's target binds, as `a`, `b` and `c` in
// `{ a, b: [b], ...c }`.
function patternNames(node) {
  if (!node) return [];
  switch (node.type) {
    case 'Identifier': return [node.name];
    case 'AssignmentPattern': return patternNames(node.left);
    case 'RestElement': return patternNames(node.argument);
    case 'ArrayPattern': return node.elements.flatMap(patternNames);
    case 'ObjectPattern': return node.properties.flatMap((property) => patternNames(property.type === 'RestElement' ? property : property.value));
    default: return [];
  }
}

// The recorder, as code that goes at the top of each file with recording calls. All such files in
// one process share one recorder on globalThis. It must not change line numbers, so it is one
// line. A string longer than 200 characters, and fields past the first 50 of an object, are left
// out: they say little and make the record big.
function prelude() {
  return `var ${RECORDER} = globalThis.${RECORDER} ??= (() => { const out = globalThis.process?.env?.EXHIBIT_TWIN_OUT; const max = Number(globalThis.process?.env?.EXHIBIT_TWIN_MAX_HITS ?? 200); const seen = new Map(); const plain = (v) => (typeof v === 'number' || (typeof v === 'string' && v.length <= 200)) ? v : undefined; if (out) { const fs = globalThis.process.getBuiltinModule('node:fs'); globalThis.process.on('exit', () => fs.writeFileSync(out, JSON.stringify([...seen.values()]))); } return { r: (file, line, names, reads) => { const key = file + '\\n' + line; if (!seen.has(key)) seen.set(key, { file, line, samples: [] }); const entry = seen.get(key); if (entry.samples.length >= max) return; const values = {}; names.forEach((name, i) => { let v; try { v = reads[i](); } catch { return; } const own = plain(v); if (own !== undefined) { values[name] = own; return; } if (v === null || typeof v !== 'object') return; let fields; try { fields = Object.getOwnPropertyNames(v).slice(0, 50); } catch { return; } for (const field of fields) { if (field === 'length') continue; let d; try { d = Object.getOwnPropertyDescriptor(v, field); } catch { continue; } const inner = d && 'value' in d ? plain(d.value) : undefined; if (inner !== undefined) values[/^\\d+$/.test(field) ? name + '[' + field + ']' : name + '.' + field] = inner; } }); entry.samples.push(values); } }; })();`;
}
