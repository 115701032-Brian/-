/* 政大智慧排課系統：畫面與操作 */
(function () {
  const U = window.Util, A = window.Audit, S = window.Scheduler, N = window.Nccu;
  const { DAYS, PERIODS, STATUS, STATUSES, escapeHtml: h, fmtCredits, semLabel } = U;
  const $ = (sel, root = document) => root.querySelector(sel);
  const STORE_KEY = 'nccu-smart-scheduler-v1';
  const SAMPLE_CSV = '/data/samples/風管113入學_大一修課紀錄_模擬.csv';
  const PAGE_SIZE = 30;
  const TERM_NAME = { 1: '上學期', 2: '下學期' };
  const SEARCH_TYPE_CATEGORIES = [
    { key: 'all', label: '全部類型' },
    { key: 'open', label: '整開', type: '整開' },
    { key: 'gened', label: '通識', gened: true },
    { key: 'core', label: '核心通識', type: '核心通識' },
    { key: 'required', label: '必修', type: '必修' },
    { key: 'group', label: '群修', type: '群修' },
    { key: 'elective', label: '選修', type: '選修' },
    { key: 'pe', label: '體育', type: '體育' },
    { key: 'military', label: '國防', type: '國防' },
    { key: 'requirement', label: '畢業規則中的必修', type: '需求' },
  ];
  const SEARCH_WEEKDAYS = DAYS.slice(0, 5);
  const SEARCH_WEEKENDS = DAYS.slice(5);
  const SEARCH_EXTENDED_PERIODS = new Set(['A', 'B', 'E', 'F', 'G']);
  const STATUS_LABEL = { done: ['已完成', 'ok'], inProgress: ['修課中', 'warn'], planned: ['已規劃', 'info'],
    pending: ['規劃（待公告）', 'pending'], partial: ['部分完成', 'warn'], missing: ['仍缺', 'bad'] };

  const D = { index: null, units: {}, deptOptions: [], catalog: { sems: {}, units: {} }, rulesIndex: { rules: [] },
    minorsIndex: { programs: [] }, ruleCache: {}, shortNames: {} };
  let state = defaultState();
  let rule = null;
  let mainRule = null;
  let doubleMajorRule = null;
  let doubleMajorRuleMissing = false;
  let minorRules = { minor1: null, minor2: null };
  let minorRuleMissing = { minor1: false, minor2: false };
  let analysis = null;
  let audit = null;
  let aiBusy = false;
  let searchPage = 1;
  const searchTimeSlots = new Set();
  const searchSelectedTypes = new Set();
  let searchGenedTypes = [];
  let activeSearchTypeCategory = 'gened';
  let searchTimeDrag = null;

  function defaultState() {
    return {
      profile: { dept: '308', entry: 113, grade: 2, year: '114', terms: 'both', extra: 'none', track: '',
        doubleMajor: '', minor1: '', minor2: '', minor1Track: '', minor2Track: '' },
      termHintDismissed: '',
      declinedEnroll: [], // 使用者從課表移除的必修灌檔（「實際學期:科目代號」，例如 1142:308010），重排時不再放回
      records: [], nextId: 1, sampleLoaded: false,
      conditions: { hard: [], prefs: [] },
      chat: [], aiPending: null, aiError: null,
      plan: { 1: [], 2: [] },
      settings: { minCredits: 12, maxCredits: 25, nodeLimit: 30000 },
      lastRun: null, undo: [],
      options: null, // 上次一鍵排課產生的多個方案 {key, at, list:[{id, plan, run, stats}], ai}
    };
  }

  // ---------- 儲存 ----------
  function load() {
    try {
      const s = JSON.parse(localStorage.getItem(STORE_KEY) || 'null');
      if (s && s.profile) {
        state = { ...defaultState(), ...s };
        state.profile = { ...defaultState().profile, ...s.profile };
        const migrated = !['doubleMajor', 'minor1', 'minor2'].some((key) => Object.prototype.hasOwnProperty.call(s.profile, key));
        if (migrated) {
          const legacyExtra = state.profile.extra || 'none';
          state.profile.doubleMajor = '';
          state.profile.minor1 = '';
          state.profile.minor2 = '';
          state.profile.extra = 'none';
          const oldLimit = N.creditLimits(state.profile.grade, legacyExtra);
          const newLimit = N.creditLimits(state.profile.grade, 'none');
          if (state.settings.maxCredits === oldLimit.max) state.settings.maxCredits = newLimit.max;
          if (state.settings.minCredits === oldLimit.min) state.settings.minCredits = newLimit.min;
        }
        state.profile.doubleMajor = String(state.profile.doubleMajor || '');
        state.profile.minor1 = String(state.profile.minor1 || '');
        state.profile.minor2 = String(state.profile.minor2 || '');
        state.profile.minor1Track = String(state.profile.minor1Track || '');
        state.profile.minor2Track = String(state.profile.minor2Track || '');
        state.profile.extra = state.profile.doubleMajor ? 'double' : (state.profile.minor1 || state.profile.minor2 ? 'minor' : 'none');
        state.declinedEnroll = migrateDeclined(state.declinedEnroll, state.profile.year);
        $('#save-status').textContent = '已從瀏覽器草稿接續編輯';
      }
    } catch (e) { console.warn('草稿讀取失敗', e); }
  }
  /** 舊版草稿的灌檔移除紀錄是「1:科目代號」，改成實際學期「1141:科目代號」（讀草稿與復原都要用） */
  function migrateDeclined(list, year) {
    return (Array.isArray(list) ? list : []).map((k) => String(k).replace(/^([12]):/, (_, t) => `${year}${t}:`));
  }
  function save() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(state));
      const t = new Date();
      $('#save-status').textContent = `草稿已儲存 ${t.toLocaleTimeString('zh-TW', { hour12: false })}`;
    } catch (e) { $('#save-status').textContent = '草稿儲存失敗：' + e.message; }
  }

  // ---------- 資料載入 ----------
  async function getJSON(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url} HTTP ${r.status}`);
    return r.json();
  }

  async function loadData() {
    D.index = await getJSON('/data/courses/index.json');
    D.units = (await getJSON('/data/units.json')).units;
    D.rulesIndex = await getJSON('/data/rules/index.json');
    D.minorsIndex = await getJSON('/data/rules/minors/index.json');
    const sems = Object.values(D.index.semesters);
    await Promise.all(sems.map(async (info) => {
      if (info.published) {
        const f = await getJSON('/data/' + info.file);
        D.catalog.sems[info.sem] = S.indexSemester(info.sem, f.sections, true);
        D.catalog.sems[info.sem].meta = f.meta;
      } else {
        D.catalog.sems[info.sem] = S.indexSemester(info.sem, [], false);
      }
    }));
    D.catalog.units = D.units;
    D.shortNames = S.deriveShortNames(Object.values(D.catalog.sems));
    const pub = sems.filter((s) => s.published).map((s) => s.sem).sort();
    const unpub = sems.filter((s) => !s.published).map((s) => s.sem);
    const updated = sems.map((s) => s.updated).sort().pop();
    $('#data-status').textContent = `開課資料 ${pub.join('、')}${unpub.length ? `（${unpub.join('、')} 未公告）` : ''}｜更新 ${updated}`;
    $('#source-note').innerHTML = `開課資料來源：${h(D.index.source)}；範圍：${h(D.index.scope)}；更新：${h(updated)}。`;
  }

  /** 規則代碼 → 開課單位代碼：'102-nt' → '102'（分組的系用「單位代碼-組別」命名規則檔） */
  function baseDept(code) { return String(code).split('-')[0]; }
  /** 某系所＋入學年度適用的規則（分組的系會有多份，例如教育系師資組／非師資組） */
  function rulesFor(dept, entry) {
    return D.rulesIndex.rules.filter((r) => baseDept(r.dept) === dept && r.entryYears.includes(Number(entry)));
  }
  function trackLabel(r) {
    const m = String(r.deptName || '').match(/[（(](.+?)[）)]/);
    return m ? m[1] : (r.deptName || r.dept);
  }
  async function loadRuleFor(dept, entry, track) {
    const list = rulesFor(dept, entry);
    const selected = list.find((r) => r.dept === track) || list[0];
    if (!selected) return null;
    if (!D.ruleCache[selected.file]) D.ruleCache[selected.file] = await getJSON('/data/' + selected.file);
    return D.ruleCache[selected.file];
  }
  async function loadMinorRuleFor(dept, entry, field) {
    if (!dept) return null;
    const program = D.minorsIndex.programs.find((p) => p.dept === dept && p.entryYears.includes(Number(entry)));
    if (!program) return null;
    if (!D.ruleCache[program.file]) D.ruleCache[program.file] = await getJSON('/data/' + program.file);
    const raw = D.ruleCache[program.file];
    if (!program.tracks.length) return raw;
    const trackKey = `${field}Track`;
    const selectedTrack = program.tracks.includes(state.profile[trackKey]) ? state.profile[trackKey] : program.tracks[0];
    state.profile[trackKey] = selectedTrack;
    const track = raw.tracks && raw.tracks[selectedTrack];
    return track ? { ...raw, ...track, trackName: selectedTrack, requirements: track.requirements || [] } : null;
  }
  /** 有分組的系所才顯示「組別」選單 */
  function renderTrackSelect() {
    const label = $('#p-track-label');
    if (!label) return;
    const p = state.profile;
    const list = rulesFor(p.dept, p.entry);
    label.hidden = list.length < 2;
    if (list.length < 2) return;
    $('#p-track').innerHTML = list.map((r) => `<option value="${h(r.dept)}">${h(trackLabel(r))}</option>`).join('');
    $('#p-track').value = (list.find((r) => r.dept === p.track) || list[0]).dept;
  }
  async function loadRule() {
    const p = state.profile;
    const [main, double, minor1, minor2] = await Promise.all([
      loadRuleFor(p.dept, p.entry, p.track),
      p.doubleMajor ? loadRuleFor(p.doubleMajor, p.entry, '') : null,
      loadMinorRuleFor(p.minor1, p.entry, 'minor1'),
      loadMinorRuleFor(p.minor2, p.entry, 'minor2'),
    ]);
    mainRule = main;
    doubleMajorRule = double;
    minorRules = { minor1, minor2 };
    doubleMajorRuleMissing = !!p.doubleMajor && !doubleMajorRule;
    minorRuleMissing = { minor1: !!p.minor1 && !minor1, minor2: !!p.minor2 && !minor2 };
    rule = A.combineRules(mainRule, doubleMajorRule, minor1, minor2);
    syncMinorTrackSelects();
  }

  function semCodes() {
    const y = state.profile.year;
    const codes = { 1: y + '1', 2: y + '2' };
    for (const c of Object.values(codes)) if (!D.catalog.sems[c]) D.catalog.sems[c] = S.indexSemester(c, [], false);
    return codes;
  }
  /** 依今天日期判斷正在上的學期：8–1 月為上學期、2–7 月為下學期（測試可用 window.__NCCU_TODAY__ 指定日期） */
  function currentSem() {
    const d = window.__NCCU_TODAY__ ? new Date(window.__NCCU_TODAY__) : new Date();
    const roc = d.getFullYear() - 1911, m = d.getMonth() + 1;
    if (m >= 8) return `${roc}1`;
    return m === 1 ? `${roc - 1}1` : `${roc - 1}2`;
  }
  function isCurrentTerm(t) { return semCodes()[t] === currentSem(); }
  /** 這次要排的學期；依「排課範圍」選取，可包含當學期。 */
  function activeTerms() {
    const t = state.profile.terms;
    return t === '1' ? [1] : t === '2' ? [2] : [1, 2];
  }
  function isActive(t) { return activeTerms().includes(t); }
  /** 去年同學期的學期代碼（1152 → 1142） */
  function lastYearSem(code) { return String(Number(code.slice(0, -1)) - 1) + code.slice(-1); }
  /**
   * 某學期實際用哪份開課資料：已公告就用當學期；
   * 未公告但去年同學期有資料 → 用去年的資料「預估」，並在畫面上標示。
   */
  function termInfo(t) {
    const code = semCodes()[t];
    const sd = D.catalog.sems[code];
    if (sd.published) return { code, dataCode: code, sd, estimated: false };
    const ref = lastYearSem(code);
    const rd = D.catalog.sems[ref];
    if (rd && rd.published) return { code, dataCode: ref, sd: rd, estimated: true };
    return { code, dataCode: code, sd, estimated: false };
  }
  function semData(term) { return termInfo(term).sd; }
  function termLabel(t) {
    const i = termInfo(t);
    return semLabel(i.code) + (i.estimated ? `（以${semLabel(i.dataCode)}資料預估）` : '');
  }
  function estimateNote(t) {
    const i = termInfo(t);
    return `${semLabel(i.code)}的開課資料學校還沒公告，先用去年同學期（${semLabel(i.dataCode)}）的開課班次排課。` +
      '實際開課科目、時間、教師可能不同，公告後請按「一鍵排課」重新排一次。';
  }
  function profileCtx() {
    const p = state.profile;
    const doubleShort = doubleMajorRule ? doubleMajorRule.deptShort : D.shortNames[p.doubleMajor];
    const minorShorts = Object.values(minorRules).filter(Boolean).map((minor) => minor.deptShort).filter(Boolean);
    return { dept: p.dept, short: (mainRule && mainRule.deptShort) || D.shortNames[p.dept] || '', grade: Number(p.grade),
      entry: Number(p.entry), extra: p.extra || 'none', priorityShorts: [...(doubleShort ? [doubleShort] : []), ...minorShorts],
      additionalPrograms: p.doubleMajor ? [{ dept: p.doubleMajor, short: doubleShort || '' }] : [] };
  }
  function ctx() {
    return { catalog: D.catalog, plan: state.plan, semCodes: { 1: termInfo(1).dataCode, 2: termInfo(2).dataCode }, realSemCodes: semCodes(),
      activeTerms: activeTerms(), termLabels: { 1: termLabel(1), 2: termLabel(2) },
      estimated: { 1: termInfo(1).estimated, 2: termInfo(2).estimated }, declinedEnroll: state.declinedEnroll || [],
      profile: profileCtx(), units: D.units, rule,
      records: N.enrichRecords(state.records, Object.values(D.catalog.sems), D.units),
      conditions: state.conditions, settings: state.settings };
  }
  /** 學則的每學期學分上下限（依年級與輔系／雙主修） */
  function officialLimits() { return N.creditLimits(state.profile.grade, state.profile.extra); }
  function unitName(code) { return (D.units[code] && D.units[code].name) || code || ''; }
  function genedCreditCondition(sec) {
    const domain = N.genedDomain(sec, D.units);
    if (!domain) return '';
    if (Number(state.profile.entry) < 109) {
      return `通識類別：${domain.label}（此入學年度未套用目前通識學分架構，請另行確認）`;
    }
    const limits = N.genedLimits(state.profile.dept).find((g) => g.key === domain.key);
    if (!limits) return `通識：${domain.label}領域；實際採計依通識課程架構及上限`;
    const range = limits.min === limits.max ? String(limits.max) : `${limits.min}–${limits.max}`;
    return `通識：${domain.label}領域 ${range} 學分；個人採計受領域上限與通識總數 ${N.GENED_TOTAL} 學分限制`;
  }
  function deptName() {
    const c = state.profile.dept;
    return (D.units[c] && D.units[c].name) || (rule && String(rule.deptName).replace(/[（(].*$/, '')) || c;
  }

  // ---------- 重新計算 ----------
  function plannedForAudit() {
    const out = [];
    const codes = semCodes();
    for (const t of [1, 2]) {
      for (const e of state.plan[t]) {
        // 已輸入修課紀錄的課不重複計算；未重排的當學期課視為修課中。
        if (!e.pending) {
          const s = semData(t).byId[e.id];
          if (s && (recordOf(t, s) || (!isActive(t) && isCurrentTerm(t)))) continue;
        }
        if (e.pending) {
          out.push({ key: `p:${t}:${e.key}`, id: e.key, name: e.name, credits: e.credits, unit: e.unit, target: e.target,
            sem: codes[t], pending: true });
        } else {
          const sec = semData(t).byId[e.id];
          if (sec) out.push({ key: `p:${t}:${sec.id}`, id: sec.id, code: sec.code, name: sec.name, credits: sec.credits, unit: sec.unit,
            target: sec.target, sem: codes[t], part: sec.part, core: sec.core });
        }
      }
    }
    return out;
  }
  /** 某學期課表上的班次，是否已在同學期的修課紀錄中 */
  function recordOf(t, sec) {
    const code = semCodes()[t];
    return state.records.find((r) => String(r.sem) === code && r.status !== STATUS.FAILED &&
      ((r.code && String(r.code).slice(0, 6) === sec.code) || U.normName(r.name) === U.normName(sec.name)));
  }
  /** 未納入重排的當學期課 = 正在修的課：沒輸入修課紀錄的，視為「修課中」 */
  function currentTermRecords() {
    const out = [];
    for (const t of [1, 2]) {
      if (!isCurrentTerm(t) || isActive(t)) continue;
      const sd = semData(t);
      for (const e of state.plan[t]) {
        const s = !e.pending && sd.byId[e.id];
        if (!s || recordOf(t, s)) continue;
        out.push({ id: 'cur:' + s.id, sem: semCodes()[t], code: s.id, name: s.name, credits: s.credits, unit: s.unit,
          status: STATUS.IN_PROGRESS, fromPlan: true });
      }
    }
    return out;
  }
  /** 修課紀錄＋當學期的課；用開課資料補上學期別、通識單位、核心標記（6 碼代碼或中文單位名稱也能正確判斷） */
  function allRecords() {
    return N.enrichRecords(state.records.concat(currentTermRecords()), Object.values(D.catalog.sems), D.units);
  }
  function assignOf(term, id) { return audit.assign[`p:${term}:${id}`] || audit.assign['r:cur:' + id] || {}; }
  function recompute() {
    analysis = S.analyze(ctx());
    audit = A.run(rule, allRecords(), plannedForAudit(), { dept: state.profile.dept, entry: state.profile.entry, units: D.units });
  }
  function renderAll() {
    recompute();
    renderCoverage();
    renderTermHint();
    renderRecords();
    renderProgress();
    renderChat();
    renderConditions();
    renderPlan();
    save();
  }

  // ---------- 1 基本資料 ----------
  function fillProfileSelects() {
    const excludedDepts = new Set(['100', '300', '400', '404']);
    const depts = Object.values(D.units).filter((u) => !excludedDepts.has(u.code) && /學院/.test(u.group) &&
      u.levels.includes('學士班') && /^[A-Z0-9]{3}$/i.test(u.code))
      .sort((a, b) => a.code.localeCompare(b.code));
    const opts = depts.map((u) => ({ code: u.code, name: u.name }));
    for (const r of D.rulesIndex.rules) {
      const b = baseDept(r.dept);
      if (excludedDepts.has(b)) continue;
      if (!opts.some((o) => o.code === b)) opts.push({ code: b, name: String(r.deptName || b).replace(/[（(].*$/, '') });
    }
    for (const r of D.minorsIndex.programs) {
      const b = baseDept(r.dept);
      if (excludedDepts.has(b)) continue;
      if (!opts.some((o) => o.code === b)) opts.push({ code: b, name: r.deptName || b });
    }
    opts.sort((a, b) => a.code.localeCompare(b.code));
    D.deptOptions = opts;
    $('#p-dept').innerHTML = opts.map((o) => `<option value="${o.code}">${o.code} ${h(o.name)}</option>`).join('');
    if (excludedDepts.has(state.profile.dept) || !opts.some((o) => o.code === state.profile.dept)) {
      state.profile.dept = opts.some((o) => o.code === '308') ? '308' : (opts[0] && opts[0].code) || '';
    }
    sanitizeExtraDepts(state.profile);
    if (!$('#p-track-label')) {
      $('#p-dept').parentElement.insertAdjacentHTML('afterend', '<label id="p-track-label" hidden>組別<select id="p-track"></select></label>');
    }
    const years = [];
    for (let y = 116; y >= 105; y--) years.push(y);
    $('#p-entry').innerHTML = years.map((y) => `<option value="${y}">${y} 學年度入學</option>`).join('');
    $('#p-grade').innerHTML = [1, 2, 3, 4, 5].map((g) => `<option value="${g}">大${'一二三四五'[g - 1]}</option>`).join('');
    const planYears = new Set(Object.keys(D.index.semesters).map((s) => s.slice(0, -1)));
    const maxY = Math.max(...[...planYears].map(Number));
    planYears.add(String(maxY + 1));
    const isPub = (code) => !!(D.index.semesters[code] && D.index.semesters[code].published);
    $('#p-year').innerHTML = [...planYears].sort().map((y) => {
      const st = [1, 2].map((t) => (isPub(y + t) ? '已公告' : isPub(lastYearSem(y + t)) ? '未公告，用去年資料預估' : '待公告'));
      return `<option value="${y}">${y} 學年（上${st[0]}／下${st[1]}）</option>`;
    }).join('');
    syncProfileInputs();
  }
  function syncProfileInputs() {
    const p = state.profile;
    $('#p-dept').value = p.dept; $('#p-entry').value = String(p.entry); renderTrackSelect();
    $('#p-grade').value = String(p.grade); $('#p-year').value = p.year;
    $('#p-terms').value = p.terms || 'both';
    $('#terms-note').textContent = `今天是 ${semLabel(currentSem())}：一鍵排課會依排課範圍安排課程；全學年課程上學期選了，下學期自動灌檔。`;
    syncExtraDeptSelects();
    $('#s-min').value = state.settings.minCredits; $('#s-max').value = state.settings.maxCredits;
    $('#s-nodes').value = state.settings.nodeLimit;
    $('#limits-note').textContent = `${officialLimits().text}；超過或不足要在期限內申請超修／減修`;
  }
  const EXTRA_DEPT_FIELDS = [
    { key: 'doubleMajor', id: 'p-double-major', label: '雙主修' },
    { key: 'minor1', id: 'p-minor1', label: '輔系 1' },
    { key: 'minor2', id: 'p-minor2', label: '輔系 2' },
  ];
  function sanitizeExtraDepts(profile) {
    const valid = new Set(D.deptOptions.map((o) => o.code));
    const used = new Set([profile.dept]);
    for (const field of EXTRA_DEPT_FIELDS) {
      const code = String(profile[field.key] || '');
      profile[field.key] = code && valid.has(code) && !used.has(code) ? code : '';
      if (profile[field.key]) used.add(profile[field.key]);
    }
    profile.extra = profile.doubleMajor ? 'double' : (profile.minor1 || profile.minor2 ? 'minor' : 'none');
  }
  function syncExtraDeptSelects() {
    const p = state.profile;
    sanitizeExtraDepts(p);
    for (const field of EXTRA_DEPT_FIELDS) {
      const otherValues = new Set([p.dept, ...EXTRA_DEPT_FIELDS.filter((x) => x.key !== field.key).map((x) => p[x.key])].filter(Boolean));
      const options = D.deptOptions.filter((o) => !otherValues.has(o.code) || o.code === p[field.key]);
      $(`#${field.id}`).innerHTML = `<option value="">請選擇</option>${options.map((o) =>
        `<option value="${h(o.code)}">${h(o.name)}</option>`).join('')}`;
      $(`#${field.id}`).value = p[field.key];
    }
    syncMinorTrackSelects();
  }
  function syncMinorTrackSelects() {
    for (const field of [{ key: 'minor1', trackKey: 'minor1Track' }, { key: 'minor2', trackKey: 'minor2Track' }]) {
      const wrapper = $(`#p-${field.key}-track-wrap`);
      const select = $(`#p-${field.key}-track`);
      const program = D.minorsIndex.programs.find((item) => item.dept === state.profile[field.key] &&
        item.entryYears.includes(Number(state.profile.entry)));
      const tracks = program ? program.tracks || [] : [];
      wrapper.hidden = tracks.length < 2;
      if (tracks.length < 2) {
        state.profile[field.trackKey] = '';
        continue;
      }
      if (!tracks.includes(state.profile[field.trackKey])) state.profile[field.trackKey] = tracks[0];
      select.innerHTML = tracks.map((track) => `<option value="${h(track)}">${h(track)}</option>`).join('');
      select.value = state.profile[field.trackKey];
    }
  }
  /** 年級或輔系／雙主修改變時：學分上下限若仍是舊的學則預設值，就跟著換成新的學則值 */
  function updateLimitDefaults(before) {
    const after = officialLimits();
    if (state.settings.minCredits === before.min) state.settings.minCredits = after.min;
    if (state.settings.maxCredits === before.max) state.settings.maxCredits = after.max;
    syncProfileInputs();
  }
  /** 「本系統套用的政大選課規定」：條列＋出處 */
  function renderSchoolRules() {
    $('#nccu-rules').innerHTML = `<summary>本系統套用的政大選課規定（${N.RULES.length} 條）</summary>
      <ol>${N.RULES.map((r) => `<li>${h(r)}</li>`).join('')}</ol>
      <p class="hint">出處：${N.SOURCES.map((s) => `<a href="${h(s.url)}" target="_blank" rel="noopener">${h(s.title)}</a>`).join('、')}。
      規定以教務處最新公告為準；系上另有規定（例如擋修、限本系）時以開課設定為準。</p>`;
  }

  /** 依修課紀錄最新的學期，建議要排哪一學年、哪幾個學期 */
  function termSuggestion() {
    const sems = state.records.map((r) => String(r.sem)).filter((s) => /^\d{3,4}$/.test(s)).sort((a, b) => Number(a) - Number(b));
    if (!sems.length) return null;
    const last = sems[sems.length - 1];
    const y = Number(last.slice(0, -1));
    const sug = last.slice(-1) === '1' ? { year: String(y), terms: '2' } : { year: String(y + 1), terms: 'both' };
    if (![...$('#p-year').options].some((o) => o.value === sug.year)) return null;
    // 已經是建議的規劃學年與排課範圍就不提示
    if (sug.year === String(state.profile.year) && activeTerms().join() === (sug.terms === '2' ? '2' : '1,2')) return null;
    return { ...sug, last, key: `${last}>${sug.year}-${sug.terms}` };
  }
  function renderTermHint() {
    const el = $('#term-hint');
    const sug = termSuggestion();
    if (!sug || state.termHintDismissed === sug.key) { el.hidden = true; return; }
    el.hidden = false;
    const target = sug.terms === '2' ? `只排 ${semLabel(sug.year + '2')}` : `改排 ${sug.year} 學年上下學期`;
    const pubNote = sug.terms === '2' && !(D.catalog.sems[sug.year + '2'] && D.catalog.sems[sug.year + '2'].published)
      ? `（還沒公告，會先用 ${semLabel(lastYearSem(sug.year + '2'))} 的開課資料預估）` : '';
    el.innerHTML = `💡 你的修課紀錄已經有 <b>${h(semLabel(sug.last))}</b> 的課程，建議<b>${h(target)}</b>${h(pubNote)}，
      這樣一鍵排課就不會再動到已經在修的學期。
      <div class="toolbar" style="margin:6px 0 0"><button class="btn small primary" data-act="term-hint-apply">${h(target)}</button>
      <button class="btn small ghost" data-act="term-hint-dismiss">維持目前設定</button></div>`;
  }
  function applyTermSuggestion() {
    const sug = termSuggestion();
    if (!sug) return;
    pushUndo();
    if (sug.year !== String(state.profile.year)) {
      state.profile.year = sug.year;
      state.plan = { 1: [], 2: [] };
    }
    state.profile.terms = sug.terms;
    state.lastRun = null;
    syncProfileInputs();
    renderAll();
  }

  function renderCoverage() {
    const el = $('#rule-coverage');
    const p = state.profile;
    const missingDoubleMajor = doubleMajorRuleMissing
      ? `<div class="notice warn"><b>尚未建立該雙主修學系規則資料：</b>${h(unitName(p.doubleMajor))} ${p.entry} 學年度入學目前無可用規則；已選本系規則仍可正常審核與排課。</div>` : '';
    const missingMinors = ['minor1', 'minor2'].filter((key) => minorRuleMissing[key]).map((key) =>
      `<div class="notice warn"><b>${key === 'minor1' ? '輔系 1' : '輔系 2'}：</b>該學系 115 學年度未開放輔系或尚未建置規則（${h(unitName(p[key]))}）；不影響本系及其他已載入規則的審核與排課。</div>`).join('');
    if (!rule) {
      el.className = 'notice warn';
      el.innerHTML = `<b>${h(deptName())} ${p.entry} 學年度入學：尚無可核對的畢業規則。</b><br>
        仍可使用全校查課、手動排課、衝堂檢查與匯出；畢業進度只加總學分，不判斷是否符合畢業條件。
        目前完整驗證的案例：風險管理與保險學系 113–115 學年度入學（112 學年度為部分規則）。${missingDoubleMajor}${missingMinors}`;
      return;
    }
    el.className = 'notice' + (rule.coverage === 'partial' ? ' warn' : '');
    const sourceLabels = (rule.sources || [rule]).map((source) => h(
      source.source && source.source.title || `${source.deptName || source.dept}${source.trackName ? `（${source.trackName}）` : ''}`)).join('、');
    const sourceLinks = (rule.sources || [rule]).map((source) => {
      const url = source.source && (source.source.url || source.source.registry);
      return url ? `<a href="${h(url)}" target="_blank" rel="noopener">${h(url)}</a>` : '';
    }).filter(Boolean).join('、');
    el.innerHTML = `<b>已套用畢業規則：</b>${sourceLabels}
      <span class="chip ${rule.coverage === 'full' ? 'ok' : 'warn'}">${rule.coverage === 'full' ? '已核對' : '部分規則'}</span><br>
      ${h(rule.coverageNote || '')}${sourceLinks ? `<br>來源：${sourceLinks}` : ''}${missingDoubleMajor}${missingMinors}`;
  }
  // ---------- 2 修課紀錄 ----------
  function parseUnit(v) {
    v = String(v || '').trim();
    return /^[0-9A-Z]{3}$/i.test(v) ? { unit: v.toUpperCase(), unitText: '' } : { unit: '', unitText: v };
  }
  const STATUS_ALIAS = { 通過: STATUS.PASSED, 及格: STATUS.PASSED, 修習中: STATUS.IN_PROGRESS, 修課中: STATUS.IN_PROGRESS,
    不及格: STATUS.FAILED, 抵免: STATUS.CREDITED, 認列: STATUS.CREDITED, 已抵免: STATUS.CREDITED };
  function normStatus(s) {
    s = String(s || '').trim();
    return STATUSES.includes(s) ? s : STATUS_ALIAS[s] || null;
  }

  function renderRecords() {
    const rows = state.records.slice().sort((a, b) => String(a.sem).localeCompare(String(b.sem)));
    $('#records-msg').innerHTML = state.records.length
      ? `${state.records.length} 筆紀錄${state.sampleLoaded ? '　<span class="chip warn">目前使用模擬資料（非真實成績）</span>' : ''}`
      : '尚無紀錄：可手動新增、匯入 CSV，或載入範例。';
    $('#records-table').innerHTML = `<thead><tr><th>學期</th><th>科目代碼</th><th>科目名稱</th><th>學分</th><th>開課單位</th><th>狀態</th><th>計入條件</th><th></th></tr></thead><tbody>` +
      rows.map((r) => {
        const a = audit.assign['r:' + r.id] || {};
        const cls = r.status === STATUS.PASSED || r.status === STATUS.CREDITED ? 'ok' : r.status === STATUS.FAILED ? 'bad' : 'warn';
        return `<tr><td>${h(r.sem)}</td><td>${h(r.code)}</td><td>${h(r.name)}</td><td>${fmtCredits(Number(r.credits))}</td>
          <td>${h(r.unit ? r.unit + ' ' + unitName(r.unit) : r.unitText)}</td><td><span class="chip ${cls}">${h(r.status)}</span></td>
          <td><button class="link" data-act="rec-detail" data-id="${r.id}">${h(a.reqName || a.note || '—')}</button></td>
          <td><button class="btn small" data-act="rec-edit" data-id="${r.id}">修改</button>
          <button class="btn small danger" data-act="rec-del" data-id="${r.id}">刪除</button></td></tr>`;
      }).join('') + '</tbody>';
  }

  function recordFromForm(fd) {
    const status = normStatus(fd.get('status'));
    const credits = Number(fd.get('credits'));
    const sem = String(fd.get('sem')).trim();
    const name = String(fd.get('name')).trim();
    if (!/^\d{3,4}$/.test(sem)) throw new Error('學期格式應為 1131 這類數字');
    if (!name) throw new Error('請填科目名稱');
    if (!(credits >= 0 && credits <= 12)) throw new Error('學分需在 0–12 之間');
    if (!status) throw new Error('狀態不正確');
    return { sem, code: String(fd.get('code') || '').trim(), name, credits, status, ...parseUnit(fd.get('unit')) };
  }

  async function importCSV(text, replace) {
    const rows = U.parseCSV(text);
    if (!rows.length) throw new Error('CSV 是空的');
    const head = rows[0].map((x) => x.trim());
    const col = (names) => head.findIndex((c) => names.includes(c));
    const idx = { sem: col(['學期', 'sem']), code: col(['科目代碼', '課號', 'code']), name: col(['科目名稱', '課名', 'name']),
      credits: col(['學分', 'credits']), unit: col(['開課單位', '單位', 'unit']), status: col(['狀態', 'status']) };
    if (idx.name < 0 || idx.credits < 0 || idx.status < 0 || idx.sem < 0) {
      throw new Error('CSV 標題列需包含：學期、科目名稱、學分、狀態（可選：科目代碼、開課單位）');
    }
    const ok = [], bad = [];
    rows.slice(1).forEach((r, i) => {
      const fd = new Map([['sem', r[idx.sem]], ['code', idx.code >= 0 ? r[idx.code] : ''], ['name', r[idx.name]],
        ['credits', r[idx.credits]], ['unit', idx.unit >= 0 ? r[idx.unit] : ''], ['status', r[idx.status]]]);
      try { ok.push(recordFromForm({ get: (k) => fd.get(k) || '' })); } catch (e) { bad.push(`第 ${i + 2} 列：${e.message}`); }
    });
    if (replace) state.records = [];
    for (const r of ok) state.records.push({ ...r, id: String(state.nextId++) });
    return { ok: ok.length, bad };
  }

  // ---------- 3 畢業進度 ----------
  function bar(done, ip, plan, total) {
    const pct = (x) => Math.max(0, Math.min(100, (x / total) * 100));
    return `<div class="bar"><span class="b-done" style="width:${pct(done)}%"></span><span class="b-ip" style="width:${pct(ip)}%"></span>
      <span class="b-plan" style="width:${pct(plan)}%"></span></div>`;
  }
  /** 通識（全校架構表）：各領域已修／修課中／規劃與應修範圍 */
  function genedHtml() {
    const g = audit.gened;
    if (!g || !g.applies) return `<div class="gened"><b>通識</b> <span class="hint">${h(state.profile.entry)} 學年度入學適用較早的通識架構，本系統未檢查，請另查。</span></div>`;
    const rows = g.domains.map((d) => {
      const got = d.done + d.inProgress + d.planned;
      const ok = d.done + d.inProgress >= d.min;
      const st = ok ? ['ok', '已達'] : got >= d.min ? ['info', '規劃後達到'] : ['bad', `仍缺 ${fmtCredits(d.min - got)}`];
      const over = got > d.max ? `<span class="chip warn">超過上限 ${d.max}，多的不計</span>` : '';
      return `<tr><td>${h(d.label)}</td><td>${d.min === d.max ? d.max : `${d.min}–${d.max}`}</td><td>${fmtCredits(d.done)}</td><td>${fmtCredits(d.inProgress)}</td>
        <td>${fmtCredits(d.planned)}</td><td>${d.min > 0 ? `<span class="chip ${st[0]}">${st[1]}</span>` : '<span class="hint">選修</span>'}${over}</td></tr>`;
    }).join('');
    return `<details class="gened" open><summary><b>通識</b>：已採計 ${fmtCredits(g.counted)} ／ ${g.total} 學分
        <span class="hint">（109 學年度起入學《通識課程架構表》；超過領域上限或總數 ${g.total} 的學分不計入畢業學分）</span></summary>
      <div class="table-wrap"><table class="data gened-table"><thead><tr><th>領域</th><th>應修</th><th>已完成</th><th>修課中</th><th>規劃</th><th>狀態</th></tr></thead><tbody>${rows}</tbody></table></div>
      <p class="hint">核心通識：人文、社會、自然中至少兩個不同領域各修一門。課表上已排 ${g.coreDomains.length ? g.coreDomains.map(h).join('、') : '0 個領域'}；修課紀錄看不出是否為核心通識，請自行確認。
        通識依開課單位（2S1–2S8）或科目代碼前 3 碼（031、032、041–046）判斷領域。</p></details>`;
  }
  function renderProgress() {
    const c = audit.credits;
    const sumEl = $('#progress-summary');
    const legend = `<div class="legend"><span><i style="background:var(--ok)"></i>已完成</span><span><i style="background:#e0a526"></i>修課中</span><span><i style="background:#6d8fc7"></i>本學年規劃</span></div>`;
    if (!rule) {
      sumEl.innerHTML = `<p>已完成 <b>${fmtCredits(c.done)}</b> 學分、修課中 ${fmtCredits(c.inProgress)}、本學年規劃 ${fmtCredits(c.planned)}。</p>
        <p class="hint">此系所／入學年度沒有可核對的畢業規則，無法判斷仍缺哪些課。</p>${genedHtml()}`;
      $('#progress-reqs').innerHTML = '';
      return;
    }
    const sourceTypes = (item) => item.req.sourceTypes || [item.req.sourceType || 'main'];
    const mainReqs = audit.reqs.filter((x) => sourceTypes(x).includes('main'));
    const doubleReqs = audit.reqs.filter((x) => sourceTypes(x).includes('double'));
    const minorReqs = {
      minor1: audit.reqs.filter((x) => sourceTypes(x).includes('minor1')),
      minor2: audit.reqs.filter((x) => sourceTypes(x).includes('minor2')),
    };
    const minorLabel = (key) => {
      const minor = minorRules[key];
      return `${key === 'minor1' ? '輔系 1' : '輔系 2'}（${unitName(state.profile[key])}${minor && minor.trackName ? `／${minor.trackName}` : ''}）`;
    };
    const kindReqs = (items, kind) => items.filter((x) => x.req.minorKind === kind);
    const minorCoreReqs = (items) => items.filter((x) => x.req.minorKind === 'required' || x.req.minorKind === 'prerequisite' ||
      x.req.minorKind === 'group');
    const reqTotals = (items) => items.reduce((sum, x) => ({
      done: sum.done + x.done,
      inProgress: sum.inProgress + x.inProgress,
      planned: sum.planned + x.planned,
      total: sum.total + x.req.credits,
    }), { done: 0, inProgress: 0, planned: 0, total: 0 });
    const reqProgress = (label, items) => {
      if (!items.length) return '';
      const progress = reqTotals(items);
      return `<div style="margin-top:8px"><b>${h(label)}</b>：已完成 ${fmtCredits(progress.done)}、修課中 ${fmtCredits(progress.inProgress)}、規劃 ${fmtCredits(progress.planned)} ／ 需 ${fmtCredits(progress.total)}
        ${bar(progress.done, progress.inProgress, progress.planned, progress.total)}</div>`;
    };
    const lackNow = audit.reqs.filter((x) => x.status !== 'done' && x.status !== 'inProgress');
    const lackAfter = audit.reqs.filter((x) => x.status === 'missing' || x.status === 'partial');
    const sumRemain = (list) => list.reduce((s, x) => s + (x.req.credits - x.done - x.inProgress - (list === lackAfter ? x.planned : 0)), 0);
    const lackGroup = (label, items) => {
      const missing = items.filter((x) => x.status !== 'done' && x.status !== 'inProgress');
      return items.length ? `<div class="lack"><b>${h(label)}</b> <span class="hint">共 ${missing.length} 科</span>
        <div class="chips">${missing.map((x) => `<span class="chip bad">${h(x.req.name)} ${fmtCredits(x.remaining)} 學分</span>`).join('') || '<span class="chip ok">無</span>'}</div></div>` : '';
    };
    const reqList = (label, items) => items.length ? `<h4>${h(label)}</h4><ul class="req-list">${items.map((x) => {
      const [status, cls] = STATUS_LABEL[x.status];
      const sug = x.req.suggest.length ? '建議' + x.req.suggest.map((s) => '一二三四'[s[0] - 1] + (s[2] === '1' ? '上' : '下')).join('、') : '';
      return `<li><button class="link" data-act="req-detail" data-id="${h(x.req.id)}">${h(x.req.name)}</button>
        <span class="hint">${x.req.credits} 學分 ${sug}</span><span class="chip ${cls}">${status}</span></li>`;
    }).join('')}</ul>` : '';
    sumEl.innerHTML = `
      <div><b>畢業總學分</b>：已完成 ${fmtCredits(c.done)}、修課中 ${fmtCredits(c.inProgress)}、本學年規劃 ${fmtCredits(c.planned)} ／ 需 ${c.total}
        ${bar(c.done, c.inProgress, c.planned, c.total)}
        <span class="hint">依規劃修畢後預計 ${fmtCredits(c.projected)} 學分，仍缺 ${fmtCredits(Math.max(0, c.total - c.projected))} 學分</span></div>
      ${mainRule ? reqProgress('本系必修進度', mainReqs) : ''}
      ${doubleMajorRule ? reqProgress(`雙主修（${unitName(state.profile.doubleMajor)}）必修進度`, doubleReqs) : ''}
      ${doubleMajorRuleMissing ? `<div class="notice warn">尚未建立該雙主修學系規則資料：${h(unitName(state.profile.doubleMajor))} ${state.profile.entry} 學年度入學。</div>` : ''}
      ${['minor1', 'minor2'].map((key) => minorRules[key]
        ? reqProgress(`${minorLabel(key)}必修、群修與選修進度`, minorReqs[key])
        : minorRuleMissing[key]
          ? `<div class="notice warn">${key === 'minor1' ? '輔系 1' : '輔系 2'}：該學系 115 學年度未開放輔系或尚未建置規則。</div>` : '').join('')}
      ${legend}
      ${genedHtml()}
      ${lackGroup('本系未修必修清單', mainReqs)}
      ${doubleMajorRule ? lackGroup(`雙主修（${unitName(state.profile.doubleMajor)}）未修必修清單`, doubleReqs) : ''}
      ${['minor1', 'minor2'].map((key) => minorRules[key]
        ? lackGroup(`${minorLabel(key)}未修必修／群修清單`, minorCoreReqs(minorReqs[key]))
        : '').join('')}
      <div class="lack"><b>目前仍缺</b> <span class="hint">未完成、也不在修課中，共 ${lackNow.length} 科 ${fmtCredits(sumRemain(lackNow))} 學分</span>
        <div class="chips">${lackNow.map((x) => `<span class="chip bad">${h(x.req.name)} ${fmtCredits(x.req.credits - x.done - x.inProgress)}</span>`).join('') || '<span class="chip ok">無</span>'}</div></div>
      ${c.planned > 0 ? `<div class="lack"><b>依本學年規劃修畢後仍缺</b> <span class="hint">共 ${lackAfter.length} 科 ${fmtCredits(sumRemain(lackAfter))} 學分</span>
        <div class="chips">${lackAfter.map((x) => `<span class="chip warn">${h(x.req.name)} ${fmtCredits(x.remaining)}</span>`).join('') || '<span class="chip ok">無</span>'}</div></div>`
        : '<p class="hint">排課後，這裡會顯示「依本學年規劃修畢後仍缺」的項目。</p>'}`;
    $('#progress-reqs').innerHTML = reqList('本系必修', mainReqs) +
      (doubleMajorRule ? reqList(`雙主修（${unitName(state.profile.doubleMajor)}）必修`, doubleReqs) : '') +
      ['minor1', 'minor2'].map((key) => {
        if (!minorRules[key]) return '';
        const label = minorLabel(key);
        return reqList(`${label}必修`, minorReqs[key].filter((x) => x.req.minorKind === 'required' || x.req.minorKind === 'prerequisite')) +
          reqList(`${label}群修`, kindReqs(minorReqs[key], 'group')) +
          reqList(`${label}選修`, kindReqs(minorReqs[key], 'elective'));
      }).join('') +
      ['minor1', 'minor2'].filter((key) => minorRuleMissing[key])
        .map((key) => `<div class="notice warn">${key === 'minor1' ? '輔系 1' : '輔系 2'}：該學系 115 學年度未開放輔系或尚未建置規則。</div>`).join('') +
      (doubleMajorRuleMissing ? `<div class="notice warn">尚未建立該雙主修學系規則資料。</div>` : '') +
      (rule.specialRules.length ? `<details><summary>修課特殊規定</summary><ol>${rule.specialRules.map((s) => `<li>${h(s)}</li>`).join('')}</ol></details>` : '');
  }

  // ---------- 4 AI ----------
  function condKey(c) {
    const semester = c.semester || 'all';
    const type = { forbid_time: 'time', avoid_time: 'time', must_include: 'include', prefer_keyword: 'include',
      must_exclude: 'exclude', avoid_keyword: 'exclude' }[c.type] || c.type;
    if (type === 'time') {
      const days = [...new Set((c.days || []).map(Number))].sort((a, b) => a - b);
      const periods = [...new Set((c.periods || []).map((p) => String(p).toUpperCase()))]
        .sort((a, b) => PERIODS.indexOf(a) - PERIODS.indexOf(b));
      return JSON.stringify([type, semester, days, periods]);
    }
    if (type === 'credit_range' || type === 'target_credits' || type === 'compact') {
      return JSON.stringify([type, semester, c.min, c.max, c.value]);
    }
    if (c.keyword != null) return JSON.stringify([type, semester, String(c.keyword).normalize('NFKC').trim().toLocaleLowerCase()]);
    return JSON.stringify([type, semester]);
  }
  function addConditions(hard, prefs) {
    const add = (kind, item) => {
      const key = condKey(item);
      state.conditions.hard = state.conditions.hard.filter((x) => condKey(x) !== key);
      state.conditions.prefs = state.conditions.prefs.filter((x) => condKey(x) !== key);
      state.conditions[kind].push(item);
    };
    hard.forEach((x) => add('hard', x));
    prefs.forEach((x) => add('prefs', x));
  }
  const SEM_TEXT = { all: '上下學期', 1: '上學期', 2: '下學期' };
  function condText(c) {
    return `${c.text}${c.semester && c.semester !== 'all' ? `（${SEM_TEXT[c.semester]}）` : ''}`;
  }

  function renderConditions() {
    const items = [...state.conditions.hard.map((c, i) => ({ c, i, kind: 'hard' })), ...state.conditions.prefs.map((c, i) => ({ c, i, kind: 'prefs' }))];
    $('#conditions-list').innerHTML = items.length ? items.map(({ c, i, kind }) =>
      `<li><span class="chip ${kind === 'hard' ? 'bad' : 'info'}">${kind === 'hard' ? '硬限制' : '偏好'}</span>
        <span class="grow">${h(condText(c))}</span>
        <button class="btn small ghost" data-act="cond-toggle" data-kind="${kind}" data-i="${i}">改為${kind === 'hard' ? '偏好' : '硬限制'}</button>
        <button class="btn small ghost danger" data-act="cond-del" data-kind="${kind}" data-i="${i}">移除</button></li>`).join('')
      : '<li class="hint">尚無條件。經 AI 辨識並確認，或用手動設定加入。</li>';
  }

  const SUGGESTIONS = ['這學年我該修哪些必修？', '週五不能排，早八盡量避開', '我想多修一點統計，每學期大概 20 學分', '目前的課表有什麼問題？'];
  const ERROR_HELP = {
    missing_config: '還沒連上 AI。請按右上角「⚙ AI 設定」貼上免費金鑰（約 2 分鐘）。',
    auth_failed: '金鑰無效或已失效，請到「⚙ AI 設定」重新貼上。',
    model_not_found: '找不到這個模型，請到「⚙ AI 設定」換一個模型。',
    rate_limited: '免費方案暫時達到使用上限，稍等一分鐘再重試。',
    model_busy: '這個模型目前太多人使用（備援模型也忙碌）。稍等一下再按重試，或到「⚙ AI 設定」換成推薦的模型。',
    timeout: '模型想太久沒有回應。請按重試，或到「⚙ AI 設定」換成推薦的 lite 模型（速度較快）。',
    bad_format: '模型這次沒有照格式回答。請按重試；如果一直發生，到「⚙ AI 設定」換成推薦的模型。',
  };

  function renderChat() {
    const log = $('#chat-log');
    const intro = aiStatus && aiStatus.configured
      ? '嗨！我是排課助理 👋 你可以直接跟我說排課需求（哪天不能排、想避開早八、想修什麼），也可以問我「這學年該修哪些必修？」「課表有什麼問題？」。我會把需求整理成條件，你確認後就會套用到排課。'
      : '嗨！我是排課助理 👋 目前還沒連上 AI 模型。請先完成上方的「AI 設定」（貼上免費金鑰），就可以開始聊天了。';
    const msgs = [`<div class="msg assistant">${h(intro)}</div>`].concat(state.chat.map((m) =>
      `<div class="msg ${m.role}">${h(m.content)}${m.note ? `<div class="msg-note">${h(m.note)}</div>` : ''}</div>`));
    if (aiBusy) msgs.push('<div class="msg assistant typing"><span></span><span></span><span></span></div>');
    log.innerHTML = msgs.join('');
    log.scrollTop = log.scrollHeight;

    const last = state.chat[state.chat.length - 1];
    let chips = [];
    if (!state.chat.length) chips = SUGGESTIONS.map((s) => `<button class="chip-btn" data-act="chat-suggest" data-text="${h(s)}">${h(s)}</button>`);
    else if (last && last.role === 'assistant' && last.questions && last.questions.length) {
      chips = last.questions.map((q) => `<button class="chip-btn question" data-act="ai-answer" data-q="${h(q)}">回答：${h(q)}</button>`);
    }
    $('#chat-suggest').innerHTML = chips.join('');

    const err = $('#ai-error');
    if (state.aiError) {
      err.hidden = false;
      const e = state.aiError;
      err.innerHTML = `<b>AI 沒有回應（${h(e.code)}）</b>：${h(ERROR_HELP[e.code] || e.message)}<br>
        ${e.retryable !== false ? '<button class="btn small" data-act="ai-retry">重試</button>' : ''}
        ${['missing_config', 'auth_failed', 'model_not_found'].includes(e.code) ? '<button class="btn small primary" data-act="ai-open-setup">開啟 AI 設定</button>' : ''}
        <button class="btn small" data-act="ai-manual">先用手動設定條件</button>`;
    } else err.hidden = true;
    renderAIResult();
  }

  function renderAIResult() {
    const box = $('#ai-result');
    const p = state.aiPending;
    if (!p || (!p.hard.length && !p.prefs.length)) { box.hidden = true; return; }
    box.hidden = false;
    const row = (c, kind, i) => {
      return `<div class="ai-item"><input type="checkbox" data-act="ai-keep" data-kind="${kind}" data-i="${i}" ${c.keep ? 'checked' : ''}>
        <span class="chip ${kind === 'hard' ? 'bad' : 'info'}">${kind === 'hard' ? '硬限制' : '偏好'}</span>
        <span>${h(c.text)}</span>
        <select data-act="ai-sem" data-kind="${kind}" data-i="${i}">${['all', '1', '2'].map((s) => `<option value="${s}" ${c.semester === s ? 'selected' : ''}>${SEM_TEXT[s]}</option>`).join('')}</select>
        <button class="btn small ghost" data-act="ai-swap" data-kind="${kind}" data-i="${i}">改為${kind === 'hard' ? '偏好' : '硬限制'}</button></div>`;
    };
    box.innerHTML = `<b>AI 從對話整理出的排課條件</b>　<span class="hint">勾選要用的條件、確認學期，再按套用（已由 Python 驗證）</span>
      ${p.hard.length ? `<div class="ai-group"><span class="ai-group-title">一定要遵守（硬限制）</span>${p.hard.map((c, i) => row(c, 'hard', i)).join('')}</div>` : ''}
      ${p.prefs.length ? `<div class="ai-group"><span class="ai-group-title">盡量做到（偏好）</span>${p.prefs.map((c, i) => row(c, 'prefs', i)).join('')}</div>` : ''}
      ${p.warnings && p.warnings.length ? `<p class="hint">驗證時略過：${p.warnings.map(h).join('；')}</p>` : ''}
      <div class="toolbar" style="margin:8px 0 0"><button class="btn primary" data-act="ai-confirm">套用勾選的條件並重新排課</button>
      <button class="btn ghost" data-act="ai-dismiss">先不要</button></div>`;
  }

  /** 給 AI 的排課摘要：系級、進度、課表、未排入原因（不含學號、姓名、成績） */
  function aiContext() {
    const semStatus = (t) => {
      if (isCurrentTerm(t)) return '當學期（可依排課範圍重新安排）';
      if (!isActive(t)) return '不在這次排課範圍';
      const i = termInfo(t);
      return i.sd.published && !i.estimated ? '已公告' : i.estimated ? `未公告，暫用 ${i.dataCode} 去年同學期資料預估` : '待公告';
    };
    const ctxObj = {
      dept_name: deptName(), grade: Number(state.profile.grade), entry_year: Number(state.profile.entry),
      planning_year: Number(state.profile.year), rule_coverage: rule ? rule.coverage : 'none',
      credits_done: audit.credits.done,
      semester_status: { 上學期: semStatus(1), 下學期: semStatus(2) },
      current_credit_range: { min: state.settings.minCredits, max: state.settings.maxCredits },
      official_credit_limits: { min: officialLimits().min, max: officialLimits().max },
    };
    if (audit.gened && audit.gened.applies) {
      ctxObj.gened_missing = audit.gened.domains.filter((d) => d.min > 0 && d.done + d.inProgress + d.planned < d.min)
        .map((d) => `${d.label}還差 ${fmtCredits(d.min - d.done - d.inProgress - d.planned)} 學分`);
    }
    if (rule) {
      ctxObj.credits_needed = Math.max(0, rule.totalCredits - audit.credits.done - audit.credits.inProgress);
      ctxObj.missing_required = audit.reqs.filter((x) => x.status !== 'done' && x.status !== 'inProgress').map((x) => x.req.name);
      ctxObj.suggested_this_year = audit.reqs.filter((x) => x.status !== 'done' && A.dueSemesters(x.req, Number(state.profile.grade))).map((x) => x.req.name);
      // 本學年各必修的開課情形（程式查出來的，AI 不必猜）
      const prof = profileCtx();
      ctxObj.offered_required = audit.reqs.filter((x) => x.status !== 'done' && x.status !== 'inProgress').slice(0, 20).map((x) => {
        const parts = activeTerms().map((t) => {
          const sd = semData(t);
          if (!sd.published) return `${TERM_NAME[t]}待公告`;
          const secs = sd.sections.filter((s) => { const m = A.matchRequirement(rule, s); return m && m.req === x.req; });
          const ok = secs.filter((s) => S.eligibility(s, prof, D.units).level !== 'blocked');
          return `${TERM_NAME[t]}${ok.length ? ok.length + '班可修（如 ' + ok.slice(0, 2).map((s) => s.time).join('、') + '）' : secs.length ? '有開但資格不符' : '未開'}`;
        });
        return `${x.req.name}：${parts.join('，')}`;
      });
    }
    ctxObj.current_plan = {};
    for (const t of [1, 2].filter((x) => isActive(x) || state.plan[x].length)) {
      const sd = semData(t);
      ctxObj.current_plan[TERM_NAME[t] + (isCurrentTerm(t) ? '（當學期，正在修）' : '')] = state.plan[t].map((e) => {
        if (e.pending) return `${e.name}（待公告）`;
        const s = sd.byId[e.id];
        return s ? `${s.name} ${s.time || '時間未定'} ${fmtCredits(s.credits)}學分${e.origin === 'auto-enroll' ? (e.guan ? ' 必修灌檔' : ' 自動灌檔') : e.locked ? ' 已鎖定' : ''}` : '';
      }).filter(Boolean);
      const an = analysis[t];
      if (an.conflicts.length) ctxObj.current_plan[TERM_NAME[t] + '問題'] = an.conflicts.map((c) => `${sd.byId[c.ids[0]].name} 與 ${sd.byId[c.ids[1]].name} 衝堂`);
    }
    if (state.lastRun && state.lastRun.unscheduled) {
      ctxObj.unscheduled = state.lastRun.unscheduled.map((u) => `${u.label}：${u.reasons.join('；')}`.slice(0, 110));
    }
    return ctxObj;
  }

  function historyFor(m) {
    if (m.role !== 'assistant') return { role: m.role, content: m.content };
    const extra = [];
    if (m.questions && m.questions.length) extra.push('（我追問：' + m.questions.join(' / ') + '）');
    if (m.note) extra.push('（' + m.note + '）');
    return { role: 'assistant', content: [m.content, ...extra].join('\n') };
  }

  async function sendChat(text, isRetry) {
    if (aiBusy) return;
    if (!isRetry) state.chat.push({ role: 'user', content: text });
    const history = state.chat.slice(0, -1).filter((m) => m.role !== 'system').map(historyFor);
    state.aiError = null;
    aiBusy = true;
    $('#chat-send').disabled = true;
    $('#chat-send').textContent = 'AI 回覆中…';
    renderChat();
    const resp = await window.AI.followUp({ message: text, history, context: aiContext(),
      confirmed: { hard_constraints: state.conditions.hard, preferences: state.conditions.prefs } });
    aiBusy = false;
    $('#chat-send').disabled = false;
    $('#chat-send').textContent = '送出';
    if (resp.ok) {
      const r = resp.result;
      const found = r.hard_constraints.length + r.preferences.length;
      if (found) {
        // 與尚未確認的條件合併（同類條件以新的為準）
        const prev = state.aiPending || { hard: [], prefs: [] };
        const incoming = [
          ...r.preferences.map((c) => ({ ...c, keep: true, kind: 'prefs' })),
          ...r.hard_constraints.map((c) => ({ ...c, keep: true, kind: 'hard' })),
        ];
        const incomingKeys = new Set(incoming.map(condKey));
        const merged = new Map();
        for (const item of [...prev.hard.map((c) => ({ ...c, kind: 'hard' })),
          ...prev.prefs.map((c) => ({ ...c, kind: 'prefs' }))]) {
          const key = condKey(item);
          if (!incomingKeys.has(key) && !merged.has(key)) merged.set(key, item);
        }
        for (const item of incoming) merged.set(condKey(item), item);
        state.aiPending = { warnings: r.warnings, model: r.model,
          hard: [...merged.values()].filter((c) => c.kind === 'hard').map(({ kind, ...c }) => c),
          prefs: [...merged.values()].filter((c) => c.kind === 'prefs').map(({ kind, ...c }) => c) };
      }
      let note = found ? `整理出 ${found} 項條件：${[...r.hard_constraints, ...r.preferences].map((c) => c.text).join('、')}（請在下方確認）` : '';
      if (r.fallback_from) note = [note, `（${r.fallback_from} 忙碌，這次改用 ${r.model} 回答）`].filter(Boolean).join('\n');
      state.chat.push({ role: 'assistant', content: r.reply || (found ? '我把你的需求整理成下面的條件了。' : '我還不太確定你的需求，可以再多說一點嗎？'),
        questions: r.questions, note });
    } else {
      state.aiError = { ...resp.error, lastMessage: text };
      if (['missing_config', 'auth_failed', 'model_not_found'].includes(resp.error.code)) showSetup(true);
    }
    renderAll();
  }

  // ---------- AI 設定 ----------
  let aiStatus = null;
  let modelsLoaded = false;
  async function showSetup(open) {
    $('#ai-setup').hidden = !open;
    if (open && aiStatus && aiStatus.has_key && !modelsLoaded && aiStatus.provider === $('#ai-provider').value) {
      modelsLoaded = true;
      const ms = await window.AI.models();
      if (ms.ok) {
        const rec = ((aiStatus.presets[aiStatus.provider] || {}).recommended || []).filter((m) => ms.models.includes(m));
        renderModelOptions(ms.models, rec, aiStatus.model);
      }
    }
  }
  function fillProviders() {
    const presets = (aiStatus && aiStatus.presets) || {};
    const sel = $('#ai-provider');
    sel.innerHTML = Object.entries(presets).map(([k, p]) => `<option value="${k}">${h(p.label)}</option>`).join('');
    sel.value = aiStatus && aiStatus.provider && presets[aiStatus.provider] ? aiStatus.provider : 'gemini';
    onProviderChange();
  }
  function onProviderChange() {
    const p = aiStatus.presets[$('#ai-provider').value];
    $('#ai-key-link').href = p.key_url;
    $('#ai-key-help').textContent = {
      gemini: '（用 Google 帳號登入 → 按「Create API key」→ 複製）',
      groq: '（註冊登入 → Create API Key → 複製）',
      openrouter: '（註冊登入 → Create Key → 複製；模型請選 :free 結尾的）',
    }[$('#ai-provider').value] || '';
    const cur = aiStatus.provider === $('#ai-provider').value ? aiStatus.model : p.model;
    $('#ai-model').innerHTML = cur ? `<option>${h(cur)}</option>` : '<option value="">（儲存金鑰後載入清單）</option>';
    $('#ai-key').placeholder = aiStatus.has_key && aiStatus.provider === $('#ai-provider').value ? '已設定（留空＝沿用目前金鑰）' : '貼上 API 金鑰';
  }
  function renderModelOptions(all, rec, chosen) {
    const opt = (m, note) => `<option value="${h(m)}" ${m === chosen ? 'selected' : ''}>${h(m)}${note}</option>`;
    const others = all.filter((m) => !rec.includes(m));
    $('#ai-model').innerHTML =
      (rec.length ? `<optgroup label="推薦（速度快、格式穩定）">${rec.map((m, i) => opt(m, i === 0 ? '（預設）' : '')).join('')}</optgroup>` : '') +
      (others.length ? `<optgroup label="其他（可能較慢或不穩定）">${others.map((m) => opt(m, '')).join('')}</optgroup>` : '');
  }
  async function saveSetup() {
    const msg = $('#ai-setup-msg');
    const provider = $('#ai-provider').value;
    const model = $('#ai-model-custom').value.trim() || $('#ai-model').value;
    msg.textContent = '儲存中…';
    let r = await window.AI.saveConfig({ provider, api_key: $('#ai-key').value.trim(), model });
    if (!r.ok) { msg.textContent = '❌ ' + r.error.message; return; }
    $('#ai-key').value = '';
    msg.textContent = '已儲存，正在取得模型清單…';
    const ms = await window.AI.models();
    if (!ms.ok) { msg.textContent = '❌ ' + ms.error.message; await refreshAIStatus(); return; }
    const rec = ((aiStatus.presets[provider] || {}).recommended || []).filter((m) => ms.models.includes(m));
    let chosen = model;
    if (!ms.models.includes(chosen) && !$('#ai-model-custom').value.trim()) {
      chosen = rec[0] || ms.models.find((m) => /:free$/.test(m)) || ms.models[0] || chosen;
      if (chosen !== model) r = await window.AI.saveConfig({ provider, api_key: '', model: chosen });
    }
    renderModelOptions(ms.models, rec, chosen);
    msg.textContent = `測試模型 ${chosen}…`;
    const t = await window.AI.followUp({ message: '你好，請用一句話自我介紹。', history: [], context: {}, confirmed: {} });
    await refreshAIStatus();
    if (t.ok) {
      msg.textContent = '✅ 連線成功！';
      state.aiError = null;
      setTimeout(() => showSetup(false), 1200);
      renderChat();
    } else {
      msg.textContent = `❌ 測試失敗（${t.error.code}）：${ERROR_HELP[t.error.code] || t.error.message}　可以換一個模型再試。`;
    }
  }

  function confirmAI() {
    const p = state.aiPending;
    const strip = (c) => { const { keep, ...rest } = c; return rest; };
    const hard = p.hard.filter((c) => c.keep).map(strip);
    const prefs = p.prefs.filter((c) => c.keep).map(strip);
    addConditions(hard, prefs);
    state.aiPending = null;
    state.chat.push({ role: 'system', content: `已確認 ${hard.length} 項硬限制、${prefs.length} 項偏好，並重新排課（保留鎖定班次）` });
    runAuto();
  }

  function swapKind(c) {
    const map = { forbid_time: 'avoid_time', avoid_time: 'forbid_time',
      must_include: 'prefer_keyword', prefer_keyword: 'must_include',
      must_exclude: 'avoid_keyword', avoid_keyword: 'must_exclude' };
    const type = map[c.type] || c.type;
    const n = { ...c, type };
    if (type === 'forbid_time' || type === 'avoid_time') {
      const days = (c.days || []).map((d) => '週' + DAYS[d - 1]).join('、');
      const periods = (c.periods || []).length ? `第${c.periods.join('')}節` : '整天';
      n.text = `${type === 'forbid_time' ? '禁排 ' : '盡量避開 '}${days}${periods}`;
    } else if (['must_include', 'prefer_keyword', 'must_exclude', 'avoid_keyword'].includes(type)) {
      n.text = {
        must_include: `必排含「${c.keyword}」的課`,
        prefer_keyword: `偏好「${c.keyword}」相關課程`,
        must_exclude: `不排含「${c.keyword}」的課`,
        avoid_keyword: `盡量避開含「${c.keyword}」的課`,
      }[type];
    }
    return n;
  }

  function moveCondition(collections, kind, index) {
    const from = collections[kind];
    const [item] = from.splice(index, 1);
    if (!item) return;
    const nextKind = kind === 'hard' ? 'prefs' : 'hard';
    const next = swapKind(item);
    if (!collections[nextKind].some((c) => condKey(c) === condKey(next))) collections[nextKind].push(next);
  }

  function manualCondition(form) {
    const fd = new FormData(form);
    const type = fd.get('type');
    const semester = fd.get('semester');
    const days = [...form.querySelectorAll('input[name=day]:checked')].map((x) => Number(x.value));
    const periods = [...form.querySelectorAll('input[name=period]:checked')].map((x) => x.value);
    const num = (k) => (fd.get(k) === '' ? null : Number(fd.get(k)));
    const kw = String(fd.get('keyword') || '').trim();
    const dayText = () => days.map((d) => '週' + DAYS[d - 1]).join('、') + (periods.length ? `第${periods.join('')}節` : '整天');
    let c;
    if (type === 'forbid_time' || type === 'avoid_time') {
      if (!days.length) throw new Error('請勾選星期');
      c = { type, days, periods, semester, text: (type === 'forbid_time' ? '禁排 ' : '盡量避開 ') + dayText() };
      if (type === 'avoid_time') c.weight = 3;
    } else if (type === 'credit_range') {
      const min = num('min'), max = num('max');
      if (min == null && max == null) throw new Error('請填學分下限或上限');
      if ([min, max].some((x) => x != null && (x < 0 || x > 31))) throw new Error('學分需在 0–31（雙主修上限 31）');
      if (min != null && max != null && min > max) throw new Error('下限不可大於上限');
      c = { type, min, max, semester, text: `學分 ${min ?? 0}–${max ?? officialLimits().max}` };
    } else if (['must_include', 'must_exclude', 'prefer_keyword'].includes(type)) {
      if (!kw) throw new Error('請填關鍵字');
      c = { type, keyword: kw, semester, text: { must_include: '必排含', must_exclude: '不排含', prefer_keyword: '偏好' }[type] + `「${kw}」的課` };
      if (type === 'prefer_keyword') c.weight = 3;
    } else if (type === 'target_credits') {
      const v = num('max');
      if (!(v >= 1 && v <= 31)) throw new Error('請在「上限／目標」填 1–31');
      c = { type, value: v, semester, text: `目標每學期約 ${v} 學分` };
    } else c = { type: 'compact', weight: 2, semester, text: '課程集中、少空堂' };
    const hard = ['forbid_time', 'credit_range', 'must_include', 'must_exclude'].includes(type);
    addConditions(hard ? [c] : [], hard ? [] : [c]);
  }

  // ---------- 5 課表 ----------
  function pushUndo() {
    state.undo.push(JSON.stringify({ year: state.profile.year, terms: state.profile.terms, plan: state.plan, lastRun: state.lastRun,
      declinedEnroll: state.declinedEnroll || [] }));
    if (state.undo.length > 30) state.undo.shift();
  }
  function undo() {
    const s = state.undo.pop();
    if (!s) return alert('沒有可以復原的編輯');
    const snap = JSON.parse(s);
    state.profile.year = snap.year;
    if (snap.terms) state.profile.terms = snap.terms;
    state.plan = snap.plan;
    state.lastRun = snap.lastRun;
    if (snap.declinedEnroll) state.declinedEnroll = migrateDeclined(snap.declinedEnroll, snap.year);
    syncProfileInputs();
    renderAll();
  }

  function runAuto() {
  if (!activeTerms().length) {
    alert('請選擇要排課的學期。');
    return;
  }

  const c = ctx();

  // 產生多個可行方案
  let opts;
  try {
    opts = S.autoScheduleOptions(c, 5);
  } catch (error) {
    console.error('一鍵排課失敗', error);
    alert(`排課時發生錯誤：${error.message}`);
    return;
  }
  if (!opts || !opts.length) {
    alert('目前沒有找到可用的排課方案，請調整排課範圍或條件後重試。');
    return;
  }
  const res = opts[0];

  if (!res.ok) {
    const conflicts = res.lockConflicts || [];
    const conditionConflicts = res.conditionConflicts || [];
    state.lastRun = {
      at: Date.now(),
      lockConflicts: conflicts,
      conditionConflicts,
      error: conflicts.length || conditionConflicts.length ? '' : '目前無法產生排課方案，請檢查課程資料及排課條件。',
    };

    state.options = null;

    // 顯示鎖定課程之間的衝堂
    if (conditionConflicts.length) {
      const messages = conditionConflicts.map((x) =>
        `【${TERM_NAME[x.term]}】「${x.name}」已鎖定在禁排時段 ${x.slots.join('、')}`);
      alert(
        '現有鎖定課程與硬限制衝突，因此沒有套用不符合條件的方案。\n\n' +
        messages.join('\n') +
        '\n\n請先解除或更換衝突課程，再重新排課。'
      );
    } else if (conflicts.length) {
      const messages = conflicts.map((x) => {
        const names = x.names || ['未知課程', '未知課程'];
        const slots = x.slots && x.slots.length
          ? `衝堂時段：${x.slots.join('、')}`
          : x.dup
            ? '重複安排同一科目'
            : '課程條件衝突';

        return `【${TERM_NAME[x.term]}】${names[0]} 與 ${names[1]}：${slots}`;
      });

      alert(
        '指定課程之間發生衝突，系統沒有刪除任何指定課程。\n\n' +
        messages.join('\n\n') +
        '\n\n請自行更換其中一門課程，再重新排課。'
      );
    } else {
      alert('目前無法產生排課方案，請檢查課程資料及排課條件。');
    }

  } else {
    pushUndo();
    applyRun(res);

    const terms = activeTerms();

    state.options = {
      key: optionsKey(),
      at: Date.now(),
      ai: null,
      list: opts.map((r, i) => ({
        id: i + 1,
        plan: JSON.parse(JSON.stringify({
          1: r.plan[1],
          2: r.plan[2]
        })),
        run: runInfo(r),
        stats: S.planStats(c, r.plan, terms)
      }))
    };
  }

  renderAll();

  document.getElementById('plan-card').scrollIntoView({
    behavior: 'smooth',
    block: 'start'
  });

  if (
    state.options &&
    state.options.list.length > 1 &&
    aiStatus &&
    aiStatus.configured
  ) {
    rankWithAI();
  }
}
  function runInfo(res) {
    return { unscheduled: res.unscheduled, creditGaps: res.creditGaps, enrollMissing: res.enrollMissing, truncated: res.truncated,
      nodes: res.nodes, nodeLimit: res.nodeLimit, searched: res.searched };
  }
  /** 把排課結果放進課表（不在排課範圍的學期維持原狀） */
  function applyRun(res) {
    state.plan = { 1: isActive(1) ? res.plan[1] : state.plan[1], 2: isActive(2) ? res.plan[2] : state.plan[2] };
    state.lastRun = { at: Date.now(), ...runInfo(res),
      frozen: [1, 2].filter((t) => !isActive(t)).map((t) => semLabel(semCodes()[t]) + (isCurrentTerm(t) ? '（當學期）' : '')),
      conditionsUsed: [...state.conditions.hard, ...state.conditions.prefs].map(condText) };
  }

  // ---------- 多個排課方案（比較、AI 挑前三名） ----------
  function optionsKey() { return `${state.profile.year}|${activeTerms().join(',')}`; }
  function currentOptions() { return state.options && state.options.key === optionsKey() ? state.options : null; }
  function applyOption(id) {
    const o = currentOptions();
    const opt = o && o.list.find((x) => x.id === id);
    if (!opt) return;
    pushUndo();
    applyRun({ plan: JSON.parse(JSON.stringify(opt.plan)), ...opt.run });
    renderAll();
    document.getElementById('term-1').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  const DAY_FULL = (d) => '週' + d;
  /** 方案的特色標籤（和其他方案比較） */
  function optionTags(opt, all) {
    const terms = activeTerms().filter((t) => opt.stats[t] && opt.stats[t].published);
    if (!terms.length) return [];
    const sum = (o, k) => terms.reduce((a, t) => a + ((o.stats[t] || {})[k] || 0), 0);
    const tags = [];
    const free = ['一', '二', '三', '四', '五'].filter((d) => terms.every((t) => opt.stats[t].freeDays.includes(d)));
    if (free.length) tags.push(free.map(DAY_FULL).join('、') + '沒課');
    if (sum(opt, 'early') === 0) tags.push('沒有早八');
    if (sum(opt, 'evening') > 0) tags.push('有晚上的課');
    const best = (k, fewer = true) => all.length > 1 && all.every((o) => (fewer ? sum(o, k) >= sum(opt, k) : sum(o, k) <= sum(opt, k))) &&
      all.some((o) => sum(o, k) !== sum(opt, k));
    if (best('gaps')) tags.push('空堂最少');
    if (best('days')) tags.push('上課天數最少');
    if (best('credits', false)) tags.push('學分最多');
    const pc = sum(opt, 'pendingChecks');
    if (pc) tags.push(`${pc} 門需確認資格`);
    return tags;
  }
  function optionLines(opt) {
    const out = {};
    for (const t of activeTerms()) {
      const sd = semData(t);
      out[TERM_NAME[t]] = (opt.plan[t] || []).map((e) => {
        if (e.pending) return `${e.label || e.name}（待公告）`;
        const s = sd.byId[e.id];
        return s ? `${s.name} ${s.time || '時間未定'}${e.origin === 'auto-enroll' ? '（灌檔）' : e.origin === 'auto-gened' ? '（自動通識）' : ''}` : '';
      }).filter(Boolean);
    }
    return out;
  }
  async function rankWithAI() {
    const o = currentOptions();
    if (!o || o.list.length < 2) return;
    o.ai = { busy: true };
    renderOptions();
    const stats = (opt) => {
      const s = {};
      for (const t of activeTerms()) {
        const x = opt.stats[t];
        if (!x) continue;
        const n = TERM_NAME[t];
        s[n + '學分'] = x.credits;
        if (!x.published) continue;
        s[n + '上課天數'] = x.days;
        s[n + '沒課的平日'] = x.freeDays.map(DAY_FULL).join('、') || '無';
        s[n + '早八天數'] = x.early;
        s[n + '晚上有課天數'] = x.evening;
        s[n + '空堂節數'] = x.gaps;
        s[n + '需確認資格'] = x.pendingChecks;
      }
      return s;
    };
    const payload = {
      options: o.list.map((opt) => ({ id: opt.id, terms: optionLines(opt), stats: stats(opt), tags: optionTags(opt, o.list) })),
      conditions: [...state.conditions.hard, ...state.conditions.prefs].map(condText),
      wishes: state.chat.filter((m) => m.role === 'user').slice(-8).map((m) => m.content),
    };
    const r = await window.AI.rank(payload);
    if (state.options !== o) return; // 期間又重排了
    o.ai = r.ok ? { ranking: r.result.ranking, comment: r.result.comment, model: r.result.model } : { error: r.error.message };
    save();
    renderOptions();
  }

  /** 每門課固定一個顏色（課表格子、方案縮圖共用） */
  const PALETTE = ['#4f6bed', '#e8743b', '#19a979', '#d64c8a', '#8a63d2', '#c9a227', '#1f9bb5', '#d9534f', '#5b8c3a', '#b5651d'];
  function colorOf(key) {
    let x = 0;
    for (const ch of String(key)) x = (x * 31 + ch.charCodeAt(0)) >>> 0;
    return PALETTE[x % PALETTE.length];
  }
  function miniGrid(term, plan) {
    const sd = semData(term);
    const cell = {};
    for (const e of plan[term] || []) {
      const s = !e.pending && sd.byId[e.id];
      if (!s) continue;
      for (const k of S.effectiveSlots(s, sd)) (cell[k] = cell[k] || []).push(s);
    }
    const used = Object.keys(cell);
    const days = DAYS.filter((d, i) => i < 5 || used.some((k) => k[0] === d));
    const periods = PERIODS.filter((p) => !['A', 'B', 'C', 'E', 'F', 'G'].includes(p) || used.some((k) => k.slice(1) === p));
    return `<div class="mini-grid" style="grid-template-columns: 14px repeat(${days.length}, 1fr)">
      <span></span>${days.map((d) => `<span class="mg-day">${d}</span>`).join('')}
      ${periods.map((p) => `<span class="mg-p">${p}</span>` + days.map((d) => {
        const list = cell[d + p] || [];
        const tip = list.map((s) => `${s.name}（${s.time}）`).join(' / ');
        return list.length ? `<span class="mg-cell${list.length > 1 ? ' clash' : ''}" style="--c:${colorOf(list[0].code)}" title="週${d} 第${p}節：${h(tip)}"></span>` : '<span class="mg-cell empty"></span>';
      }).join('')).join('')}</div>`;
  }
  function renderOptions() {
    const el = $('#plan-options');
    const o = currentOptions();
    if (!o || !o.list.length) { el.innerHTML = ''; return; }
    const cur = S.planSignature(state.plan, { sems: { [termInfo(1).dataCode]: semData(1), [termInfo(2).dataCode]: semData(2) } },
      { 1: termInfo(1).dataCode, 2: termInfo(2).dataCode });
    const sig = (opt) => S.planSignature({ 1: isActive(1) ? opt.plan[1] : state.plan[1], 2: isActive(2) ? opt.plan[2] : state.plan[2] },
      { sems: { [termInfo(1).dataCode]: semData(1), [termInfo(2).dataCode]: semData(2) } }, { 1: termInfo(1).dataCode, 2: termInfo(2).dataCode });
    const rank = {};
    for (const [i, r] of ((o.ai && o.ai.ranking) || []).entries()) rank[r.option] = { n: i + 1, reason: r.reason };
    const list = [...o.list].sort((a, b) => (rank[a.id] ? rank[a.id].n : 9) - (rank[b.id] ? rank[b.id].n : 9) || a.id - b.id);
    const configured = aiStatus && aiStatus.configured;
    let aiBar;
    if (o.list.length < 2) aiBar = '<span class="hint">在目前的條件下只找到這一種排法。</span>';
    else if (o.ai && o.ai.busy) aiBar = '<span class="ai-busy"><span class="dot"></span>AI 正在依你的需求挑選前 3 名…</span>';
    else if (o.ai && o.ai.error) aiBar = `<span class="hint">AI 挑選失敗：${h(o.ai.error)}</span> <button class="btn small" data-act="opt-rank">再試一次</button>`;
    else if (o.ai && o.ai.ranking) aiBar = `<span class="ai-comment">✨ ${h(o.ai.comment || 'AI 已依你的需求排出前幾名')}</span> <button class="btn small ghost" data-act="opt-rank">重新挑選</button>`;
    else if (configured) aiBar = '<button class="btn small primary" data-act="opt-rank">✨ 請 AI 挑出我最可能喜歡的前 3 名</button>';
    else aiBar = '<span class="hint">設定 AI 後，AI 會依你在對話裡說的需求，挑出你最可能喜歡的前 3 名。</span> <button class="btn small ghost" data-act="ai-open-setup">設定 AI</button>';
    const terms = activeTerms();
    el.innerHTML = `<div class="options-head"><h3>排課方案比較 <span class="hint">（${o.list.length} 個方案，都已檢查衝堂、擋修、資格與學分）</span></h3><div class="options-ai">${aiBar}</div></div>
      <div class="options-row">${list.map((opt) => {
        const isCur = sig(opt) === cur;
        const rk = rank[opt.id];
        const statLine = terms.map((t) => {
          const x = opt.stats[t];
          if (!x) return '';
          return x.published ? `<span><b>${TERM_NAME[t].slice(0, 1)}</b> ${fmtCredits(x.credits)} 學分・${x.days} 天・早八 ${x.early}・空堂 ${x.gaps}</span>`
            : `<span><b>${TERM_NAME[t].slice(0, 1)}</b> ${fmtCredits(x.credits)} 學分（待公告）</span>`;
        }).join('');
        return `<article class="opt-card${isCur ? ' current' : ''}${rk ? ' ranked' : ''}" data-opt="${opt.id}">
          <header><b>方案 ${opt.id}</b>${opt.id === 1 ? '<span class="chip">程式評分最高</span>' : ''}
            ${rk ? `<span class="chip ai">AI 推薦 #${rk.n}</span>` : ''}${isCur ? '<span class="chip ok">目前課表</span>' : ''}</header>
          <div class="opt-minis">${terms.filter((t) => semData(t).published).map((t) => `<div class="mini"><div class="mini-title">${TERM_NAME[t]}</div>${miniGrid(t, opt.plan)}</div>`).join('')}</div>
          <div class="opt-stats">${statLine}</div>
          <div class="chips">${optionTags(opt, o.list).map((tg) => `<span class="chip ${/確認/.test(tg) ? 'warn' : 'info'}">${h(tg)}</span>`).join('')}</div>
          ${rk && rk.reason ? `<p class="opt-reason">${h(rk.reason)}</p>` : ''}
          <details class="opt-list"><summary>課程清單</summary><ul>${Object.entries(optionLines(opt)).map(([k, v]) =>
            `<li><b>${h(k)}</b>：${v.map(h).join('、') || '（無）'}</li>`).join('')}</ul></details>
          <button class="btn small ${isCur ? 'ghost' : 'primary'}" data-act="opt-apply" data-opt="${opt.id}" ${isCur ? 'disabled' : ''}>${isCur ? '正在使用' : '套用這個方案'}</button>
        </article>`;
      }).join('')}</div>`;
  }

  function renderReport() {
    const el = $('#schedule-report');
    const lr = state.lastRun;
    const scope = activeTerms().length === 2 ? '上下學期' : TERM_NAME[activeTerms()[0]];
    if (!lr) { el.innerHTML = `<div class="report hint">按「一鍵排課」依畢業規則、年級與已確認條件安排${scope}；也可從下方查課手動加入。</div>`; return; }
    const when = new Date(lr.at).toLocaleTimeString('zh-TW', { hour12: false });
    if (lr.conditionConflicts && lr.conditionConflicts.length) {
      el.innerHTML = `<div class="report notice bad"><b>硬限制與鎖定課程衝突，未套用新方案（${when}）</b>：
        ${lr.conditionConflicts.map((c) => `<div>【${TERM_NAME[c.term]}】「${h(c.name)}」與禁排時段衝突：${h(c.slots.join('、'))}</div>`).join('')}</div>`;
      return;
    }
    if (lr.lockConflicts && lr.lockConflicts.length) {
      el.innerHTML = `<div class="report notice bad"><b>鎖定的課程彼此衝突，無法重排（${when}）</b>。請決定解鎖哪一門：
        ${lr.lockConflicts.map((c) => `<div class="lock-choice">${TERM_NAME[c.term]}：「${h(c.names[0])}」與「${h(c.names[1])}」
        ${c.dup ? '為同一科目' : `在 ${c.slots.join('、')} 衝堂`}
        <button class="btn small" data-act="unlock" data-term="${c.term}" data-id="${c.ids[0]}">解鎖 ${h(c.names[0])}</button>
        <button class="btn small" data-act="unlock" data-term="${c.term}" data-id="${c.ids[1]}">解鎖 ${h(c.names[1])}</button></div>`).join('')}</div>`;
      return;
    }
    if (lr.error) {
      el.innerHTML = `<div class="report notice bad"><b>${h(lr.error)}</b>（${when}）</div>`;
      return;
    }
    el.innerHTML = `<div class="report"><b>上次排課結果（${when}）</b>：考慮 ${lr.searched} 項需求，搜尋 ${Math.min(lr.nodes, lr.nodeLimit)} 個節點
      ${lr.truncated ? `<div class="notice warn">⚠ 搜尋達上限 ${lr.nodeLimit}，搜尋未完成：下方是目前找到的最佳可驗證方案，未必最佳。可調高「搜尋上限」後重排。</div>` : '（搜尋完成）'}
      ${lr.frozen && lr.frozen.length ? `<div>沒有重排：${lr.frozen.map(h).join('、')}（課表維持原樣）</div>` : ''}
      ${lr.conditionsUsed && lr.conditionsUsed.length ? `<div>套用條件：${lr.conditionsUsed.map(h).join('、')}</div>` : ''}
      ${lr.enrollMissing && lr.enrollMissing.length ? `<div><b>灌檔與選課規定提醒</b><ul>${lr.enrollMissing.map((m) => `<li>${h(m)}</li>`).join('')}</ul></div>` : ''}
      ${lr.unscheduled && lr.unscheduled.length ? `<div><b>未排入的課程</b><ul>${lr.unscheduled.map((u) => `<li>${h(u.label)}：${u.reasons.map(h).join('；')}</li>`).join('')}</ul></div>` : ''}
      ${lr.creditGaps && lr.creditGaps.length ? `<div><b>未達成的學分</b><ul>${lr.creditGaps.map((g) => `<li>${h(g)}</li>`).join('')}</ul></div>` : ''}
      </div>`;
  }

  function conflictPartners(an, id) {
    return an.conflicts.filter((c) => c.ids.includes(id)).map((c) => ({ other: c.ids.find((x) => x !== id), slots: c.slots }));
  }

  function entryMessages(term, sec) {
    const an = analysis[term];
    const sd = semData(term);
    const msgs = [];
    for (const c of conflictPartners(an, sec.id)) {
      msgs.push(['error', `與「${sd.byId[c.other].name}」（${c.other}）衝堂：${c.slots.join('、')}`]);
    }
    const fb = an.forbidden.find((f) => f.id === sec.id);
    if (fb) msgs.push(['error', `落在禁排時段（${fb.text}）：${fb.slots.join('、')}`]);
    const dup = an.duplicates.find((d) => d.ids.includes(sec.id));
    if (dup) msgs.push(['error', `同一科目重複排入（${dup.ids.join('、')}）：科目代碼前 6 碼相同，只能選 1 班`]);
    const nd = an.nameDups.find((d) => d.ids.includes(sec.id));
    if (nd) msgs.push(['error', `同一學期有兩門「${nd.name}」（${nd.ids.join('、')}）：科目代碼不同但課名相同，屬當學期重複修習，只能留一門`]);
    const co = an.catOver.find((d) => d.ids.includes(sec.id));
    if (co) msgs.push(['error', `${co.cat}每學期限修 1 門，這學期排了 ${co.ids.length} 門`]);
    if (an.repeats[sec.id]) msgs.push(['error', an.repeats[sec.id]]);
    for (const p of an.prereq[sec.id] || []) msgs.push([p.level, p.text]);
    const el = an.elig[sec.id];
    if (el) {
      for (const r of el.reasons) msgs.push([el.level === 'blocked' ? 'error' : el.level === 'warn' ? 'assume' : 'info', r]);
      if (el.priority) msgs.push(['info', `備註：${el.priority}`]);
    }
    if (term === 1 && S.isFullYearPart1(sec)) msgs.push(['info', '全學年課程：選了上學期，下學期學校會自動灌檔同一班']);
    else if (term === 1) {
      const nx = S.sequelOf(sec, semData(2));
      if (nx) msgs.push(['info', `選課方式「分派」：修了這門，下學期學校會把「${nx.name}」分派到同一位老師的班（${nx.id} ${nx.time || '時間未定'}）`]);
    }
    if (sec.tran === '必修灌檔' && N.targetsMine(sec.target, profileCtx().short, state.profile.grade)) {
      msgs.push(['info', `選課方式「必修灌檔」：開課對象「${sec.target}」的學生由學校自動加入，灌檔不檢查衝堂`]);
    }
    const comp = S.companionOf(sec, sd);
    if (comp) msgs.push(['info', `含實習：${comp.name} ${comp.time}（已納入衝堂檢查）`]);
    if (sec.facts && sec.facts.ta_slots) msgs.push(['info', `備註實習課：${sec.facts.ta_slots.join('、')}（已納入衝堂檢查）`]);
    if (sec.facts && sec.facts.ta_unknown && !comp) msgs.push(['assume', '備註提到實習課但未載明時間，請查教學大綱']);
    if (!sec.slots.length) msgs.push(['assume', `上課時間「${sec.time || '未定'}」，未畫入週課表`]);
    return msgs;
  }

  /** 不重排的學期（當學期或不在排課範圍）：說明＋修課紀錄裡這學期、但不在課表上的課 */
  function frozenParts(term) {
    const code = semCodes()[term];
    const sd = semData(term);
    const inPlan = state.plan[term].map((e) => sd.byId[e.id]).filter(Boolean);
    const recs = state.records.filter((r) => String(r.sem) === code &&
      !inPlan.some((s) => (r.code && String(r.code).slice(0, 6) === s.code) || U.normName(r.name) === U.normName(s.name)));
    const others = activeTerms().map((t) => TERM_NAME[t]).join('、') || '其他學期';
    const banner = isCurrentTerm(term)
      ? `<div class="notice frozen"><span class="chip info">📌 當學期</span> 這學期未包含在目前排課範圍，因此課表維持原樣；加入排課範圍即可重新安排。
          已輸入的修課紀錄仍用來判斷先修與畢業進度。</div>`
      : `<div class="notice frozen"><span class="chip">不在排課範圍</span> 一鍵排課不會更動這學期。
          <button class="btn small" data-act="terms-both">改成上下學期一起排</button></div>`;
    const recList = recs.length ? `<p class="hint" style="margin:8px 0 4px">修課紀錄中這學期的課：</p><ul class="entry-list">${recs.map((r) =>
      `<li class="entry"><div class="entry-top"><span class="name">${h(r.name)}</span><span class="hint">${fmtCredits(Number(r.credits))} 學分</span>
        <span class="chip ${r.status === STATUS.FAILED ? 'bad' : r.status === STATUS.IN_PROGRESS ? 'warn' : 'ok'}">${h(r.status)}</span></div></li>`).join('')}</ul>` : '';
    return { banner, recList, empty: !state.plan[term].length };
  }

  function renderTerm(term) {
    const el = $('#term-' + term);
    const frozen = isActive(term) ? null : frozenParts(term);
    if (frozen && frozen.empty) {
      el.innerHTML = `<div class="term-head"><h3>${TERM_NAME[term]}｜${semLabel(semCodes()[term])}</h3></div>${frozen.banner}
        ${frozen.recList || `<p class="hint">這學期課表是空的。可以從下方「6 查課」把正在上的課加進來，或在「2 修課紀錄」輸入（狀態選「修課中」）。</p>`}`;
      return;
    }
    const info = termInfo(term);
    const sd = info.sd;
    const code = info.code;
    const an = analysis[term];
    const cond = S.termConditions(state.conditions, term, state.settings);
    const entries = state.plan[term];
    // 週課表格子
    const cell = {};
    const lockedIds = new Set(entries.filter((e) => e.locked).map((e) => e.id));
    for (const { sec } of an.entries) {
      if (!sec) continue;
      for (const s of S.effectiveSlots(sec, sd)) (cell[s] = cell[s] || []).push({ sec, lab: sec._extra && sec._extra[s] });
    }
    const used = Object.keys(cell);
    const periods = PERIODS.filter((p) => !['A', 'B'].includes(p) || used.some((s) => s.endsWith(p)));
    const days = DAYS.filter((d, i) => i < 5 || used.some((s) => s[0] === d) || [...cond.forbid.keys()].some((s) => s[0] === d && i < 6));
    // 同一門課連續的節次合併成一格（例如 二234 畫成一個色塊）
    const span = {}, skip = new Set(), covers = {};
    for (const d of days) {
      let start = null;
      for (const p of periods) {
        const k = d + p;
        const list = cell[k] || [];
        const id = list.length === 1 ? list[0].sec.id + '|' + (list[0].lab || '') : null;
        if (id && start && start.id === id) { span[start.k]++; covers[start.k].push(p); skip.add(k); } else {
          start = id ? { k, id } : null;
          span[k] = 1; covers[k] = [p];
        }
      }
    }
    const table = `<table class="tt"><thead><tr><th class="pcol">節次</th>${days.map((d) => `<th>週${d}</th>`).join('')}</tr></thead><tbody>` +
      periods.map((p) => `<tr><th class="pcol">${p}<span class="ptime">${U.PERIOD_TIME[p]}</span></th>` + days.map((d) => {
        const k = d + p;
        if (skip.has(k)) return '';
        const list = cell[k] || [];
        const cls = [list.length > 1 ? 'conflict' : '', cond.forbid.has(k) ? 'forbid' : '', cond.avoid.has(k) ? 'avoid' : '', list.length ? 'has' : ''].join(' ');
        const rs = span[k] > 1 ? ` rowspan="${span[k]}"` : '';
        return `<td class="${cls}"${rs} data-day="${d}" data-ps="${covers[k].join('')}" title="${h(list.map((x) => x.sec.name).join(' / '))}">${list.map((x) =>
          `<span class="cell-course ${lockedIds.has(x.sec.id) ? 'locked' : ''} ${x.lab ? 'lab' : ''}" style="--c:${colorOf(x.sec.code)}" data-act="sec-detail" data-term="${term}" data-id="${x.sec.id}">` +
          `<span class="cc-name">${h(x.lab ? x.lab : x.sec.name)}</span>${span[k] > 1 && list.length === 1 ? `<span class="cc-sub">${h(x.sec.room || '')}</span>` : ''}</span>`).join('')}</td>`;
      }).join('') + '</tr>').join('') + '</tbody></table>';

    const pubText = info.estimated
      ? `<div class="notice warn estimate"><span class="chip warn">預估課表</span> ${h(estimateNote(term))}</div>`
      : sd.published ? '<span class="chip ok">開課資料已公告</span>'
      : `<span class="chip pending">待公告</span> <span class="hint">本學期尚未公布班次與節次，只列建議修課清單，不畫入週課表</span>`;
    const list = entries.map((e, i) => {
      if (e.pending) {
        const ref = e.ref ? (e.ref.none ? `參考 ${e.ref.sem}：當學期無開課紀錄` : `參考 ${semLabel(e.ref.sem)}：${e.ref.time || '時間未定'}（${e.ref.target || ''} ${e.ref.teacher || ''}）`) : '無參考資料';
        const a = audit.assign[`p:${term}:${e.key}`] || {};
        return `<li class="entry"><div class="entry-top"><span class="name">${h(e.label || e.name)}</span><span class="chip pending">待公告</span>
          <span class="hint">${fmtCredits(e.credits)} 學分</span><span class="grow"></span>
          <button class="btn small ghost danger" data-act="entry-del" data-term="${term}" data-i="${i}">刪除</button></div>
          <ul class="entry-msgs"><li class="info">${h(ref)}</li>${a.reqName ? `<li class="info">計入：${h(a.reqName)}</li>` : ''}</ul></li>`;
      }
      const sec = sd.byId[e.id];
      if (!sec) return `<li class="entry has-error">找不到班次 ${h(e.id)} <button class="btn small" data-act="entry-del" data-term="${term}" data-i="${i}">刪除</button></li>`;
      const enrolled = e.origin === 'auto-enroll';
      const autoGened = e.origin === 'auto-gened';
      const autoPe = e.origin === 'auto-pe';
      const msgs = entryMessages(term, sec).filter((m) => !(enrolled && e.guan && m[1].startsWith('選課方式「必修灌檔」')));
      if (enrolled) msgs.unshift(['info', e.reason || '全學年課程：上學期選了，下學期由學校自動灌檔']);
      else if (autoGened) msgs.unshift(['info', e.reason || '依通識領域需求自動排入']);
      else if (autoPe) msgs.unshift(['info', e.reason || '自動排入體育必修']);
      const hasErr = msgs.some((m) => m[0] === 'error');
      const a = assignOf(term, sec.id);
      const alts = enrolled ? [] : (sd.byCode[sec.code] || []).filter((x) => x.id !== sec.id && x.part === sec.part);
      const idText = e.classUnknown ? `${sec.code}（班次由學校分配）` : sec.id;
      return `<li class="entry ${hasErr ? 'has-error' : ''}" data-id="${sec.id}" style="--c:${colorOf(sec.code)}"><div class="entry-top">
          <i class="cdot"></i><button class="link name" data-act="sec-detail" data-term="${term}" data-id="${sec.id}">${h(sec.name)}</button>
          <span class="hint">${idText}｜${h(sec.time || '時間未定')}｜${fmtCredits(sec.credits)} 學分｜${h(teacherText(sec, e))}</span>
          ${enrolled ? `<span class="chip info">${e.guan ? '必修灌檔' : '自動灌檔'}</span>` : autoGened ? '<span class="chip info">自動通識</span>' : autoPe ? '<span class="chip info">自動體育</span>' : e.locked ? '<span class="chip info">🔒 已鎖定</span>' : ''}${hasErr ? '<span class="chip bad">有衝突</span>' : ''}
          ${a.reqId ? `<span class="chip ok">${h(a.reqName)}</span>` : a.repeat ? '<span class="chip bad">重複修習</span>' : ''}</div>
        <div class="entry-actions">
          ${enrolled ? `<span class="hint">${e.guan ? '學校會自動加入；不想修可以刪除（開學後要自己退選）' : '灌檔班次跟著上學期的班別，不能單獨換班'}</span>`
            : `${autoGened || autoPe ? `<span class="hint">${h(e.reason || (autoPe ? '自動排入體育必修' : '自動填補通識領域需求'))}</span>` : ''}<button class="btn small" data-act="lock" data-term="${term}" data-i="${i}">${e.locked ? '解除鎖定' : '鎖定班次'}</button>`}
          ${enrolled ? '' : alts.length ? `<select data-act="swap" data-term="${term}" data-i="${i}"><option value="">換同科目其他班次（${alts.length}）…</option>${alts.map((x) => {
            const el = S.eligibility(x, profileCtx(), D.units);
            return `<option value="${x.id}">${x.id} ${h(x.time || '未定')} ${h(teacherText(x))}${el.level !== 'ok' ? '（資格待確認）' : ''}</option>`;
          }).join('')}</select>` : '<span class="hint">無其他班次</span>'}
          <button class="btn small ghost danger" data-act="entry-del" data-term="${term}" data-i="${i}">刪除</button></div>
        ${msgs.length ? `<ul class="entry-msgs">${msgs.map(([lv, t]) => `<li class="${lv}">${h(t)}</li>`).join('')}</ul>` : ''}</li>`;
    }).join('');
    const total = an.credits + an.pendingCredits;
    el.innerHTML = `<div class="term-head"><h3>${TERM_NAME[term]}｜${semLabel(code)}${info.estimated ? ` <span class="chip warn">以 ${info.dataCode} 資料預估</span>` : ''}</h3>
      <span><b>${fmtCredits(total)}</b> 學分${an.pendingCredits ? `（含待公告 ${fmtCredits(an.pendingCredits)}）` : ''}
      ${an.conflicts.length ? `<span class="chip bad">${an.conflicts.length} 組衝堂</span>` : '<span class="chip ok">無衝堂</span>'}</span></div>
      ${frozen ? frozen.banner : `<div>${pubText}</div>`}
      ${!frozen && an.issues.length ? `<div class="notice warn">${an.issues.map(h).join('；')}</div>` : ''}
      ${!frozen && an.notes.length ? `<div class="notice info">${an.notes.map(h).join('；')}</div>` : ''}
      ${sd.published ? table : ''}
      <ul class="entry-list">${list || '<li class="hint">尚未排入課程</li>'}</ul>
      ${frozen ? frozen.recList : ''}`;
  }

  function renderPlan() {
    renderOptions();
    renderReport();
    renderTerm(1);
    renderTerm(2);
    $('#btn-png-1').hidden = !isActive(1) && !state.plan[1].length;
    $('#btn-png-2').hidden = !isActive(2) && !state.plan[2].length;
    $('#btn-undo').textContent = `復原上一次編輯（${state.undo.length}）`;
    $('#btn-undo').disabled = !state.undo.length;
    fillSearchSemesters();
  }

  /**
   * 上學期的課變動時，同步下學期學校會自動放入的班次（oldSec 移除、newSec 加入）：
   * 全學年課程轉檔同一班；（一）→（二）為「分派」的課分到同一位老師的班（例如統計學）
   */
  function syncAutoEnroll(term, oldSec, newSec) {
    if (term !== 1) return;
    const sd2 = semData(2);
    if (oldSec) {
      const p = S.transferOf(oldSec, sd2);
      if (p) state.plan[2] = state.plan[2].filter((e) => !(e.origin === 'auto-enroll' && e.id === p.id));
    }
    if (newSec) {
      const p = S.transferOf(newSec, sd2);
      if (p && !state.plan[2].some((e) => e.id === p.id || (sd2.byId[e.id] && sd2.byId[e.id].code === p.code))) {
        state.plan[2].push({ id: p.id, locked: !isActive(1), origin: 'auto-enroll', reason: S.transferReason(newSec, p) });
      }
    }
  }
  /** 授課教師：大學英文等由學校分配班次的課不寫姓名（老師是隨機的） */
  function teacherText(sec, e) {
    return (e && e.classUnknown) || N.teacherRandom(sec) ? '教師由學校分配' : sec.teacher;
  }
  function addSection(term, sec, origin = 'manual') {
  if (state.plan[term].some((e) => e.id === sec.id)) {
    return alert('這個班次已經在課表中');
  }

  pushUndo();

  // 手動加回先前移除的必修灌檔
  state.declinedEnroll = (state.declinedEnroll || []).filter(
    (k) => k !== `${semCodes()[term]}:${sec.code}`
  );

  // 學生自行加入的通識必須保留，不可被自動排課替換
  const isSelectedGenEd = String(sec.unit || '').startsWith('2S');

  state.plan[term].push({
    id: sec.id,
    locked: isSelectedGenEd,
    origin: isSelectedGenEd ? 'gened-selected' : origin
  });

  syncAutoEnroll(term, null, sec);
  renderAll();
}
  function addPending(term, sec) {
    const key = 'm:' + sec.code;
    if (state.plan[term].some((e) => e.key === key)) return alert('已在待公告清單中');
    pushUndo();
    state.plan[term].push({ pending: true, key, name: sec.name, label: sec.name, credits: sec.credits, unit: sec.unit, target: sec.target,
      part: sec.part, origin: 'manual', ref: { sem: sec.sem, id: sec.id, time: sec.time, target: sec.target, teacher: sec.teacher, unit: sec.unit } });
    renderAll();
  }

  // ---------- 6 查課 ----------
  function fillSearchSemesters() {
    const sel = $('#q-sem');
    const prev = sel.value;
    const opts = [];
    const used = new Set();
    for (const t of [1, 2]) {
      const i = termInfo(t);
      if (!i.sd.published) continue;
      used.add(i.dataCode);
      opts.push([`plan:${t}:${i.dataCode}`, isCurrentTerm(t)
        ? `${semLabel(i.code)}（當學期：把正在上的課加入${TERM_NAME[t]}）`
        : i.estimated
          ? `${semLabel(i.code)}（未公告，以 ${semLabel(i.dataCode)} 資料預估，可加入${TERM_NAME[t]}）`
          : `${semLabel(i.code)}（規劃中，可加入${TERM_NAME[t]}）`]);
    }
    for (const sem of Object.keys(D.catalog.sems).sort()) {
      if (D.catalog.sems[sem].published && !used.has(sem)) opts.push([`view:0:${sem}`, `${semLabel(sem)}（僅查閱）`]);
    }
    sel.innerHTML = opts.map(([v, l]) => `<option value="${v}">${h(l)}</option>`).join('');
    if (opts.some((o) => o[0] === prev)) sel.value = prev;
  }
  function fillSearchFilters() {
    const sections = Object.values(D.catalog.sems).flatMap((sd) => sd.sections);
    const unitGenedTypes = Object.keys(D.units).map((unit) => N.genedUnitCategory({ unit }, D.units));
    searchGenedTypes = [...new Set(sections.map((s) => N.genedUnitCategory(s, D.units)).concat(unitGenedTypes).filter(Boolean))]
      .sort((a, b) => a.localeCompare(b, 'zh-Hant'));
    renderSearchTypePanel();
    renderSearchTimeGrid();
  }

  function searchTypeBadgeCount(category) {
    if (category.key === 'all') return searchSelectedTypes.size;
    if (category.gened) return [...searchSelectedTypes].filter((type) => type === '通識' || searchGenedTypes.includes(type)).length;
    return searchSelectedTypes.has(category.type) ? 1 : 0;
  }
  function searchTypeOption(type, label) {
    const selected = searchSelectedTypes.has(type);
    return `<button type="button" class="search-type-option${selected ? ' selected' : ''}" data-type-option="${h(type)}"
      aria-pressed="${selected}"><span class="search-type-check" aria-hidden="true">${selected ? '✓' : ''}</span><span>${h(label)}</span></button>`;
  }
  function renderSearchTypePanel() {
    $('#q-type-categories').innerHTML = SEARCH_TYPE_CATEGORIES.map((category) => {
      const active = activeSearchTypeCategory === category.key;
      const count = searchTypeBadgeCount(category);
      const actionLabel = category.key === 'all' ? '清除並顯示全部類型'
        : category.gened ? '顯示通識領域細項' : `${searchSelectedTypes.has(category.type) ? '取消' : '勾選'}${category.label}`;
      return `<button type="button" class="search-type-category${active ? ' active' : ''}" data-type-category="${category.key}"
        aria-label="${h(actionLabel)}" aria-current="${active ? 'true' : 'false'}" aria-pressed="${category.type ? searchSelectedTypes.has(category.type) : activeSearchTypeCategory === 'all'}">
        <span>${h(category.label)}</span>${count ? `<span class="search-type-badge" aria-label="已選 ${count} 項">${count}</span>` : ''}</button>`;
    }).join('');

    const category = SEARCH_TYPE_CATEGORIES.find((item) => item.key === activeSearchTypeCategory);
    let heading = category ? category.label : '全部類型';
    let options = '';
    if (category && category.gened) {
      options = searchTypeOption('通識', '所有通識領域') +
        searchGenedTypes.map((type) => searchTypeOption(type, type)).join('');
    } else if (category && category.type) {
      const label = category.type === '需求' ? '畢業規則中的必修'
        : category.type === '整開' ? '整開（全校開課）'
          : category.type === '體育' ? '體育課程' : category.label;
      options = searchTypeOption(category.type, label);
    } else {
      heading = '未限制類型';
      options = '<p class="search-type-empty">目前顯示全部課程。選擇左側分類即可加入篩選。</p>';
    }
    $('#q-type-options').innerHTML = `<h4>${h(heading)}</h4><div class="search-type-option-list">${options}</div>`;
  }

  function searchVisibleDays() {
    return $('#q-show-weekends').checked ? SEARCH_WEEKDAYS.concat(SEARCH_WEEKENDS) : SEARCH_WEEKDAYS;
  }
  function searchVisiblePeriods() {
    return PERIODS.filter((period) => $('#q-show-extended').checked || !SEARCH_EXTENDED_PERIODS.has(period));
  }
  function renderSearchTimeGrid() {
    const grid = $('#q-time-grid');
    const days = searchVisibleDays();
    const periods = searchVisiblePeriods();
    const dayLabels = { 一: 'Mon', 二: 'Tue', 三: 'Wed', 四: 'Thu', 五: 'Fri', 六: 'Sat', 日: 'Sun' };
    grid.innerHTML = `<thead><tr><th scope="col" class="search-time-axis">節次</th>${days.map((day) =>
      `<th scope="col"><span>${dayLabels[day]}</span><small>週${day}</small></th>`).join('')}</tr></thead><tbody>` +
      periods.map((period) => `<tr><th scope="row" class="search-time-axis">${period}</th>${days.map((day) => {
        const selected = searchTimeSlots.has(day + period);
        return `<td><button type="button" class="search-time-cell${selected ? ' selected' : ''}" data-day="${day}" data-period="${period}"
          aria-label="星期${day}第 ${period} 節" aria-pressed="${selected}"></button></td>`;
      }).join('')}</tr>`).join('') + '</tbody>';
    updateSearchTimeSummary();
  }
  function updateSearchTimeSummary() {
    const selected = [...searchTimeSlots];
    $('#q-time-summary').textContent = selected.length ? `已選 ${selected.length} 格` : '不限';
    const visibleDays = new Set(searchVisibleDays());
    const visiblePeriods = new Set(searchVisiblePeriods());
    const hidden = selected.filter((slot) => !visibleDays.has(slot[0]) || !visiblePeriods.has(slot.slice(1)));
    $('#q-time-hint').textContent = !selected.length
      ? '未選取時段，不限制上課時間。'
      : `${selected.length} 格已選取；符合任一格即納入結果。${hidden.length ? `另有 ${hidden.length} 格目前隱藏，仍會納入篩選。` : ''}`;
  }
  function searchTimeCell(target, grid) {
    if (!(target instanceof Element)) return null;
    const cell = target.closest('.search-time-cell');
    return cell && grid.contains(cell) ? cell : null;
  }
  function applySearchTimeDrag(endCell) {
    const days = searchVisibleDays();
    const periods = searchVisiblePeriods();
    const endDay = days.indexOf(endCell.dataset.day);
    const endPeriod = periods.indexOf(endCell.dataset.period);
    const dayStart = days.indexOf(searchTimeDrag.day);
    const periodStart = periods.indexOf(searchTimeDrag.period);
    if (endDay < 0 || endPeriod < 0 || dayStart < 0 || periodStart < 0) return;
    searchTimeSlots.clear();
    for (const slot of searchTimeDrag.originalSlots) searchTimeSlots.add(slot);
    for (let d = Math.min(dayStart, endDay); d <= Math.max(dayStart, endDay); d++) {
      for (let p = Math.min(periodStart, endPeriod); p <= Math.max(periodStart, endPeriod); p++) {
        const slot = days[d] + periods[p];
        if (searchTimeDrag.selected) searchTimeSlots.add(slot);
        else searchTimeSlots.delete(slot);
      }
    }
    for (const cell of $('#q-time-grid').querySelectorAll('.search-time-cell')) {
      const selected = searchTimeSlots.has(cell.dataset.day + cell.dataset.period);
      cell.classList.toggle('selected', selected);
      cell.setAttribute('aria-pressed', String(selected));
    }
    updateSearchTimeSummary();
  }
  function bindSearchTimeGrid() {
    const grid = $('#q-time-grid');
    grid.addEventListener('pointerdown', (event) => {
      const cell = searchTimeCell(event.target, grid);
      if (!cell || !event.isPrimary || (event.pointerType === 'mouse' && event.button !== 0)) return;
      const slot = cell.dataset.day + cell.dataset.period;
      searchTimeDrag = {
        pointerId: event.pointerId,
        day: cell.dataset.day,
        period: cell.dataset.period,
        selected: !searchTimeSlots.has(slot),
        originalSlots: new Set(searchTimeSlots),
      };
      applySearchTimeDrag(cell);
    });
    grid.addEventListener('pointermove', (event) => {
      if (!searchTimeDrag || searchTimeDrag.pointerId !== event.pointerId) return;
      const cell = searchTimeCell(event.target, grid);
      if (cell) applySearchTimeDrag(cell);
    });
    const finishDrag = (event) => {
      if (searchTimeDrag && searchTimeDrag.pointerId === event.pointerId) searchTimeDrag = null;
    };
    document.addEventListener('pointerup', finishDrag);
    document.addEventListener('pointercancel', finishDrag);
    grid.addEventListener('click', (event) => {
      if (event.detail !== 0) return;
      const cell = searchTimeCell(event.target, grid);
      if (!cell) return;
      const slot = cell.dataset.day + cell.dataset.period;
      if (searchTimeSlots.has(slot)) searchTimeSlots.delete(slot);
      else searchTimeSlots.add(slot);
      const selected = searchTimeSlots.has(slot);
      cell.classList.toggle('selected', selected);
      cell.setAttribute('aria-pressed', String(selected));
      updateSearchTimeSummary();
    });
  }

  function searchAddButtons(sec) {
    return [1, 2].map((targetTerm) => {
      const targetInfo = termInfo(targetTerm);
      const targetSection = targetInfo.sd.published && targetInfo.sd.byId[sec.id];
      return targetSection
        ? `<button class="btn small" data-act="add" data-term="${targetTerm}" data-sem="${targetInfo.dataCode}" data-id="${targetSection.id}">加入${TERM_NAME[targetTerm]}</button>`
        : `<button class="btn small" type="button" disabled title="此課程目前沒有${TERM_NAME[targetTerm]}的對應班次">加入${TERM_NAME[targetTerm]}</button>`;
    }).join('');
  }

  function searchWarnings(sec, term) {
    const realSem = Number(term ? semCodes()[term] : sec.sem);
    const records = allRecords();
    const taken = records.filter((r) => r.status !== STATUS.FAILED && Number(r.sem) < realSem);
    const earlier = term === 2
      ? state.plan[1].filter((e) => !e.pending).map((e) => semData(1).byId[e.id]).filter(Boolean) : [];
    const rep = taken.find((r) => N.isRepeat(sec, r));
    const np = S.notePrereqIssues(sec, D.catalog, records, realSem, earlier).filter((x) => x.missing);
    const npHard = np.find((x) => x.hard);
    return (rep ? `<span class="chip bad" title="${h(`${rep.sem}「${rep.name}」：同名且科目代碼第 9 碼相同，再修不計學分`)}">已修過（重複修習）</span>` : '') +
      (npHard ? `<span class="chip bad" title="${h(npHard.text)}">擋修：未修 ${h(npHard.missing.join('、'))}</span>`
        : np.length ? `<span class="chip warn" title="${h(np[0].text)}">先修：未修 ${h(np[0].missing.join('、'))}</span>` : '') +
      (sec.tran === '必修灌檔' ? '<span class="chip info">必修灌檔</span>' : '');
  }

  function doSearch(resetPage = true) {
    const [mode, termStr, sem] = $('#q-sem').value.split(':');
    const term = Number(termStr);
    const sd = D.catalog.sems[sem];
    if (!sd) return;
    if (resetPage) searchPage = 1;
    const q = $('#q-text').value.trim().toLowerCase();
    const searchFilters = { slots: [...searchTimeSlots], types: [...searchSelectedTypes] };
    const rows = sd.sections.filter((s) => {
      if (q && !(s.name.toLowerCase().includes(q) || s.id.includes(q) || s.teacher.includes(q))) return false;
      const requirement = searchSelectedTypes.has('需求') ? A.matchRequirement(rule, s) : null;
      const filters = { ...searchFilters, required: Boolean(requirement && requirement.req) };
      if (!S.matchesSearchFilters(s, filters, S.effectiveSlots(s, sd), D.units)) return false;
      return true;
    });
    const pageCount = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
    searchPage = Math.min(searchPage, pageCount);
    const firstIndex = (searchPage - 1) * PAGE_SIZE;
    const lastIndex = Math.min(firstIndex + PAGE_SIZE, rows.length);
    $('#search-msg').textContent = `${semLabel(sem)}：找到 ${rows.length} 個班次。`;
    $('#search-table').innerHTML = `<thead><tr><th>課程名稱</th><th>教師</th><th>課程編號</th><th>類型／標籤</th><th>授課地點</th><th>課程時間</th><th>加入課表</th></tr></thead><tbody>` +
      rows.slice(firstIndex, lastIndex).map((s) => {
        const tags = N.courseTypeLabels(s, D.units);
        const detailAttrs = `data-sem="${sem}" data-term="${mode === 'plan' ? term : ''}"`;
        return `<tr class="search-result-row" data-act="search-detail" data-id="${h(s.id)}" ${detailAttrs}>
          <td><button class="link search-course-toggle" type="button" data-act="search-detail" data-id="${h(s.id)}" ${detailAttrs} aria-haspopup="dialog">${h(s.name)}</button></td>
          <td>${h(teacherText(s))}</td><td>${h(s.code)}${s.cls ? `-${h(s.cls)}` : ''}</td>
          <td>${tags.map((tag) => `<span class="chip">${h(tag)}</span>`).join(' ')}</td>
          <td>${h(s.room || '未定')}</td><td>${h(s.time || '未定')}</td><td><div class="search-add-actions">${searchAddButtons(s)}</div></td>
        </tr>`;
      }).join('') + '</tbody>';
    $('#search-pagination').hidden = false;
    $('#search-pagination').innerHTML = `<span class="search-pagination-summary">第 ${rows.length ? firstIndex + 1 : 0}–${lastIndex} 筆 / 共 ${rows.length} 筆（第 ${searchPage} / ${pageCount} 頁）</span>
      <button class="btn small" type="button" data-act="search-page" data-page="${searchPage - 1}" ${searchPage === 1 ? 'disabled' : ''}>上一頁</button>
      <button class="btn small" type="button" data-act="search-page" data-page="${searchPage + 1}" ${searchPage === pageCount ? 'disabled' : ''}>下一頁</button>`;
  }

  // ---------- 詳情 ----------
  function openDetail(html) {
    $('#detail-body').innerHTML = html;
    $('#detail-dialog').showModal();
  }
  function sectionDetailContent(sec, term, supplemental = '') {
    const sd = D.catalog.sems[sec.sem];
    const a = term ? audit.assign[`p:${term}:${sec.id}`] : null;
    const m = A.matchRequirement(rule, sec);
    const el = S.eligibility(sec, profileCtx(), D.units);
    const msgs = term ? entryMessages(term, sec) : [];
    const typeLabels = N.courseTypeLabels(sec, D.units);
    const genedCondition = genedCreditCondition(sec);
    const genedDisplay = N.genedDetailDisplay(sec, D.units);
    const unitDisplay = N.courseUnitDisplay(sec, D.units);
    const audienceDisplay = genedDisplay ? genedDisplay.audience : sec.target || '未提供';
    return `<h3>${h(sec.name)}　<span class="hint">${sec.id}</span></h3><dl>
      <dt>學期</dt><dd>${semLabel(sec.sem)}${term && termInfo(term).estimated ? `<br><span class="chip warn">預估</span> <span class="hint">用來預估 ${semLabel(termInfo(term).code)}，實際以公告為準</span>` : ''}</dd>
    <dt>學分／類型</dt><dd>${fmtCredits(sec.credits)} 學分，${h(typeLabels.join('、') || '未分類')}，${h(sec.smt)}</dd>
      <dt>時間／教室</dt><dd>${h(sec.time || '未定')}　${h(sec.room)}</dd>
      <dt>有效節次</dt><dd>${S.effectiveSlots(sec, sd).join('、') || '無（不畫入課表）'}</dd>
      <dt>開課單位</dt><dd>${h(unitDisplay)}${sec.alsoUnits ? `（亦列於 ${sec.alsoUnits.join('、')}）` : ''}</dd>
      <dt>開課對象</dt><dd>${h(audienceDisplay)}</dd>
      <dt>教師</dt><dd>${h(teacherText(sec, term ? state.plan[term].find((e) => e.id === sec.id) : null))}</dd>
      <dt>選課資格</dt><dd>${el.level === 'ok' ? '符合' : el.level === 'warn' ? '待確認' : '不符'}${el.reasons.length ? '：' + h(el.reasons.join('；')) : ''}</dd>
      <dt>計入條件</dt><dd>${a ? `${h(a.reqName || '')}<br><span class="hint">${h(a.basis || '')}</span>` : m && m.req ? `可計入專業必修：${h(m.req.name)}<br><span class="hint">${h(m.basis)}</span>` : m && m.reason ? h(m.reason) : genedCondition ? `可計入${h(genedCondition)}` : rule ? '選修／其他（計入畢業總學分）' : '無可核對的畢業規則'}</dd>
      ${m && m.req && m.req.prereqNote ? `<dt>先修</dt><dd>${h(m.req.prereqNote)}</dd>` : ''}
      ${msgs.length ? `<dt>檢查結果</dt><dd>${msgs.map(([lv, t]) => `<div class="${lv === 'error' ? 'chip bad' : lv === 'assume' ? 'chip warn' : 'hint'}">${h(t)}</div>`).join('')}</dd>` : ''}
      <dt>備註</dt><dd>${h(sec.note || '無')}</dd>
      ${sec.syllabus ? `<dt>教學大綱</dt><dd><a href="${h(sec.syllabus)}" target="_blank" rel="noopener">開啟</a></dd>` : ''}</dl>${supplemental}`;
  }
  function sectionDetail(sec, term, supplemental = '') { openDetail(sectionDetailContent(sec, term, supplemental)); }
  function recordDetail(r) {
    const a = audit.assign['r:' + r.id] || {};
    openDetail(`<h3>${h(r.name)}</h3><dl><dt>學期</dt><dd>${h(r.sem)}</dd><dt>狀態</dt><dd>${h(r.status)}</dd>
      <dt>學分</dt><dd>${fmtCredits(Number(r.credits))}（採計 ${fmtCredits(a.counted ?? 0)}）</dd>
      <dt>開課單位</dt><dd>${h(r.unit ? r.unit + ' ' + unitName(r.unit) : r.unitText || '未填')}</dd>
      <dt>計入條件</dt><dd>${h(a.reqName || '—')}</dd><dt>依據</dt><dd>${h(a.basis || a.note || '—')}</dd>
      ${a.note ? `<dt>學分規則</dt><dd>${h(a.note)}</dd>` : ''}</dl>`);
  }
  function reqDetail(id) {
    const x = audit.reqs.find((r) => r.req.id === id);
    const req = x.req;
    const scope = req.scope && rule.scopes[req.scope] ? rule.scopes[req.scope].label : '';
    const sourceTitle = req.sourceTitle || rule.source.title;
    const sourceUrl = req.sourceUrl || rule.source.url || rule.source.registry;
    const heading = req.sourceType === 'double' ? `雙主修（${h(req.sourceDeptName)}）必修` : '本系必修';
    openDetail(`<h3>${heading}：${h(req.name)}</h3><dl>
      <dt>學分</dt><dd>${req.credits}（${req.semesters > 1 ? '全學年，' + req.semesters + ' 學期' : '單學期'}）</dd>
      <dt>狀態</dt><dd>${STATUS_LABEL[x.status][0]}：已完成 ${fmtCredits(x.done)}、修課中 ${fmtCredits(x.inProgress)}、規劃 ${fmtCredits(x.planned)}</dd>
      <dt>建議修課</dt><dd>${req.suggest.length ? req.suggest.map((s) => `大${'一二三四'[s[0] - 1]}${s[2] === '1' ? '上' : '下'}`).join('、') : '科目表未標示'}</dd>
      ${scope ? `<dt>認定方式</dt><dd>${h(scope)}</dd>` : ''}
      ${req.prereqNote ? `<dt>先修</dt><dd>${h(req.prereqNote)}</dd>` : ''}
      ${req.note ? `<dt>備註</dt><dd>${h(req.note)}</dd>` : ''}
      <dt>已計入的課</dt><dd>${x.items.length ? x.items.map((i) => `${h(i.sem)} ${h(i.name)}（${h(i.label)}）`).join('<br>') : '無'}</dd>
      <dt>依據</dt><dd><a href="${h(sourceUrl)}" target="_blank" rel="noopener">${h(sourceTitle)}</a></dd></dl>`);
  }

  // ---------- 7 匯出 ----------
  function exportModel() {
    const p = state.profile;
    const terms = [1, 2].filter((t) => isActive(t) || state.plan[t].length).map((t) => {
      const info = termInfo(t);
      const sd = info.sd;
      const an = analysis[t];
      const entries = [];
      const pending = [];
      for (const e of state.plan[t]) {
        if (e.pending) {
          pending.push({ name: e.label || e.name, credits: e.credits, ref: e.ref, assign: audit.assign[`p:${t}:${e.key}`] });
          continue;
        }
        const sec = sd.byId[e.id];
        if (!sec) continue;
        entries.push({ sec, locked: !!e.locked, eff: S.effectiveSlots(sec, sd), extra: sec._extra || {},
          teacher: teacherText(sec, e), idText: e.classUnknown ? `${sec.code}（班次由學校分配）` : sec.id,
          enrolled: e.origin === 'auto-enroll', reason: e.origin === 'auto-enroll' ? (e.reason || '全學年課程，下學期自動灌檔') :
            e.origin === 'auto-gened' ? e.reason : '',
          msgs: entryMessages(t, sec),
          assign: assignOf(t, sec.id) });
      }
      return { term: t, name: TERM_NAME[t], label: semLabel(info.code) + (isCurrentTerm(t) ? '（當學期）' : !isActive(t) ? '（不在排課範圍）' : ''),
        published: sd.published, entries, pending,
        estimated: info.estimated, estimateNote: info.estimated ? estimateNote(t) : '',
        credits: an.credits, pendingCredits: an.pendingCredits, conflicts: an.conflicts.length, issues: an.issues,
        cond: S.termConditions(state.conditions, t, state.settings) };
    });
    const todo = [];
    for (const t of terms) {
      if (t.estimated) todo.push(`${t.name}：${t.estimateNote}`);
      for (const e of t.entries) for (const [lv, m] of e.msgs) if (lv !== 'info') todo.push(`${t.name}「${e.sec.name}」：${m}`);
      for (const pe of t.pending) todo.push(`${t.name}「${pe.name}」：開課資料待公告，需於公告後確認班次與節次`);
      for (const i of t.issues) todo.push(`${t.name}：${i}`);
    }
    for (const r of state.records) {
      const a = audit.assign['r:' + r.id];
      if (a && a.scopeUnknown) todo.push(`修課紀錄「${r.name}」未填開課單位，請確認是否符合認定方式`);
    }
    if (!rule) todo.push(`${deptName()} ${p.entry} 學年度入學尚無可核對的畢業規則，畢業進度未驗證`);
    else if (rule.coverage === 'partial') todo.push('畢業規則為部分規則：' + rule.coverageNote);
    else todo.push('大學英文、體育等校定共同課程的畢業門檻未納入驗證，請另行核對（通識已依架構表檢查學分）');
    if (state.sampleLoaded) todo.push('修課紀錄為模擬資料，非真實成績');
    if (state.lastRun && state.lastRun.truncated) todo.push('上次自動排課搜尋達上限，結果可能非最佳');
    return { profile: { dept: `${p.dept} ${deptName()}`, entry: p.entry, grade: p.grade, year: p.year,
      doubleMajor: p.doubleMajor, minor1: p.minor1, minor2: p.minor2,
      scope: activeTerms().length === 2 ? '上下學期' : '只排' + TERM_NAME[activeTerms()[0]] },
      terms, audit, rule, lastRun: state.lastRun, todo, conditions: [...state.conditions.hard.map((c) => '硬限制：' + condText(c)), ...state.conditions.prefs.map((c) => '偏好：' + condText(c))],
      source: { courses: D.index.source, updated: Object.values(D.index.semesters).map((s) => s.updated).sort().pop() },
      records: state.records, sampleLoaded: state.sampleLoaded };
  }

  // ---------- 事件 ----------
  function bindEvents() {
    $('#detail-close').addEventListener('click', () => $('#detail-dialog').close());
    $('#detail-dialog').addEventListener('click', (e) => {
      if (e.target === e.currentTarget) e.currentTarget.close();
    });
    $('#detail-dialog').addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        $('#detail-dialog').close();
      }
    });
    $('#p-dept').addEventListener('change', async (e) => {
      const before = officialLimits();
      state.profile.dept = e.target.value;
      state.profile.track = '';
      sanitizeExtraDepts(state.profile);
      renderTrackSelect();
      await loadRule();
      updateLimitDefaults(before);
      renderAll();
    });
    $('#p-entry').addEventListener('change', async (e) => { state.profile.entry = Number(e.target.value); renderTrackSelect(); await loadRule(); renderAll(); });
    document.body.addEventListener('change', async (e) => {
      if (e.target.id === 'p-track') {
        state.profile.track = e.target.value; await loadRule(); renderAll();
        return;
      }
      const minorTrack = e.target.id === 'p-minor1-track' ? 'minor1Track' :
        e.target.id === 'p-minor2-track' ? 'minor2Track' : '';
      if (!minorTrack) return;
      state.profile[minorTrack] = e.target.value; await loadRule(); renderAll();
    });
    $('#p-grade').addEventListener('change', (e) => {
      const before = officialLimits();
      state.profile.grade = Number(e.target.value); updateLimitDefaults(before); renderAll();
    });
    for (const field of EXTRA_DEPT_FIELDS) {
      $(`#${field.id}`).addEventListener('change', async (e) => {
        const before = officialLimits();
        state.profile[field.key] = e.target.value;
        sanitizeExtraDepts(state.profile);
        await loadRule();
        updateLimitDefaults(before);
        renderAll();
      });
    }
    $('#p-year').addEventListener('change', (e) => {
      if ((state.plan[1].length || state.plan[2].length) && !confirm('切換規劃學年會清空目前課表（可用「復原」找回），要繼續嗎？')) {
        e.target.value = state.profile.year; return;
      }
      pushUndo();
      state.profile.year = e.target.value;
      state.plan = { 1: [], 2: [] };
      state.lastRun = null;
      renderAll();
    });
    $('#p-terms').addEventListener('change', (e) => {
      pushUndo();
      state.profile.terms = e.target.value;
      state.lastRun = null;
      renderAll();
    });
    for (const [id, key] of [['#s-min', 'minCredits'], ['#s-max', 'maxCredits'], ['#s-nodes', 'nodeLimit']]) {
      $(id).addEventListener('change', (e) => {
        const v = e.target.value === '' ? null : Number(e.target.value);
        state.settings[key] = v;
        renderAll();
      });
    }

    // 修課紀錄
    const st = $('#record-form select[name=status]');
    st.innerHTML = STATUSES.map((s) => `<option>${s}</option>`).join('');
    $('#record-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      try {
        const r = recordFromForm(fd);
        const id = fd.get('id');
        if (id) Object.assign(state.records.find((x) => x.id === id), r);
        else state.records.push({ ...r, id: String(state.nextId++) });
        e.target.reset();
        e.target.elements.id.value = '';
        $('#record-submit').textContent = '新增';
        $('#record-cancel').hidden = true;
        renderAll();
      } catch (err) { alert(err.message); }
    });
    $('#record-cancel').addEventListener('click', () => {
      $('#record-form').reset(); $('#record-form').elements.id.value = '';
      $('#record-submit').textContent = '新增'; $('#record-cancel').hidden = true;
    });
    $('#csv-input').addEventListener('change', async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      try {
        const replace = state.records.length ? confirm('要取代現有紀錄嗎？（取消＝附加到現有紀錄）') : true;
        const res = await importCSV(await f.text(), replace);
        if (replace) state.sampleLoaded = false;
        alert(`匯入 ${res.ok} 筆${res.bad.length ? `，${res.bad.length} 筆有誤：\n` + res.bad.join('\n') : ''}`);
        renderAll();
      } catch (err) { alert('匯入失敗：' + err.message); }
      e.target.value = '';
    });
    $('#btn-sample').addEventListener('click', async () => {
      if (state.records.length && !confirm('載入範例會取代現有修課紀錄，要繼續嗎？')) return;
      const text = await (await fetch(SAMPLE_CSV)).text();
      await importCSV(text, true);
      state.sampleLoaded = true;
      state.profile = { ...state.profile, dept: '308', entry: 113, grade: 2 };
      syncProfileInputs();
      await loadRule();
      renderAll();
    });
    $('#btn-csv-template').addEventListener('click', () => {
      window.Exporter.download('修課紀錄範本.csv', '﻿學期,科目代碼,科目名稱,學分,開課單位,狀態\n1131,308001001,保險學,3,308,已通過\n1132,,經濟學,3,國貿系,修課中\n', 'text/csv;charset=utf-8');
    });
    $('#btn-clear-records').addEventListener('click', () => {
      if (!confirm('確定清空所有修課紀錄？')) return;
      state.records = []; state.sampleLoaded = false; renderAll();
    });

    // AI
    $('#chat-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const input = $('#chat-input');
      let text = input.value.trim();
      if (!text) return;
      if (input.dataset.answering) text = `（回答你的問題「${input.dataset.answering}」）${text}`;
      delete input.dataset.answering;
      input.value = '';
      input.placeholder = '跟 AI 聊聊你的排課需求，或回答它的問題…（Ctrl+Enter 送出）';
      sendChat(text, false);
    });
    $('#chat-input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) $('#chat-form').requestSubmit();
    });
    $('#chat-reset').addEventListener('click', () => {
      state.chat = []; state.aiPending = null; state.aiError = null; renderAll();
    });
    const days = DAYS.slice(0, 6).map((d, i) => `<label><input type="checkbox" name="day" value="${i + 1}">${d}</label>`).join('');
    const periods = PERIODS.map((p) => `<label><input type="checkbox" name="period" value="${p}">${p}</label>`).join('');
    $('#m-days').innerHTML = days;
    $('#m-periods').innerHTML = periods;
    $('#manual-form').addEventListener('submit', (e) => {
      e.preventDefault();
      try { manualCondition(e.target); e.target.reset(); renderAll(); } catch (err) { alert(err.message); }
    });

    // 排課
    $('#btn-auto').addEventListener('click', runAuto);
    $('#btn-undo').addEventListener('click', undo);
    $('#btn-clear-plan').addEventListener('click', () => {
      if (!confirm('清空上下學期課表？（可復原）')) return;
      pushUndo(); state.plan = { 1: [], 2: [] }; state.lastRun = null; renderAll();
    });
    $('#search-form').addEventListener('submit', (e) => { e.preventDefault(); doSearch(); });
    $('#q-type-categories').addEventListener('click', (event) => {
      const button = event.target.closest('[data-type-category]');
      if (!button) return;
      const category = SEARCH_TYPE_CATEGORIES.find((item) => item.key === button.dataset.typeCategory);
      if (!category) return;
      activeSearchTypeCategory = category.key;
      if (category.key === 'all') searchSelectedTypes.clear();
      else if (!category.gened) {
        if (searchSelectedTypes.has(category.type)) searchSelectedTypes.delete(category.type);
        else searchSelectedTypes.add(category.type);
      }
      renderSearchTypePanel();
    });
    $('#q-type-options').addEventListener('click', (event) => {
      const button = event.target.closest('[data-type-option]');
      if (!button) return;
      const type = button.dataset.typeOption;
      if (searchSelectedTypes.has(type)) searchSelectedTypes.delete(type);
      else searchSelectedTypes.add(type);
      renderSearchTypePanel();
    });
    $('#q-clear-types').addEventListener('click', () => {
      searchSelectedTypes.clear();
      activeSearchTypeCategory = 'all';
      renderSearchTypePanel();
    });
    $('#q-show-weekends').addEventListener('change', renderSearchTimeGrid);
    $('#q-show-extended').addEventListener('change', renderSearchTimeGrid);
    $('#q-clear-times').addEventListener('click', () => {
      searchTimeSlots.clear();
      renderSearchTimeGrid();
    });
    bindSearchTimeGrid();

    // 匯出
    $('#btn-png-1').addEventListener('click', () => { recompute(); window.Exporter.png(exportModel(), 1); });
    $('#btn-png-2').addEventListener('click', () => { recompute(); window.Exporter.png(exportModel(), 2); });
    $('#btn-txt').addEventListener('click', () => { recompute(); window.Exporter.txt(exportModel()); });

    // 事件委派
    document.body.addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]');
      if (!b || b.tagName === 'SELECT' || (b.tagName === 'INPUT' && b.type === 'checkbox')) return;
      const act = b.dataset.act;
      const term = Number(b.dataset.term);
      const i = Number(b.dataset.i);
      if (act === 'rec-edit') {
        const r = state.records.find((x) => x.id === b.dataset.id);
        const f = $('#record-form').elements;
        f.sem.value = r.sem; f.code.value = r.code || ''; f.name.value = r.name; f.credits.value = r.credits;
        f.unit.value = r.unit || r.unitText || ''; f.status.value = r.status; f.id.value = r.id;
        $('#record-submit').textContent = '儲存修改'; $('#record-cancel').hidden = false;
        f.name.focus();
      } else if (act === 'rec-del') {
        state.records = state.records.filter((x) => x.id !== b.dataset.id); renderAll();
      } else if (act === 'rec-detail') {
        recordDetail(state.records.find((x) => x.id === b.dataset.id));
      } else if (act === 'req-detail') {
        reqDetail(b.dataset.id);
      } else if (act === 'cond-del') {
        state.conditions[b.dataset.kind].splice(i, 1); renderAll();
      } else if (act === 'cond-toggle') {
        moveCondition(state.conditions, b.dataset.kind, i); renderAll();
      } else if (act === 'ai-retry') {
        sendChat(state.aiError.lastMessage, true);
      } else if (act === 'ai-manual') {
        $('#manual-box').open = true; $('#manual-box').scrollIntoView({ behavior: 'smooth' });
      } else if (act === 'ai-confirm') {
        confirmAI();
      } else if (act === 'ai-dismiss') {
        state.aiPending = null; renderAll();
      } else if (act === 'ai-swap') {
        const p = state.aiPending;
        moveCondition(p, b.dataset.kind, i);
        renderAll();
      } else if (act === 'ai-answer') {
        $('#chat-input').value = '';
        $('#chat-input').placeholder = `回答：${b.dataset.q}`;
        $('#chat-input').dataset.answering = b.dataset.q;
        $('#chat-input').focus();
      } else if (act === 'chat-suggest') {
        if (aiStatus && !aiStatus.configured) { showSetup(true); $('#chat-input').value = b.dataset.text; return; }
        sendChat(b.dataset.text, false);
      } else if (act === 'ai-open-setup') {
        showSetup(true);
        $('#ai-setup').scrollIntoView({ behavior: 'smooth', block: 'center' });
      } else if (act === 'unlock') {
        const e2 = state.plan[term].find((x) => x.id === b.dataset.id);
        if (e2) { pushUndo(); e2.locked = false; }
        state.lastRun = null;
        renderAll();
      } else if (act === 'lock') {
        pushUndo(); state.plan[term][i].locked = !state.plan[term][i].locked; renderAll();
      } else if (act === 'entry-del') {
        pushUndo();
        const [gone] = state.plan[term].splice(i, 1);
        const goneSec = gone && !gone.pending ? semData(term).byId[gone.id] : null;
        if (goneSec) syncAutoEnroll(term, goneSec, null);
        // 刪掉必修灌檔＝打算開學後退選：記下來，重排時不再自動放回
        if (goneSec && gone.guan) {
          const k = `${semCodes()[term]}:${goneSec.code}`; // 以實際學期記錄（1152 用 1142 資料預估時也記 1152）
          if (!state.declinedEnroll.includes(k)) state.declinedEnroll.push(k);
        }
        renderAll();
      } else if (act === 'search-detail') {
        const sec = D.catalog.sems[b.dataset.sem].byId[b.dataset.id];
        const detailTerm = b.dataset.term ? Number(b.dataset.term) : null;
        const warnings = searchWarnings(sec, detailTerm);
        const supplemental = `${warnings ? `<div class="search-modal-notes"><h4>修課提醒</h4><div class="chips">${warnings}</div></div>` : ''}<div class="search-modal-actions">${searchAddButtons(sec)}</div>`;
        sectionDetail(sec, detailTerm, supplemental);
      } else if (act === 'search-page') {
        searchPage = Number(b.dataset.page);
        doSearch(false);
        $('#search-msg').scrollIntoView({ behavior: 'smooth', block: 'start' });
      } else if (act === 'sec-detail') {
        const sem = b.dataset.sem || termInfo(term).dataCode;
        sectionDetail(D.catalog.sems[sem].byId[b.dataset.id], b.dataset.sem ? null : term);
      } else if (act === 'term-hint-apply') {
        applyTermSuggestion();
      } else if (act === 'term-hint-dismiss') {
        const sug = termSuggestion();
        state.termHintDismissed = sug ? sug.key : '';
        renderAll();
      } else if (act === 'terms-both') {
        pushUndo();
        state.profile.terms = 'both';
        state.lastRun = null;
        syncProfileInputs();
        renderAll();
      } else if (act === 'opt-apply') {
        applyOption(Number(b.dataset.opt));
      } else if (act === 'opt-rank') {
        if (aiStatus && !aiStatus.configured) { showSetup(true); return; }
        rankWithAI();
      } else if (act === 'add') {
        addSection(term, D.catalog.sems[b.dataset.sem].byId[b.dataset.id]);
      } else if (act === 'add-pending') {
        addPending(term, D.catalog.sems[b.dataset.sem].byId[b.dataset.id]);
      }
    });
    document.body.addEventListener('change', (e) => {
      const b = e.target.closest('[data-act]');
      if (!b) return;
      const act = b.dataset.act, i = Number(b.dataset.i), term = Number(b.dataset.term);
      if (act === 'swap' && b.value) {
        pushUndo();
        const sdT = semData(term);
        syncAutoEnroll(term, sdT.byId[state.plan[term][i].id], sdT.byId[b.value]);
        state.plan[term][i] = { ...state.plan[term][i], id: b.value, origin: 'manual' };
        renderAll();
        const card = document.querySelector(`#term-${term} [data-id="${b.value}"]`);
        if (card) card.scrollIntoView({ block: 'nearest' });
      } else if (act === 'ai-keep') {
        state.aiPending[b.dataset.kind][i].keep = b.checked; save();
      } else if (act === 'ai-sem') {
        state.aiPending[b.dataset.kind][i].semester = b.value; save();
      }
    });
  }

  async function refreshAIStatus() {
    const s = await window.AI.status();
    const first = !aiStatus;
    aiStatus = s;
    const el = $('#ai-status');
    if (s.configured) { el.textContent = `AI 已連線：${s.model}`; el.className = 'badge ok'; }
    else { el.textContent = s.error ? 'AI：' + s.error : 'AI 尚未設定'; el.className = 'badge bad'; }
    if (s.presets && first) fillProviders();
    if (first && !s.configured) showSetup(true);
    renderChat();
  }

  function bootError(html) {
    const el = $('#boot-error');
    el.hidden = false;
    el.innerHTML = html;
  }
  const HOW_TO_START = `<ol><li>到專案資料夾，<b>雙擊「啟動.bat」</b>（第一次會自動安裝套件，約 1 分鐘）。</li>
    <li>瀏覽器會自動打開 <b>http://127.0.0.1:5000</b>；如果沒有，手動輸入這個網址。</li>
    <li>使用期間不要關掉那個黑色視窗；關掉就是停止。</li></ol>
    <p class="hint">也可以在終端機執行：<code>.venv\\Scripts\\python.exe app.py</code></p>`;

  function bindQuickstart() {
    const qs = $('#quickstart');
    qs.hidden = localStorage.getItem('nccu-qs-closed') === '1';
    $('#qs-close').addEventListener('click', () => { localStorage.setItem('nccu-qs-closed', '1'); qs.hidden = true; });
    $('#qs-sample').addEventListener('click', () => $('#btn-sample').click());
    $('#qs-ai').addEventListener('click', () => { $('#ai-card').scrollIntoView({ behavior: 'smooth' }); $('#chat-input').focus(); });
    $('#qs-auto').addEventListener('click', runAuto);
    $('#ai-setup-toggle').addEventListener('click', () => showSetup($('#ai-setup').hidden));
    $('#ai-provider').addEventListener('change', onProviderChange);
    $('#ai-save').addEventListener('click', saveSetup);
  }

  async function init() {
    if (location.protocol === 'file:') {
      bootError(`<h2>請用本機服務開啟這個網頁</h2><p>你是直接打開 HTML 檔案，所以讀不到開課資料，也連不到 AI。請照下面做：</p>${HOW_TO_START}`);
      document.querySelector('main').hidden = true;
      return;
    }
    load();
    try {
      await loadData();
    } catch (e) {
      $('#data-status').textContent = '開課資料載入失敗';
      $('#data-status').className = 'badge bad';
      bootError(`<h2>讀不到開課資料</h2><p>${h(e.message)}。請確認是用「啟動.bat」開啟，而且黑色視窗還開著。</p>${HOW_TO_START}`);
      document.querySelector('main').hidden = true;
      return;
    }
    fillProfileSelects();
    fillSearchFilters();
    renderSchoolRules();
    bindEvents();
    bindQuickstart();
    await loadRule();
    renderAll();
    await refreshAIStatus();
  }
  init();
})();
