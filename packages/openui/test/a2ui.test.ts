import { describe, expect, it } from 'vitest';
import { isSafeSvg, sanitizeSvg, surfaceId, toA2uiSurface, toEmail } from '../src/a2ui.js';

const PROGRAM = ['$days = 30', 'root = Card([chart, table])', 'chart = Nl2Chart("q1", "Population")', 'table = Nl2Table("q2", "Rows")'].join('\n');

describe('surfaceId — derived, so a reconnect finds the same surface', () => {
  it('is stable for the same program', () => {
    expect(surfaceId(PROGRAM)).toBe(surfaceId(PROGRAM));
  });

  it('differs for a different program', () => {
    expect(surfaceId(PROGRAM)).not.toBe(surfaceId(PROGRAM.replace('q2', 'q9')));
  });

  it('differs for a different seed, so one program can be two surfaces', () => {
    expect(surfaceId(PROGRAM, 'left')).not.toBe(surfaceId(PROGRAM, 'right'));
  });

  it('is a hex id with a stable prefix', () => {
    expect(surfaceId(PROGRAM)).toMatch(/^surface-[0-9a-f]{8}$/);
  });
});

describe('toA2uiSurface — the three messages, in order', () => {
  it('creates the surface, then the components, then the data', () => {
    const surface = toA2uiSurface(PROGRAM);
    expect(surface.messages.map((message) => message.type)).toEqual(['createSurface', 'updateComponents', 'updateDataModel']);
    expect(surface.envelope).toBe('agent_to_renderer');
  });

  it('instantiates the surface implicitly, so components have somewhere to land', () => {
    const [create] = toA2uiSurface(PROGRAM).messages;
    expect(create?.['implicitSurface']).toBe(true);
    expect(create?.['surfaceId']).toBe(surfaceId(PROGRAM));
  });

  it('projects one component per non-variable statement, with its type', () => {
    const surface = toA2uiSurface(PROGRAM);
    expect(surface.components).toEqual([
      { id: 'root', type: 'Card', dataKey: 'root' },
      { id: 'chart', type: 'Nl2Chart', dataKey: 'chart' },
      { id: 'table', type: 'Nl2Table', dataKey: 'table' },
    ]);
  });

  it('sends variables to the data model, without their dollar sign', () => {
    const surface = toA2uiSurface(PROGRAM);
    expect(surface.messages[2]?.['data']).toEqual({ days: '30' });
  });

  it('keeps a statement that is not a call as a component named after itself', () => {
    const surface = toA2uiSurface('root = 42');
    expect(surface.components).toEqual([{ id: 'root', type: 'root', dataKey: 'root' }]);
  });
});

describe('sanitizeSvg — four things an email may not carry', () => {
  it('removes a script block', () => {
    expect(sanitizeSvg('<svg><script>alert(1)</script><rect/></svg>')).toBe('<svg><rect/></svg>');
  });

  it('removes a foreignObject block, whose content is HTML', () => {
    expect(sanitizeSvg('<svg><foreignObject><div>x</div></foreignObject></svg>')).toBe('<svg></svg>');
  });

  it('removes an event handler with a quoted value', () => {
    expect(sanitizeSvg('<svg onload="alert(1)"><rect/></svg>')).toBe('<svg><rect/></svg>');
  });

  it('removes an event handler with an unquoted value', () => {
    expect(sanitizeSvg('<svg><rect onclick=alert(1)/></svg>')).toBe('<svg><rect/></svg>');
  });

  it('removes an event handler with a single-quoted value', () => {
    expect(sanitizeSvg("<svg><rect onmouseover='alert(1)'/></svg>")).toBe('<svg><rect/></svg>');
  });

  it('removes an external href in each spelling', () => {
    expect(sanitizeSvg('<svg><a href="https://example.test/x">a</a></svg>')).toBe('<svg><a>a</a></svg>');
    expect(sanitizeSvg('<svg><a href=//example.test/x>a</a></svg>')).toBe('<svg><a>a</a></svg>');
    expect(sanitizeSvg("<svg><use xlink:href='javascript:alert(1)'/></svg>")).toBe('<svg><use/></svg>');
  });

  it('keeps an internal reference, which is how an SVG reuses its own parts', () => {
    expect(sanitizeSvg('<svg><use href="#mark"/></svg>')).toBe('<svg><use href="#mark"/></svg>');
  });

  it('leaves a clean chart byte-identical', () => {
    const clean = '<svg><rect fill="#fff"/></svg>';
    expect(sanitizeSvg(clean)).toBe(clean);
  });
});

describe('isSafeSvg — the reading a sanitizer cannot make about itself', () => {
  it('reports a script, an event handler, an external reference and a foreignObject', () => {
    expect(isSafeSvg('<script>x</script>')).toBe(false);
    expect(isSafeSvg('<rect onclick="x"/>')).toBe(false);
    expect(isSafeSvg('<a href="https://x.test">a</a>')).toBe(false);
    expect(isSafeSvg('<foreignObject/>')).toBe(false);
  });

  it('reports a clean chart as safe', () => {
    expect(isSafeSvg('<svg><rect/></svg>')).toBe(true);
  });
});

describe('toEmail — inline SVG, and a verdict that travels with it', () => {
  it('inlines the chart and states what it is', () => {
    const document = toEmail('<svg><rect/></svg>', { alt: 'Population by city', title: 'Cities' });
    expect(document.html).toContain('<svg><rect/></svg>');
    expect(document.html).toContain('aria-label="Population by city"');
    expect(document.html).toContain('<title>Cities</title>');
    expect(document.safe).toBe(true);
  });

  it('defaults the alt text and the title rather than emitting an empty one', () => {
    const document = toEmail('<svg><rect/></svg>');
    expect(document.html).toContain('aria-label="chart"');
    expect(document.html).toContain('<title>chart</title>');
  });

  it('sanitizes what it is given and says that it did', () => {
    const document = toEmail('<svg><script>alert(1)</script><rect/></svg>');
    expect(document.html).not.toContain('<script');
    expect(document.warnings).toEqual(['active content removed from the chart']);
    expect(document.safe).toBe(true);
  });

  it('says nothing when it changed nothing', () => {
    expect(toEmail('<svg><rect/></svg>').warnings).toEqual([]);
  });

  it('escapes markup in the title and quotes in the alt text', () => {
    const document = toEmail('<svg/>', { alt: 'a "quoted" label', title: 'a <b> & c' });
    expect(document.html).toContain('aria-label="a &quot;quoted&quot; label"');
    expect(document.html).toContain('a &lt;b&gt; &amp; c');
  });

  it('carries no external reference into the document', () => {
    const document = toEmail('<svg><a href="https://example.test/x">a</a></svg>');
    expect(document.html).not.toContain('example.test');
    expect(document.safe).toBe(true);
  });
});
