/**
 * Projection to A2UI and to email HTML.
 *
 * Both targets are one-way: a program becomes messages or markup, and nothing in this module
 * renders, fetches or decides. The three decisions that matter are all about identity and
 * safety:
 *
 * 1. **The surface id is derived, not random.** A2UI requires the id to be unique per surface,
 *    and a renderer that reconnects needs the same surface to keep its id — so it is an FNV-1a
 *    over the program plus a caller-supplied seed. Two different programs cannot collide in
 *    practice, and the same program is the same surface across a reconnect.
 * 2. **The message order is fixed**: `createSurface` → `updateComponents` → `updateDataModel`.
 *    A2UI instantiates the surface implicitly with the first message, so components sent before
 *    it have nowhere to land.
 * 3. **SVG that leaves this process is sanitized.** An email client is a hostile renderer: it
 *    will run a `<script>`, follow an external `href` and honour an `on*` handler. The sanitizer
 *    removes those, and `toEmail` re-checks the result rather than trusting the sanitizer's
 *    return value — a claim about safety should be a reading of the output.
 */
import { parseStatements } from './merge.js';

/** A2UI's three-message envelope. `agent_to_renderer` is the only direction this adapter speaks. */
export interface A2uiMessage {
  readonly type: 'createSurface' | 'updateComponents' | 'updateDataModel';
  readonly [key: string]: unknown;
}

export interface A2uiComponent {
  readonly id: string;
  readonly type: string;
  /** The data slot a renderer reads for this component; a variable name for a data model entry. */
  readonly dataKey: string;
}

export interface A2uiSurface {
  readonly envelope: 'agent_to_renderer';
  readonly surfaceId: string;
  readonly messages: readonly A2uiMessage[];
  readonly components: readonly A2uiComponent[];
}

/** The 32-bit FNV-1a the rest of the repository uses, so one hash function explains every id. */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** A stable, unique surface id for one program. Same program, same id; different program, different id. */
export function surfaceId(program: string, seed = ''): string {
  return `surface-${fnv1a(`${seed}\u0000${program}`)}`;
}

const CALL = /^([A-Za-z_$][\w$]*)\s*\(/;

/**
 * Project a program into an A2UI surface.
 *
 * A `$`-prefixed statement is a data model entry rather than a component: it is what the
 * program reads, not what the renderer draws. A statement whose source is not a call is still a
 * component — the type is its statement name — because dropping it would silently change what
 * the surface shows.
 */
export function toA2uiSurface(program: string, seed = ''): A2uiSurface {
  const id = surfaceId(program, seed);
  const components: A2uiComponent[] = [];
  const data: Record<string, string> = {};
  for (const statement of parseStatements(program)) {
    if (statement.name.startsWith('$')) {
      data[statement.name.slice(1)] = statement.source;
      continue;
    }
    const call = CALL.exec(statement.source);
    components.push({
      id: statement.name,
      type: call === null ? statement.name : (call[1] as string),
      dataKey: statement.name,
    });
  }
  return {
    envelope: 'agent_to_renderer',
    surfaceId: id,
    components,
    messages: [
      { type: 'createSurface', surfaceId: id, implicitSurface: true },
      { type: 'updateComponents', surfaceId: id, components },
      { type: 'updateDataModel', surfaceId: id, data },
    ],
  };
}

const SCRIPT = /<script\b[^>]*>[\s\S]*?<\/script>/gi;
const FOREIGN = /<foreignObject\b[^>]*>[\s\S]*?<\/foreignObject>/gi;
// The unquoted alternative stops at a self-closing tag's slash: without the lookahead,
// `onclick=alert(1)/>` loses the `/` and the sanitizer damages markup it was asked to clean.
const EVENT_ATTRIBUTE = /\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+?)(?=\s|\/?>)/gi;
const EXTERNAL_HREF = /\s(?:xlink:href|href)\s*=\s*("(?:https?:|\/\/|javascript:)[^"]*"|'(?:https?:|\/\/|javascript:)[^']*'|(?:https?:|\/\/|javascript:)[^\s>]+?)(?=\s|\/?>)/gi;

/**
 * Remove the four things an SVG may not carry into an untrusted renderer.
 *
 * Blocks first, then attributes: a `<script>` removed by the block rule cannot leave an `on*`
 * attribute behind, while an attribute rule that ran first would still have the script body to
 * deal with. `foreignObject` goes because its content is HTML by definition, and this function
 * cannot make a promise about markup it does not parse.
 */
export function sanitizeSvg(svg: string): string {
  return svg.replace(SCRIPT, '').replace(FOREIGN, '').replace(EVENT_ATTRIBUTE, '').replace(EXTERNAL_HREF, '');
}

const UNSAFE = /<script\b|\son[a-z]+\s*=|(?:xlink:)?href\s*=\s*["']?(?:https?:|\/\/|javascript:)|<foreignObject\b/i;

/** What a renderer must not receive. Exported because a host may want to check its own output. */
export function isSafeSvg(svg: string): boolean {
  return !UNSAFE.test(svg);
}

export interface EmailOptions {
  /** The text alternative. An image-only email is unreadable in the client that needs it most. */
  readonly alt?: string;
  readonly title?: string;
}

export interface EmailDocument {
  readonly html: string;
  /** True only when the emitted document was re-read and found clean, not when the input was. */
  readonly safe: boolean;
  readonly warnings: readonly string[];
}

/**
 * Wrap a chart in an email document.
 *
 * Inline SVG rather than an `<img src>`: a remote image is blocked by default in every major
 * client, so the chart that arrives is a broken icon and an external request the recipient never
 * agreed to. The document is then scanned and the verdict travels with it, because a caller that
 * has to trust this function's optimism has no way to check it.
 */
export function toEmail(svg: string, options: EmailOptions = {}): EmailDocument {
  const clean = sanitizeSvg(svg);
  const warnings: string[] = [];
  if (clean !== svg) warnings.push('active content removed from the chart');
  const alt = options.alt ?? 'chart';
  const title = options.title ?? alt;
  const html = [
    '<!doctype html>',
    '<html><head><meta charset="utf-8"><title>' + escapeText(title) + '</title></head>',
    '<body>',
    `<figure role="img" aria-label="${escapeAttribute(alt)}">${clean}</figure>`,
    '</body></html>',
  ].join('');
  return { html, safe: isSafeSvg(html), warnings };
}

function escapeText(text: string): string {
  return text.replace(/[<>&]/g, (character) => (character === '<' ? '&lt;' : character === '>' ? '&gt;' : '&amp;'));
}

function escapeAttribute(text: string): string {
  return escapeText(text).replace(/"/g, '&quot;');
}
