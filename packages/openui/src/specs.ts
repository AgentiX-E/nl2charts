/**
 * The component specifications: the single source of truth for what a host must implement.
 *
 * Everything downstream is derived from this table and nothing duplicates it — the system prompt
 * is rendered from it, the host's library is assembled from it, and the numeric-prop check reads
 * it. A second copy of "Nl2Chart takes a queryRef and an alt" is how a prompt starts offering a
 * component the host does not have.
 *
 * `data: true` marks a component that carries a result set. It is also the list the numeric gate
 * uses: a data component may not carry a number, a layout component may (a gap is a gap).
 */
export type PropType = 'string' | 'number' | 'boolean';

export interface ComponentPropSpec {
  readonly name: string;
  readonly type: PropType;
  readonly required: boolean;
  readonly description: string;
}

export interface ComponentSpec {
  readonly name: string;
  readonly summary: string;
  /** Whether the component carries a result set, and therefore may not carry a number. */
  readonly data: boolean;
  readonly props: readonly ComponentPropSpec[];
}

export const COMPONENT_SPECS: readonly ComponentSpec[] = [
  {
    name: 'Nl2Chart',
    summary: 'Draw one chart from an executed query. The mark is chosen by the server, not by the caller.',
    data: true,
    props: [
      { name: 'queryRef', type: 'string', required: true, description: 'Reference to a result set the server holds.' },
      { name: 'alt', type: 'string', required: true, description: 'One sentence describing the chart for a reader who cannot see it.' },
      { name: 'title', type: 'string', required: false, description: 'The heading shown above the chart.' },
    ],
  },
  {
    name: 'Nl2Table',
    summary: 'Show a result set as a table, preserving the query column order.',
    data: true,
    props: [
      { name: 'queryRef', type: 'string', required: true, description: 'Reference to a result set the server holds.' },
      { name: 'alt', type: 'string', required: true, description: 'One sentence describing the table.' },
      { name: 'pageSize', type: 'number', required: false, description: 'Rows per page. Presentation only.' },
    ],
  },
  {
    name: 'MetricCard',
    summary: 'State one number with its label, for a single-row single-column result.',
    data: true,
    props: [
      { name: 'queryRef', type: 'string', required: true, description: 'Reference to a result set the server holds.' },
      { name: 'label', type: 'string', required: true, description: 'What the number counts, in the user\'s words.' },
      { name: 'format', type: 'string', required: false, description: 'Number format, e.g. integer or percent.' },
    ],
  },
  {
    name: 'Narrative',
    summary: 'Explain what the numbers mean. The model may write this; it may not write a value into it.',
    data: true,
    props: [
      { name: 'text', type: 'string', required: true, description: 'The explanation, in prose.' },
    ],
  },
  {
    name: 'Card',
    summary: 'Group components. A layout component, so it may carry numbers such as a gap.',
    data: false,
    props: [
      { name: 'title', type: 'string', required: false, description: 'The card heading.' },
      { name: 'gap', type: 'number', required: false, description: 'Space between children, in pixels.' },
      { name: 'columns', type: 'number', required: false, description: 'Grid columns for the children.' },
    ],
  },
];

/** `Nl2Chart(queryRef: string, alt: string, title?: string)` — the signature a prompt quotes. */
export function signatureOf(spec: ComponentSpec): string {
  const params = spec.props
    .map((prop) => `${prop.name}${prop.required ? '' : '?'}: ${prop.type}`)
    .join(', ');
  return `${spec.name}(${params})`;
}

/** The props a component declares with a numeric type, in declaration order. */
export function numericPropNames(spec: ComponentSpec): readonly string[] {
  return spec.props.filter((prop) => prop.type === 'number').map((prop) => prop.name);
}
