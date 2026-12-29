/**
 * Row-level expressions for derived dimensions.
 *
 * A derived dimension is a closed expression over the columns of its table: a
 * bucketing `case`, a concatenated label or an arithmetic value. The grammar is
 * deliberately small — columns, numeric and string literals, `+ - * /`, `||`,
 * parentheses and a `case when <column> <op> <literal> then <expr> ... else
 * <expr> end` — because the expression is embedded in generated SQL. Anything
 * outside it is refused when the model is read, never silently approximated.
 */
export type DimensionComparisonOp = '=' | '<>' | '>' | '>=' | '<' | '<=';

export interface DimensionBranch {
  readonly column: string;
  readonly op: DimensionComparisonOp;
  readonly value: number | string;
  readonly result: DimensionExpr;
}

export type DimensionExpr =
  | { readonly type: 'column'; readonly column: string }
  | { readonly type: 'number'; readonly value: number }
  | { readonly type: 'text'; readonly value: string }
  | {
      readonly type: 'binary';
      readonly op: '+' | '-' | '*' | '/' | '||';
      readonly left: DimensionExpr;
      readonly right: DimensionExpr;
    }
  | { readonly type: 'case'; readonly branches: readonly DimensionBranch[]; readonly otherwise: DimensionExpr };

type Token =
  | { readonly kind: 'name'; readonly value: string }
  | { readonly kind: 'number'; readonly value: string }
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'op'; readonly value: string }
  | { readonly kind: 'paren'; readonly value: string };

const KEYWORDS = new Set(['case', 'when', 'then', 'else', 'end']);
const COMPARISONS = new Set<string>(['=', '<>', '>=', '<=', '>', '<']);
const TWO_CHAR_OPERATORS = new Set(['||', '>=', '<=', '!=', '<>']);
const ONE_CHAR_OPERATORS = new Set(['=', '>', '<', '+', '-', '*', '/']);

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < text.length) {
    const char = text.charAt(index);
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === "'") {
      let value = '';
      index += 1;
      let closed = false;
      while (index < text.length) {
        const current = text.charAt(index);
        if (current === "'") {
          if (text.charAt(index + 1) === "'") {
            value += "'";
            index += 2;
            continue;
          }
          index += 1;
          closed = true;
          break;
        }
        value += current;
        index += 1;
      }
      if (!closed) throw new Error('unterminated string literal');
      tokens.push({ kind: 'text', value });
      continue;
    }
    if (/[0-9]/.test(char)) {
      let end = index;
      while (end < text.length && /[0-9.]/.test(text.charAt(end))) end += 1;
      const raw = text.slice(index, end);
      if (!/^\d+(\.\d+)?$/.test(raw)) throw new Error(`bad number ${raw}`);
      tokens.push({ kind: 'number', value: raw });
      index = end;
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      let end = index;
      while (end < text.length && /[A-Za-z0-9_]/.test(text.charAt(end))) end += 1;
      tokens.push({ kind: 'name', value: text.slice(index, end) });
      index = end;
      continue;
    }
    const pair = text.slice(index, index + 2);
    if (TWO_CHAR_OPERATORS.has(pair)) {
      tokens.push({ kind: 'op', value: pair });
      index += 2;
      continue;
    }
    if (ONE_CHAR_OPERATORS.has(char)) {
      tokens.push({ kind: 'op', value: char });
      index += 1;
      continue;
    }
    if (char === '(' || char === ')') {
      tokens.push({ kind: 'paren', value: char });
      index += 1;
      continue;
    }
    throw new Error(`unexpected character ${char}`);
  }
  return tokens;
}

/**
 * Parse a dimension expression into an AST. Every rejection carries a message
 * naming the offending token, because a model author needs to fix the text.
 */
export function parseDimensionExpr(text: string): DimensionExpr {
  const tokens = tokenize(text);
  let position = 0;

  const peek = (): Token | undefined => tokens[position];
  const next = (): Token => {
    const token = tokens[position];
    if (token === undefined) throw new Error('unexpected end of expression');
    position += 1;
    return token;
  };
  const isKeyword = (token: Token | undefined, word: string): boolean =>
    token !== undefined && token.kind === 'name' && token.value.toLowerCase() === word;

  function parseLiteral(): number | string {
    const token = next();
    if (token.kind === 'text') return token.value;
    if (token.kind === 'number') return Number(token.value);
    if (token.kind === 'op' && token.value === '-') {
      const number = next();
      if (number.kind !== 'number') throw new Error('unary minus must precede a number');
      return -Number(number.value);
    }
    throw new Error(`expected a literal, got ${token.value}`);
  }

  function parseCase(): DimensionExpr {
    const branches: DimensionBranch[] = [];
    while (isKeyword(peek(), 'when')) {
      position += 1;
      const column = next();
      if (column.kind !== 'name' || KEYWORDS.has(column.value.toLowerCase())) {
        throw new Error('case condition must start with a column');
      }
      const operator = next();
      if (operator.kind !== 'op') throw new Error('case condition needs a comparison operator');
      const op = operator.value === '!=' ? '<>' : operator.value;
      if (!COMPARISONS.has(op)) throw new Error(`unknown comparison operator ${operator.value}`);
      const value = parseLiteral();
      if (!isKeyword(next(), 'then')) throw new Error('case condition needs then');
      branches.push({ column: column.value, op: op as DimensionComparisonOp, value, result: parseConcat() });
    }
    if (branches.length === 0) throw new Error('case needs at least one when branch');
    if (!isKeyword(next(), 'else')) throw new Error('case needs an else branch');
    const otherwise = parseConcat();
    if (!isKeyword(next(), 'end')) throw new Error('case needs end');
    return { type: 'case', branches, otherwise };
  }

  function parsePrimary(): DimensionExpr {
    const token = next();
    if (token.kind === 'number') return { type: 'number', value: Number(token.value) };
    if (token.kind === 'text') return { type: 'text', value: token.value };
    if (token.kind === 'name') {
      const word = token.value.toLowerCase();
      if (word === 'case') return parseCase();
      if (KEYWORDS.has(word)) throw new Error(`unexpected keyword ${token.value}`);
      return { type: 'column', column: token.value };
    }
    if (token.kind === 'paren' && token.value === '(') {
      const inner = parseConcat();
      const close = next();
      if (close.kind !== 'paren' || close.value !== ')') throw new Error('missing closing parenthesis');
      return inner;
    }
    throw new Error(`unexpected token ${token.value}`);
  }

  function parseProduct(): DimensionExpr {
    let left = parsePrimary();
    while (peek()?.kind === 'op' && (peek()?.value === '*' || peek()?.value === '/')) {
      const op = next().value as '*' | '/';
      left = { type: 'binary', op, left, right: parsePrimary() };
    }
    return left;
  }

  function parseSum(): DimensionExpr {
    let left = parseProduct();
    while (peek()?.kind === 'op' && (peek()?.value === '+' || peek()?.value === '-')) {
      const op = next().value as '+' | '-';
      left = { type: 'binary', op, left, right: parseProduct() };
    }
    return left;
  }

  function parseConcat(): DimensionExpr {
    let left = parseSum();
    while (peek()?.kind === 'op' && peek()?.value === '||') {
      const op = next().value as '||';
      left = { type: 'binary', op, left, right: parseSum() };
    }
    return left;
  }

  const ast = parseConcat();
  if (position !== tokens.length) throw new Error('trailing tokens');
  return ast;
}

/** Columns an expression reads, in order of first appearance and without duplicates. */
export function dimensionExprRefs(ast: DimensionExpr): string[] {
  const seen: string[] = [];
  const add = (column: string): void => {
    if (!seen.includes(column)) seen.push(column);
  };
  const walk = (node: DimensionExpr): void => {
    switch (node.type) {
      case 'column':
        add(node.column);
        return;
      case 'binary':
        walk(node.left);
        walk(node.right);
        return;
      case 'case':
        for (const branch of node.branches) {
          add(branch.column);
          walk(branch.result);
        }
        walk(node.otherwise);
        return;
      case 'number':
      case 'text':
        return;
    }
  };
  walk(ast);
  return seen;
}

function literalSql(value: number | string): string {
  return typeof value === 'string' ? `'${value.replace(/'/g, "''")}'` : String(value);
}

/**
 * Render a dimension expression to SQL. `renderColumn` spells a column for the
 * relation the expression will be evaluated on — quoted and possibly prefixed
 * by the planner, table-qualified in the guide.
 */
export function renderDimensionExpr(ast: DimensionExpr, renderColumn: (column: string) => string): string {
  switch (ast.type) {
    case 'column':
      return renderColumn(ast.column);
    case 'number':
      return String(ast.value);
    case 'text':
      return literalSql(ast.value);
    case 'binary': {
      const left = renderDimensionExpr(ast.left, renderColumn);
      const right = renderDimensionExpr(ast.right, renderColumn);
      if (ast.op === '||') return `(${left} || ${right})`;
      if (ast.op === '/') return `(${left} / nullif(${right}, 0))`;
      return `(${left} ${ast.op} ${right})`;
    }
    case 'case': {
      const branches = ast.branches.map(
        (branch) =>
          `WHEN ${renderColumn(branch.column)} ${branch.op} ${literalSql(branch.value)} THEN ${renderDimensionExpr(branch.result, renderColumn)}`,
      );
      return `CASE ${branches.join(' ')} ELSE ${renderDimensionExpr(ast.otherwise, renderColumn)} END`;
    }
  }
}
