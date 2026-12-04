'use client';

import { useState, useEffect, useRef, useCallback } from 'react';
import { usePolling } from '@/lib/usePolling';
import { modeLabel, settingsBadges, DAYS_LBL, fmtTime12 } from '@/lib/format';
import { touPeriod } from '@/lib/tou';
import { mdToHtml } from '@/lib/markdown';
import {
  DndContext,
  closestCenter,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
  arrayMove,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';

interface Rule {
  id: number;
  name: string;
  enabled: boolean;
  days: number[];
  months: number[];
  hour: number;
  minute: number;
  mode: string | null;
  reserve: number | null;
  grid_charging: boolean | null;
  grid_export: string | null;
  notes?: string | null;
  conditions?: Condition[];
}

interface Condition {
  logic: string;
  type: string;
  operator: string;
  value: number;
}

interface RateData {
  summer_on_peak?: number;
  winter_on_peak?: number;
  summer_off_peak?: number;
  winter_off_peak?: number;
  summer_super_off_peak?: number;
  winter_super_off_peak?: number;
  updated?: string;
  holidays?: string[];
  tou_periods?: any;
  schedule_label?: string;
}

interface RulesProps {
  isActive: boolean;
}

function nextFireForRule(rule: Rule, holidays: Set<string> = new Set()): string {
  const now = new Date();
  const days = new Set(rule.days);
  const months = new Set(rule.months);
  for (let delta = 0; delta <= 7; delta++) {
    const d = new Date(now);
    d.setDate(d.getDate() + delta);
    d.setHours(rule.hour, rule.minute, 0, 0);
    const iso = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    const isHoliday = holidays.has(iso);
    const weekday = (d.getDay() + 6) % 7; // 0=Mon \u2026 5=Sat, 6=Sun
    // Holidays treated as weekends: rule fires only if it includes Sat(5) or Sun(6)
    const fires = d > now && months.has(d.getMonth() + 1) &&
      (isHoliday ? (days.has(5) || days.has(6)) : days.has(weekday));
    if (fires) return `${DAYS_LBL[d.getDay()].slice(0, 3)} ${fmtTime12(d.getHours(), d.getMinutes())}`;
  }
  return '\u2014';
}

function describeRuleAction(rule: Rule): string {
  const parts: string[] = [];
  const mode = rule.mode;
  if (mode) parts.push(modeLabel(mode) || mode);
  if (rule.reserve != null) parts.push(`reserve ${rule.reserve}%`);
  if (rule.grid_charging === true) parts.push('grid charge ON');
  if (rule.grid_charging === false) parts.push('grid charge OFF');
  if (rule.grid_export === 'battery_ok') parts.push('battery export');
  if (rule.grid_export === 'pv_only') parts.push('solar-only export');
  return parts.length ? parts.join(' · ') : '\u2014';
}

function todaysFiringRules(rules: Rule[]): Rule[] {
  const now = new Date();
  const weekday = (now.getDay() + 6) % 7;  // 0=Mon..6=Sun
  const month = now.getMonth() + 1;
  return rules
    .filter((r) => r.enabled && r.days.includes(weekday) && r.months.includes(month))
    .slice()
    .sort((a, b) => (a.hour * 60 + a.minute) - (b.hour * 60 + b.minute));
}

// ── Thinking animation terms ──
const THINKING_TERMS = [
  'Rules', 'Rate Schedule', 'Usage Patterns', 'Solar Production',
  'Battery Cycles', 'Export Credits', 'Seasonal Trends', 'Holidays',
  'Cost Projections', 'TOU Periods', 'Grid Imports', 'True-Up Target',
  'Overnight Charging', 'On-Peak Windows', 'Self-Powered Mode', 'Sunset Timing',
  'Prior Year Data', 'Monthly Costs', 'Export Timing', 'Super Off-Peak Usage',
  'Battery Reserve', 'Net Energy Balance', 'Daily Cycle', 'Weather Patterns',
];

interface SortableRowProps {
  rule: Rule;
  nextFire: string;
  onEdit: (id: number) => void;
  onDelete: (id: number) => void;
}

function SortableRow({ rule: r, nextFire, onEdit, onDelete }: SortableRowProps) {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: r.id });

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : r.enabled ? 1 : 0.4,
    background: isDragging ? 'var(--surface)' : undefined,
  };

  return (
    <tr ref={setNodeRef} style={style}>
      <td className="drag-handle" {...attributes} {...listeners} title="Drag to reorder">
        ⠿
      </td>
      <td>
        <span>{r.name}</span>
        {r.notes && (
          <div style={{ color: 'var(--very-dim)', fontSize: '0.73rem', marginTop: 2, whiteSpace: 'normal' }}>
            {r.notes}
          </div>
        )}
      </td>
      <td className="next-fire">{nextFire}</td>
      <td>
        <div className="rule-actions">
          <button className="btn-icon" onClick={() => onEdit(r.id)}>Edit</button>
          <button className="btn-icon btn-delete" onClick={() => onDelete(r.id)}>Delete</button>
        </div>
      </td>
      <td style={{ color: 'var(--dim)', fontSize: '0.82rem' }}>{modeLabel(r.mode) || '—'}</td>
      <td style={{ color: 'var(--dim)', fontSize: '0.82rem' }}>{r.reserve != null ? r.reserve + '%' : '—'}</td>
    </tr>
  );
}

export default function Rules({ isActive }: RulesProps) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  const [rules, setRules] = useState<Rule[]>([]);
  const [rates, setRates] = useState<RateData | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [editId, setEditId] = useState<number | null>(null);
  const [insightsOpen, setInsightsOpen] = useState(false);
  const [insightsHtml, setInsightsHtml] = useState('');
  const [insightsLoaded, setInsightsLoaded] = useState(false);
  const [insightsElapsed, setInsightsElapsed] = useState('');
  const thinkingRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const cancelledRef = useRef(false);

  // Re-tick `now` every minute so the rate-card "NOW" badge crosses TOU
  // boundaries (4 PM, 9 PM, midnight) without waiting for a rates refresh.
  const [nowTick, setNowTick] = useState(0);
  const tickNow = useCallback(() => setNowTick((n) => n + 1), []);
  usePolling(tickNow, 60_000);

  // Clean up the thinking interval on unmount even if a fetch is mid-flight.
  useEffect(() => {
    cancelledRef.current = false;
    return () => {
      cancelledRef.current = true;
      if (thinkingRef.current) {
        clearInterval(thinkingRef.current);
        thinkingRef.current = null;
      }
    };
  }, []);

  // Form state
  const [fName, setFName] = useState('');
  const [fHour, setFHour] = useState(0);
  const [fMinute, setFMinute] = useState(0);
  const [fMode, setFMode] = useState('');
  const [fReserve, setFReserve] = useState('');
  const [fGridCharging, setFGridCharging] = useState('');
  const [fGridExport, setFGridExport] = useState('');
  const [fDays, setFDays] = useState<Set<number>>(new Set());
  const [fMonths, setFMonths] = useState<Set<number>>(new Set());
  const [fConditions, setFConditions] = useState<Condition[]>([]);
  const [fEnabled, setFEnabled] = useState(true);
  const [fNotes, setFNotes] = useState('');

  // Reads are abortable; the mutations below (toggle/delete/reorder/save) are
  // deliberately not, since cancelling a write mid-flight is worse than letting
  // it land.
  const readAbortRef = useRef<AbortController | null>(null);

  const refreshRules = useCallback(async (signal?: AbortSignal) => {
    try {
      const data = await fetch('/api/rules', { signal }).then((r) => r.json());
      setRules(data);
    } catch (e) {
      if ((e as Error)?.name === 'AbortError') return;
      console.warn('Rules:', e);
    }
  }, []);

  const loadRates = useCallback(async (signal?: AbortSignal) => {
    try {
      const r = await fetch('/api/rates', { signal }).then((x) => x.json());
      setRates(r);
    } catch { /* leave dashes */ }
  }, []);

  useEffect(() => {
    if (!isActive) return;
    readAbortRef.current?.abort();
    const ctrl = new AbortController();
    readAbortRef.current = ctrl;
    refreshRules(ctrl.signal);
    loadRates(ctrl.signal);
    return () => ctrl.abort();
  }, [isActive, refreshRules, loadRates]);

  async function toggleRule(id: number, checked: boolean) {
    try {
      const res = await fetch(`/api/rules/${id}/toggle`, { method: 'PUT' });
      if (!res.ok) return;
      const data = await res.json();
      setRules((prev) => prev.map((r) => (r.id === id ? { ...r, enabled: data.enabled } : r)));
    } catch (e) {
      console.warn('Toggle:', e);
    }
  }

  async function deleteRule(id: number) {
    if (!confirm('Delete this rule?')) return;
    try {
      await fetch(`/api/rules/${id}`, { method: 'DELETE' });
      await refreshRules();
    } catch (e) {
      console.warn('Delete:', e);
    }
  }

  async function handleDragEnd(event: DragEndEvent) {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    const oldIndex = rules.findIndex((r) => r.id === active.id);
    const newIndex = rules.findIndex((r) => r.id === over.id);
    const reordered = arrayMove(rules, oldIndex, newIndex);
    setRules(reordered);
    try {
      await fetch('/api/rules/reorder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: reordered.map((r) => r.id) }),
      });
    } catch (e) {
      console.warn('Reorder:', e);
      await refreshRules();
    }
  }

  function openModal(id: number | null) {
    setEditId(id);
    if (id) {
      const rule = rules.find((r) => r.id === id);
      if (!rule) return;
      setFName(rule.name);
      setFHour(rule.hour);
      setFMinute(rule.minute);
      setFMode(rule.mode || '');
      setFReserve(rule.reserve != null ? String(rule.reserve) : '');
      setFGridCharging(rule.grid_charging == null ? '' : rule.grid_charging ? 'true' : 'false');
      setFGridExport(rule.grid_export || '');
      setFDays(new Set(rule.days));
      setFMonths(new Set(rule.months));
      setFConditions(rule.conditions || []);
      setFEnabled(rule.enabled);
      setFNotes(rule.notes || '');
    } else {
      setFName('');
      setFHour(0);
      setFMinute(0);
      setFMode('');
      setFReserve('');
      setFGridCharging('');
      setFGridExport('');
      setFDays(new Set());
      setFMonths(new Set());
      setFConditions([]);
      setFEnabled(true);
      setFNotes('');
    }
    setModalOpen(true);
  }

  async function saveRule() {
    if (!fName.trim()) {
      alert('Name is required.');
      return;
    }
    if (fDays.size === 0) {
      alert('Select at least one day.');
      return;
    }
    if (fMonths.size === 0) {
      alert('Select at least one month.');
      return;
    }

    const body = {
      name: fName.trim(),
      enabled: fEnabled,
      days: Array.from(fDays),
      months: Array.from(fMonths),
      hour: fHour,
      minute: fMinute,
      mode: fMode || null,
      reserve: fReserve !== '' ? parseInt(fReserve) : null,
      grid_charging: fGridCharging === '' ? null : fGridCharging === 'true',
      grid_export: fGridExport || null,
      notes: fNotes.trim() || null,
      conditions: fConditions,
    };

    try {
      const url = editId ? `/api/rules/${editId}` : '/api/rules';
      const method = editId ? 'PUT' : 'POST';
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        alert('Save failed.');
        return;
      }
      setModalOpen(false);
      setInsightsLoaded(false);
      await refreshRules();
    } catch (e) {
      alert('Save error: ' + e);
    }
  }

  function toggleDay(d: number) {
    setFDays((prev) => {
      const next = new Set(prev);
      next.has(d) ? next.delete(d) : next.add(d);
      return next;
    });
  }

  function toggleMonth(m: number) {
    setFMonths((prev) => {
      const next = new Set(prev);
      next.has(m) ? next.delete(m) : next.add(m);
      return next;
    });
  }

  function addCondition() {
    setFConditions((prev) => [...prev, { logic: 'AND', type: 'battery_pct', operator: '>', value: 0 }]);
  }

  function updateCondition(idx: number, field: keyof Condition, val: string | number) {
    setFConditions((prev) => prev.map((c, i) => (i === idx ? { ...c, [field]: val } : c)));
  }

  function removeCondition(idx: number) {
    setFConditions((prev) => prev.filter((_, i) => i !== idx));
  }

  // ── Insights drawer ──
  async function handleToggleInsights() {
    const opening = !insightsOpen;
    setInsightsOpen(opening);

    if (opening && !insightsLoaded) {
      await fetchInsights();
    }
  }

  async function fetchInsights(forceRefresh: boolean = false) {
    setInsightsHtml('<div class="ai-loading-pulse" id="ai-thinking">Analyzing with Rules…</div>');
    setInsightsElapsed('');

    let idx = 0;
    if (thinkingRef.current) clearInterval(thinkingRef.current);
    thinkingRef.current = setInterval(() => {
      idx = (idx + 1) % THINKING_TERMS.length;
      const el = document.getElementById('ai-thinking');
      if (el) el.textContent = 'Analyzing with ' + THINKING_TERMS[idx] + '…';
    }, 1800);

    const stopThinking = () => {
      if (thinkingRef.current) {
        clearInterval(thinkingRef.current);
        thinkingRef.current = null;
      }
    };

    const t0 = Date.now();
    try {
      const res = await fetch('/api/rules/ai-insights' + (forceRefresh ? '?refresh=1' : ''), { method: 'POST' });
      stopThinking();
      if (cancelledRef.current) return;
      const elapsed = ((Date.now() - t0) / 1000).toFixed(1);
      const data = await res.json();
      if (cancelledRef.current) return;

      if (data.ok) {
        const now = new Date();
        const timeStr = now.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
        const cached = data.cached ? ' (cached)' : '';
        const providerTag = data.provider === 'azure_openai' ? ' · via Azure' : '';
        setInsightsElapsed(elapsed + 's · ' + timeStr + cached + providerTag);
        const staleHtml = data.stale
          ? '<div class="ai-error" style="margin-bottom:12px">⚠ AI providers unavailable — showing cached analysis from ' +
            (data.stale_age_min || '?') + ' min ago.</div>'
          : '';
        const tableHtml = data.projection_table
          ? '<h3>True-up Projection</h3><div class="ai-content">' + mdToHtml(data.projection_table) + '</div><hr>'
          : '';
        const optHtml = data.optimized_table
          ? '<h3>Projected True-Up After Changes</h3><div class="ai-content">' + mdToHtml(data.optimized_table) + '</div>'
          : '';
        setInsightsHtml(staleHtml + tableHtml + '<div class="ai-content">' + mdToHtml(data.insights) + '</div>' + optHtml);
      } else {
        setInsightsHtml(
          '<div class="ai-error">' + (data.error || 'AI error') + '</div>'
        );
      }
      setInsightsLoaded(true);
    } catch {
      stopThinking();
      if (cancelledRef.current) return;
      setInsightsHtml('<div class="ai-error">Could not reach Gemini API.</div>');
      setInsightsLoaded(true);
    }
  }

  // ── Rate card rendering ──
  const fmt3 = (v?: number) => (v != null ? '$' + Number(v).toFixed(3) : '\u2014');

  // nowTick triggers re-render every minute; using it here keeps `now` fresh.
  void nowTick;
  const now = new Date();
  const h = now.getHours();
  const mon = now.getMonth() + 1;
  const dow = now.getDay();
  const isSummer = [6, 7, 8, 9, 10].includes(mon);
  const isWeekend = dow === 0 || dow === 6;
  const todayISO = now.toISOString().slice(0, 10);
  const isHoliday = rates?.holidays?.includes(todayISO) || false;
  const season = isSummer ? 'summer' : 'winter';
  const period = rates ? touPeriod(h, mon, isSummer, isWeekend || isHoliday, rates.tou_periods) : 'off_peak';

  const periodLabels: Record<string, string> = { on_peak: 'ON-PEAK', off_peak: 'OFF-PEAK', super_off_peak: 'SUPER OFF-PEAK' };
  const periodAccents: Record<string, string> = { on_peak: 'var(--amber)', off_peak: 'var(--green)', super_off_peak: 'var(--blue)' };
  const accentColor = periodAccents[period];


  function rateCellClass(cellPeriod: string, cellSeason: string): string {
    const classes: string[] = [];
    if (cellSeason === season) {
      classes.push('rate-td-season-active', cellSeason);
    }
    if (cellSeason === season && cellPeriod === period) {
      classes.push('rate-cell-now', cellPeriod);
    }
    return classes.join(' ');
  }

  return (
    <>
      <div id="page-rules" className="page active">
        <div className="rules-toolbar">
          <div className="page-title">Powerwall Rules</div>
          <div className="rules-toolbar-btns">
            <button className="btn-insights" onClick={handleToggleInsights}>
              &#10022; Insights
            </button>
            <button className="btn-add" onClick={() => openModal(null)}>
              + Add Rule
            </button>
          </div>
        </div>

        {/* Rate card */}
        <div className="rate-card">
          <div style={{ display: 'flex', gap: 16, alignItems: 'flex-start' }}>
            <div style={{ flex: '1 1 0', minWidth: 0 }}>
              <div className="rate-card-header">
                <span className="rate-card-title">SDG&amp;E {rates?.schedule_label || 'EV-TOU-2'}</span>
                <span className="rate-now-badge" style={{ color: accentColor }}>
                  NOW: {periodLabels[period] || '\u2014'}
                </span>
              </div>
              <table className="rate-table">
              <thead>
                <tr>
                  <th>Period</th>
                  <th id="rate-th-summer" className={isSummer ? 'rate-season-active' : ''}>Summer</th>
                  <th id="rate-th-winter" className={!isSummer ? 'rate-season-active' : ''}>Winter</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                <tr
                  id="rate-row-on-peak"
                  data-period="on_peak"
                  className={period === 'on_peak' ? 'rate-active' : ''}
                >
                  <td>On-peak</td>
                  <td className={rateCellClass('on_peak', 'summer')}>{fmt3(rates?.summer_on_peak)}</td>
                  <td className={rateCellClass('on_peak', 'winter')}>{fmt3(rates?.winter_on_peak)}</td>
                  <td>4pm &ndash; 9pm daily</td>
                </tr>
                <tr
                  id="rate-row-off-peak"
                  data-period="off_peak"
                  className={period === 'off_peak' ? 'rate-active' : ''}
                >
                  <td>Off-peak</td>
                  <td className={rateCellClass('off_peak', 'summer')}>{fmt3(rates?.summer_off_peak)}</td>
                  <td className={rateCellClass('off_peak', 'winter')}>{fmt3(rates?.winter_off_peak)}</td>
                  <td>all other hours</td>
                </tr>
                <tr
                  id="rate-row-super-off-peak"
                  data-period="super_off_peak"
                  className={period === 'super_off_peak' ? 'rate-active' : ''}
                >
                  <td>Super off-peak</td>
                  <td className={rateCellClass('super_off_peak', 'summer')}>{fmt3(rates?.summer_super_off_peak)}</td>
                  <td className={rateCellClass('super_off_peak', 'winter')}>{fmt3(rates?.winter_super_off_peak)}</td>
                  <td>wd: midnight&ndash;6am &amp; 10am&ndash;2pm<br/>wknd: midnight&ndash;2pm</td>
                </tr>
              </tbody>
            </table>
            </div>

            {/* Today's firing actions (embedded right side) */}
            <div style={{ flex: '1 1 0', minWidth: 0, borderLeft: '0.5px solid var(--border)', paddingLeft: 14 }}>
              <div style={{ marginBottom: 4 }}>
                <span style={{ color: 'var(--dim)', textTransform: 'uppercase', letterSpacing: '0.07em', fontSize: '0.75rem' }}>
                  Today&apos;s Actions
                </span>
              </div>
              {(() => {
                const firing = todaysFiringRules(rules);
                if (firing.length === 0) {
                  return (
                    <div style={{ color: 'var(--very-dim)', fontSize: '0.78rem', padding: '4px 0' }}>
                      No rules fire today.
                    </div>
                  );
                }
                const now = new Date();
                const nowMin = now.getHours() * 60 + now.getMinutes();
                // Find index of the most recent rule whose time has already passed
                let activeIdx = -1;
                firing.forEach((r, i) => {
                  if (r.hour * 60 + r.minute <= nowMin) activeIdx = i;
                });
                const half = Math.ceil(firing.length / 2);
                const cols = [firing.slice(0, half), firing.slice(half)];
                const renderCol = (items: typeof firing, offset: number) => (
                  <table className="rate-table" style={{ width: 'auto' }}>
                    <tbody>
                      {items.map((r, i) => {
                        const isActive = offset + i === activeIdx;
                        return (
                          <tr key={r.id}>
                            <td style={{
                              whiteSpace: 'nowrap',
                              width: '70px',
                              borderLeft: isActive ? '2px solid var(--purple, #A87CFF)' : undefined,
                              color: isActive ? 'var(--text)' : undefined,
                              fontWeight: isActive ? 600 : undefined,
                            }}>
                              {fmtTime12(r.hour, r.minute)}
                            </td>
                            <td style={{
                              color: isActive ? 'var(--text)' : 'var(--dim)',
                              fontSize: '0.78rem',
                              fontWeight: isActive ? 600 : undefined,
                            }}>
                              {describeRuleAction(r)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                );
                return (
                  <div style={{ display: 'flex', gap: 32, alignItems: 'flex-start' }}>
                    {cols.map((col, ci) => renderCol(col, ci * half))}
                  </div>
                );
              })()}
            </div>
          </div>
        </div>

        {/* Rules table */}
        <div className="rules-table-wrap">
          <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={handleDragEnd}>
            <SortableContext items={rules.map((r) => r.id)} strategy={verticalListSortingStrategy}>
              <table className="rules-table">
                <thead>
                  <tr>
                    <th style={{ width: 28 }}></th>
                    <th>Name</th>
                    <th>Next Fire</th>
                    <th>Actions</th>
                    <th>Mode</th>
                    <th>Reserve</th>
                  </tr>
                </thead>
                <tbody>
                  {rules.length === 0 ? (
                    <tr>
                      <td colSpan={6} style={{ color: 'var(--very-dim)', padding: '20px' }}>
                        No rules defined.
                      </td>
                    </tr>
                  ) : (
                    rules.map((r) => (
                      <SortableRow
                        key={r.id}
                        rule={r}
                        nextFire={nextFireForRule(r, new Set(rates?.holidays ?? []))}
                        onEdit={openModal}
                        onDelete={deleteRule}
                      />
                    ))
                  )}
                </tbody>
              </table>
            </SortableContext>
          </DndContext>
        </div>
      </div>

      {/* Insights Drawer */}
      <div
        className={`insights-backdrop${insightsOpen ? ' open' : ''}`}
        onClick={() => setInsightsOpen(false)}
      />
      <div
        className={`insights-drawer${insightsOpen ? ' open' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-label="AI Insights"
      >
        <div className="insights-header">
          <span className="insights-title">
            &#10022; Insights{' '}
            <span className="insights-elapsed">{insightsElapsed}</span>
          </span>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button
              className="insights-close"
              onClick={() => fetchInsights(true)}
              title="Refresh insights (calls Gemini)"
              style={{ fontSize: '0.95rem', padding: '4px 10px', width: 'auto' }}
            >
              Refresh
            </button>
            <button className="insights-close" onClick={() => setInsightsOpen(false)}>
              &times;
            </button>
          </div>
        </div>
        <div className="insights-scroll">
          <div
            className="insights-body"
            dangerouslySetInnerHTML={{
              __html: insightsHtml || '<div class="ai-loading-pulse">Analyzing with Gemini\u2026</div>',
            }}
          />
        </div>
      </div>

      {/* Rule Edit Modal */}
      {modalOpen && (
        <div
          className="modal-backdrop open"
          onClick={(e) => { if (e.target === e.currentTarget) setModalOpen(false); }}
        >
          <div className="modal">
            <div className="modal-title" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span>{editId ? 'Edit Rule' : 'Add Rule'}</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ color: fEnabled ? 'var(--text)' : 'var(--dim)', fontSize: '0.82rem', fontWeight: 400 }}>
                  {fEnabled ? 'Enabled' : 'Disabled'}
                </span>
                <label className="toggle">
                  <input type="checkbox" checked={fEnabled} onChange={(e) => setFEnabled(e.target.checked)} />
                  <span className="toggle-slider" />
                </label>
              </div>
            </div>

            <div className="form-grid">
              <div className="form-group full">
                <label className="form-label">Name</label>
                <input className="form-input" type="text" placeholder="Rule name" value={fName} onChange={(e) => setFName(e.target.value)} />
              </div>

              <div className="form-group full">
                <label className="form-label">Days</label>
                <div className="day-grid">
                  {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((lbl, i) => (
                    <button
                      key={i}
                      type="button"
                      className={`day-btn${fDays.has(i) ? ' selected' : ''}`}
                      onClick={() => toggleDay(i)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>

              <div className="form-group full">
                <label className="form-label">Months</label>
                <div className="month-grid">
                  {['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'].map((lbl, i) => (
                    <button
                      key={i + 1}
                      type="button"
                      className={`month-btn${fMonths.has(i + 1) ? ' selected' : ''}`}
                      onClick={() => toggleMonth(i + 1)}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>

              <div className="form-group">
                <label className="form-label">Hour (0&ndash;23)</label>
                <input className="form-input" type="number" min={0} max={23} value={fHour} onChange={(e) => setFHour(parseInt(e.target.value) || 0)} />
              </div>
              <div className="form-group">
                <label className="form-label">Minute</label>
                <select className="form-select" value={fMinute} onChange={(e) => setFMinute(parseInt(e.target.value))}>
                  <option value={0}>:00</option>
                  <option value={15}>:15</option>
                  <option value={30}>:30</option>
                  <option value={45}>:45</option>
                </select>
              </div>

              <div className="form-group">
                <label className="form-label">Mode</label>
                <select className="form-select" value={fMode} onChange={(e) => setFMode(e.target.value)}>
                  <option value="">(no change)</option>
                  <option value="self_consumption">Self-Powered</option>
                  <option value="autonomous">Time-Based Control</option>
                  <option value="backup">Backup</option>
                </select>
              </div>
              <div className="form-group">
                <label className="form-label">Reserve %</label>
                <input className="form-input" type="number" min={0} max={100} placeholder="(no change)" value={fReserve} onChange={(e) => setFReserve(e.target.value)} />
              </div>

              <div className="form-group">
                <label className="form-label">Grid Charging</label>
                <select className="form-select" value={fGridCharging} onChange={(e) => setFGridCharging(e.target.value)}>
                  <option value="">(no change)</option>
                  <option value="true">On</option>
                  <option value="false">Off</option>
                </select>
              </div>
              <div className="form-group">
                <label className="form-label">Grid Export</label>
                <select className="form-select" value={fGridExport} onChange={(e) => setFGridExport(e.target.value)}>
                  <option value="">(no change)</option>
                  <option value="battery_ok">Solar + Battery</option>
                  <option value="pv_only">Solar Only</option>
                </select>
              </div>

              <div className="form-group full">
                <label className="form-label">Conditions</label>
                <div className="cond-list">
                  {fConditions.map((c, idx) => (
                    <div key={idx} className="cond-row">
                      <select className="form-select" value={c.logic} onChange={(e) => updateCondition(idx, 'logic', e.target.value)}>
                        <option value="AND">AND</option>
                        <option value="OR">OR</option>
                      </select>
                      <select className="form-select" value={c.type} onChange={(e) => updateCondition(idx, 'type', e.target.value)}>
                        <option value="battery_pct">Battery %</option>
                        <option value="net_cost">Net Cost Today ($)</option>
                        <option value="net_cost_ytd">Net Cost YTD ($)</option>
                        <option value="today_solar_kwh">Today Solar Forecast (kWh)</option>
                        <option value="tomorrow_solar_kwh">Tomorrow Solar Forecast (kWh)</option>
                      </select>
                      <select className="form-select" value={c.operator} onChange={(e) => updateCondition(idx, 'operator', e.target.value)}>
                        <option value="&gt;">&gt;</option>
                        <option value="&lt;">&lt;</option>
                        <option value="&gt;=">&gt;=</option>
                        <option value="&lt;=">&lt;=</option>
                      </select>
                      <input className="form-input" type="number" min={0} max={100} value={c.value} onChange={(e) => updateCondition(idx, 'value', parseFloat(e.target.value) || 0)} placeholder="0" />
                      <button type="button" className="btn-remove-cond" onClick={() => removeCondition(idx)}>
                        &times;
                      </button>
                    </div>
                  ))}
                </div>
                <button type="button" className="btn-add-cond" onClick={addCondition}>
                  + Add Condition
                </button>
              </div>
            </div>

              <div className="form-group full" style={{ marginTop: 4 }}>
                <label className="form-label">Intent notes</label>
                <textarea
                  rows={3}
                  placeholder="What is this rule doing and why?"
                  value={fNotes}
                  onChange={(e) => setFNotes(e.target.value)}
                  style={{
                    width: '100%', marginTop: 4, background: 'var(--surface)',
                    color: 'var(--text)', border: '1px solid var(--border)',
                    borderRadius: 4, padding: '6px 8px', fontSize: '0.82rem',
                    resize: 'vertical', fontFamily: 'inherit',
                  }}
                />
              </div>

            <div className="modal-footer">
              <button className="btn-cancel" onClick={() => setModalOpen(false)}>Cancel</button>
              <button className="btn-save" onClick={saveRule}>Save</button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
