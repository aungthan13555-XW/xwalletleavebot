import { Telegraf, Markup } from 'telegraf';
import fs from 'node:fs';
import path from 'node:path';

if (!process.env.BOT_TOKEN || !process.env.ADMIN_IDS) {
  console.error('❌ BOT_TOKEN or ADMIN_IDS missing');
  process.exit(1);
}

const bot = new Telegraf(process.env.BOT_TOKEN);
const ADMIN_IDS = process.env.ADMIN_IDS.split(',').map(id => Number(id.trim())).filter(Number.isFinite);

// Railway Volume must be mounted at /data. Set LEAVE_DATA_FILE only if using another persistent path.
const DATA_FILE = process.env.LEAVE_DATA_FILE || '/data/leave-data.json';
const DATA_DIR = path.dirname(DATA_FILE);

function escapeHtml(value = '') {
  return String(value).replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[ch]);
}

function clickableUser(userId, name) {
  return `<a href="tg://user?id=${Number(userId)}">${escapeHtml(name || 'Telegram User')}</a>\n🆔 ID: <code>${Number(userId)}</code>`;
}

function nowTime() {
  return new Date().toLocaleString('en-GB', {
    timeZone: 'Asia/Yangon',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  }).replace(',', '');
}

function loadData() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DATA_FILE)) {
    const initial = { pending: {}, counts: {}, history: [] };
    fs.writeFileSync(DATA_FILE, JSON.stringify(initial, null, 2));
    return initial;
  }
  const parsed = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  return {
    pending: parsed.pending && typeof parsed.pending === 'object' ? parsed.pending : {},
    counts: parsed.counts && typeof parsed.counts === 'object' ? parsed.counts : {},
    history: Array.isArray(parsed.history) ? parsed.history : []
  };
}

let db;
try {
  db = loadData();
  console.log(`✅ Leave data loaded: ${DATA_FILE}`);
} catch (error) {
  console.error('❌ Cannot load persistent leave data. Check that Railway Volume is mounted at /data.', error);
  process.exit(1);
}

function saveData() {
  const tempFile = `${DATA_FILE}.tmp`;
  fs.writeFileSync(tempFile, JSON.stringify(db, null, 2));
  fs.renameSync(tempFile, DATA_FILE);
}

function leaveCount(userId) {
  return Number(db.counts[String(userId)] || 0);
}

function typeLabel(type) {
  return ({ half: 'Half day', one: 'One day', two: 'Two days' })[type] || type;
}
function reasonLabel(reason) {
  return ({
    sick: 'Sick', personal: 'Personal', doctor: 'Doctor',
    appointment: 'Appointment', birthday: 'Birthday', home: 'Go Home'
  })[reason] || reason;
}

bot.start(async (ctx) => {
  await ctx.reply(
    'Please select leave type:',
    Markup.inlineKeyboard([[
      Markup.button.callback('⏳ Half day', 'type_half'),
      Markup.button.callback('📅 One day', 'type_one'),
      Markup.button.callback('📆 Two days', 'type_two')
    ]])
  );
});

/* ================= Leave Type ================= */
bot.action(/type_(.+)/, async (ctx) => {
  const type = ctx.match[1];
  db.pending[String(ctx.from.id)] = {
    type,
    name: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ') || 'Telegram User',
    username: ctx.from.username || '',
    userId: ctx.from.id,
    createdAt: nowTime()
  };
  saveData();

  await ctx.answerCbQuery();
  await ctx.editMessageText(
    `You selected leave type: ${escapeHtml(typeLabel(type))}\nPlease select reason:`,
    Markup.inlineKeyboard([
      [
        Markup.button.callback('🛏 Sick', 'reason_sick'),
        Markup.button.callback('🚫 Personal', 'reason_personal'),
        Markup.button.callback('💉 Doctor', 'reason_doctor')
      ],
      [
        Markup.button.callback('📆 Appointment', 'reason_appointment'),
        Markup.button.callback('🎂 Birthday', 'reason_birthday'),
        Markup.button.callback('🏠 Go Home', 'reason_home')
      ]
    ])
  );
});

/* ================= Reason ================= */
bot.action(/reason_(.+)/, async (ctx) => {
  const reason = ctx.match[1];
  const userId = String(ctx.from.id);
  const data = db.pending[userId];
  if (!data) return ctx.answerCbQuery('Invalid request');

  data.reason = reason;
  data.time = nowTime();
  data.name = [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(' ') || data.name || 'Telegram User';
  data.status = 'pending';
  data.requestId = `${ctx.from.id}-${Date.now()}`;
  db.pending[userId] = data;
  db.history.push({ ...data, status: 'submitted' });
  saveData();

  const count = leaveCount(userId);
  await ctx.answerCbQuery();
  await ctx.reply(
`📩 <b>New leave request</b> 📩

👤 ${clickableUser(ctx.from.id, data.name)}
📌 Leave type: ${escapeHtml(typeLabel(data.type))}
♻️ Reason: ${escapeHtml(reasonLabel(data.reason))}
📊 Approved leave count: <b>${count}</b>
📅 Requested at: ${escapeHtml(data.time)}`,
    {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([[
        Markup.button.callback('✅ Approve', `approve_${ctx.from.id}`),
        Markup.button.callback('❌ Reject', `reject_${ctx.from.id}`)
      ]])
    }
  );
});

/* ================= Approve ================= */
bot.action(/approve_(.+)/, async (ctx) => {
  if (!ADMIN_IDS.includes(ctx.from.id)) {
    return ctx.answerCbQuery('Admin only', { show_alert: true });
  }

  const userId = String(Number(ctx.match[1]));
  const data = db.pending[userId];
  if (!data) return ctx.answerCbQuery('Request not found');

  const days = data.type === 'half' ? 0.5 : data.type === 'one' ? 1 : 2;
  db.counts[userId] = leaveCount(userId) + days;
  const approvedTime = nowTime();

  db.history.push({
    ...data,
    status: 'approved',
    approvedAt: approvedTime,
    approvedBy: ctx.from.id,
    approvedDays: days,
    totalApprovedDays: db.counts[userId]
  });
  delete db.pending[userId];
  saveData();

  await ctx.answerCbQuery();
  await ctx.editMessageText(
`✅ <b>Leave approved</b>

👤 ${clickableUser(userId, data.name)}
📌 Leave type: ${escapeHtml(typeLabel(data.type))}
♻️ Reason: ${escapeHtml(reasonLabel(data.reason))}

📊 Total leave count: <b>${db.counts[userId]}</b> day(s)
📅 Requested at: ${escapeHtml(data.time)}
✅ Approved at: ${escapeHtml(approvedTime)}

✅ The administrator has approved your leave successfully.
Please take a good rest ♨️ and return to work normally after your leave 💼`,
    { parse_mode: 'HTML' }
  );
});

/* ================= Reject ================= */
bot.action(/reject_(.+)/, async (ctx) => {
  if (!ADMIN_IDS.includes(ctx.from.id)) {
    return ctx.answerCbQuery('Admin only', { show_alert: true });
  }

  const userId = String(Number(ctx.match[1]));
  const data = db.pending[userId];
  if (data) {
    db.history.push({
      ...data,
      status: 'rejected',
      rejectedAt: nowTime(),
      rejectedBy: ctx.from.id
    });
    delete db.pending[userId];
    saveData();
  }

  await ctx.answerCbQuery();
  await ctx.editMessageText(
`❌ <b>Leave request rejected</b>

${data ? `👤 ${clickableUser(userId, data.name)}\n` : ''}The administrator has rejected this leave request.`,
    { parse_mode: 'HTML' }
  );
});

bot.catch((error) => console.error('Leave bot error:', error));
bot.launch();
console.log('🚀 Leave bot running with persistent leave records');
