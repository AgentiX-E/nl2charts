/**
 * The flag grammar the presentation readings share.
 *
 * Two tools read two halves of the same chart off the same split — the mark and the axis are the
 * bar's two decisions, and the channels are the ones after them — and a workflow step that spelled
 * the flags differently from its neighbour would be a step nobody could run twice. So the grammar is
 * one function: `--split` and `--cache`, with a default for each, and a flag left at the end of the
 * command line falling back to the default rather than to the empty path.
 */
export interface SplitArgs {
  readonly split: string;
  readonly cacheDir: string;
}

/** Parse `--split` and `--cache`; a flag with no value after it falls back to the default. */
export function parseSplitArgs(argv: readonly string[]): SplitArgs {
  const read = (name: string, fallback: string): string => {
    const index = argv.indexOf(name);
    const value = index === -1 ? undefined : argv[index + 1];
    return value ?? fallback;
  };
  return { split: read('--split', 'dev'), cacheDir: read('--cache', 'eval/.cache/nvbench2') };
}
