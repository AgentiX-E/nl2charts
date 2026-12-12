/**
 * One graph, one statement at a time, in a thread the host can stop.
 *
 * ## Why this file is JavaScript and has no imports of its own
 *
 * `store.query` is synchronous WASM. A statement that takes ten minutes blocks the thread it runs
 * on, so no timer, no `AbortController` and no `await` in the same thread can bound it — the timer
 * callback never gets to run. The only way to keep a budget is to run the statement somewhere that
 * can be killed, and a worker thread is the cheapest such place: `terminate()` is a real stop.
 *
 * A worker thread does not inherit the TypeScript loader, so a `.ts` worker fails with
 * `ERR_UNKNOWN_FILE_EXTENSION` under exactly the runner this repository uses. This file is
 * therefore plain ESM, and it imports nothing by name: the Oxigraph module URL arrives in the
 * `open` message, resolved by the host from the package that owns the dependency. A worker with no
 * bare specifiers cannot disagree with the host about how modules resolve.
 *
 * ## What it does not do
 *
 * It does not shape results. The host turns bindings into columns and a table with the same two
 * functions the in-process engine uses, so a number read here and a number read there are the same
 * shape by construction rather than by two copies of the same code drifting apart.
 */
import { parentPort } from 'node:worker_threads';
import { readFileSync } from 'node:fs';

/** The store, once the host has said which graph to load. */
let store;

const post = (message) => {
  parentPort.postMessage(message);
};

/** The first line of a thrown value, because a parser's position is the useful part. */
const sentenceOf = (error) => {
  const message = error instanceof Error || (error && typeof error.message === 'string') ? error.message : String(error);
  return String(message).split('\n')[0].trim().slice(0, 300);
};

async function open(message) {
  /**
   * The document to load: the host's repaired text when it sent one, else the file.
   *
   * The host sends text only after this worker has already refused the file for ending in the middle
   * of a statement. The cut is the host's business because it is policy — which parser sentences
   * mean "the document ran out", where a document may be cut, and what is logged about it — and this
   * worker is deliberately policy-free so that the two cannot disagree about whether a graph loaded.
   */
  let text = message.text;
  if (text === undefined) {
    try {
      text = readFileSync(message.path, 'utf8');
    } catch (error) {
      post({ t: 'failed', id: message.id, why: sentenceOf(error), chars: 0 });
      return;
    }
  }
  try {
    const oxigraph = await import(message.oxigraph);
    store = new oxigraph.Store();
    store.load(text, { format: message.mediaType, base_iri: 'http://ex/' });
    post({ t: 'opened', id: message.id });
  } catch (error) {
    store = undefined;
    post({ t: 'failed', id: message.id, why: sentenceOf(error), chars: text.length });
  }
}

function run(message) {
  if (store === undefined) {
    post({ t: 'error', id: message.id, why: 'the graph was never loaded' });
    return;
  }
  try {
    const raw = store.query(message.query);
    // The head decides the shape, not the payload: an empty result is the same empty iterator for
    // a `SELECT` and a `CONSTRUCT`, so guessing from what came back would call an empty graph an
    // empty table. The host has already read the head word and says which one it is.
    if (message.head === 'ASK' || typeof raw === 'boolean') {
      post({ t: 'ask', id: message.id, value: raw === true });
      return;
    }
    if (message.head === 'CONSTRUCT' || message.head === 'DESCRIBE') {
      post({
        t: 'triples',
        id: message.id,
        triples: [...raw].map((quad) => [quad.subject.value, quad.predicate.value, quad.object.value]),
      });
      return;
    }
    // Bindings travel as `[variable, value]` pairs, in solution order. A variable a solution leaves
    // unbound is simply absent from its pair list, which is what the host's shaping expects.
    const rows = [];
    for (const binding of raw) {
      const cells = [];
      for (const [variable, term] of binding) cells.push([variable, term.value]);
      rows.push(cells);
    }
    post({ t: 'rows', id: message.id, rows });
  } catch (error) {
    post({ t: 'error', id: message.id, why: sentenceOf(error) });
  }
}

// Messages are answered in the order they arrive, and one is answered at a time: `open` awaits a
// dynamic import, and a `run` that arrived during that await would otherwise find no store and
// report the graph as unloadable.
let queue = Promise.resolve();
parentPort.on('message', (message) => {
  queue = queue.then(() => (message.t === 'open' ? open(message) : run(message))).catch((error) => {
    post({ t: 'error', id: message.id, why: sentenceOf(error) });
  });
});
