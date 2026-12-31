const fs = require('fs');
const path = require('path');

// Use DATA_DIR env var when available (Fly.io persistent volume mounted at /data)
const DATA_DIR   = process.env.DATA_DIR || __dirname;
const STORE_FILE = path.join(DATA_DIR, 'reports.json');
const IMAGES_DIR = path.join(DATA_DIR, 'images');

if (!fs.existsSync(IMAGES_DIR)) fs.mkdirSync(IMAGES_DIR, { recursive: true });

let reports = {};
try {
  if (fs.existsSync(STORE_FILE)) {
    reports = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
  }
} catch (e) {
  console.warn('Could not load reports.json:', e.message);
  reports = {};
}

function persist(strict = false) {
  const temp = STORE_FILE + '.tmp';
  try {
    fs.writeFileSync(temp, JSON.stringify(reports, null, 2), { mode: 0o600 });
    fs.renameSync(temp, STORE_FILE);
  } catch (e) {
    console.error('Failed to persist reports:', e.message);
    if (strict) throw e;
  }
}

function saveReport(reportId, data, strict = false) {
  const previous = reports[reportId];
  reports[reportId] = { ...data, reportId };
  try { persist(strict); }
  catch (e) {
    if (previous) reports[reportId] = previous;
    else delete reports[reportId];
    throw e;
  }
}

function getReport(reportId) {
  return reports[reportId] || null;
}

function updateStatus(reportId, status) {
  if (!reports[reportId]) return false;
  reports[reportId].status = status;
  reports[reportId].updatedAt = new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
  persist();
  return true;
}

// Merge arbitrary fields into an existing report (used by admin resend)
function updateReport(reportId, patch, strict = false) {
  if (!reports[reportId]) return false;
  saveReport(reportId, { ...reports[reportId], ...patch }, strict);
  return true;
}

function getAllReports() {
  return Object.values(reports).sort((a, b) =>
    (b.reportId || '').localeCompare(a.reportId || '')
  );
}

// ── Image persistence (so a failed/resent report can still include its
//    attachments — base64 is written to disk instead of into reports.json,
//    which stays small and diffable) ───────────────────────────────────────
function mimeToExt(dataUrl) {
  const match = dataUrl.match(/^data:([^;]+);base64,/);
  const extMap = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
    'video/mp4': 'mp4', 'video/quicktime': 'mov', 'video/webm': 'webm', 'video/mpeg': 'mpg'
  };
  return extMap[match ? match[1] : ''] || 'bin';
}

function saveReportImages(reportId, images) {
  if (!images || images.length === 0) return [];
  const dir = path.join(IMAGES_DIR, reportId);
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}

  const filenames = [];
  images.forEach((dataUrl, i) => {
    try {
      const ext = mimeToExt(dataUrl);
      const filename = `${i + 1}.${ext}`;
      // Store the full data URL as-is (simplest to round-trip for Slack upload)
      fs.writeFileSync(path.join(dir, filename), dataUrl, { encoding: 'utf8', mode: 0o600 });
      filenames.push(filename);
    } catch (e) {
      console.error(`Failed to persist image ${i + 1} for ${reportId}:`, e.message);
    }
  });
  return filenames;
}

function getReportImages(reportId) {
  const dir = path.join(IMAGES_DIR, reportId);
  if (!fs.existsSync(dir)) return [];
  try {
    return fs.readdirSync(dir)
      .sort()
      .map(filename => fs.readFileSync(path.join(dir, filename), 'utf8'));
  } catch (e) {
    console.error(`Failed to read persisted images for ${reportId}:`, e.message);
    return [];
  }
}

module.exports = {
  saveReport, getReport, updateStatus, updateReport, getAllReports,
  saveReportImages, getReportImages
};
