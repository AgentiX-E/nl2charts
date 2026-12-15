/**
 * The archive reader, tested on the shapes that make a byte scanner wrong.
 *
 * The property that matters — a 695 MB file that `readFileSync(path, 'utf8')` cannot return — cannot
 * be a unit test, because building the file would cost more memory than the suite is allowed. What a
 * test can pin is the scanning: strings that contain the structural characters, keys that appear
 * inside values, truncation, and an element that is not an object. Each of those is a way to produce a
 * *smaller graph* that loads and answers differently, which is the failure that produces a number.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArchiveError, archiveOf, countArchive, readArchive, scanArchive } from '../eval/graph/archive.js';

const ARCHIVE = {
  schema: { name: 'nba' },
  entities: [
    { eid: 'Player#1', label: 'Player', name: 'Robert Reid', description: 'a forward', properties: { height_cm: 208 } },
    { eid: 'Team#1', label: 'Team', name: 'Houston Rockets', aliases: [], properties: {} },
  ],
  relations: [
    { rid: 'r1', label: 'playsFor', subj_id: 'Player#1', obj_id: 'Team#1', properties: { start_year: 1982 } },
  ],
};

const bytes = (value: unknown): Buffer => Buffer.from(JSON.stringify(value), 'utf8');

describe('archiveOf — the same objects JSON.parse produced, read as bytes', () => {
  it('reads both arrays out of one object', () => {
    const kg = archiveOf(bytes(ARCHIVE));
    expect(kg.entities).toHaveLength(2);
    expect(kg.entities[0]).toEqual(ARCHIVE.entities[0]);
    expect(kg.relations).toEqual(ARCHIVE.relations);
  });

  it('returns exactly what JSON.parse returns for both arrays', () => {
    // The whole point: a faster reader that returns different objects is a different instrument.
    const parsed = JSON.parse(bytes(ARCHIVE).toString('utf8')) as typeof ARCHIVE;
    const kg = archiveOf(bytes(ARCHIVE));
    expect(kg.entities).toEqual(parsed.entities);
    expect(kg.relations).toEqual(parsed.relations);
  });

  it('is not fooled by structural characters inside a string', () => {
    const tricky = {
      entities: [
        { eid: 'A', label: 'Thing', name: 'a ] } , "quote" \\ backslash', description: 'contains "entities" and ] and }' },
      ],
      relations: [],
    };
    const kg = archiveOf(bytes(tricky));
    expect(kg.entities).toHaveLength(1);
    expect(kg.entities[0]?.name).toBe('a ] } , "quote" \\ backslash');
    expect(kg.entities[0]?.description).toBe('contains "entities" and ] and }');
  });

  it('reads the root object\'s arrays, not a schema nested inside it', () => {
    // `politics` ships `schema.entities` before the data. A first-match search reads those six
    // declarations as the graph, loads a six-node store, and reports 0% on 401 questions.
    const withSchema = Buffer.from(JSON.stringify({
      schema: { entities: [{ label: 'Politician', properties: { name: 'str' } }], relations: [{ label: 'x' }] },
      entities: [{ eid: 'A', label: 'Politician', name: 'Ada' }],
      relations: [],
    }), 'utf8');
    const kg = archiveOf(withSchema);
    expect(kg.entities).toEqual([{ eid: 'A', label: 'Politician', name: 'Ada' }]);
    expect(kg.relations).toEqual([]);
  });

  it('ignores the key when it appears inside a string value', () => {
    const tricky = Buffer.from(JSON.stringify({
      note: 'the "entities" array follows',
      entities: [{ eid: 'A', label: 'Thing' }],
      relations: [],
    }), 'utf8');
    expect(archiveOf(tricky).entities).toHaveLength(1);
  });

  it('reads an empty array as empty rather than as a missing key', () => {
    expect(archiveOf(bytes({ entities: [], relations: [] }))).toEqual({ entities: [], relations: [] });
  });

  it('handles a multi-byte value, because the scan is over bytes and the parse is over characters', () => {
    const kg = archiveOf(bytes({ entities: [{ eid: 'A', label: 'Thing', name: "L'Équipe — 中文" }], relations: [] }));
    expect(kg.entities[0]?.name).toBe("L'Équipe — 中文");
  });

  it('refuses an archive with no entities key, because an empty graph measures 0% and looks like a model failure', () => {
    expect(() => archiveOf(bytes({ relations: [] }))).toThrow(/no "entities" key/);
  });

  it('refuses a key that is not followed by an array', () => {
    expect(() => archiveOf(Buffer.from('{"entities": null, "relations": []}', 'utf8'))).toThrow(
      /expected an array after the key/,
    );
  });

  it('refuses a file cut inside an element, which would otherwise load a smaller graph', () => {
    const full = bytes(ARCHIVE).toString('utf8');
    const cut = Buffer.from(full.slice(0, full.indexOf('"description"')), 'utf8');
    expect(() => archiveOf(cut)).toThrow(/never closes/);
  });

  it('refuses an array whose last element closes but whose bracket does not', () => {
    const full = bytes(ARCHIVE).toString('utf8');
    // Up to the closing brace of the last element, without the bracket that would end the array.
    const cut = Buffer.from(full.slice(0, full.indexOf(']}')), 'utf8');
    expect(() => archiveOf(cut)).toThrow(/no closing bracket/);
  });

  it('refuses an element that is not an object, naming the byte', () => {
    expect(() => archiveOf(Buffer.from('{"entities": [1, 2], "relations": []}', 'utf8'))).toThrow(
      /expected an object in "entities" at byte \d+, found 1/,
    );
    expect(() => archiveOf(Buffer.from('{"entities": [null], "relations": []}', 'utf8'))).toThrow(
      /expected an object in "entities"/,
    );
  });

  it('names the byte offset in every refusal, so a broken file can be looked at', () => {
    try {
      archiveOf(Buffer.from('{"entities": [null], "relations": []}', 'utf8'));
      expect.unreachable('the reader accepted a null entity');
    } catch (error) {
      expect(error).toBeInstanceOf(ArchiveError);
      expect((error as Error).message).toMatch(/byte \d+/);
    }
  });
});

describe('scanArchive — one element at a time, no held archive', () => {
  it('delivers entities and relations in archive order', () => {
    const dir = mkdtempSync(join(tmpdir(), 'archive-'));
    const path = join(dir, 'kg.json');
    writeFileSync(path, bytes(ARCHIVE));
    const entities: unknown[] = [];
    const relations: unknown[] = [];
    scanArchive(path, {
      entity: (entity) => entities.push(entity),
      relation: (relation) => relations.push(relation),
    });
    expect(entities).toEqual(ARCHIVE.entities);
    expect(relations).toEqual(ARCHIVE.relations);
  });

  it('accepts a sink that wants only one of the two arrays', () => {
    const dir = mkdtempSync(join(tmpdir(), 'archive-'));
    const path = join(dir, 'kg.json');
    writeFileSync(path, bytes(ARCHIVE));
    const entities: unknown[] = [];
    scanArchive(path, { entity: (entity) => entities.push(entity) });
    expect(entities).toHaveLength(2);
    const relations: unknown[] = [];
    scanArchive(path, { relation: (relation) => relations.push(relation) });
    expect(relations).toEqual(ARCHIVE.relations);
  });
});

describe('readArchive and countArchive — the file on disk', () => {
  it('reads the archive from a path', () => {
    const dir = mkdtempSync(join(tmpdir(), 'archive-'));
    const path = join(dir, 'kg.json');
    writeFileSync(path, bytes(ARCHIVE));
    expect(readArchive(path).relations).toHaveLength(1);
  });

  it('counts both arrays without parsing a single element', () => {
    const dir = mkdtempSync(join(tmpdir(), 'archive-'));
    const path = join(dir, 'kg.json');
    // An element JSON.parse would reject: a count that parses could not return it.
    writeFileSync(path, '{"entities": [{"eid": 1}, {"eid": 2}, {"eid": 3}], "relations": [{"rid": "r"}]}');
    expect(countArchive(path)).toEqual({ entities: 3, relations: 1 });
  });
});
