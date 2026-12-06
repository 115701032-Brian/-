/* 匯出：上下學期 PNG 週課表、UTF-8 TXT（都取用最新編輯結果） */
(function (root) {
  const U = root.Util;
  const FONT = '"Microsoft JhengHei", "PingFang TC", "Noto Sans TC", sans-serif';
  const STATUS_TEXT = { done: '已完成', inProgress: '修課中', planned: '已規劃', pending: '規劃（待公告）', partial: '部分完成', missing: '仍缺' };

  function download(filename, content, mime) {
    const blob = content instanceof Blob ? content : new Blob([content], { type: mime });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  function stamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function wrap(ctx, text, maxW) {
    const lines = [];
    let cur = '';
    for (const ch of text) {
      if (ctx.measureText(cur + ch).width > maxW && cur) { lines.push(cur); cur = ch; } else cur += ch;
    }
    if (cur) lines.push(cur);
    return lines;
  }

  /** term：1＝上學期、2＝下學期 */
  function png(model, term) {
    const T = model.terms.find((x) => x.term === term) || model.terms[0];
    const W = 1200, pad = 30, scale = 2;
    const measure = document.createElement('canvas').getContext('2d');
    measure.font = `15px ${FONT}`;

    // 週課表格子
    const cell = {};
    for (const e of T.entries) for (const s of e.eff) (cell[s] = cell[s] || []).push(e.extra[s] ? `${e.extra[s]}` : (e.locked ? '🔒' : '') + e.sec.name);
    const used = Object.keys(cell);
    const periods = U.PERIODS.filter((p) => !['A', 'B'].includes(p) || used.some((s) => s.endsWith(p)));
    const days = U.DAYS.filter((d, i) => i < 5 || used.some((s) => s[0] === d));
    const gridW = W - pad * 2, colP = 70, colW = (gridW - colP) / days.length, rowH = 44;

    // 下方文字
    const lines = [];
    const push = (t, color = '#1f2933', bold = false) => wrap(measure, t, W - pad * 2).forEach((l) => lines.push({ t: l, color, bold }));
    if (T.estimated) push(`⚠ 預估課表：${T.estimateNote}`, '#9a6200', true);
    push(`課程清單（${T.entries.length} 門）`, '#1d4e89', true);
    for (const e of T.entries) {
      const a = e.assign && e.assign.reqId ? `｜${e.assign.reqName}` : '';
      push(`• ${e.enrolled ? '[自動灌檔] ' : e.locked ? '[鎖定] ' : ''}${e.sec.name}（${e.idText || e.sec.id}）${U.fmtCredits(e.sec.credits)} 學分｜${e.sec.time || '時間未定'}｜${e.teacher || e.sec.teacher}${a}`);
      for (const [lv, m] of e.msgs) if (lv === 'error') push(`   ⚠ ${m}`, '#b42318');
    }
    if (T.pending.length) {
      push(`待公告（未畫入週課表，${T.pending.length} 門）`, '#5b4bb7', true);
      for (const p of T.pending) {
        const ref = p.ref && !p.ref.none ? `參考 ${p.ref.sem}：${p.ref.time || '時間未定'}` : '無參考開課資料';
        push(`• ${p.name} ${U.fmtCredits(p.credits)} 學分｜${ref}`);
      }
    }
    for (const i of T.issues) push(`⚠ ${i}`, '#9a6200');

    const headH = 86;
    const gridH = T.published ? rowH * (periods.length + 1) : 50;
    const H = headH + gridH + 30 + lines.length * 24 + 50;
    const cv = document.createElement('canvas');
    cv.width = W * scale; cv.height = H * scale;
    const c = cv.getContext('2d');
    c.scale(scale, scale);
    c.fillStyle = '#fff'; c.fillRect(0, 0, W, H);
    c.textBaseline = 'middle';

    c.fillStyle = '#1d4e89';
    c.font = `bold 24px ${FONT}`;
    c.fillText(`政大智慧排課｜${T.label}（${T.name}）${T.estimated ? '｜預估' : ''}`, pad, 30);
    c.fillStyle = '#4b5563';
    c.font = `15px ${FONT}`;
    c.fillText(`${model.profile.dept}｜${model.profile.entry} 學年度入學｜大${'一二三四五'[model.profile.grade - 1]}｜共 ${U.fmtCredits(T.credits + T.pendingCredits)} 學分${T.pendingCredits ? `（含待公告 ${U.fmtCredits(T.pendingCredits)}）` : ''}｜衝堂 ${T.conflicts} 組`, pad, 62);

    let y = headH;
    if (T.published) {
      c.font = `bold 14px ${FONT}`;
      c.fillStyle = '#f3f5f8'; c.fillRect(pad, y, gridW, rowH);
      c.fillStyle = '#1f2933'; c.textAlign = 'center';
      c.fillText('節次', pad + colP / 2, y + rowH / 2);
      days.forEach((d, i) => c.fillText('週' + d, pad + colP + colW * i + colW / 2, y + rowH / 2));
      y += rowH;
      for (const p of periods) {
        c.fillStyle = '#f9fafb'; c.fillRect(pad, y, colP, rowH);
        c.fillStyle = '#1f2933'; c.font = `bold 14px ${FONT}`;
        c.fillText(p, pad + colP / 2, y + 15);
        c.font = `11px ${FONT}`; c.fillStyle = '#6b7280';
        c.fillText(U.PERIOD_TIME[p], pad + colP / 2, y + 31);
        days.forEach((d, i) => {
          const x = pad + colP + colW * i;
          const k = d + p;
          const list = cell[k] || [];
          if (T.cond.forbid.has(k)) { c.fillStyle = '#e5e7eb'; c.fillRect(x, y, colW, rowH); }
          if (list.length > 1) { c.fillStyle = '#fde2df'; c.fillRect(x, y, colW, rowH); }
          else if (list.length === 1) { c.fillStyle = '#e6eef8'; c.fillRect(x + 2, y + 2, colW - 4, rowH - 4); }
          if (list.length) {
            c.fillStyle = list.length > 1 ? '#b42318' : '#123047';
            c.font = `${list.length > 1 ? 'bold ' : ''}12px ${FONT}`;
            const text = list.length > 1 ? '衝堂：' + list.join(' / ') : list[0];
            const ls = wrap(c, text, colW - 8).slice(0, 2);
            ls.forEach((l, j) => c.fillText(l, x + colW / 2, y + rowH / 2 + (j - (ls.length - 1) / 2) * 15));
          }
        });
        y += rowH;
      }
      c.strokeStyle = '#d1d5db'; c.lineWidth = 1;
      for (let r = 0; r <= periods.length + 1; r++) { c.beginPath(); c.moveTo(pad, headH + r * rowH); c.lineTo(pad + gridW, headH + r * rowH); c.stroke(); }
      c.beginPath(); c.moveTo(pad, headH); c.lineTo(pad, y); c.stroke();
      for (let i = 0; i <= days.length; i++) { const x = pad + colP + colW * i; c.beginPath(); c.moveTo(x, headH); c.lineTo(x, y); c.stroke(); }
    } else {
      c.textAlign = 'left'; c.fillStyle = '#5b4bb7'; c.font = `bold 16px ${FONT}`;
      c.fillText('本學期開課資料待公告：只列建議修課清單，不畫入週課表。', pad, y + 25);
      y += 50;
    }
    c.textAlign = 'left';
    y += 30;
    for (const l of lines) {
      c.fillStyle = l.color; c.font = `${l.bold ? 'bold ' : ''}15px ${FONT}`;
      c.fillText(l.t, pad, y);
      y += 24;
    }
    c.fillStyle = '#9ca3af'; c.font = `12px ${FONT}`;
    c.fillText(`產生時間 ${stamp()}｜開課資料：${model.source.courses}（更新 ${model.source.updated}）`, pad, H - 22);
    cv.toBlob((blob) => download(`課表_${T.label}.png`, blob, 'image/png'), 'image/png');
    return cv;
  }

  function txt(model) {
    const L = [];
    const fc = U.fmtCredits;
    L.push('政大智慧排課系統　匯出報告');
    L.push(`產生時間：${stamp()}`);
    L.push(`系所：${model.profile.dept}｜入學年度：${model.profile.entry}｜年級：大${'一二三四五'[model.profile.grade - 1]}｜規劃學年：${model.profile.year}${model.profile.scope ? `（${model.profile.scope}）` : ''}`);
    L.push(`開課資料：${model.source.courses}（更新 ${model.source.updated}）`);
    L.push(model.rule ? `畢業規則：${model.rule.source.title}（${model.rule.coverage === 'full' ? '已核對' : '部分規則'}）${model.rule.source.url}` : '畢業規則：此系所／入學年度尚無可核對的畢業規則');
    if (model.sampleLoaded) L.push('※ 修課紀錄為模擬資料');
    L.push('');
    for (const T of model.terms) {
      L.push(`==== ${T.name}：${T.label}　共 ${fc(T.credits + T.pendingCredits)} 學分${T.pendingCredits ? `（含待公告 ${fc(T.pendingCredits)}）` : ''}｜衝堂 ${T.conflicts} 組 ====`);
      if (T.estimated) L.push(`（預估課表：${T.estimateNote}）`);
      else if (!T.published) L.push('（本學期開課資料待公告）');
      if (!T.entries.length && !T.pending.length) L.push('（尚未排入課程）');
      for (const e of T.entries) {
        const s = e.sec;
        L.push(`- ${s.name}｜${e.idText || s.id}｜${fc(s.credits)} 學分｜${s.time || '時間未定'}｜${e.teacher || s.teacher}｜${s.unit}${e.enrolled ? '｜自動灌檔' : e.locked ? '｜已鎖定' : ''}`);
        if (e.enrolled) L.push(`    灌檔：${e.reason}`);
        if (e.assign) L.push(`    計入：${e.assign.reqName || '—'}${e.assign.basis ? `（${e.assign.basis}）` : ''}`);
        for (const [lv, m] of e.msgs) if (lv !== 'info') L.push(`    ${lv === 'error' ? '⚠ 衝突' : '△ 待確認'}：${m}`);
      }
      for (const p of T.pending) {
        const ref = p.ref && !p.ref.none ? `參考 ${p.ref.sem} ${p.ref.time || ''}` : '無參考開課資料';
        L.push(`- [待公告] ${p.name}｜${fc(p.credits)} 學分｜${ref}${p.assign && p.assign.reqName ? `｜計入：${p.assign.reqName}` : ''}`);
      }
      for (const i of T.issues) L.push(`  ⚠ ${i}`);
      L.push('');
    }
    const a = model.audit;
    L.push('==== 畢業進度 ====');
    L.push(`已完成 ${fc(a.credits.done)}、修課中 ${fc(a.credits.inProgress)}、本學年規劃 ${fc(a.credits.planned)} 學分`);
    if (model.rule) {
      L.push(`最低畢業學分 ${a.credits.total}：依規劃修畢後預計 ${fc(a.credits.projected)}，仍缺 ${fc(Math.max(0, a.credits.total - a.credits.projected))}`);
      L.push(`專業必修 ${a.required.total}：已完成 ${fc(a.required.done)}、修課中 ${fc(a.required.inProgress)}、規劃 ${fc(a.required.planned)}`);
      for (const x of a.reqs) L.push(`  [${STATUS_TEXT[x.status]}] ${x.req.name} ${x.req.credits} 學分${x.remaining > 0 ? `（規劃後仍缺 ${fc(x.remaining)}）` : ''}`);
    }
    L.push('');
    L.push('==== 未排入課程及原因 ====');
    const lr = model.lastRun;
    if (!lr) L.push('（尚未執行自動排課）');
    else if (lr.lockConflicts) L.push('上次排課因鎖定課程彼此衝突而未執行');
    else {
      if (!lr.unscheduled.length) L.push('無');
      for (const u of lr.unscheduled) L.push(`- ${u.label}：${u.reasons.join('；')}`);
      for (const g of lr.creditGaps) L.push(`- 學分：${g}`);
    }
    L.push('');
    L.push('==== 已確認的排課條件 ====');
    L.push(...(model.conditions.length ? model.conditions.map((c) => '- ' + c) : ['（無）']));
    L.push('');
    L.push('==== 待確認事項 ====');
    L.push(...(model.todo.length ? [...new Set(model.todo)].map((t) => '- ' + t) : ['（無）']));
    L.push('');
    const text = L.join('\r\n');
    download(`排課結果_${model.profile.year}學年.txt`, text, 'text/plain;charset=utf-8');
    return text;
  }

  root.Exporter = { png, txt, download };
})(window);
