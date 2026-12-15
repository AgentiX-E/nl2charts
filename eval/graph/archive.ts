/**
 * A released `simplekg` archive, read without ever becoming one string.
 *
 * The archive is one JSON object with two arrays in it, and the largest released graph (`politics`,
 * 694.8 MB) is past the point where `readFileSync(path, 'utf8')` can return at all: V8 refuses a
 * string longer than 2^29 - 24 characters, and the loader died there with
 *
 *     Cannot create a string longer than 0x1fffffe8 characters
 *
 * — after the graph had been fetched and the store started, which is the expensive way to find out.
 *
 * ## What this does instead
 *
 * It reads the file as bytes and finds the elements of the two arrays by scanning for the structural
 * characters `[`, `]`, `{`, `}`, `,` at depth, tracking strings and escapes. Each element is then
 * decoded and parsed on its own, so no single string is ever longer than one entity — a few kilobytes.
 * Scanning bytes rather than characters is safe for a UTF-8 file: every continuation byte has its high
 * bit set, so a byte below 0x80 is only ever a structural character and never part of a multi-byte
 * sequence.
 *
 * ## What it refuses
 *
 * An archive is data from someone else, so the failures that produce a *number* rather than an error
 * are the ones worth naming:
 *
 * - **A key that is not there.** Returning `{entities: [], relations: []}` would load an empty graph
 *   and measure 0% accuracy on it, which reads as a model failure.
 * - **A truncated file.** A download that stopped early still parses up to the last complete element;
 *   the array's closing bracket is what proves the file ended where the archive says it did.
 * - **An element that is not an object.** Anything else in one of these arrays means the file is not
 *   the shape the reader was told it was, and a `null` that reached the loader would surface later as
 *   a missing label. The scanner refuses it where the byte is, not after a parse.
 */
import { readFileSync } from 'node:fs';
import type { SimpleKg } from './cypherbench.js';

/** A refusal from the archive reader, naming the byte offset that decided it. */
export class ArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveError';
  }
}

/** The bytes of one element, and where the next one starts. */
interface Element {
  readonly start: number;
  readonly end: number;
}

/**
 * The index just past `"key"` **as a property of the root object**, or -1.
 *
 * Three ways to find the wrong one, and the first released graph that is not `nba` took the third:
 *
 * - a bare-word search finds the word inside a description, so the needle includes its quotes;
 * - a search for `"key"` alone finds a key of a *nested* object, and `politics` ships its own schema
 *   under `schema.entities` — the first version read the six schema declarations as the graph and
 *   would have loaded a six-node store, which measures 0% on 401 questions and looks like a model
 *   failure;
 * - a key is only a key outside a string, so the scan tracks strings and escapes.
 *
 * Depth is counted over both braces and brackets from the start of the file, so "depth 1" means "a
 * property of the root object" for a file that begins with `{`, which is what the release ships.
 */
function keyEnd(buffer: Buffer, key: string): number {
  const quoted = Buffer.from(`"${key}"`, 'latin1');
  let depth = 0;
  let inString = false;
  for (let index = 0; index < buffer.length; index += 1) {
    const byte = buffer[index] as number;
    if (inString) {
      if (byte === 0x5c) index += 1;
      else if (byte === 0x22) inString = false;
      continue;
    }
    if (byte === 0x22) {
      if (depth === 1 && buffer.compare(quoted, 0, quoted.length, index, index + quoted.length) === 0) {
        return index + quoted.length;
      }
      inString = true;
      continue;
    }
    if (byte === 0x7b || byte === 0x5b) depth += 1;
    else if (byte === 0x7d || byte === 0x5d) depth -= 1;
  }
  return -1;
}

/** The index of the first `[` after `from`, skipping whitespace and the colon. */
function arrayStart(buffer: Buffer, from: number): number {
  let index = from;
  while (index < buffer.length) {
    const byte = buffer[index] as number;
    if (byte === 0x5b) return index;
    // Anything that is not whitespace or the separator means the key is not followed by an array.
    if (byte !== 0x3a && byte !== 0x20 && byte !== 0x0a && byte !== 0x0d && byte !== 0x09) break;
    index += 1;
  }
  throw new ArchiveError(`expected an array after the key at byte ${from}`);
}

/**
 * Where the object that starts at `start` ends, counting depth and skipping strings.
 *
 * A string can contain `}`, `]` or a quote, so the scan tracks it; a backslash inside a string skips
 * the next byte, which is what makes an escaped quote not close the string.
 */
function objectEnd(buffer: Buffer, start: number): number {
  let depth = 0;
  let inString = false;
  for (let index = start; index < buffer.length; index += 1) {
    const byte = buffer[index] as number;
    if (inString) {
      if (byte === 0x5c) index += 1;
      else if (byte === 0x22) inString = false;
      continue;
    }
    if (byte === 0x22) inString = true;
    else if (byte === 0x7b || byte === 0x5b) depth += 1;
    else if (byte === 0x7d || byte === 0x5d) {
      depth -= 1;
      if (depth === 0) return index + 1;
    }
  }
  throw new ArchiveError(`the object starting at byte ${start} never closes, so the file is truncated`);
}

/** Every object in the array that follows `key`, visited in order, with the array validated. */
function eachObject(buffer: Buffer, key: string, visit: (element: Element) => void): void {
  const afterKey = keyEnd(buffer, key);
  if (afterKey === -1) throw new ArchiveError(`the archive has no "${key}" key`);
  const start = arrayStart(buffer, afterKey);
  let index = start + 1;
  for (;;) {
    while (index < buffer.length) {
      const byte = buffer[index] as number;
      if (byte === 0x7b) break;
      if (byte === 0x5d) return;
      if (byte !== 0x2c && byte !== 0x20 && byte !== 0x0a && byte !== 0x0d && byte !== 0x09) {
        throw new ArchiveError(`expected an object in "${key}" at byte ${index}, found ${String.fromCharCode(byte)}`);
      }
      index += 1;
    }
    if (index >= buffer.length) {
      throw new ArchiveError(`"${key}" has no closing bracket, so the file is truncated`);
    }
    const end = objectEnd(buffer, index);
    visit({ start: index, end });
    index = end;
  }
}

/** Every object in the array that follows `key`, collected as offsets for a caller that wants them. */
function elementsOf(buffer: Buffer, key: string): { elements: Element[] } {
  const elements: Element[] = [];
  eachObject(buffer, key, (element) => elements.push(element));
  return { elements };
}

/**
 * One element, parsed.
 *
 * The scan has already proved the element starts with `{` and closes at the matching brace, so this
 * is `JSON.parse` and nothing else: a second check here for "is it an object" would be a branch no
 * input can reach, and an unreachable refusal is a claim with no evidence behind it.
 */
function parseElement<T>(buffer: Buffer, element: Element): T {
  return JSON.parse(buffer.toString('utf8', element.start, element.end)) as T;
}

/**
 * The archive at `path`, read element by element.
 *
 * The type is `SimpleKg` and the values are the same objects `JSON.parse` would have produced; the
 * only difference is that the file was never a string.
 */
export function readArchive(path: string): SimpleKg {
  const buffer = readFileSync(path);
  return archiveOf(buffer);
}

/** The same read over bytes already in memory, so the scanner can be tested without a 695 MB file. */
export function archiveOf(buffer: Buffer): SimpleKg {
  const entities = elementsOf(buffer, 'entities');
  const relations = elementsOf(buffer, 'relations');
  return {
    entities: entities.elements.map((element) => parseElement<SimpleKg['entities'][number]>(buffer, element)),
    relations: relations.elements.map((element) => parseElement<SimpleKg['relations'][number]>(buffer, element)),
  };
}

/** One parsed element at a time, so a large graph never exists twice in memory. */
export interface ArchiveSink {
  readonly entity?: (entity: SimpleKg['entities'][number]) => void;
  readonly relation?: (relation: SimpleKg['relations'][number]) => void;
}

/**
 * Parse every element of the archive and hand it to `sink`, keeping no array of parsed objects.
 *
 * `readArchive` builds the whole `SimpleKg` before the caller turns it into an engine fixture, so
 * the largest graph (`politics`, 885k entities, 1.5M relations) briefly holds the parsed archive
 * and the fixture at the same time. A caller that builds the fixture as it goes skips the first
 * copy; the unit is still one parsed element, so the no-string guarantee is unchanged.
 */
export function scanArchive(path: string, sink: ArchiveSink): void {
  const buffer = readFileSync(path);
  eachObject(buffer, 'entities', (element) => sink.entity?.(parseElement<SimpleKg['entities'][number]>(buffer, element)));
  eachObject(buffer, 'relations', (element) => sink.relation?.(parseElement<SimpleKg['relations'][number]>(buffer, element)));
}

/** How many objects each array holds, without parsing them — the cheap half a dispatch can print. */
export function countArchive(path: string): { entities: number; relations: number } {
  const buffer = readFileSync(path);
  return { entities: elementsOf(buffer, 'entities').elements.length, relations: elementsOf(buffer, 'relations').elements.length };
}
