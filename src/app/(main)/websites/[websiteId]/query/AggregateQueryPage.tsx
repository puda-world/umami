'use client';
import { Button, DataColumn, DataTable, Textarea } from '@umami/react-zen';
import { useTranslations } from 'next-intl';
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AggregateResult,
  Capabilities,
} from '@/app/api/websites/[websiteId]/events/aggregate/response-schema';
import { Panel } from '@/components/common/Panel';
import { useApi } from '@/components/hooks/useApi';
import {
  Check,
  ChevronLeft,
  ChevronRight,
  Code,
  Copy,
  Download,
  Play,
  SlidersHorizontal,
  Square,
  TriangleAlert,
  Upload,
} from '@/components/icons';
import type { Assessment } from '@/lib/aggregate-query/estimate';
import {
  type AggregateQuery,
  parseAggregateQuery,
  protocolLimits,
} from '@/lib/aggregate-query/schema';
import { getApiUrl } from '@/lib/api-url';
import { QueryBuilder } from './QueryBuilder';
import styles from './QueryBuilder.module.css';

export function defaultAggregateQuery(): AggregateQuery {
  const endAt = Math.floor(Date.now() / 1000) * 1000;
  return parseAggregateQuery({
    version: 1,
    range: { startAt: endAt - 7 * 86400000, endAt },
    metrics: [{ id: 'events', op: 'count' }],
  });
}

function validationMessage(error: any) {
  return error?.issues
    ? error.issues.map(issue => `${issue.path.join('.') || 'query'}: ${issue.message}`).join('\n')
    : error?.message || String(error);
}

export function AggregateQueryPage({ websiteId }: { websiteId: string }) {
  const t = useTranslations('aggregateQuery');
  const { get, post, useQuery } = useApi();
  const endpoint = `/websites/${websiteId}/events/aggregate`;
  const capabilities = useQuery<Capabilities>({
    queryKey: ['aggregate:capabilities', websiteId],
    queryFn: () => get(`${endpoint}/capabilities`),
    retry: false,
    staleTime: 60000,
  });
  const [draft, setDraft] = useState<AggregateQuery>(defaultAggregateQuery);
  const [mode, setMode] = useState<'visual' | 'json'>('visual');
  const [json, setJson] = useState('');
  const [mobile, setMobile] = useState('edit');
  const [resultMode, setResultMode] = useState('table');
  const [busy, setBusy] = useState<'estimate' | 'execute' | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [assessment, setAssessment] = useState<{ key: string; value: Assessment }>();
  const [result, setResult] = useState<{ query: AggregateQuery; data: AggregateResult }>();
  const [now, setNow] = useState(Date.now());
  const active = useRef<{ id: number; controller: AbortController } | null>(null);
  const sequence = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const current = useMemo(() => {
    try {
      return { query: parseAggregateQuery(mode === 'json' ? JSON.parse(json) : draft), error: '' };
    } catch (error) {
      return { query: undefined, error: validationMessage(error) };
    }
  }, [draft, mode, json]);
  const key = current.query ? JSON.stringify(current.query) : '';
  const currentKey = useRef(key);
  currentKey.current = key;
  const staleAssessment =
    !assessment || assessment.key !== key || Date.parse(assessment.value.expiresAt) <= now;
  const dirtyResult = result && JSON.stringify(result.query) !== key;
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 10000);
    return () => {
      clearInterval(timer);
      active.current?.controller.abort();
      active.current = null;
    };
  }, []);
  useEffect(() => {
    active.current?.controller.abort();
    active.current = null;
    setDraft(defaultAggregateQuery());
    setMode('visual');
    setResult(undefined);
    setAssessment(undefined);
    setBusy(null);
    setError('');
  }, [websiteId]);

  const download = (value: unknown, filename: string) => {
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }),
    );
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setNotice(t('copied'));
    } catch (e) {
      setError(validationMessage(e));
    }
  };
  const changeDraft = (query: AggregateQuery) => {
    setDraft(query);
    setNotice('');
    setError('');
  };
  const switchMode = (next: 'visual' | 'json') => {
    if (next === 'json') setJson(JSON.stringify(draft, null, 2));
    else if (current.query) setDraft(current.query);
    else return;
    setMode(next);
  };

  const submit = async (query: AggregateQuery, action: 'estimate' | 'execute' | 'page') => {
    active.current?.controller.abort();
    const run = { id: ++sequence.current, controller: new AbortController() };
    active.current = run;
    setError('');
    setNotice('');
    const snapshot = structuredClone(query),
      snapshotKey = JSON.stringify(snapshot);
    const options = { signal: run.controller.signal };
    const live = () => active.current?.id === run.id && !run.controller.signal.aborted;
    try {
      let evaluated =
        assessment?.key === snapshotKey && Date.parse(assessment.value.expiresAt) > Date.now()
          ? assessment.value
          : null;
      if (action !== 'page' && (action === 'estimate' || !evaluated)) {
        setBusy('estimate');
        evaluated = await post(`${endpoint}/estimate?mode=plan`, snapshot, {}, options);
        if (!live()) return;
        if (currentKey.current === snapshotKey)
          setAssessment({ key: snapshotKey, value: evaluated });
      }
      if (action === 'estimate') {
        setMobile('estimate');
        return;
      }
      if (evaluated?.decision.status === 'blocked')
        throw new Error(evaluated.decision.blockers.join(', '));
      setBusy('execute');
      const data: AggregateResult = await post(endpoint, snapshot, {}, options);
      if (!live()) return;
      setResult({ query: snapshot, data });
      setMobile('results');
    } catch (error: any) {
      if (live())
        setError(
          `${validationMessage(error)}${error?.queryId ? `\n${t('queryId')}: ${error.queryId}` : ''}${error?.details ? `\n${JSON.stringify(error.details, null, 2)}` : ''}`,
        );
    } finally {
      if (active.current?.id === run.id) {
        active.current = null;
        setBusy(null);
        setNow(Date.now());
      }
    }
  };
  const navigate = (query: AggregateQuery) => {
    if (!dirtyResult) {
      setDraft(query);
      if (mode === 'json') setJson(JSON.stringify(query, null, 2));
    }
    void submit(query, 'page');
  };
  const cancel = () => {
    active.current?.controller.abort();
    active.current = null;
    setBusy(null);
    setNotice(t('cancelled'));
  };
  const importFile = async (file?: File) => {
    if (!file) return;
    try {
      if (file.size > protocolLimits.bodyBytes) throw new Error(t('fileTooLarge'));
      const raw = await file.text();
      setJson(raw);
      setMode('json');
      setMobile('edit');
      setNotice('');
      // Invalid imports stay visible in JSON mode and never silently lose unsupported fields.
      const query = parseAggregateQuery(JSON.parse(raw));
      setDraft(query);
      setError('');
    } catch (error) {
      setError(validationMessage(error));
    }
    if (fileInput.current) fileInput.current.value = '';
  };

  if (capabilities.isPending)
    return (
      <Panel>
        <p className={styles.muted}>{t('loading')}</p>
      </Panel>
    );
  if (capabilities.error)
    return (
      <Panel>
        <div role="alert" className={styles.error}>
          {validationMessage(capabilities.error)}
        </div>
        <Button onPress={() => capabilities.refetch()}>{t('retry')}</Button>
      </Panel>
    );
  const estimate = assessment?.value;
  const canRun = !!current.query && !busy && !!capabilities.data?.enabled;
  return (
    <div className={styles.page} data-mobile={mobile}>
      <div className={styles.header}>
        <div>
          <h1 className={styles.title}>{t('title')}</h1>
          <p className={styles.muted}>{t('description')}</p>
        </div>
        <div className={styles.actions}>
          <Button
            variant="outline"
            isDisabled={!canRun}
            onPress={() => submit(current.query, 'estimate')}
          >
            <SlidersHorizontal size={16} />
            {t('estimate')}
          </Button>
          {busy ? (
            <Button variant="outline" onPress={cancel}>
              <Square size={14} />
              {t('cancel')}
            </Button>
          ) : (
            <Button
              variant="primary"
              isDisabled={!canRun}
              onPress={() => submit(current.query, 'execute')}
            >
              <Play size={16} />
              {t('run')}
            </Button>
          )}
        </div>
      </div>
      {busy && (
        <div role="status" className={styles.notice}>
          {t(busy === 'estimate' ? 'estimating' : 'running')}
        </div>
      )}
      {error && (
        <div role="alert" className={styles.error}>
          {error}
        </div>
      )}
      {notice && (
        <div role="status" className={styles.muted}>
          {notice}
        </div>
      )}
      <div className={styles.mobileTabs}>
        {['edit', 'estimate', 'results'].map(tab => (
          <Button
            size="sm"
            variant={mobile === tab ? 'primary' : 'outline'}
            aria-pressed={mobile === tab}
            key={tab}
            onPress={() => setMobile(tab)}
          >
            {t(tab)}
          </Button>
        ))}
      </div>
      <div className={styles.workspace}>
        <div className={styles.editorContainer}>
          <Panel>
            <div className={styles.toolbar}>
              <div className={styles.actions}>
                <Button
                  size="sm"
                  variant={mode === 'visual' ? 'primary' : 'outline'}
                  aria-pressed={mode === 'visual'}
                  isDisabled={mode === 'json' && !current.query}
                  onPress={() => switchMode('visual')}
                >
                  <SlidersHorizontal size={14} />
                  {t('visual')}
                </Button>
                <Button
                  size="sm"
                  variant={mode === 'json' ? 'primary' : 'outline'}
                  aria-pressed={mode === 'json'}
                  onPress={() => {
                    if (mode !== 'json') switchMode('json');
                  }}
                >
                  <Code size={14} />
                  JSON
                </Button>
              </div>
              <div className={styles.actions}>
                <input
                  type="file"
                  accept="application/json,.json"
                  ref={fileInput}
                  className={styles.hiddenInput}
                  aria-label={t('import')}
                  onChange={e => importFile(e.target.files?.[0])}
                />
                <Button size="sm" variant="quiet" onPress={() => fileInput.current?.click()}>
                  <Upload size={14} />
                  {t('import')}
                </Button>
                <Button
                  size="sm"
                  variant="quiet"
                  isDisabled={!current.query}
                  onPress={() => download(current.query, 'query.json')}
                >
                  <Download size={14} />
                  {t('request')}
                </Button>
              </div>
            </div>
            {mode === 'visual' ? (
              <QueryBuilder query={draft} onChange={changeDraft} />
            ) : (
              <Textarea
                aria-label={t('jsonRequest')}
                spellCheck={false}
                className={styles.code}
                value={json}
                onChange={e => {
                  setJson(e.target.value);
                  setError('');
                }}
              />
            )}
            {current.error && (
              <div role="alert" className={styles.error}>
                {current.error}
              </div>
            )}
            <div className={styles.actions}>
              <Button
                size="sm"
                variant="quiet"
                isDisabled={!current.query}
                onPress={() => copy(JSON.stringify(current.query, null, 2))}
              >
                <Copy size={14} />
                JSON
              </Button>
              <Button
                size="sm"
                variant="quiet"
                isDisabled={!current.query}
                onPress={() =>
                  copy(
                    `curl --request POST '${new URL(getApiUrl(endpoint), window.location.origin).href}' \\\n  --header 'Authorization: Bearer <token>' \\\n  --header 'Content-Type: application/json' \\\n  --data-binary @query.json`,
                  )
                }
              >
                {t('copyCurl')}
              </Button>
              <Button
                size="sm"
                variant="quiet"
                isDisabled={!current.query}
                onPress={() =>
                  copy(
                    `const query = ${JSON.stringify(current.query, null, 2)};\nconst response = await fetch(${JSON.stringify(new URL(getApiUrl(endpoint), window.location.origin).href)}, {\n  method: 'POST',\n  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer <token>' },\n  body: JSON.stringify(query)\n});\nconst result = await response.json();`,
                  )
                }
              >
                {t('copyFetch')}
              </Button>
            </div>
            <p className={styles.muted}>{t('exportHint')}</p>
          </Panel>
        </div>
        <aside className={styles.estimateContainer}>
          <Panel title={t('estimate')}>
            {!estimate ? (
              <p className={styles.muted}>{t('estimatePrompt')}</p>
            ) : (
              <div className={styles.estimate} aria-live="polite">
                <div className={styles.grade}>
                  {estimate.complexity.level === 'low' ? (
                    <Check size={22} />
                  ) : (
                    <TriangleAlert size={22} />
                  )}
                  {t(`levels.${estimate.complexity.level}`)}
                </div>
                {staleAssessment && <div className={styles.notice}>{t('staleEstimate')}</div>}
                <p className={styles.muted}>{t('estimateDisclaimer')}</p>
                <dl className={styles.facts}>
                  <dt>{t('candidateEvents')}</dt>
                  <dd>{estimate.estimates.candidateEvents?.value ?? t('unknown')}</dd>
                  <dt>{t('estimatedGroups')}</dt>
                  <dd>{estimate.estimates.groupsBeforeHaving?.value ?? t('unknown')}</dd>
                  <dt>{t('readRows')}</dt>
                  <dd>{estimate.estimates.readRows?.value ?? t('unknown')}</dd>
                  <dt>{t('confidence')}</dt>
                  <dd>{t(`levels.${estimate.complexity.confidence}`)}</dd>
                  <dt>{t('metrics')}</dt>
                  <dd>{estimate.structure.metrics}</dd>
                  <dt>{t('propertyKeys')}</dt>
                  <dd>{estimate.structure.propertyKeys}</dd>
                </dl>
                <ul className={styles.reasons}>
                  {estimate.decision.warnings.map(reason => (
                    <li key={reason}>{t(`reasons.${reason}`)}</li>
                  ))}
                </ul>
                {estimate.suggestions.length > 0 && (
                  <>
                    <h3 className={styles.sectionTitle}>{t('suggestions')}</h3>
                    <ul className={styles.reasons}>
                      {estimate.suggestions.map(s => (
                        <li key={s.code}>{t(`suggestionsText.${s.code}`)}</li>
                      ))}
                    </ul>
                  </>
                )}
              </div>
            )}
            <p className={styles.muted}>
              {t('budget', {
                seconds: Number(capabilities.data.limits.timeoutMs) / 1000,
                groups: String(capabilities.data.limits.maxGroups),
              })}
            </p>
          </Panel>
        </aside>
      </div>
      <div className={styles.results}>
        <Panel title={t('results')}>
          {!result ? (
            <div className={styles.empty}>{t('resultPrompt')}</div>
          ) : (
            <>
              {dirtyResult && <div className={styles.notice}>{t('previousResults')}</div>}
              <div className={styles.toolbar}>
                <div className={styles.actions}>
                  {['table', 'json'].map(tab => (
                    <Button
                      key={tab}
                      size="sm"
                      variant={resultMode === tab ? 'primary' : 'outline'}
                      onPress={() => setResultMode(tab)}
                    >
                      {tab === 'json' ? 'JSON' : t('table')}
                    </Button>
                  ))}
                </div>
                <Button
                  size="sm"
                  variant="quiet"
                  onPress={() => download(result.data, 'aggregate-current-page.json')}
                >
                  <Download size={14} />
                  {t('downloadPage')}
                </Button>
              </div>
              <p className={styles.muted}>
                {t('resultDetails', {
                  rows: result.data.rows.length,
                  milliseconds: result.data.meta.execution.durationMs,
                })}{' '}
                · {t('queryId')}: {result.data.meta.queryId}
              </p>
              <div className={styles.table}>
                {resultMode === 'json' ? (
                  <pre>{JSON.stringify(result.data, null, 2)}</pre>
                ) : result.data.rows.length ? (
                  <DataTable data={result.data.rows}>
                    {result.data.columns.map(column => (
                      <DataColumn
                        key={column.id}
                        id={column.id}
                        label={
                          <Button
                            size="sm"
                            variant="quiet"
                            isDisabled={!!busy}
                            onPress={() =>
                              navigate({
                                ...result.query,
                                orderBy: [
                                  {
                                    field: column.id,
                                    direction:
                                      result.query.orderBy[0]?.field === column.id &&
                                      result.query.orderBy[0].direction === 'desc'
                                        ? 'asc'
                                        : 'desc',
                                    nulls: 'last',
                                  },
                                ],
                                page: { ...result.query.page, offset: 0 },
                              })
                            }
                          >
                            {column.id}
                            {result.query.orderBy[0]?.field === column.id &&
                              (result.query.orderBy[0].direction === 'desc' ? (
                                <ChevronRight size={12} />
                              ) : (
                                <ChevronLeft size={12} />
                              ))}
                          </Button>
                        }
                        align={column.role === 'metric' ? 'end' : 'start'}
                      >
                        {row =>
                          row[column.id] === null ? (
                            <span className={styles.muted}>{t('missingValue')}</span>
                          ) : (
                            String(row[column.id])
                          )
                        }
                      </DataColumn>
                    ))}
                  </DataTable>
                ) : (
                  <div className={styles.empty}>{t('noResults')}</div>
                )}
              </div>
              <div className={styles.toolbar}>
                <span className={styles.muted}>
                  {t('offset')}: {result.data.page.offset}
                  {result.data.page.totalGroups !== undefined
                    ? ` · ${t('totalGroups')}: ${result.data.page.totalGroups}`
                    : ''}
                </span>
                <div className={styles.actions}>
                  <Button
                    size="sm"
                    variant="outline"
                    isDisabled={!!busy || result.query.page.offset === 0}
                    onPress={() =>
                      navigate({
                        ...result.query,
                        page: {
                          ...result.query.page,
                          offset: Math.max(0, result.query.page.offset - result.query.page.limit),
                        },
                      })
                    }
                  >
                    <ChevronLeft size={14} />
                    {t('previous')}
                  </Button>
                  <Button
                    size="sm"
                    variant="outline"
                    isDisabled={
                      !!busy ||
                      !result.data.page.hasMore ||
                      result.query.page.offset + result.query.page.limit > protocolLimits.offset
                    }
                    onPress={() =>
                      navigate({
                        ...result.query,
                        page: {
                          ...result.query.page,
                          offset: result.query.page.offset + result.query.page.limit,
                        },
                      })
                    }
                  >
                    {t('next')}
                    <ChevronRight size={14} />
                  </Button>
                </div>
              </div>
              <p className={styles.muted}>{t('livePagination')}</p>
            </>
          )}
        </Panel>
      </div>
    </div>
  );
}
