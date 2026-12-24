'use strict';

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const line = require('@line/bot-sdk');

// LINE Bot 設定
const config = {
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN,
  channelSecret: process.env.LINE_CHANNEL_SECRET,
};

const client = new line.messagingApi.MessagingApiClient({
  channelAccessToken: config.channelAccessToken,
});

const axios = require('axios');
const uuid = require('uuid');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');
const { getSettings, updateSettings } = require('./services/SystemSettings');
const { generateTimeSlots, processWaitlist } = require('./services/BookingLogic');
const GroupMatching = require('./services/GroupMatching');
const CheckinBoard = require('./services/CheckinBoard');
const BookingAmount = require('./services/BookingAmount');
const BookingCancel = require('./services/BookingCancel');
const McpServer = require('./services/McpServer');
const McpRateLimit = require('./services/McpRateLimit');
const AiReplyAdmin = require('./services/AiReplyAdmin');
const LineAiReply = require('./services/LineAiReply');
const lineReplyConfig = require('./services/ai/lineReplyConfig');
const ExpiryReminder = require('./services/ExpiryReminder');
const MemberNameEdit = require('./services/MemberNameEdit');
const OperationalCalendar = require('./services/OperationalCalendar');
const CaddyManagement = require('./services/CaddyManagement');
const ChargeCard = require('./services/ChargeCard');
const { login: adminLogin, loginByOtp: adminLoginByOtp, issueTokenForUsername } = require('./services/AuthService');
const StaffRichMenu = require('./services/StaffRichMenu');
const AppConfig = require('./services/AppConfig');
const { requireAuth, requireAnyPermission, optionalAuth } = require('./middleware/auth');
const RoleMgmt = require('./services/RoleManagement');
const bcrypt = require('bcryptjs');
const OtpService = require('./services/OtpService');
const RichMenuService = require('./services/RichMenuService');
const { sendPushMessage, broadcastLineMessage, multicastLineMessages } = require('./services/LineNotification');
const VoucherOps = require('./services/VoucherOps');
const { pastBookingError } = require('./services/BookingTimeGuard');
const { rateLimit } = require('express-rate-limit');

// 轉贈端點限流：每位會員每小時最多 10 次（以 lineUserId 為 key，避開 Render proxy 共用 IP 問題）
const transferLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  keyGenerator: (req) => req.body?.lineUserId || req.ip,
  standardHeaders: true,
  legacyHeaders: false,
  validate: false,
  handler: (req, res) => res.status(429).json({ error: '轉贈操作過於頻繁，請稍後再試' }),
});
const VoucherReports = require('./services/VoucherReports');
const MemberMerge = require('./services/MemberMerge');

// Supabase 設定
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY
);

// LINE Pay 設定
const linePayConfig = {
  channelId: process.env.LINE_PAY_CHANNEL_ID,
  channelSecret: process.env.LINE_PAY_CHANNEL_SECRET,
  apiUrl: process.env.LINE_PAY_API_URL || 'https://sandbox-api-pay.line.me',
};

const app = express();

// 設定 CORS - 必須放在所有路由之前，包括 Webhook
const allowedOrigins = [
  process.env.FRONTEND_URL || 'https://linebot-booking-golf-q3wo.vercel.app',
  'http://localhost:5173', // 本地開發
  'http://localhost:5174', // 本地開發（備用埠號）
];

app.use(cors({
  origin: function (origin, callback) {
    // 允許無 origin 的請求（例如：postman, curl, 或同源請求）
    if (!origin) return callback(null, true);

    if (allowedOrigins.indexOf(origin) !== -1) {
      callback(null, true);
    } else {
      console.warn(`🚫 CORS blocked: ${origin}`);
      callback(new Error('Not allowed by CORS'));
    }
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With']
}));

// 除錯用的 Middleware，記錄收到的請求來源（遮蔽 query string 中的 lineUserId，避免身分憑證外洩到 log）
app.use((req, res, next) => {
  const safeUrl = req.url.replace(/([?&]lineUserId=)[^&]+/gi, '$1***');
  console.log(`${req.method} ${safeUrl} - Origin: ${req.get('origin')}`);
  next();
});

// LINE Webhook 端點 - 必須放在 express.json() 之前，因為它需要原始 Request Body 進行簽章驗證
app.post('/webhook', line.middleware(config), (req, res) => {
  Promise.all(req.body.events.map(handleEvent))
    .then((result) => res.json(result))
    .catch((err) => {
      console.error('Error handling events:', err);
      res.status(500).end();
    });
});

app.use(express.json()); // For handling payment API bodies and other JSON requests

// ============================================
// 管理員認證 API (Admin Auth)
// ============================================

// 管理員登入
app.post('/api/admin/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: '帳號和密碼為必填' });
    }
    const result = await adminLogin(username, password);
    res.json(result);
  } catch (error) {
    res.status(401).json({ error: error.message });
  }
});

// OTP 驗證後登入（跳過密碼驗證）
app.post('/api/admin/login-otp', async (req, res) => {
  try {
    const { username, accessToken } = req.body;
    if (!username) {
      return res.status(400).json({ error: '帳號為必填' });
    }
    // accessToken：前端完成 Supabase Email OTP 驗證後取得的憑證，後端據此驗證身分
    const result = await adminLoginByOtp(username, accessToken);
    res.json(result);
  } catch (error) {
    res.status(401).json({ error: error.message });
  }
});

// 取得當前管理員資訊
app.get('/api/admin/me', requireAuth(), async (req, res) => {
  res.json(req.admin);
});

// 管理員列表
app.get('/api/admin/list', requireAuth('admins'), async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('admins')
      .select('id, username, name, role, created_at, line_user_id')
      .order('created_at', { ascending: false });
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 解除 LINE 綁定（綁錯人時重置，員工可重新綁）
app.post('/api/admin/:id/unbind', requireAuth('admins'), async (req, res) => {
  try {
    // 先取得原本綁定的 line_user_id，清除後把該用戶選單切回預設（未綁定）
    const { data: before } = await supabase.from('admins').select('line_user_id').eq('id', req.params.id).maybeSingle();
    const { error } = await supabase.from('admins').update({ line_user_id: null }).eq('id', req.params.id);
    if (error) throw error;
    if (before?.line_user_id) await StaffRichMenu.unlinkMenu(before.line_user_id);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 新增管理員
app.post('/api/admin/create', requireAuth('admins'), async (req, res) => {
  try {
    const { name, username, password, role } = req.body;
    if (!name || !username || !password) {
      return res.status(400).json({ error: '名稱、帳號和密碼為必填' });
    }
    const password_hash = await bcrypt.hash(password, 10);
    const { data, error } = await supabase
      .from('admins')
      .insert([{ name, username, password: '***', password_hash, role: role || 'starter' }])
      .select('id, username, name, role, created_at')
      .single();
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// 更新管理員
app.put('/api/admin/:id', requireAuth('admins'), async (req, res) => {
  try {
    const { role, name } = req.body;
    const updateData = {};
    if (role) updateData.role = role;
    if (name) updateData.name = name;
    const { data, error } = await supabase
      .from('admins')
      .update(updateData)
      .eq('id', req.params.id)
      .select('id, username, name, role, created_at')
      .single();
    if (error) throw error;
    res.json(data);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// 刪除管理員
app.delete('/api/admin/:id', requireAuth('admins'), async (req, res) => {
  try {
    if (req.params.id === req.admin.adminId) {
      return res.status(400).json({ error: '無法刪除自己的帳號' });
    }
    const { error } = await supabase.from('admins').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ success: true });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// ============================================
// 角色管理 API (Role Management)
// ============================================

app.get('/api/roles', requireAuth('admins'), async (req, res) => {
  try {
    const roles = await RoleMgmt.getAllRoles();
    res.json(roles);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/roles', requireAuth('admins'), async (req, res) => {
  try {
    const role = await RoleMgmt.createRole(req.body);
    res.json(role);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.put('/api/roles/:id', requireAuth('admins'), async (req, res) => {
  try {
    const role = await RoleMgmt.updateRole(req.params.id, req.body);
    res.json(role);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.delete('/api/roles/:id', requireAuth('admins'), async (req, res) => {
  try {
    const result = await RoleMgmt.deleteRole(req.params.id);
    res.json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// 健康檢查端點（含 DB 連線驗證）
app.get('/health', async (req, res) => {
  const checks = { db: 'unknown', line: 'unknown' };
  let healthy = true;

  // 檢查 Supabase 連線
  try {
    const { error } = await supabase
      .from('system_settings')
      .select('key')
      .limit(1);
    checks.db = error ? 'error' : 'ok';
    if (error) healthy = false;
  } catch (err) {
    checks.db = 'error';
    healthy = false;
  }

  // 檢查 LINE Bot 設定
  checks.line = config.channelAccessToken ? 'ok' : 'missing_token';
  if (!config.channelAccessToken) healthy = false;

  const status = healthy ? 'ok' : 'degraded';
  res.status(healthy ? 200 : 503).json({ status, checks });
});

app.get('/', (req, res) => {
  res.send('LINE Bot Booking Service is running!');
});

// Helper: LINE Pay Signature
function generateLinePayHeaders(uri, body) {
  const nonce = uuid.v4();
  const stringToSign = linePayConfig.channelSecret + uri + JSON.stringify(body) + nonce;
  const signature = crypto
    .createHmac('sha256', linePayConfig.channelSecret)
    .update(stringToSign)
    .digest('base64');

  return {
    'Content-Type': 'application/json',
    'X-LINE-ChannelId': linePayConfig.channelId,
    'X-LINE-Authorization-Nonce': nonce,
    'X-LINE-Authorization': signature,
  };
}

// 建立 LINE Pay 交易
app.post('/api/payment/request', async (req, res) => {
  try {
    const { amount, bookingId, productName } = req.body;

    // Development Mode: Skip LINE Pay API if credentials are 'development'
    if (linePayConfig.channelId === 'development') {
      console.log('🔧 Development Mode: Bypassing LINE Pay API');
      console.log(`Mock Payment for Booking ${bookingId}: $${amount}`);

      // Return a mock confirmation URL that will directly confirm the booking
      const mockConfirmUrl = `${process.env.BASE_URL}/api/payment/confirm?transactionId=dev_${Date.now()}&orderId=order_${bookingId}_${Date.now()}`;
      return res.json(mockConfirmUrl);
    }

    // Production Mode: Use real LINE Pay API
    const uri = '/v3/payments/request';
    const body = {
      amount: parseInt(amount),
      currency: 'TWD',
      orderId: `order_${bookingId}_${Date.now()}`,
      packages: [
        {
          id: `pkg_${bookingId}`,
          amount: parseInt(amount),
          name: productName || 'Golf Booking',
          products: [
            {
              name: productName || 'Golf Booking',
              quantity: 1,
              price: parseInt(amount),
            },
          ],
        },
      ],
      redirectUrls: {
        confirmUrl: `${process.env.BASE_URL}/api/payment/confirm`,
        cancelUrl: `${process.env.FRONTEND_URL || process.env.BASE_URL}/payment/failure`,
      },
    };

    const headers = generateLinePayHeaders(uri, body);
    const response = await axios.post(`${linePayConfig.apiUrl}${uri}`, body, { headers });

    if (response.data.returnCode === '0000') {
      res.json(response.data.info.paymentUrl.web);
    } else {
      res.status(400).json(response.data);
    }
  } catch (error) {
    console.error('LINE Pay Request Error:', error.response?.data || error.message);
    res.status(500).json({ error: 'Payment request failed' });
  }
});

// 確認 LINE Pay 交易
app.get('/api/payment/confirm', async (req, res) => {
  const { transactionId, orderId } = req.query;

  try {
    // Extract bookingId from orderId (Format: order_uuid_timestamp)
    const bookingId = orderId.split('_')[1];

    if (!bookingId) {
      return res.redirect(`${process.env.FRONTEND_URL || process.env.BASE_URL}/payment/failure?error=invalid_order`);
    }

    // Development Mode: Auto-confirm if transaction ID starts with 'dev_'
    if (transactionId.startsWith('dev_')) {
      console.log('🔧 Development Mode: Auto-confirming payment');

      const { error: updateError } = await supabase
        .from('bookings')
        .update({
          payment_status: 'paid',
          line_pay_transaction_id: transactionId,
          status: 'confirmed'
        })
        .eq('id', bookingId);

      if (updateError) {
        console.error('Error updating booking status:', updateError);
        return res.redirect(`${process.env.FRONTEND_URL || process.env.BASE_URL}/payment/failure?error=db_update_failed`);
      }

      return res.redirect(`${process.env.FRONTEND_URL || process.env.BASE_URL}/payment/success?transactionId=${transactionId}`);
    }

    // Production Mode: Confirm with LINE Pay API
    // 1. Fetch booking details to get the amount
    const { data: booking, error: fetchError } = await supabase
      .from('bookings')
      .select('amount')
      .eq('id', bookingId)
      .single();

    if (fetchError || !booking) {
      console.error('Error fetching booking:', fetchError);
      return res.redirect(`${process.env.FRONTEND_URL || process.env.BASE_URL}/payment/failure?error=booking_not_found`);
    }

    // 2. Confirm LINE Pay Transaction
    const uri = `/v3/payments/${transactionId}/confirm`;
    const body = {
      amount: parseInt(booking.amount),
      currency: 'TWD',
    };

    const headers = generateLinePayHeaders(uri, body);
    const response = await axios.post(`${linePayConfig.apiUrl}${uri}`, body, { headers });

    if (response.data.returnCode === '0000') {
      // 3. Update booking status in Supabase
      const { error: updateError } = await supabase
        .from('bookings')
        .update({
          payment_status: 'paid',
          line_pay_transaction_id: transactionId,
          status: 'confirmed'
        })
        .eq('id', bookingId);

      if (updateError) {
        console.error('Error updating booking status:', updateError);
        // Still redirect to success since payment was taken, but log the error
      }

      res.redirect(`${process.env.FRONTEND_URL || process.env.BASE_URL}/payment/success?transactionId=${transactionId}`);
    } else {
      res.redirect(`${process.env.FRONTEND_URL || process.env.BASE_URL}/payment/failure?code=${response.data.returnCode}`);
    }
  } catch (error) {
    console.error('LINE Pay Confirm Error:', error.response?.data || error.message);
    res.redirect(`${process.env.FRONTEND_URL || process.env.BASE_URL}/payment/failure?error=confirm_failed`);
  }
});

// Import sync script
const { syncUsers } = require('./scripts/syncUsers');

// Sync Users Endpoint
app.post('/api/users/sync', requireAuth('users'), async (req, res) => {
  try {
    const result = await syncUsers();
    if (result.success) {
      res.json(result);
    } else {
      res.status(500).json(result);
    }
  } catch (error) {
    console.error('Sync Endpoint Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// Get Users Endpoint with Filtering and Pagination
app.get('/api/users', requireAuth('users'), async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = parseInt(req.query.limit) || 100;
    const offset = (page - 1) * limit;

    // Build query with filters
    let query = supabase.from('users').select('*', { count: 'exact' });

    // Apply filters
    if (req.query.member_no) {
      query = query.ilike('member_no', `%${req.query.member_no}%`);
    }
    if (req.query.display_name) {
      query = query.ilike('display_name', `%${req.query.display_name}%`);
    }
    if (req.query.phone) {
      query = query.ilike('phone', `%${req.query.phone}%`);
    }
    if (req.query.golfer_type) {
      query = query.ilike('golfer_type', `%${req.query.golfer_type}%`);
    }
    if (req.query.line_bound === 'true') {
      query = query.not('line_user_id', 'is', null);
    } else if (req.query.line_bound === 'false') {
      query = query.is('line_user_id', null);
    }

    // Apply pagination and ordering
    query = query.order('created_at', { ascending: false }).range(offset, offset + limit - 1);

    // 改名紀錄只用來標示「已改名」，讀取失敗不影響會員列表
    const nameEditsPromise = MemberNameEdit.getEditLog().catch(err => {
      console.error('Get Member Name Edits Error:', err);
      return {};
    });
    const [{ data, count, error }, nameEdits] = await Promise.all([query, nameEditsPromise]);

    if (error) throw error;

    res.json({
      users: (data || []).map(u => ({ ...u, name_edited: Boolean(nameEdits[u.id]) })),
      total: count || 0,
      page,
      totalPages: Math.ceil((count || 0) / limit)
    });
  } catch (error) {
    console.error('Get Users Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// 修改會員名稱（只改名字；留紀錄；之後試算表同步不覆蓋）
app.put('/api/users/:id/display-name', requireAuth('users'), async (req, res) => {
  try {
    const result = await MemberNameEdit.renameMember({
      userId: req.params.id,
      newName: req.body?.displayName,
      operator: req.admin?.name,
    });
    res.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof MemberNameEdit.NameEditError) {
      return res.status(error.status).json({ success: false, code: error.code, error: error.message });
    }
    console.error('Rename Member Error:', error);
    res.status(500).json({ success: false, error: '修改失敗，請稍後再試' });
  }
});

// 改名紀錄（最新在前）；帶 userId 只看該會員
app.get('/api/member-name-edits', requireAuth('users'), async (req, res) => {
  try {
    const all = MemberNameEdit.flattenLog(await MemberNameEdit.getEditLog());
    const edits = req.query.userId ? all.filter(e => e.userId === req.query.userId) : all;
    res.json({ success: true, edits });
  } catch (error) {
    console.error('Get Member Name Edits Error:', error);
    res.status(500).json({ success: false, error: '讀取紀錄失敗' });
  }
});

// Get Users Endpoint with Filtering and Pagination
// ... (previous code)

// --- Advanced Booking API ---

// 1. Get System Settings (公開 + 後台皆可存取)
app.get('/api/settings', optionalAuth, async (req, res) => {
  try {
    const settings = await getSettings();
    // 不對外暴露 kiosk_pin
    const { kiosk_pin, ...publicSettings } = settings;
    res.json(publicSettings);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 時區設定：讀取公開（前端/核銷站顯示時間都要用），寫入需 settings 權限
app.get('/api/config/timezone', async (req, res) => {
  try {
    res.json(await AppConfig.getTimezone());
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/settings/timezone', requireAuth('settings'), async (req, res) => {
  try {
    const value = await AppConfig.updateTimezone(req.body || {});
    res.json({ success: true, ...value });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// Kiosk PIN 驗證（不回傳 PIN 本身，只驗證對錯）
app.post('/api/kiosk/verify-pin', async (req, res) => {
  try {
    const { pin } = req.body;
    if (!pin) return res.status(400).json({ error: '請輸入 PIN 碼' });
    const settings = await getSettings();
    const correct = settings.kiosk_pin || '1688';
    if (pin === correct) {
      res.json({ success: true });
    } else {
      res.status(401).json({ success: false, error: 'PIN 碼錯誤' });
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 2. Update System Settings
app.post('/api/settings', requireAuth('settings'), async (req, res) => {
  try {
    const updated = await updateSettings(req.body);
    res.json(updated);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// 3. Get Available Time Slots (公開 + 後台皆可存取)
app.get('/api/slots', optionalAuth, async (req, res) => {
  try {
    const { date } = req.query;
    if (!date) return res.status(400).json({ error: 'Date is required' });

    const slots = await generateTimeSlots(date);
    res.json(slots);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 4. Create Booking (Server-side validated)
app.post('/api/bookings', async (req, res) => {
  try {
    const { phone, date, time, holes, players_count, players_info, needs_cart, needs_caddie } = req.body;

    // Validate required fields
    if (!phone || !date || !time || !holes || !players_count) {
      return res.status(400).json({ error: '缺少必要欄位 (phone, date, time, holes, players_count)' });
    }

    // Validate phone format (Taiwan mobile)
    if (!/^09\d{8}$/.test(phone.replace(/[^0-9]/g, ''))) {
      return res.status(400).json({ error: '請輸入正確的台灣手機號碼格式 (09開頭，共10碼)' });
    }

    // Validate holes
    if (![9, 18].includes(Number(holes))) {
      return res.status(400).json({ error: 'holes 必須為 9 或 18' });
    }

    // Validate players_info names
    if (!Array.isArray(players_info) || players_info.length < players_count) {
      return res.status(400).json({ error: '球友資料不完整' });
    }
    for (let i = 0; i < players_count; i++) {
      if (!players_info[i]?.name || players_info[i].name.trim() === '') {
        return res.status(400).json({ error: `第 ${i + 1} 位球友的姓名為必填` });
      }
    }

    // 擋下過去的日期、今天已過的時段、今天一小時內的時段（用台灣時間判斷）
    const pastError = pastBookingError({ date, time });
    if (pastError) {
      return res.status(400).json({ error: pastError });
    }

    // Check if date is closed (operational calendar)
    const { data: calOverride } = await supabase
      .from('operational_calendar')
      .select('status')
      .eq('date', date)
      .maybeSingle();
    if (calOverride && (calOverride.status === 'closed' || calOverride.status === 'emergency_closed')) {
      return res.status(400).json({ error: '該日期為休場日，無法預約' });
    }

    // Check if time slot is hidden by admin (stored in system_settings)
    const { data: hiddenData } = await supabase
      .from('system_settings')
      .select('value')
      .eq('key', 'hidden_slots')
      .maybeSingle();
    if (hiddenData?.value?.[date] && Array.isArray(hiddenData.value[date])) {
      const timeShort = time.slice(0, 5);
      if (hiddenData.value[date].includes(timeShort)) {
        return res.status(400).json({ error: '此時段已被管理員關閉，無法預約' });
      }
    }

    // Check duplicate booking: same user + date + time
    const cleanPhone = phone.replace(/[^0-9]/g, '');
    const { data: userRows } = await supabase.from('users').select('id').eq('phone', cleanPhone);
    const userIds = (userRows || []).map(u => u.id);
    if (userIds.length > 0) {
      const { data: dupRows } = await supabase
        .from('bookings')
        .select('id')
        .eq('date', date)
        .eq('time', time)
        .neq('status', 'cancelled')
        .in('user_id', userIds);
      if (dupRows && dupRows.length > 0) {
        return res.status(409).json({ error: '您已預約此時段，請勿重複預約' });
      }
    }

    // Check time slot availability (no duplicate booking at same date+time)
    const { data: existingBookings, error: checkError } = await supabase
      .from('bookings')
      .select('id')
      .eq('date', date)
      .eq('time', time)
      .neq('status', 'cancelled');

    if (checkError) throw checkError;

    // Get settings to check max groups per slot
    const settings = await getSettings();
    const maxGroupsPerSlot = parseInt(settings.max_groups_per_slot) || 1;
    if (existingBookings && existingBookings.length >= maxGroupsPerSlot) {
      return res.status(409).json({ error: '此時段已額滿，請選擇其他時段或加入候補' });
    }

    // Find user by phone
    const { data: users, error: userError } = await supabase
      .from('users')
      .select('id, line_user_id, display_name')
      .eq('phone', phone.replace(/[^0-9]/g, ''))
      .order('created_at', { ascending: false })
      .limit(1);

    if (userError) throw userError;

    let userId, lineUserId, displayName;
    if (users && users.length > 0) {
      userId = users[0].id;
      lineUserId = users[0].line_user_id;
      displayName = users[0].display_name;
    } else {
      return res.status(404).json({ error: '找不到使用者資料，請先完成註冊' });
    }

    // 散客自動併組（啟用日 + 強制）：1~2 人散客、未同意併組、當天尚有未滿組 → 擋下，請先併組。
    // 功能未啟用 / 非啟用日 / 非強制 → isActiveOn 或 force 為 false，整段跳過，建立流程完全照舊（零影響）。
    try {
      const gmConfig = await GroupMatching.getConfig();
      const accepted = req.body.allow_matching === true;
      if (gmConfig.force && Number(players_count) <= 2 && !accepted && GroupMatching.isActiveOn(date, gmConfig)) {
        const { groups } = await GroupMatching.findMergeableGroups({
          date, time, excludeUserId: userId, config: gmConfig, bookingSettings: settings,
          playersCount: Number(players_count),
        });
        if (groups.length > 0) {
          return res.status(409).json({
            error: '本日採自動併組，請選擇併入現有組別（或勾選同意併組）',
            code: 'MERGE_REQUIRED',
            groups,
          });
        }
      }
    } catch (gmErr) {
      console.warn('Group matching check skipped:', gmErr.message);
    }

    // Calculate amount via RateManagement (best-effort, fallback to 0)
    const amount = (await BookingAmount.estimateAmount(
      { date, holes, players_count, needs_cart, needs_caddie },
      RateManagement.calculateTotalFee
    )) || 0;

    // Insert booking
    const { data: booking, error: insertError } = await supabase
      .from('bookings')
      .insert([{
        user_id: userId,
        date,
        time,
        holes: Number(holes),
        players_count: Number(players_count),
        status: 'confirmed',
        players_info: players_info.slice(0, players_count),
        needs_cart: !!needs_cart,
        needs_caddie: !!needs_caddie,
        amount,
        payment_status: 'pending'
      }])
      .select('id')
      .single();

    if (insertError) throw insertError;

    // 發送 LINE 預約成功通知
    if (lineUserId) {
      const bookerName = players_info[0]?.name || displayName || '會員';
      const dateStr = date.replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$2/$3');
      const timeStr = time.substring(0, 5);
      const msg = [
        '✅ 預約成功通知',
        '',
        `📅 日期：${dateStr}`,
        `🕐 時間：${timeStr}`,
        `👥 人數：${players_count}位`,
        `📝 預約人：${bookerName}`,
        `⛳ 洞數：${holes}洞`,
        '',
        '請於現場付款，祝您擊球愉快！',
      ].join('\n');
      sendPushMessage(lineUserId, [{ type: 'text', text: msg }]).catch(err =>
        console.error('Booking push message failed:', err.message)
      );
    }

    res.json({ success: true, booking_id: booking.id, amount });
  } catch (error) {
    console.error('Create Booking Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// 4.5 Join Waitlist (Server-side validated)
app.post('/api/waitlist', async (req, res) => {
  try {
    const { phone, date, players_count, peak_type } = req.body;

    // Validate required fields
    if (!phone || !date || !players_count || !peak_type) {
      return res.status(400).json({ error: '缺少必要欄位 (phone, date, players_count, peak_type)' });
    }

    // Validate phone format
    if (!/^09\d{8}$/.test(phone.replace(/[^0-9]/g, ''))) {
      return res.status(400).json({ error: '請輸入正確的台灣手機號碼格式 (09開頭，共10碼)' });
    }

    // Validate peak_type
    if (!['peak_a', 'peak_b'].includes(peak_type)) {
      return res.status(400).json({ error: 'peak_type 必須為 peak_a 或 peak_b' });
    }

    // Find user by phone
    const { data: users, error: userError } = await supabase
      .from('users')
      .select('id')
      .eq('phone', phone.replace(/[^0-9]/g, ''))
      .order('created_at', { ascending: false })
      .limit(1);

    if (userError) throw userError;

    if (!users || users.length === 0) {
      return res.status(404).json({ error: '找不到使用者資料，請先完成註冊' });
    }

    const userId = users[0].id;

    // Prevent duplicate: same user + same date + same peak_type
    const { data: existing, error: dupError } = await supabase
      .from('waitlist')
      .select('id')
      .eq('user_id', userId)
      .eq('date', date)
      .eq('peak_type', peak_type)
      .in('status', ['queued', 'notified']);

    if (dupError) throw dupError;

    if (existing && existing.length > 0) {
      return res.status(409).json({ error: '您已在此日期此時段的候補名單中' });
    }

    // Get peak time range from settings
    const settings = await getSettings();
    const peakConfig = peak_type === 'peak_a' ? settings.peak_a : settings.peak_b;

    // Insert waitlist entry
    const { error: insertError } = await supabase
      .from('waitlist')
      .insert([{
        user_id: userId,
        date,
        desired_time_start: peakConfig.start,
        desired_time_end: peakConfig.end,
        players_count: Number(players_count),
        status: 'queued',
        peak_type
      }]);

    if (insertError) throw insertError;

    res.json({ success: true, message: '已成功加入候補清單' });
  } catch (error) {
    console.error('Waitlist Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// ── 散客自動併組（GroupMatching）──
// 功能總開關 group_matching.enabled 預設 false；未啟用或非啟用日 → active:false、groups:[]，
// 前端據此完全走既有預約流程（零影響）。

// 查當天可併組候選（LIFF 預約頁；去識別，不含姓名電話）
app.get('/api/bookings/mergeable', async (req, res) => {
  try {
    const { date, time, phone, players } = req.query; // players：這次要併入的人數，只列空位夠的組
    if (!date) return res.status(400).json({ error: '缺少日期' });
    const config = await GroupMatching.getConfig();
    if (!GroupMatching.isActiveOn(date, config)) return res.json({ active: false, groups: [] });

    let excludeUserId = null;
    if (phone) {
      const clean = String(phone).replace(/[^0-9]/g, '');
      const { data: u } = await supabase.from('users').select('id').eq('phone', clean).limit(1);
      excludeUserId = u?.[0]?.id || null;
    }
    const bookingSettings = await getSettings();
    const result = await GroupMatching.findMergeableGroups({
      date, time, excludeUserId, config, bookingSettings, playersCount: players,
    });
    res.json({ ...result, force: config.force }); // force：前端據此決定是否提供「自己開組」

  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 併入既有組（散客同意併組時呼叫）
app.post('/api/bookings/join-group', async (req, res) => {
  try {
    const { phone, target_booking_id, players_info } = req.body || {};
    if (!phone || !target_booking_id || !Array.isArray(players_info) || players_info.length === 0) {
      return res.status(400).json({ error: '缺少必要欄位 (phone, target_booking_id, players_info)' });
    }
    const clean = String(phone).replace(/[^0-9]/g, '');
    if (!/^09\d{8}$/.test(clean)) return res.status(400).json({ error: '請輸入正確的台灣手機號碼格式' });
    for (const p of players_info) {
      if (!p?.name || String(p.name).trim() === '') return res.status(400).json({ error: '球友姓名為必填' });
    }

    // 散客須為已註冊會員（與建立預約一致）
    const { data: users } = await supabase.from('users')
      .select('id, line_user_id, display_name').eq('phone', clean)
      .order('created_at', { ascending: false }).limit(1);
    if (!users || users.length === 0) return res.status(404).json({ error: '找不到使用者資料，請先完成註冊' });

    const config = await GroupMatching.getConfig();
    const { data: target } = await supabase.from('bookings').select('id, date, status').eq('id', target_booking_id).maybeSingle();
    if (!target) return res.status(404).json({ error: '找不到目標組' });
    if (!GroupMatching.isActiveOn(target.date, config)) return res.status(400).json({ error: '該日未開放自動併組' });

    // 帶散客手機進 players_info，供「我的預約」查找
    const joiners = players_info.map(p => ({ name: String(p.name).trim(), phone: p.phone || clean }));
    const result = await GroupMatching.joinGroup({ targetBookingId: target_booking_id, joiners, config });

    // LINE 併組成功通知（best-effort）
    if (users[0].line_user_id) {
      const dateStr = String(target.date).replace(/^(\d{4})-(\d{2})-(\d{2})$/, '$2/$3');
      sendPushMessage(users[0].line_user_id,
        [{ type: 'text', text: `✅ 併組成功\n${dateStr} 已為您安排併組，該組目前 ${result.players_count} 人。` }]).catch(() => {});
    }
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// 後台：讀/寫 自動併組設定（enabled/enabledWeekdays/enabledDates/force/maxPerGroup）
app.get('/api/group-matching-settings', requireAuth('settings'), async (req, res) => {
  try {
    res.json(await GroupMatching.getConfig());
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
app.post('/api/group-matching-settings', requireAuth('settings'), async (req, res) => {
  try {
    const clean = GroupMatching.normalizeConfig(req.body?.config || req.body);
    await supabase.from('system_settings').upsert({
      key: GroupMatching.SETTINGS_KEY, value: clean, updated_at: new Date().toISOString(),
    });
    res.json({ success: true, config: clean });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── MCP 介面（給 AI 助理用的預約查詢工具）──
// 金鑰放環境變數 MCP_API_KEY，用 Authorization: Bearer 驗證；沒設定時回 503（介面關閉）。
// 流量限制：金鑰正確每分鐘 120 次（MCP_RATE_LIMIT_PER_MINUTE 可調），金鑰錯誤每 15 分鐘 30 次。
app.use('/mcp', McpRateLimit.createMcpLimiters());
app.post('/mcp', McpServer.createHandler());
app.all('/mcp', (req, res) => res.status(405).set('Allow', 'POST').json({ error: '只支援 POST' }));

// ── 後台「AI 回覆」分頁：固定答案 + 轉給員工的清單（AiReplyAdmin）──
function sendAiReplyError(res, error) {
  if (error instanceof AiReplyAdmin.InputError) return res.status(400).json({ error: error.message });
  if (error instanceof AiReplyAdmin.NotFoundError) return res.status(404).json({ error: error.message });
  if (error instanceof AiReplyAdmin.ConflictError) return res.status(409).json({ error: error.message });
  console.error('[AiReply]', error.message);
  return res.status(500).json({ error: error.message });
}

app.get('/api/ai-reply/faq', requireAuth('ai_reply'), async (req, res) => {
  try {
    res.json(await AiReplyAdmin.getFaq());
  } catch (error) {
    sendAiReplyError(res, error);
  }
});

app.put('/api/ai-reply/faq', requireAuth('ai_reply'), async (req, res) => {
  try {
    const { items, expected_updated_at: expectedUpdatedAt } = req.body || {};
    const saved = await AiReplyAdmin.saveFaq({ items, expectedUpdatedAt: expectedUpdatedAt || null, updatedBy: req.admin?.name });
    res.json({ success: true, ...saved });
  } catch (error) {
    sendAiReplyError(res, error);
  }
});

app.get('/api/ai-reply/handoffs', requireAuth('ai_reply'), async (req, res) => {
  try {
    res.json(await AiReplyAdmin.getHandoffs());
  } catch (error) {
    sendAiReplyError(res, error);
  }
});

app.post('/api/ai-reply/handoffs/:id/status', requireAuth('ai_reply'), async (req, res) => {
  try {
    const result = await AiReplyAdmin.setHandoffStatus({ id: req.params.id, status: req.body?.status, by: req.admin?.name });
    res.json({ success: true, ...result });
  } catch (error) {
    sendAiReplyError(res, error);
  }
});

// 後台「AI 回覆」分頁：LINE 自動回覆的開關設定
app.get('/api/ai-reply/line-config', requireAuth('ai_reply'), async (req, res) => {
  try {
    res.json({
      config: await lineReplyConfig.getConfig(),
      apiKeyConfigured: Boolean(process.env.ANTHROPIC_API_KEY),
    });
  } catch (error) {
    sendAiReplyError(res, error);
  }
});

app.put('/api/ai-reply/line-config', requireAuth('ai_reply'), async (req, res) => {
  try {
    const config = await lineReplyConfig.saveConfig(req.body?.config);
    LineAiReply.clearConfigCache();
    console.log(`[LineAiReply] 設定已更新 by=${req.admin?.name || '-'} enabled=${config.enabled} audience=${config.audience}`);
    res.json({ success: true, config, apiKeyConfigured: Boolean(process.env.ANTHROPIC_API_KEY) });
  } catch (error) {
    sendAiReplyError(res, error);
  }
});

// ── 報到看板：已出發 + 全員到齊後自動移除（CheckinBoard）──
const CHECKIN_BOARD_PERMS = ['checkin_board', 'starter'];

// 看板/出發台：讀當天已出發的組 + 自動移除設定
app.get('/api/checkin-board/state', requireAnyPermission(CHECKIN_BOARD_PERMS), async (req, res) => {
  try {
    const date = String(req.query.date || '');
    if (!CheckinBoard.isValidDate(date)) return res.status(400).json({ error: '日期格式必須是 YYYY-MM-DD' });
    const [config, departed] = await Promise.all([CheckinBoard.getConfig(), CheckinBoard.getDeparted(date)]);
    res.json({ date, config, autoHideSeconds: CheckinBoard.effectiveAutoHideSeconds(config), departed });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 看板：按「已出發」（departed=true）或「復原」（departed=false）
app.post('/api/checkin-board/departed', requireAnyPermission(CHECKIN_BOARD_PERMS), async (req, res) => {
  try {
    const { date, booking_id: bookingId, departed } = req.body || {};
    if (!CheckinBoard.isValidDate(date)) return res.status(400).json({ error: '日期格式必須是 YYYY-MM-DD' });
    if (typeof bookingId !== 'string' || !bookingId) return res.status(400).json({ error: '缺少預約編號' });
    if (typeof departed !== 'boolean') return res.status(400).json({ error: 'departed 必須是 true 或 false' });

    if (departed) {
      const { data: booking, error: bErr } = await supabase
        .from('bookings').select('id, date, status').eq('id', bookingId).maybeSingle();
      if (bErr) return res.status(500).json({ error: `讀取預約失敗：${bErr.message}` });
      if (!booking || booking.date !== date) return res.status(404).json({ error: '找不到這一天的這筆預約' });
      if (booking.status === 'cancelled') return res.status(400).json({ error: '這筆預約已取消' });
    }

    const map = await CheckinBoard.setDeparted({ date, bookingId, departed, nowIso: new Date().toISOString() });
    CheckinBoard.pruneOldDeparted(CheckinBoard.pruneCutoff()).catch(err => console.error('[CheckinBoard] 清除舊紀錄失敗:', err.message));
    res.json({ success: true, date, departed: map });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 後台參數設定：讀/寫 自動移除設定
app.get('/api/checkin-board-settings', requireAuth('settings'), async (req, res) => {
  try {
    res.json(await CheckinBoard.getConfig());
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
app.post('/api/checkin-board-settings', requireAuth('settings'), async (req, res) => {
  try {
    const config = await CheckinBoard.saveConfig(req.body?.config || req.body);
    res.json({ success: true, config });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── 票券到期提醒（ExpiryReminder）──
app.get('/api/expiry-reminder-settings', requireAuth('settings'), async (req, res) => {
  try {
    res.json(await ExpiryReminder.getConfig());
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
app.post('/api/expiry-reminder-settings', requireAuth('settings'), async (req, res) => {
  try {
    const clean = ExpiryReminder.normalizeConfig(req.body?.config || req.body);
    await supabase.from('system_settings').upsert({
      key: ExpiryReminder.SETTINGS_KEY, value: clean, updated_at: new Date().toISOString(),
    });
    res.json({ success: true, config: clean });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});
// 手動執行 / 試算（dry-run 不發送）；供後台按鈕與排程共用
app.post('/api/admin/expiry-reminders/run', requireAuth('admins'), async (req, res) => {
  try {
    const dryRun = req.body?.dryRun !== false; // 預設 dry-run，需明確傳 false 才真的發
    const result = await ExpiryReminder.run({ dryRun });
    res.json({ success: true, ...result });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 5. Cancel Booking (Trigger HOP)
app.post('/api/bookings/:id/cancel', requireAuth('starter'), async (req, res) => {
  try {
    const { id } = req.params;

    // Update DB
    const { error } = await supabase
      .from('bookings')
      .update({ status: 'cancelled' })
      .eq('id', id);

    if (error) throw error;

    // Trigger Waitlist Logic
    await processWaitlist(id);

    res.json({ success: true, message: 'Booking cancelled and waitlist processed' });
  } catch (error) {
    console.error('Cancel Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// 5.4 客人自己取消預約（LIFF「我的預約」）：取消後通知候補名單
app.post('/api/bookings/:id/customer-cancel', async (req, res) => {
  try {
    // 照客人頁面存的手機字串查（舊資料有市話、橫線），和「我的預約」找預約的方式一致
    const phones = BookingCancel.phoneLookupValues(req.body?.phone);
    if (phones.length === 0) return res.status(400).json({ error: '請提供手機號碼' });

    const { data: userRows, error: uErr } = await supabase.from('users').select('id').in('phone', phones);
    if (uErr) throw uErr;
    const { data: booking, error: bErr } = await supabase
      .from('bookings').select('id, user_id, status').eq('id', req.params.id).maybeSingle();
    if (bErr) throw bErr;

    const check = BookingCancel.checkCustomerCancel(booking, (userRows || []).map(u => u.id));
    if (!check.ok) return res.status(check.status).json({ error: check.error });
    if (check.alreadyCancelled) return res.json({ success: true, alreadyCancelled: true });

    // 只在還沒報到、還沒取消時才改，避免和櫃台同時操作互蓋
    const { data: updated, error } = await supabase
      .from('bookings')
      .update({ status: 'cancelled' })
      .eq('id', booking.id)
      .eq('status', booking.status)
      .select('id');
    if (error) throw error;
    if (!updated || updated.length === 0) {
      return res.status(409).json({ error: '預約狀態剛剛有變動，請重新整理後再試' });
    }

    try {
      await processWaitlist(booking.id);
    } catch (wlErr) {
      console.error('Customer cancel: waitlist processing failed:', wlErr.message);
    }
    res.json({ success: true });
  } catch (error) {
    console.error('Customer Cancel Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// 5.5 Update Booking (Edit players_info, players_count, holes, date, time, etc.)
app.put('/api/bookings/:id', requireAuth('starter'), async (req, res) => {
  try {
    const { id } = req.params;
    const { players_info, players_count, holes, needs_cart, needs_caddie, date, time } = req.body;

    const updateData = {};
    if (players_info !== undefined) {
      if (!Array.isArray(players_info)) {
        return res.status(400).json({ error: 'players_info 必須為陣列' });
      }
      updateData.players_info = players_info;
    }
    if (players_count !== undefined) updateData.players_count = Number(players_count);
    if (holes !== undefined) updateData.holes = Number(holes);
    if (needs_cart !== undefined) updateData.needs_cart = !!needs_cart;
    if (needs_caddie !== undefined) updateData.needs_caddie = !!needs_caddie;

    // Handle date/time reschedule
    if (date !== undefined || time !== undefined) {
      // Fetch original booking to get current date/time
      const { data: original, error: fetchErr } = await supabase
        .from('bookings')
        .select('date, time, status')
        .eq('id', id)
        .single();
      if (fetchErr) throw fetchErr;
      if (original.status === 'cancelled') {
        return res.status(400).json({ error: '已取消的預約無法改期' });
      }

      const newDate = date || original.date;
      const newTime = time || original.time;

      // Check slot availability at new date/time (exclude self)
      const { data: existingBookings, error: checkErr } = await supabase
        .from('bookings')
        .select('id')
        .eq('date', newDate)
        .eq('time', newTime)
        .neq('status', 'cancelled')
        .neq('id', id);
      if (checkErr) throw checkErr;

      const settings = await getSettings();
      const maxGroupsPerSlot = parseInt(settings.max_groups_per_slot) || 1;
      if (existingBookings && existingBookings.length >= maxGroupsPerSlot) {
        return res.status(409).json({ error: '目標時段已額滿，請選擇其他時段' });
      }

      if (date !== undefined) updateData.date = date;
      if (time !== undefined) updateData.time = time;
    }

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({ error: '無更新內容' });
    }

    // 人數、洞數、球車、桿弟、日期有改時，重算預估金額（已付款或算不出來時保留原金額）
    if (BookingAmount.needsRecalc(updateData)) {
      const { data: current, error: curErr } = await supabase
        .from('bookings')
        .select('date, holes, players_count, needs_cart, needs_caddie, payment_status')
        .eq('id', id)
        .maybeSingle();
      if (curErr) throw curErr;
      if (!current) return res.status(404).json({ error: '找不到這筆預約' });
      Object.assign(updateData, await BookingAmount.amountPatch(current, updateData, RateManagement.calculateTotalFee));
    }

    const { error } = await supabase
      .from('bookings')
      .update(updateData)
      .eq('id', id);

    if (error) throw error;
    res.json({ success: true, amount: updateData.amount });
  } catch (error) {
    console.error('Update Booking Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// 5.6 Create Group Booking (果嶺隊預約)
app.post('/api/bookings/group', requireAuth('starter'), async (req, res) => {
  try {
    const { date, time, total_players, leader_name, leader_phone, members, holes, needs_cart, needs_caddie } = req.body;

    if (!date || !time || !total_players || !leader_name || !leader_phone) {
      return res.status(400).json({ error: '缺少必要欄位 (date, time, total_players, leader_name, leader_phone)' });
    }

    if (total_players < 1 || total_players > 100) {
      return res.status(400).json({ error: '人數須介於 1 ~ 100 人' });
    }

    // Build players_info: leader + members
    const players_info = [{ name: leader_name, phone: leader_phone }];
    if (Array.isArray(members)) {
      members.forEach(m => {
        players_info.push({ name: m.name || '(待補)', phone: m.phone || '' });
      });
    }
    // Fill remaining with placeholders
    while (players_info.length < total_players) {
      players_info.push({ name: '(待補)', phone: '' });
    }

    // Calculate how many groups needed (4 per group, round up)
    const groupCount = Math.ceil(total_players / 4);

    // Parse start time
    const [startH, startM] = time.split(':').map(Number);
    const interval = 5; // minutes between groups
    const bookingHoles = holes || 18;

    const createdBookings = [];

    for (let g = 0; g < groupCount; g++) {
      const groupStartMinutes = startH * 60 + startM + (g * interval);
      const gh = Math.floor(groupStartMinutes / 60);
      const gm = groupStartMinutes % 60;
      const groupTime = `${String(gh).padStart(2, '0')}:${String(gm).padStart(2, '0')}:00`;

      // Assign players to this group (4 per group, last group may have fewer)
      const startIdx = g * 4;
      const endIdx = Math.min(startIdx + 4, total_players);
      const groupPlayers = players_info.slice(startIdx, endIdx);

      const { data: booking, error } = await supabase
        .from('bookings')
        .insert([{
          date,
          time: groupTime,
          holes: bookingHoles,
          players_count: groupPlayers.length,
          players_info: groupPlayers,
          status: 'confirmed',
          needs_cart: !!needs_cart,
          needs_caddie: !!needs_caddie,
          amount: 0,
          payment_status: 'pending',
          notes: `果嶺隊預約 (${leader_name}) - 第 ${g + 1}/${groupCount} 組`
        }])
        .select('id, time')
        .single();

      if (error) throw error;
      createdBookings.push(booking);
    }

    res.json({
      success: true,
      group_count: groupCount,
      total_players,
      bookings: createdBookings
    });
  } catch (error) {
    console.error('Group Booking Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// 手動更新用戶 Rich Menu API
app.post('/api/user/richmenu', async (req, res) => {
  try {
    const { lineUserId } = req.body;
    if (!lineUserId) {
      return res.status(400).json({ error: 'Missing lineUserId' });
    }

    // Check availability
    const { data: user } = await supabase
      .from('users')
      .select('id')
      .eq('line_user_id', lineUserId)
      .maybeSingle();

    if (user) {
      await RichMenuService.switchToMemberMenu(lineUserId);
      return res.json({ success: true, mode: 'member' });
    } else {
      // Intentionally do not switch back to default here automatically to avoid overwriting if there's a specific reason, 
      // but for "refresh" logic, we might want to ensure consistency. 
      // For now, only upgrade to member menu if user exists.
      return res.json({ success: false, message: 'User not found' });
    }
  } catch (error) {
    console.error('Rich Menu Update Error:', error);
    res.status(500).json({ error: error.message });
  }
});

// 處理 LINE 事件
async function handleEvent(event) {
  // 處理加入好友事件 → 判斷是否已註冊，分配對應 Rich Menu
  if (event.type === 'follow') {
    const lineUserId = event.source.userId;
    try {
      const { data: user } = await supabase
        .from('users')
        .select('id')
        .eq('line_user_id', lineUserId)
        .maybeSingle();

      if (user) {
        await RichMenuService.switchToMemberMenu(lineUserId);
      }
      // 未註冊的用戶會使用預設 Rich Menu（登入前版）
    } catch (err) {
      console.error('[Follow] Rich Menu 設定失敗:', err.message);
    }
    return Promise.resolve(null);
  }

  // 處理取消追蹤（封鎖）事件 → 記錄並切換 Rich Menu
  if (event.type === 'unfollow') {
    const lineUserId = event.source.userId;
    console.log(`[Unfollow] 用戶 ${lineUserId} 已取消追蹤`);
    try {
      // 記錄取消追蹤時間
      await supabase
        .from('users')
        .update({ unfollowed_at: new Date().toISOString() })
        .eq('line_user_id', lineUserId);
    } catch (err) {
      console.error('[Unfollow] 更新失敗:', err.message);
    }
    return Promise.resolve(null);
  }

  // 處理 Postback 事件（Rich Menu 按鈕、快速選單等）
  if (event.type === 'postback') {
    const lineUserId = event.source.userId;
    const postbackData = event.postback.data;
    console.log(`[Postback] 用戶 ${lineUserId} 觸發: ${postbackData}`);

    try {
      // 解析 postback data（格式: action=xxx&param=yyy）
      const params = new URLSearchParams(postbackData);
      const action = params.get('action');

      switch (action) {
        case 'booking':
          // 預約相關的 postback（由 Rich Menu 觸發）
          return client.replyMessage({
            replyToken: event.replyToken,
            messages: [{ type: 'text', text: '請使用下方選單進入預約頁面 ⛳' }],
          });

        case 'my_bookings':
          return client.replyMessage({
            replyToken: event.replyToken,
            messages: [{ type: 'text', text: '請使用下方選單查看您的預約紀錄 📋' }],
          });

        case 'contact':
          return client.replyMessage({
            replyToken: event.replyToken,
            messages: [{ type: 'text', text: '如需協助，請撥打球場服務專線或於營業時間洽詢櫃台。📞' }],
          });

        default:
          console.log(`[Postback] 未處理的 action: ${action}`);
          return Promise.resolve(null);
      }
    } catch (err) {
      console.error('[Postback] 處理失敗:', err.message);
      return Promise.resolve(null);
    }
  }

  // 只處理文字訊息事件
  if (event.type !== 'message' || event.message.type !== 'text') {
    return Promise.resolve(null);
  }

  const userMessage = event.message.text;

  // 忽略 LIFF 自動發送的訊息（不回覆）
  const liffMessages = ['註冊會員', '註冊成功', '球場預約', '查看預約', '會員專區', '運勢卡', '球場資訊', '開始預約', '登入會員中心', '查看運勢卡', '查看球場資訊'];
  const liffPrefixes = ['已取消預約 ', '已預約成功 '];
  if (liffMessages.includes(userMessage) || liffPrefixes.some(p => userMessage.startsWith(p))) {
    return Promise.resolve(null);
  }

  // AI 回覆（預設關閉）。沒啟用時完全走下面原本的自動回覆。
  // 啟用時在背景處理、不讓 webhook 等：Claude 回答要幾秒到二十幾秒。
  if (await isLineAiActive()) {
    replyWithAiOrDefault(event, userMessage).catch(err => console.error('[LineAiReply] 回覆失敗:', err.message));
    return null;
  }

  return replyDefaultText(event.replyToken);
}

// 原本的自動回覆（服務人員忙線中或已下班）
function replyDefaultText(replyToken) {
  return client.replyMessage({
    replyToken,
    messages: [
      {
        type: 'text',
        text: `您好，歡迎來到大衛營高爾夫球場！\n目前服務人員忙線中或已下班，若要預約，請使用下方選單預約擊球。\n如不熟悉操作，也可以直接留言告知打球日期與時間，服務人員會盡快為您安排。`,
      },
    ],
  });
}

async function isLineAiActive() {
  try {
    return await LineAiReply.isActive(LineAiReply.defaultDeps());
  } catch (err) {
    console.error('[LineAiReply] 檢查開關失敗，視為關閉:', err.message);
    return false;
  }
}

const LINE_LOADING_SECONDS = 30;

// AI 有回答就回 AI 的文字；不在回覆對象、暫停中、超過上限或出錯時，回原本的自動回覆
async function replyWithAiOrDefault(event, userMessage) {
  const userId = event.source?.userId;
  const deps = {
    ...LineAiReply.defaultDeps(),
    onStart: (chatId) => client.showLoadingAnimation({ chatId, loadingSeconds: LINE_LOADING_SECONDS }),
  };
  const result = await LineAiReply.handleText({ userId, text: userMessage }, deps);
  if (!result.handled) return replyDefaultText(event.replyToken);
  return client.replyMessage({ replyToken: event.replyToken, messages: [{ type: 'text', text: result.text }] });
}

// ============================================
// 營運日曆 API
// ============================================

// 取得單日覆蓋設定
app.get('/api/calendar/override/:date', requireAuth('operational_calendar'), async (req, res) => {
  try {
    const data = await OperationalCalendar.getDateOverride(req.params.date);
    res.json(data || {});
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 取得日期區間的覆蓋設定
app.get('/api/calendar/overrides', requireAuth('operational_calendar'), async (req, res) => {
  try {
    const { start, end } = req.query;
    if (!start || !end) {
      return res.status(400).json({ error: '需要提供 start 和 end 參數' });
    }
    const data = await OperationalCalendar.getDateRangeOverrides(start, end);
    res.json(data);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 建立或更新單日覆蓋設定
app.post('/api/calendar/override', requireAuth('operational_calendar'), async (req, res) => {
  try {
    const userId = req.user?.id || null; // 未登入時使用 null（資料庫會接受 NULL 值）
    const result = await OperationalCalendar.upsertDateOverride(req.body, userId);
    res.json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// 刪除覆蓋設定（恢復全域範本）
app.delete('/api/calendar/override/:date', requireAuth('operational_calendar'), async (req, res) => {
  try {
    const result = await OperationalCalendar.deleteDateOverride(req.params.date);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 批次設定
app.post('/api/calendar/batch', requireAuth('operational_calendar'), async (req, res) => {
  try {
    const userId = req.user?.id || null; // 未登入時使用 null
    const result = await OperationalCalendar.applyBatchSettings(req.body, userId);
    res.json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// 檢查預約衝突
app.get('/api/calendar/conflicts/:date', requireAuth('operational_calendar'), async (req, res) => {
  try {
    const status = req.query.status || 'closed';
    const conflicts = await OperationalCalendar.checkBookingConflicts(
      req.params.date,
      status
    );
    res.json(conflicts);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ============================================
// 隱藏時段 API (Hidden Slots) - 使用 system_settings 存儲
// ============================================

// 取得指定日期的隱藏時段
app.get('/api/hidden-slots/:date', requireAuth('starter'), async (req, res) => {
  try {
    const { data } = await supabase
      .from('system_settings')
      .select('value')
      .eq('key', 'hidden_slots')
      .maybeSingle();
    const hiddenSlots = data?.value?.[req.params.date] || [];
    res.json({ date: req.params.date, hidden_slots: hiddenSlots });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 更新指定日期的隱藏時段
app.put('/api/hidden-slots/:date', requireAuth('starter'), async (req, res) => {
  try {
    const { hidden_slots } = req.body;
    if (!Array.isArray(hidden_slots)) {
      return res.status(400).json({ error: 'hidden_slots 必須為陣列' });
    }

    // 讀取現有資料
    const { data: existing } = await supabase
      .from('system_settings')
      .select('value')
      .eq('key', 'hidden_slots')
      .maybeSingle();

    const allHidden = existing?.value || {};
    if (hidden_slots.length > 0) {
      allHidden[req.params.date] = hidden_slots;
    } else {
      delete allHidden[req.params.date];
    }

    await supabase
      .from('system_settings')
      .upsert({
        key: 'hidden_slots',
        value: allHidden,
        updated_at: new Date()
      });

    res.json({ success: true, date: req.params.date, hidden_slots });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 取得日期營運狀態（含全域設定合併 + 隱藏時段）
app.get('/api/calendar/status/:date', async (req, res) => {
  try {
    const globalSettings = await getSettings();
    const status = await OperationalCalendar.getDateOperationalStatus(
      req.params.date,
      globalSettings
    );

    // 附加隱藏時段資訊
    const { data: hiddenData } = await supabase
      .from('system_settings')
      .select('value')
      .eq('key', 'hidden_slots')
      .maybeSingle();
    status.hidden_slots = hiddenData?.value?.[req.params.date] || [];

    res.json(status);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 啟動伺服器（測試模式不啟動 listen）
const PORT = process.env.PORT || 3000;
if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, () => {
    console.log(`LINE Bot 伺服器正在運行於 port ${PORT}`);
  });

  // 票券到期提醒排程：每小時檢查一次（功能預設關閉時不動作；每日到執行時只跑一次）
  const runExpiryTick = () => ExpiryReminder.maybeRunDaily()
    .then(r => { if (r?.ran) console.log('[expiry-reminder] 已執行:', JSON.stringify(r)); })
    .catch(err => console.error('[expiry-reminder] 排程錯誤:', err.message));
  setTimeout(runExpiryTick, 60 * 1000);            // 啟動後 1 分鐘先檢查一次
  setInterval(runExpiryTick, 60 * 60 * 1000);      // 之後每小時
}

module.exports = app;

// ============================================
// 費率管理 API (Rate Management)
// ============================================
const RateManagement = require('./services/RateManagement');

// 取得當前生效的費率配置 (公開 + 後台皆可存取)
app.get('/api/rates/active', optionalAuth, async (req, res) => {
  try {
    const rateConfig = await RateManagement.getActiveRateConfig();
    res.json(rateConfig);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 取得所有費率配置（含歷史）
app.get('/api/rates', requireAuth('rate_management'), async (req, res) => {
  try {
    const configs = await RateManagement.getAllRateConfigs(req.query);
    res.json(configs);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 創建新費率配置
app.post('/api/rates', requireAuth('rate_management'), async (req, res) => {
  try {
    const config = await RateManagement.createRateConfig(req.body, req.user?.id);
    res.json(config);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// 更新費率配置
app.put('/api/rates/:id', requireAuth('rate_management'), async (req, res) => {
  try {
    const config = await RateManagement.updateRateConfig(req.params.id, req.body, req.user?.id);
    res.json(config);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// 提交審核
app.post('/api/rates/:id/submit', requireAuth('rate_management'), async (req, res) => {
  try {
    const config = await RateManagement.submitForApproval(req.params.id, req.user?.id, req.body.changesSummary);
    res.json(config);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// 批准費率
app.post('/api/rates/:id/approve', requireAuth('rate_management'), async (req, res) => {
  try {
    const config = await RateManagement.approveRateConfig(req.params.id, req.user?.id, req.body.effectiveDate);
    res.json(config);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// 拒絕費率
app.post('/api/rates/:id/reject', requireAuth('rate_management'), async (req, res) => {
  try {
    const config = await RateManagement.rejectRateConfig(req.params.id, req.user?.id, req.body.reason);
    res.json(config);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// 啟用費率
app.post('/api/rates/:id/activate', requireAuth('rate_management'), async (req, res) => {
  try {
    const config = await RateManagement.activateRateConfig(req.params.id, req.user?.id);
    res.json(config);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// 計算費用 (公開 + 後台皆可存取)
app.post('/api/rates/calculate', optionalAuth, async (req, res) => {
  try {
    const result = await RateManagement.calculateTotalFee(req.body);
    res.json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// ============================================
// 桿弟管理 API (Caddy Management)
// ============================================

// 取得所有桿弟 (出發台產卡也需要讀取桿弟)
app.get('/api/caddies', requireAuth(), async (req, res) => {
  try {
    const caddies = await CaddyManagement.getAllCaddies();
    res.json(caddies);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 新增桿弟
app.post('/api/caddies', requireAuth('caddy_management'), async (req, res) => {
  try {
    const caddy = await CaddyManagement.createCaddy(req.body);
    res.json(caddy);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// 更新桿弟
app.put('/api/caddies/:id', requireAuth('caddy_management'), async (req, res) => {
  try {
    const caddy = await CaddyManagement.updateCaddy(req.params.id, req.body);
    res.json(caddy);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// ============================================
// 收費卡 API (Charge Cards)
// ============================================

// 產生收費卡
app.post('/api/charge-cards', requireAuth('starter'), async (req, res) => {
  try {
    const result = await ChargeCard.generateChargeCard(req.body.bookingId, {
      caddyId: req.body.caddyId,
      caddyRatio: req.body.caddyRatio,
      course: req.body.course,
      tierOverrides: req.body.tierOverrides,
      includeCart: req.body.includeCart !== false,
      includeCaddy: req.body.includeCaddy !== false
    });
    res.json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// 查詢預約的收費卡
app.get('/api/charge-cards/booking/:bookingId', requireAuth('starter'), async (req, res) => {
  try {
    const card = await ChargeCard.getChargeCardByBooking(req.params.bookingId);
    if (!card) {
      return res.status(404).json({ error: '尚未產生收費卡' });
    }
    res.json(card);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 發送 LINE 通知
app.post('/api/charge-cards/:id/notify', requireAuth('starter'), async (req, res) => {
  try {
    const result = await ChargeCard.sendChargeCardNotification(req.params.id);
    res.json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// ============================================
// 訊息推播 API (Broadcast)
// ============================================

// 預估受眾人數
app.get('/api/broadcast/estimate', requireAuth('broadcast'), async (req, res) => {
  try {
    const { audience } = req.query;

    if (audience === 'all') {
      return res.json({ audience: 'all', estimated_count: null, note: '將發送給所有 LINE 好友' });
    }

    let query;
    if (audience === 'registered') {
      query = supabase.from('users').select('id', { count: 'exact', head: true }).not('line_user_id', 'is', null);
    } else if (audience === 'has_bookings') {
      const { data: userIds } = await supabase
        .from('bookings')
        .select('user_id')
        .neq('status', 'cancelled');
      const uniqueIds = [...new Set((userIds || []).map(b => b.user_id))];
      if (uniqueIds.length === 0) return res.json({ audience, estimated_count: 0 });
      const { count } = await supabase.from('users').select('id', { count: 'exact', head: true })
        .not('line_user_id', 'is', null)
        .in('id', uniqueIds);
      return res.json({ audience, estimated_count: count || 0 });
    } else if (audience === 'has_charges') {
      const { data: bookingIds } = await supabase.from('charge_cards').select('booking_id').neq('status', 'voided');
      const uniqueBookingIds = [...new Set((bookingIds || []).map(c => c.booking_id))];
      if (uniqueBookingIds.length === 0) return res.json({ audience, estimated_count: 0 });
      const { data: userIds } = await supabase.from('bookings').select('user_id').in('id', uniqueBookingIds);
      const uniqueUserIds = [...new Set((userIds || []).map(b => b.user_id))];
      if (uniqueUserIds.length === 0) return res.json({ audience, estimated_count: 0 });
      const { count } = await supabase.from('users').select('id', { count: 'exact', head: true })
        .not('line_user_id', 'is', null)
        .in('id', uniqueUserIds);
      return res.json({ audience, estimated_count: count || 0 });
    } else {
      return res.status(400).json({ error: '無效的受眾類型' });
    }

    const { count } = await query;
    res.json({ audience, estimated_count: count || 0 });
  } catch (error) {
    console.error('Broadcast estimate error:', error);
    res.status(500).json({ error: '預估人數失敗' });
  }
});

// 發送推播訊息
app.post('/api/broadcast/send', requireAuth('broadcast'), async (req, res) => {
  try {
    const { audience, message } = req.body;
    if (!message || message.trim().length === 0) {
      return res.status(400).json({ error: '訊息內容不能為空' });
    }
    if (message.length > 5000) {
      return res.status(400).json({ error: '訊息內容不能超過 5000 字' });
    }

    const messages = [{ type: 'text', text: message.trim() }];
    let result;
    let estimatedCount = null;

    if (audience === 'all') {
      result = await broadcastLineMessage(messages);
    } else {
      // 查詢符合條件的 line_user_id
      let userQuery;
      if (audience === 'registered') {
        userQuery = supabase.from('users').select('line_user_id').not('line_user_id', 'is', null);
      } else if (audience === 'has_bookings') {
        const { data: bookingUserIds } = await supabase.from('bookings').select('user_id').neq('status', 'cancelled');
        const uniqueIds = [...new Set((bookingUserIds || []).map(b => b.user_id))];
        if (uniqueIds.length === 0) return res.status(400).json({ error: '沒有符合條件的使用者' });
        userQuery = supabase.from('users').select('line_user_id').not('line_user_id', 'is', null).in('id', uniqueIds);
      } else if (audience === 'has_charges') {
        const { data: chargeBookingIds } = await supabase.from('charge_cards').select('booking_id').neq('status', 'voided');
        const uniqueBookingIds = [...new Set((chargeBookingIds || []).map(c => c.booking_id))];
        if (uniqueBookingIds.length === 0) return res.status(400).json({ error: '沒有符合條件的使用者' });
        const { data: bookingUserIds } = await supabase.from('bookings').select('user_id').in('id', uniqueBookingIds);
        const uniqueUserIds = [...new Set((bookingUserIds || []).map(b => b.user_id))];
        if (uniqueUserIds.length === 0) return res.status(400).json({ error: '沒有符合條件的使用者' });
        userQuery = supabase.from('users').select('line_user_id').not('line_user_id', 'is', null).in('id', uniqueUserIds);
      } else {
        return res.status(400).json({ error: '無效的受眾類型' });
      }

      const { data: users } = await userQuery;
      const lineUserIds = (users || []).map(u => u.line_user_id);
      if (lineUserIds.length === 0) return res.status(400).json({ error: '沒有符合條件的使用者' });

      estimatedCount = lineUserIds.length;
      result = await multicastLineMessages(lineUserIds, messages);
    }

    // 寫入發送紀錄
    const logEntry = {
      id: uuid.v4(),
      audience,
      message: message.trim(),
      estimated_count: estimatedCount,
      actual_sent: audience === 'all' ? null : (result.sent || 0),
      failed_count: audience === 'all' ? 0 : (result.failed || 0),
      sent_by: req.admin?.name || 'unknown',
      sent_at: new Date().toISOString(),
      status: result.success ? 'completed' : 'failed',
      error: result.reason || (result.errors?.length > 0 ? result.errors.join('; ') : null)
    };

    // 讀取並更新 broadcast_logs
    const { data: existing } = await supabase.from('system_settings').select('value').eq('key', 'broadcast_logs').single();
    const logs = Array.isArray(existing?.value) ? existing.value : [];
    logs.unshift(logEntry);
    const trimmedLogs = logs.slice(0, 100);

    await supabase.from('system_settings').upsert({
      key: 'broadcast_logs',
      value: trimmedLogs,
      updated_at: new Date().toISOString()
    }, { onConflict: 'key' });

    res.json({ success: result.success, log_entry: logEntry });
  } catch (error) {
    console.error('Broadcast send error:', error);
    res.status(500).json({ error: '發送推播失敗' });
  }
});

// 取得發送紀錄
app.get('/api/broadcast/logs', requireAuth('broadcast'), async (req, res) => {
  try {
    const { data } = await supabase.from('system_settings').select('value').eq('key', 'broadcast_logs').single();
    res.json({ logs: Array.isArray(data?.value) ? data.value : [] });
  } catch (error) {
    console.error('Broadcast logs error:', error);
    res.status(500).json({ error: '取得發送紀錄失敗' });
  }
});

// ============================================
// 票券使用明細報表 API
// ============================================

app.get('/api/reports/voucher-usage', requireAuth('paper_report'), async (req, res) => {
  try {
    const { type = 'green_fee' } = req.query; // green_fee or product

    // 1. 取得購入資料（含票號範圍），分頁取全部
    const unitPrice = type === 'product' ? 100 : 200;
    let purchases = [];
    let from = 0;
    const pageSize = 1000;
    while (true) {
      const { data, error } = await supabase
        .from('vouchers_staging')
        .select('id, purchase_date, invoice_number, ticket_range, unit_price, quantity, customer_name, phone, memo')
        .eq('unit_price', unitPrice)
        .not('ticket_range', 'is', null)
        .order('purchase_date')
        .order('id')
        .range(from, from + pageSize - 1);
      if (error) throw error;
      purchases = purchases.concat(data || []);
      if (!data || data.length < pageSize) break;
      from += pageSize;
    }

    // 2. 取得使用紀錄，分頁取全部
    const usageType = type === 'product' ? 'product' : 'green_fee';
    let usages = [];
    from = 0;
    while (true) {
      const { data, error } = await supabase
        .from('voucher_usage_log')
        .select('ticket_number, usage_date, amount, source_month')
        .eq('voucher_type', usageType)
        .range(from, from + pageSize - 1);
      if (error) throw error;
      usages = usages.concat(data || []);
      if (!data || data.length < pageSize) break;
      from += pageSize;
    }

    // 建立使用紀錄索引 (ticket_number -> [{ usage_date, amount, source_month }])
    // 支援同一票號多筆使用紀錄（重複票號暫以同客戶名展開）
    const usageMap = {};
    for (const u of (usages || [])) {
      if (!usageMap[u.ticket_number]) usageMap[u.ticket_number] = [];
      usageMap[u.ticket_number].push({ date: u.usage_date, amount: u.amount, source_month: u.source_month });
    }

    // 3. 展開票號範圍，每張票一行（同票號去重，避免重疊範圍在 CSV 重複）
    const rows = [];
    const seenTickets = new Set();
    let seq = 0;

    const getUsageMonth = (u) => u.source_month
      ? parseInt(u.source_month.replace(/\D/g, '').slice(-2))
      : parseInt(u.date.substring(5, 7));

    const buildRow = (p, ticketNum, usage, seqNum) => ({
      seq: seqNum,
      purchase_date: p.purchase_date,
      invoice_number: p.invoice_number,
      ticket_number: ticketNum,
      face_value: p.unit_price,
      customer_name: p.customer_name,
      phone: p.phone,
      m07_date: usage && getUsageMonth(usage) === 7 ? usage.date : null,
      m07_amount: usage && getUsageMonth(usage) === 7 ? usage.amount : null,
      m08_date: usage && getUsageMonth(usage) === 8 ? usage.date : null,
      m08_amount: usage && getUsageMonth(usage) === 8 ? usage.amount : null,
      m09_date: usage && getUsageMonth(usage) === 9 ? usage.date : null,
      m09_amount: usage && getUsageMonth(usage) === 9 ? usage.amount : null,
      m10_date: usage && getUsageMonth(usage) === 10 ? usage.date : null,
      m10_amount: usage && getUsageMonth(usage) === 10 ? usage.amount : null,
      m11_date: usage && getUsageMonth(usage) === 11 ? usage.date : null,
      m11_amount: usage && getUsageMonth(usage) === 11 ? usage.amount : null,
      m12_date: usage && getUsageMonth(usage) === 12 ? usage.date : null,
      m12_amount: usage && getUsageMonth(usage) === 12 ? usage.amount : null,
      unused: !usage,
      unused_amount: !usage ? p.unit_price : null,
    });

    for (const p of (purchases || [])) {
      const rangeField = p.ticket_range;
      if (!rangeField || !rangeField.includes('-')) continue;

      // 支援逗號分隔的多段票號（如 "06289-06300,09025-09030"）
      const segments = rangeField.split(',');

      for (const segment of segments) {
        const trimmed = segment.trim();
        if (!trimmed.includes('-')) continue;

        const [startStr, endStr] = trimmed.split('-');
        const start = parseInt(startStr);
        const end = parseInt(endStr);
        if (isNaN(start) || isNaN(end) || end < start || (end - start) > 500) continue;

        const padLen = startStr.length;

        for (let num = start; num <= end; num++) {
          if (seenTickets.has(num)) continue;
          seenTickets.add(num);

          const ticketNum = String(num).padStart(padLen, '0');
          // 嘗試多種格式匹配
          const usageList = usageMap[ticketNum] || usageMap[String(num)] || usageMap[ticketNum.replace(/^0+/, '')];

          if (usageList && usageList.length > 0) {
            // 每筆使用紀錄展開為一行（重複票號 = 多行同客戶）
            for (const usage of usageList) {
              seq++;
              rows.push(buildRow(p, ticketNum, usage, seq));
            }
          } else {
            // 未使用
            seq++;
            rows.push(buildRow(p, ticketNum, null, seq));
          }
        }
      }
    }

    // 4. 統計摘要（直接從原始資料計算，避免重疊範圍影響）
    const totalTickets = purchases
      .filter(p => p.customer_name !== '無記名核銷')
      .reduce((sum, p) => sum + (p.quantity || 0), 0);
    const usedTickets = usages.length;
    const unusedTickets = totalTickets - usedTickets;
    const usedByMonth = {};
    for (let m = 7; m <= 12; m++) {
      usedByMonth[m] = usages.filter(u => {
        const um = u.source_month
          ? parseInt(u.source_month.replace(/\D/g, '').slice(-2))
          : parseInt(u.usage_date.substring(5, 7));
        return um === m;
      }).length;
    }

    res.json({
      type: type === 'product' ? '商品券' : '果嶺券',
      summary: { totalTickets, usedTickets, unusedTickets, usedByMonth },
      rows,
    });
  } catch (error) {
    console.error('Voucher usage report error:', error);
    res.status(500).json({ error: '報表產生失敗: ' + error.message });
  }
});

// ============================================
// 電子票券報表 API
// ============================================

app.get('/api/reports/voucher-sales', requireAuth('voucher_report'), async (req, res) => {
  try {
    const { startDate, endDate, voucherType, userId } = req.query;
    const result = await VoucherReports.getSalesReport({ startDate, endDate, voucherType, userId });
    res.json(result);
  } catch (error) {
    console.error('Sales report error:', error);
    res.status(500).json({ error: '報表產生失敗: ' + error.message });
  }
});

app.get('/api/reports/voucher-redemption', requireAuth('voucher_report'), async (req, res) => {
  try {
    const { startDate, endDate, granularity } = req.query;
    const result = await VoucherReports.getRedemptionReport({ startDate, endDate, granularity });
    res.json(result);
  } catch (error) {
    console.error('Redemption report error:', error);
    res.status(500).json({ error: '報表產生失敗: ' + error.message });
  }
});

app.get('/api/reports/voucher-sales-detail', requireAuth('voucher_report'), async (req, res) => {
  try {
    const { startDate, endDate, voucherType, userId } = req.query;
    const result = await VoucherReports.getSalesDetailReport({ startDate, endDate, voucherType, userId });
    res.json(result);
  } catch (error) {
    console.error('Sales detail report error:', error);
    res.status(500).json({ error: '報表產生失敗: ' + error.message });
  }
});

app.get('/api/reports/voucher-redemption-detail', requireAuth('voucher_report'), async (req, res) => {
  try {
    const { startDate, endDate, voucherType } = req.query;
    const result = await VoucherReports.getRedemptionDetailReport({ startDate, endDate, voucherType });
    res.json(result);
  } catch (error) {
    console.error('Redemption detail report error:', error);
    res.status(500).json({ error: '報表產生失敗: ' + error.message });
  }
});

app.get('/api/reports/voucher-balance', requireAuth('voucher_report'), async (req, res) => {
  try {
    const result = await VoucherReports.getBalanceReport();
    res.json(result);
  } catch (error) {
    console.error('Balance report error:', error);
    res.status(500).json({ error: '報表產生失敗: ' + error.message });
  }
});

app.get('/api/reports/voucher-expiry-warning', requireAuth('voucher_report'), async (req, res) => {
  try {
    const { days } = req.query;
    const daysThreshold = parseInt(days) || 30;
    const result = await VoucherReports.getExpiryWarningReport({ daysThreshold });
    res.json(result);
  } catch (error) {
    console.error('Expiry warning report error:', error);
    res.status(500).json({ error: '報表產生失敗: ' + error.message });
  }
});

// ============================================
// 簡訊發送紀錄查詢 API
// ============================================

app.get('/api/sms-logs', requireAuth('sms_logs'), async (req, res) => {
  try {
    const { phone, status, page = 1, limit = 20 } = req.query;
    const pageNum = Math.max(1, parseInt(page));
    const pageSize = Math.min(100, Math.max(1, parseInt(limit)));
    const offset = (pageNum - 1) * pageSize;

    let query = supabase.from('sms_logs').select('*', { count: 'exact' });

    if (phone) {
      query = query.like('phone', `%${phone.replace(/[^0-9]/g, '')}%`);
    }
    if (status === 'success') {
      query = query.eq('status', 'success');
    } else if (status === 'error') {
      query = query.eq('status', 'error');
    }

    const { data, count, error } = await query
      .order('created_at', { ascending: false })
      .range(offset, offset + pageSize - 1);

    if (error) throw error;
    res.json({ logs: data || [], total: count || 0 });
  } catch (error) {
    console.error('SMS logs query error:', error);
    res.status(500).json({ error: '查詢簡訊紀錄失敗' });
  }
});

// ============================================
// OTP 驗證碼 API
// ============================================

// 發送 OTP
app.post('/api/otp/send', async (req, res) => {
  try {
    const { phone, purpose } = req.body;
    if (!phone || phone.length < 10) {
      return res.status(400).json({ error: '請提供正確的手機號碼' });
    }
    const result = await OtpService.sendOtp(phone, purpose || 'registration');
    if (!result.success) {
      // 根據錯誤代碼回傳適當的 HTTP Status
      if (result.code === 'COOLDOWN' || result.code === 'LIMIT_REACHED') {
        return res.status(429).json({ error: result.message, code: result.code });
      } else if (result.code === 'SMS_FAILED' || result.code === 'DB_ERROR') {
        return res.status(500).json({ error: result.message, code: result.code });
      }
      return res.status(400).json({ error: result.message });
    }
    res.json(result);
  } catch (error) {
    console.error('OTP Send Error:', error);
    res.status(500).json({ error: '發送驗證碼失敗' });
  }
});

// 驗證 OTP（僅驗證，不綁定）
app.post('/api/otp/verify', async (req, res) => {
  try {
    const { phone, code } = req.body;
    if (!phone || !code) {
      return res.status(400).json({ error: '請提供手機號碼和驗證碼' });
    }
    const result = await OtpService.verifyOtp(phone, code);
    if (!result.success) {
      return res.status(400).json({ error: result.message });
    }
    res.json(result);
  } catch (error) {
    console.error('OTP Verify Error:', error);
    res.status(500).json({ error: '驗證失敗' });
  }
});

// ============================================
// 會員 API (Member)
// ============================================

// 會員註冊 / 綁定 LINE（含 OTP 驗證）
app.post('/api/member/register', async (req, res) => {
  try {
    const { phone, code, name, lineUserId } = req.body;
    if (!phone || !code || !lineUserId) {
      return res.status(400).json({ error: '缺少必要參數' });
    }

    // 1. 驗證 OTP
    const otpResult = await OtpService.verifyOtp(phone, code);
    if (!otpResult.success) {
      return res.status(400).json({ error: otpResult.message });
    }

    // 2. 查詢 by phone
    const { data: userByPhone } = await supabase
      .from('users')
      .select('*')
      .eq('phone', phone)
      .maybeSingle();

    // 3. 查詢 by lineUserId
    const { data: userByLine } = await supabase
      .from('users')
      .select('*')
      .eq('line_user_id', lineUserId)
      .maybeSingle();

    let user;

    if (userByPhone) {
      // Phone 已存在 → 綁定 LINE ID
      const { data, error } = await supabase
        .from('users')
        .update({
          line_user_id: lineUserId,
          display_name: name || userByPhone.display_name,
        })
        .eq('id', userByPhone.id)
        .select()
        .single();
      if (error) throw new Error(error.message);
      user = data;
    } else if (userByLine) {
      // LINE ID 已存在 → 更新 phone
      const { data, error } = await supabase
        .from('users')
        .update({
          phone,
          display_name: name || userByLine.display_name,
        })
        .eq('id', userByLine.id)
        .select()
        .single();
      if (error) throw new Error(error.message);
      user = data;
    } else {
      // 新用戶
      const { data, error } = await supabase
        .from('users')
        .insert({
          line_user_id: lineUserId,
          phone,
          display_name: name || '',
        })
        .select()
        .single();
      if (error) throw new Error(error.message);
      user = data;
    }

    // 註冊成功 → 切換 Rich Menu 為會員版
    RichMenuService.switchToMemberMenu(lineUserId).catch(() => { });

    res.json({
      success: true,
      user: {
        id: user.id,
        display_name: user.display_name,
        phone: user.phone,
        golfer_type: user.golfer_type || '來賓',
        member_no: user.member_no,
        member_valid_until: user.member_valid_until,
        gender: user.gender,
      },
    });
  } catch (error) {
    console.error('Member Register Error:', error);
    res.status(500).json({ error: error.message || '註冊失敗' });
  }
});

// 重新綁定手機
app.post('/api/member/rebind', async (req, res) => {
  try {
    const { phone, code, lineUserId } = req.body;
    if (!phone || !code || !lineUserId) {
      return res.status(400).json({ error: '缺少必要參數' });
    }

    // 1. 驗證 OTP
    const otpResult = await OtpService.verifyOtp(phone, code);
    if (!otpResult.success) {
      return res.status(400).json({ error: otpResult.message });
    }

    // 2. 檢查新手機是否已被其他人使用
    const { data: phoneOwner } = await supabase
      .from('users')
      .select('id, line_user_id')
      .eq('phone', phone)
      .maybeSingle();

    if (phoneOwner && phoneOwner.line_user_id && phoneOwner.line_user_id !== lineUserId) {
      return res.status(409).json({ error: '此手機號碼已被其他帳號綁定' });
    }

    // 3. 更新手機號碼
    if (phoneOwner && phoneOwner.line_user_id !== lineUserId) {
      // phone record 存在但沒有 LINE ID → 合併：把 LINE ID 綁到 phone record
      // 注意順序：必須先刪除舊的 LINE record，才能把同一個 line_user_id 綁到 phone record，
      // 否則會撞到 users_line_user_id_key 唯一約束（兩筆同 line_user_id）。
      await supabase
        .from('users')
        .delete()
        .eq('line_user_id', lineUserId)
        .neq('id', phoneOwner.id);

      const { data, error } = await supabase
        .from('users')
        .update({ line_user_id: lineUserId })
        .eq('id', phoneOwner.id)
        .select()
        .single();
      if (error) throw new Error(error.message);

      res.json({ success: true, user: data });
    } else {
      // 直接更新 LINE user 的 phone
      const { data, error } = await supabase
        .from('users')
        .update({ phone })
        .eq('line_user_id', lineUserId)
        .select()
        .single();
      if (error) throw new Error(error.message);
      res.json({ success: true, user: data });
    }
  } catch (error) {
    console.error('Member Rebind Error:', error);
    res.status(500).json({ error: error.message || '重新綁定失敗' });
  }
});

// 會員個人資料
app.get('/api/member/profile', async (req, res) => {
  try {
    const { lineUserId } = req.query;
    if (!lineUserId) {
      return res.status(400).json({ error: '缺少 lineUserId' });
    }

    const { data: user, error } = await supabase
      .from('users')
      .select('*')
      .eq('line_user_id', lineUserId)
      .maybeSingle();

    if (error || !user) {
      return res.status(404).json({ error: '找不到會員資料' });
    }

    // 統計
    const { count: totalBookings } = await supabase
      .from('bookings')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id);

    const { count: upcomingBookings } = await supabase
      .from('bookings')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .in('status', ['confirmed'])
      .gte('date', new Date().toISOString().split('T')[0]);

    const { count: completedRounds } = await supabase
      .from('bookings')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .eq('status', 'checked_in');

    // 可用票券計數（兩張表合併）
    const { count: oldGreenFee } = await supabase
      .from('membership_benefits_issued')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .eq('benefit_type', 'green_fee_voucher')
      .is('used_at', null);

    const { count: oldMerchandise } = await supabase
      .from('membership_benefits_issued')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .eq('benefit_type', 'merchandise_voucher')
      .is('used_at', null);

    // 與 /api/member/vouchers 對齊：只算線上購買的電子票券（排除紙券轉入）
    const { count: digitalGreenFee } = await supabase
      .from('vouchers')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .eq('product_name', '果嶺券')
      .eq('status', 'active')
      .eq('source_type', 'digital_purchase');

    const { count: digitalMerchandise } = await supabase
      .from('vouchers')
      .select('id', { count: 'exact', head: true })
      .eq('user_id', user.id)
      .eq('product_name', '商品券')
      .eq('status', 'active')
      .eq('source_type', 'digital_purchase');

    // 優惠券使用期限（可用電子券的啟用日～到期日；與會員有效期限分開顯示）
    const { data: voucherPeriodRows } = await supabase
      .from('vouchers')
      .select('valid_from, valid_until')
      .eq('user_id', user.id)
      .in('product_name', ['果嶺券', '商品券'])
      .eq('source_type', 'digital_purchase')
      .eq('status', 'active');
    let voucherValidFrom = null;
    let voucherValidUntil = null;
    for (const v of (voucherPeriodRows || [])) {
      if (v.valid_from && (!voucherValidFrom || v.valid_from < voucherValidFrom)) voucherValidFrom = v.valid_from;
      if (v.valid_until && (!voucherValidUntil || v.valid_until > voucherValidUntil)) voucherValidUntil = v.valid_until;
    }

    // 轉贈功能是否對此會員開放（依設定 + 此會員手機）
    let transferEnabled = false;
    try {
      const transferConfig = await VoucherOps.getTransferConfig();
      transferEnabled = VoucherOps.isTransferAllowed(transferConfig, user.phone);
    } catch (e) {
      console.error('讀取轉贈設定失敗:', e.message);
    }

    res.json({
      user: {
        id: user.id,
        display_name: user.display_name,
        phone: user.phone,
        golfer_type: user.golfer_type || '來賓',
        member_no: user.member_no,
        member_valid_until: user.member_valid_until,
        gender: user.gender,
      },
      stats: {
        totalBookings: totalBookings || 0,
        upcomingBookings: upcomingBookings || 0,
        completedRounds: completedRounds || 0,
        activeGreenFeeVouchers: (oldGreenFee || 0) + (digitalGreenFee || 0),
        activeMerchandiseVouchers: (oldMerchandise || 0) + (digitalMerchandise || 0),
        // 可轉贈數（僅線上電子券 digital_purchase，與轉贈後端一致）
        transferableGreenFeeVouchers: (digitalGreenFee || 0),
        transferableMerchandiseVouchers: (digitalMerchandise || 0),
      },
      // 轉贈功能是否對此會員開放（前端據此顯示/隱藏轉贈按鈕；後端另有強制檢查）
      transferEnabled,
      // 優惠券使用期限（西元 ISO；前端轉民國顯示）
      voucherValidFrom,
      voucherValidUntil,
    });
  } catch (error) {
    console.error('Member Profile Error:', error);
    res.status(500).json({ error: '讀取會員資料失敗' });
  }
});

// 會員預約紀錄
app.get('/api/member/bookings', async (req, res) => {
  try {
    const { lineUserId, page = 1, limit = 20 } = req.query;
    if (!lineUserId) {
      return res.status(400).json({ error: '缺少 lineUserId' });
    }

    const { data: user } = await supabase
      .from('users')
      .select('id')
      .eq('line_user_id', lineUserId)
      .maybeSingle();

    if (!user) {
      return res.status(404).json({ error: '找不到會員' });
    }

    const offset = (parseInt(page) - 1) * parseInt(limit);

    // 只顯示 7 天前至未來的預約
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    const cutoffDate = sevenDaysAgo.toISOString().split('T')[0];

    const { data: bookings, count, error } = await supabase
      .from('bookings')
      .select('*', { count: 'exact' })
      .eq('user_id', user.id)
      .gte('date', cutoffDate)
      .order('date', { ascending: false })
      .order('time', { ascending: false })
      .range(offset, offset + parseInt(limit) - 1);

    if (error) throw new Error(error.message);

    res.json({ bookings: bookings || [], total: count || 0 });
  } catch (error) {
    console.error('Member Bookings Error:', error);
    res.status(500).json({ error: '讀取預約紀錄失敗' });
  }
});

// 會員收費卡紀錄
app.get('/api/member/charge-cards', async (req, res) => {
  try {
    const { lineUserId, page = 1, limit = 10 } = req.query;
    if (!lineUserId) {
      return res.status(400).json({ error: '缺少 lineUserId' });
    }

    const { data: user } = await supabase
      .from('users')
      .select('id')
      .eq('line_user_id', lineUserId)
      .maybeSingle();

    if (!user) {
      return res.status(404).json({ error: '找不到會員' });
    }

    const offset = (parseInt(page) - 1) * parseInt(limit);

    // 只顯示 7 天前至未來的收費卡
    const sevenDaysAgo = new Date();
    sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
    const cutoffDate = sevenDaysAgo.toISOString();

    // 先查詢用戶的 bookings IDs
    const { data: bookingIds } = await supabase
      .from('bookings')
      .select('id')
      .eq('user_id', user.id);

    if (!bookingIds || bookingIds.length === 0) {
      return res.json({ chargeCards: [], total: 0 });
    }

    const ids = bookingIds.map(b => b.id);

    const { data: chargeCards, count, error } = await supabase
      .from('charge_cards')
      .select('*, caddies(name, caddy_number)', { count: 'exact' })
      .in('booking_id', ids)
      .neq('status', 'voided')
      .gte('created_at', cutoffDate)
      .order('created_at', { ascending: false })
      .range(offset, offset + parseInt(limit) - 1);

    if (error) throw new Error(error.message);

    res.json({ chargeCards: chargeCards || [], total: count || 0 });
  } catch (error) {
    console.error('Member Charge Cards Error:', error);
    res.status(500).json({ error: '讀取收費卡紀錄失敗' });
  }
});

// 會員優惠券
app.get('/api/member/vouchers', async (req, res) => {
  try {
    const { lineUserId } = req.query;
    if (!lineUserId) {
      return res.status(400).json({ error: '缺少 lineUserId' });
    }

    const { data: user } = await supabase
      .from('users')
      .select('id')
      .eq('line_user_id', lineUserId)
      .maybeSingle();

    if (!user) {
      return res.status(404).json({ error: '找不到會員' });
    }

    // 1. 舊系統 membership_benefits_issued
    let oldVouchers = [];
    const { data: oldData } = await supabase
      .from('membership_benefits_issued')
      .select('*')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false });
    if (oldData) oldVouchers = oldData;

    // 2. 電子票券 vouchers 表
    const { data: digitalVouchers } = await supabase
      .from('vouchers')
      .select('id, code, product_name, price, status, valid_from, valid_until, created_at, redeemed_at, source_type')
      .eq('user_id', user.id)
      .in('product_name', ['果嶺券', '商品券'])
      .eq('source_type', 'digital_purchase')
      .order('created_at', { ascending: false });

    const mapped = (digitalVouchers || []).map(v => ({
      id: `dv_${v.id}`,
      benefit_type: v.product_name === '商品券' ? 'merchandise_voucher' : 'green_fee_voucher',
      amount: v.price,
      voucher_code: v.code,
      used_at: v.status === 'redeemed' ? v.redeemed_at : null,
      expires_at: v.valid_until,
      created_at: v.created_at,
      status: v.status,
    }));

    res.json({ vouchers: [...oldVouchers, ...mapped] });
  } catch (error) {
    console.error('Member Vouchers Error:', error);
    res.status(500).json({ error: '讀取優惠券失敗' });
  }
});

// 會員轉贈票券給另一位會員
app.post('/api/member/transfer-vouchers', transferLimiter, async (req, res) => {
  try {
    const { lineUserId, voucherType, quantity, recipientPhone } = req.body;
    if (!lineUserId) return res.status(400).json({ error: '缺少 lineUserId' });

    const { data: user } = await supabase
      .from('users')
      .select('id')
      .eq('line_user_id', lineUserId)
      .maybeSingle();
    if (!user) return res.status(404).json({ error: '找不到會員' });

    const result = await VoucherOps.transferVouchers({
      fromUserId: user.id,
      toPhone: recipientPhone,
      voucherType,
      quantity,
    });
    res.json({
      success: true,
      ...result,
      message: `已將 ${result.transferred} 張${result.productName}轉贈給 ${result.to.name || result.to.phone}`,
    });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// ============================================
// 票券發券/用券 API (Voucher Operations)
// ============================================

app.get('/api/voucher-ops/settings', requireAuth('vouchers'), async (req, res) => {
  try {
    const settings = await VoucherOps.getIssueSettings();
    res.json(settings);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/voucher-ops/settings', requireAuth('settings'), async (req, res) => {
  try {
    const updated = await VoucherOps.updateIssueSettings(req.body);
    res.json({ success: true, settings: updated });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 會員轉贈功能開關設定（讀：settings 權限；寫：settings 權限）
app.get('/api/voucher-ops/transfer-config', requireAuth('settings'), async (req, res) => {
  try {
    const config = await VoucherOps.getTransferConfig();
    res.json(config);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/voucher-ops/transfer-config', requireAuth('settings'), async (req, res) => {
  try {
    const updated = await VoucherOps.updateTransferConfig(req.body);
    res.json({ success: true, config: updated });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 補填交易的電子發票號碼（出發台用；針對尚未填發票號的整筆套票交易）
app.post('/api/voucher-ops/backfill-invoice', requireAuth('voucher_ops'), async (req, res) => {
  try {
    const { user_id, valid_from, valid_until, invoice_number } = req.body || {};
    const inv = String(invoice_number || '').trim();
    if (!user_id || !valid_from || !valid_until) return res.status(400).json({ error: '缺少交易識別資訊' });
    if (!inv) return res.status(400).json({ error: '請輸入電子發票號碼' });
    const nextDay = (d) => { const x = new Date(d + 'T00:00:00Z'); x.setUTCDate(x.getUTCDate() + 1); return x.toISOString().slice(0, 10); };
    const { data, error } = await supabase
      .from('vouchers')
      .update({ invoice_number: inv })
      .eq('user_id', user_id)
      .eq('source_type', 'digital_purchase')
      .in('product_name', ['果嶺券', '商品券'])
      .is('invoice_number', null) // 只補「尚未填」的，不覆蓋已有發票
      .gte('valid_from', valid_from + 'T00:00:00').lt('valid_from', nextDay(valid_from) + 'T00:00:00')
      .gte('valid_until', valid_until + 'T00:00:00').lt('valid_until', nextDay(valid_until) + 'T00:00:00')
      .select('id');
    if (error) throw error;
    if (!data || data.length === 0) return res.status(404).json({ error: '找不到可補填的券（可能已填過或交易不符）' });
    res.json({ success: true, updated: data.length, invoice_number: inv });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 用券記錄（發券/用券頁：沿用核銷明細邏輯，改用 voucher_ops 權限）
app.get('/api/voucher-ops/redemptions', requireAuth('voucher_ops'), async (req, res) => {
  try {
    const { startDate, endDate, voucherType } = req.query;
    const result = await VoucherReports.getRedemptionDetailReport({ startDate, endDate, voucherType });
    res.json(result);
  } catch (error) {
    console.error('Voucher-ops redemptions error:', error);
    res.status(500).json({ error: '用券記錄產生失敗: ' + error.message });
  }
});

// 銷售交易列表（發券/用券頁：以交易為單位 + 核銷進度）
app.get('/api/voucher-ops/sales-transactions', requireAuth('voucher_ops'), async (req, res) => {
  try {
    const { startDate, endDate, page, limit, missingInvoice } = req.query;
    const result = await VoucherReports.getSalesTransactions({
      startDate,
      endDate,
      page: parseInt(page) || 1,
      limit: parseInt(limit) || 15,
      missingInvoice: missingInvoice === '1' || missingInvoice === 'true',
    });
    res.json(result);
  } catch (error) {
    console.error('Sales transactions error:', error);
    res.status(500).json({ error: '交易列表產生失敗: ' + error.message });
  }
});

app.get('/api/voucher-ops/search-users', requireAuth('voucher_ops'), async (req, res) => {
  try {
    const users = await VoucherOps.searchUsers(req.query.q);
    res.json({ users });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/voucher-ops/customer/:userId', requireAuth('voucher_ops'), async (req, res) => {
  try {
    const result = await VoucherOps.getCustomerVouchers(req.params.userId);
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 發券頁提示：查某客人有無疑似重複帳號（voucher_ops 權限即可看，合併另需 member_dedup）
app.get('/api/voucher-ops/possible-duplicates/:userId', requireAuth('voucher_ops'), async (req, res) => {
  try {
    const duplicates = await MemberMerge.findDuplicatesForUser(req.params.userId);
    res.json({ duplicates });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/voucher-ops/issue', requireAuth('voucher_ops'), async (req, res) => {
  try {
    const { user_id, voucher_type, quantity } = req.body;
    const adminInfo = req.admin;
    const result = await VoucherOps.issueVouchers({
      userId: user_id,
      voucherType: voucher_type,
      quantity,
      operatorName: adminInfo?.name || 'Admin',
    });
    res.json({ success: true, ...result, message: `成功發出 ${quantity} 張${voucher_type === 'green_fee' ? '果嶺券' : '商品券'}` });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/voucher-ops/redeem', requireAuth('voucher_ops'), async (req, res) => {
  try {
    const { user_id, voucher_type, quantity } = req.body;
    const adminInfo = req.admin;
    // 券種控管：果嶺券只有具「果嶺券核銷」權限者能核
    if (voucher_type === 'green_fee' && !(adminInfo?.permissions || []).includes('redeem_green_fee')) {
      return res.status(403).json({ error: '此帳號無果嶺券核銷權限，果嶺券僅限發球台核銷' });
    }
    const result = await VoucherOps.redeemVouchers({
      userId: user_id,
      voucherType: voucher_type,
      quantity,
      operatorName: adminInfo?.name || 'Admin',
    });
    res.json({ success: true, ...result, message: `成功核銷 ${result.redeemed} 張` });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// ============================================
// 會員去重 / 合併（member_dedup 權限）
// ============================================

// 疑似重複會員配對清單
app.get('/api/members/duplicate-candidates', requireAuth('member_dedup'), async (req, res) => {
  try {
    const result = await MemberMerge.findDuplicateCandidates();
    res.json(result);
  } catch (error) {
    console.error('Duplicate Candidates Error:', error);
    res.status(500).json({ error: error.message || '偵測失敗' });
  }
});

// 合併兩個帳號：保留 keepId、把 removeId 的資料搬過去後刪除 removeId
app.post('/api/members/merge', requireAuth('member_dedup'), async (req, res) => {
  try {
    const { keepId, removeId } = req.body;
    const result = await MemberMerge.mergeUsers({
      keepId,
      removeId,
      operatorName: req.admin?.name || 'Admin',
    });
    res.json({ success: true, ...result });
  } catch (error) {
    console.error('Member Merge Error:', error);
    res.status(400).json({ error: error.message || '合併失敗' });
  }
});

// ── LINE OA 功能角色權限（哪個角色看得到哪些核銷站/OA 功能）──
const LINE_OA_FUNCTIONS = [
  { key: 'redeem', label: '🎟️ 商品券核銷' },
  { key: 'lookup', label: '🔍 會員券數查詢' },
  { key: 'my', label: '📋 我的核銷紀錄' },
  { key: 'stats', label: '📊 今日核銷統計' },
  { key: 'backfill', label: '🧾 補發票號' },
];
const ALL_FN_KEYS = LINE_OA_FUNCTIONS.map(f => f.key);
const DEFAULT_OA_FUNCTIONS = {
  front_desk: ['redeem', 'lookup', 'my'],
  starter: ['redeem', 'lookup', 'my', 'stats', 'backfill'],
};
async function getOaFunctionsConfig() {
  const { data } = await supabase.from('system_settings').select('value').eq('key', 'line_oa_functions').maybeSingle();
  return data?.value || DEFAULT_OA_FUNCTIONS;
}
// 角色可用功能；未設定的角色 → 全部（向下相容，如管理）
function functionsForRole(config, role) {
  const v = config[role];
  return Array.isArray(v) ? v.filter(k => ALL_FN_KEYS.includes(k)) : ALL_FN_KEYS.slice();
}

// 設定頁：讀（含功能目錄 + 角色清單）
app.get('/api/line-oa-functions', requireAuth('settings'), async (req, res) => {
  try {
    const config = await getOaFunctionsConfig();
    const { data: roles } = await supabase.from('roles').select('name, label').order('created_at');
    res.json({ catalog: LINE_OA_FUNCTIONS, config, roles: roles || [] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 設定頁：寫
app.post('/api/line-oa-functions', requireAuth('settings'), async (req, res) => {
  try {
    const incoming = req.body?.config || {};
    const clean = {};
    for (const [role, keys] of Object.entries(incoming)) {
      if (Array.isArray(keys)) clean[role] = keys.filter(k => ALL_FN_KEYS.includes(k));
    }
    await supabase.from('system_settings').upsert({ key: 'line_oa_functions', value: clean, updated_at: new Date().toISOString() });
    res.json({ success: true, config: clean });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 登入者（依角色）可用哪些功能 → 前端據此顯示分頁/按鈕
app.get('/api/line-oa/my-functions', requireAuth(), async (req, res) => {
  try {
    const config = await getOaFunctionsConfig();
    res.json({ functions: functionsForRole(config, req.admin?.role) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// ── 手機核銷站（南區員工用；姓名 + 手機認證，或 LINE 免登入）──

// 驗證 LIFF ID token（向 LINE 驗證，防偽造），回傳 line_user_id
async function verifyLineIdToken(idToken) {
  const clientId = process.env.STAFF_LINE_CHANNEL_ID;
  if (!clientId) throw new Error('伺服器未設定 STAFF_LINE_CHANNEL_ID');
  if (!idToken) throw new Error('缺少 LINE 驗證憑證');
  const resp = await axios.post(
    'https://api.line.me/oauth2/v2.1/verify',
    new URLSearchParams({ id_token: idToken, client_id: clientId }).toString(),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, validateStatus: () => true }
  );
  if (resp.status !== 200 || !resp.data?.sub) {
    throw new Error('LINE 身分驗證失敗');
  }
  if (String(resp.data.aud) !== String(clientId)) {
    throw new Error('LINE 驗證憑證來源不符');
  }
  return resp.data.sub; // line_user_id
}

// 依「姓名 + 手機」找核銷帳號（兩者都要對，作為簡易認證；帳號須先於後台建好）
async function findStaffByNamePhone(phone, name) {
  const uname = String(phone || '').trim();
  const nm = String(name || '').trim();
  if (!uname || !nm) return null;
  const { data } = await supabase
    .from('admins').select('id, username, name, role, line_user_id').eq('username', uname).maybeSingle();
  if (!data || String(data.name || '').trim() !== nm) return null;
  return data;
}

// LINE 免登入：以 LIFF ID token 換後台 JWT（該 LINE 帳號須已綁定核銷帳號）
app.post('/api/redeem-station/line-login', async (req, res) => {
  try {
    const lineUserId = await verifyLineIdToken(req.body?.idToken);
    const { data: admin } = await supabase
      .from('admins').select('username, name, role').eq('line_user_id', lineUserId).maybeSingle();
    if (!admin) return res.json({ needsBinding: true });
    const result = await issueTokenForUsername(admin.username);
    if (!(result.permissions || []).includes('scan')) return res.status(403).json({ error: '此帳號沒有核銷權限' });
    res.json({ ...result, bound: true });
  } catch (error) {
    res.status(401).json({ error: error.message });
  }
});

// 首次綁定：LINE 帳號 + 姓名 + 手機 → 綁定並登入
app.post('/api/redeem-station/bind', async (req, res) => {
  try {
    const { idToken, phone, name } = req.body || {};
    const lineUserId = await verifyLineIdToken(idToken);
    const admin = await findStaffByNamePhone(phone, name);
    if (!admin) return res.status(401).json({ error: '姓名與手機號碼不符，或非核銷帳號' });
    // 這個 LINE 帳號是否已綁到別人
    const { data: other } = await supabase
      .from('admins').select('username').eq('line_user_id', lineUserId).neq('id', admin.id).maybeSingle();
    if (other) return res.status(409).json({ error: '此 LINE 帳號已綁定其他帳號' });
    const { error: upErr } = await supabase.from('admins').update({ line_user_id: lineUserId }).eq('id', admin.id);
    if (upErr) throw upErr;
    const result = await issueTokenForUsername(admin.username);
    if (!(result.permissions || []).includes('scan')) return res.status(403).json({ error: '此帳號沒有核銷權限' });
    // 綁定成功 → 切換到「已綁定」功能選單（盡力而為，失敗不影響綁定）
    await StaffRichMenu.linkBoundMenu(lineUserId);
    res.json({ ...result, bound: true });
  } catch (error) {
    res.status(401).json({ error: error.message });
  }
});

// 姓名 + 手機 認證（非 LINE 環境用；LINE 內走 line-login/bind）
app.post('/api/redeem-station/login', async (req, res) => {
  try {
    const { phone, name } = req.body || {};
    if (!phone || !name) return res.status(400).json({ error: '請輸入姓名與手機號碼' });
    const admin = await findStaffByNamePhone(phone, name);
    if (!admin) return res.status(401).json({ error: '姓名與手機號碼不符，或非核銷帳號' });
    const result = await issueTokenForUsername(admin.username);
    if (!(result.permissions || []).includes('scan')) {
      return res.status(403).json({ error: '此帳號沒有核銷權限' });
    }
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 台灣當日起點（+08:00），供「今日」統計/紀錄用
function twTodayStart() {
  const tw = new Date(Date.now() + 8 * 3600 * 1000);
  return `${tw.toISOString().slice(0, 10)}T00:00:00+08:00`;
}

// 我的核銷紀錄（今日，依操作人）
app.get('/api/redeem-station/my-redemptions', requireAuth('scan'), async (req, res) => {
  try {
    const operatorName = req.admin?.name || '';
    const { data, error } = await supabase
      .from('voucher_logs')
      .select('created_at, vouchers!inner(code, price, product_name, source_type, users(display_name))')
      .eq('action', 'redeemed')
      .eq('operator_name', operatorName)
      .eq('vouchers.product_name', '商品券')
      .eq('vouchers.source_type', 'digital_purchase')
      .gte('created_at', twTodayStart())
      .order('created_at', { ascending: false });
    if (error) throw error;
    const rows = (data || []).map(l => ({
      code: l.vouchers.code, price: l.vouchers.price, redeemed_at: l.created_at,
      customer_name: l.vouchers.users?.display_name || '',
    }));
    res.json({ operator: operatorName, count: rows.length, amount: rows.reduce((s, r) => s + (r.price || 0), 0), rows });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 今日核銷統計（全隊商品券，含各操作人）
app.get('/api/redeem-station/today-stats', requireAuth('scan'), async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('voucher_logs')
      .select('operator_name, vouchers!inner(price, product_name, source_type)')
      .eq('action', 'redeemed')
      .eq('vouchers.product_name', '商品券')
      .eq('vouchers.source_type', 'digital_purchase')
      .gte('created_at', twTodayStart());
    if (error) throw error;
    const rows = data || [];
    const byOp = {};
    for (const l of rows) {
      const n = l.operator_name || '（未記名）';
      if (!byOp[n]) byOp[n] = { name: n, count: 0, amount: 0 };
      byOp[n].count += 1; byOp[n].amount += l.vouchers.price || 0;
    }
    res.json({
      total: rows.length,
      amount: rows.reduce((s, l) => s + (l.vouchers.price || 0), 0),
      byOperator: Object.values(byOp).sort((a, b) => b.count - a.count),
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 依手機（掃會員 QR 取得）查會員 + 其可核銷「商品券」
app.get('/api/redeem-station/lookup', requireAuth('scan'), async (req, res) => {
  try {
    const phone = String(req.query.phone || '').trim();
    if (!phone) return res.status(400).json({ error: '缺少手機號碼' });
    const { data: user } = await supabase
      .from('users').select('id, display_name, phone, member_no')
      .eq('phone', phone).maybeSingle();
    if (!user) return res.status(404).json({ error: `找不到會員（${phone}）` });
    const { data: vouchers } = await supabase
      .from('vouchers')
      .select('id, code, product_name, price, valid_until, invoice_number')
      .eq('user_id', user.id).eq('product_name', '商品券').eq('status', 'active')
      .order('valid_until', { ascending: true });
    res.json({ member: user, vouchers: vouchers || [] });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// 現場掃碼核銷單張券（業務外勤用；權限 scan 即可，果嶺券另需 redeem_green_fee）
app.post('/api/voucher-ops/scan-redeem', requireAuth('scan'), async (req, res) => {
  try {
    const { voucher_id } = req.body;
    const adminInfo = req.admin;
    const allowGreenFee = (adminInfo?.permissions || []).includes('redeem_green_fee');
    const result = await VoucherOps.scanRedeemVoucher({
      voucherId: voucher_id,
      operatorName: adminInfo?.name || 'Admin',
      allowGreenFee,
    });
    res.json({ success: true, ...result, message: `已核銷 ${result.productName}（${result.code}）` });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/voucher-ops/void', requireAuth('voucher_ops'), async (req, res) => {
  try {
    const { voucher_ids, reason } = req.body;
    const adminInfo = req.admin;
    const result = await VoucherOps.voidVouchers({
      voucherIds: voucher_ids,
      reason,
      operatorName: adminInfo?.name || 'Admin',
    });
    res.json({ success: true, ...result, message: `已作廢 ${result.voided} 張` });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/voucher-ops/reverse-redeem', requireAuth('voucher_ops'), async (req, res) => {
  try {
    const { user_id, voucher_type, quantity, reason } = req.body;
    const adminInfo = req.admin;
    const result = await VoucherOps.reverseRedeem({
      userId: user_id,
      voucherType: voucher_type,
      quantity,
      operatorName: adminInfo?.name || 'Admin',
      reason,
    });
    res.json({ success: true, ...result, message: `已撤銷核銷 ${result.reversed} 張` });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.post('/api/voucher-ops/cancel-all', requireAuth('voucher_ops'), async (req, res) => {
  try {
    const { user_id, reason } = req.body;
    const adminInfo = req.admin;
    const result = await VoucherOps.cancelAllVouchers({
      userId: user_id,
      reason,
      operatorName: adminInfo?.name || 'Admin',
    });
    res.json({ success: true, ...result, message: `已退券 ${result.voided} 張（可用 ${result.activeCount} + 已核銷 ${result.redeemedCount}）` });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.get('/api/voucher-ops/history', requireAuth('voucher_ops'), async (req, res) => {
  try {
    const { user_id, voucher_type, page = 1, limit = 20 } = req.query;
    const result = await VoucherOps.getHistory({
      userId: user_id,
      voucherType: voucher_type,
      page: parseInt(page),
      limit: Math.min(100, parseInt(limit) || 20),
    });
    res.json(result);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/voucher-ops/issue-package', requireAuth('voucher_ops'), async (req, res) => {
  try {
    const { user_id, package_index, valid_from, invoice_number } = req.body;
    const adminInfo = req.admin;
    const result = await VoucherOps.issuePackage({
      userId: user_id,
      packageIndex: package_index,
      operatorName: adminInfo?.name || 'Admin',
      validFrom: valid_from,
      invoiceNumber: invoice_number,
    });
    const tier = result.tierChange;
    const tierNote = !tier ? ''
      : tier.changed ? `\n會員身分已由「${tier.from}」改為「${tier.to}」`
      : tier.error ? `\n⚠️ 會員身分未能改為「${tier.to}」，請通知工程端（${tier.error}）`
      : '';
    res.json({ success: true, ...result, message: `成功發出「${result.package.name}」：果嶺券 ${result.green_fee.count} 張 + 商品券 ${result.product.count} 張${tierNote}` });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.get('/api/voucher-ops/last-purchase/:userId', requireAuth('voucher_ops'), async (req, res) => {
  try {
    const lastDate = await VoucherOps.getLastPurchaseDate(req.params.userId);
    res.json({ lastPurchaseDate: lastDate });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get('/api/voucher-ops/package-status/:userId', requireAuth('voucher_ops'), async (req, res) => {
  try {
    const status = await VoucherOps.getPackageStatus(req.params.userId);
    res.json(status);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post('/api/voucher-ops/update-expiry', requireAuth('voucher_ops'), async (req, res) => {
  try {
    const { user_id, valid_from, valid_until, reason } = req.body;
    const adminInfo = req.admin;
    const result = await VoucherOps.updateVoucherExpiry({
      userId: user_id,
      validFrom: valid_from,
      validUntil: valid_until,
      operatorName: adminInfo?.name || 'Admin',
      reason,
    });
    const parts = [];
    if (result.validFrom) parts.push(`啟用日 ${String(result.validFrom).slice(0, 10)}`);
    if (result.validUntil) parts.push(`到期日 ${String(result.validUntil).slice(0, 10)}`);
    res.json({ success: true, ...result, message: `已更新 ${result.updated} 張券的${parts.join('、')}` });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// 手動修改會員有效期限（後台櫃檯）
app.post('/api/voucher-ops/update-member-expiry', requireAuth('voucher_ops'), async (req, res) => {
  try {
    const { user_id, valid_until } = req.body;
    const result = await VoucherOps.updateMemberExpiry({
      userId: user_id,
      validUntil: valid_until,
      operatorName: req.admin?.name || 'Admin',
    });
    res.json({ success: true, ...result, message: `會員有效期限已更新為民國 ${result.member_valid_until}` });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

app.get('/api/voucher-ops/paper-expiry/:userId', requireAuth('voucher_ops'), async (req, res) => {
  try {
    const expiry = await VoucherOps.getPaperVoucherExpiry(req.params.userId);
    res.json({ paperExpiry: expiry });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

