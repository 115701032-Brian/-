/* 共用常數與小工具（瀏覽器與 Node 測試共用） */
(function (root) {
  const DAYS = ['一', '二', '三', '四', '五', '六', '日'];
  const PERIODS = ['A', 'B', '1', '2', '3', '4', 'C', 'D', '5', '6', '7', '8', 'E', 'F', 'G'];
  const PERIOD_TIME = {
    A: '06:10', B: '07:10', 1: '08:10', 2: '09:10', 3: '10:10', 4: '11:10', C: '12:10',
    D: '13:10', 5: '14:10', 6: '15:10', 7: '16:10', 8: '17:10', E: '18:10', F: '19:10', G: '20:10',
  };
  const STATUS = { PASSED: '已通過', IN_PROGRESS: '修課中', FAILED: '未通過', CREDITED: '已認列抵免' };
  const STATUSES = [STATUS.PASSED, STATUS.IN_PROGRESS, STATUS.FAILED, STATUS.CREDITED];

  /** 課名正規化：全形括號轉半形、去空白，用於比對同一科目 */
  function normName(s) {
    return String(s || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
  }

  /** '四D56' → ['四D','四5','四6'] */
  function parseSlots(text) {
    const out = [];
    const re = /([一二三四五六日])([0-9A-G]+)/g;
    let m;
    while ((m = re.exec(text || ''))) for (const p of m[2]) out.push(m[1] + p);
    return out;
  }

  /** 條件 {days:[5], periods:[]} → 節次集合 */
  function slotsOf(cond) {
    const ps = cond.periods && cond.periods.length ? cond.periods : PERIODS;
    const out = [];
    for (const d of cond.days || []) for (const p of ps) out.push(DAYS[d - 1] + p);
    return out;
  }

  function semLabel(sem) {
    sem = String(sem);
    return `${sem.slice(0, -1)} 學年${sem.endsWith('1') ? '上' : '下'}學期`;
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
      { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function fmtCredits(n) {
    return Number.isInteger(n) ? String(n) : (Math.round(n * 10) / 10).toFixed(1);
  }

  /** 簡易 CSV 解析（支援雙引號欄位） */
  function parseCSV(text) {
    text = String(text || '').replace(/^﻿/, '');
    const rows = [];
    let row = [], cell = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
        else if (c === '"') q = false;
        else cell += c;
      } else if (c === '"') q = true;
      else if (c === ',') { row.push(cell); cell = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(cell); rows.push(row); row = []; cell = '';
      } else cell += c;
    }
    if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
    return rows.filter((r) => r.some((c) => c.trim() !== ''));
  }

  const Util = { DAYS, PERIODS, PERIOD_TIME, STATUS, STATUSES, normName, parseSlots, slotsOf,
    semLabel, escapeHtml, fmtCredits, parseCSV };
  root.Util = Util;
  if (typeof module !== 'undefined') module.exports = Util;
})(typeof window !== 'undefined' ? window : globalThis);
