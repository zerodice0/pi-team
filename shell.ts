// A display/classification lexer, not a shell evaluator. Keep quoting intact so a semicolon
// in a commit message or a quoted test filter does not become a separate command.
export function shellStatements(script: string) {
  const statements: { text: string; after: string }[] = [];
  let start = 0;
  let quote = '';
  const emit = (end: number, after: string) => {
    const text = script.slice(start, end).trim();
    if (text) statements.push({ text, after });
  };
  for (let i = 0; i < script.length; i++) {
    const c = script[i];
    if (c === '\\' && quote !== "'") { i++; continue; }
    if (quote) { if (c === quote) quote = ''; continue; }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '#' && (i === start || /[\s;&|]/.test(script[i - 1]))) {
      const newline = script.indexOf('\n', i);
      emit(i, '\n');
      if (newline < 0) return statements;
      i = newline; start = i + 1;
    } else if (';\n&|'.includes(c) && !(c === '&' && /[<>]/.test(script[i - 1] ?? ''))) {
      const after = (c === '&' || c === '|') && script[i + 1] === c ? c + c : c;
      emit(i, after);
      i += after.length - 1;
      start = i + 1;
    }
  }
  emit(script.length, '');
  return statements;
}

export function shellWords(statement: string) {
  return [...statement.matchAll(/(?:'[^']*'|"(?:\\[\s\S]|[^"\\])*"|\\[\s\S]|[^\s'"\\])+/g)]
    .map(m => ({ raw: m[0], value: m[0].replace(/^(['"])([\s\S]*)\1$/, '$2'), index: m.index! }));
}

// Find the actual program after simple environment assignments and common wrappers.
export function commandStart(words: ReturnType<typeof shellWords>) {
  let at = 0;
  for (;;) {
    const word = words[at]?.value;
    if (!word) return at;
    if (/^[A-Za-z_]\w*\+?=/.test(word) || ['command', 'time', '--'].includes(word)) { at++; continue; }
    if (word.split('/').pop() === 'env') {
      at++;
      while (words[at]?.value.startsWith('-')) {
        const flag = words[at++].value;
        if (flag === '--') break;
        if (flag === '-u' || flag === '--unset' || flag === '-C' || flag === '--chdir') at++;
        else if (!['-i', '--ignore-environment'].includes(flag) && !/^--(?:unset|chdir)=/.test(flag)) return at - 1;
      }
      continue;
    }
    return at;
  }
}
