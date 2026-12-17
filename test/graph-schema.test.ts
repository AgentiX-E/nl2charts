/**
 * The released schema, read as the vocabulary the generator is allowed to use.
 *
 * The alternative — inferring the schema from the graph archive — loses exactly the information a
 * prompt needs: a property whose every value is null has no type to infer, and the archive's
 * `description: null` would be indistinguishable from a column that does not exist.
 */
import { describe, expect, it } from 'vitest';
import { graphSchemaOfBench, parseCypherBenchSchema } from '../eval/graph/schema.js';

const release = {
  name: 'nba',
  entities: [
    { label: 'Player', description: null, properties: { height_cm: 'float', date_of_birth: 'date', nicknames: 'list[str]', teams: 'list[int]' } },
    { label: 'Team', description: null, properties: { inception_year: 'int', owners: 'list[str]' } },
    { label: 'Venue', description: null, properties: {} },
  ],
  relations: [
    { label: 'playsFor', subj_label: 'Player', obj_label: 'Team', properties: { start_year: 'int' } },
    { label: 'playsPosition', subj_label: 'Player', obj_label: 'Venue', properties: {} },
  ],
};

describe('parseCypherBenchSchema — the refusals', () => {
  it('refuses a type the mapping has never seen, naming the column', () => {
    const broken = {
      ...release,
      entities: [{ label: 'Player', properties: { draft: 'geography' } }],
      relations: [],
    };
    expect(() => parseCypherBenchSchema(JSON.stringify(broken))).toThrow(/Player\.draft.*geography/);
  });

  it('refuses a label declared twice', () => {
    expect(() => parseCypherBenchSchema(JSON.stringify({
      ...release,
      entities: [...release.entities, { label: 'Player', properties: {} }],
    }))).toThrow(/Player/);
  });

  it('refuses a relation whose ends were never declared', () => {
    expect(() => parseCypherBenchSchema(JSON.stringify({
      ...release,
      relations: [{ label: 'playsFor', subj_label: 'Ghost', obj_label: 'Team', properties: {} }],
    }))).toThrow(/Ghost/);
  });

  it('refuses a document that is not JSON, or has no entities list', () => {
    expect(() => parseCypherBenchSchema('{')).toThrow(/JSON/);
    expect(() => parseCypherBenchSchema('{"name":"nba"}')).toThrow(/entities/);
  });
});

describe('graphSchemaOfBench — the vocabulary', () => {
  const schema = graphSchemaOfBench(parseCypherBenchSchema(JSON.stringify(release)));

  it('names every label, including the one with no properties', () => {
    expect(schema.labels).toEqual(['Player', 'Team', 'Venue']);
    expect(schema.relationshipTypes).toEqual(['playsFor', 'playsPosition']);
  });

  it('marks a column numeric only when every spelling of it is a number', () => {
    const numeric = Object.fromEntries(schema.properties.map((property) => [property.name, property.numeric]));
    expect(numeric.height_cm).toBe(true);
    expect(numeric.inception_year).toBe(true);
    expect(numeric.date_of_birth).toBe(false);
    expect(numeric.nicknames).toBe(false);
    expect(numeric.teams).toBe(false);
    expect(numeric.owners).toBe(false);
  });

  it('keeps the date column a date, because the store holds it as a string and the type is the only signal', () => {
    const byName = Object.fromEntries(schema.properties.map((property) => [property.name, property.date]));
    expect(byName.date_of_birth).toBe(true);
    // Presence is the fact, like `list`: an ordinary column carries nothing rather than `false`.
    expect(byName.height_cm).toBeUndefined();
    expect(byName.name).toBeUndefined();
    const mixed = parseCypherBenchSchema(JSON.stringify({
      name: 'mixed',
      entities: [
        { label: 'A', properties: { when: 'date' } },
        { label: 'B', properties: { when: 'str' } },
      ],
      relations: [],
    }));
    expect(graphSchemaOfBench(mixed).properties.find((property) => property.name === 'when')?.date).toBeUndefined();
  });

  it('keeps each column scoped to the labels that declare it', () => {
    const byName = Object.fromEntries(schema.properties.map((property) => [property.name, property.labels]));
    expect(byName.height_cm).toEqual(['Player']);
    expect(byName.inception_year).toEqual(['Team']);
  });

  it('carries the element kind of a list column, because `STRING` is the wrong type for it', () => {
    // The release spells five element types and the loader writes four of them; what a prompt needs
    // is which one the table has, because `owners STRING` is what taught a model to write
    // `owners CONTAINS 'Joe Lacob'` — a predicate the engine answers with no rows and no error.
    const byName = Object.fromEntries(schema.properties.map((property) => [property.name, property.list]));
    expect(byName.nicknames).toBe('string');
    expect(byName.teams).toBe('number');
    expect(byName.owners).toBe('string');
    expect(byName.aliases).toBe('string');
    // A scalar column declares no element kind at all: absent is the fact this rule reads, so a
    // `false` or an empty string here would be a column a rewrite could mistake for a list.
    expect(byName.height_cm).toBeUndefined();
    expect(byName.name).toBeUndefined();
  });

  it('refuses to call a column a list when one label that declares it does not', () => {
    // The merge is an intersection. `tags` is a list of strings on `Player` and a string on `Team`,
    // and a rewrite told "some label says list" would turn `x.tags CONTAINS 'k'` — correct on `Team`
    // — into `'k' IN x.tags`, which the binder rejects on a string column.
    const mixed = parseCypherBenchSchema(JSON.stringify({
      name: 'mixed',
      entities: [
        { label: 'Player', properties: { tags: 'list[str]', scores: 'list[int]' } },
        { label: 'Team', properties: { tags: 'str', scores: 'list[float]' } },
      ],
      relations: [],
    }));
    const properties = graphSchemaOfBench(mixed).properties;
    expect(properties.find((property) => property.name === 'tags')?.list).toBeUndefined();
    // Two numeric lists are the same kind, so they survive the merge.
    expect(properties.find((property) => property.name === 'scores')?.list).toBe('number');
  });

  it('keeps a list a list after a scalar declaration has been seen, and names booleans', () => {
    // Order must not matter: `flags` is declared list, then scalar, then list, and the scalar in the
    // middle is enough — the absence is sticky, because a reader that recovered it at the third
    // declaration would decide a column's type from whichever label happened to be last.
    const mixed = parseCypherBenchSchema(JSON.stringify({
      name: 'mixed',
      entities: [
        { label: 'A', properties: { flags: 'list[bool]', maybe: 'list[str]' } },
        { label: 'B', properties: { maybe: 'str' } },
        { label: 'C', properties: { maybe: 'list[str]' } },
      ],
      relations: [],
    }));
    const properties = graphSchemaOfBench(mixed).properties;
    expect(properties.find((property) => property.name === 'flags')?.list).toBe('boolean');
    expect(properties.find((property) => property.name === 'maybe')?.list).toBeUndefined();
  });

  it('states where each relationship type runs, because a prompt that guesses is a wrong prompt', () => {
    expect(schema.relationshipEnds).toEqual([
      { type: 'playsFor', from: 'Player', to: 'Team' },
      { type: 'playsPosition', from: 'Player', to: 'Venue' },
    ]);
  });

  it('declares the archive\'s three hoisted fields on every label, because gold queries bind to them', () => {
    // The release's schema JSON does not mention `name`, yet `{name: 'Sacramento Kings'}` is how every
    // question names a team. A vocabulary without it left the generator `id` — a UUID — as the only
    // column to match a constant against.
    for (const name of ['name', 'description', 'aliases']) {
      expect(schema.properties.find((property) => property.name === name)?.labels).toEqual(['Player', 'Team', 'Venue']);
    }
    expect(schema.properties.find((property) => property.name === 'aliases')?.numeric).toBe(false);
  });

  it('keeps the loader key out of the vocabulary, so no prompt can bind a name to it', () => {
    expect(schema.properties.some((property) => property.name === 'id')).toBe(false);
    expect(schema.identifierProperties).toBeUndefined();
  });
});

describe('parseCypherBenchSchema — the malformed shapes', () => {
  it('refuses an entity that is not an object, and one with no label', () => {
    expect(() => parseCypherBenchSchema(JSON.stringify({ entities: [42] }))).toThrow(/entities\[0\] must be an object/);
    expect(() => parseCypherBenchSchema(JSON.stringify({ entities: [{ properties: {} }] }))).toThrow(/label must be a non-empty string/);
  });

  it('refuses properties that are a list rather than a map', () => {
    expect(() => parseCypherBenchSchema(JSON.stringify({ entities: [{ label: 'Player', properties: [] }] })))
      .toThrow(/Player\.properties must be an object/);
  });

  it('accepts a null property map, which is how an entity with no columns is written', () => {
    const schema = parseCypherBenchSchema(JSON.stringify({ name: '', entities: [{ label: 'Venue', properties: null }], relations: [] }));
    expect(schema.entities[0]?.properties).toEqual({});
    // An unnamed release is still nameable: the schema's name is for the prompt, not the score.
    expect(schema.name).toBe('cypherbench');
  });

  it('refuses a relation with no label, and a relations field that is not a list', () => {
    const base = { entities: [{ label: 'Player' }] };
    expect(() => parseCypherBenchSchema(JSON.stringify({ ...base, relations: [{ subj_label: 'Player', obj_label: 'Player' }] })))
      .toThrow(/label must be a non-empty string/);
    expect(() => parseCypherBenchSchema(JSON.stringify({ ...base, relations: {} }))).toThrow(/relations must be a list/);
  });

  it('omits relationship ends when the release declares no relations', () => {
    const schema = graphSchemaOfBench(parseCypherBenchSchema(JSON.stringify({ entities: [{ label: 'Player' }], relations: [] })));
    expect(schema.relationshipEnds).toBeUndefined();
    expect(schema.relationshipTypes).toEqual([]);
  });
});

describe('graphSchemaOfBench — the edge\'s own columns', () => {
  it('carries a relation\'s declared columns into the vocabulary, in the release\'s order', () => {
    // The release declares them; the prompt writes them; without this line the DDL said
    // `playsFor(FROM Player TO Team)` and the questions that scope a season had nothing to constrain.
    const schema = graphSchemaOfBench(parseCypherBenchSchema(JSON.stringify({
      name: 'nba',
      entities: [{ label: 'Player', properties: {} }, { label: 'Team', properties: {} }],
      relations: [
        { label: 'playsFor', subj_label: 'Player', obj_label: 'Team', properties: { start_year: 'int', end_year: 'int', sport_number: 'int' } },
        { label: 'partOfDivision', subj_label: 'Team', obj_label: 'Team', properties: {} },
      ],
    })));
    expect(schema.relationshipProperties).toEqual([
      { type: 'playsFor', name: 'start_year', numeric: true },
      { type: 'playsFor', name: 'end_year', numeric: true },
      { type: 'playsFor', name: 'sport_number', numeric: true },
    ]);
  });

  it('reads a text column as text, because a year written as a string is not a number', () => {
    const schema = graphSchemaOfBench(parseCypherBenchSchema(JSON.stringify({
      entities: [{ label: 'Player', properties: {} }, { label: 'Team', properties: {} }],
      relations: [{ label: 'playsFor', subj_label: 'Player', obj_label: 'Team', properties: { season: 'str', games: 'float' } }],
    })));
    expect(schema.relationshipProperties).toEqual([
      { type: 'playsFor', name: 'season', numeric: false },
      { type: 'playsFor', name: 'games', numeric: true },
    ]);
  });

  it('omits the field rather than declaring an empty list when no relation has columns', () => {
    // "Nothing declared" and "declared to be bare" are two different prompts, and only the first is
    // what this release says.
    const schema = graphSchemaOfBench(parseCypherBenchSchema(JSON.stringify({
      entities: [{ label: 'Player', properties: {} }],
      relations: [{ label: 'knows', subj_label: 'Player', obj_label: 'Player', properties: {} }],
    })));
    expect(schema.relationshipProperties).toBeUndefined();
    expect(schema.relationshipEnds).toEqual([{ type: 'knows', from: 'Player', to: 'Player' }]);
  });
});
