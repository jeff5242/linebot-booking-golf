import React, { useEffect, useState } from 'react';
import { format } from 'date-fns';
import { Calendar } from '../components/Calendar';
import { generateDailySlots, isSlotAvailable, golferTypeToTier } from '../utils/golfLogic';
import { supabase } from '../supabase';
import { useNavigate } from 'react-router-dom';
import { sendLiffMessage } from '../utils/liffHelper';

// 一組滿編人數；未滿時球場可安排併組
const FULL_GROUP_SIZE = 4;
const UNDER_FULL_GROUP_NOTICE = '本組未滿 4 人，球場將視當日情況安排併組。';

export function Booking() {
    const navigate = useNavigate();
    const [selectedDate, setSelectedDate] = useState(new Date());
    const [selectedHoles, setSelectedHoles] = useState(18);
    const [bookings, setBookings] = useState([]);
    const [loading, setLoading] = useState(false);
    const [userName, setUserName] = useState('');
    const [settings, setSettings] = useState(null); // System settings

    // Player Details State
    const [showPlayerModal, setShowPlayerModal] = useState(false);
    const [pendingTime, setPendingTime] = useState(null);
    const [playersCount, setPlayersCount] = useState(4);
    const [players, setPlayers] = useState([
        { name: '', phone: '' },
        { name: '', phone: '' },
        { name: '', phone: '' },
        { name: '', phone: '' }
    ]);

    // Error/Success Message Modal
    const [showMessageModal, setShowMessageModal] = useState(false);
    const [messageContent, setMessageContent] = useState({ type: 'error', message: '' });

    // Waitlist Modal State
    const [showWaitlistModal, setShowWaitlistModal] = useState(false);
    const [waitlistPeakType, setWaitlistPeakType] = useState(null); // 'peak_a' or 'peak_b'

    // Service Options
    const [needsCart, setNeedsCart] = useState(true);
    const [needsCaddie, setNeedsCaddie] = useState(false);

    // Rate Config & User Tier
    const [rateConfig, setRateConfig] = useState(null);
    const [userGolferType, setUserGolferType] = useState('來賓');

    // 營運日曆狀態
    const [dateStatus, setDateStatus] = useState(null);

    // 散客自動併組：候選組別選擇（null=不顯示）。{ groups:[], force:bool }
    const [mergeChoice, setMergeChoice] = useState(null);
    // 未滿 4 人的併組同意視窗
    const [showMergeConsent, setShowMergeConsent] = useState(false);

    // Load Main User Info and Settings
    useEffect(() => {
        document.title = '預約球場';
        // sendLiffMessage('開始預約'); // 移除：節省 LINE 推播額度
        loadMainUser();
        fetchSettings();
        fetchRateConfig();
        // Load user name for header
        const name = localStorage.getItem('golf_user_name');
        if (name) setUserName(name);
    }, []);

    const fetchSettings = async () => {
        try {
            const apiUrl = import.meta.env.VITE_API_URL || '';
            const res = await fetch(`${apiUrl}/api/settings`);
            const data = await res.json();
            if (res.ok) setSettings(data);
        } catch (err) {
            console.error('Failed to load settings:', err);
            // Fallback to defaults
            setSettings({
                interval: 10,
                turn_time: 120,
                peak_a: { start: '05:30', end: '07:30' },
                peak_b: { start: '11:30', end: '12:30' }
            });
        }
    };

    const fetchRateConfig = async () => {
        try {
            const apiUrl = import.meta.env.VITE_API_URL || '';
            const res = await fetch(`${apiUrl}/api/rates/active`);
            const data = await res.json();
            if (res.ok) setRateConfig(data);
        } catch (err) {
            console.error('Failed to load rate config:', err);
        }
    };

    const loadMainUser = async () => {
        try {
            const phone = localStorage.getItem('golf_user_phone');
            const name = localStorage.getItem('golf_user_name');

            if (phone) {
                // Try to get from database first - handle multiple records
                const { data: users, error } = await supabase
                    .from('users')
                    .select('display_name, phone, golfer_type')
                    .eq('phone', phone)
                    .order('created_at', { ascending: false })
                    .limit(1);

                if (users && users.length > 0 && !error) {
                    const data = users[0];
                    if (data.golfer_type) setUserGolferType(data.golfer_type);
                    setPlayers(prev => {
                        const newPlayers = [...prev];
                        newPlayers[0] = { name: data.display_name || name || '', phone: data.phone };
                        return newPlayers;
                    });
                } else if (name && phone) {
                    // Fallback to localStorage if DB query fails
                    setPlayers(prev => {
                        const newPlayers = [...prev];
                        newPlayers[0] = { name: name, phone: phone };
                        return newPlayers;
                    });
                }
            }
        } catch (error) {
            console.error('Error loading user:', error);
            // Fallback to localStorage
            const phone = localStorage.getItem('golf_user_phone');
            const name = localStorage.getItem('golf_user_name');
            if (name && phone) {
                setPlayers(prev => {
                    const newPlayers = [...prev];
                    newPlayers[0] = { name: name, phone: phone };
                    return newPlayers;
                });
            }
        }
    };

    // Fetch bookings and date status when date changes
    useEffect(() => {
        fetchBookings();
        fetchDateStatus();
    }, [selectedDate]);

    const fetchDateStatus = async () => {
        try {
            const apiUrl = import.meta.env.VITE_API_URL || '';
            const dateStr = format(selectedDate, 'yyyy-MM-dd');
            const res = await fetch(`${apiUrl}/api/calendar/status/${dateStr}`);
            if (res.ok) {
                const data = await res.json();
                setDateStatus(data);
            } else {
                setDateStatus(null);
            }
        } catch (err) {
            console.error('Failed to load date status:', err);
            setDateStatus(null);
        }
    };

    const fetchBookings = async () => {
        setLoading(true);
        const dateStr = format(selectedDate, 'yyyy-MM-dd');
        const { data, error } = await supabase.from('bookings').select('*').eq('date', dateStr);
        if (!error) setBookings(data || []);
        setLoading(false);
    };

    // Open Modal instead of direct alert
    const handleBook = (time) => {
        setPendingTime(time);
        setShowPlayerModal(true);
    };

    const updatePlayer = (index, field, value) => {
        setPlayers(prev => {
            const newPlayers = [...prev];
            newPlayers[index] = { ...newPlayers[index], [field]: value };
            return newPlayers;
        });
    };

    const validatePhone = (phone) => {
        // Taiwan mobile: 09XX-XXX-XXX (10 digits starting with 09)
        const phoneRegex = /^09\d{8}$/;
        return phoneRegex.test(phone.replace(/[^0-9]/g, ''));
    };

    const confirmBooking = async (e) => {
        e.preventDefault();
        if (!pendingTime || loading) return;
        setLoading(true);

        // Validate main booker phone
        if (!validatePhone(players[0].phone)) {
            setLoading(false);
            setMessageContent({ type: 'error', message: '請輸入正確的台灣手機號碼格式 (09開頭，共10碼)' });
            setShowMessageModal(true);
            return;
        }

        // 驗證所有選定人數的人名都必須填寫
        for (let i = 0; i < playersCount; i++) {
            if (!players[i].name || players[i].name.trim() === '') {
                setMessageContent({
                    type: 'error',
                    message: `請填寫第 ${i + 1} 位球友的姓名`
                });
                setShowMessageModal(true);
                setLoading(false);
                return;
            }
        }

        // 未滿 4 人：先跳出確認視窗，客人按「我同意併組」才繼續送出
        if (playersCount < FULL_GROUP_SIZE) {
            setShowMergeConsent(true);
            setLoading(false);
            return;
        }

        await submitBooking();
    };

    // 驗證與併組同意都通過後，才真正送出（查可併組別 → 建立預約）
    const submitBooking = async () => {
        setShowMergeConsent(false);
        setLoading(true);

        // 散客自動併組：1~2 人送出前，先問後端當天有無可併的未滿組（功能未啟用→active:false，直接照舊）
        try {
            if (playersCount <= 2) {
                const apiUrl = import.meta.env.VITE_API_URL || '';
                const userPhone = localStorage.getItem('golf_user_phone') || '';
                const dateStr = format(selectedDate, 'yyyy-MM-dd');
                const timeStr = format(pendingTime, 'HH:mm:ss');
                const mr = await fetch(`${apiUrl}/api/bookings/mergeable?date=${dateStr}&time=${timeStr}&players=${playersCount}&phone=${encodeURIComponent(userPhone)}`)
                    .then(r => r.json()).catch(() => ({ active: false }));
                if (mr.active && Array.isArray(mr.groups) && mr.groups.length > 0) {
                    setMergeChoice({ groups: mr.groups, force: !!mr.force });
                    setLoading(false);
                    return; // 交給併組選擇 modal
                }
            }
        } catch (e) {
            console.warn('mergeable check skipped:', e.message); // 併組檢查失敗不擋，照常建立
        }

        await doCreateBooking(false);
    };

    // 實際建立預約（accepted＝是否已同意併組；供直接建立與「自己開組」共用）
    const doCreateBooking = async (accepted) => {
        setLoading(true);
        try {
            const userPhone = localStorage.getItem('golf_user_phone');
            if (!userPhone) {
                setMessageContent({ type: 'error', message: '找不到使用者資料，請重新註冊' });
                setShowMessageModal(true);
                setTimeout(() => { navigate('/register'); }, 2000);
                return;
            }

            const apiUrl = import.meta.env.VITE_API_URL || '';
            const res = await fetch(`${apiUrl}/api/bookings`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    phone: userPhone,
                    date: format(selectedDate, 'yyyy-MM-dd'),
                    time: format(pendingTime, 'HH:mm:ss'),
                    holes: selectedHoles,
                    players_count: playersCount,
                    players_info: players.slice(0, playersCount),
                    needs_cart: needsCart,
                    needs_caddie: needsCaddie,
                    allow_matching: accepted
                })
            });

            const result = await res.json();
            // 後端安全網：啟用日強制併組時，未同意會回 409 → 改顯示併組選擇
            if (res.status === 409 && result.code === 'MERGE_REQUIRED') {
                setMergeChoice({ groups: result.groups || [], force: true });
                return;
            }
            if (!res.ok) throw new Error(result.error || '預約失敗');

            setMergeChoice(null);
            setShowPlayerModal(false);
            setMessageContent({
                type: 'success',
                message: `預約成功！\n日期：${format(selectedDate, 'yyyy-MM-dd')}\n時間：${format(pendingTime, 'HH:mm')}\n人數：${playersCount}人\n請於現場付款`,
                // 未滿 4 人：在成功畫面再提醒一次併組（表單上的提示容易被略過）
                notice: playersCount < FULL_GROUP_SIZE ? UNDER_FULL_GROUP_NOTICE : ''
            });
            setShowMessageModal(true);

            sendLiffMessage(`已預約成功 ${format(selectedDate, 'yyyy-MM-dd')} ${format(pendingTime, 'HH:mm')} ${selectedHoles}洞 ${playersCount}人`);
            fetchBookings();

        } catch (e) {
            console.error('Booking error:', e);
            setMessageContent({ type: 'error', message: '預約失敗: ' + e.message });
            setShowMessageModal(true);
        } finally {
            setLoading(false);
        }
    };

    // 併入既有組
    const handleJoinGroup = async (group) => {
        setLoading(true);
        try {
            const userPhone = localStorage.getItem('golf_user_phone');
            const apiUrl = import.meta.env.VITE_API_URL || '';
            const res = await fetch(`${apiUrl}/api/bookings/join-group`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    phone: userPhone,
                    target_booking_id: group.booking_id,
                    players_info: players.slice(0, playersCount)
                })
            });
            const result = await res.json();
            if (!res.ok) throw new Error(result.error || '併組失敗');

            setMergeChoice(null);
            setShowPlayerModal(false);
            setMessageContent({
                type: 'success',
                message: `併組成功！\n已加入 ${group.time} 的組別（目前 ${result.players_count} 人）\n日期：${format(selectedDate, 'yyyy-MM-dd')}\n請於現場付款`
            });
            setShowMessageModal(true);
            sendLiffMessage(`已併組加入 ${format(selectedDate, 'yyyy-MM-dd')} ${group.time} 的組別`);
            fetchBookings();
        } catch (e) {
            console.error('Join group error:', e);
            setMessageContent({ type: 'error', message: '併組失敗: ' + e.message });
            setShowMessageModal(true);
        } finally {
            setLoading(false);
        }
    };

    // 候補預約提交
    const submitWaitlist = async (e) => {
        e.preventDefault();

        // 驗證第一位球友的人名和電話
        if (!players[0].name || players[0].name.trim() === '') {
            setMessageContent({ type: 'error', message: '請填寫主要訂位人姓名' });
            setShowMessageModal(true);
            return;
        }

        if (!validatePhone(players[0].phone)) {
            setMessageContent({ type: 'error', message: '請輸入正確的台灣手機號碼格式 (09開頭，共10碼)' });
            setShowMessageModal(true);
            return;
        }

        try {
            setLoading(true);
            const userPhone = localStorage.getItem('golf_user_phone');

            if (!userPhone) {
                setMessageContent({ type: 'error', message: '找不到使用者資料，請重新註冊' });
                setShowMessageModal(true);
                return;
            }

            const apiUrl = import.meta.env.VITE_API_URL || '';
            const res = await fetch(`${apiUrl}/api/waitlist`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    phone: userPhone,
                    date: format(selectedDate, 'yyyy-MM-dd'),
                    players_count: playersCount,
                    peak_type: waitlistPeakType
                })
            });

            const result = await res.json();
            if (!res.ok) {
                throw new Error(result.error || '加入候補失敗');
            }

            // 成功加入候補
            setShowWaitlistModal(false);
            setMessageContent({
                type: 'success',
                message: `已成功加入候補清單！\n日期：${format(selectedDate, 'yyyy-MM-dd')}\n時段：${waitlistPeakType === 'peak_a' ? 'Peak A (早場)' : 'Peak B (午場)'}\n人數：${playersCount}人\n\n系統會依順序通知，請保持電話暢通`
            });
            setShowMessageModal(true);

        } catch (e) {
            console.error('Waitlist error:', e);
            setMessageContent({ type: 'error', message: '加入候補失敗: ' + e.message });
            setShowMessageModal(true);
        } finally {
            setLoading(false);
        }
    };

    // 判斷是否為假日（週六日）
    const isHoliday = (date) => {
        const day = date.getDay();
        return day === 0 || day === 6;
    };

    // 使用費率表計算費用（以每人為單位）
    const calculateDynamicPrice = () => {
        if (!rateConfig) return null;

        const tier = golferTypeToTier(userGolferType);
        const holiday = isHoliday(selectedDate);
        const dayType = holiday ? 'holiday' : 'weekday';
        const holesKey = String(selectedHoles);

        try {
            // 果嶺費（每人）
            const greenFee = rateConfig.green_fees[tier][holesKey][dayType];

            // 清潔費（每人）
            const cleaningFee = rateConfig.base_fees.cleaning[holesKey] || 0;

            // 球車費（每人）
            const cartFee = needsCart ? (rateConfig.base_fees.cart_per_person[holesKey] || 0) : 0;

            // 桿弟費（每人，依人數對應配比）
            let caddyFee = 0;
            if (needsCaddie) {
                const ratio = `1:${playersCount}`;
                caddyFee = rateConfig.caddy_fees[ratio]?.[holesKey] || 0;
            }

            // 小計（每人）
            const subtotalPerPerson = greenFee + cleaningFee + cartFee + caddyFee;

            // 娛樂稅 = (果嶺費 + 球車費) * 5%（每人）
            const taxRate = rateConfig.tax_config?.entertainment_tax || 0.05;
            const entertainmentTaxPerPerson = Math.round((greenFee + cartFee) * taxRate);

            // 每人合計
            const totalPerPerson = subtotalPerPerson + entertainmentTaxPerPerson;

            // 整組預估總計
            const groupTotal = totalPerPerson * playersCount;

            return {
                breakdown: {
                    greenFee,
                    cleaningFee,
                    cartFee: needsCart ? cartFee : null,
                    caddyFee: needsCaddie ? caddyFee : null,
                    subtotalPerPerson,
                    entertainmentTaxPerPerson,
                    totalPerPerson,
                    taxRate
                },
                groupTotal,
                playersCount,
                tierName: userGolferType,
                isHoliday: holiday
            };
        } catch (err) {
            console.error('費率計算錯誤:', err);
            return null;
        }
    };

    // Helper: Check if a time is within a peak period
    const isInPeak = (slot, peakConfig) => {
        if (!peakConfig?.start || !peakConfig?.end) return false;
        const timeStr = format(slot, 'HH:mm');
        return timeStr >= peakConfig.start && timeStr <= peakConfig.end;
    };

    // Helper: Check if a slot is in Peak A or Peak B
    const getPeakType = (slot) => {
        if (isInPeak(slot, settings?.peak_a)) return 'peak_a';
        if (isInPeak(slot, settings?.peak_b)) return 'peak_b';
        return null;
    };

    // Count how many bookings are in each peak period
    const countPeakBookings = () => {
        let peakACount = 0;
        let peakBCount = 0;

        bookings.forEach(booking => {
            if (booking.status === 'cancelled') return;
            // Parse booking time and check if it's in peak
            const bookingDate = new Date(selectedDate);
            const [hours, minutes] = booking.time.split(':');
            bookingDate.setHours(parseInt(hours), parseInt(minutes), 0);

            if (isInPeak(bookingDate, settings?.peak_a)) peakACount++;
            if (isInPeak(bookingDate, settings?.peak_b)) peakBCount++;
        });

        return { peakACount, peakBCount };
    };

    if (!settings) {
        return <div className="container"><p>載入中...</p></div>;
    }

    const slots = generateDailySlots(selectedDate, settings);
    const { peakACount, peakBCount } = countPeakBookings();

    // Check if peaks are full (考慮保留名額)
    // 可用名額 = 最大組數 - 保留組數
    const peakAAvailable = (settings.peak_a?.max_groups || 0) - (settings.peak_a?.reserved || 0);
    const peakBAvailable = (settings.peak_b?.max_groups || 0) - (settings.peak_b?.reserved || 0);

    const isPeakAFull = peakACount >= peakAAvailable;
    const isPeakBFull = peakBCount >= peakBAvailable;
    const areBothPeaksFull = isPeakAFull && isPeakBFull;

    return (
        <div className="container">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '1rem' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                    <h1 style={{ fontSize: '1.25rem', fontWeight: 'bold', margin: 0 }}>預約球場</h1>
                    <button
                        onClick={() => navigate('/my-bookings')}
                        style={{
                            fontSize: '0.85rem',
                            color: 'var(--primary-color)',
                            padding: '4px 12px',
                            border: '1px solid var(--primary-color)',
                            borderRadius: '16px',
                            background: 'white',
                            cursor: 'pointer'
                        }}>
                        我的預約
                    </button>
                    <button
                        onClick={() => navigate('/member')}
                        style={{
                            fontSize: '0.85rem',
                            color: '#555',
                            padding: '4px 12px',
                            border: '1px solid #ddd',
                            borderRadius: '16px',
                            background: 'white',
                            cursor: 'pointer'
                        }}>
                        個人中心
                    </button>
                </div>

                <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                    {userName ? (
                        <>
                            <div style={{
                                width: '32px',
                                height: '32px',
                                borderRadius: '50%',
                                backgroundColor: 'var(--primary-color)',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                color: 'white',
                                fontWeight: 'bold',
                                fontSize: '0.9rem'
                            }}>
                                {userName.charAt(0)}
                            </div>
                            <span style={{ fontSize: '0.9rem', color: '#374151' }}>{userName}</span>
                        </>
                    ) : (
                        <button
                            onClick={() => navigate('/register')}
                            style={{
                                width: '32px',
                                height: '32px',
                                borderRadius: '50%',
                                border: '1px solid #d1d5db',
                                background: 'white',
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'center',
                                cursor: 'pointer',
                                fontSize: '1.2rem'
                            }}>
                            👤
                        </button>
                    )}
                </div>
            </div>

            <Calendar selectedDate={selectedDate} onSelectDate={setSelectedDate} />

            {/* Holes Selector */}
            <div className="card" style={{ padding: '0.5rem', display: 'flex', gap: '4px', marginBottom: '1rem' }}>
                <button
                    onClick={() => setSelectedHoles(9)}
                    className={`btn ${selectedHoles === 9 ? 'btn-primary' : ''}`}
                    style={{ flex: 1, backgroundColor: selectedHoles === 9 ? 'var(--primary-color)' : '#f3f4f6', color: selectedHoles === 9 ? 'white' : '#666' }}
                >
                    9 洞
                </button>
                <button
                    onClick={() => setSelectedHoles(18)}
                    className={`btn ${selectedHoles === 18 ? 'btn-primary' : ''}`}
                    style={{ flex: 1, backgroundColor: selectedHoles === 18 ? 'var(--primary-color)' : '#f3f4f6', color: selectedHoles === 18 ? 'white' : '#666' }}
                >
                    18 洞
                </button>
            </div>

            {/* 休場日提示 */}
            {dateStatus && (dateStatus.status === 'closed' || dateStatus.status === 'emergency_closed') && (
                <div style={{
                    padding: '16px', borderRadius: '8px', marginBottom: '16px', textAlign: 'center',
                    backgroundColor: dateStatus.status === 'emergency_closed' ? '#fef2f2' : '#fef3c7',
                    border: `1px solid ${dateStatus.status === 'emergency_closed' ? '#fecaca' : '#fde68a'}`,
                    color: dateStatus.status === 'emergency_closed' ? '#991b1b' : '#92400e',
                }}>
                    <p style={{ margin: 0, fontSize: '1.1rem', fontWeight: 'bold' }}>
                        {dateStatus.status === 'emergency_closed' ? '⚠️ 本日緊急休場' : '本日休場'}
                    </p>
                    {dateStatus.reason && <p style={{ margin: '8px 0 0', fontSize: '0.9rem' }}>{dateStatus.reason}</p>}
                    <p style={{ margin: '8px 0 0', fontSize: '0.85rem' }}>請選擇其他日期預約</p>
                </div>
            )}

            {/* Time Grid */}
            {(!dateStatus || (dateStatus.status !== 'closed' && dateStatus.status !== 'emergency_closed')) && (
            <div className="time-grid">
                <h3 className="form-label" style={{ marginBottom: '1rem' }}>選擇開球時間</h3>
                {loading ? (
                    <p>載入中...</p>
                ) : (() => {
                    // 計算一小時後的時間（只有今天需要過濾）
                    const now = new Date();
                    const oneHourLater = new Date(now.getTime() + 60 * 60 * 1000);
                    const isToday = format(selectedDate, 'yyyy-MM-dd') === format(now, 'yyyy-MM-dd');

                    // 過濾管理員隱藏的時段
                    const hiddenSet = new Set(dateStatus?.hidden_slots || []);
                    const visibleSlots = hiddenSet.size > 0
                        ? slots.filter(slot => !hiddenSet.has(format(slot, 'HH:mm')))
                        : slots;

                    // 將 slots 分成 Peak A 和 Peak B（及離峰）
                    const peakASlots = [];
                    const peakBSlots = [];
                    const offPeakSlots = [];

                    visibleSlots.forEach(slot => {
                        const peakType = getPeakType(slot);
                        if (peakType === 'peak_a') peakASlots.push(slot);
                        else if (peakType === 'peak_b') peakBSlots.push(slot);
                        else offPeakSlots.push(slot);
                    });

                    const renderSlot = (slot) => {
                        const peakType = getPeakType(slot);
                        const isAvailable = isSlotAvailable(slot, bookings, selectedHoles, settings);
                        const timeLabel = format(slot, 'HH:mm');

                        // 今天只能預約一小時後的時段
                        const isTooSoon = isToday && slot <= oneHourLater;
                        // 過去日期的時段一律不能預約（後端也會擋）
                        const isPastSlot = !isToday && slot < now;

                        let isTooLateFor18Holes = false;
                        if (selectedHoles === 18) {
                            const h = slot.getHours();
                            const m = slot.getMinutes();
                            if (h > 13 || (h === 13 && m > 30)) {
                                isTooLateFor18Holes = true;
                            }
                        }

                        const isBooked = !isAvailable;
                        const isDisabled = isBooked || isTooLateFor18Holes || isTooSoon || isPastSlot;

                        // Peak A: 橘色系, Peak B: 深棕色系
                        const colors = peakType === 'peak_b'
                            ? { border: '#92400e', bg: '#fef3c7', text: '#78350f', badge: '#92400e' }
                            : peakType === 'peak_a'
                            ? { border: '#f59e0b', bg: '#fffbeb', text: '#d97706', badge: '#f59e0b' }
                            : { border: '#e5e7eb', bg: 'white', text: 'var(--primary-color)', badge: '#999' };

                        return (
                            <button
                                key={timeLabel}
                                disabled={isDisabled}
                                onClick={() => handleBook(slot)}
                                style={{
                                    padding: '10px 4px',
                                    borderRadius: '8px',
                                    border: peakType ? `2px solid ${colors.border}` : '1px solid #e5e7eb',
                                    backgroundColor: isDisabled ? '#f3f4f6' : colors.bg,
                                    color: isDisabled ? '#9ca3af' : colors.text,
                                    fontWeight: '600',
                                    cursor: isDisabled ? 'not-allowed' : 'pointer',
                                    boxShadow: isDisabled ? 'none' : '0 1px 2px rgba(0,0,0,0.05)',
                                    position: 'relative'
                                }}
                            >
                                {isBooked ? '已預約' : timeLabel}
                                {peakType && (
                                    <span style={{
                                        position: 'absolute',
                                        top: '2px',
                                        right: '2px',
                                        fontSize: '0.6rem',
                                        backgroundColor: colors.badge,
                                        color: 'white',
                                        padding: '1px 3px',
                                        borderRadius: '3px'
                                    }}>
                                        {peakType === 'peak_a' ? 'A' : 'B'}
                                    </span>
                                )}
                            </button>
                        );
                    };

                    return (
                        <div>
                            {/* Peak A 上午時段 */}
                            {peakASlots.length > 0 && (
                                <>
                                    <p style={{ fontSize: '0.85rem', color: '#92400e', fontWeight: 'bold', margin: '0 0 8px' }}>上午 A 時段</p>
                                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '8px' }}>
                                        {peakASlots.map(renderSlot)}
                                    </div>
                                </>
                            )}

                            {/* 分隔線 */}
                            {peakASlots.length > 0 && peakBSlots.length > 0 && (
                                <div style={{
                                    display: 'flex', alignItems: 'center', margin: '16px 0', gap: '12px'
                                }}>
                                    <div style={{ flex: 1, height: '1px', backgroundColor: '#d1d5db' }} />
                                    <span style={{ fontSize: '0.8rem', color: '#9ca3af', whiteSpace: 'nowrap' }}>下午時段</span>
                                    <div style={{ flex: 1, height: '1px', backgroundColor: '#d1d5db' }} />
                                </div>
                            )}

                            {/* Peak B 下午時段 */}
                            {peakBSlots.length > 0 && (
                                <>
                                    <p style={{ fontSize: '0.85rem', color: '#92400e', fontWeight: 'bold', margin: '0 0 8px' }}>下午 B 時段</p>
                                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '8px' }}>
                                        {peakBSlots.map(renderSlot)}
                                    </div>
                                </>
                            )}

                            {/* 離峰時段（僅在尖峰滿時顯示） */}
                            {areBothPeaksFull && offPeakSlots.length > 0 && (
                                <>
                                    <div style={{
                                        display: 'flex', alignItems: 'center', margin: '16px 0', gap: '12px'
                                    }}>
                                        <div style={{ flex: 1, height: '1px', backgroundColor: '#d1d5db' }} />
                                        <span style={{ fontSize: '0.8rem', color: '#9ca3af', whiteSpace: 'nowrap' }}>其他時段</span>
                                        <div style={{ flex: 1, height: '1px', backgroundColor: '#d1d5db' }} />
                                    </div>
                                    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: '8px' }}>
                                        {offPeakSlots.map(renderSlot)}
                                    </div>
                                </>
                            )}
                        </div>
                    );
                })()}
            </div>
            )}

            {/* Waitlist Buttons */}
            {(isPeakAFull || isPeakBFull) && (!dateStatus || (dateStatus.status !== 'closed' && dateStatus.status !== 'emergency_closed')) && (
                <div style={{ marginTop: '1rem', padding: '1rem', backgroundColor: '#fef3c7', borderRadius: '8px', border: '1px solid #fbbf24' }}>
                    <h4 style={{ margin: '0 0 0.5rem 0', color: '#92400e', fontSize: '0.9rem', fontWeight: 'bold' }}>⏰ 尖峰時段已滿 - 加入候補</h4>
                    <div style={{ display: 'flex', gap: '8px' }}>
                        {isPeakAFull && (
                            <button
                                onClick={() => {
                                    setWaitlistPeakType('peak_a');
                                    setShowWaitlistModal(true);
                                }}
                                style={{
                                    flex: 1,
                                    padding: '10px',
                                    backgroundColor: '#3b82f6',
                                    color: 'white',
                                    border: 'none',
                                    borderRadius: '8px',
                                    fontWeight: 'bold',
                                    cursor: 'pointer'
                                }}
                            >
                                候補 Peak A (早場)
                            </button>
                        )}
                        {isPeakBFull && (
                            <button
                                onClick={() => {
                                    setWaitlistPeakType('peak_b');
                                    setShowWaitlistModal(true);
                                }}
                                style={{
                                    flex: 1,
                                    padding: '10px',
                                    backgroundColor: '#f97316',
                                    color: 'white',
                                    border: 'none',
                                    borderRadius: '8px',
                                    fontWeight: 'bold',
                                    cursor: 'pointer'
                                }}
                            >
                                候補 Peak B (午場)
                            </button>
                        )}
                    </div>
                    <p style={{ margin: '0.5rem 0 0 0', fontSize: '0.75rem', color: '#78350f' }}>當有人取消預約時，系統會自動通知您</p>
                </div>
            )}

            {selectedHoles === 18 && (
                <p style={{ marginTop: '1rem', fontSize: '0.8rem', color: '#666', textAlign: 'center' }}>
                    * 18 洞最晚開球時間為 13:00 (需於 15:30 前轉場)
                </p>
            )}
            {/* Player Info Modal */}
            {showPlayerModal && (
                <div style={{
                    position: 'fixed', top: 0, left: 0, right: 0, bottom: 0,
                    backgroundColor: 'rgba(0,0,0,0.5)', display: 'flex', alignItems: 'flex-end', justifyContent: 'center', zIndex: 1000,
                    padding: '0'
                }} onClick={() => setShowPlayerModal(false)}>
                    <div className="card" style={{
                        width: '100%',
                        maxWidth: '500px',
                        maxHeight: '85vh',
                        overflowY: 'auto',
                        borderRadius: '16px 16px 0 0',
                        margin: 0
                    }} onClick={e => e.stopPropagation()}>
                        <h2 className="title" style={{ marginBottom: '16px' }}>確認預約資訊</h2>
                        <div style={{ marginBottom: '16px', padding: '12px', backgroundColor: '#f8fafc', borderRadius: '8px', border: '1px solid #e2e8f0' }}>
                            <p style={{ fontWeight: 'bold', fontSize: '1.1rem', marginBottom: '8px' }}>
                                {format(selectedDate, 'yyyy-MM-dd')} {pendingTime && format(pendingTime, 'HH:mm')} ({selectedHoles}洞)
                            </p>

                            {(() => {
                                const pricing = calculateDynamicPrice();
                                if (!pricing) {
                                    return <p style={{ fontSize: '0.85rem', color: '#999' }}>費率載入中...</p>;
                                }
                                return (
                                    <div style={{ fontSize: '0.9rem', color: '#64748b' }}>
                                        <div style={{ marginBottom: '6px', fontSize: '0.8rem', color: '#94a3b8' }}>
                                            {pricing.tierName} / {pricing.isHoliday ? '假日' : '平日'} / 每人
                                        </div>
                                        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                                            <span>果嶺費</span>
                                            <span>${pricing.breakdown.greenFee}</span>
                                        </div>
                                        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                                            <span>清潔費</span>
                                            <span>${pricing.breakdown.cleaningFee}</span>
                                        </div>
                                        {pricing.breakdown.cartFee != null && (
                                            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                                                <span>球車費</span>
                                                <span>${pricing.breakdown.cartFee}</span>
                                            </div>
                                        )}
                                        {pricing.breakdown.caddyFee != null && (
                                            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                                                <span>桿弟費 (1:{pricing.playersCount})</span>
                                                <span>${pricing.breakdown.caddyFee}</span>
                                            </div>
                                        )}
                                        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px' }}>
                                            <span>娛樂稅 ({Math.round(pricing.breakdown.taxRate * 100)}%)</span>
                                            <span>${pricing.breakdown.entertainmentTaxPerPerson}</span>
                                        </div>
                                        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '4px', paddingTop: '4px', borderTop: '1px dashed #e2e8f0', fontWeight: '600', color: '#334155' }}>
                                            <span>每人小計</span>
                                            <span>${pricing.breakdown.totalPerPerson}</span>
                                        </div>
                                        <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: '8px', paddingTop: '8px', borderTop: '1px solid #cbd5e1', color: '#1e293b', fontWeight: 'bold', fontSize: '1rem' }}>
                                            <span>預計總計金額 ({pricing.playersCount}人)</span>
                                            <span style={{ color: 'var(--primary-color)' }}>${pricing.groupTotal}</span>
                                        </div>
                                        {pricing.breakdown.caddyFee == null && (
                                            <p style={{ margin: '8px 0 0', fontSize: '0.85rem', color: '#b45309' }}>
                                                ※ 以上金額不含桿弟費，桿弟費另計，可諮詢球場實際金額。
                                            </p>
                                        )}
                                    </div>
                                );
                            })()}
                        </div>

                        <form onSubmit={confirmBooking} noValidate>
                            {/* Service Options */}
                            <div style={{ marginBottom: '16px', padding: '12px', backgroundColor: '#f0fdf4', borderRadius: '8px' }}>
                                <h4 style={{ marginBottom: '10px', fontSize: '0.9rem', fontWeight: 'bold' }}>服務項目</h4>
                                <div style={{ display: 'flex', gap: '16px' }}>
                                    <label style={{ display: 'flex', alignItems: 'center', gap: '6px', cursor: 'pointer' }}>
                                        <input
                                            type="checkbox"
                                            checked={needsCart}
                                            onChange={e => setNeedsCart(e.target.checked)}
                                            style={{ width: '18px', height: '18px', cursor: 'pointer' }}
                                        />
                                        <span>球車</span>
                                    </label>
                                    {/* 桿弟選項暫時隱藏，尚未開放無桿弟服務 */}
                                </div>

                                <div style={{ marginTop: '16px', borderTop: '1px solid #e5e7eb', paddingTop: '12px' }}>
                                    <h4 style={{ marginBottom: '8px', fontSize: '0.9rem', fontWeight: 'bold' }}>預約人數</h4>
                                    <div style={{ display: 'flex', gap: '8px' }}>
                                        {[1, 2, 3, 4].map(num => (
                                            <button
                                                key={num}
                                                type="button"
                                                onClick={() => setPlayersCount(num)}
                                                style={{
                                                    flex: 1,
                                                    padding: '6px',
                                                    borderRadius: '6px',
                                                    border: playersCount === num ? '2px solid var(--primary-color)' : '1px solid #d1d5db',
                                                    backgroundColor: playersCount === num ? 'var(--primary-color)' : 'white',
                                                    color: playersCount === num ? 'white' : '#374151',
                                                    fontWeight: 'bold',
                                                    cursor: 'pointer'
                                                }}
                                            >
                                                {num}位
                                            </button>
                                        ))}
                                    </div>
                                </div>
                            </div>

                            {playersCount < FULL_GROUP_SIZE && (
                                <div style={{ marginBottom: '12px', padding: '10px 12px', backgroundColor: '#fef3c7', borderRadius: '8px', border: '1px solid #fbbf24' }}>
                                    <p style={{ margin: 0, fontSize: '0.85rem', color: '#92400e', lineHeight: '1.4' }}>
                                        未滿 4 人之組別，球場將視當日情況安排併組，送出預約即表示同意接受併組安排。
                                    </p>
                                </div>
                            )}

                            {players.slice(0, playersCount).map((player, index) => (
                                <div key={index} style={{ marginBottom: '12px', padding: '10px', backgroundColor: '#f9fafb', borderRadius: '8px', border: '1px solid #e5e7eb' }}>
                                    <div style={{ display: 'flex', alignItems: 'center', marginBottom: '4px' }}>
                                        <span style={{ fontSize: '0.85rem', fontWeight: 'bold', color: '#4b5563', width: '70px', flexShrink: 0 }}>
                                            {index === 0 ? '主訂位人' : `組員 ${index + 1}`}
                                        </span>
                                        <div style={{ display: 'flex', gap: '8px', flex: 1 }}>
                                            <input
                                                type="text"
                                                placeholder="姓名"
                                                className="form-input"
                                                style={{
                                                    padding: '6px 8px',
                                                    fontSize: '0.9rem',
                                                    flex: 1, // Take available space
                                                    minWidth: '0' // Allow shrinking
                                                }}
                                                value={player.name}
                                                onChange={e => updatePlayer(index, 'name', e.target.value)}
                                            />
                                            <input
                                                type="tel"
                                                placeholder="手機"
                                                className="form-input"
                                                style={{
                                                    padding: '6px 8px',
                                                    fontSize: '0.9rem',
                                                    flex: 1.4, // give slightly more space to phone
                                                    minWidth: '0'
                                                }}
                                                maxLength="10"
                                                value={player.phone}
                                                onChange={e => {
                                                    const value = e.target.value.replace(/[^0-9]/g, '');
                                                    if (value.length <= 10) {
                                                        updatePlayer(index, 'phone', value);
                                                    }
                                                }}
                                            />
                                        </div>
                                    </div>
                                </div>
                            ))}

                            <div style={{ display: 'flex', gap: '8px', marginTop: '20px' }}>
                                <button
                                    type="button"
                                    className="btn"
                                    onClick={() => setShowPlayerModal(false)}
                                    style={{ backgroundColor: '#e5e7eb', color: '#374151' }}
                                >
                                    取消
                                </button>
                                <button type="submit" className="btn btn-primary" disabled={loading}>
                                    {loading ? '處理中...' : '確定預約'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* Waitlist Modal */}
            {showWaitlistModal && (
                <div style={{
                    position: 'fixed',
                    top: 0,
                    left: 0,
                    right: 0,
                    bottom: 0,
                    backgroundColor: 'rgba(0, 0, 0, 0.5)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    zIndex: 1000,
                    animation: 'fade-in 0.3s ease-in-out'
                }}>
                    <div style={{
                        backgroundColor: 'white',
                        borderRadius: '12px',
                        padding: '2rem',
                        width: '90%',
                        maxWidth: '500px',
                        boxShadow: '0 10px 40px rgba(0,0,0,0.2)'
                    }}>
                        <h3 style={{ marginTop: 0, marginBottom: '1rem', color: 'var(--primary-color)' }}>
                            🎯 加入候補清單
                        </h3>

                        <div style={{
                            padding: '1rem',
                            backgroundColor: '#fef3c7',
                            borderRadius: '8px',
                            marginBottom: '1.5rem',
                            border: '1px solid #fbbf24'
                        }}>
                            <p style={{ margin: 0, fontSize: '0.9rem', color: '#92400e' }}>
                                <strong>{waitlistPeakType === 'peak_a' ? 'Peak A (早場)' : 'Peak B (午場)'}</strong> 時段已滿
                            </p>
                            <p style={{ margin: '0.5rem 0 0', fontSize: '0.85rem', color: '#92400e' }}>
                                加入候補後，系統會依順序通知有空位時，請保持電話暢通
                            </p>
                        </div>

                        <form onSubmit={submitWaitlist} noValidate>
                            {/* 人數選擇 */}
                            <div style={{ marginBottom: '1rem' }}>
                                <label className="form-label" style={{ fontWeight: 'bold' }}>選擇人數</label>
                                <div style={{ display: 'flex', gap: '8px' }}>
                                    {[1, 2, 3, 4].map(num => (
                                        <button
                                            key={num}
                                            type="button"
                                            onClick={() => setPlayersCount(num)}
                                            style={{
                                                flex: 1,
                                                padding: '10px',
                                                borderRadius: '6px',
                                                border: playersCount === num ? '2px solid var(--primary-color)' : '1px solid #d1d5db',
                                                backgroundColor: playersCount === num ? 'var(--primary-light)' : 'white',
                                                cursor: 'pointer',
                                                fontWeight: playersCount === num ? 'bold' : 'normal'
                                            }}
                                        >
                                            {num}人
                                        </button>
                                    ))}
                                </div>
                            </div>

                            {/* 主要訂位人資訊 */}
                            <div style={{ marginBottom: '1rem' }}>
                                <label className="form-label" style={{ fontWeight: 'bold' }}>主要訂位人</label>
                                <input
                                    type="text"
                                    className="form-input"
                                    placeholder="姓名"
                                    value={players[0].name}
                                    onChange={(e) => updatePlayer(0, 'name', e.target.value)}
                                    style={{ marginBottom: '0.5rem' }}
                                />
                                <input
                                    type="tel"
                                    className="form-input"
                                    placeholder="手機號碼 (09xxxxxxxx)"
                                    value={players[0].phone}
                                    onChange={(e) => updatePlayer(0, 'phone', e.target.value)}
                                />
                            </div>

                            {/* 按鈕 */}
                            <div style={{ display: 'flex', gap: '1rem', marginTop: '1.5rem' }}>
                                <button
                                    type="button"
                                    className="btn"
                                    onClick={() => setShowWaitlistModal(false)}
                                    style={{ backgroundColor: '#e5e7eb', color: '#374151' }}
                                >
                                    取消
                                </button>
                                <button
                                    type="submit"
                                    className="btn btn-primary"
                                    disabled={loading}
                                >
                                    {loading ? '處理中...' : '確定加入候補'}
                                </button>
                            </div>
                        </form>
                    </div>
                </div>
            )}

            {/* 散客自動併組：候選組別選擇 */}
            {mergeChoice && (
                <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, background: 'rgba(0,0,0,0.5)', zIndex: 10000, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: '16px' }}>
                    <div style={{ background: '#fff', borderRadius: '14px', width: '100%', maxWidth: '380px', maxHeight: '85vh', overflowY: 'auto', padding: '20px' }}>
                        <h3 style={{ margin: '0 0 6px', fontSize: '1.05rem', color: '#1f6f52' }}>🤝 這些時段有未滿的組可併</h3>
                        <p style={{ margin: '0 0 14px', fontSize: '13px', color: '#6b7280' }}>
                            {mergeChoice.force
                                ? '本日採自動併組，請選擇加入其中一組。'
                                : '您可以加入現有組別，或維持自己開一組。'}
                        </p>
                        {mergeChoice.groups.map((g) => (
                            <div key={g.booking_id} style={{ border: '1px solid #d8e0dc', borderRadius: '10px', padding: '12px', marginBottom: '10px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '10px' }}>
                                <div style={{ fontSize: '13px', color: '#374b43' }}>
                                    <div style={{ fontWeight: 700, fontSize: '15px', color: '#1b2420' }}>{g.time}</div>
                                    <div>目前 {g.current_count} 人 · 尚缺 {g.remaining} 位{g.holes ? ` · ${g.holes} 洞` : ''}</div>
                                </div>
                                <button onClick={() => handleJoinGroup(g)} disabled={loading}
                                    style={{ background: '#1f6f52', color: '#fff', border: 'none', borderRadius: '8px', padding: '9px 16px', fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap' }}>
                                    加入
                                </button>
                            </div>
                        ))}
                        <div style={{ display: 'flex', gap: '8px', marginTop: '6px' }}>
                            {!mergeChoice.force && (
                                <button onClick={() => { setMergeChoice(null); doCreateBooking(true); }} disabled={loading}
                                    style={{ flex: 1, background: '#eef5f1', color: '#1f6f52', border: '1px solid #cfe4d9', borderRadius: '8px', padding: '10px', fontWeight: 600, cursor: 'pointer' }}>
                                    不併，自己開組
                                </button>
                            )}
                            <button onClick={() => { setMergeChoice(null); setLoading(false); }} disabled={loading}
                                style={{ flex: mergeChoice.force ? 1 : 'unset', background: '#fff', color: '#6b7280', border: '1px solid #d8e0dc', borderRadius: '8px', padding: '10px 16px', cursor: 'pointer' }}>
                                取消
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* 未滿 4 人：送出前的併組同意視窗 */}
            {showMergeConsent && (
                <div style={{ position: 'fixed', inset: 0, backgroundColor: 'rgba(0, 0, 0, 0.5)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1900, padding: '16px' }}>
                    <div role="dialog" aria-modal="true" aria-labelledby="merge-consent-title"
                        style={{ backgroundColor: 'white', borderRadius: '14px', padding: '24px 20px', width: '100%', maxWidth: '380px', textAlign: 'center' }}>
                        <div style={{ fontSize: '2.4rem', marginBottom: '6px' }}>⚠️</div>
                        <h2 id="merge-consent-title" style={{ fontSize: '1.25rem', fontWeight: 'bold', margin: '0 0 12px', color: '#92400e' }}>
                            本組未滿 4 人
                        </h2>
                        <p style={{ margin: '0 0 8px', fontSize: '1rem', color: '#374151', lineHeight: '1.6' }}>
                            您預約的人數是 <strong>{playersCount} 位</strong>。
                        </p>
                        <p style={{ margin: '0 0 20px', padding: '12px', fontSize: '0.95rem', color: '#92400e', lineHeight: '1.6', backgroundColor: '#fef3c7', border: '1px solid #fbbf24', borderRadius: '8px', textAlign: 'left' }}>
                            未滿 4 人之組別，球場將視當日情況安排與其他球友併組。
                        </p>
                        <div style={{ display: 'flex', gap: '10px' }}>
                            <button type="button" onClick={() => setShowMergeConsent(false)}
                                style={{ flex: 1, background: '#fff', color: '#374151', border: '1px solid #d1d5db', borderRadius: '8px', padding: '12px', fontSize: '1rem', cursor: 'pointer' }}>
                                返回修改
                            </button>
                            <button type="button" onClick={submitBooking} disabled={loading}
                                style={{ flex: 1.4, background: '#16a34a', color: '#fff', border: 'none', borderRadius: '8px', padding: '12px', fontSize: '1rem', fontWeight: 'bold', cursor: 'pointer' }}>
                                我同意併組
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Message Modal (Error/Success) */}
            {showMessageModal && (
                <div style={{
                    position: 'fixed',
                    top: 0,
                    left: 0,
                    right: 0,
                    bottom: 0,
                    backgroundColor: 'rgba(0, 0, 0, 0.5)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    zIndex: 2000,
                    animation: 'fade-in 0.3s ease-in-out'
                }}>
                    <div style={{
                        backgroundColor: 'white',
                        borderRadius: '16px',
                        padding: '30px',
                        maxWidth: '400px',
                        width: '90%',
                        boxShadow: '0 10px 40px rgba(0,0,0,0.2)',
                        animation: 'slide-up 0.3s ease-out'
                    }}>
                        <div style={{ textAlign: 'center' }}>
                            <div style={{
                                fontSize: '48px',
                                marginBottom: '20px'
                            }}>
                                {messageContent.type === 'error' ? '⚠️' : '✅'}
                            </div>
                            <h2 style={{
                                fontSize: '1.5rem',
                                fontWeight: 'bold',
                                marginBottom: '10px',
                                color: messageContent.type === 'error' ? '#dc2626' : '#16a34a'
                            }}>
                                {messageContent.type === 'error' ? '錯誤' : '成功'}
                            </h2>
                            <p style={{
                                color: '#666',
                                marginBottom: '30px',
                                fontSize: '0.95rem',
                                lineHeight: '1.5'
                            }}>
                                {messageContent.message}
                            </p>
                            {messageContent.type === 'success' && messageContent.notice && (
                                <div style={{ margin: '-14px 0 24px', padding: '12px 14px', backgroundColor: '#fef3c7', borderRadius: '8px', border: '1px solid #fbbf24', textAlign: 'left' }}>
                                    <p style={{ margin: 0, fontSize: '0.95rem', fontWeight: 'bold', color: '#92400e', lineHeight: '1.5' }}>
                                        ⚠️ {messageContent.notice}
                                    </p>
                                </div>
                            )}
                            <button
                                onClick={() => setShowMessageModal(false)}
                                style={{
                                    width: '100%',
                                    padding: '14px',
                                    backgroundColor: messageContent.type === 'error' ? '#dc2626' : '#16a34a',
                                    color: 'white',
                                    border: 'none',
                                    borderRadius: '8px',
                                    fontSize: '1rem',
                                    fontWeight: 'bold',
                                    cursor: 'pointer'
                                }}
                            >
                                我知道了
                            </button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
}
