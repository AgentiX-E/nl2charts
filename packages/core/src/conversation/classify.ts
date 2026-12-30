/**
 * The deterministic follow-up classifier: a closed set of English and Chinese patterns over the
 * last semantic query. When a pattern is not unambiguous it returns `undefined` so the turn falls
 * through to the bounded resolver; when two focus items match, it returns `ambiguous` with the
 * candidates instead of choosing one.
 */
import type { DimensionDef, MetricQuery, Predicate, ScalarType, SemanticModel, TimeGrain } from '../semantic/model.js';
import { dimensionOf } from '../semantic/model.js';
import type { DialogueFocus, MetricQueryEdit } from './types.js';

export type FollowUpClassification =
  | { readonly kind: 'edit'; readonly edits: readonly MetricQueryEdit[] }
  | { readonly kind: 'ambiguous'; readonly candidates: readonly string[] }
  | { readonly kind: 'standalone'; readonly standalone: string };

type ColumnTarget = { readonly column: string; readonly type: ScalarType };

const GRAIN_WORDS: Readonly<Record<string, TimeGrain>> = {
  day: 'day',
  daily: 'day',
  week: 'week',
  weekly: 'week',
  month: 'month',
  monthly: 'month',
  quarter: 'quarter',
  quarterly: 'quarter',
  year: 'year',
  yearly: 'year',
  annual: 'year',
};

const CHINESE_GRAINS: Readonly<Record<string, TimeGrain>> = {
  天: 'day',
  日: 'day',
  周: 'week',
  星期: 'week',
  月: 'month',
  月份: 'month',
  季度: 'quarter',
  季: 'quarter',
  年: 'year',
};

const DIMENSION_SYNONYMS: Readonly<Record<string, string>> = {
  地区: 'region',
  区域: 'zone',
  客户地区: 'customer_region',
  渠道: 'channel',
  状态: 'status',
  月: 'month',
  月份: 'month',
  周: 'week',
  快照月: 'snapshot_month',
  快照月份: 'snapshot_month',
  余额地区: 'balance_region',
  金额区间: 'amount_band',
  金额档: 'amount_band',
  客户分群: 'segment',
  分群: 'segment',
};

function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[?!,，。;；:：]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[\s_]+/)
    .filter((token) => token.length > 0);
}

function dimensionTokens(dimension: DimensionDef): string[] {
  return tokens(dimension.name);
}

function findDimensions(model: SemanticModel, phrase: string): readonly string[] {
  const cleaned = phrase.trim().replace(/^(?:the|a|an)\s+/i, '').replace(/^['"]|['"]$/g, '').trim();
  const normalized = normalize(cleaned);
  const exact = model.dimensions.filter((dimension) => {
    const name = dimension.name.toLowerCase();
    return name === normalized || name.replace(/_/g, ' ') === normalized;
  });
  if (exact.length > 0) return exact.map((dimension) => dimension.name);
  const synonym = DIMENSION_SYNONYMS[cleaned] ?? DIMENSION_SYNONYMS[normalized];
  if (synonym !== undefined && model.dimensions.some((dimension) => dimension.name === synonym)) return [synonym];
  const phraseTokens = tokens(normalized);
  const fallback = model.dimensions.filter((dimension) => {
    const own = dimensionTokens(dimension);
    return phraseTokens.length > 0 && phraseTokens.every((token) => own.includes(token));
  });
  if (fallback.length > 0) return fallback.map((dimension) => dimension.name);
  if (phraseTokens.length === 1 && normalized.length > 3 && normalized.endsWith('s') && !normalized.endsWith('ss')) {
    return findDimensions(model, normalized.slice(0, -1));
  }
  return [];
}

function findMetricExact(model: SemanticModel, phrase: string): readonly string[] {
  const normalized = normalize(phrase);
  const direct = model.metrics.filter(
    (metric) => metric.name.toLowerCase() === normalized || metric.aliases?.some((alias) => alias.toLowerCase() === normalized) === true,
  );
  return direct.map((metric) => metric.name);
}

function columnType(model: SemanticModel, full: string): ScalarType {
  const dot = full.indexOf('.');
  const tableName = dot === -1 ? '' : full.slice(0, dot);
  const columnName = dot === -1 ? full : full.slice(dot + 1);
  const column = model.tables.find((table) => table.name === tableName)?.columns.find((candidate) => candidate.name === columnName);
  return column?.type ?? 'string';
}

function selectedColumnTargets(model: SemanticModel, query: MetricQuery): readonly ColumnTarget[] {
  const targets: ColumnTarget[] = [];
  for (const dimension of query.dimensions ?? []) {
    const definition = dimensionOf(model, dimension);
    if (definition.kind === 'categorical' && 'column' in definition) {
      const full = `${definition.table}.${definition.column}`;
      targets.push({ column: full, type: columnType(model, full) });
    }
  }
  return targets;
}

function filterTarget(model: SemanticModel, query: MetricQuery): ColumnTarget | readonly string[] | undefined {
  const resolvedColumns: string[] = [];
  for (const predicate of query.filters ?? []) {
    if (predicate.kind === 'aggregate') continue;
    if (predicate.column.includes('.')) {
      resolvedColumns.push(predicate.column);
      continue;
    }
    const named = model.dimensions.find((dimension) => dimension.name === predicate.column && 'column' in dimension);
    if (named !== undefined && 'column' in named) {
      resolvedColumns.push(`${named.table}.${named.column}`);
    } else {
      const owners = model.tables.filter((table) => table.columns.some((column) => column.name === predicate.column));
      if (owners.length === 1) {
        resolvedColumns.push(`${(owners[0] as { name: string }).name}.${predicate.column}`);
      } else {
        resolvedColumns.push(predicate.column);
      }
    }
  }
  const unique = [...new Set(resolvedColumns)];
  if (unique.length === 1) {
    const column = unique[0] as string;
    return { column, type: columnType(model, column) };
  }
  if (unique.length > 1) return unique.sort();
  const selected = selectedColumnTargets(model, query);
  if (selected.length === 1) return selected[0];
  if (selected.length > 1) return selected.map((target) => target.column).sort();
  return undefined;
}

function parseValue(raw: string, type: ScalarType): string | number | boolean | undefined {
  const value = raw.trim().replace(/^['"]|['"]$/g, '').trim();
  if (value.length === 0) return undefined;
  if (type === 'number') {
    if (!/^-?\d+(?:\.\d+)?$/.test(value)) return undefined;
    return Number(value);
  }
  if (type === 'boolean') {
    if (value === 'true') return true;
    if (value === 'false') return false;
    return undefined;
  }
  return value;
}

function valueFilter(model: SemanticModel, query: MetricQuery, rawValue: string, op: '=' | '!='): FollowUpClassification | undefined {
  const target = filterTarget(model, query);
  if (target === undefined) return undefined;
  if (!('column' in target)) return { kind: 'ambiguous', candidates: [...target].sort() };
  const value = parseValue(rawValue, target.type);
  if (value === undefined) return undefined;
  const predicate: Predicate = { column: target.column, op, value };
  return { kind: 'edit', edits: [{ kind: 'filter', predicate, replace: true }] };
}

function splitDimensionPhrase(phrase: string): readonly string[] {
  return phrase
    .split(/\s*(?:,|，|和|与|及|&|\band\b)\s*/i)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

function dimensionEdit(model: SemanticModel, phrase: string): FollowUpClassification | undefined {
  const parts = splitDimensionPhrase(phrase);
  const dimensions: string[] = [];
  for (const part of parts) {
    const found = findDimensions(model, part);
    if (found.length === 0) return undefined;
    if (found.length > 1) return { kind: 'ambiguous', candidates: [...found].sort() };
    dimensions.push(found[0] as string);
  }
  if (dimensions.length === 0) return undefined;
  return { kind: 'edit', edits: dimensions.map((dimension) => ({ kind: 'addDimension', dimension })) };
}

function dropEdit(model: SemanticModel, phrase: string): FollowUpClassification | undefined {
  const parts = splitDimensionPhrase(phrase);
  const dimensions: string[] = [];
  for (const part of parts) {
    const found = findDimensions(model, part);
    if (found.length === 0) return undefined;
    if (found.length > 1) return { kind: 'ambiguous', candidates: [...found].sort() };
    dimensions.push(found[0] as string);
  }
  if (dimensions.length === 0) return undefined;
  return { kind: 'edit', edits: dimensions.map((dimension) => ({ kind: 'removeDimension', dimension })) };
}

function grainEdit(model: SemanticModel, query: MetricQuery, grain: TimeGrain): FollowUpClassification | undefined {
  const selected = (query.dimensions ?? [])
    .map((name) => model.dimensions.find((dimension) => dimension.name === name))
    .filter((dimension): dimension is DimensionDef => dimension !== undefined && dimension.kind === 'time');
  if (selected.length === 1) {
    return { kind: 'edit', edits: [{ kind: 'timeGrain', dimension: (selected[0] as DimensionDef).name, grain }] };
  }
  if (selected.length > 1) {
    return { kind: 'ambiguous', candidates: selected.map((dimension) => dimension.name).sort() };
  }
  const candidates = model.dimensions.filter(
    (dimension) => dimension.kind === 'time' && (dimension.name === grain || (dimension.grain ?? 'day') === grain),
  );
  if (candidates.length === 1) return { kind: 'edit', edits: [{ kind: 'timeGrain', dimension: (candidates[0] as DimensionDef).name, grain }] };
  if (candidates.length > 1) return { kind: 'ambiguous', candidates: candidates.map((dimension) => dimension.name).sort() };
  return undefined;
}

function timeGrainClassification(model: SemanticModel, query: MetricQuery, utterance: string): FollowUpClassification | undefined {
  const english = /\b(?:per|by)\s+(day|week|month|quarter|year)s?\b/i.exec(utterance);
  if (english !== null) {
    const grain = GRAIN_WORDS[(english[1] as string).toLowerCase()] as TimeGrain;
    return grainEdit(model, query, grain);
  }
  const adverb = /\b(daily|weekly|monthly|quarterly|yearly|annual)\b/i.exec(utterance);
  if (adverb !== null) {
    return grainEdit(model, query, GRAIN_WORDS[(adverb[1] as string).toLowerCase()] as TimeGrain);
  }
  const chinese = /(?:按|每)\s*(天|日|周|星期|月|月份|季度|季|年)/.exec(utterance);
  if (chinese !== null) {
    return grainEdit(model, query, CHINESE_GRAINS[chinese[1] as string] as TimeGrain);
  }
  return undefined;
}

function shareEdit(model: SemanticModel, query: MetricQuery): FollowUpClassification | undefined {
  const selected = query.metrics;
  if (selected.length > 1) return { kind: 'ambiguous', candidates: [...selected].sort() };
  if (selected.length === 0) return undefined;
  const selectedMetric = selected[0] as string;
  const canonical = model.metrics.find((metric) => metric.name === selectedMetric || metric.aliases?.includes(selectedMetric) === true)?.name ?? selectedMetric;
  const shares = model.metrics.filter((metric) => metric.kind === 'share' && metric.input === canonical);
  if (shares.length === 1) {
    return { kind: 'edit', edits: [{ kind: 'setMetric', metric: (shares[0] as { name: string }).name }] };
  }
  if (shares.length > 1) return { kind: 'ambiguous', candidates: shares.map((metric) => metric.name).sort() };
  return undefined;
}

function rankingEdit(model: SemanticModel, query: MetricQuery, match: RegExpExecArray, direction: 'asc' | 'desc'): FollowUpClassification | undefined {
  const limit = Number(match[1] as string);
  if (!Number.isInteger(limit) || limit < 1) return undefined;
  if (query.metrics.length > 1) return { kind: 'ambiguous', candidates: [...query.metrics].sort() };
  if (query.metrics.length === 0) return undefined;
  const field = query.metrics[0] as string;
  const canonical = findMetricExact(model, field)[0] ?? field;
  return {
    kind: 'edit',
    edits: [
      { kind: 'orderBy', field: canonical, direction },
      { kind: 'limit', limit },
    ],
  };
}

/**
 * Classify one utterance against the last semantic query. `undefined` means no closed pattern
 * matched; the caller may then use the bounded resolver or treat the turn as standalone.
 */
export function classifyFollowUp(
  question: string,
  focus: DialogueFocus | undefined,
  model: SemanticModel,
): FollowUpClassification | undefined {
  const utterance = question.trim();
  const normalized = normalize(utterance);
  if (normalized.length === 0) return undefined;

  const clearEnglish = /^(?:clear|reset|start\s+over|restart|forget(?:\s+(?:that|it))?)(?:\s*[:;-]\s*(.+))?$/i.exec(utterance.trim());
  const clearChinese = /^(?:清空|重置|重新开始|从头开始|忘了)(?:\s*[：:]\s*(.+))?$/.exec(utterance.trim());
  if (clearEnglish !== null || clearChinese !== null) {
    const rest = (clearEnglish?.[1] ?? clearChinese?.[1] ?? '').trim();
    return { kind: 'standalone', standalone: rest };
  }

  const query = focus?.language === 'semantic' ? focus.query : undefined;
  if (query === undefined) return undefined;

  if (/^(?:totals?\s+only|only\s+totals?|overall\s+total|total\s+only|no\s+breakdown|just\s+the\s+total)$/i.test(normalized) || /(?:只看总计|只要总计|总计就好|不要拆分|去掉拆分|不需要分组)/.test(utterance)) {
    return { kind: 'edit', edits: [{ kind: 'groupBy', dimensions: [] }] };
  }

  const dropEnglish = /^(?:drop|remove|without|no)\s+(?:the\s+)?(.+)$/i.exec(utterance.trim());
  if (dropEnglish !== null && !/^no\s+(?:breakdown|grouping|dimensions?)$/i.test(utterance.trim())) {
    const dropped = dropEdit(model, dropEnglish[1] as string);
    if (dropped !== undefined) return dropped;
  }
  const dropChinese = /(?:去掉|删除|移除|不要|不带)\s*(.+?)(?:拆分|分组|维度)?$/.exec(utterance.trim());
  if (dropChinese !== null) {
    const dropped = dropEdit(model, dropChinese[1] as string);
    if (dropped !== undefined) return dropped;
  }

  const grain = timeGrainClassification(model, query, utterance);
  if (grain !== undefined) return grain;

  if (/\b(?:as\s+a\s+share|as\s+share|share\s+of\s+(?:the\s+)?total|per[- ]row|percent(?:age)?\s+share)\b/i.test(utterance) || /(?:占比|份额)/.test(utterance)) {
    const share = shareEdit(model, query);
    if (share !== undefined) return share;
  }

  const topEnglish = /\b(?:top|highest|best)\s+(\d+)\b/i.exec(utterance) ?? /\b(\d+)\s+(?:top|highest|best)\b/i.exec(utterance);
  if (topEnglish !== null) {
    const ranking = rankingEdit(model, query, topEnglish, 'desc');
    if (ranking !== undefined) return ranking;
  }
  const bottomEnglish = /\b(?:bottom|lowest|worst)\s+(\d+)\b/i.exec(utterance) ?? /\b(\d+)\s+(?:bottom|lowest|worst)\b/i.exec(utterance);
  if (bottomEnglish !== null) {
    const ranking = rankingEdit(model, query, bottomEnglish, 'asc');
    if (ranking !== undefined) return ranking;
  }
  const topChinese = /(?:前|最高(?:的)?)\s*(\d+)\s*(?:个|名|项)?/.exec(utterance);
  if (topChinese !== null) {
    const ranking = rankingEdit(model, query, topChinese, 'desc');
    if (ranking !== undefined) return ranking;
  }
  const bottomChinese = /(?:后|最低(?:的)?)\s*(\d+)\s*(?:个|名|项)?/.exec(utterance);
  if (bottomChinese !== null) {
    const ranking = rankingEdit(model, query, bottomChinese, 'asc');
    if (ranking !== undefined) return ranking;
  }

  const byEnglish = /\b(?:break\s*(?:it\s*)?down\s+by|breakdown\s+by|group(?:ed)?\s+by|split\s+by|by)\s+(.+)$/i.exec(utterance.trim());
  if (byEnglish !== null) {
    const edit = dimensionEdit(model, byEnglish[1] as string);
    if (edit !== undefined) return edit;
  }
  const byChinese = /(?:按|按照|分按)\s*(.+?)(?:拆分|分组|统计|来看|看|分)?$/.exec(utterance.trim());
  if (byChinese !== null) {
    const edit = dimensionEdit(model, byChinese[1] as string);
    if (edit !== undefined) return edit;
  }

  const valuePatterns: readonly { readonly pattern: RegExp; readonly op: '=' | '!=' }[] = [
    { pattern: /^(?:and\s+|but\s+)?(?:what\s+about|how\s+about|what\s+if|and\s+for|for)\s+(.+)$/i, op: '=' },
    { pattern: /^(?:only|just|with)\s+(.+)$/i, op: '=' },
    { pattern: /^(.+?)\s+only$/i, op: '=' },
    { pattern: /^(?:excluding|except|not|without)\s+(.+)$/i, op: '!=' },
    { pattern: /^(?:只看|只要|仅看|仅|只)\s*(.+)$/, op: '=' },
    { pattern: /^(?:排除|除了|不含|不要)\s*(.+)$/, op: '!=' },
    { pattern: /^那\s*(.+?)\s*呢$/, op: '=' },
    { pattern: /^(?:换成|改为)\s*(.+)$/, op: '=' },
    { pattern: /^(.+?)呢$/, op: '=' },
  ];
  for (const { pattern, op } of valuePatterns) {
    const match = pattern.exec(utterance.trim());
    if (match === null) continue;
    const raw = (match[1] as string).replace(/^['"]|['"]$/g, '').replace(/[?!,，。]+$/g, '').trim();
    const metric = findMetricExact(model, raw);
    if (metric.length === 1) return { kind: 'edit', edits: [{ kind: 'setMetric', metric: metric[0] as string }] };
    if (metric.length > 1) return { kind: 'ambiguous', candidates: [...metric].sort() };
    const filter = valueFilter(model, query, raw, op);
    if (filter !== undefined) return filter;
  }

  return undefined;
}
