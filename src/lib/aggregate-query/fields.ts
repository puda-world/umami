export type ValueType = 'string' | 'number' | 'boolean' | 'date';

// Only this registry may supply SQL identifiers. Property names are bound values.
export const builtinFields = {
  eventName: { column: 'event_name', type: 'string' },
  eventType: { column: 'event_type', type: 'string' },
  hostname: { column: 'hostname', type: 'string' },
  urlPath: { column: 'url_path', type: 'string' },
  urlQuery: { column: 'url_query', type: 'string' },
  pageTitle: { column: 'page_title', type: 'string' },
  referrerDomain: { column: 'referrer_domain', type: 'string' },
  tag: { column: 'tag', type: 'string' },
  utmSource: { column: 'utm_source', type: 'string' },
  utmMedium: { column: 'utm_medium', type: 'string' },
  utmCampaign: { column: 'utm_campaign', type: 'string' },
  utmContent: { column: 'utm_content', type: 'string' },
  utmTerm: { column: 'utm_term', type: 'string' },
  country: { column: 'country', type: 'string', session: true },
  region: { column: 'region', type: 'string', session: true },
  city: { column: 'city', type: 'string', session: true },
  browser: { column: 'browser', type: 'string', session: true },
  os: { column: 'os', type: 'string', session: true },
  device: { column: 'device', type: 'string', session: true },
  language: { column: 'language', type: 'string', session: true },
  timestamp: { column: 'created_at', type: 'date' },
  eventId: { column: 'event_id', type: 'string', identifier: true },
  sessionId: { column: 'session_id', type: 'string', identifier: true },
  visitId: { column: 'visit_id', type: 'string', identifier: true },
} as const;

export type BuiltinField = keyof typeof builtinFields;
export type FieldRef =
  | { kind: 'builtin'; name: BuiltinField }
  | { kind: 'property'; key: string; type: ValueType };

export function fieldType(field: FieldRef): ValueType {
  return field.kind === 'property' ? field.type : builtinFields[field.name].type;
}

export function fieldKey(field: FieldRef) {
  return field.kind === 'builtin'
    ? `builtin:${field.name}`
    : JSON.stringify([field.key, field.type]);
}

export function isIdentifier(field: FieldRef) {
  return field.kind === 'builtin' && 'identifier' in builtinFields[field.name];
}

export const metricOps = ['count', 'countDistinct', 'sum', 'avg', 'min', 'max'] as const;
export const timeUnits = ['hour', 'day', 'week', 'month'] as const;
export const comparisonOps = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte'] as const;
export const setOps = ['in', 'notIn'] as const;
export const textOps = ['contains', 'startsWith', 'endsWith'] as const;
export const presenceOps = ['exists', 'missing', 'isValid'] as const;
