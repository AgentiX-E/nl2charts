/**
 * The AST-level numeric gate.
 *
 * The model's job stops at naming data: it may say *which* query a chart draws and what the
 * chart means, and it may not write a single number into a data-bearing component. A text
 * filter cannot hold that line — `pop(2154)`, `n = 2154; pop(n)` and `[2,1,5,4]` are three
 * spellings of the same violation and a regex catches at most the first two. So the program is
 * parsed with acorn and the *tree* is asked: is there a numeric literal anywhere inside a
 * data-component call, or a bare array of numbers anywhere at all?
 *
 * Two properties are as load-bearing as the refusal itself. It must not fire on a string
 * (`"2154 people"`), on a field name (`r.population`), or on a marker inside a narrative
 * (`"top 3"`) — a gate with false positives gets turned off. And it must fire on the shapes a
 * model actually produces, including the ones that look like a variable: `-5`, `1e6`, `0x10`
 * and `[1,2,3]` are all literals once parsed.
 */
import { parse } from 'acorn';
import { toNl2ChartsError } from '@agentix-e/nl2charts-spec';

/**
 * The components that carry, or point at, a result set.
 *
 * A name outside this list is a layout component: `Card` may carry a gap of 8, because a gap
 * is presentation, while `Nl2Chart` may not carry a value, because a value is data.
 */
export const DATA_COMPONENTS = [
  'Nl2Chart',
  'Nl2Table',
  'MetricCard',
  'Narrative',
  'BarChart',
  'LineChart',
  'PieChart',
  'AreaChart',
  'Series',
] as const;

export type DataComponent = (typeof DATA_COMPONENTS)[number];

/**
 * Whether a component name is data-bearing, and therefore may not carry a numeric literal.
 *
 * The table above is the guard's set. `COMPONENT_SPECS` is the host contract, and a package test
 * asserts that every spec marked `data: true` is in this list and that the only names outside the
 * specs are the five legacy chart names kept for backward compatibility — so a new data component
 * cannot be unguarded without failing the build.
 */
export function isDataComponent(name: string): boolean {
  return (DATA_COMPONENTS as readonly string[]).includes(name);
}

export interface DataLiteralFinding {
  /** What was found: a number inside a data component, or a bare array of numbers. */
  readonly kind: 'numeric-literal' | 'numeric-array';
  /** The component whose arguments carried it, or `array` for a bare literal array. */
  readonly component: string;
  readonly line: number;
  readonly column: number;
  /** The source text of the value, so the repair can quote it back. */
  readonly text: string;
}

interface AstNode {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly [key: string]: unknown;
}

function nodeAt(value: unknown): AstNode | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const record = value as Record<string, unknown>;
  return typeof record['type'] === 'string' ? (record as unknown as AstNode) : undefined;
}

/** Walk every AST node, skipping the position and location records acorn attaches. */
function walk(node: unknown, visit: (node: AstNode) => void): void {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit);
    return;
  }
  const current = nodeAt(node);
  if (current === undefined) return;
  visit(current);
  for (const [key, value] of Object.entries(current)) {
    if (key === 'loc' || key === 'start' || key === 'end' || key === 'type') continue;
    walk(value, visit);
  }
}

function position(node: AstNode): { line: number; column: number } {
  // acorn parses with `locations: true`, so every node carries one; a fallback here would be a
  // branch no program can reach, and a `0` line would be a finding nobody could locate.
  const located = node as unknown as { loc: { start: { line: number; column: number } } };
  return { line: located.loc.start.line, column: located.loc.start.column };
}

/**
 * The component a call names.
 *
 * A member call counts too: `lib.Nl2Chart("q1", 2154)` is the same violation written one dot
 * further out, and a gate that only read bare identifiers would be one import away from useless.
 * A computed property (`lib["Nl2Chart"]`) is deliberately not resolved — it is not how these
 * programs are written, and the string it would resolve is also a string a caller could build at
 * run time, which no static gate can follow.
 */
function calleeName(node: AstNode): string | undefined {
  if (node['type'] !== 'CallExpression') return undefined;
  // A call expression always has a callee and an identifier always has a name, so there is no
  // `undefined` to guard here: a fallback would be a branch no program can reach.
  const callee = nodeAt(node['callee']) as AstNode;
  if (callee['type'] === 'Identifier') return callee['name'] as string;
  if (callee['type'] !== 'MemberExpression') return undefined;
  const property = nodeAt(callee['property']) as AstNode;
  if (property['type'] !== 'Identifier') return undefined;
  return property['name'] as string;
}

function isNumericLiteral(node: AstNode): boolean {
  return node['type'] === 'Literal' && typeof node['value'] === 'number';
}

/** A minus in front of a number is a number: `-5` is one literal, not an operator and a literal. */
function isNumericValue(node: AstNode): boolean {
  if (isNumericLiteral(node)) return true;
  if (node['type'] !== 'UnaryExpression' || node['operator'] !== '-') return false;
  const argument = nodeAt(node['argument']);
  return argument !== undefined && isNumericLiteral(argument);
}

/**
 * Every numeric literal inside a data component, plus every bare array of numbers.
 *
 * Findings are ordered by position and deduplicated: a component nested inside another data
 * component is one violation, not one per ancestor, and a list of findings whose order depends
 * on how the tree happened to be walked is a list that reads differently on two runs.
 */
export function dataLiteralsIn(program: string): readonly DataLiteralFinding[] {
  const findings: DataLiteralFinding[] = [];
  const seen = new Set<string>();
  const record = (finding: DataLiteralFinding): void => {
    const key = `${finding.kind}:${finding.line}:${finding.column}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(finding);
  };

  // Parsed once: two walks over one tree, because a second parse could in principle accept a
  // program the first rejected and the two halves of one gate would then disagree.
  const ast = parseProgram(program);

  walk(ast, (node) => {
    const name = calleeName(node);
    if (name === undefined || !isDataComponent(name)) return;
    walk(node['arguments'] as readonly unknown[], (inner) => {
      if (!isNumericValue(inner)) return;
      record({
        kind: 'numeric-literal',
        component: name,
        ...position(inner),
        text: program.slice(inner.start, inner.end),
      });
    });
  });

  walk(ast, (node) => {
    if (node['type'] !== 'ArrayExpression') return;
    const elements = node['elements'];
    if (!Array.isArray(elements) || elements.length === 0) return;
    const allNumeric = elements.every((element) => {
      const child = nodeAt(element);
      return child !== undefined && isNumericValue(child);
    });
    if (!allNumeric) return;
    record({ kind: 'numeric-array', component: 'array', ...position(node), text: program.slice(node.start, node.end) });
  });

  return findings.sort((left, right) => left.line - right.line || left.column - right.column);
}

function parseProgram(program: string): unknown {
  try {
    return parse(program, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  } catch (error) {
    throw toNl2ChartsError(
      'NL2C_E_INVALID_INPUT',
      `the program is not parseable, so no numeric gate can be applied: ${(error as Error).message}`,
      error,
      { program: program.slice(0, 200) },
    );
  }
}

/**
 * Refuse a program that writes data.
 *
 * Throws `NL2C_E_GUARD_REJECTED` with the findings as details, because a caller that catches
 * this has to be able to say *where* — a bare "invalid program" tells a model nothing it can
 * act on. `dataLiteralsIn` is the same walk without the throw, for a host that would rather
 * render a warning than refuse.
 */
export function assertNoDataLiterals(program: string): void {
  const findings = dataLiteralsIn(program);
  if (findings.length === 0) return;
  const first = findings[0] as DataLiteralFinding;
  throw toNl2ChartsError(
    'NL2C_E_GUARD_REJECTED',
    `the program writes data: ${findings.length} finding(s), first at line ${first.line} in ${first.component} (${first.text})`,
    undefined,
    { findings },
  );
}
