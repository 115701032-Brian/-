/* 排課核心：選課資格、先修、衝堂分析，以及有搜尋上限的回溯排課（純函式，無 DOM） */
(function (root) {
  const U = root.Util || require('./util.js');
  const A = root.Audit || require('./audit.js');
  const N = root.Nccu || require('./nccu.js');
  const { STATUS, normName, slotsOf } = U;
  const GRADE_CH = '一二三四五六';

  function matchesSearchFilters(sec, filters = {}, effective = sec.slots || [], units = {}) {
    const types = Array.isArray(filters.types) ? filters.types : [];
    if (types.length) {
      const unit = String(sec.unit || '');
      const unitInfo = units && units[unit];
      const group = String((unitInfo && unitInfo.group) || '');
      const labels = N.courseTypeLabels(sec, units);
      const gened = /^2S/i.test(unit) || Boolean(N.genedUnitCategory(sec, units) || N.genedDomain(sec, units) || sec.kind === '通識');
      const matchesType = (type) => {
        if (type === '整開') return group === '整開';
        if (type === '通識') return gened;
        if (type === '體育') return unit.startsWith('6S') || group === '體育' || N.termCategory(sec) === '體育必修';
        if (type === '國防') return group.includes('國防') || group.includes('軍訓') || /國防|軍訓/.test(String(sec.name || ''));
        if (type === '需求') return filters.required === true;
        return labels.includes(type);
      };
      if (!types.some(matchesType)) return false;
    }
    const slots = Array.isArray(filters.slots) ? filters.slots : [];
    if (slots.length) return effective.some((slot) => slots.includes(slot));
    const days = Array.isArray(filters.days) ? filters.days : filters.day ? [filters.day] : [];
    const periods = Array.isArray(filters.periods) ? filters.periods : filters.period ? [filters.period] : [];
    if (days.length && periods.length) {
      return effective.some((slot) => days.includes(slot[0]) && periods.includes(slot.slice(1)));
    }
    if (days.length) return effective.some((slot) => days.includes(slot[0]));
    if (periods.length) return effective.some((slot) => periods.includes(slot.slice(1)));
    return true;
  }

  // ---------- 資料目錄 ----------

  function noteTaFacts(note) {
    const text = String(note || '').normalize('NFKC');
    const labRe = /(?:^|[^A-Za-z])TA(?![A-Za-z])|實習|討論/i;
    if (!labRe.test(text)) return null;
    const slots = [];
    const re = /(?:星期|週|周)?\s*[（(]?\s*([一二三四五六日])\s*[）)]?\s*[、,，]?\s*(?:第\s*)?([0-9A-G](?:\s*[、,，/和及與或&]?\s*[0-9A-G])*)/gi;
    for (const segment of text.split(/[。；;!?！？\r\n]+/)) {
      if (!labRe.test(segment)) continue;
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(segment))) {
        for (const period of m[2].toUpperCase().replace(/[^0-9A-G]/g, '')) slots.push(m[1] + period);
      }
    }
    const facts = { ta_slots: [...new Set(slots)] };
    if (!facts.ta_slots.length) facts.ta_unknown = true;
    return facts;
  }

  /** 把某學期的班次陣列整理成可查詢的結構 */
  function indexSemester(sem, sections, published = true) {
    const byId = {}, byCode = {}, byUnitName = {};
    for (const s of sections) {
      const noteFacts = noteTaFacts(s.note);
      if (noteFacts) {
        const facts = s.facts || {};
        const taSlots = [...new Set([...(facts.ta_slots || []), ...noteFacts.ta_slots])];
        s.facts = { ...facts };
        if (taSlots.length) {
          s.facts.ta_slots = taSlots;
          delete s.facts.ta_unknown;
        } else if (!facts.ta_slots || !facts.ta_slots.length) s.facts.ta_unknown = true;
      }
      byId[s.id] = s;
      (byCode[s.code] = byCode[s.code] || []).push(s);
      const k = s.unit + '|' + normName(s.name);
      (byUnitName[k] = byUnitName[k] || []).push(s);
    }
    return { sem, published, sections, byId, byCode, byUnitName };
  }

  /** 從各系開課對象推出系所簡稱（風管一 → 風管） */
  function deriveShortNames(semDatas) {
    const counts = {};
    for (const sd of semDatas) {
      for (const s of sd.sections) {
        if (!/^[A-Z0-9]{3}$/i.test(s.unit) || s.code.slice(0, 3) !== s.unit) continue;
        const m = /^([^\s一二三四五六]{1,4}?)[一二三四五六]/.exec(s.target || '');
        if (!m) continue;
        const c = (counts[s.unit] = counts[s.unit] || {});
        c[m[1]] = (c[m[1]] || 0) + 1;
      }
    }
    const out = {};
    for (const [u, c] of Object.entries(counts)) out[u] = Object.entries(c).sort((a, b) => b[1] - a[1])[0][0];
    return out;
  }

  /** 實習課（同單位、名為「課名＋實習」、0 學分） */
  function companionOf(sec, semData) {
    if (sec._companion !== undefined) return sec._companion;
    const list = semData ? semData.byUnitName[sec.unit + '|' + normName(sec.name + '實習')] : null;
    sec._companion = list && list.length ? list.find((x) => x.credits === 0) || null : null;
    return sec._companion;
  }

  /** 需要到場的所有節次：正課＋備註寫明的實習課＋同名實習班 */
  function effectiveSlots(sec, semData) {
    if (sec._eff) return sec._eff;
    const set = new Set(sec.slots || []);
    const extra = {};
    for (const s of (sec.facts && sec.facts.ta_slots) || []) { if (!set.has(s)) extra[s] = sec.name + ' 實習'; set.add(s); }
    const comp = companionOf(sec, semData);
    if (comp) for (const s of comp.slots) { if (!set.has(s)) extra[s] = comp.name; set.add(s); }
    sec._eff = [...set];
    sec._extra = extra;
    return sec._eff;
  }

  // ---------- 選課資格 ----------

  function isDeptUnit(unit, units) {
    const u = units && units[unit];
    return !!(u && /學院/.test(u.group || ''));
  }

  function eligibility(sec, profile, units) {
    const reasons = [];
    let level = 'ok';
    const warn = (r) => { reasons.push(r); if (level === 'ok') level = 'warn'; };
    const block = (r) => { reasons.push(r); level = 'blocked'; };
    const facts = sec.facts || {};
    const restr = facts.restriction || '';
    const grade = profile.grade || 1;
    const programs = [{ dept: profile.dept, short: profile.short }, ...(profile.additionalPrograms || [])];
    const deptShorts = programs.map((p) => p.short).filter(Boolean);

    if (N.isGraduateOnly(sec)) {
      if (grade <= 2) block(`學士班一、二年級不得選修研究所開設的科目（開課學制：${sec.level}）`);
      else warn(`開課學制為「${sec.level}」`);
    }
    const mg = /限大([一二三四])以上/.exec(restr + sec.note);
    if (mg && grade < GRADE_CH.indexOf(mg[1]) + 1) block(`限大${mg[1]}以上修習（目前大${GRADE_CH[grade - 1]}）`);
    if (/限本系/.test(restr) && !programs.some((p) => p.dept === sec.unit || (sec.alsoUnits || []).includes(p.dept))) {
      block('限本系學生修習');
    }
    const other = restr.split('；').filter((r) => r && !/限大[一二三四]以上|限本系/.test(r) &&
      !deptShorts.some((short) => r.includes(short)));
    if (other.length) warn(`修課限制：${other.join('；')}`);

    if (isDeptUnit(sec.unit, units) && sec.target && profile.short) {
      const t = sec.target;
      const targetProgram = programs.find((p) => p.short && t.includes(p.short));
      if (targetProgram) {
        const g = GRADE_CH[grade - 1];
        if (!new RegExp(targetProgram.short + '[' + GRADE_CH + ']').test(t) || t.includes(targetProgram.short + g)) {
          // 沒寫年級或包含本年級 → 符合
        } else warn(`開課對象為「${t}」，非本年級`);
      } else if (!/選修|全校|各系|不限/.test(t)) {
        warn(`開課對象為「${t}」，非本系（可能需加簽）`);
      }
    }
    if (facts.no_add) reasons.push('備註：不開放加簽');
    for (const x of N.settingLimits(sec, { ...profile, additionalDepts: programs.slice(1).map((p) => p.dept) }, units)) {
      if (x.level === 'blocked') block(x.text);
      else reasons.push(x.text);
    }
    const priorityText = [sec.note, sec.remark, sec.remarks, sec.notes, facts.priority].filter(Boolean).join('；').normalize('NFKC');
    const priorityShorts = [profile.short, ...(profile.priorityShorts || [])].filter(Boolean);
    const mine = priorityText.split(/[。；;，,\r\n]+/).some((clause) => {
      if (/外系\s*(?:優先|灌檔|限)|限\s*外系/.test(clause)) return false;
      const local = clause.includes('本系') || priorityShorts.some((short) => clause.includes(short));
      return local && /優先|灌檔|限|雙主修/.test(clause) && !/本系\s*(?:不|非)\s*(?:優先|灌檔|限)/.test(clause);
    });
    return { level, reasons, priorityMine: !!mine, priority: priorityText };
  }

  // ---------- 條件 ----------

  function termConditions(conditions, term, settings) {
    const hard = (conditions && conditions.hard) || [];
    const prefs = (conditions && conditions.prefs) || [];
    const applies = (c) => !c.semester || c.semester === 'all' || c.semester === String(term);
    const forbid = new Map();
    let min = settings.minCredits, max = settings.maxCredits;
    let hardMin = null, hardCompact = false;
    const include = [], exclude = [];
    for (const c of hard.filter(applies)) {
      if (c.type === 'forbid_time' || c.type === 'avoid_time') for (const s of slotsOf(c)) forbid.set(s, c.text);
      if (c.type === 'credit_range') {
        if (c.min != null) { min = c.min; hardMin = c.min; }
        if (c.max != null) max = c.max;
      }
      if (c.type === 'target_credits') { min = c.value; max = c.value; hardMin = c.value; }
      if (c.type === 'must_include' || c.type === 'prefer_keyword') include.push(c.keyword);
      if (c.type === 'must_exclude' || c.type === 'avoid_keyword') exclude.push(c.keyword);
      if (c.type === 'compact') hardCompact = true;
    }
    const avoid = new Map();
    let target = settings.targetCredits || null, compact = 0;
    const preferKw = [], avoidKw = [];
    let softMin = null, softMax = null;
    for (const c of prefs.filter(applies)) {
      if (c.type === 'forbid_time' || c.type === 'avoid_time') for (const s of slotsOf(c)) avoid.set(s, Math.max(avoid.get(s) || 0, c.weight || 3));
      if (c.type === 'credit_range') { softMin = c.min; softMax = c.max; }
      if (c.type === 'target_credits') target = c.value;
      if (c.type === 'compact') compact = c.weight || 2;
      if (c.type === 'must_include' || c.type === 'prefer_keyword') preferKw.push({ kw: c.keyword, weight: c.weight || 3 });
      if (c.type === 'must_exclude' || c.type === 'avoid_keyword') avoidKw.push({ kw: c.keyword, weight: c.weight || 3 });
    }
    return { forbid, min, max, hardMin, hardCompact, include, exclude, avoid, target, compact,
      softMin, softMax, preferKw, avoidKw };
  }

  // ---------- 先修 ----------

  /**
   * 依修課紀錄算出各必修條件的完成程度。
   * 全學年課程另外分開記上、下學期（reqId#1、reqId#2，依科目代碼第 9 碼）。
   */
  function recordProgress(rule, records) {
    const prog = {};
    if (!rule) return prog;
    for (const req of rule.requirements) {
      prog[req.id] = { done: 0, ip: 0, courseKeys: new Set(), groups: new Set() };
      if (req.semesters > 1) for (let k = 1; k <= req.semesters; k++) prog[req.id + '#' + k] = { done: 0, ip: 0 };
    }
    for (const r of records) {
      if (r.status === STATUS.FAILED) continue;
      const m = A.matchRequirement(rule, r);
      if (!m || !m.req) continue;
      const c = Number(r.credits) || 0;
      if (m.req.minorKind === 'group') {
        prog[m.req.id].courseKeys.add(N.code6(r.code) || normName(r.name));
        const group = A.groupForItem(m.req, r);
        if (group) prog[m.req.id].groups.add(group);
      }
      const add = (p) => { if (r.status === STATUS.IN_PROGRESS) p.ip += c; else p.done += c; };
      if (m.req.semesters > 1) {
        // 整學年記成一筆（學分≥全學年）→ 每個學期都算；否則只算科目代碼第 9 碼那個學期
        if (c >= m.req.credits - 1e-9) for (let k = 1; k <= m.req.semesters; k++) add(prog[m.req.id + '#' + k]);
        else { const half = prog[m.req.id + '#' + N.recPart(r)]; if (half) add(half); }
      } else add(prog[m.req.id]);
    }
    // 全學年課程：每學期最多採計一學期的學分（同一學期重複輸入不能抵另一學期），總數＝兩學期加總
    for (const req of rule.requirements) {
      if (!(req.semesters > 1)) continue;
      const per = req.credits / req.semesters;
      const tot = prog[req.id];
      for (let k = 1; k <= req.semesters; k++) {
        const h = prog[req.id + '#' + k];
        h.done = Math.min(per, h.done);
        h.ip = Math.min(per - h.done, h.ip);
        tot.done += h.done; tot.ip += h.ip;
      }
    }
    return prog;
  }

  /**
   * 檢查某班次在 term 學期的先修狀態。
   * plannedReq(reqId) → 規劃中的學期集合
   */
  function prereqCheck(rule, sec, term, prog, plannedReq) {
    const out = [];
    if (!rule || rule.coverage === 'partial') return out;
    const m = A.matchRequirement(rule, sec);
    if (!m || !m.req) return out;
    const req = m.req;
    const byId = Object.fromEntries(rule.requirements.map((r) => [r.id, r]));
    const checkOne = (pid, label, needCredits) => {
      const p = prog[pid] || { done: 0, ip: 0 };
      const need = needCredits != null ? needCredits : byId[pid].credits;
      const terms = plannedReq(pid);
      if (p.done >= need - 1e-9) return;
      if (p.done + p.ip >= need - 1e-9) {
        out.push({ level: 'assume', text: `以修課中的「${label}」本學期通過為前提` });
      } else if (term === 2 && terms.has(1)) {
        out.push({ level: 'assume', text: `以上學期「${label}」通過為前提` });
      } else if (terms.has(term)) {
        out.push({ level: 'error', text: `先修課「${label}」排在同一學期，不符先修順序` });
      } else {
        out.push({ level: 'error', text: `尚未修過先修課「${label}」` });
      }
    };
    for (const pid of req.prereq || []) if (byId[pid]) checkOne(pid, byId[pid].name);
    return out;
  }

  // ---------- 備註中的擋修／先修 ----------

  const known = { key: '', names: null, memo: null };
  /** 「開課資料裡有沒有這門課」查詢（認不出的備註文字不檢查） */
  function nameKnownFn(catalog) {
    const sems = Object.values((catalog && catalog.sems) || {}).filter((sd) => sd && sd.published);
    const key = sems.map((sd) => sd.sem + ':' + sd.sections.length).join(',');
    if (known.key !== key) {
      known.key = key;
      known.names = [...new Set(sems.flatMap((sd) => sd.sections.map((s) => normName(s.name))))];
      known.memo = new Map();
    }
    return (n) => {
      const k = normName(n);
      if (!known.memo.has(k)) known.memo.set(k, !!k && known.names.some((x) => x.startsWith(k)));
      return known.memo.get(k);
    };
  }

  /**
   * 備註擋修／先修的檢查結果 → 畫面訊息 [{level, text, hard, missing}]
   * 依據：beforeSem 以前的修課紀錄（修課中＝以通過為前提），加上 earlierSecs（例如同學年上學期課表）
   */
  function notePrereqIssues(sec, catalog, records, beforeSem, earlierSecs) {
    const ev = [], all = [];
    for (const r of records || []) {
      if (Number(r.sem) >= Number(beforeSem)) continue;
      const failed = r.status === STATUS.FAILED, ip = r.status === STATUS.IN_PROGRESS;
      all.push({ name: r.name, part: N.recPart(r), credits: r.credits, sure: !failed && !ip, failed, inProgress: ip });
      if (!failed) ev.push({ name: r.name, part: N.recPart(r), credits: r.credits, sure: !ip });
    }
    for (const s of earlierSecs || []) {
      ev.push({ name: s.name, part: N.secPart(s), credits: s.credits, sure: false });
      all.push({ name: s.name, part: N.secPart(s), credits: s.credits, sure: false, planned: true });
    }
    const out = [];
    // 選課系統的先修科目設定（真正會擋的設定，以這個為準）
    const sys = N.checkSysPrereqs(sec, all);
    if (sys && sys.state === 'missing') {
      out.push({ level: 'error', hard: true, sys: true, missing: sys.missing,
        text: `擋修（選課系統先修設定）：要先修 ${sys.missing.join('、')}，你的修課紀錄沒有，初選會被擋下（可列印「被擋修科目允許修習申請單」請老師同意）` });
    } else if (sys) {
      out.push({ level: 'assume', hard: true, sys: true, text: `先修設定「${sys.text}」：以修課中／上學期排入的課通過為前提` });
    }
    for (const x of N.checkNotePrereqs(sec, nameKnownFn(catalog), ev)) {
      if (sec.pre && sec.pre.all && x.hard) continue; // 已有選課系統的正式設定，備註的擋修不重複判斷
      const miss = x.missing.join('、');
      if (x.hard && x.state === 'missing') {
        out.push({ level: 'error', hard: true, missing: x.missing,
          text: `擋修：備註「${x.text}」，你還沒修過 ${miss}，選課系統會擋下（要先修，或向開課單位申請）` });
      } else if (x.hard) {
        out.push({ level: 'assume', hard: true, text: `擋修：備註「${x.text}」，以修課中／上學期排入的課通過為前提` });
      } else if (x.state === 'missing') {
        out.push({ level: 'assume', hard: false, missing: x.missing,
          text: `備註寫「${x.text}」，你的修課紀錄沒有 ${miss}；老師可能不同意修課，請先確認` });
      }
    }
    return out;
  }

  /** 建立「某必修規劃在哪些學期」查詢函式，含全學年上學期 */
  function plannedReqLookup(rule, plan, catalog, semCodes) {
    const map = {};
    if (!rule) return () => new Set();
    for (const term of [1, 2]) {
      for (const e of plan[term] || []) {
        const sec = e.pending ? e : (catalog.sems[semCodes[term]] || { byId: {} }).byId[e.id];
        if (!sec) continue;
        const m = A.matchRequirement(rule, sec);
        if (!m || !m.req) continue;
        (map[m.req.id] = map[m.req.id] || new Set()).add(term);
        if (m.req.semesters > 1 && sec.part !== '2') (map[m.req.id + '#1'] = map[m.req.id + '#1'] || new Set()).add(term);
      }
    }
    return (id) => map[id] || new Set();
  }

  function progressWithHalf(rule, prog) {
    // 全學年課程的上下學期完成度已在 recordProgress 依第 9 碼分開計算（整學年一筆的紀錄兩學期都算）
    return { ...prog };
  }

  // ---------- 分析目前課表 ----------

  function analyze(ctx) {
    const { catalog, plan, semCodes, profile, units, rule, records, conditions, settings } = ctx;
    const prog = progressWithHalf(rule, recordProgress(rule, records));
    const plannedReq = plannedReqLookup(rule, plan, catalog, semCodes);
    const realCodes = ctx.realSemCodes || semCodes;
    const limits = N.creditLimits(profile.grade, profile.extra);
    const passedOrIp = (records || []).filter((r) => r.status !== STATUS.FAILED);
    const sd1 = catalog.sems[semCodes[1]];
    const term1Secs = (plan[1] || []).filter((e) => !e.pending).map((e) => sd1 && sd1.byId[e.id]).filter(Boolean);
    const result = {};
    for (const term of [1, 2]) {
      const sd = catalog.sems[semCodes[term]];
      const cond = termConditions(conditions, term, settings);
      const r = { credits: 0, pendingCredits: 0, slotMap: {}, conflicts: [], forbidden: [], duplicates: [],
        prereq: {}, elig: {}, issues: [], published: !!(sd && sd.published), entries: [],
        repeats: {}, nameDups: [], catOver: [], notes: [], limits };
      const codes = {}, names = {}, cats = {};
      for (const e of plan[term] || []) {
        if (e.pending) { r.pendingCredits += e.credits || 0; r.entries.push({ entry: e, pending: true }); continue; }
        const sec = sd && sd.byId[e.id];
        if (!sec) { r.issues.push(`找不到班次 ${e.id}`); continue; }
        r.entries.push({ entry: e, sec });
        r.credits += sec.credits;
        for (const s of effectiveSlots(sec, sd)) (r.slotMap[s] = r.slotMap[s] || []).push(sec.id);
        (codes[sec.code] = codes[sec.code] || []).push(sec.id);
        (names[normName(sec.name)] = names[normName(sec.name)] || []).push(sec.id);
        const cat = N.termCategory(sec);
        if (cat) (cats[cat] = cats[cat] || []).push(sec.id);
        const fs = effectiveSlots(sec, sd).filter((s) => cond.forbid.has(s));
        if (fs.length) r.forbidden.push({ id: sec.id, slots: fs, text: cond.forbid.get(fs[0]) });
        r.elig[sec.id] = eligibility(sec, profile, units);
        const pq = prereqCheck(rule, sec, term, prog, plannedReq);
        // 上學期未修時仍允許排全學年課程下學期，但提醒學生確認選課限制。
        if (sec.smt === '全學年科目' && N.secPart(sec) === '2') {
          const st = N.fullYearPart1Status(sec, records, term === 2 ? term1Secs : []);
          if (st === 'failed') pq.push({ level: 'error', text: '全學年課程上學期不及格，下學期可能受限；請確認選課限制' });
          else if (st === 'none') pq.push({ level: 'warn', text: '全學年課程上學期未修；本系統仍允許排入下學期，請自行確認選課限制' });
          else if (st === 'planned') pq.push({ level: 'assume', text: `以上學期「${sec.name}（上）」通過為前提` });
          else if (st === 'inProgress') pq.push({ level: 'assume', text: `以修課中的「${sec.name}（上）」通過為前提` });
        }
        // 開課備註寫的擋修／先修（例如「擋修初會(一)、初會(二)」）
        for (const x of notePrereqIssues(sec, catalog, records, realCodes[term], term === 2 ? term1Secs : [])) pq.push(x);
        if (pq.length) r.prereq[sec.id] = pq;
        // 歷年重複修習：以前學期已修過（或正在修）的同名、同學期別課程
        const checkRep = sec.credits > 0 && N.termCategory(sec) !== '體育必修';
        const rep = checkRep && passedOrIp.find((x) => Number(x.sem) < Number(realCodes[term]) && N.isRepeat(sec, x));
        const twin = checkRep && !rep && term === 2 &&
          term1Secs.find((s) => s.credits > 0 && N.isRepeat(sec, { name: s.name, code: s.id }));
        if (rep) {
          r.repeats[sec.id] = `重複修習：你${rep.status === STATUS.IN_PROGRESS ? '正在修' : '已修過'} ${rep.sem}「${rep.name}」${rep.code ? `（${rep.code}）` : ''}，` +
            '同名且科目代碼第 9 碼相同，不計學分，未經系所認定允許會在加簽暨退課後被刪除';
        } else if (twin) {
          r.repeats[sec.id] = `重複修習：上學期課表已排「${twin.name}」（${twin.id}），同名且科目代碼第 9 碼相同，兩學期只能修一次，重複的不計學分`;
        }
      }
      // 當學期重複修習：同名但不同科目代碼（同科目代碼的重複另由 duplicates 處理）
      for (const ids of Object.values(names)) {
        if (ids.length > 1 && new Set(ids.map((id) => sd.byId[id].code)).size > 1) r.nameDups.push({ name: sd.byId[ids[0]].name, ids });
      }
      // 科目衝堂：體育必修、中文通識、外文通識、書院通識每學期各限 1 門
      for (const [cat, ids] of Object.entries(cats)) if (N.ONE_PER_TERM.includes(cat) && ids.length > 1) r.catOver.push({ cat, ids });
      const genCount = (cats['一般通識'] || []).length + (cats['書院通識'] || []).length;
      if (genCount > 3) r.notes.push(`一般通識＋書院通識共 ${genCount} 門：初選分發合計以 3 科為限，第 4 門起要在加退選階段再選`);
      const pairs = {};
      for (const [slot, ids] of Object.entries(r.slotMap)) {
        if (ids.length < 2) continue;
        for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
          const k = ids[i] + '|' + ids[j];
          (pairs[k] = pairs[k] || { ids: [ids[i], ids[j]], slots: [] }).slots.push(slot);
        }
      }
      r.conflicts = Object.values(pairs);
      r.duplicates = Object.entries(codes).filter(([, ids]) => ids.length > 1).map(([code, ids]) => ({ code, ids }));
      const total = r.credits + r.pendingCredits;
      if (total > limits.max) r.issues.push(`學分 ${total} 超過學則上限 ${limits.max}（需在期限內申請超修）`);
      else if (cond.max != null && total > cond.max) r.issues.push(`學分 ${total} 超過上限 ${cond.max}`);
      if (total < limits.min) r.issues.push(`學分 ${total} 低於學則下限 ${limits.min}（需在期限內申請減修）`);
      else if (cond.min != null && total < cond.min) r.issues.push(`學分 ${total} 未達下限 ${cond.min}`);
      result[term] = r;
    }
    return result;
  }

  // ---------- 自動排課（回溯搜尋） ----------

  function autoSchedule(ctx) {
    const { catalog, plan, semCodes, profile, units, rule, records, conditions, settings } = ctx;
    const nodeLimit = settings.nodeLimit || 30000;
    const diversify = settings.diversify || {}; // 班次 id → 前面方案用過幾次
    const divWeight = settings.diversifyWeight || 14;
    // 排課範圍外的學期不動，課程只用來判斷先修、灌檔與重複
    const active = new Set((ctx.activeTerms || [1, 2]).map(Number));
    const terms = [1, 2].filter((t) => active.has(t));
    const TERM_TEXT = { 1: '上學期', 2: '下學期' };
    const realCodes = ctx.realSemCodes || semCodes;
    const lab = (t) => (ctx.termLabels && ctx.termLabels[t]) || U.semLabel(semCodes[t]);
    const sds = { 1: catalog.sems[semCodes[1]], 2: catalog.sems[semCodes[2]] };
    const pub = { 1: !!(sds[1] && sds[1].published), 2: !!(sds[2] && sds[2].published) };
    const conds = { 1: termConditions(conditions, 1, settings), 2: termConditions(conditions, 2, settings) };
    const prog = progressWithHalf(rule, recordProgress(rule, records));

    // 1) 鎖定班次；不在範圍的學期的課 = fixed
    const locked = { 1: [], 2: [] };
    const fixed = { 1: [], 2: [] };
    for (const t of [1, 2]) {
      for (const e of plan[t] || []) {
        if (e.pending) continue;
        const sec = sds[t] && sds[t].byId[e.id];
        if (!sec) continue;
        if (!active.has(t)) fixed[t].push(sec);
        else if (e.origin === 'auto-enroll') continue; // 灌檔的課每次依規定重新推導
        else if (e.locked) locked[t].push(sec);
      }
    }
    /** 這門課是否已在該學期的修課紀錄中（避免與課表重複計算） */
    const inRecords = (t, sec) => (records || []).some((r) => r.status !== STATUS.FAILED && String(r.sem) === String(realCodes[t]) &&
      ((r.code && String(r.code).slice(0, 6) === sec.code) || normName(r.name) === normName(sec.name)));

    // 重複修習（選課 Q&A）：以前已修過或正在修、名稱相同且科目代碼第 9 碼相同的課不再排入
    const takenList = (records || []).filter((r) => r.status !== STATUS.FAILED)
      .map((r) => ({ name: r.name, code: r.code, sem: r.sem, status: r.status, part: r.part }));
    for (const t of [1, 2]) for (const s of fixed[t]) takenList.push({ name: s.name, code: s.id, sem: realCodes[t], status: STATUS.IN_PROGRESS });
    const repeatOf = (sec) => takenList.find((r) => N.isRepeat(sec, r));

    const autoEnroll = [];
    const enrollMissing = [];
    // 使用者移除的灌檔課，以「實際學期:科目代號」記錄（1142 移除的課不影響 1152，即使 1152 用 1142 的資料預估）
    const declined = new Set(ctx.declinedEnroll || []);
    const isDeclined = (t, code) => declined.has(`${realCodes[t]}:${code}`);
    const est = ctx.estimated || {};
    const clashWithLocked = (t, s) => {
      const eff = effectiveSlots(s, sds[t]);
      return locked[t].find((o) => o.code === s.code || normName(o.name) === normName(s.name) ||
        effectiveSlots(o, sds[t]).some((x) => eff.includes(x)));
    };
    const condBlock = (t, s) => (conds[t].exclude.some((k) => s.name.includes(k)) ? '你設定了不修這門課'
      : effectiveSlots(s, sds[t]).some((x) => conds[t].forbid.has(x)) ? '落在你的禁排時段' : '');
    const slotKey = (t, s) => effectiveSlots(s, sds[t]).slice().sort().join(',');

    // 必修灌檔（選課須知）：開課對象是本系本年級的「必修灌檔」課程，學校在初選前自動加入，不檢查衝堂
    const guanTerm = (t) => {
      if (!active.has(t) || !pub[t]) return;
      const tail = est[t] ? '（依去年同學期資料推估，公告後請確認）' : '';
      const groups = N.guanDangFor(sds[t], profile);
      // 0 學分的實習課（例如「微積分實習」）跟正課一起灌檔，時段已併入正課，不另外列
      const labs = new Set();
      for (const s of [...locked[t], ...groups.map((g) => g.sections[0])]) { const c = companionOf(s, sds[t]); if (c) labs.add(c.id); }
      for (const g of groups) {
        const s = g.sections[0];
        if (N.secPart(s) === '2' || locked[t].some((x) => x.code === g.code)) continue; // 全學年下學期由上學期灌檔處理
        if (g.sections.every((x) => labs.has(x.id))) continue;
        if (g.track) {
          enrollMissing.push(`「${g.name}」只灌檔給「${s.target}」（分組必修）；系統不知道你是哪一組，若是該組學校會自動加入${lab(t)}，這裡照一般方式排課`);
          continue;
        }
        const rep = repeatOf(s);
        if (rep) {
          enrollMissing.push(`「${g.name}」是本系必修灌檔，但你${rep.status === STATUS.IN_PROGRESS ? '正在修' : '已修過'}同名課程（${rep.sem}），` +
            '屬重複修習，學校會在加簽暨退課後刪除，這裡不排入');
          continue;
        }
        // 另一學期課表已排同名、同學期別的課 → 灌檔進來會變成重複修習
        const twin = s.credits > 0 && locked[3 - t].find((x) => x.credits > 0 && N.isRepeat(s, { name: x.name, code: x.id }));
        if (twin) {
          enrollMissing.push(`「${g.name}」是本系必修灌檔，學校會自動加入${lab(t)}，但${TERM_TEXT[3 - t]}課表已排同名課程「${twin.name}」（${twin.id}），` +
            '兩門都修屬重複修習（不計學分）；這裡不排入，請擇一保留');
          continue;
        }
        // 多個班次（甲乙班）：時段都相同就先佔住時段、班次標「由學校分配」；時段不同才無法預知
        const sameTime = g.sections.length > 1 && new Set(g.sections.map((x) => slotKey(t, x))).size === 1;
        if (g.sections.length > 1 && !sameTime) {
          enrollMissing.push(`「${g.name}」是必修灌檔，學校會從 ${g.sections.map((x) => `${x.id}（${x.time || '未定'}）`).join('、')} 中灌入一班，` +
            '時段不同、無法事先得知是哪一班，這裡照一般方式排課；分班結果出來後請檢查是否衝堂');
          continue;
        }
        if (isDeclined(t, g.code)) {
          enrollMissing.push(`「${g.name}」是必修灌檔，學校會自動加入${lab(t)}；你已從課表移除，開學後記得自行退選`);
          continue;
        }
        const why = condBlock(t, s);
        if (why) { enrollMissing.push(`「${g.name}」是必修灌檔，學校會自動加入${lab(t)}，但${why}，這裡沒有排入；開學後記得自行退選`); continue; }
        const clash = clashWithLocked(t, s);
        if (clash) { enrollMissing.push(`「${g.name}」是必修灌檔，但與「${clash.name}」衝堂；學校灌檔不檢查衝堂，開學後要自己退選其中一門`); continue; }
        locked[t].push(s);
        const comp = companionOf(s, sds[t]);
        const labText = comp && labs.has(comp.id) ? `；「${comp.name}」（${comp.time}）一起灌檔` : '';
        autoEnroll.push({ id: s.id, guan: true, classUnknown: sameTime || undefined, alts: sameTime ? g.sections : null,
          reason: (sameTime
            ? `本系必修灌檔：學校會從 ${g.sections.map((x) => x.id).join('、')} 中灌入一班，時段都是 ${s.time}，先佔住這個時段（實際班次由學校分配）`
            : `本系必修灌檔：開課對象「${s.target}」的學生，學校在初選前自動加入（灌檔不檢查衝堂）`) + labText + tail });
      }
      // 大一新生的大學英文：外文中心依學院統一灌檔（時段由學院決定，班次由學校分配）
      const eng = N.englishGuanDang(sds[t], profile, units);
      if (eng && !locked[t].some((x) => x.code.startsWith('032')) && !repeatOf(eng.sections[0])) {
        const s = eng.sections[0];
        const why = condBlock(t, s);
        const clash = clashWithLocked(t, s);
        if (!eng.time) enrollMissing.push(`「${eng.name}」由外文中心統一灌檔，${eng.college}有多個時段，無法事先得知`);
        else if (isDeclined(t, s.code)) enrollMissing.push(`「${eng.name}」由外文中心統一灌檔（${eng.college}：${eng.time}）；你已從課表移除，開學後記得自行處理`);
        else if (why || clash) enrollMissing.push(`「${eng.name}」由外文中心統一灌檔（${eng.college}：${eng.time}），但${why || `與「${clash.name}」衝堂`}，請留意`);
        else {
          locked[t].push(s);
          autoEnroll.push({ id: s.id, classUnknown: true, guan: true,
            reason: `大一新生的「${eng.name}」由外文中心統一灌檔：${eng.college}的時段是 ${eng.time}，實際班次由學校分配${tail}` });
        }
      }
    };

    // 順序：上學期必修灌檔 → 全學年課程轉檔到下學期 → 下學期必修灌檔（下學期灌檔與轉檔的課衝堂時才能提醒）
    guanTerm(1);
    // 灌檔：上學期選了全學年課程，下學期由學校自動灌入同一班；上學期修（一）、下學期（二）為「分派」的課，分到同一位老師的班
    if (active.has(2)) {
      // 來源：上學期不重排的課、上學期鎖定／灌檔的課、上學期修課中的紀錄
      const hasNext = (s) => isFullYearPart1(s) || !!sequelOf(s, sds[2]);
      const sources = [...fixed[1], ...locked[1]].filter(hasNext).map((s) => ({ sec: s, name: s.name }));
      for (const r of records || []) {
        if (active.has(1) || r.status !== STATUS.IN_PROGRESS || String(r.sem) !== String(realCodes[1])) continue;
        const s1 = recordSection(r, sds[1]);
        if (s1 && hasNext(s1) && !sources.some((x) => x.sec.code === s1.code)) sources.push({ sec: s1, name: r.name });
      }
      for (const src of sources) {
        // 下學期已鎖定同科目的另一班：保留使用者的選擇，只提醒
        const own = (() => { const p = transferOf(src.sec, sds[2]); return p && locked[2].find((s) => s.code === p.code && s.id !== p.id); })();
        if (own) {
          enrollMissing.push(`「${src.name}」下學期學校會自動放入 ${transferOf(src.sec, sds[2]).id}，但你已鎖定 ${own.id}；開學後請確認實際班次`);
          continue;
        }
        // 上學期班次由學校分配（多班同時段）→ 下學期也不知道是哪一班：各班時段相同才佔時段，不同就只提醒
        const alt = autoEnroll.find((a) => a.id === src.sec.id && a.alts);
        if (alt) {
          const ps = alt.alts.map((x) => transferOf(x, sds[2]));
          if (ps.some((p) => !p) || new Set(ps.map((p) => slotKey(2, p))).size !== 1) {
            enrollMissing.push(`「${src.name}」下學期會自動灌檔同一班，但上學期班次由學校分配，下學期各班時段不同` +
              `（${ps.filter(Boolean).map((p) => `${p.id} ${p.time || '未定'}`).join('、')}），無法事先得知，請在分班後確認是否衝堂`);
            continue;
          }
          const p2 = ps[0];
          if (repeatOf(p2)) { enrollMissing.push(`「${src.name}」下學期會自動灌檔，但你已修過同名、同學期別的課程，屬重複修習；這裡不排入，開學後記得退選`); continue; }
          if (!locked[2].some((s) => s.id === p2.id)) locked[2].push(p2);
          autoEnroll.push({ id: p2.id, classUnknown: true,
            reason: `上學期「${src.name}」${isFullYearPart1(src.sec) ? '是全學年課程' : '修完'}，下學期學校自動放入「${p2.name}」；各班時段都是 ${p2.time}，實際班次由學校分配` });
          continue;
        }
        const p2 = transferOf(src.sec, sds[2]);
        if (!p2) {
          enrollMissing.push(`「${src.name}」是全學年課程，下學期會自動灌檔，但${lab(2)}查無對應班次，公告後請確認`);
          continue;
        }
        const rep = repeatOf(p2);
        if (rep) {
          enrollMissing.push(`「${src.name}」下學期會自動灌檔 ${p2.id}，但你已修過同名、同學期別的課程（${rep.sem}「${rep.name}」），` +
            '屬重複修習；這裡不排入，開學後記得退選');
          continue;
        }
        if (!locked[2].some((s) => s.id === p2.id)) locked[2].push(p2);
        autoEnroll.push({ id: p2.id, reason: transferReason(src.sec, p2, src.name) + (est[2] ? '（依去年同學期資料推估，公告後請確認）' : '') });
      }
    }
    guanTerm(2);
    const conditionConflicts = [];
    for (const t of terms) for (const sec of locked[t]) {
      const slots = effectiveSlots(sec, sds[t]).filter((slot) => conds[t].forbid.has(slot));
      if (slots.length) conditionConflicts.push({ term: t, id: sec.id, name: sec.name, slots });
    }
    if (conditionConflicts.length) return { ok: false, conditionConflicts };
    const lockConflicts = [];
    for (const t of terms) {
      const L = locked[t];
      for (let i = 0; i < L.length; i++) for (let j = i + 1; j < L.length; j++) {
        const a = effectiveSlots(L[i], sds[t]), b = new Set(effectiveSlots(L[j], sds[t]));
        const both = a.filter((s) => b.has(s));
        if (both.length) lockConflicts.push({ term: t, ids: [L[i].id, L[j].id], names: [L[i].name, L[j].name], slots: both });
        if (L[i].code === L[j].code) lockConflicts.push({ term: t, ids: [L[i].id, L[j].id], names: [L[i].name, L[j].name], slots: [], dup: true });
      }
    }
    if (lockConflicts.length) return { ok: false, lockConflicts };

    // 2) 需求清單
    const demands = [];
    const lockedCredits = {}; // reqId → 鎖定課程提供的學分
    const lockedTerm = {};    // reqId 或 reqId#1/#2 → 鎖定在哪個學期
    if (rule) {
      for (const t of [1, 2]) for (const sec of [...locked[t], ...fixed[t]]) {
        const m = A.matchRequirement(rule, sec);
        if (!m || !m.req) continue;
        const key = m.req.semesters > 1 ? m.req.id + '#' + (sec.part === '2' ? 2 : 1) : m.req.id;
        lockedTerm[key] = Math.min(lockedTerm[key] || 9, t);
        if (fixed[t].includes(sec) && inRecords(t, sec)) continue; // 修課紀錄已計入
        lockedCredits[m.req.id] = (lockedCredits[m.req.id] || 0) + sec.credits;
      }
    }
    const plannedLocked = (reqId, part) => lockedTerm[reqId + '#' + part];
    const matchSecs = (t, pred) => (pub[t] ? sds[t].sections.filter(pred) : []);
    const filterStats = {};

    if (rule) {
      for (const req of rule.requirements) {
        const isMinor = req.sourceTypes ? req.sourceTypes.some((type) => type.startsWith('minor')) : String(req.sourceType || '').startsWith('minor');
        if (rule.coverage === 'partial' && !isMinor) continue;
        if (req.minorKind === 'elective') continue;
        const p = prog[req.id];
        const remaining = req.credits - p.done - p.ip - (lockedCredits[req.id] || 0);
        const due = A.dueSemesters(req, profile.grade);
        if (!due) continue;
        const overdue = due.some((d) => d.overdue);
        const isMatch = (s) => { const m = A.matchRequirement(rule, s); return m && m.req === req; };
        const priority = req.sourceTypes && req.sourceTypes.includes('main') ? 3 :
          req.sourceTypes && req.sourceTypes.includes('double') ? 2 : isMinor ? 1 : 3;
        // Keep one higher-priority requirement ahead of any practical number of lower-tier demands.
        const gain = (priority === 3 ? 1000000000 : priority === 2 ? 1000000 : 1000) + (overdue ? 100 : 0);
        if (req.minorKind === 'group') {
          const knownCourses = p.courseKeys ? p.courseKeys.size : 0;
          const knownGroups = p.groups ? p.groups.size : 0;
          const credits = (req.choices || []).map((choice) => Number(choice.credits) || 0).filter((value) => value > 0);
          const averageCourse = credits.length ? credits.reduce((sum, value) => sum + value, 0) / credits.length : 1;
          const creditSlots = remaining > 1e-9 ? Math.ceil(remaining / averageCourse) : 0;
          const courseSlots = Math.max(0, (req.minCourses || 0) - knownCourses,
            (req.minGroups || 0) * (req.minPerGroup || 0) - knownCourses,
            (req.minGroups || 0) - knownGroups);
          const slots = Math.min(20, Math.max(creditSlots, courseSlots));
          for (let slot = 1; slot <= slots; slot++) {
            demands.push({ key: `${req.id}#g${slot}`, label: `${req.name}（第 ${knownCourses + slot} 門）`,
              reqId: req.id, groupReqId: req.id, groupMinGroups: req.minGroups || 0,
              gain, priority, kind: 'minor-group', terms: [1, 2], credits: 0, prereqKeys: [],
              raw: { 1: matchSecs(1, isMatch), 2: matchSecs(2, isMatch) } });
          }
          continue;
        }
        if (remaining <= 1e-9) continue;
        if (req.semesters > 1) {
          const per = req.credits / req.semesters;
          for (let part = 1; part <= req.semesters; part++) {
            const pp = prog[`${req.id}#${part}`];
            if (pp && pp.done + pp.ip >= per - 1e-9) continue;
            if (plannedLocked(req.id, part)) continue;
            const term = part === 1 ? 1 : 2;
            demands.push({ key: `${req.id}#${part}`, label: `${req.name}（${part === 1 ? '上' : '下'}）`, reqId: req.id, part,
              gain, priority, kind: 'required', terms: [term], prefTerm: term, credits: per,
              prereqKeys: (req.prereq || []).slice(),
              raw: { [term]: matchSecs(term, (s) => isMatch(s) && (s.part === String(part) || s.smt !== '全學年科目')) } });
          }
        } else {
          const dueTerms = [...new Set(due.map((d) => d.term))];
          const prefTerm = due[0].term;
          const allowedTerms = dueTerms.length === 1 ? dueTerms : [1, 2];
          demands.push({ key: req.id, label: req.name, reqId: req.id, gain, priority, kind: 'required',
            terms: allowedTerms, prefTerm, credits: req.credits, prereqKeys: (req.prereq || []).slice(),
            raw: { 1: matchSecs(1, isMatch), 2: matchSecs(2, isMatch) } });
        }
      }
    }
    for (const t of terms) {
      for (const kw of conds[t].include) {
        const key = 'inc:' + kw;
        if (demands.some((d) => d.key === key)) { demands.find((d) => d.key === key).terms.push(t); continue; }
        if ([...locked[1], ...locked[2]].some((s) => s.name.includes(kw))) continue;
        demands.push({ key, label: `必排：含「${kw}」的課`, gain: 800, kind: 'include', hard: true, terms: [t], credits: 0, prereqKeys: [],
          raw: { 1: matchSecs(1, (s) => s.name.includes(kw) && s.credits > 0), 2: matchSecs(2, (s) => s.name.includes(kw) && s.credits > 0) } });
      }
    }
    for (const t of terms) {
      for (const e of plan[t] || []) {
        if (e.locked || e.pending || e.origin !== 'manual') continue;
        const sec = sds[t] && sds[t].byId[e.id];
        if (!sec || demands.some((d) => d.raw[t] && d.raw[t].some((s) => s.code === sec.code))) continue;
        demands.push({ key: `wish:${t}:${sec.code}`, label: sec.name, gain: 300, kind: 'manual', terms: [t], credits: sec.credits,
          prereqKeys: [], keepId: sec.id, raw: { [t]: sds[t].byCode[sec.code] || [sec] } });
      }
    }
    for (const t of terms) {
      for (const { kw, weight } of conds[t].preferKw) {
        const key = `pref:${t}:${kw}`;
        const taken = new Set(demands.flatMap((d) => Object.values(d.raw).flat().map((s) => s.code)));
        demands.push({ key, label: `偏好：「${kw}」相關課程`, gain: 30 * weight, kind: 'prefer', terms: [t], credits: 0, prereqKeys: [],
          raw: { [t]: matchSecs(t, (s) => s.name.includes(kw) && s.credits > 0 && !taken.has(s.code)) } });
      }
    }

    // 只保留排課範圍內的學期
    for (const d of demands) {
      d.offTerms = d.terms.filter((t) => !active.has(t));
      d.terms = d.terms.filter((t) => active.has(t));
    }

    // 3) 篩掉不可行的班次，記錄原因
    for (const d of demands) {
      d.options = [];
      const st = (filterStats[d.key] = { blocked: [], forbidden: 0, forbiddenRules: new Set(), locked: 0, excluded: 0, taken: 0, total: 0 });
      for (const t of d.terms) {
        if (!pub[t]) continue;
        const cond = conds[t];
        const lockedSlots = new Set(locked[t].flatMap((s) => effectiveSlots(s, sds[t])));
        const lockedCodes = new Set(locked[t].map((s) => s.code));
        const lockedNames = new Set(locked[t].map((s) => normName(s.name)));
        const lockedCats = new Set(locked[t].map((s) => N.termCategory(s)).filter((c) => N.ONE_PER_TERM.includes(c)));
        for (const sec of d.raw[t] || []) {
          st.total++;
          if (repeatOf(sec)) { st.taken++; continue; }
          if (d.kind !== 'required' && sec.smt === '全學年科目' && N.secPart(sec) === '2' &&
            N.fullYearPart1Status(sec, records, [...locked[1], ...fixed[1]]) === 'failed') {
            st.blocked.push('全學年課程下學期：上學期不及格，可能受限');
            continue;
          }
          if (lockedNames.has(normName(sec.name)) || lockedCats.has(N.termCategory(sec))) { st.locked++; continue; }
          const el = eligibility(sec, profile, units);
          if (el.level === 'blocked') { st.blocked.push(el.reasons.join('；')); continue; }
          if (cond.exclude.some((k) => sec.name.includes(k)) || isDeclined(t, sec.code)) { st.excluded++; continue; }
          const eff = effectiveSlots(sec, sds[t]);
          const blockedSlots = eff.filter((s) => cond.forbid.has(s));
          if (blockedSlots.length) {
            st.forbidden++;
            for (const slot of blockedSlots) st.forbiddenRules.add(cond.forbid.get(slot));
            continue;
          }
          if (eff.some((s) => lockedSlots.has(s)) || lockedCodes.has(sec.code)) { st.locked++; continue; }
          // 備註擋修：沒修過先修課 → 選課系統會擋；備註先修（非擋修）沒修過 → 盡量不排
          const np = notePrereqIssues(sec, catalog, records, realCodes[t], t === 2 ? [...locked[1], ...fixed[1]] : []);
          const npHard = np.find((x) => x.hard && x.level === 'error');
          if (npHard) { st.blocked.push(`擋修：沒修過 ${npHard.missing.join('、')}`); continue; }
          let pen = np.some((x) => !x.hard && x.missing) ? 25 : 0;
          // 產生多個方案：前面方案用過的班次加罰分，讓後面的方案換班、換時段
          const dk = sec.code + '@' + sec.time;
          if (diversify[dk]) pen += diversify[dk] * divWeight;
          for (const s of eff) pen += (cond.avoid.get(s) || 0) * 4;
          for (const { kw, weight } of cond.avoidKw) if (sec.name.includes(kw)) pen += weight * 5;
          if (el.level === 'warn') pen += d.kind === 'required' ? 40 : 15;
          if (el.priorityMine) pen -= 100;
          if (d.prefTerm && t !== d.prefTerm) pen += 8;
          if (d.keepId === sec.id) pen -= 3;
          if (!eff.length) pen += 5;
          const cat = N.termCategory(sec);
          const matched = d.reqId && rule && rule.requirements.find((req) => req.id === d.reqId);
          const itemGroup = matched ? A.groupForItem(matched, sec) : '';
          const choicePrereq = matched && (matched.choicePrereqs || []).find((choice) =>
            choice.names.some((name) => normName(name) === normName(sec.name)) ||
            (N.code6(sec.code) && choice.codes.some((code) => N.code6(code) === N.code6(sec.code))));
          const opt = { term: t, sec, eff, pen, nm: normName(sec.name), cat: N.ONE_PER_TERM.includes(cat) ? cat : '',
            groupReqId: d.groupReqId || '', groupCategory: itemGroup,
            prereqKeys: choicePrereq ? choicePrereq.prereq : [],
            prereqNames: choicePrereq ? choicePrereq.prereqNames : (matched && matched.prereqNames) || [] };
          // 上學期排入全學年課程 → 下學期同一班一起灌檔；排入（一）且（二）為分派 → 下學期同老師的（二）
          if (t === 1 && active.has(2) && pub[2]) {
            const p2 = transferOf(sec, sds[2]);
            if (p2 && repeatOf(p2)) opt.partnerRepeat = p2; // 下學期會被轉檔，但屬重複修習 → 不佔課表，另外提醒
            else if (p2) {
              const partnerEff = effectiveSlots(p2, sds[2]);
              const partnerBlocked = partnerEff.filter((slot) => conds[2].forbid.has(slot));
              if (partnerBlocked.length) {
                st.forbidden++;
                for (const slot of partnerBlocked) st.forbiddenRules.add(conds[2].forbid.get(slot));
                continue;
              }
              opt.partner = p2;
              opt.partnerEff = partnerEff;
            }
          }
          d.options.push(opt);
        }
      }
      d.options.sort((a, b) => a.pen - b.pen);
      d.options = d.options.slice(0, 40); // 每項需求最多保留 40 個候選班次，控制搜尋量
    }

    // 4) 搜尋順序：必修、先修鏈、候選少的優先
    const depth = (d, seen = new Set()) => {
      if (seen.has(d.key)) return 0;
      seen.add(d.key);
      let m = 0;
      for (const k of d.prereqKeys) { const pd = demands.find((x) => x.key === k); if (pd) m = Math.max(m, 1 + depth(pd, seen)); }
      return m;
    };
    const hasDependents = (d) => demands.some((x) => x.prereqKeys.includes(d.key));
    for (const d of demands) { d.depth = depth(d); d.chain = d.prereqKeys.length > 0 || hasDependents(d); }
    const searchable = demands.filter((d) => d.options.length);
    searchable.sort((a, b) => (b.priority || 0) - (a.priority || 0) || a.depth - b.depth || b.chain - a.chain ||
      a.options.length - b.options.length || b.gain - a.gain);

    const occ = { 1: new Map(), 2: new Map() };
    const cred = { 1: 0, 2: 0 };
    const codes = { 1: new Set(), 2: new Set() };
    const names = { 1: new Set(), 2: new Set() }; // 同學期同名課程只能一門（當學期重複修習）
    const cats = { 1: new Set(), 2: new Set() };  // 體育必修、中文／外文／書院通識每學期各一門
    // 跨學期重複修習：上學期排了的課，下學期不能再排同名、同學期別（第 9 碼）的課（反之亦然）
    const placed = { 1: [], 2: [] };
    const held = []; // 本次搜尋中由上學期帶入下學期的班次（轉檔／分派）
    const crossRep = (t, sec) => sec.credits > 0 && N.termCategory(sec) !== '體育必修' &&
      placed[3 - t].find((x) => x.credits > 0 && N.isRepeat(sec, { name: x.name, code: x.id }));
    for (const t of terms) for (const s of locked[t]) {
      placed[t].push(s);
      cred[t] += s.credits; codes[t].add(s.code); names[t].add(normName(s.name));
      const c = N.termCategory(s);
      if (N.ONE_PER_TERM.includes(c)) cats[t].add(c);
      for (const sl of effectiveSlots(s, sds[t])) occ[t].set(sl, s.id);
    }
    const assigned = {};
    const groupUsed = {};
    const groupSelected = {};
    for (const req of (rule && rule.requirements) || []) {
      if (req.minorKind !== 'group') continue;
      const progress = prog[req.id] || {};
      groupUsed[req.id] = new Set(progress.courseKeys || []);
      groupSelected[req.id] = new Set(progress.groups || []);
    }
    for (const t of [1, 2]) for (const sec of [...locked[t], ...fixed[t]]) {
      const m = A.matchRequirement(rule, sec);
      if (!m || !m.req || m.req.minorKind !== 'group') continue;
      groupUsed[m.req.id].add(N.code6(sec.code) || normName(sec.name));
      const category = A.groupForItem(m.req, sec);
      if (category) groupSelected[m.req.id].add(category);
    }
    const needOf = (k) => {
      const req = rule && rule.requirements.find((r) => r.id === k.replace(/#\d$/, ''));
      if (!req) return 0;
      return k.includes('#') ? req.credits / req.semesters : req.credits;
    };
    /** 先修課必須：已通過／修課中，或排在更早的學期（鎖定或本次搜尋排入） */
    const prereqOK = (d, term, option) => {
      for (const k of [...d.prereqKeys, ...((option && option.prereqKeys) || [])]) {
        const p = prog[k];
        if (p && p.done + p.ip >= needOf(k) - 1e-9) continue;
        if (lockedTerm[k] && lockedTerm[k] < term) continue;
        if (assigned[k] && assigned[k].term < term) continue;
        return false;
      }
      for (const name of (option && option.prereqNames) || []) {
        const wanted = normName(name);
        const inRecords = records.some((record) => record.status !== STATUS.FAILED &&
          Number(record.sem) < Number(realCodes[term]) && normName(record.name) === wanted);
        const inEarlierTerm = term === 2 && placed[1].some((section) => normName(section.name) === wanted);
        if (!inRecords && !inEarlierTerm) return false;
      }
      return true;
    };
    const maxRemain = [];
    for (let i = searchable.length - 1, acc = 0; i >= 0; i--) { acc += searchable[i].gain; maxRemain[i] = acc; }
    maxRemain[searchable.length] = 0;

    let best = { score: -Infinity, assign: {} };
    let nodes = 0, truncated = false;

    const leafPenalty = () => {
      let pen = 0;
      for (const t of terms) {
        if (!pub[t]) continue;
        const c = conds[t];
        if (c.hardMin != null && cred[t] < c.hardMin) return Infinity;
        if (c.min != null && cred[t] < c.min) pen += (c.min - cred[t]) * 15;
        if (c.target) pen += Math.abs(cred[t] - c.target) * 3;
        if (c.softMin != null && cred[t] < c.softMin) pen += (c.softMin - cred[t]) * 15;
        if (c.softMax != null && cred[t] > c.softMax) pen += (cred[t] - c.softMax) * 15;
        if (c.compact) {
          const byDay = {};
          for (const s of occ[t].keys()) (byDay[s[0]] = byDay[s[0]] || []).push(U.PERIODS.indexOf(s.slice(1)));
          for (const ps of Object.values(byDay)) {
            ps.sort((a, b) => a - b);
            pen += (ps[ps.length - 1] - ps[0] + 1 - ps.length) * c.compact * 2;
          }
        }
        if (c.hardCompact) {
          const byDay = {};
          for (const s of occ[t].keys()) (byDay[s[0]] = byDay[s[0]] || []).push(U.PERIODS.indexOf(s.slice(1)));
          if (Object.values(byDay).some((ps) => {
            ps.sort((a, b) => a - b);
            return ps[ps.length - 1] - ps[0] + 1 !== ps.length;
          })) return Infinity;
        }
      }
      return pen;
    };

    function dfs(i, gain, pen) {
      if (truncated) return;
      if (++nodes > nodeLimit) { truncated = true; return; }
      if (gain - pen + maxRemain[i] <= best.score) return;
      if (i === searchable.length) {
        const score = gain - pen - leafPenalty();
        if (!Number.isFinite(score)) return;
        if (score > best.score) best = { score, assign: { ...assigned } };
        return;
      }
      const d = searchable[i];
      // 下學期的課已由上學期排入的課帶入（全學年轉檔、（一）→（二）分派）→ 不另外選班
      const first = d.part === 2 && d.reqId ? assigned[d.reqId + '#1'] : null;
      const carried = (first && first.partner) || ((d.kind === 'required' || d.kind === 'manual') && d.raw[2] && d.terms.includes(2) &&
        held.find((p) => d.raw[2].some((s) => s.id === p.id)));
      if (carried) {
        assigned[d.key] = { viaPartner: true, term: 2 };
        dfs(i + 1, gain + d.gain, pen);
        delete assigned[d.key];
        return;
      }
      for (const o of d.options) {
        const t = o.term;
        if (o.groupReqId) {
          const used = groupUsed[o.groupReqId] || new Set();
          const selected = groupSelected[o.groupReqId] || new Set();
          const courseKey = N.code6(o.sec.code) || normName(o.sec.name);
          if (used.has(courseKey)) continue;
          if (selected.size < d.groupMinGroups && (!o.groupCategory || selected.has(o.groupCategory))) continue;
        }
        if (codes[t].has(o.sec.code) || names[t].has(o.nm) || (o.cat && cats[t].has(o.cat))) continue;
        if (conds[t].max != null && cred[t] + o.sec.credits > conds[t].max) continue;
        if (o.eff.some((s) => occ[t].has(s))) continue;
        if (!prereqOK(d, t, o)) continue;
        if (crossRep(t, o.sec)) continue;
        // 下學期會被帶入的班次若已經由別的需求排入（同一班），就不重複加
        const p2held = !!o.partner && placed[2].some((x) => x.id === o.partner.id);
        const p2 = p2held ? null : o.partner;
        const p2nm = p2 ? normName(p2.name) : '';
        if (p2 && (codes[2].has(p2.code) || names[2].has(p2nm) || (conds[2].max != null && cred[2] + p2.credits > conds[2].max) ||
          o.partnerEff.some((s) => occ[2].has(s)) || crossRep(2, p2))) continue;
        assigned[d.key] = p2held ? { ...o, partner: null } : o;
        codes[t].add(o.sec.code); names[t].add(o.nm); if (o.cat) cats[t].add(o.cat); cred[t] += o.sec.credits;
        for (const s of o.eff) occ[t].set(s, o.sec.id);
        const addedGroupCategory = !!(o.groupReqId && o.groupCategory && !groupSelected[o.groupReqId].has(o.groupCategory));
        if (o.groupReqId) {
          groupUsed[o.groupReqId].add(N.code6(o.sec.code) || normName(o.sec.name));
          if (o.groupCategory) groupSelected[o.groupReqId].add(o.groupCategory);
        }
        placed[t].push(o.sec);
        if (p2) { codes[2].add(p2.code); names[2].add(p2nm); cred[2] += p2.credits; for (const s of o.partnerEff) occ[2].set(s, p2.id); placed[2].push(p2); held.push(p2); }
        let extra = 0;
        if (d.kind === 'include' || d.kind === 'prefer') {
          for (const { kw, weight } of conds[t].preferKw) if (o.sec.name.includes(kw)) extra += weight * 5;
        }
        dfs(i + 1, gain + d.gain + extra, pen + o.pen);
        if (p2) { for (const s of o.partnerEff) occ[2].delete(s); codes[2].delete(p2.code); names[2].delete(p2nm); cred[2] -= p2.credits; placed[2].pop(); held.pop(); }
        placed[t].pop();
        for (const s of o.eff) occ[t].delete(s);
        codes[t].delete(o.sec.code); names[t].delete(o.nm); if (o.cat) cats[t].delete(o.cat); cred[t] -= o.sec.credits;
        if (o.groupReqId) {
          groupUsed[o.groupReqId].delete(N.code6(o.sec.code) || normName(o.sec.name));
          if (addedGroupCategory) groupSelected[o.groupReqId].delete(o.groupCategory);
        }
        delete assigned[d.key];
        if (truncated) return;
      }
      if (!d.hard) dfs(i + 1, gain, pen); // 一般需求可略過；硬性必排條件不可略過
    }
    dfs(0, 0, 0);
    if (best.score === -Infinity) best = { score: 0, assign: {} };

    // 5) 組出新課表
    const newPlan = { 1: [], 2: [] };
    const sectionsFor = (t) => {
      const entries = active.has(t) ? newPlan[t] : (plan[t] || []);
      return entries.filter((e) => !e.pending).map((e) => sds[t] && sds[t].byId[e.id]).filter(Boolean);
    };
    const selectedCredits = (t) => sectionsFor(t).reduce((sum, sec) => sum + sec.credits, 0);
    for (const t of terms) for (const s of locked[t]) {
      const ae = autoEnroll.find((a) => a.id === s.id);
      const entry = { id: s.id, locked: true, origin: ae ? 'auto-enroll' : (plan[t].find((e) => e.id === s.id) || {}).origin || 'manual' };
      if (ae) { entry.reason = ae.reason; if (ae.guan) entry.guan = true; if (ae.classUnknown) entry.classUnknown = true; }
      newPlan[t].push(entry);
    }
    for (const d of searchable) {
      const o = best.assign[d.key];
      if (!o || o.viaPartner) continue;
      newPlan[o.term].push({ id: o.sec.id, locked: false, origin: d.kind === 'manual' ? 'manual' : 'auto', reason: d.label });
      if (o.partner) newPlan[2].push({ id: o.partner.id, locked: false, origin: 'auto-enroll',
        reason: transferReason(o.sec, o.partner) + (est[2] ? '（依去年同學期資料推估，公告後請確認）' : '') });
      if (o.partnerRepeat) enrollMissing.push(`上學期排了「${o.sec.name}」，下學期學校會自動放入 ${o.partnerRepeat.id}，` +
        '但你已修過同名、同學期別的課程，屬重複修習；這裡不排入下學期，開學後記得退選');
    }
    // 必修排定後，依通識各領域尚缺學分，把不衝堂且符合資格的通識補入空堂。
    if (Number(profile.entry) >= 109) {
      const genedCredits = {};
      let genedTotal = 0;
      const addGenedCredits = (item) => {
        const domain = N.genedDomain(item);
        const credits = Number(item.credits) || 0;
        if (!domain || credits <= 0) return;
        genedCredits[domain.key] = (genedCredits[domain.key] || 0) + credits;
        genedTotal += credits;
      };
      for (const r of records || []) if (r.status !== STATUS.FAILED) addGenedCredits(r);
      for (const t of [1, 2]) for (const sec of sectionsFor(t)) {
        if (!inRecords(t, sec)) addGenedCredits(sec);
      }

      const selectedForTerm = (t) => sectionsFor(t);
      const allSelected = () => [1, 2].flatMap(selectedForTerm);
      for (const domain of N.genedLimits(profile.dept)) {
        let attempts = 0;
        while ((genedCredits[domain.key] || 0) < domain.min && attempts++ < domain.max) {
          const candidates = [];
          for (const t of terms) {
            if (!pub[t]) continue;
            const existing = selectedForTerm(t);
            const categoryCounts = {};
            for (const sec of existing) {
              const category = N.termCategory(sec);
              if (category) categoryCounts[category] = (categoryCounts[category] || 0) + 1;
            }
            const genCount = (categoryCounts['一般通識'] || 0) + (categoryCounts['書院通識'] || 0);
            const currentCredits = selectedCredits(t);
            const officialMax = N.creditLimits(profile.grade, profile.extra).max;
            const maxCredits = conds[t].max == null ? officialMax : Math.min(officialMax, conds[t].max);
            const occupied = new Set(existing.flatMap((sec) => effectiveSlots(sec, sds[t])));
            const earlierSecs = [...fixed[1], ...selectedForTerm(1)];
            for (const sec of sds[t].sections) {
              const gd = N.genedDomain(sec);
              if (!gd || gd.key !== domain.key || sec.credits <= 0) continue;
              if (sec.smt === '全學年科目' && N.secPart(sec) === '2' &&
                N.fullYearPart1Status(sec, records, [...locked[1], ...fixed[1]]) === 'failed') continue;
              if ((genedCredits[domain.key] || 0) + sec.credits > domain.max ||
                genedTotal + sec.credits > N.GENED_TOTAL || currentCredits + sec.credits > maxCredits) continue;
              if (existing.some((x) => x.code === sec.code || normName(x.name) === normName(sec.name))) continue;
              if (N.ONE_PER_TERM.includes(N.termCategory(sec)) &&
                categoryCounts[N.termCategory(sec)]) continue;
              if (['一般通識', '書院通識'].includes(N.termCategory(sec)) && genCount >= 3) continue;
              if (repeatOf(sec) || allSelected().some((x) => N.isRepeat(sec, { name: x.name, code: x.id }))) continue;
              const eligibilityResult = eligibility(sec, profile, units);
              if (eligibilityResult.level === 'blocked') continue;
              if (condBlock(t, sec)) continue;
              const eff = effectiveSlots(sec, sds[t]);
              if (eff.some((slot) => occupied.has(slot))) continue;
              const otherTerm = 3 - t;
              if (sectionsFor(otherTerm).some((x) => N.isRepeat(sec, { name: x.name, code: x.id }))) continue;
              const earlier = t === 2 ? earlierSecs : [];
              const noteIssues = notePrereqIssues(sec, catalog, records, realCodes[t], earlier);
              if (noteIssues.some((x) => x.hard && x.level === 'error')) continue;
              let pen = eligibilityResult.level === 'warn' ? 15 : 0;
              if (!eff.length) pen += 5;
              for (const slot of eff) pen += (conds[t].avoid.get(slot) || 0) * 4;
              for (const { kw, weight } of conds[t].preferKw) if (sec.name.includes(kw)) pen -= weight * 5;
              for (const { kw, weight } of conds[t].avoidKw) if (sec.name.includes(kw)) pen += weight * 5;
              if (eligibilityResult.priorityMine) pen -= 100;
              if (sec.core === '是') pen -= 5;
              if (diversify[sec.code + '@' + sec.time]) pen += diversify[sec.code + '@' + sec.time] * divWeight;
              candidates.push({ term: t, sec, pen });
            }
          }
          candidates.sort((a, b) => a.pen - b.pen || selectedCredits(a.term) - selectedCredits(b.term) ||
            a.sec.id.localeCompare(b.sec.id));
          const selected = candidates[0];
          if (!selected) break;
          const { term, sec } = selected;
          newPlan[term].push({ id: sec.id, locked: false, origin: 'auto-gened',
            reason: `自動排入通識（${domain.label}領域需求）` });
          genedCredits[domain.key] = (genedCredits[domain.key] || 0) + sec.credits;
          genedTotal += sec.credits;
        }
      }
    }
    // 體育必修不屬於畢業規則或通識學分需求；每學期獨立補入一門可修且不衝堂的班次。
    for (const t of terms) {
      if (!pub[t]) continue;
      const current = sectionsFor(t);
      if (current.some((sec) => N.termCategory(sec) === '體育必修') ||
        (records || []).some((r) => String(r.sem) === String(realCodes[t]) && r.status !== STATUS.FAILED &&
          N.termCategory(r) === '體育必修')) continue;
      const credits = selectedCredits(t);
      const maxCredits = conds[t].max == null ? N.creditLimits(profile.grade, profile.extra).max
        : Math.min(N.creditLimits(profile.grade, profile.extra).max, conds[t].max);
      const occupied = new Set(current.flatMap((sec) => effectiveSlots(sec, sds[t])));
      const candidates = sds[t].sections.filter((sec) => N.termCategory(sec) === '體育必修' &&
        !repeatOf(sec) && !current.some((x) => x.code === sec.code || normName(x.name) === normName(sec.name)) &&
        !effectiveSlots(sec, sds[t]).some((slot) => occupied.has(slot)) &&
        credits + sec.credits <= maxCredits && !condBlock(t, sec) &&
        eligibility(sec, profile, units).level !== 'blocked' &&
        !sectionsFor(3 - t).some((x) => N.isRepeat(sec, { name: x.name, code: x.id })));
      const sec = candidates[0];
      if (sec) newPlan[t].push({ id: sec.id, locked: false, origin: 'auto-pe',
        reason: '自動排入體育必修（每學期至多一門）' });
    }
    // 保留原本就在待公告學期的手動項目
    for (const t of terms) if (!pub[t]) for (const e of plan[t] || []) if (e.pending && e.origin === 'manual') newPlan[t].push(e);

    // 6) 未公布學期：列出建議清單（待公告）
    const unscheduled = [];
    const pendingKeys = new Set();
    for (const d of demands) {
      if (best.assign[d.key]) continue;
      const pendTerm = d.terms.find((t) => !pub[t]);
      if (pendTerm && d.kind === 'required') {
        const ref = referenceOffer(catalog, semCodes[pendTerm], d, rule);
        newPlan[pendTerm].push({ pending: true, key: d.key, name: d.label.replace(/（[上下]）$/, ''), label: d.label,
          credits: d.credits, reqId: d.reqId, part: d.part ? String(d.part) : '', ref, origin: 'auto',
          unit: (ref && ref.unit) || '', target: (ref && ref.target) || '' });
        pendingKeys.add(d.key);
        continue;
      }
      unscheduled.push({ key: d.key, label: d.label, kind: d.kind, reasons: explain(d) });
    }

    function explain(d) {
      const st = filterStats[d.key];
      const reasons = [];
      if (!d.terms.length) return [`要在${d.offTerms.map((t) => TERM_TEXT[t]).join('、')}修，不在這次的排課範圍`];
      const pubTerms = d.terms.filter((t) => pub[t]);
      if (!pubTerms.length) return ['該學期開課資料尚未公告'];
      if (st.taken && st.taken === st.total) return ['符合的課你都已修過或正在修同名課程（再修屬重複修習，不計學分）'];
      if (!st.total) {
        reasons.push(`${pubTerms.map(lab).join('、')}查無符合條件的開課班次` +
          (d.reqId && rule && rule.scopes && rule.requirements.find((r) => r.id === d.reqId).scope ?
            `（${rule.scopes[rule.requirements.find((r) => r.id === d.reqId).scope].label}）` : ''));
        return reasons;
      }
      if (st.blocked.length) reasons.push(`${st.blocked.length} 班不符選課資格：${[...new Set(st.blocked)].slice(0, 2).join('；')}`);
      if (st.excluded) reasons.push(`${st.excluded} 班因「不修」條件或你移除的必修灌檔而排除`);
      if (st.forbidden) {
        const rules = [...st.forbiddenRules].filter(Boolean);
        reasons.push(`${st.forbidden} 班與硬限制${rules.length ? `「${rules.join('」、「')}」` : '的禁排時段'}衝突，已排除`);
      }
      if (st.locked) reasons.push(`${st.locked} 班與鎖定／灌檔課程衝堂、同名，或同類別每學期限修一門`);
      if (st.taken) reasons.push(`${st.taken} 班與你修過／正在修的課同名且學期別相同（重複修習）`);
      const left = d.options.length;
      if (left) {
        const why = new Set();
        for (const o of d.options) {
          const t = o.term;
          const placed = newPlan[t].filter((e) => !e.pending).map((e) => sds[t].byId[e.id]);
          const clash = placed.find((s) => effectiveSlots(s, sds[t]).some((x) => o.eff.includes(x)));
          if (clash) why.add(`與「${clash.name}」衝堂`);
          const c = placed.reduce((a, s) => a + s.credits, 0);
          if (conds[t].max != null && c + o.sec.credits > conds[t].max) why.add(`超過學分上限 ${conds[t].max}`);
          if (!prereqOK(d, t, o)) why.add('先修條件未滿足');
          const other = newPlan[3 - t].filter((e) => !e.pending && sds[3 - t]).map((e) => sds[3 - t].byId[e.id]).filter(Boolean);
          const twin = o.sec.credits > 0 && other.find((x) => x.credits > 0 && N.isRepeat(o.sec, { name: x.name, code: x.id }));
          if (twin) why.add(`另一學期已排同名課程「${twin.name}」，再修屬重複修習`);
        }
        if (truncated && !why.size) why.add('搜尋達上限，未嘗試此課');
        reasons.push(`其餘 ${left} 班：${[...why].slice(0, 3).join('、') || '為了排入優先順序較高的課而略過'}`);
      }
      return reasons;
    }

    const creditGaps = [];
    for (const t of terms) {
      const placed = newPlan[t].reduce((a, e) => a + (e.pending ? e.credits : sds[t].byId[e.id].credits), 0);
      const c = conds[t];
      const official = N.creditLimits(profile.grade, profile.extra);
      if (placed > official.max) creditGaps.push(`${lab(t)}：${placed} 學分，超過學則上限 ${official.max}（鎖定與灌檔的課已超過；要退選或在期限內申請超修）`);
      else if (c.max != null && placed > c.max) creditGaps.push(`${lab(t)}：${placed} 學分，超過你設定的上限 ${c.max}（鎖定與灌檔的課已超過，請考慮退選）`);
      if (c.min != null && placed < c.min) creditGaps.push(`${lab(t)}：${placed} 學分，未達下限 ${c.min}（差 ${c.min - placed}）`);
      if (c.target && placed < c.target) creditGaps.push(`${lab(t)}：距目標 ${c.target} 學分還差 ${c.target - placed}`);
    }
    return { ok: true, plan: newPlan, unscheduled, creditGaps, enrollMissing, truncated, nodes, nodeLimit,
      searched: searchable.length, demands: demands.length, score: best.score };
  }

  // ---------- 多個方案 ----------

  /** 課表的「指紋」：同樣的科目＋上課時間組合視為同一個方案（只換到同時段的另一班不算不同方案） */
  function planSignature(plan, catalog, semCodes) {
    return [1, 2].map((t) => {
      const sd = catalog && catalog.sems[semCodes[t]];
      return (plan[t] || []).map((e) => {
        if (e.pending) return 'p:' + e.key;
        const s = sd && sd.byId[e.id];
        return s ? s.code + '@' + s.time : e.id;
      }).sort().join(',');
    }).join('|');
  }

  /**
   * 產生最多 n 個不同的可行方案。第 1 個就是一般「一鍵排課」的結果；
   * 之後每次把前面方案用過的「科目＋時段」加罰分再排一次，得到換了時段或課程的替代方案（都經過同樣的資格、擋修、衝堂檢查）。
   */
  function autoScheduleOptions(ctx, n = 5) {
    const out = [];
    const seen = new Set();
    const used = {};
    for (let i = 0; i < n + 4 && out.length < n; i++) {
      const res = autoSchedule({ ...ctx, settings: { ...ctx.settings, diversify: { ...used } } });
      if (!res.ok) return out.length ? out : [res];
      for (const t of [1, 2]) {
        const sd = ctx.catalog.sems[ctx.semCodes[t]];
        for (const e of res.plan[t] || []) {
          const s = !e.locked && !e.pending && sd && sd.byId[e.id];
          if (s) used[s.code + '@' + s.time] = (used[s.code + '@' + s.time] || 0) + 1;
        }
      }
      const sig = planSignature(res.plan, ctx.catalog, ctx.semCodes);
      if (seen.has(sig)) continue;
      seen.add(sig);
      out.push(res);
    }
    return out;
  }

  /**
   * 方案的統計：每學期學分、上課天數、沒課的平日、早八天數、晚上課天數、空堂節數、待確認項目數。
   * 用來比較方案，也交給 AI 依學生喜好排序（只有課名、時間與數字，沒有個資）。
   */
  function planStats(ctx, plan, terms) {
    const an = analyze({ ...ctx, plan });
    const out = {};
    const DAY5 = ['一', '二', '三', '四', '五'];
    const order = U.PERIODS;
    for (const t of terms) {
      const sd = ctx.catalog.sems[ctx.semCodes[t]];
      if (!sd || !sd.published) { out[t] = { published: false, credits: (plan[t] || []).reduce((a, e) => a + (e.credits || 0), 0) }; continue; }
      const byDay = {};
      const courses = [];
      for (const e of plan[t] || []) {
        if (e.pending) continue;
        const sec = sd.byId[e.id];
        if (!sec) continue;
        courses.push(sec);
        for (const s of effectiveSlots(sec, sd)) (byDay[s[0]] = byDay[s[0]] || new Set()).add(s.slice(1));
      }
      let gaps = 0;
      for (const ps of Object.values(byDay)) {
        const idx = [...ps].map((p) => order.indexOf(p)).filter((x) => x >= 0).sort((a, b) => a - b);
        if (idx.length) gaps += idx[idx.length - 1] - idx[0] + 1 - idx.length - (idx[0] <= order.indexOf('C') && idx[idx.length - 1] >= order.indexOf('C') && !ps.has('C') ? 1 : 0);
      }
      const r = an[t];
      let pendingChecks = 0;
      for (const sec of courses) {
        if ((r.elig[sec.id] || {}).level === 'warn') pendingChecks++;
        else if ((r.prereq[sec.id] || []).some((x) => x.level === 'assume')) pendingChecks++;
      }
      out[t] = {
        published: true,
        credits: r.credits + r.pendingCredits,
        courses: courses.length,
        days: Object.keys(byDay).filter((d) => DAY5.includes(d)).length,
        freeDays: DAY5.filter((d) => !byDay[d]),
        early: Object.values(byDay).filter((ps) => ps.has('1') || ps.has('A') || ps.has('B')).length,
        evening: Object.values(byDay).filter((ps) => ['E', 'F', 'G'].some((p) => ps.has(p))).length,
        gaps,
        conflicts: r.conflicts.length,
        pendingChecks,
        weekend: Object.keys(byDay).filter((d) => d === '六' || d === '日').length,
      };
    }
    return out;
  }

  // ---------- 灌檔（全學年課程） ----------
  // 科目編號 = 課號6碼 + 班別2碼 + 上下1碼（1＝上學期、2＝下學期），上學期選了，下學期學校自動灌入同一班。

  function isFullYearPart1(s) { return !!s && s.smt === '全學年科目' && s.part === '1'; }

  /** 上學期班次在下學期對應的灌檔班次：同課號同班優先；找不到時同課號、同教師的下學期班 */
  function partnerOf(sec1, sd2) {
    if (!sec1 || !sd2 || !sd2.published) return null;
    const exact = sd2.byId[sec1.id.slice(0, -1) + '2'];
    if (exact) return exact;
    const same = (sd2.byCode[sec1.code] || []).filter((s) => s.part === '2');
    return same.find((s) => s.teacher === sec1.teacher) || same[0] || null;
  }

  /**
   * 分派：上學期修「X（一）」，下學期學校把「X（二）」（選課方式「分派」）分到同一位老師的班。
   * 例如 1141 統計學（一）000359051 楊素芬 → 1142 統計學（二）000360051 楊素芬。同老師優先，其次同班別。
   */
  function sequelOf(sec1, sd2) {
    if (!sec1 || !sd2 || !sd2.published || isFullYearPart1(sec1) || !/[（(]一[）)]/.test(sec1.name)) return null;
    const n2 = normName(sec1.name.replace('（一）', '（二）').replace('(一)', '(二)'));
    const cands = sd2.sections.filter((s) => s.tran === '分派' && normName(s.name) === n2);
    if (!cands.length) return null;
    const sameT = cands.filter((s) => s.teacher && s.teacher === sec1.teacher);
    return sameT.find((s) => s.cls === sec1.cls) || sameT[0] || cands.find((s) => s.cls === sec1.cls) || null;
  }
  /** 上學期這門課，下學期學校會自動放入的班次（全學年課程轉檔，或（一）→（二）分派） */
  function transferOf(sec1, sd2) { return isFullYearPart1(sec1) ? partnerOf(sec1, sd2) : sequelOf(sec1, sd2); }
  function transferReason(sec1, p2, name) {
    const n = name || sec1.name;
    if (isFullYearPart1(sec1)) {
      return `上學期「${n}」是全學年課程，下學期由學校自動灌檔${p2.id === sec1.id.slice(0, -1) + '2' ? '同一班' : '（班次依去年資料推估，公告後請確認）'}`;
    }
    const who = p2.teacher && p2.teacher === sec1.teacher ? `同一位老師（${p2.teacher}）的班` : '原班別對應的班（老師可能不同）';
    return `上學期修「${n}」，下學期學校會把「${p2.name}」分派到${who}`;
  }

  /** 從修課紀錄找出對應的開課班次（有完整科目編號最準，其次課號，再其次課名） */
  function recordSection(r, sd) {
    if (!sd || !sd.published) return null;
    const code = String(r.code || '').trim();
    if (code.length >= 9 && sd.byId[code.slice(0, 9)]) return sd.byId[code.slice(0, 9)];
    const cands = code.length >= 6 ? (sd.byCode[code.slice(0, 6)] || [])
      : sd.sections.filter((s) => normName(s.name) === normName(r.name));
    return cands.find((s) => s.part === '1') || cands[0] || null;
  }

  /** 未公布學期：以前一學年同學期的開課作為參考 */
  function referenceOffer(catalog, semCode, d, rule) {
    const refSem = String(Number(semCode.slice(0, -1)) - 1) + semCode.slice(-1);
    const sd = catalog.sems[refSem];
    if (!sd || !sd.published || !rule) return null;
    const req = rule.requirements.find((r) => r.id === d.reqId);
    if (!req) return null;
    const sec = sd.sections.find((s) => { const m = A.matchRequirement(rule, s); return m && m.req === req; });
    return sec ? { sem: refSem, id: sec.id, time: sec.time, unit: sec.unit, target: sec.target, teacher: sec.teacher } : { sem: refSem, none: true };
  }

  const Scheduler = { indexSemester, deriveShortNames, effectiveSlots, matchesSearchFilters, companionOf, eligibility, termConditions,
    recordProgress, prereqCheck, analyze, autoSchedule, isDeptUnit, isFullYearPart1, partnerOf, sequelOf, transferOf, transferReason,
    recordSection, notePrereqIssues, autoScheduleOptions, planSignature, planStats };
  root.Scheduler = Scheduler;
  if (typeof module !== 'undefined') module.exports = Scheduler;
})(typeof window !== 'undefined' ? window : globalThis);
