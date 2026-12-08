/**
 * The released schema JSON, read as the vocabulary a generator is allowed to use.
 *
 * Each graph ships `graphs/schemas/<graph>_schema.json`: labels with typed properties, relationship
 * types with the label pair each runs between. That is a better source than the archive itself for
 * one specific reason — a column whose values are all null has no type to infer, so an inferred
 * schema would silently drop it from the prompt and the generator would never be able to use it.
 *
 * The types are the released spellings (`int`, `float`, `str`, `bool`, `date`, `list[...]`). A type
 * outside that set is a refusal rather than a default: treating an unknown spelling as `str` is how
 * a numeric column becomes a string column in a prompt, and the resulting `WHERE n.height > '198'`
 * is a wrong answer nobody attributes to the schema reader.
 */
import type { GraphSchema, RelationshipEnd, RelationshipProperty, SchemaProperty } from '@agentix-e/nl2charts-spec';

/** One declared entity in a released schema. */
export interface BenchEntity {
  readonly label: string;
  readonly properties: Readonly<Record<string, string>>;
}

/** One declared relationship in a released schema. */
export interface BenchRelation {
  readonly label: string;
  readonly subj_label: string;
  readonly obj_label: string;
  readonly properties: Readonly<Record<string, string>>;
}

export interface BenchSchema {
  readonly name: string;
  readonly entities: readonly BenchEntity[];
  readonly relations: readonly BenchRelation[];
}

export class BenchSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BenchSchemaError';
  }
}

const SCALAR = /^(int|float|str|bool|date)$/;
const LIST = /^list\[(int|float|str|bool|date)\]$/;

/** Whether the released spelling of a type is a number. A list of numbers is not a number. */
function isNumeric(type: string): boolean {
  return type === 'int' || type === 'float';
}

function propertiesOf(value: unknown, where: string): Record<string, string> {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new BenchSchemaError(`${where}.properties must be an object`);
  }
  const out: Record<string, string> = {};
  for (const [name, type] of Object.entries(value as Record<string, unknown>)) {
    if (typeof type !== 'string' || (!SCALAR.test(type) && !LIST.test(type))) {
      throw new BenchSchemaError(`${where}.${name} has a type this reader does not know: ${String(type)}`);
    }
    out[name] = type;
  }
  return out;
}

function recordOf(value: unknown, where: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new BenchSchemaError(`${where} must be an object`);
  }
  return value as Record<string, unknown>;
}

/** Parse one released `*_schema.json`. */
export function parseCypherBenchSchema(text: string): BenchSchema {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new BenchSchemaError(`the schema is not JSON: ${(error as Error).message}`);
  }
  const root = recordOf(parsed, 'the schema');
  if (!Array.isArray(root.entities)) throw new BenchSchemaError('the schema has no entities list');

  const seen = new Set<string>();
  const entities: BenchEntity[] = root.entities.map((raw, index) => {
    const item = recordOf(raw, `entities[${index}]`);
    const label = item.label;
    if (typeof label !== 'string' || label === '') {
      throw new BenchSchemaError(`entities[${index}].label must be a non-empty string`);
    }
    if (seen.has(label)) throw new BenchSchemaError(`label ${label} is declared twice`);
    seen.add(label);
    return { label, properties: propertiesOf(item.properties, label) };
  });

  const rawRelations = root.relations ?? [];
  if (!Array.isArray(rawRelations)) throw new BenchSchemaError('relations must be a list when present');
  const relations: BenchRelation[] = rawRelations.map((raw, index) => {
    const item = recordOf(raw, `relations[${index}]`);
    const label = item.label;
    if (typeof label !== 'string' || label === '') {
      throw new BenchSchemaError(`relations[${index}].label must be a non-empty string`);
    }
    for (const side of ['subj_label', 'obj_label'] as const) {
      const value = item[side];
      if (typeof value !== 'string' || !seen.has(value)) {
        throw new BenchSchemaError(`relations[${index}] (${label}) names an undeclared label in ${side}: ${String(value)}`);
      }
    }
    return {
      label,
      subj_label: item.subj_label as string,
      obj_label: item.obj_label as string,
      properties: propertiesOf(item.properties, label),
    };
  });

  const name = typeof root.name === 'string' && root.name !== '' ? root.name : 'cypherbench';
  return { name, entities, relations };
}

/**
 * The three fields every archived entity carries outside its declared properties.
 *
 * `name`, `description` and `aliases` are not in the released `*_schema.json` — yet every gold query
 * binds constants to `name` (`{name: 'Sacramento Kings'}`) and projects it (`RETURN n.name`). They
 * are the archive's own fields, hoisted into columns by the loader, and a vocabulary that omitted
 * them would leave a generator no column to bind a named entity to.
 *
 * Round 314's first reading is what that costs: 151 of 270 questions came back `EMPTY_RESULT`
 * because the only generic column left was `id` — the loader's key, a UUID-shaped string — so every
 * constant was matched against it. `WHERE p.id = 'Robert Reid'` cannot match anything.
 */
const HOISTED: Readonly<Record<string, string>> = { name: 'str', description: 'str', aliases: 'list[str]' };

/**
 * The vocabulary, in the shape the pipeline reads.
 *
 * The loader's key (`id`) is deliberately *not* here. It exists so an edge can be written against
 * the node it points at, and it is not vocabulary: no released question mentions it, no released
 * answer contains it, and a prompt that offered it would invite exactly the binding mistake above.
 */
export function graphSchemaOfBench(schema: BenchSchema): GraphSchema {
  const labels = schema.entities.map((entity) => entity.label);
  const numeric = new Map<string, boolean>();
  const scoped = new Map<string, Set<string>>();
  const note = (name: string, type: string, label: string): void => {
    numeric.set(name, (numeric.get(name) ?? true) && isNumeric(type));
    const set = scoped.get(name) ?? new Set<string>();
    set.add(label);
    scoped.set(name, set);
  };
  for (const entity of schema.entities) {
    for (const [name, type] of Object.entries(entity.properties)) note(name, type, entity.label);
    for (const [name, type] of Object.entries(HOISTED)) note(name, type, entity.label);
  }

  const properties: SchemaProperty[] = [...scoped.entries()].map(([name, set]) => ({
    name,
    numeric: numeric.get(name) ?? false,
    labels: [...set].sort(),
  }));
  properties.sort((left, right) => left.name.localeCompare(right.name));

  const ends = new Map<string, RelationshipEnd>();
  for (const relation of schema.relations) {
    ends.set(`${relation.label}\u0000${relation.subj_label}\u0000${relation.obj_label}`, {
      type: relation.label,
      from: relation.subj_label,
      to: relation.obj_label,
    });
  }

  // The edge's own columns. The released schema declares them (`playsFor` carries `start_year`,
  // `end_year` and `sport_number`), the prompt writes them into `CREATE REL TABLE`, and a reader
  // that dropped them made thirteen of `nba`'s questions unanswerable by construction: the model
  // was never told the edge had a year to constrain.
  const relationshipProperties: RelationshipProperty[] = [];
  for (const relation of schema.relations) {
    for (const [name, type] of Object.entries(relation.properties)) {
      relationshipProperties.push({ type: relation.label, name, numeric: isNumeric(type) });
    }
  }

  return {
    name: schema.name,
    labels,
    relationshipTypes: [...new Set(schema.relations.map((relation) => relation.label))],
    properties,
    ...(ends.size === 0 ? {} : { relationshipEnds: [...ends.values()] }),
    ...(relationshipProperties.length === 0 ? {} : { relationshipProperties }),
  };
}
