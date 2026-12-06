import { describe, expect, it } from 'vitest';
import * as echarts from 'echarts';
import { compileChart, dataFromOption, sanitizeSvg, toEmail } from '@agentix-e/nl2charts-openui';
import type { Renderer } from '@agentix-e/nl2charts-openui';

// The adapter's SSR path with a real renderer: the real kernel compiles the option, the real
// ECharts draws it in this process, and the adapter's sanitizer reads the result. A stubbed
// renderer would prove the call shape and nothing about whether an option this product produces
// is drawable at all.

const ROWS = [
  { year: '2019', population: 2154 },
  { year: '2020', population: 2300 },
  { year: '2021', population: 2424 },
  { year: '2022', population: 2487 },
];

const render: Renderer = (option) => {
  const chart = echarts.init(null, null, { renderer: 'svg', ssr: true, width: 480, height: 320 });
  try {
    chart.setOption(option as Record<string, unknown>);
    return chart.renderToSVGString();
  } finally {
    chart.dispose();
  }
};

describe('openui SSR — a compiled option drawn by the real renderer', () => {
  const compiled = compileChart({ question: 'how did population change over the years?', rows: ROWS });

  it('draws the chart the server decided on', () => {
    const svg = sanitizeSvg(render(compiled.option));
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg).toContain('</svg>');
    expect(compiled.mark).toBe('line');
  });

  it('produces a chart with no active content to sanitize away', () => {
    const svg = render(compiled.option);
    expect(sanitizeSvg(svg)).toBe(svg);
  });

  it('keeps every plotted value traceable to the result set', () => {
    const values = dataFromOption(compiled.option).map((row) => row[1]);
    expect(values).toEqual(ROWS.map((row) => row.population));
  });

  it('wraps the drawn chart in an email document a client may render', () => {
    const document = toEmail(render(compiled.option), { alt: 'Population by year', title: 'Cities' });
    expect(document.safe).toBe(true);
    expect(document.html).toContain('<svg');
    expect(document.html).not.toMatch(/<script|on\w+=|https?:\/\/(?!www\.w3\.org)/i);
  });

  it('hands a host props whose numbers are zero, with the data arriving by reference', () => {
    expect(compiled.numericProps).toBe(0);
    expect(Object.values(compiled.props).every((value) => typeof value === 'string')).toBe(true);
  });
});
