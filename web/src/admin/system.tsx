import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { AlertTriangle, CheckCircle2, ChevronRight, Info, RefreshCw, XCircle } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { DateTime } from '../account/pagination';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { formatSize } from '../drive/views';
import { formatTime, useDateTimePreferences } from '../lib/date-time';
import type { ConnectionStatus } from '../realtime/events';
import { startAdminEventStream } from './events';
import { HTTPSProxyDiagnosticNotice } from './notices';
import './system.css';

type SystemOverview = components['schemas']['SystemOverview'];
type SystemReading = components['schemas']['SystemReading'];

interface ChartSeries {
  id: string;
  title: string;
  current: string;
  summary: string;
  description: string;
  points: number[];
  average: number | null;
  scaleMax: number;
  yTicks: readonly [string, string, string];
  tone?: 'err';
}

const DEFAULT_READINGS_CAPACITY = 1440;
const CHART_WIDTH = 320;
const CHART_HEIGHT = 96;
const CHART_PAD = 6;

function valueToY(value: number, scaleMax: number, height: number, pad: number): number {
  const span = Math.max(scaleMax, 1);
  const clamped = Math.max(0, Math.min(value, span));
  return height - pad - (clamped / span) * (height - pad * 2);
}

function buildSparklinePath(
  points: number[],
  width: number,
  height: number,
  pad: number,
  explicitMax?: number,
) {
  if (points.length === 0) return { line: '', area: '', end: null as readonly [number, number] | null };
  const rawMax = Math.max(...points, 0);
  const max = Math.max(explicitMax ?? rawMax, rawMax, 1);
  const toY = (value: number) => valueToY(value, max, height, pad);

  if (points.length === 1) {
    const y = toY(points[0]!);
    const x1 = pad;
    const x2 = width - pad;
    const line = `M${x1.toFixed(1)},${y.toFixed(1)} L${x2.toFixed(1)},${y.toFixed(1)}`;
    const area = `${line} L${x2.toFixed(1)},${(height - pad).toFixed(1)} L${x1.toFixed(1)},${(height - pad).toFixed(1)} Z`;
    return { line, area, end: [x2, y] as const };
  }

  const step = (width - pad * 2) / (points.length - 1);
  const coords = points.map((value, index) => {
    const x = pad + index * step;
    const y = toY(value);
    return [x, y] as const;
  });
  const first = coords[0]!;
  const last = coords[coords.length - 1]!;
  const line = coords.map(([x, y], index) => `${index === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const area = `${line} L${last[0].toFixed(1)},${(height - pad).toFixed(1)} L${first[0].toFixed(1)},${(height - pad).toFixed(1)} Z`;
  return { line, area, end: last };
}

function meanOf(points: number[]): number | null {
  if (points.length === 0) return null;
  let total = 0;
  for (const value of points) total += value;
  return total / points.length;
}

function niceLinearCeiling(peak: number, minScale = 1): number {
  const target = Math.max(peak, minScale);
  const exponent = Math.floor(Math.log10(target));
  const base = 10 ** exponent;
  const normalized = target / base;
  const step = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  return step * base;
}

function niceByteCeiling(peak: number, minScale = 1024): number {
  const target = Math.max(peak, minScale);
  const unit = 1024;
  let scale = 1;
  while (target > scale * unit && scale < unit ** 4) scale *= unit;
  const normalized = target / scale;
  const steps = [1, 2, 4, 8, 10, 20, 50, 100, 200, 500, 1024];
  const step = steps.find((candidate) => normalized <= candidate) ?? 1024;
  return step * scale;
}

function formatAxisRate(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 10_000) return `${(value / 1000).toFixed(0)}k`;
  if (value >= 1000) return `${(value / 1000).toFixed(value % 1000 === 0 ? 0 : 1)}k`;
  if (Number.isInteger(value)) return String(value);
  return value.toFixed(1);
}

function formatAxisBytes(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  return formatSize(value);
}

function formatAxisPercent(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0%';
  return `${Math.round(value)}%`;
}

function formatPercent(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0%';
  if (value < 0.1) return '<0.1%';
  if (value >= 10) return `${Math.round(value)}%`;
  return `${value.toFixed(1)}%`;
}

function formatRate(value: number): string {
  if (!Number.isFinite(value) || value <= 0) return '0';
  if (value >= 100) return Math.round(value).toLocaleString();
  if (Number.isInteger(value)) return value.toLocaleString();
  return value.toFixed(1);
}

function formatWindowStart(oldestISO: string, newestISO: string): string {
  const oldest = new Date(oldestISO).getTime();
  const newest = new Date(newestISO).getTime();
  if (Number.isNaN(oldest) || Number.isNaN(newest)) return 'Start-up';
  const diffMin = Math.max(0, Math.round((newest - oldest) / 60_000));
  if (diffMin < 1) return 'Start-up';
  if (diffMin < 60) return `-${diffMin}m`;
  const hours = Math.floor(diffMin / 60);
  const remMin = diffMin % 60;
  if (remMin === 0 || hours >= 24) return `-${Math.min(hours, 24)}h`;
  return `-${hours}h ${remMin}m`;
}

function mergeReadings(existing: SystemReading[], incoming: SystemReading[], capacity: number): SystemReading[] {
  if (incoming.length === 0) return existing;
  const limit = Math.max(1, capacity);
  if (incoming.length === 1) {
    const item = incoming[0]!;
    if (existing.length === 0) return [item];
    const last = existing[existing.length - 1]!;
    if (item.seq > last.seq) {
      const next = [...existing, item];
      return next.length > limit ? next.slice(next.length - limit) : next;
    }
  }
  const bySeq = new Map<number, SystemReading>();
  for (const item of existing) bySeq.set(item.seq, item);
  for (const item of incoming) bySeq.set(item.seq, item);
  const merged = Array.from(bySeq.values()).sort((a, b) => a.seq - b.seq);
  return merged.length > limit ? merged.slice(merged.length - limit) : merged;
}

function isSystemReading(value: unknown): value is SystemReading {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return typeof obj.seq === 'number'
    && typeof obj.recorded_at === 'string'
    && typeof obj.cpu_percent === 'number'
    && typeof obj.rss_bytes === 'number'
    && typeof obj.heap_alloc_bytes === 'number'
    && typeof obj.requests_per_min === 'number'
    && typeof obj.bytes_in_per_min === 'number'
    && typeof obj.bytes_out_per_min === 'number'
    && typeof obj.sync_items_per_min === 'number';
}

function buildCharts(readings: SystemReading[]): ChartSeries[] {
  if (readings.length === 0) {
    return [
      {
        id: 'cpu',
        title: 'Processor',
        current: '—',
        summary: 'Waiting for first reading',
        description: 'Processor chart: no monitoring readings collected yet after restart.',
        points: [],
        average: null,
        scaleMax: 100,
        yTicks: ['100%', '50%', '0%'],
      },
      {
        id: 'memory',
        title: 'Memory',
        current: '—',
        summary: 'Waiting for first reading',
        description: 'Resident memory chart: no monitoring readings collected yet after restart.',
        points: [],
        average: null,
        scaleMax: 1024 * 1024,
        yTicks: [formatAxisBytes(1024 * 1024), formatAxisBytes(512 * 1024), '0 B'],
      },
      {
        id: 'requests',
        title: 'Requests',
        current: '—',
        summary: 'Waiting for first reading',
        description: 'HTTP request rate chart: no monitoring readings collected yet after restart.',
        points: [],
        average: null,
        scaleMax: 10,
        yTicks: ['10', '5', '0'],
      },
      {
        id: 'errors',
        title: 'Errors (5xx)',
        current: '—',
        summary: 'Waiting for first reading',
        description: 'HTTP 5xx error rate chart: no monitoring readings collected yet after restart.',
        points: [],
        average: null,
        scaleMax: 10,
        yTicks: ['10', '5', '0'],
        tone: 'err',
      },
      {
        id: 'bandwidth-in',
        title: 'Bandwidth in',
        current: '—',
        summary: 'Waiting for first reading',
        description: 'Ingress bandwidth chart: no monitoring readings collected yet after restart.',
        points: [],
        average: null,
        scaleMax: 1024,
        yTicks: [formatAxisBytes(1024), formatAxisBytes(512), '0 B'],
      },
      {
        id: 'bandwidth-out',
        title: 'Bandwidth out',
        current: '—',
        summary: 'Waiting for first reading',
        description: 'Egress bandwidth chart: no monitoring readings collected yet after restart.',
        points: [],
        average: null,
        scaleMax: 1024,
        yTicks: [formatAxisBytes(1024), formatAxisBytes(512), '0 B'],
      },
      {
        id: 'sync-throughput',
        title: 'Sync throughput',
        current: '—',
        summary: 'Waiting for first reading',
        description: 'Sync throughput chart: no monitoring readings collected yet after restart.',
        points: [],
        average: null,
        scaleMax: 10,
        yTicks: ['10', '5', '0'],
      },
    ];
  }

  const latest = readings[readings.length - 1]!;
  const sampleLabel = readings.length === 1 ? 'from start-up reading' : `across ${readings.length} readings`;

  const cpuPoints = readings.map((r) => r.cpu_percent);
  const rssPoints = readings.map((r) => r.rss_bytes);
  const reqRatePoints = readings.map((r) => r.requests_per_min);
  const errRatePoints = readings.map((r) => (r.interval_seconds > 0 ? (r.requests_5xx * 60) / r.interval_seconds : 0));
  const bytesInRates = readings.map((r) => r.bytes_in_per_min);
  const bytesOutRates = readings.map((r) => r.bytes_out_per_min);
  const syncRatePoints = readings.map((r) => r.sync_items_per_min);

  let sum2xx = 0;
  let sum3xx = 0;
  let sum4xx = 0;
  let sum5xx = 0;
  let sumOther = 0;
  let sumBytesIn = 0;
  let sumBytesOut = 0;
  let sumSyncMail = 0;
  let sumSyncCal = 0;
  let sumSyncContacts = 0;
  let sumSyncItems = 0;
  let sumSyncErrors = 0;
  for (const r of readings) {
    sum2xx += r.requests_2xx;
    sum3xx += r.requests_3xx;
    sum4xx += r.requests_4xx;
    sum5xx += r.requests_5xx;
    sumOther += r.requests_other;
    sumBytesIn += r.bytes_in;
    sumBytesOut += r.bytes_out;
    sumSyncMail += r.sync_mail_items;
    sumSyncCal += r.sync_calendar_items;
    sumSyncContacts += r.sync_contacts_items;
    sumSyncItems += r.sync_items;
    sumSyncErrors += r.sync_errors;
  }
  const totalReqs = sum2xx + sum3xx + sum4xx + sum5xx + sumOther;
  const latestErrRate = errRatePoints[errRatePoints.length - 1] ?? 0;

  const peakCPU = Math.max(...cpuPoints, 0);
  const avgCPU = meanOf(cpuPoints) ?? 0;
  const cpuMax = peakCPU <= 100 ? 100 : niceLinearCeiling(peakCPU, 100);

  const peakRSS = Math.max(...rssPoints, 0);
  const avgRSS = meanOf(rssPoints) ?? 0;
  const rssMax = niceByteCeiling(peakRSS, 1024 * 1024);

  const peakReq = Math.max(...reqRatePoints, 0);
  const avgReq = meanOf(reqRatePoints) ?? 0;
  const reqMax = niceLinearCeiling(peakReq, 10);

  const peakErr = Math.max(...errRatePoints, 0);
  const avgErr = meanOf(errRatePoints) ?? 0;
  const errMax = niceLinearCeiling(peakErr, 5);

  const peakIn = Math.max(...bytesInRates, 0);
  const avgIn = meanOf(bytesInRates) ?? 0;
  const inMax = niceByteCeiling(peakIn, 1024);

  const peakOut = Math.max(...bytesOutRates, 0);
  const avgOut = meanOf(bytesOutRates) ?? 0;
  const outMax = niceByteCeiling(peakOut, 1024);

  const peakSync = Math.max(...syncRatePoints, 0);
  const avgSync = meanOf(syncRatePoints) ?? 0;
  const syncMax = niceLinearCeiling(peakSync, 10);

  const cpuCurrent = formatPercent(latest.cpu_percent);
  const cpuSummary = `Avg ${formatPercent(avgCPU)} · Peak ${formatPercent(peakCPU)}`;

  const memCurrent = formatSize(latest.rss_bytes);
  const memSummary = `Avg ${formatSize(avgRSS)} · Peak ${formatSize(peakRSS)} · ${formatSize(latest.heap_alloc_bytes)} heap`;

  const reqCurrent = `${formatRate(latest.requests_per_min)} req/min`;
  const reqSummary = `Avg ${formatRate(avgReq)}/min · ${totalReqs.toLocaleString()} req · 2xx ${sum2xx.toLocaleString()} · 4xx ${sum4xx.toLocaleString()}`;

  const errCurrent = `${formatRate(latestErrRate)} 5xx/min`;
  const errSummary = `Avg ${formatRate(avgErr)}/min · ${sum5xx.toLocaleString()} 5xx`;

  const bwInCurrent = `${formatSize(latest.bytes_in_per_min)}/min`;
  const bwInSummary = `Avg ${formatSize(avgIn)}/min · ${formatSize(sumBytesIn)} total`;

  const bwOutCurrent = `${formatSize(latest.bytes_out_per_min)}/min`;
  const bwOutSummary = `Avg ${formatSize(avgOut)}/min · ${formatSize(sumBytesOut)} total`;

  const syncCurrent = `${formatRate(latest.sync_items_per_min)} items/min${sumSyncErrors > 0 ? ` · ${sumSyncErrors.toLocaleString()} err` : ''}`;
  const syncSummary = sumSyncItems > 0
    ? `Avg ${formatRate(avgSync)}/min · ${sumSyncItems.toLocaleString()} items · Mail ${sumSyncMail.toLocaleString()} · Cal ${sumSyncCal.toLocaleString()} · Contacts ${sumSyncContacts.toLocaleString()}`
    : `Avg ${formatRate(avgSync)}/min · 0 items`;

  return [
    {
      id: 'cpu',
      title: 'Processor',
      current: cpuCurrent,
      summary: cpuSummary,
      description: `Processor usage ${sampleLabel}: currently ${cpuCurrent}, ${cpuSummary}, scale 0% to ${formatAxisPercent(cpuMax)}.`,
      points: cpuPoints,
      average: avgCPU,
      scaleMax: cpuMax,
      yTicks: [formatAxisPercent(cpuMax), formatAxisPercent(cpuMax / 2), '0%'],
    },
    {
      id: 'memory',
      title: 'Memory',
      current: memCurrent,
      summary: memSummary,
      description: `Resident memory ${sampleLabel}: currently ${memCurrent}, ${memSummary}, ${latest.goroutines} background tasks.`,
      points: rssPoints,
      average: avgRSS,
      scaleMax: rssMax,
      yTicks: [formatAxisBytes(rssMax), formatAxisBytes(rssMax / 2), '0 B'],
    },
    {
      id: 'requests',
      title: 'Requests',
      current: reqCurrent,
      summary: reqSummary,
      description: `HTTP request rate ${sampleLabel}: currently ${reqCurrent}, ${reqSummary}.`,
      points: reqRatePoints,
      average: avgReq,
      scaleMax: reqMax,
      yTicks: [formatAxisRate(reqMax), formatAxisRate(reqMax / 2), '0'],
    },
    {
      id: 'errors',
      title: 'Errors (5xx)',
      current: errCurrent,
      summary: errSummary,
      description: `HTTP 5xx error rate ${sampleLabel}: currently ${errCurrent}, ${errSummary}.`,
      points: errRatePoints,
      average: avgErr,
      scaleMax: errMax,
      yTicks: [formatAxisRate(errMax), formatAxisRate(errMax / 2), '0'],
      tone: 'err',
    },
    {
      id: 'bandwidth-in',
      title: 'Bandwidth in',
      current: bwInCurrent,
      summary: bwInSummary,
      description: `Ingress bandwidth ${sampleLabel}: currently ${bwInCurrent}, ${bwInSummary}.`,
      points: bytesInRates,
      average: avgIn,
      scaleMax: inMax,
      yTicks: [formatAxisBytes(inMax), formatAxisBytes(inMax / 2), '0 B'],
    },
    {
      id: 'bandwidth-out',
      title: 'Bandwidth out',
      current: bwOutCurrent,
      summary: bwOutSummary,
      description: `Egress bandwidth ${sampleLabel}: currently ${bwOutCurrent}, ${bwOutSummary}.`,
      points: bytesOutRates,
      average: avgOut,
      scaleMax: outMax,
      yTicks: [formatAxisBytes(outMax), formatAxisBytes(outMax / 2), '0 B'],
    },
    {
      id: 'sync-throughput',
      title: 'Sync throughput',
      current: syncCurrent,
      summary: syncSummary,
      description: `Sync throughput ${sampleLabel}: currently ${syncCurrent}, ${syncSummary}.`,
      points: syncRatePoints,
      average: avgSync,
      scaleMax: syncMax,
      yTicks: [formatAxisRate(syncMax), formatAxisRate(syncMax / 2), '0'],
    },
  ];
}

function formatVersion(version: string): string {
  return version.startsWith('v') ? version : `v${version}`;
}

function formatUptime(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const days = Math.floor(safe / 86_400);
  const hours = Math.floor((safe % 86_400) / 3_600);
  const minutes = Math.floor((safe % 3_600) / 60);
  const seconds = safe % 60;
  if (days > 0) return `${days}d ${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function healthPresentation(status?: SystemOverview['status']) {
  switch (status) {
    case 'healthy':
      return { tone: 'ok' as const, label: 'Healthy' };
    case 'degraded':
      return { tone: 'warn' as const, label: 'Degraded' };
    case 'unhealthy':
      return { tone: 'err' as const, label: 'Unhealthy' };
    default:
      return { tone: undefined, label: 'Checking…' };
  }
}

function isScheduledBackupStatus(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return (obj.status === 'succeeded' || obj.status === 'failed')
    && typeof obj.started_at === 'string'
    && typeof obj.finished_at === 'string'
    && (obj.error === undefined || typeof obj.error === 'string');
}

function isSystemOverview(value: unknown): value is SystemOverview {
  if (!value || typeof value !== 'object') return false;
  const obj = value as Record<string, unknown>;
  return typeof obj.status === 'string'
    && typeof obj.version === 'string'
    && typeof obj.uptime_seconds === 'number'
    && Array.isArray(obj.media_tools)
    && Array.isArray(obj.storage_backends)
    && Array.isArray(obj.user_storage)
    && (obj.last_scheduled_backup === undefined || isScheduledBackupStatus(obj.last_scheduled_backup));
}

export function AdminSystem({ userID }: { userID: string }) {
  const dateTimePrefs = useDateTimePreferences(userID);
  const queryClient = useQueryClient();
  const overviewQueryKey = useMemo(() => ['admin', 'system', 'overview', userID] as const, [userID]);
  const overviewQuery = useQuery({
    queryKey: overviewQueryKey,
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/admin/system/overview', { signal })),
  });
  const settingsQuery = useQuery({
    queryKey: ['admin', 'general', userID],
    queryFn: async ({ signal }) => requireData(await apiClient.GET('/api/v1/admin/settings', { signal })),
  });
  const overview = overviewQuery.data;

  const [readings, setReadings] = useState<SystemReading[]>([]);
  const [readingsCapacity, setReadingsCapacity] = useState(DEFAULT_READINGS_CAPACITY);
  const [readingsStartedAt, setReadingsStartedAt] = useState('');
  const [readingsLoading, setReadingsLoading] = useState(true);
  const [readingsError, setReadingsError] = useState('');

  const [streamStatus, setStreamStatus] = useState<ConnectionStatus>('connecting');
  const liveReadingsSinceOpenRef = useRef<SystemReading[]>([]);
  const readingsCapacityRef = useRef(DEFAULT_READINGS_CAPACITY);
  const streamGenerationRef = useRef(0);

  const loadReadingsSnapshot = useCallback(async (signal: AbortSignal | undefined, replace: boolean, generation: number) => {
    try {
      const data = requireData(await apiClient.GET('/api/v1/admin/system/readings', { signal }));
      if (signal?.aborted || generation !== streamGenerationRef.current) return;
      setReadingsError('');
      const capacity = Math.max(1, data.capacity || DEFAULT_READINGS_CAPACITY);
      readingsCapacityRef.current = capacity;
      setReadingsCapacity(capacity);
      setReadingsStartedAt(data.started_at);
      const newerLive = liveReadingsSinceOpenRef.current.filter((item) => item.seq > data.latest_seq);
      const combined = mergeReadings(data.readings, newerLive, capacity);
      if (replace) {
        setReadings(combined);
      } else {
        setReadings((prev) => mergeReadings(prev, combined, capacity));
      }
    } catch (error) {
      if (signal?.aborted) return;
      setReadingsError(error instanceof Error ? error.message : 'Could not load monitoring readings.');
    } finally {
      if (!signal?.aborted) setReadingsLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let loadedOnce = false;

    const stopStream = startAdminEventStream({
      status(next) {
        setStreamStatus(next);
        if (!loadedOnce && (next === 'reconnecting' || next === 'closed')) {
          loadedOnce = true;
          void loadReadingsSnapshot(controller.signal, false, streamGenerationRef.current);
        }
      },
      opened(reconnected) {
        loadedOnce = true;
        streamGenerationRef.current += 1;
        liveReadingsSinceOpenRef.current = [];
        // Fetch after the stream is open so nothing emitted between snapshot
        // and subscription is missed; replace on reconnect so a server restart
        // resetting seq back to 1 never interleaves with pre-restart data.
        // Log lines are ignored here: they stream on the Logs page.
        void loadReadingsSnapshot(controller.signal, reconnected, streamGenerationRef.current);
        if (reconnected) {
          void queryClient.invalidateQueries({ queryKey: overviewQueryKey });
        }
      },
      event(event) {
        if (event.event === 'system.overview') {
          try {
            const parsed: unknown = JSON.parse(event.data);
            if (isSystemOverview(parsed)) {
              queryClient.setQueryData(overviewQueryKey, parsed);
            }
          } catch {
            // Ignore malformed overview frames.
          }
          return;
        }
        if (event.event === 'backup.updated') {
          void queryClient.invalidateQueries({ queryKey: overviewQueryKey });
          return;
        }
        if (event.event === 'system.reading') {
          try {
            const parsed: unknown = JSON.parse(event.data);
            if (isSystemReading(parsed)) {
              const cap = readingsCapacityRef.current;
              liveReadingsSinceOpenRef.current = mergeReadings(liveReadingsSinceOpenRef.current, [parsed], cap);
              setReadingsLoading(false);
              setReadingsError('');
              setReadings((prev) => mergeReadings(prev, [parsed], cap));
            }
          } catch {
            // Ignore malformed reading frames.
          }
          return;
        }
      },
      ended() {
        setStreamStatus('closed');
      },
    });

    return () => {
      controller.abort();
      stopStream();
    };
  }, [loadReadingsSnapshot, overviewQueryKey, queryClient]);

  const health = healthPresentation(overview?.status);
  const lastScheduledBackup = overview?.last_scheduled_backup;
  const latestReading = readings.length > 0 ? readings[readings.length - 1] : undefined;
  const charts = useMemo(() => buildCharts(readings), [readings]);
  const windowStartLabel = useMemo(() => {
    if (readings.length <= 1) return 'Start-up';
    return formatWindowStart(readings[0]!.recorded_at, readings[readings.length - 1]!.recorded_at);
  }, [readings]);

  const chartsBadge = useMemo(() => {
    if (readingsLoading && readings.length === 0) {
      return { tone: undefined as 'ok' | 'warn' | 'err' | undefined, label: 'Loading…' };
    }
    if (readings.length === 0) {
      return { tone: 'warn' as const, label: 'Empty after restart' };
    }
    if (readings.length === 1) {
      return {
        tone: streamStatus === 'connected' ? ('ok' as const) : undefined,
        label: 'Start-up reading',
      };
    }
    return {
      tone: streamStatus === 'connected' ? ('ok' as const) : undefined,
      label: `${readings.length.toLocaleString()} readings · live`,
    };
  }, [readings.length, readingsLoading, streamStatus]);

  function handleRefreshAll() {
    void overviewQuery.refetch();
    void settingsQuery.refetch();
    void loadReadingsSnapshot(undefined, true, streamGenerationRef.current);
  }

  return (
    <div className="admin-system" data-testid="admin-system" data-stream={streamStatus}>
      <section className="admin-system-panel" aria-labelledby="system-overview-title" data-testid="admin-system-overview">
        <div className="admin-system-header">
          <div className="admin-system-heading">
            <h2 id="system-overview-title">System overview</h2>
            <span className="admin-system-badge" data-tone={health.tone} data-testid="system-health-badge">
              {overview?.status === 'healthy' && <CheckCircle2 size={14} aria-hidden="true" />}
              {overview?.status === 'degraded' && <AlertTriangle size={14} aria-hidden="true" />}
              {overview?.status === 'unhealthy' && <XCircle size={14} aria-hidden="true" />}
              {health.label}
            </span>
            {overview && (
              <span className="admin-system-badge" data-testid="system-version-badge">
                {formatVersion(overview.version)}
              </span>
            )}
          </div>
          <button
            type="button"
            className="secondary-button admin-system-refresh"
            disabled={overviewQuery.isFetching}
            onClick={handleRefreshAll}
          >
            <RefreshCw size={14} aria-hidden="true" />
            {overviewQuery.isFetching ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>

        <HTTPSProxyDiagnosticNotice diagnostic={settingsQuery.data?.https_proxy_diagnostic} />

        {lastScheduledBackup?.status === 'failed' && (
          <div className="admin-system-alert" role="alert" data-testid="system-backup-failure-alert">
            <div className="admin-system-alert-body">
              <AlertTriangle size={16} aria-hidden="true" />
              <div>
                <strong>Last scheduled backup failed</strong>{' '}
                (<DateTime value={lastScheduledBackup.finished_at} />).{' '}
                {lastScheduledBackup.error || 'Check the Outpost logs for details.'}
              </div>
            </div>
            <Link to="/admin/backups" className="admin-system-alert-link">
              View Backups
            </Link>
          </div>
        )}

        <p className="admin-system-notice" role="note">
          <Info size={16} aria-hidden="true" />
          <span>
            Overview readings report Instance health and storage totals only — never file names, email subjects,
            addresses, or note titles.
          </span>
        </p>

        {overviewQuery.error && (
          <p className="admin-system-error" role="alert">
            {overviewQuery.error instanceof Error ? overviewQuery.error.message : 'Could not load the system overview.'}
          </p>
        )}

        <div className="admin-system-cards">
          <article className="admin-system-card" aria-labelledby="system-runtime-title" data-testid="system-runtime-card">
            <h3 id="system-runtime-title">Instance runtime</h3>
            <dl className="admin-system-metrics">
              <div><dt>Status</dt><dd>{health.label}</dd></div>
              <div><dt>Version</dt><dd>{overview ? formatVersion(overview.version) : '—'}</dd></div>
              <div><dt>Uptime</dt><dd>{overview ? formatUptime(overview.uptime_seconds) : '—'}</dd></div>
              <div><dt>Processor</dt><dd>{latestReading ? formatPercent(latestReading.cpu_percent) : '—'}</dd></div>
              <div><dt>Resident memory</dt><dd>{latestReading ? formatSize(latestReading.rss_bytes) : '—'}</dd></div>
              <div><dt title="Go heap: memory the server's code is using right now">Memory in use</dt><dd>{overview ? formatSize(overview.heap_alloc_bytes) : '—'}</dd></div>
              <div><dt title="Goroutines: tasks the server is running at once">Background tasks</dt><dd>{overview ? overview.goroutines.toLocaleString() : '—'}</dd></div>
            </dl>
          </article>

          <article className="admin-system-card" aria-labelledby="system-disk-title" data-testid="system-disk-card">
            <h3 id="system-disk-title">Database &amp; local disk</h3>
            <dl className="admin-system-metrics">
              <div>
                <dt>SQLite database</dt>
                <dd>{overview ? (overview.database_ok ? formatSize(overview.database_bytes) : 'Unreachable') : '—'}</dd>
              </div>
              <div>
                <dt>Backups folder</dt>
                <dd>{overview ? formatSize(overview.backups_bytes) : '—'}</dd>
              </div>
              <div>
                <dt>Local storage free</dt>
                <dd>
                  {overview
                    ? (overview.local_storage.available
                      ? `${formatSize(overview.local_storage.free_bytes)} of ${formatSize(overview.local_storage.total_bytes)}`
                      : 'Unavailable')
                    : '—'}
                </dd>
              </div>
            </dl>
          </article>

          <article className="admin-system-card" aria-labelledby="system-media-title" data-testid="system-media-card">
            <h3 id="system-media-title">Media tools</h3>
            {overview ? (
              <ul className="admin-system-status-list">
                {overview.media_tools.map((tool) => (
                  <li key={tool.name} className="admin-system-status-row" data-testid={`media-tool-${tool.name}`}>
                    <div className="admin-system-status-meta">
                      <strong>{tool.name}</strong>
                      <small>{tool.detail}</small>
                    </div>
                    <span
                      className="admin-system-badge"
                      data-tone={tool.found && tool.active ? 'ok' : 'warn'}
                    >
                      {tool.found && tool.active ? (
                        <><CheckCircle2 size={13} aria-hidden="true" /> Found</>
                      ) : tool.found ? (
                        <><AlertTriangle size={13} aria-hidden="true" /> Inactive</>
                      ) : (
                        <><AlertTriangle size={13} aria-hidden="true" /> Missing</>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="muted">Checking optional media tools…</p>
            )}
          </article>

          <article className="admin-system-card" aria-labelledby="system-backends-title" data-testid="system-backends-card">
            <h3 id="system-backends-title">Storage Backends</h3>
            {overview ? (
              overview.storage_backends.length === 0 ? (
                <p className="muted">No Storage Backends configured.</p>
              ) : (
                <ul className="admin-system-status-list">
                  {overview.storage_backends.map((backend) => (
                    <li key={backend.id} className="admin-system-status-row" data-testid={`storage-backend-${backend.id}`}>
                      <div className="admin-system-status-meta">
                        <strong>{backend.name}</strong>
                        <small>{backend.target}</small>
                        <small>
                          {backend.detail}
                          {backend.reachable ? ` · ${backend.latency_ms} ms` : ''}
                        </small>
                      </div>
                      <span className="admin-system-badge" data-tone={backend.reachable ? 'ok' : 'err'}>
                        {backend.reachable
                          ? <><CheckCircle2 size={13} aria-hidden="true" /> Reachable</>
                          : <><XCircle size={13} aria-hidden="true" /> Unreachable</>}
                      </span>
                    </li>
                  ))}
                </ul>
              )
            ) : (
              <p className="muted">Checking Storage Backends…</p>
            )}
          </article>
        </div>
      </section>

      <section className="admin-system-panel" aria-labelledby="system-charts-title" data-testid="admin-system-charts">
        <div className="admin-system-header">
          <div className="admin-system-heading">
            <h2 id="system-charts-title">Last 24 hours</h2>
            <span className="admin-system-badge" data-tone={chartsBadge.tone} data-testid="system-charts-badge">
              {chartsBadge.label}
            </span>
          </div>
          <span className="muted">1-minute samples · {readingsCapacity.toLocaleString()} max in memory</span>
        </div>

        <p className="admin-system-notice" role="note" data-testid="system-charts-notice">
          <Info size={16} aria-hidden="true" />
          <span>
            {readings.length === 0
              ? 'Monitoring history is empty after a restart — readings are kept in memory only (up to 24 hours) and never written to the database.'
              : readings.length === 1
                ? `Monitoring history lives in memory only and starts empty after a restart. Showing the start-up reading${readingsStartedAt ? ` from ${formatTime(readingsStartedAt, dateTimePrefs, { seconds: true }) || readingsStartedAt}` : ''}; a new reading arrives every minute.`
                : `Monitoring history lives in memory only (up to 24 hours, resets on restart). ${readings.length.toLocaleString()} samples collected${readingsStartedAt ? ` since ${formatTime(readingsStartedAt, dateTimePrefs, { seconds: true }) || readingsStartedAt}` : ''}.`}
          </span>
        </p>

        {readingsError && (
          <p className="admin-system-error" role="alert">
            {readingsError}
          </p>
        )}

        <div className="admin-system-charts">
          {charts.map((chart) => {
            const primary = buildSparklinePath(chart.points, CHART_WIDTH, CHART_HEIGHT, CHART_PAD, chart.scaleMax);
            const avgY = chart.average !== null
              ? valueToY(chart.average, chart.scaleMax, CHART_HEIGHT, CHART_PAD)
              : null;
            const strokeColor = chart.tone === 'err' ? 'var(--status-err)' : 'var(--accent)';
            const fillColor = chart.tone === 'err'
              ? 'color-mix(in oklab, var(--status-err) 14%, transparent)'
              : 'var(--accent-soft)';
            const midY = CHART_HEIGHT / 2;
            const bottomY = CHART_HEIGHT - CHART_PAD;
            return (
              <figure key={chart.id} className="admin-system-chart-card" data-testid={`system-chart-${chart.id}`}>
                <div className="admin-system-chart-header">
                  <figcaption>{chart.title}</figcaption>
                  <span className="admin-system-chart-value" data-tone={chart.tone} data-testid={`system-chart-value-${chart.id}`}>
                    {chart.current}
                  </span>
                </div>
                <div className="admin-system-chart-plot">
                  <div className="admin-system-chart-y-axis" aria-hidden="true" data-testid={`system-chart-yaxis-${chart.id}`}>
                    <span>{chart.yTicks[0]}</span>
                    <span>{chart.yTicks[1]}</span>
                    <span>{chart.yTicks[2]}</span>
                  </div>
                  <svg
                    className="admin-system-chart-svg"
                    viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`}
                    preserveAspectRatio="none"
                    role="img"
                    aria-label={chart.description}
                  >
                    <line x1={CHART_PAD} y1={CHART_PAD} x2={CHART_WIDTH - CHART_PAD} y2={CHART_PAD} stroke="var(--border-hairline)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
                    <line x1={CHART_PAD} y1={midY} x2={CHART_WIDTH - CHART_PAD} y2={midY} stroke="var(--border-hairline)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
                    <line x1={CHART_PAD} y1={bottomY} x2={CHART_WIDTH - CHART_PAD} y2={bottomY} stroke="var(--border-hairline)" strokeWidth="1" vectorEffect="non-scaling-stroke" />
                    {primary.area && <path d={primary.area} fill={fillColor} />}
                    {avgY !== null && (
                      <line
                        x1={CHART_PAD}
                        y1={avgY.toFixed(1)}
                        x2={CHART_WIDTH - CHART_PAD}
                        y2={avgY.toFixed(1)}
                        stroke="var(--text-secondary)"
                        strokeWidth="1.5"
                        strokeDasharray="4 3"
                        vectorEffect="non-scaling-stroke"
                        data-testid={`system-chart-avg-${chart.id}`}
                      />
                    )}
                    {primary.line && (
                      <path d={primary.line} fill="none" stroke={strokeColor} strokeWidth="2" vectorEffect="non-scaling-stroke" />
                    )}
                    {primary.end && (
                      <circle
                        cx={primary.end[0]}
                        cy={primary.end[1]}
                        r="3"
                        fill={strokeColor}
                      />
                    )}
                  </svg>
                </div>
                <div className="admin-system-chart-axis">
                  <span>{readings.length === 0 ? '—' : windowStartLabel}</span>
                  <span className="admin-system-chart-summary">{chart.summary}</span>
                  <span>Now</span>
                </div>
              </figure>
            );
          })}
        </div>
      </section>

      <UserStorageLink rows={overview?.user_storage} />
    </div>
  );
}

/** Storage per User lives on Users & invites; this row points there and counts who needs a look. */
function UserStorageLink({ rows }: { rows?: SystemOverview['user_storage'] }) {
  const near = rows?.filter((row) => row.status === 'warning').length ?? 0;
  const over = rows?.filter((row) => row.status === 'exceeded').length ?? 0;
  const parts = [
    over > 0 ? `${over} ${over === 1 ? 'user is' : 'users are'} over their storage warning` : '',
    near > 0 ? `${near} ${near === 1 ? 'user is' : 'users are'} close to it` : '',
  ].filter(Boolean);
  return (
    <Link to="/admin/users" className="admin-system-users-link" data-testid="system-user-storage-link">
      <span className="admin-system-users-link-text">
        <strong>Storage for each user</strong>
        <span className="muted">
          {parts.length > 0 ? parts.join(' · ') : 'See how much each user stores on Users & invites.'}
        </span>
      </span>
      <ChevronRight size={16} aria-hidden="true" />
    </Link>
  );
}
