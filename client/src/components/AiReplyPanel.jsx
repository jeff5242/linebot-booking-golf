// 後台「🤖 AI 回覆」分頁：
// 1. 固定答案：員工編輯 AI 回答客人時用的答案（繞場費、入會方案、設施…）。
// 2. 轉給員工的清單：AI 回答不了、記下來交給員工處理的需求。
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
    CATEGORY_LABELS, SOURCE_LABELS, HANDOFF_FILTERS,
    toDraftRows, toFaqItems, isFaqDirty, findFaqProblem, filterHandoffs, formatTaiwanTime,
    AUDIENCE_OPTIONS, textToPhones, phonesToText, lineReplyStatus,
} from '../utils/aiReply';
import { fetchFaq, saveFaq, fetchHandoffs, saveHandoffStatus, fetchLineConfig, saveLineConfig } from '../utils/aiReplyApi';

const GREEN = '#1f6f52';
const RED = '#dc2626';
const MUTED = '#6b7280';
const BORDER = '#e5e7eb';
const HANDOFF_REFRESH_MS = 60 * 1000;
const SAVED_MESSAGE_MS = 2500;
const CONFLICT_STATUS = 409;
const NOT_DEPLOYED_STATUS = 404;

const SECTIONS = [
    { key: 'handoffs', label: '轉給員工的清單' },
    { key: 'faq', label: '固定答案' },
    { key: 'line', label: 'LINE 自動回覆' },
];

const card = { background: '#fff', border: `1px solid ${BORDER}`, borderRadius: 12, padding: 16 };
const input = { width: '100%', boxSizing: 'border-box', border: '1px solid #d1d5db', borderRadius: 8, padding: '8px 10px', fontSize: 15, fontFamily: 'inherit' };
const fieldLabel = { display: 'block', fontSize: 13, fontWeight: 700, color: '#374151', marginBottom: 4 };
const primaryBtn = { background: GREEN, color: '#fff', border: 'none', borderRadius: 8, padding: '10px 20px', fontWeight: 700, cursor: 'pointer', minHeight: 44, fontSize: 15 };
const plainBtn = { background: '#fff', color: '#374151', border: '1px solid #d1d5db', borderRadius: 8, padding: '8px 14px', cursor: 'pointer', minHeight: 40, fontSize: 14 };

let rowSeq = 0;
const makeRowId = () => `row_${++rowSeq}`;
const emptyRow = () => ({ rowId: makeRowId(), topic: '', keywordsText: '', answer: '' });

const PAUSE_OPTIONS = [
    { v: 0, l: '不暫停' }, { v: 30, l: '30 分鐘' }, { v: 60, l: '1 小時' },
    { v: 180, l: '3 小時' }, { v: 480, l: '8 小時' }, { v: 1440, l: '24 小時' },
];
const LIMIT_OPTIONS = [5, 10, 20, 50, 100];

const loadErrorText = (err) => (err.status === NOT_DEPLOYED_STATUS
    ? '後端還沒有更新到支援這個分頁的版本。請先部署後端。'
    : err.message);

function ErrorBox({ children }) {
    return <div role="alert" style={{ color: RED, fontSize: 14, padding: '10px 12px', background: '#fef2f2', borderRadius: 8 }}>{children}</div>;
}

// ── 固定答案 ──

function FaqRow({ row, index, onChange, onRemove }) {
    const id = (name) => `faq-${row.rowId}-${name}`;
    const set = (field) => (e) => onChange(row.rowId, field, e.target.value);
    return (
        <div style={{ border: `1px solid ${BORDER}`, borderRadius: 10, padding: 12, display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <b style={{ fontSize: 14, color: MUTED }}>第 {index + 1} 筆</b>
                <button type="button" onClick={() => onRemove(row.rowId)} style={{ ...plainBtn, color: RED, borderColor: '#fecaca' }}
                    aria-label={`刪除第 ${index + 1} 筆${row.topic ? `（${row.topic}）` : ''}`}>刪除</button>
            </div>
            <div>
                <label htmlFor={id('topic')} style={fieldLabel}>主題</label>
                <input id={id('topic')} value={row.topic} onChange={set('topic')} maxLength={40} placeholder="例：繞場費" style={input} />
            </div>
            <div>
                <label htmlFor={id('keywords')} style={fieldLabel}>客人可能用的說法（可以不填）</label>
                <input id={id('keywords')} value={row.keywordsText} onChange={set('keywordsText')} placeholder="例：陪打、不打球、觀摩（用頓號分開）" style={input} />
            </div>
            <div>
                <label htmlFor={id('answer')} style={fieldLabel}>答案</label>
                <textarea id={id('answer')} value={row.answer} onChange={set('answer')} maxLength={1000} rows={3}
                    placeholder="AI 會照這段內容回答客人" style={{ ...input, resize: 'vertical' }} />
            </div>
        </div>
    );
}

function FaqSection() {
    const [rows, setRows] = useState(null);
    const [saved, setSaved] = useState({ items: [], updatedAt: null, updatedBy: null });
    const [loadError, setLoadError] = useState('');
    const [saving, setSaving] = useState(false);
    const [msg, setMsg] = useState({ ok: true, text: '' });

    const load = useCallback(async () => {
        setLoadError('');
        try {
            const data = await fetchFaq();
            setSaved({ items: data.items || [], updatedAt: data.updatedAt || null, updatedBy: data.updatedBy || null });
            setRows(toDraftRows(data.items, makeRowId));
            setMsg({ ok: true, text: '' });
        } catch (err) {
            setLoadError(loadErrorText(err));
        }
    }, []);

    useEffect(() => { load(); }, [load]);

    const dirty = rows ? isFaqDirty(rows, saved.items) : false;

    // 有沒存的修改時，關掉或重新整理頁面前先提醒
    useEffect(() => {
        if (!dirty) return undefined;
        const warn = (e) => { e.preventDefault(); e.returnValue = ''; };
        window.addEventListener('beforeunload', warn);
        return () => window.removeEventListener('beforeunload', warn);
    }, [dirty]);

    // 內容一改，上一次的錯誤訊息就不適用了
    const clearProblem = () => setMsg(m => (m.ok || m.conflict ? m : { ok: true, text: '' }));
    const changeRow = (rowId, field, value) => { clearProblem(); setRows(list => list.map(r => (r.rowId === rowId ? { ...r, [field]: value } : r))); };
    const removeRow = (rowId) => { clearProblem(); setRows(list => list.filter(r => r.rowId !== rowId)); };
    const addRow = () => { clearProblem(); setRows(list => [...list, emptyRow()]); };

    const save = async () => {
        const problem = findFaqProblem(rows);
        if (problem) { setMsg({ ok: false, text: problem }); return; }
        setSaving(true);
        setMsg({ ok: true, text: '' });
        try {
            const data = await saveFaq(toFaqItems(rows), saved.updatedAt);
            setSaved({ items: data.items, updatedAt: data.updatedAt, updatedBy: data.updatedBy || null });
            setRows(toDraftRows(data.items, makeRowId));
            setMsg({ ok: true, text: '已儲存。AI 從下一個問題開始用新的答案。' });
            setTimeout(() => setMsg(m => (m.ok ? { ok: true, text: '' } : m)), SAVED_MESSAGE_MS);
        } catch (err) {
            setMsg({ ok: false, text: err.message, conflict: err.status === CONFLICT_STATUS });
        } finally {
            setSaving(false);
        }
    };

    if (loadError) return <div style={card}><ErrorBox>{loadError}</ErrorBox><button type="button" onClick={load} style={{ ...plainBtn, marginTop: 10 }}>再試一次</button></div>;
    if (!rows) return <div style={{ ...card, color: MUTED }}>載入中…</div>;

    return (
        <div style={{ ...card, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 14, color: MUTED, lineHeight: 1.6 }}>
                客人問到這裡的主題時，AI 會照你寫的答案回答。這裡沒有的主題，AI 不會自己編答案，會記到「轉給員工的清單」。
                空位和擊球費用不用寫在這裡，AI 會直接查預約系統和費率表。
            </div>

            {rows.length === 0 && (
                <div style={{ padding: 20, textAlign: 'center', color: MUTED, border: `1px dashed ${BORDER}`, borderRadius: 10 }}>
                    還沒有固定答案。按「新增一筆」開始。
                </div>
            )}
            {rows.map((row, index) => <FaqRow key={row.rowId} row={row} index={index} onChange={changeRow} onRemove={removeRow} />)}

            <div><button type="button" onClick={addRow} style={plainBtn}>＋ 新增一筆</button></div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', borderTop: `1px solid ${BORDER}`, paddingTop: 12 }}>
                <button type="button" onClick={save} disabled={saving || !dirty} style={{ ...primaryBtn, opacity: saving || !dirty ? 0.5 : 1, cursor: saving || !dirty ? 'default' : 'pointer' }}>
                    {saving ? '儲存中…' : '儲存'}
                </button>
                {dirty && !msg.text && <span style={{ fontSize: 13, color: '#b45309' }}>有修改還沒儲存</span>}
                {msg.text && <span role={msg.ok ? 'status' : 'alert'} style={{ fontSize: 14, color: msg.ok ? GREEN : RED }}>{msg.text}</span>}
                {msg.conflict && <button type="button" onClick={load} style={plainBtn}>重新整理（放棄這次修改）</button>}
            </div>
            {saved.updatedAt && (
                <div style={{ fontSize: 12, color: '#9ca3af' }}>
                    上次儲存：{formatTaiwanTime(saved.updatedAt)}{saved.updatedBy ? ` · ${saved.updatedBy}` : ''}
                </div>
            )}
        </div>
    );
}

// ── 轉給員工的清單 ──

function HandoffItem({ item, busy, onToggle }) {
    const done = item.status === 'done';
    return (
        <li style={{ border: `1px solid ${BORDER}`, borderRadius: 10, padding: 12, display: 'flex', gap: 12, alignItems: 'flex-start', justifyContent: 'space-between', flexWrap: 'wrap', background: done ? '#f9fafb' : '#fff' }}>
            <div style={{ flex: '1 1 240px', minWidth: 0 }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', fontSize: 13, color: MUTED, marginBottom: 6 }}>
                    <span style={{ background: done ? '#e5e7eb' : '#fef3c7', color: done ? '#4b5563' : '#92400e', borderRadius: 999, padding: '2px 10px', fontWeight: 700 }}>
                        {done ? '已處理' : '待處理'}
                    </span>
                    <span style={{ fontWeight: 700, color: '#374151' }}>{CATEGORY_LABELS[item.category] || CATEGORY_LABELS.other}</span>
                    <span>{formatTaiwanTime(item.at)}</span>
                    {item.source && <span>來源：{SOURCE_LABELS[item.source] || item.source}</span>}
                    {item.customer && <span style={{ color: '#374151' }}>客人：{item.customer}</span>}
                </div>
                <div style={{ fontSize: 15, color: done ? MUTED : '#111827', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', lineHeight: 1.6 }}>{item.summary}</div>
                {done && (item.handledAt || item.handledBy) && (
                    <div style={{ fontSize: 12, color: '#9ca3af', marginTop: 6 }}>
                        {formatTaiwanTime(item.handledAt)}{item.handledBy ? ` · ${item.handledBy}` : ''} 標成已處理
                    </div>
                )}
            </div>
            <button type="button" disabled={busy} onClick={() => onToggle(item)}
                style={done ? { ...plainBtn, opacity: busy ? 0.5 : 1 } : { ...primaryBtn, minHeight: 40, padding: '8px 16px', fontSize: 14, opacity: busy ? 0.5 : 1 }}>
                {done ? '改回待處理' : '標成已處理'}
            </button>
        </li>
    );
}

function HandoffSection({ onCounts }) {
    const [data, setData] = useState(null);
    const [filter, setFilter] = useState('open');
    const [error, setError] = useState('');
    const [busyId, setBusyId] = useState(null);
    const alive = useRef(true);

    const apply = useCallback((next) => {
        if (!alive.current) return;
        setData(next);
        onCounts(next.counts);
    }, [onCounts]);

    const load = useCallback(async () => {
        try {
            apply(await fetchHandoffs());
            if (alive.current) setError('');
        } catch (err) {
            if (alive.current) setError(loadErrorText(err));
        }
    }, [apply]);

    useEffect(() => {
        alive.current = true;
        load();
        const timer = setInterval(load, HANDOFF_REFRESH_MS);
        return () => { alive.current = false; clearInterval(timer); };
    }, [load]);

    const toggle = async (item) => {
        setBusyId(item.id);
        try {
            apply(await saveHandoffStatus(item.id, item.status === 'done' ? 'open' : 'done'));
            setError('');
        } catch (err) {
            setError(err.message);
            load();
        } finally {
            if (alive.current) setBusyId(null);
        }
    };

    if (!data && error) return <div style={card}><ErrorBox>{error}</ErrorBox><button type="button" onClick={load} style={{ ...plainBtn, marginTop: 10 }}>再試一次</button></div>;
    if (!data) return <div style={{ ...card, color: MUTED }}>載入中…</div>;

    const shown = filterHandoffs(data.items, filter);
    const countOf = { open: data.counts.open, done: data.counts.done, all: data.counts.total };
    const emptyText = { open: '目前沒有待處理的需求。', done: '還沒有標成已處理的紀錄。', all: 'AI 還沒有轉任何需求給員工。' }[filter];

    return (
        <div style={{ ...card, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ fontSize: 14, color: MUTED, lineHeight: 1.6 }}>
                AI 回答不了的需求會記在這裡。處理完按「標成已處理」。清單只留最新的 300 筆，每分鐘自動更新。
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                {HANDOFF_FILTERS.map(f => (
                    <button key={f.key} type="button" aria-pressed={filter === f.key} onClick={() => setFilter(f.key)}
                        style={{ ...plainBtn, fontWeight: 700, background: filter === f.key ? GREEN : '#fff', color: filter === f.key ? '#fff' : '#374151', borderColor: filter === f.key ? GREEN : '#d1d5db' }}>
                        {f.label} {countOf[f.key]}
                    </button>
                ))}
                <button type="button" onClick={load} style={{ ...plainBtn, marginLeft: 'auto' }}>重新整理</button>
            </div>
            {error && <ErrorBox>{error}</ErrorBox>}
            {shown.length === 0
                ? <div style={{ padding: 24, textAlign: 'center', color: MUTED, border: `1px dashed ${BORDER}`, borderRadius: 10 }}>{emptyText}</div>
                : (
                    <ul style={{ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {shown.map(item => <HandoffItem key={item.id} item={item} busy={busyId === item.id} onToggle={toggle} />)}
                    </ul>
                )}
        </div>
    );
}

// ── LINE 自動回覆設定 ──

const STATUS_COLORS = {
    off: { bg: '#f3f4f6', fg: '#374151' },
    warn: { bg: '#fef3c7', fg: '#92400e' },
    on: { bg: '#e7f3ee', fg: GREEN },
};
const settingBox = { border: `1px solid ${BORDER}`, borderRadius: 10, padding: 12, display: 'flex', flexDirection: 'column', gap: 8 };
const hint = { fontSize: 13, color: MUTED, lineHeight: 1.6 };

function LineSection() {
    const [cfg, setCfg] = useState(null);
    const [saved, setSaved] = useState(null);
    const [phonesText, setPhonesText] = useState('');
    const [apiKeyConfigured, setApiKeyConfigured] = useState(false);
    const [loadError, setLoadError] = useState('');
    const [saving, setSaving] = useState(false);
    const [msg, setMsg] = useState({ ok: true, text: '' });

    const apply = useCallback((data) => {
        setCfg(data.config);
        setSaved(data.config);
        setPhonesText(phonesToText(data.config.testerPhones));
        setApiKeyConfigured(Boolean(data.apiKeyConfigured));
    }, []);

    const load = useCallback(async () => {
        setLoadError('');
        try { apply(await fetchLineConfig()); } catch (err) { setLoadError(loadErrorText(err)); }
    }, [apply]);

    useEffect(() => { load(); }, [load]);

    if (loadError) return <div style={card}><ErrorBox>{loadError}</ErrorBox><button type="button" onClick={load} style={{ ...plainBtn, marginTop: 10 }}>再試一次</button></div>;
    if (!cfg) return <div style={{ ...card, color: MUTED }}>載入中…</div>;

    const draft = { ...cfg, testerPhones: textToPhones(phonesText) };
    const dirty = JSON.stringify(draft) !== JSON.stringify(saved);
    const status = lineReplyStatus(saved, apiKeyConfigured);
    const tone = STATUS_COLORS[status.tone];
    const set = (field, value) => { setMsg({ ok: true, text: '' }); setCfg(c => ({ ...c, [field]: value })); };

    const save = async () => {
        setSaving(true);
        setMsg({ ok: true, text: '' });
        try {
            apply(await saveLineConfig(draft));
            setMsg({ ok: true, text: '已儲存。最晚 30 秒內套用。' });
        } catch (err) {
            setMsg({ ok: false, text: err.message });
        } finally {
            setSaving(false);
        }
    };

    return (
        <div style={{ ...card, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={hint}>
                開啟後，客人在 LINE 打字問空位、價格、營業時間，由 AI 直接回答。AI 回答不了的需求，會記到「轉給員工的清單」。
                AI 不會幫客人預約、改預約或取消。
            </div>

            <div role="status" style={{ background: tone.bg, color: tone.fg, borderRadius: 8, padding: '10px 12px', fontSize: 14, fontWeight: 700 }}>
                目前狀態：{status.text}
            </div>

            <div style={{ ...settingBox, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 16 }}>
                <div>
                    <label htmlFor="line-ai-enabled" style={{ fontWeight: 700, fontSize: 15 }}>LINE 由 AI 自動回覆</label>
                    <div style={hint}>關閉時，客人打字會收到原本的「服務人員忙線中或已下班」訊息。</div>
                </div>
                <button id="line-ai-enabled" type="button" role="switch" aria-checked={cfg.enabled} onClick={() => set('enabled', !cfg.enabled)}
                    style={{ width: 48, height: 28, borderRadius: 14, border: 'none', padding: 0, background: cfg.enabled ? GREEN : '#cbd5cf', position: 'relative', cursor: 'pointer', flexShrink: 0 }}>
                    <span style={{ position: 'absolute', top: 3, left: cfg.enabled ? 23 : 3, width: 22, height: 22, borderRadius: '50%', background: '#fff', transition: 'left .15s' }} />
                </button>
            </div>

            <fieldset style={{ ...settingBox, margin: 0 }}>
                <legend style={{ fontWeight: 700, fontSize: 15, padding: '0 4px' }}>回覆對象</legend>
                {AUDIENCE_OPTIONS.map(o => (
                    <label key={o.key} style={{ display: 'flex', gap: 10, alignItems: 'flex-start', cursor: 'pointer' }}>
                        <input type="radio" name="line-ai-audience" checked={cfg.audience === o.key} onChange={() => set('audience', o.key)}
                            style={{ width: 18, height: 18, marginTop: 3, accentColor: GREEN }} />
                        <span><b style={{ fontSize: 15 }}>{o.label}</b><span style={{ ...hint, display: 'block' }}>{o.hint}</span></span>
                    </label>
                ))}
                {cfg.audience === 'testers' && (
                    <div>
                        <label htmlFor="line-ai-testers" style={fieldLabel}>測試名單（會員手機，一行一支）</label>
                        <textarea id="line-ai-testers" value={phonesText} rows={3} placeholder="0912345678"
                            onChange={e => { setMsg({ ok: true, text: '' }); setPhonesText(e.target.value); }} style={{ ...input, resize: 'vertical' }} />
                        <div style={hint}>這支手機必須已經在 LINE 註冊成會員。目前 {draft.testerPhones.length} 支。</div>
                    </div>
                )}
            </fieldset>

            <div style={settingBox}>
                <label htmlFor="line-ai-pause" style={{ fontWeight: 700, fontSize: 15 }}>轉給員工後，AI 暫停回覆這位客人多久</label>
                <select id="line-ai-pause" value={cfg.pauseAfterHandoffMinutes} onChange={e => set('pauseAfterHandoffMinutes', Number(e.target.value))} style={{ ...input, maxWidth: 220, minHeight: 40 }}>
                    {PAUSE_OPTIONS.map(o => <option key={o.v} value={o.v}>{o.l}</option>)}
                </select>
                <div style={hint}>員工在 LINE 後台回覆這位客人時，AI 不會插話。暫停期間客人打字，會收到原本的自動回覆。</div>
            </div>

            <div style={settingBox}>
                <label htmlFor="line-ai-limit" style={{ fontWeight: 700, fontSize: 15 }}>每位客人每天最多由 AI 回覆幾則</label>
                <select id="line-ai-limit" value={cfg.dailyLimitPerUser} onChange={e => set('dailyLimitPerUser', Number(e.target.value))} style={{ ...input, maxWidth: 220, minHeight: 40 }}>
                    {LIMIT_OPTIONS.map(v => <option key={v} value={v}>{v} 則</option>)}
                </select>
                <div style={hint}>超過後，當天這位客人打字會收到原本的自動回覆。</div>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap', borderTop: `1px solid ${BORDER}`, paddingTop: 12 }}>
                <button type="button" onClick={save} disabled={saving || !dirty} style={{ ...primaryBtn, opacity: saving || !dirty ? 0.5 : 1, cursor: saving || !dirty ? 'default' : 'pointer' }}>
                    {saving ? '儲存中…' : '儲存設定'}
                </button>
                {dirty && !msg.text && <span style={{ fontSize: 13, color: '#b45309' }}>有修改還沒儲存</span>}
                {msg.text && <span role={msg.ok ? 'status' : 'alert'} style={{ fontSize: 14, color: msg.ok ? GREEN : RED }}>{msg.text}</span>}
            </div>
        </div>
    );
}

export default function AiReplyPanel() {
    const [section, setSection] = useState('handoffs');
    const [counts, setCounts] = useState(null);

    return (
        <div style={{ maxWidth: 880, margin: '0 auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 12 }}>
            <h2 style={{ margin: 0, fontSize: 20, fontWeight: 700 }}>🤖 AI 回覆</h2>
            <div role="tablist" aria-label="AI 回覆" style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {SECTIONS.map(s => {
                    const active = section === s.key;
                    const badge = s.key === 'handoffs' && counts && counts.open > 0 ? counts.open : null;
                    return (
                        <button key={s.key} type="button" role="tab" aria-selected={active} onClick={() => setSection(s.key)}
                            style={{ ...plainBtn, minHeight: 44, fontSize: 15, fontWeight: 700, background: active ? GREEN : '#fff', color: active ? '#fff' : '#374151', borderColor: active ? GREEN : '#d1d5db' }}>
                            {s.label}
                            {badge && <span style={{ marginLeft: 8, background: active ? '#fff' : '#b45309', color: active ? GREEN : '#fff', borderRadius: 999, padding: '1px 8px', fontSize: 13 }}>{badge}</span>}
                        </button>
                    );
                })}
            </div>
            {/* 兩區都保持掛載：切到另一區再切回來，沒存的固定答案不會不見 */}
            <div hidden={section !== 'handoffs'}><HandoffSection onCounts={setCounts} /></div>
            <div hidden={section !== 'faq'}><FaqSection /></div>
            <div hidden={section !== 'line'}><LineSection /></div>
        </div>
    );
}
