'use client';
import { Button, Input, Select, Textarea } from '@umami/react-zen';
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz';
import { useTranslations } from 'next-intl';
import type { ReactNode } from 'react';
import { ArrowDown, ArrowUp, Plus, X } from '@/components/icons';
import {
  builtinFields,
  type FieldRef,
  fieldType,
  metricOps,
  presenceOps,
  timeUnits,
} from '@/lib/aggregate-query/fields';
import { type AggregateQuery, type Filter, protocolLimits } from '@/lib/aggregate-query/schema';
import styles from './QueryBuilder.module.css';

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className={styles.field}>
      <span>{label}</span>
      {children}
    </label>
  );
}
export function Choice({
  label,
  value,
  items,
  onChange,
}: {
  label: string;
  value: string;
  items: (string | { label: string; value: string })[];
  onChange: (value: string) => void;
}) {
  return (
    <div className={styles.field}>
      <span>{label}</span>
      <Select
        size="sm"
        triggerProps={{ 'aria-label': label }}
        value={value}
        items={items}
        onChange={v => onChange(String(v))}
      />
    </div>
  );
}
function Remove({ onPress, label }: { onPress: () => void; label: string }) {
  return (
    <Button size="sm" variant="quiet" aria-label={label} onPress={onPress}>
      <X size={14} />
    </Button>
  );
}

export function FieldEditor({
  field,
  onChange,
  identifiers = false,
}: {
  field: FieldRef;
  onChange: (field: FieldRef) => void;
  identifiers?: boolean;
}) {
  const t = useTranslations('aggregateQuery');
  return (
    <>
      <Choice
        label={t('source')}
        value={field.kind}
        items={[
          { value: 'builtin', label: t('builtin') },
          { value: 'property', label: t('property') },
        ]}
        onChange={kind =>
          onChange(
            kind === 'builtin'
              ? { kind: 'builtin', name: 'eventName' }
              : { kind: 'property', key: '', type: 'string' },
          )
        }
      />
      {field.kind === 'builtin' ? (
        <Choice
          label={t('field')}
          value={field.name}
          items={Object.entries(builtinFields)
            .filter(([, f]) => identifiers || !('identifier' in f))
            .map(([name]) => name)}
          onChange={name => onChange({ kind: 'builtin', name: name as any })}
        />
      ) : (
        <>
          <Field label={t('propertyKey')}>
            <Input
              aria-label={t('propertyKey')}
              value={field.key}
              placeholder="productId"
              onChange={e => onChange({ ...field, key: e.target.value })}
            />
          </Field>
          <Choice
            label={t('valueType')}
            value={field.type}
            items={['string', 'number', 'boolean', 'date']}
            onChange={type => onChange({ ...field, type: type as any })}
          />
        </>
      )}
    </>
  );
}

export function FilterEditor({
  value,
  onChange,
  metrics,
  depth = 1,
}: {
  value?: Filter<any>;
  onChange: (value?: Filter<any>) => void;
  metrics?: AggregateQuery['metrics'];
  depth?: number;
}) {
  const t = useTranslations('aggregateQuery');
  const leaf = () =>
    metrics
      ? { metric: metrics[0]?.id || '', op: 'gte', value: '0' }
      : { field: { kind: 'builtin', name: 'eventName' }, op: 'eq', value: '' };
  if (!value)
    return (
      <div className={styles.filterActions}>
        <Button size="sm" variant="outline" onPress={() => onChange(leaf())}>
          <Plus size={14} />
          {t('addCondition')}
        </Button>
        <Button size="sm" variant="quiet" onPress={() => onChange({ all: [leaf()] })}>
          {t('addGroup')}
        </Button>
      </div>
    );
  const logical = 'all' in value ? 'all' : 'any' in value ? 'any' : 'not' in value ? 'not' : null;
  if (logical) {
    const children: Filter<any>[] = logical === 'not' ? [value.not] : value[logical];
    const setChildren = (items: Filter<any>[]) =>
      onChange(
        items.length ? (logical === 'not' ? { not: items[0] } : { [logical]: items }) : undefined,
      );
    return (
      <div className={styles.filter}>
        <div className={styles.row}>
          <Choice
            label={t('logic')}
            value={logical}
            items={['all', 'any', 'not']}
            onChange={kind =>
              onChange(
                kind === 'not'
                  ? { not: logical === 'not' ? children[0] : { [logical]: children } }
                  : { [kind]: children },
              )
            }
          />
          <Remove label={t('removeGroup')} onPress={() => onChange(undefined)} />
        </div>
        {children.map((child, i) => (
          <FilterEditor
            key={i}
            value={child}
            metrics={metrics}
            depth={depth + 1}
            onChange={next =>
              setChildren(
                next
                  ? children.map((item, j) => (j === i ? next : item))
                  : children.filter((_, j) => j !== i),
              )
            }
          />
        ))}
        {logical !== 'not' && (
          <div className={styles.filterActions}>
            <Button size="sm" variant="quiet" onPress={() => setChildren([...children, leaf()])}>
              <Plus size={14} />
              {t('addCondition')}
            </Button>
            {depth < 4 && (
              <Button
                size="sm"
                variant="quiet"
                onPress={() => setChildren([...children, { all: [leaf()] }])}
              >
                {t('addGroup')}
              </Button>
            )}
          </div>
        )}
      </div>
    );
  }
  const node = value as any;
  const type = metrics ? 'number' : fieldType(node.field);
  const operations = [
    'eq',
    'neq',
    'in',
    'notIn',
    ...(type === 'number' || type === 'date' ? ['gt', 'gte', 'lt', 'lte'] : []),
    ...(type === 'string' ? ['contains', 'startsWith', 'endsWith'] : []),
    ...presenceOps,
  ];
  const changeOp = (op: string) => {
    const target = metrics ? { metric: node.metric } : { field: node.field };
    onChange({
      ...target,
      op,
      ...(['in', 'notIn'].includes(op)
        ? { values: [type === 'boolean' ? true : ''] }
        : presenceOps.includes(op as any)
          ? {}
          : { value: type === 'boolean' ? true : '' }),
    });
  };
  return (
    <div className={styles.filter}>
      <div className={styles.row}>
        {metrics ? (
          <Choice
            label={t('metric')}
            value={node.metric}
            items={metrics.map(m => m.id)}
            onChange={metric => onChange({ ...node, metric })}
          />
        ) : (
          <FieldEditor field={node.field} onChange={field => onChange({ field, op: 'exists' })} />
        )}
        <Choice label={t('operator')} value={node.op} items={operations} onChange={changeOp} />
        <Remove label={t('removeCondition')} onPress={() => onChange(undefined)} />
      </div>
      {node.values ? (
        type === 'boolean' ? (
          <div className={styles.row}>
            {node.values.map((item, i) => (
              <div className={styles.row} key={i}>
                <Choice
                  label={`${t('value')} ${i + 1}`}
                  value={String(item)}
                  items={['true', 'false']}
                  onChange={v =>
                    onChange({
                      ...node,
                      values: node.values.map((old, j) => (i === j ? v === 'true' : old)),
                    })
                  }
                />
                <Remove
                  label={t('removeCondition')}
                  onPress={() =>
                    onChange({ ...node, values: node.values.filter((_, j) => j !== i) })
                  }
                />
              </div>
            ))}
            <Button
              size="sm"
              variant="quiet"
              onPress={() => onChange({ ...node, values: [...node.values, true] })}
            >
              <Plus size={14} />
              {t('value')}
            </Button>
          </div>
        ) : (
          <Field label={t('listValues')}>
            <Textarea
              rows={3}
              value={node.values.map(String).join('\n')}
              aria-label={t('listValues')}
              onChange={e => onChange({ ...node, values: e.target.value.split('\n') })}
            />
          </Field>
        )
      ) : (
        !presenceOps.includes(node.op) &&
        (type === 'boolean' ? (
          <Choice
            label={t('value')}
            value={String(node.value)}
            items={['true', 'false']}
            onChange={v => onChange({ ...node, value: v === 'true' })}
          />
        ) : (
          <Field label={t('value')}>
            <Input
              aria-label={t('value')}
              value={String(node.value ?? '')}
              onChange={e => onChange({ ...node, value: e.target.value })}
            />
          </Field>
        ))
      )}
      {depth < 5 && (
        <div>
          <Button size="sm" variant="quiet" onPress={() => onChange({ not: value })}>
            {t('negate')}
          </Button>
        </div>
      )}
    </div>
  );
}

export function QueryBuilder({
  query,
  onChange,
}: {
  query: AggregateQuery;
  onChange: (query: AggregateQuery) => void;
}) {
  const t = useTranslations('aggregateQuery');
  const change = (patch: Partial<AggregateQuery>) =>
    onChange({ ...query, ...patch, page: { ...query.page, ...patch.page, offset: 0 } });
  const distinctFields = (index: number, fields: FieldRef[]) =>
    change({
      metrics: query.metrics.map((m, i) =>
        i === index
          ? {
              ...m,
              field: fields.length === 1 ? fields[0] : undefined,
              fields: fields.length > 1 ? fields : undefined,
            }
          : m,
      ),
    });
  const nextId = (prefix: string) => {
    let i = 1;
    const used = [...query.groupBy, ...query.metrics].map(item => item.id);
    while (used.includes(`${prefix}${i}`)) i++;
    return `${prefix}${i}`;
  };
  const rename = (id: string, next: string) => {
    const updateHaving = (value: any): any =>
      !value
        ? undefined
        : value.all
          ? { all: value.all.map(updateHaving) }
          : value.any
            ? { any: value.any.map(updateHaving) }
            : value.not
              ? { not: updateHaving(value.not) }
              : { ...value, metric: value.metric === id ? next : value.metric };
    change({
      groupBy: query.groupBy.map(g => (g.id === id ? { ...g, id: next } : g)),
      metrics: query.metrics.map(m => (m.id === id ? { ...m, id: next } : m)),
      orderBy: query.orderBy.map(o => (o.field === id ? { ...o, field: next } : o)),
      having: updateHaving(query.having),
    });
  };
  const dateText = (value: number) => {
    try {
      return formatInTimeZone(value, query.timezone, "yyyy-MM-dd'T'HH:mm:ss");
    } catch {
      return '';
    }
  };
  const section = (title: string, children: ReactNode, action?: ReactNode) => (
    <section className={styles.section}>
      <div className={styles.toolbar}>
        <h2 className={styles.sectionTitle}>{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
  return (
    <div className={styles.editor}>
      {section(
        t('range'),
        <>
          <div className={styles.row}>
            {(['startAt', 'endAt'] as const).map(key => (
              <Field key={key} label={t(key)}>
                <Input
                  aria-label={t(key)}
                  type="datetime-local"
                  step="1"
                  value={dateText(query.range[key])}
                  onChange={e => {
                    const time = fromZonedTime(e.target.value, query.timezone).getTime();
                    if (Number.isFinite(time)) change({ range: { ...query.range, [key]: time } });
                  }}
                />
              </Field>
            ))}
          </div>
          <div className={styles.row}>
            <Field label={t('timezone')}>
              <Input
                aria-label={t('timezone')}
                value={query.timezone}
                onChange={e => change({ timezone: e.target.value })}
              />
            </Field>
            <Choice
              label={t('eventType')}
              value={query.events.type}
              items={['custom', 'pageview', 'all']}
              onChange={type => change({ events: { type: type as any } })}
            />
            {query.events.type === 'custom' && (
              <Field label={t('eventNames')}>
                <Input
                  aria-label={t('eventNames')}
                  placeholder="purchase, product_view"
                  value={query.events.names?.join(', ') || ''}
                  onChange={e =>
                    change({
                      events: {
                        ...query.events,
                        names: e.target.value.trim()
                          ? e.target.value.split(',').map(v => v.trim())
                          : undefined,
                      },
                    })
                  }
                />
              </Field>
            )}
          </div>
        </>,
      )}
      {section(
        t('groups'),
        <>
          {!query.groupBy.length && <p className={styles.muted}>{t('wholeRange')}</p>}
          {query.groupBy.map((g, i) => (
            <div className={styles.card} key={i}>
              <div className={styles.row}>
                <Field label={t('alias')}>
                  <Input
                    aria-label={t('alias')}
                    value={g.id}
                    onChange={e => rename(g.id, e.target.value)}
                  />
                </Field>
                <FieldEditor
                  field={g.field}
                  onChange={field =>
                    change({
                      groupBy: query.groupBy.map((item, j) =>
                        j === i
                          ? {
                              ...item,
                              field,
                              unit: fieldType(field) === 'date' ? 'day' : undefined,
                            }
                          : item,
                      ),
                    })
                  }
                />
                <Remove
                  label={t('removeGroup')}
                  onPress={() =>
                    change({
                      groupBy: query.groupBy.filter((_, j) => j !== i),
                      orderBy: query.orderBy.filter(o => o.field !== g.id),
                    })
                  }
                />
              </div>
              <div className={styles.row}>
                {fieldType(g.field) === 'date' && (
                  <Choice
                    label={t('unit')}
                    value={g.unit || 'day'}
                    items={[...timeUnits]}
                    onChange={unit =>
                      change({
                        groupBy: query.groupBy.map((item, j) =>
                          j === i ? { ...item, unit: unit as any } : item,
                        ),
                      })
                    }
                  />
                )}
                <Choice
                  label={t('missing')}
                  value={g.missing}
                  items={['include', 'exclude']}
                  onChange={missing =>
                    change({
                      groupBy: query.groupBy.map((item, j) =>
                        j === i ? { ...item, missing: missing as any } : item,
                      ),
                    })
                  }
                />
                {i > 0 && (
                  <Button
                    size="sm"
                    variant="quiet"
                    aria-label={t('moveUp')}
                    onPress={() => {
                      const list = [...query.groupBy];
                      [list[i - 1], list[i]] = [list[i], list[i - 1]];
                      change({ groupBy: list });
                    }}
                  >
                    <ArrowUp size={14} />
                  </Button>
                )}
              </div>
            </div>
          ))}
        </>,
        <Button
          size="sm"
          variant="outline"
          isDisabled={query.groupBy.length >= 4}
          onPress={() =>
            change({
              groupBy: [
                ...query.groupBy,
                {
                  id: nextId('group'),
                  field: { kind: 'property', key: '', type: 'string' },
                  missing: 'include',
                },
              ],
            })
          }
        >
          <Plus size={14} />
          {t('addGroup')}
        </Button>,
      )}
      {section(
        t('metrics'),
        query.metrics.map((m, i) => (
          <div className={styles.card} key={i}>
            <div className={styles.row}>
              <Field label={t('alias')}>
                <Input
                  aria-label={t('alias')}
                  value={m.id}
                  onChange={e => rename(m.id, e.target.value)}
                />
              </Field>
              <Choice
                label={t('function')}
                value={m.op}
                items={[...metricOps]}
                onChange={op =>
                  change({
                    metrics: query.metrics.map((item, j) =>
                      j !== i
                        ? item
                        : {
                            ...item,
                            op: op as any,
                            fields: undefined,
                            field:
                              op === 'count'
                                ? undefined
                                : op === 'countDistinct'
                                  ? item.field || { kind: 'builtin', name: 'sessionId' }
                                  : item.field && fieldType(item.field) === 'number'
                                    ? item.field
                                    : { kind: 'property', key: '', type: 'number' },
                          },
                    ),
                  })
                }
              />
              <Remove
                label={t('removeMetric')}
                onPress={() =>
                  change({
                    metrics: query.metrics.filter((_, j) => j !== i),
                    orderBy: query.orderBy.filter(o => o.field !== m.id),
                  })
                }
              />
              {i > 0 && (
                <Button
                  size="sm"
                  variant="quiet"
                  aria-label={t('moveUp')}
                  onPress={() => {
                    const list = [...query.metrics];
                    [list[i - 1], list[i]] = [list[i], list[i - 1]];
                    change({ metrics: list });
                  }}
                >
                  <ArrowUp size={14} />
                </Button>
              )}
            </div>
            {m.op === 'count' && (
              <label className={styles.checkbox}>
                <input
                  type="checkbox"
                  checked={!!m.field}
                  onChange={e =>
                    change({
                      metrics: query.metrics.map((item, j) =>
                        j === i
                          ? {
                              ...item,
                              field: e.target.checked
                                ? { kind: 'property', key: '', type: 'string' }
                                : undefined,
                            }
                          : item,
                      ),
                    })
                  }
                />
                {t('countField')}
              </label>
            )}
            {m.field && (
              <div className={styles.row}>
                <FieldEditor
                  field={m.field}
                  identifiers={m.op === 'countDistinct'}
                  onChange={field =>
                    change({
                      metrics: query.metrics.map((item, j) =>
                        j === i ? { ...item, field } : item,
                      ),
                    })
                  }
                />
              </div>
            )}
            {m.fields?.map((field, fieldIndex) => (
              <div className={styles.row} key={fieldIndex}>
                <FieldEditor
                  field={field}
                  identifiers
                  onChange={next =>
                    distinctFields(
                      i,
                      m.fields.map((f, n) => (n === fieldIndex ? next : f)),
                    )
                  }
                />
                <Remove
                  label={t('removeDistinctField')}
                  onPress={() =>
                    distinctFields(
                      i,
                      m.fields.filter((_, n) => n !== fieldIndex),
                    )
                  }
                />
              </div>
            ))}
            {m.op === 'countDistinct' && (
              <>
                <Button
                  size="sm"
                  variant="quiet"
                  isDisabled={(m.fields?.length || 1) >= protocolLimits.distinctFields}
                  onPress={() =>
                    distinctFields(i, [
                      ...(m.fields || [m.field]),
                      { kind: 'property', key: '', type: 'string' },
                    ])
                  }
                >
                  <Plus size={14} />
                  {t('addDistinctField')}
                </Button>
                {!!m.fields && <p className={styles.muted}>{t('distinctFieldsHint')}</p>}
              </>
            )}
            <details open={!!m.filter}>
              <summary>{t('metricFilter')}</summary>
              <FilterEditor
                value={m.filter}
                onChange={filter =>
                  change({
                    metrics: query.metrics.map((item, j) => (j === i ? { ...item, filter } : item)),
                  })
                }
              />
            </details>
          </div>
        )),
        <Button
          size="sm"
          variant="outline"
          isDisabled={query.metrics.length >= 12}
          onPress={() =>
            change({ metrics: [...query.metrics, { id: nextId('metric'), op: 'count' }] })
          }
        >
          <Plus size={14} />
          {t('addMetric')}
        </Button>,
      )}
      {section(
        t('where'),
        <FilterEditor value={query.where} onChange={where => change({ where })} />,
      )}
      {section(
        t('having'),
        <FilterEditor
          metrics={query.metrics}
          value={query.having}
          onChange={having => change({ having })}
        />,
      )}
      {section(
        t('sorting'),
        query.orderBy.map((o, i) => (
          <div className={styles.row} key={i}>
            <Choice
              label={t('field')}
              value={o.field}
              items={[...query.groupBy, ...query.metrics].map(item => item.id)}
              onChange={field =>
                change({
                  orderBy: query.orderBy.map((item, j) => (i === j ? { ...item, field } : item)),
                })
              }
            />
            <Choice
              label={t('direction')}
              value={o.direction}
              items={['asc', 'desc']}
              onChange={direction =>
                change({
                  orderBy: query.orderBy.map((item, j) =>
                    i === j ? { ...item, direction: direction as any } : item,
                  ),
                })
              }
            />
            <Choice
              label={t('nulls')}
              value={o.nulls}
              items={['first', 'last']}
              onChange={nulls =>
                change({
                  orderBy: query.orderBy.map((item, j) =>
                    i === j ? { ...item, nulls: nulls as any } : item,
                  ),
                })
              }
            />
            <Remove
              label={t('removeSort')}
              onPress={() => change({ orderBy: query.orderBy.filter((_, j) => j !== i) })}
            />
          </div>
        )),
        <Button
          size="sm"
          variant="quiet"
          isDisabled={query.orderBy.length >= 4}
          onPress={() =>
            change({
              orderBy: [
                ...query.orderBy,
                { field: query.metrics[0]?.id || '', direction: 'desc', nulls: 'last' },
              ],
            })
          }
        >
          <ArrowDown size={14} />
          {t('addSort')}
        </Button>,
      )}
      {section(
        t('pagination'),
        <div className={styles.row}>
          <Field label={t('pageSize')}>
            <Input
              aria-label={t('pageSize')}
              type="number"
              min={1}
              max={100}
              value={query.page.limit}
              onChange={e => change({ page: { ...query.page, limit: Number(e.target.value) } })}
            />
          </Field>
          <label className={styles.checkbox}>
            <input
              type="checkbox"
              checked={query.page.includeTotal}
              onChange={e => change({ page: { ...query.page, includeTotal: e.target.checked } })}
            />
            {t('includeTotal')}
          </label>
        </div>,
      )}
    </div>
  );
}
