/**
 * bot.js — thin relay layer around Claude's system-prompt-driven conversation
 *
 * Claude (via conductConversation) owns the entire collecting conversation.
 * This file owns only what must be programmatic:
 *   - Session persistence
 *   - Image capture (base64 never goes to Claude)
 *   - Parsing Claude's [REPORT_READY] completion signal
 *   - Photo prompt (if no images attached)
 *   - Email validation
 *   - Confirmation summary (Vietnamese)
 *   - Slack posting + report ID generation
 *
 * States: collecting → photo → email → confirm
 */

const fs   = require('fs');
const path = require('path');
const { postToSlack, getLastSlackError }  = require('./slack');
const { saveReport, getReport, updateStatus, saveReportImages } = require('./store');
const { conductConversation }             = require('./claude');

// ── Data directory — use DATA_DIR env var if set (for Fly.io volumes) ───────
const DATA_DIR      = process.env.DATA_DIR || __dirname;
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
let sessions = {};

try {
  if (fs.existsSync(SESSIONS_FILE)) {
    const raw = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    Object.entries(raw).forEach(([k, v]) => {
      sessions[k] = {
        state:   v.state   || 'collecting',
        data:    { ...v.data, images: [] },
        history: migrateHistory(v.history || [])
      };
    });
  }
} catch (e) { sessions = {}; }

// Migrate old {role, text} format → proper API {role, content} format
function migrateHistory(history) {
  return history.map(h => ({
    role:    h.role === 'bot' ? 'assistant' : (h.role || 'user'),
    content: h.content || h.text || ''
  }));
}

function persistSessions() {
  const toSave = {};
  Object.entries(sessions).forEach(([k, v]) => {
    toSave[k] = {
      state:   v.state,
      data:    { ...v.data, images: [] },   // never persist base64 images
      history: (v.history || []).slice(-20) // keep last 20 turns
    };
  });
  try { fs.writeFileSync(SESSIONS_FILE, JSON.stringify(toSave, null, 2)); } catch (e) {}
}

// ── Helpers ───────────────────────────────────────────────────────────────
const REPORT_ID_PATTERN = /^\d{8}-RPT-\d{3}$/;

const VALID_STATES = ['collecting', 'photo', 'email', 'confirm'];

function getSession(sessionId) {
  if (!sessions[sessionId]) {
    sessions[sessionId] = { state: 'collecting', data: { images: [] }, history: [] };
  }
  const s = sessions[sessionId];
  if (!s.data.images)              s.data.images = [];
  if (!s.history)                  s.history     = [];
  if (!VALID_STATES.includes(s.state)) s.state   = 'collecting';
  return s;
}

function greetMessage() {
  return (
    'Xin chào! 👋 Tôi là bot báo cáo lỗi của Rize Vietnam.\n\n' +
    'Bạn đang gặp vấn đề gì? Hãy mô tả tự nhiên — ' +
    'bao gồm màn hình nào, PG / nhóm nông dân liên quan, và điều gì đã xảy ra.\n\n' +
    '📎 Bạn có thể đính kèm ảnh chụp màn hình bất cứ lúc nào.'
  );
}

function generateReportId() {
  const date   = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const suffix = String(Math.floor(Math.random() * 900) + 100).padStart(3, '0');
  return `${date}-RPT-${suffix}`;
}

// Parse [REPORT_READY] signal from Claude's response.
// Returns extracted data object or null.
function parseCompletionSignal(text) {
  const marker = '[REPORT_READY]';
  const idx    = text.indexOf(marker);
  if (idx === -1) return null;

  const jsonStr = text.substring(idx + marker.length).trim();
  try {
    return JSON.parse(jsonStr);
  } catch (e) {
    console.error('[bot] Failed to parse REPORT_READY JSON:', e.message, '| snippet:', jsonStr.substring(0, 120));
    return null;
  }
}

// Parse [QR:a,b,c] quick-reply signal.
// Returns array of strings or null.
function parseQuickReplies(text) {
  const match = text.match(/\[QR:([^\]]+)\]/);
  if (!match) return null;
  return match[1].split(',').map(s => s.trim()).filter(Boolean);
}

// Parse [HINT:name] signals — returns array of hint keys or null.
function parseHints(text) {
  const matches = [...text.matchAll(/\[HINT:([^\]]+)\]/g)];
  if (!matches.length) return null;
  return matches.map(m => m[1].trim());
}

// Strip all bot signals from the display text.
function stripSignals(text) {
  return text
    .replace(/\[REPORT_READY\][\s\S]*/g, '') // everything from signal onwards
    .replace(/\[QR:[^\]]*\]/g, '')           // quick-reply markers
    .replace(/\[HINT:[^\]]*\]/g, '')         // hint image markers
    .trim();
}

// Build the Vietnamese confirmation summary shown to the user before submit.
function buildSummary(data) {
  const urgencyLabel = data.urgency === 'High' ? '🔴 Cao'
    : data.urgency   === 'Low'  ? '🟢 Thấp' : '🟡 Trung bình';
  const photoNote = (data.images || []).length > 0
    ? `${data.images.length} ảnh đính kèm` : 'Không có ảnh';
  const stepsNote = data.steps
    ? `\n\n*Các bước tái hiện:*\n${data.steps}` : '';
  const catVi = {
    'App Bug':          'Lỗi ứng dụng',
    'Farmer Data':      'Dữ liệu nông dân',
    'AWD Task':         'AWD Task',
    'Farmer-Zoho Sync': 'Đồng bộ Zoho',
    'Admin Request':    'Yêu cầu Admin',
    'Integration':      'Tích hợp'
  }[data.category] || (data.category || 'Lỗi ứng dụng');

  const versionNote = data.appVersion ? `\n*Phiên bản app:*        ${data.appVersion}` : '';

  return (
    `*Xác nhận báo cáo:*\n\n` +
    `[${catVi}] ${data.summary || (data.details || '').substring(0, 80)}\n\n` +
    `*Email:*               ${data.email}\n` +
    `*PG / Nông dân:*       ${data.account  || '—'}\n` +
    `*Nền tảng:*            ${data.platform || '—'}${versionNote}\n` +
    `*Mức độ khẩn cấp:*     ${urgencyLabel}\n` +
    `*Ảnh đính kèm:*        ${photoNote}\n\n` +
    `*Mô tả vấn đề:*\n${data.details}` +
    `${stepsNote}\n\n` +
    `_Nhấn Gửi để gửi hoặc Bắt đầu lại để làm lại._`
  );
}

// ── Main entry ────────────────────────────────────────────────────────────
async function processMessage(sessionId, text, images) {
  const session = getSession(sessionId);

  // Always capture images — accepted at any point in the conversation
  if (images && images.length > 0) {
    images.forEach(img => session.data.images.push(img));
  }

  // Restart command
  const upperText = (text || '').toUpperCase().trim();
  if (upperText.includes('BẮT ĐẦU LẠI') || upperText === 'RESTART') {
    sessions[sessionId] = { state: 'collecting', data: { images: [] }, history: [] };
    persistSessions();
    return { messages: [greetMessage()] };
  }

  // Report ID status lookup — works in any state
  if (text && REPORT_ID_PATTERN.test(text.trim())) {
    const reportId = text.trim();
    const report   = getReport(reportId);
    if (!report) return { messages: [`Không tìm thấy báo cáo *${reportId}*. Vui lòng kiểm tra lại mã.`] };

    const { getSlackReactionStatus } = require('./slack');
    const liveStatus = await getSlackReactionStatus(report.slackTs, report.slackChannel);
    const status     = liveStatus || report.status || 'In Progress';
    if (liveStatus && liveStatus !== report.status) updateStatus(reportId, liveStatus);

    const emoji = status === 'Fixed' ? '✅' : status === 'In Progress' ? '🔄' : '⏳';
    return {
      messages: [
        `${emoji} *Báo cáo ${reportId}*\n\n` +
        `Vấn đề: ${report.issue || report.summary}\n` +
        `Trạng thái: *${status}*\n` +
        `Gửi lúc: ${report.createdAt}\n\n` +
        `_Nhập BẮT ĐẦU LẠI để gửi báo cáo mới._`
      ]
    };
  }

  // Init call from UI on page load
  if (text === '__init__') return { messages: [greetMessage()] };

  // Route by state
  const { state } = session;
  if (state === 'collecting') return await handleCollecting(session, sessionId, text, images);
  if (state === 'photo')      return await handlePhoto(session, sessionId, text);
  if (state === 'email')      return await handleEmail(session, sessionId, text);
  if (state === 'confirm')    return await handleConfirm(session, sessionId, text);

  return { messages: [greetMessage()] };
}

// ── STATE: collecting — Claude drives the full conversation ───────────────
async function handleCollecting(session, sessionId, text, images) {
  const { data, history } = session;

  // Images sent with no text at the very start
  if ((!text || text.trim().length < 2) && data.images.length > 0 && history.length === 0) {
    const n       = data.images.length;
    const botMsg  = `Cảm ơn bạn đã gửi ${n > 1 ? n + ' ảnh' : 'ảnh'}! Bạn có thể mô tả vấn đề đang gặp không?`;
    history.push({ role: 'assistant', content: botMsg });
    persistSessions();
    return { messages: [botMsg] };
  }

  if (!text || text.trim().length < 2) {
    return { messages: [greetMessage()] };
  }

  // Build user content — append image note so Claude knows screenshots exist
  let userContent = text.trim();
  if (images && images.length > 0) {
    userContent += `\n(${images.length} screenshot${images.length > 1 ? 's' : ''} attached)`;
  }

  history.push({ role: 'user', content: userContent });

  // ── Hand off to Claude with the system prompt + full history ──────────
  const rawResponse = await conductConversation(history);

  if (!rawResponse) {
    // Fallback when Claude is unavailable (no API key or network issue)
    const missing = [];
    if (!data.details)  missing.push('mô tả vấn đề');
    if (!data.account)  missing.push('tên PG hoặc nông dân');
    if (!data.platform) missing.push('nền tảng (iOS / Android / Zoho)');

    const fallback = missing.length > 0
      ? `Bạn có thể cho tôi biết thêm: ${missing.join(', ')}?`
      : 'Bạn có thể mô tả thêm không?';

    history.push({ role: 'assistant', content: fallback });
    persistSessions();
    return {
      messages:     [fallback],
      quickReplies: !data.platform ? ['iOS', 'Android', 'Zoho'] : null
    };
  }

  // ── Check for completion signal ───────────────────────────────────────
  const reportData = parseCompletionSignal(rawResponse);

  if (reportData) {
    // Apply all fields Claude collected
    data.details     = reportData.details     || data.details  || '';
    data.account     = reportData.account     || data.account  || '';
    data.platform    = reportData.platform    || data.platform || '';
    data.appVersion  = reportData.appVersion  || '';
    data.urgency     = reportData.urgency     || 'Medium';
    data.steps       = reportData.steps       || '';
    data.category    = reportData.category    || 'App Bug';
    data.summary     = reportData.summary     || '';

    // Store only the visible part of Claude's message (before the signal)
    const visibleText = stripSignals(rawResponse);
    if (visibleText) history.push({ role: 'assistant', content: visibleText });
    persistSessions();

    // Transition: ask for photo if none attached yet
    if (!data.images || data.images.length === 0) {
      session.state = 'photo';
      persistSessions();
      const photoPrompt = visibleText
        ? `${visibleText}\n\nBạn có ảnh chụp màn hình nào muốn đính kèm không? Ảnh giúp kỹ thuật hiểu rõ hơn.`
        : 'Bạn có ảnh chụp màn hình nào muốn đính kèm không? Ảnh giúp kỹ thuật hiểu rõ hơn.';
      return {
        messages:   [photoPrompt],
        quickReplies: ['⏭️ Bỏ qua'],
        showUpload: true
      };
    }

    // Already have images — skip straight to email
    session.state = 'email';
    persistSessions();
    return {
      messages: [`Đã nhận ${data.images.length} ảnh chụp màn hình.\n\nCuối cùng, email công ty của bạn là gì? (ví dụ: ten@rize.farm)`]
    };
  }

  // ── Normal response — relay Claude's message as-is ────────────────────
  const quickReplies = parseQuickReplies(rawResponse);
  const hints        = parseHints(rawResponse);
  const displayText  = stripSignals(rawResponse);

  history.push({ role: 'assistant', content: displayText || rawResponse });
  persistSessions();

  return {
    messages:     [displayText || rawResponse],
    quickReplies: quickReplies || null,
    hints:        hints || null
  };
}

// ── STATE: photo ──────────────────────────────────────────────────────────
async function handlePhoto(session, sessionId, text) {
  // Images are captured at the top of processMessage regardless of state
  session.state = 'email';
  persistSessions();

  const n       = (session.data.images || []).length;
  const imgNote = n > 0 ? `Đã nhận ${n} ảnh chụp màn hình! 📸\n\n` : '';
  return {
    messages: [`${imgNote}Cuối cùng, email công ty của bạn là gì? (ví dụ: ten@rize.farm)`]
  };
}

// ── STATE: email ──────────────────────────────────────────────────────────
async function handleEmail(session, sessionId, text) {
  const { data } = session;
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  if (!text || !emailRegex.test(text.trim())) {
    return { messages: ['Vui lòng nhập địa chỉ email công ty hợp lệ (ví dụ: ten@rize.farm).'] };
  }

  data.email = text.trim().toLowerCase();

  // Fill any missing defaults
  if (!data.summary)  data.summary  = (data.details || '').split(/[.!?\n]/)[0].trim().substring(0, 100);
  if (!data.urgency)  data.urgency  = 'Medium';
  if (!data.category) data.category = 'App Bug';

  session.state = 'confirm';
  persistSessions();

  return {
    messages:     [buildSummary(data)],
    quickReplies: ['✅ Gửi báo cáo', '🔄 Bắt đầu lại'],
    isConfirm:    true
  };
}

// ── Safe date formatter ───────────────────────────────────────────────────
function safeDate() {
  try {
    return new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
  } catch (e) {
    return new Date().toISOString();
  }
}

// ── Plain-text Slack fallback (used when webhook fails) ───────────────────
function buildFallbackText(data, reportId) {
  const urgencyLabel = data.urgency === 'High' ? '🔴 High'
    : data.urgency === 'Low' ? '🟢 Low' : '🟡 Medium';
  const sep         = '─'.repeat(44);
  const versionLine = data.appVersion ? `\nApp Version:   ${data.appVersion}` : '';
  const stepsBlock  = data.steps ? `\n\nSTEPS TO REPRODUCE\n${data.steps}` : '';
  const imgNote     = (data.images || []).length > 0
    ? `\n\n[${data.images.length} attachment(s) were included]` : '';

  return (
    `[${data.category || 'App Bug'}] ${data.summary || (data.details || '').substring(0, 80)}\n\n` +
    `Reporter:    ${data.email}\n` +
    `PG / Farmer: ${data.account || '—'}\n` +
    `Platform:    ${data.platform || '—'}${versionLine}\n` +
    `Urgency:     ${urgencyLabel}\n` +
    `Submitted:   ${safeDate()} (GMT+7)\n\n` +
    `${sep}\n\n` +
    `DESCRIPTION\n${data.details || ''}${stepsBlock}${imgNote}\n\n` +
    `${sep}\n` +
    `Report ID: ${reportId}`
  );
}

// ── STATE: confirm ────────────────────────────────────────────────────────
async function handleConfirm(session, sessionId, text) {
  const { data } = session;
  const upper = (text || '').toUpperCase().trim();

  if (['GỬI','GUI','SEND','✅','✅ GỬI BÁO CÁO','GỬI BÁO CÁO'].includes(upper)) {
    const reportId = generateReportId();

    // ── Attempt Slack post ──────────────────────────────────────────────
    let slackResult = null;
    let slackError  = null;
    try {
      slackResult = await postToSlack({ ...data, reportId });
      if (!slackResult) {
        slackError = getLastSlackError() || 'Slack API từ chối — kiểm tra Bot Token và Channel ID';
      }
    } catch (err) {
      slackError = err.message || 'Lỗi không xác định';
      console.error('[bot] postToSlack threw:', err);
    }

    // ── Persist attachments to disk so a failed send can be retried later
    //    with its images intact (reports.json itself stays text-only) ────
    try {
      saveReportImages(reportId, data.images || []);
    } catch (imgErr) {
      console.error('[bot] saveReportImages failed:', imgErr);
    }

    // ── Always save report locally ──────────────────────────────────────
    try {
      saveReport(reportId, {
        email:        data.email,
        account:      data.account      || '',
        platform:     data.platform     || '',
        appVersion:   data.appVersion   || '',
        category:     data.category     || 'App Bug',
        summary:      data.summary      || '',
        issue:        data.summary      || '',
        details:      data.details      || '',
        steps:        data.steps        || '',
        urgency:      data.urgency      || 'Medium',
        imageCount:   (data.images || []).length,
        status:       slackResult ? 'In Progress' : 'Slack Failed',
        slackTs:      slackResult?.ts      || null,
        slackChannel: slackResult?.channel || null,
        createdAt:    safeDate(),
        history:      (session.history || []).map(h => ({ role: h.role, content: h.content }))
      });
    } catch (saveErr) {
      console.error('[bot] saveReport failed:', saveErr);
    }

    delete sessions[sessionId];
    persistSessions();

    // ── Success ─────────────────────────────────────────────────────────
    if (slackResult) {
      return {
        messages: [
          `✅ Báo cáo đã được gửi thành công!\n\n` +
          `Mã báo cáo của bạn:\n*${reportId}*\n\n` +
          `Lưu mã này để kiểm tra trạng thái sau. Nhập BẮT ĐẦU LẠI để gửi báo cáo mới.`
        ],
        done:     true,
        reportId
      };
    }

    // ── Slack failed — give fallback copy-paste text ─────────────────────
    const fallback = buildFallbackText(data, reportId);
    return {
      messages: [
        `⚠️ *Gửi tự động thất bại.* Lỗi: ${slackError}\n\n` +
        `Báo cáo đã được lưu cục bộ (mã: *${reportId}*).\n\n` +
        `Vui lòng copy nội dung sau và gửi thủ công vào nhóm admin:\n\n` +
        `\`\`\`\n${fallback}\n\`\`\``
      ],
      done:     true,
      reportId
    };
  }

  // Legacy clients must never silently discard drafts on unexpected confirmation.
  return { messages: ['Báo cáo chưa được gửi. Bản nháp vẫn còn. Bạn có thể gửi hoặc chủ động bắt đầu lại.', buildSummary(data)],
    quickReplies: ['✅ Gửi báo cáo', '🔄 Bắt đầu lại'], isConfirm: true };
}

module.exports = { processMessage, greetMessage };

// ── Editable report pipeline (new web UI; legacy /message remains compatible) ──
const MAX_ATTACHMENTS = 8;
const MAX_ORIGINAL_BYTES = 15 * 1024 * 1024;
const MAX_VISION_BYTES = 8 * 1024 * 1024;
const CATEGORIES = ['App Bug', 'Farmer Data', 'AWD Task', 'Farmer-Zoho Sync', 'Admin Request', 'Integration'];
const REPORT_PLATFORMS = ['iOS', 'Android', 'Zoho', 'Web'];
const URGENCIES = ['High', 'Medium', 'Low'];
const FIELD_LIMITS = { summary: 180, details: 12000, account: 2000, appVersion: 100, steps: 6000, email: 254, osVersion: 80, deviceModel: 80 };

function cleanText(value, max) {
  return typeof value === 'string' ? value.trim().slice(0, max) : '';
}
function choice(value, allowed) { return allowed.includes(value) ? value : ''; }
// Derived from an exact, single PG account; keep display string and leading zeroes.
function derivePG(account) {
  const exact = cleanText(account, 2000);
  // Multiple entities and obvious ID labels must not be mistaken for a single PG.
  if (!exact || /[\n;,]/.test(exact) || /^(?:pipe|task|land|farmer)\s*(?:id|#|no\.?|number)?\s*[-:]/i.test(exact)) {
    return { pgName: '', fgName: '', pgIndex: '' };
  }
  const match = /^(.+?)\s*-\s*(\d+)$/.exec(exact);
  return match ? { pgName: exact, fgName: match[1].trim(), pgIndex: match[2] }
    : { pgName: '', fgName: '', pgIndex: '' };
}
// Remove repeated identifiers across screenshots while retaining first observed spelling.
function dedupeAccounts(value) {
  const seen = new Set();
  return cleanText(value, 2000).split(/\r?\n/).map(x => x.trim()).filter(x => {
    if (!x) return false;
    const key = x.normalize('NFC').toLowerCase().replace(/\s*([_-])\s*/g, '$1').replace(/\s+/g, ' ');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).join('\n');
}
function reporterOnlySteps(value, text) {
  if (!text) return '';
  // Only accept excerpts of the reporter's own text; OCR cannot populate steps.
  const lines = cleanText(value, 6000).split(/\r?\n/).filter(x => x.trim());
  return lines.length && lines.every(line => text.includes(line.trim().replace(/^\d+[.)]\s+|^[-•]\s+/, ''))) ? lines.join('\n') : '';
}
function structuredReporterSteps(items, text) {
  if (!text || !Array.isArray(items)) return '';
  const seen = new Set();
  return items.slice(0, 20).flatMap(item => {
    if (!item || typeof item.source !== 'string' || typeof item.action !== 'string') return [];
    const source = item.source.trim(), action = cleanText(item.action, 240).replace(/^\d+[.)]\s+|^[-•]\s+/, '').replace(/\s+/g, ' ');
    const index = text.indexOf(source);
    if (source.length < 3 || !action || index < 0 || seen.has(source)) return [];
    seen.add(source);
    return [{ index, action }];
  }).sort((a,b) => a.index-b.index).map((item,i) => (i+1)+'. '+item.action).join('\n');
}
function normalizedFields(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) input = {};
  const fields = {};
  for (const [key, limit] of Object.entries(FIELD_LIMITS)) fields[key] = cleanText(input[key], limit);
  fields.account = dedupeAccounts(fields.account);
  fields.category = choice(input.category, CATEGORIES) || 'App Bug';
  fields.platform = choice(input.platform, REPORT_PLATFORMS);
  fields.urgency = choice(input.urgency, URGENCIES) || 'Medium';
  return { ...fields, ...derivePG(fields.account) };
}
function reportError(message, status = 400) {
  return Object.assign(new Error(message), { status });
}
function validateMedia(items, vision = false) {
  if (!Array.isArray(items) || items.length > MAX_ATTACHMENTS) {
    throw reportError('Tối đa 8 tệp mỗi báo cáo.');
  }
  const allowed = vision
    ? /^image\/(jpeg|png|gif|webp)$/
    : /^(image\/(jpeg|png|gif|webp|heic|heif)|video\/(mp4|quicktime|webm|mpeg))$/;
  let bytes = 0;
  for (const item of items) {
    if (typeof item !== 'string') throw reportError('Tệp không hợp lệ.');
    const match = /^data:([^;]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(item);
    if (!match || !allowed.test(match[1]) || match[2].length % 4 !== 0) throw reportError('Định dạng tệp không được hỗ trợ.');
    const size = Buffer.byteLength(match[2], 'base64');
    if (vision && size > 1024 * 1024) throw reportError('Ảnh phân tích quá lớn.');
    bytes += size;
    if (bytes > (vision ? MAX_VISION_BYTES : MAX_ORIGINAL_BYTES)) throw reportError('Tổng dung lượng tệp quá lớn.');
  }
  return items;
}
function rawFallback(text, attachmentCount) {
  return normalizedFields({
    summary: text ? text.split(/[.!?\n]/)[0].slice(0, 100) : 'Báo lỗi kèm tệp đính kèm',
    details: text || (attachmentCount ? 'Có tệp đính kèm. Người báo lỗi chưa cung cấp mô tả bằng chữ.' : '')
  });
}
async function previewReport(body = {}) {
  const text = cleanText(body.sourceText, 12000);
  const images = validateMedia(body.images || [], true);
  const attachmentCount = body.attachmentCount;
  if (!Number.isInteger(attachmentCount) || attachmentCount < images.length || attachmentCount > MAX_ATTACHMENTS) {
    throw reportError('Số tệp không hợp lệ.');
  }
  if (!text && !attachmentCount) throw reportError('Vui lòng mô tả lỗi hoặc thêm ảnh/video.');
  const fallback = rawFallback(text, attachmentCount);
  // No visual analysis for videos/unsupported images; originals are still submitted.
  const structuredSteps = body.stepStyle === 'structured';
  const extracted = (text || images.length) ? await require('./claude').extractReport(text, images, { structuredSteps }) : null;
  const valid = extracted && typeof extracted === 'object' && !Array.isArray(extracted) &&
    typeof extracted.summary === 'string' && extracted.summary.trim();
  const fields = valid ? normalizedFields(extracted) : fallback;
  if (!fields.summary) fields.summary = fallback.summary;
  fields.details = text; // preserve only the original text; never OCR transcription
  fields.steps = structuredSteps ? structuredReporterSteps(valid ? extracted.stepItems : [], text) : reporterOnlySteps(fields.steps, text);
  fields.email = ''; // reporter identity is never inferred from screenshots
  fields.osVersion = ''; fields.deviceModel = ''; // optional facts supplied explicitly by reporter, not inferred
  const conflicts = valid && Array.isArray(extracted.conflicts)
    ? extracted.conflicts.slice(0, 8).map(x => cleanText(x, 500)).filter(Boolean) : [];
  return {
    fields, conflicts,
    aiStatus: valid ? 'analyzed' : 'unavailable',
    analyzedImages: valid ? images.length : 0
  };
}

function allocateReportId() {
  const { randomInt } = require('crypto');
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit'
  }).format(new Date()).replace(/-/g, '');
  for (let i = 0; i < 900; i++) {
    const id = `${date}-RPT-${randomInt(100, 1000)}`;
    if (!getReport(id)) return id;
  }
  throw reportError('Hết mã báo cáo hôm nay. Vui lòng liên hệ hỗ trợ.', 503);
}
function deliveryReceipt(report) {
  return { reportId: report.reportId, saved: true, delivery: report.delivery || 'pending',
    imageCount: report.imageCount, uploadedCount: report.uploadedCount || 0 };
}
async function submitReport(body = {}) {
  const { getAllReports, updateReport } = require('./store');
  if (typeof body.requestId !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(body.requestId)) {
    throw reportError('Mã bản nháp không hợp lệ.');
  }
  // Check before any network work. Repeated clicks/retries return the same report.
  const previous = getAllReports().find(r => r.clientRequestId === body.requestId);
  if (previous) return deliveryReceipt(previous);
  const text = cleanText(body.sourceText, 12000);
  const images = validateMedia(body.images || []);
  const fields = normalizedFields(body.fields);
  if (!text && !images.length && !fields.details) throw reportError('Vui lòng mô tả lỗi hoặc thêm ảnh/video.');
  if (fields.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(fields.email)) throw reportError('Email chưa đúng định dạng.');
  const fallback = rawFallback(text, images.length);
  fields.summary ||= fallback.summary;
  fields.details ||= fallback.details;
  const reportId = allocateReportId();
  const savedImages = saveReportImages(reportId, images);
  if (savedImages.length !== images.length) throw reportError('Chưa lưu đủ tệp. Bản nháp được giữ lại, vui lòng thử lại.', 503);
  // Persist before Slack. No success acknowledgement if local persistence fails.
  const report = {
    ...fields, ...(body.stepStyle === 'structured' ? { stepStyle: 'structured' } : {}), reportId, email: fields.email || 'Not provided', issue: fields.summary,
    rawDescription: text, type: fields.category === 'Admin Request' ? 'admin' : 'bug',
    imageCount: images.length, status: 'Sending', delivery: 'pending',
    clientRequestId: body.requestId, createdAt: safeDate(),
    history: text ? [{ role: 'user', content: text }] : []
  };
  saveReport(reportId, report, true);
  let posted = null;
  try {
    posted = await postToSlack({ ...report, images, skipElaboration: body.aiStatus === 'unavailable' });
  } catch (e) { console.error('[report] Slack delivery failed:', e.name); }
  // Retain original attachments for manual recovery; never resend automatically.
  const uploadedCount = posted?.uploaded?.length || 0;
  const delivery = posted ? (uploadedCount === images.length ? 'sent' : 'partial') : 'failed';
  updateReport(reportId, {
    status: posted ? 'In Progress' : 'Slack Failed',
    delivery, uploadedCount, slackTs: posted?.ts || null, slackChannel: posted?.channel || null
  }, true);
  return deliveryReceipt(getReport(reportId));
}
module.exports.previewReport = previewReport;
module.exports.submitReport = submitReport;
