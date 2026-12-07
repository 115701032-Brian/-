/*
 * 政大全校性選課規定（純函式，無 DOM）
 * 依據：教務處《國立政治大學學生選課須知》114.07 更新、《關於選課問題與回答 Q&A》114.07 更新、
 *       《國立政治大學通識課程架構表》（109 學年度起入學，113 年 6 月版）。
 * 科目代碼 9 碼＝科目代號 6 碼＋班別 2 碼＋學期別 1 碼（全學年 1＝上、2＝下；單學期科目為 1）。
 */
(function (root) {
  const U = root.Util || require('./util.js');
  const { STATUS, normName } = U;
  const GRADE_CH = '一二三四五六';

  const SOURCES = [
    { title: '國立政治大學學生選課須知（114.07 更新）', url: 'https://aca.nccu.edu.tw/download/course/選課須知11407.pdf' },
    { title: '關於選課問題與回答 Q&A（114.07 更新）', url: 'https://aca.nccu.edu.tw/download/course/選課Q&A_11407.pdf' },
    { title: '國立政治大學通識課程架構表（109 學年度起入學，113 年 6 月版）', url: 'https://aca.nccu.edu.tw/download/must/113/109學年度起通識課程架構表_11306修訂版.pdf' },
  ];

  /** 畫面與 AI 共用的規定摘要（每條都是系統實際檢查的項目） */
  const RULES = [
    '每學期學分：學士班一至三年級不得少於 12 學分、四年級以上不得少於 10 學分；上限 25 學分（有輔系 28、有雙主修 31）。超過或不足須在期限內申請「超減修習學分數」。',
    '必修灌檔：各系「必修灌檔」課程，學校在初選前自動加入開課對象的學生；全學年課程的下學期也自動轉檔同一班。灌檔不檢查衝堂，衝堂要自己退選。',
    '大一新生的大學英文（一）（二）由外文中心統一灌檔，依學院分配時段，班次由學校決定。',
    '全學年課程上學期沒修或不及格，下學期會被擋修（灌檔後於加簽暨退課結束時移除，需申請允許顛倒修習）。',
    '分派：選課方式為「分派」的（二）課程（例如統計學（二）），學校依上學期修的（一）把學生分到同一位老師的班，不用自己選。',
    '擋修／先修（開課備註）：備註寫「擋修…」的課，沒修過指定課程，選課系統會擋下；寫「先修…」的課，沒修過可能不被老師同意；「建議先修」只是建議。',
    '先修科目設定（選課系統）：每個班次的選課設定頁列出系統真正會擋的先修科目，分「有修即可」（修過、不及格也算）與「修習且及格」；沒修過初選會被擋下，要列印「被擋修科目允許修習申請單」請老師同意。',
    '名額與年級設定（選課系統）：本院非本系或非本院學生名額為 0 的課，外系學生初選選不到（只能加簽）；設定「不開放低年級」的課，年級低於開課年級不能選。',
    '重複修習：同一學期選上兩門以上同名課程（即使科目代碼、學分或修別不同）；或選上以前已及格、名稱相同且科目代碼第 9 碼相同的課程。未經系所認定允許，加簽暨退課後系統刪除，也不計學分。',
    '科目衝堂：體育必修（科目代碼 002 開頭）、中文通識（031）、外文通識（032）、書院通識（045）每學期各限 1 門；科目名稱相同且科目代碼前 6 碼相同視為同一科目，只能選 1 班。',
    '初選分發：一般通識（含核心通識）與書院通識合計以 3 科為限（書院通識至多 1 科）；加退選階段不限科數。',
    '學士班一、二年級不得選修研究所開設的科目代號。',
    '通識（109 學年度起入學）共 28 學分：中國語文 3–6、外國語文 6、人文學／社會科學／自然科學各 3–7、資訊 2–3（統計、資管、地政土測組、應數、資科、創國學士班為 0–3）、書院 0–3；超過總數或單一領域上限的學分不計入畢業學分；人文、社會、自然中至少兩個不同領域各修一門核心通識。',
  ];

  // ---------- 科目代碼 ----------

  /** 可辨識的科目代碼：6 碼或 9 碼英數字，前 3 碼含數字（000711、ZU1014、308002001） */
  function cleanCode(c) {
    const s = String(c || '').trim().toUpperCase();
    return /^[0-9A-Z]{6}([0-9A-Z]{3})?$/.test(s) && /\d/.test(s.slice(0, 3)) ? s : '';
  }
  function code6(c) { const s = cleanCode(c); return s ? s.slice(0, 6) : ''; }
  /** 科目代碼第 9 碼（學期別）；不足 9 碼回傳空字串 */
  function code9th(c) { const s = cleanCode(c); return s.length === 9 ? s[8] : ''; }

  /** 開課班次的學期別（第 9 碼） */
  function secPart(sec) { return String(sec.part || code9th(sec.id) || '1'); }
  /**
   * 修課紀錄的學期別：有完整 9 碼科目代碼最準；其次是依開課資料補上的 part（單學期科目＝1，見 enrichRecords）；
   * 都沒有時才用學期（上＝1、下＝2）推估
   */
  function recPart(r) { return code9th(r.code) || (r.part ? String(r.part) : '') || String(r.sem || '').slice(-1); }

  /**
   * 歷年重複修習（選課 Q&A）：科目名稱相同且科目代碼第 9 碼相同。
   * 科目代碼前 6 碼相同（同一科目）且第 9 碼相同也算。
   */
  function isRepeat(sec, rec) {
    const sameName = normName(sec.name) === normName(rec.name);
    const c = code6(rec.code);
    const sameCode = c && c === sec.code;
    if (!sameName && !sameCode) return false;
    return secPart(sec) === recPart(rec);
  }

  // ---------- 課程類別 ----------

  /** 每學期限修 1 門的類別（選課須知「科目衝堂」） */
  const ONE_PER_TERM = ['體育必修', '中文通識', '外文通識', '書院通識'];

  /** 課程的選課類別：體育必修／中文通識／外文通識／書院通識／一般通識；其他回傳空字串 */
  function termCategory(item) {
    const unit = String(item.unit || '').toUpperCase();
    const p = (code6(item.code) || code6(item.id)).slice(0, 3);
    if (unit.startsWith('6S')) return unit === '6S2' ? '' : '體育必修';
    if (unit === '2S1' || p === '031') return '中文通識';
    if (unit === '2S2' || p === '032') return '外文通識';
    if (unit === '2S7' || p === '045') return '書院通識';
    if (['2S3', '2S4', '2S5', '2S8'].includes(unit) || ['041', '042', '043', '046'].includes(p)) return '一般通識';
    if (!unit && p === '002') return '體育必修';
    return '';
  }

  function genedUnitCategory(item, units) {
    const code = String(item.unit || '');
    const unit = units && units[code];
    const source = String((unit && unit.name) || code);
    const label = source.replace(/^[A-Z0-9]{2,4}\s*/i, '').trim();
    return label.includes('通識') ? label : '';
  }
  function genedDetailDisplay(item, units) {
    const unit = String(item.unit || '');
    const isGened = /^2S/i.test(unit) || genedUnitCategory(item, units) || genedDomain(item, units);
    if (!isGened) return null;
    const target = String(item.target || '').trim();
    const aliases = { '應物所': '應用物理研究所' };
    const names = [...new Set(Object.values(units || {}).map((u) => String(u.name || '').trim()).filter(Boolean))];
    const matches = names.filter((name) => name.startsWith(target));
    const openingUnit = aliases[target] || (names.includes(target) ? target : matches.length === 1 ? matches[0] : target);
    return { unit: openingUnit || '未提供', audience: '不限' };
  }
  function courseUnitDisplay(item, units) {
    const gened = genedDetailDisplay(item, units);
    if (gened) return gened.unit;
    const target = String(item.target || '').trim();
    if (target) return target;
    const code = String(item.unit || '');
    const name = String((units && units[code] && units[code].name) || code);
    return name && name !== code ? `${code} ${name}` : name || '未提供';
  }
  function courseTypeLabels(item, units) {
    const core = /^(?:是|yes|true|1)$/i.test(String(item.core || '').trim()) ? '核心通識' : '';
    return [...new Set([item.kind, genedUnitCategory(item, units), core].map((s) => String(s || '').trim()).filter(Boolean))];
  }

  // ---------- 通識 ----------

  const GENED = [
    { key: 'chinese', label: '中國語文', units: ['2S1'], prefixes: ['031'], min: 3, max: 6, names: [/^國文/, /中國語文/] },
    { key: 'foreign', label: '外國語文', units: ['2S2'], prefixes: ['032'], min: 6, max: 6, names: [/^大學英文/, /外國語文/] },
    { key: 'hum', label: '人文學', units: ['2S3'], prefixes: ['041'], min: 3, max: 7, names: [/人文(學)?(類|領域)?通識/] },
    { key: 'soc', label: '社會科學', units: ['2S4'], prefixes: ['042'], min: 3, max: 7, names: [/社會(科學)?(類|領域)?通識/] },
    { key: 'nat', label: '自然科學', units: ['2S5'], prefixes: ['043'], min: 3, max: 7, names: [/自然(科學)?(類|領域)?通識/] },
    { key: 'info', label: '資訊', units: ['2S8'], prefixes: ['046'], min: 2, max: 3, names: [/資訊(類|領域)?通識/] },
    { key: 'college', label: '書院', units: ['2S7'], prefixes: ['045'], min: 0, max: 3, names: [/書院(類|領域)?通識/] },
  ];
  const GENED_TOTAL = 28;
  /** 資訊領域應修 0–3 學分的學系（架構表註 4；地政系只限土地測量與資訊組，無法從系所判斷，不自動套用） */
  const INFO_EXEMPT_DEPTS = ['304', '306', '701', '703', 'ZU1'];

  /** 通識領域（依開課單位，其次科目代碼前 3 碼，再其次課名） */
  function genedDomain(item, units) {
    const unit = String(item.unit || '').toUpperCase();
    const p = (code6(item.code) || code6(item.id)).slice(0, 3);
    for (const g of GENED) if (g.units.includes(unit)) return g;
    const unitName = String((units && units[item.unit] && units[item.unit].name) || item.unitText || item.unit || '');
    for (const g of GENED) if (g.names.some((re) => re.test(unitName))) return g;
    if (/^2S/.test(unit)) return null;
    for (const g of GENED) if (g.prefixes.includes(p)) return g;
    const n = String(item.name || '');
    for (const g of GENED) if (g.names.some((re) => re.test(n))) return g;
    return null;
  }
  function genedLimits(dept) {
    return GENED.map((g) => (g.key === 'info' && INFO_EXEMPT_DEPTS.includes(String(dept)) ? { ...g, min: 0 } : g));
  }

  // ---------- 學分上下限 ----------

  /** 學則規定的每學期學分上下限；extra：'none'｜'minor'（輔系）｜'double'（雙主修） */
  function creditLimits(grade, extra) {
    const g = Number(grade) || 1;
    const max = extra === 'double' ? 31 : extra === 'minor' ? 28 : 25;
    const min = g >= 4 ? 10 : 12;
    const why = extra === 'double' ? '有雙主修' : extra === 'minor' ? '有輔系' : '無輔系／雙主修';
    return { min, max, text: `學則：大${GRADE_CH[g - 1] || g}每學期至少 ${min} 學分；${why}上限 ${max} 學分` };
  }

  // ---------- 全學年課程擋修 ----------

  /**
   * 全學年課程下學期（第 9 碼＝2）的上學期狀態：
   * passed｜inProgress｜planned（同學年上學期課表）｜failed｜none
   */
  function fullYearPart1Status(sec2, records, term1Secs) {
    let failed = false, ip = false;
    for (const r of records || []) {
      const c = code6(r.code);
      const same = c ? c === sec2.code : normName(r.name) === normName(sec2.name);
      if (!same || recPart(r) !== '1') continue;
      if (r.status === STATUS.FAILED) { failed = true; continue; }
      if (r.status === STATUS.IN_PROGRESS) { ip = true; continue; }
      return 'passed';
    }
    if (ip) return 'inProgress';
    if ((term1Secs || []).some((s) => s.code === sec2.code && secPart(s) === '1')) return 'planned';
    return failed ? 'failed' : 'none';
  }

  // ---------- 灌檔 ----------

  /**
   * 開課對象是否就是這位學生的系級：
   *   true    「風管一」「風管一甲」（甲乙班）「風管系」（全系）「企管一甲企管二乙」
   *   'track' 只開給某一組，例如地政系「地二土測」「地二土管地二土資」——系統不知道學生是哪一組
   *   false   不是
   */
  function targetsMine(target, short, grade) {
    const t = String(target || '');
    if (!short || !t) return false;
    if (t === short + '系') return true;
    const sg = short + GRADE_CH[(Number(grade) || 1) - 1];
    let track = false;
    for (let i = t.indexOf(sg); i >= 0; i = t.indexOf(sg, i + 1)) {
      const rest = t.slice(i + sg.length);
      const j = [...rest].findIndex((ch) => GRADE_CH.includes(ch));
      const run = j < 0 ? rest : rest.slice(0, j);
      if (!run || /^[甲乙丙丁戊]/.test(run)) return true;          // 本年級全體或甲乙班
      if (j >= 0 && !(run.endsWith(short) && run.length > short.length)) return true; // 後面接的是另一個系級
      track = true;                                                // 後面接的是組別（土測、土管…）
    }
    return track ? 'track' : false;
  }

  /**
   * 學校會自動灌入這位學生的「必修灌檔」課程，依科目分組。
   * 同一科目有多個符合的班次時，學校只會灌其中一班（例如甲乙班），無法事先得知。
   * 只開給某一組的課（地政系土測／土管／土資組）標 track，因為不知道學生是哪一組。
   */
  /** 開課對象裡這個系級後面接的組別（「地二土管地二土資」→ 土管、土資） */
  function tracksOf(target, short, grade) {
    const t = String(target || '');
    const sg = short + GRADE_CH[(Number(grade) || 1) - 1];
    const out = [];
    for (let i = t.indexOf(sg); i >= 0; i = t.indexOf(sg, i + 1)) {
      const rest = t.slice(i + sg.length);
      const j = [...rest].findIndex((ch) => GRADE_CH.includes(ch));
      let run = j < 0 ? rest : rest.slice(0, j);
      if (j >= 0 && run.endsWith(short)) run = run.slice(0, -short.length);
      if (run) out.push(run);
    }
    return out;
  }

  function guanDangForUnit(sd, profile) {
    if (!sd || !sd.published || !profile || !profile.short) return [];
    // 這個系級有哪些組（從本學期所有分組開課對象收集）；開課對象涵蓋所有組＝全年級都會灌
    const allTracks = new Set();
    for (const s of sd.sections) {
      if (targetsMine(s.target, profile.short, profile.grade) === 'track') for (const k of tracksOf(s.target, profile.short, profile.grade)) allTracks.add(k);
    }
    const by = {};
    for (const s of sd.sections) {
      if (s.tran !== '必修灌檔' || s.kind !== '必修') continue;
      let mine = targetsMine(s.target, profile.short, profile.grade);
      if (!mine) continue;
      if (mine === 'track' && allTracks.size > 1) {
        const ts = new Set(tracksOf(s.target, profile.short, profile.grade));
        if ([...allTracks].every((k) => ts.has(k))) mine = true;
      }
      const g = (by[s.code] = by[s.code] || { code: s.code, name: s.name, sections: [], track: true });
      g.sections.push(s);
      if (mine === true) g.track = false;
    }
    return Object.values(by);
  }
  function guanDangFor(sd, profile) {
    if (!profile) return [];
    const profiles = [profile, ...(profile.additionalPrograms || []).map((p) => ({ ...profile, ...p, additionalPrograms: [] }))];
    const byCode = new Map();
    for (const program of profiles) {
      for (const group of guanDangForUnit(sd, program)) {
        const existing = byCode.get(group.code);
        if (!existing) byCode.set(group.code, group);
        else {
          existing.sections = [...new Map([...existing.sections, ...group.sections].map((s) => [s.id, s])).values()];
          existing.track = existing.track && group.track;
        }
      }
    }
    return [...byCode.values()];
  }

  // ---------- 用開課資料補齊修課紀錄 ----------

  const idxCache = { key: '', idx: null };
  function catalogIndex(sems) {
    const key = sems.map((sd) => sd.sem + ':' + sd.sections.length).join(',');
    if (idxCache.key === key) return idxCache.idx;
    const byId = {}, byCode = {}, byName = {}, semOf = new Map();
    for (const sd of sems) {
      for (const s of sd.sections) {
        semOf.set(s, String(sd.sem));
        if (!byId[s.id]) byId[s.id] = s;
        (byCode[s.code] = byCode[s.code] || []).push(s);
        const n = normName(s.name);
        (byName[n] = byName[n] || []).push(s);
      }
    }
    idxCache.key = key;
    idxCache.idx = { byId, byCode, byName, semOf };
    return idxCache.idx;
  }

  /**
   * 修課紀錄常只填 6 碼代碼、沒填代碼，或開課單位寫中文名稱。用開課資料（各學期）補上：
   *  - part：查得到的班次全是單學期科目 → 第 9 碼必為 1（不能用上下學期推估，否則下學期修的單學期課會被當成 2）
   *  - unit：開課單位空白或寫中文（「人文學類通識」）時，補上通識／體育單位代碼，讓通識領域判斷正確
   *  - core：完整 9 碼對到班次時補上核心通識標記
   * 不改原物件；查不到或有歧義時維持原樣。
   */
  function enrichRecords(records, sems, units) {
    const list = (sems || []).filter((sd) => sd && sd.published && sd.sections);
    if (!list.length) return records;
    const idx = catalogIndex(list);
    const nameToUnit = {};
    for (const [code, u] of Object.entries(units || {})) if (/^(2S|6S)/.test(code)) nameToUnit[normName(u.name)] = code;
    return records.map((r) => {
      const c = cleanCode(r.code);
      const exact = c.length === 9 ? idx.byId[c] : null;
      let cands = exact ? [exact] : c ? idx.byCode[c.slice(0, 6)] || [] : idx.byName[normName(r.name)] || [];
      // 沒有完整代碼時，先用紀錄本身的學期、開課單位縮小範圍（同名課可能是別系的全學年課）
      const unit = String(r.unit || '').trim().toUpperCase();
      const narrow = (pred) => { const x = cands.filter(pred); if (x.length) cands = x; };
      if (!exact) {
        if (/^[0-9A-Z]{3}$/.test(unit)) narrow((s) => s.unit === unit);
        if (r.sem) narrow((s) => idx.semOf.get(s) === String(r.sem));
      }
      const out = { ...r };
      if (!unit && r.unitText && nameToUnit[normName(r.unitText)]) out.unit = nameToUnit[normName(r.unitText)];
      if (!cands.length) return out;
      if (!code9th(r.code) && !r.part && cands.every((s) => s.smt !== '全學年科目')) out.part = '1';
      if (!out.unit) {
        const us = [...new Set(cands.map((s) => s.unit))];
        if (us.length === 1 && /^(2S|6S)/.test(us[0])) out.unit = us[0];
      }
      if (r.core == null && exact && exact.core) out.core = exact.core;
      return out;
    });
  }

  /** 學生所屬學院的簡稱（商學院 → 商；外國語文學院 → 外語） */
  function collegeKey(units, dept) {
    const g = String((units && units[dept] && units[dept].group) || '').split(' ')[0];
    const k = g.replace(/學院$/, '');
    return k === '外國語文' ? '外語' : k;
  }

  /**
   * 大一新生的大學英文灌檔：外文中心依學院分班（備註「商學院修讀」），回傳該學院的班次與時段。
   * term：1 → 大學英文（一），2 → 大學英文（二）。
   */
  function englishGuanDang(sd, profile, units) {
    if (!sd || !sd.published || !profile || Number(profile.grade) !== 1) return null;
    const key = collegeKey(units, profile.dept);
    if (!key) return null;
    const secs = sd.sections.filter((s) => s.code.startsWith('032') && /^大學英文/.test(s.name) && s.tran === '必修灌檔' &&
      !/僑生|外國學生|因故|專班/.test(s.note || '') &&
      String(s.note || '').replace(/修讀.*$/, '').split('、').map((x) => x.replace(/學院$/, '').trim()).includes(key));
    if (!secs.length) return null;
    const times = [...new Set(secs.map((s) => s.time))];
    return { name: secs[0].name, college: key + '學院', sections: secs, time: times.length === 1 ? times[0] : null };
  }

  /** 是否為研究所開設的科目代號（學制不含學士班） */
  function isGraduateOnly(sec) { return !!sec.level && !sec.level.includes('學士'); }

  /** 授課教師由學校隨機分配的課（大學英文由外文中心分班）：畫面與匯出都不寫教師姓名 */
  function teacherRandom(sec) { return !!sec && /^大學英文/.test(sec.name || '') && String(sec.code || '').startsWith('032'); }

  // ---------- 備註中的擋修／先修 ----------
  // 開課備註常寫「擋修初會(一)、初會(二)」「先修經濟、初會一學年」「先修財務管理或投資學」。
  // 擋修＝選課系統直接擋（沒修過選不到）；先修＝老師要求，沒修過可能被退選或需要老師同意；「建議先修」只是建議，不檢查。
  const ABBR = [[/初會/g, '初級會計學'], [/中會/g, '中級會計學'], [/高會/g, '高級會計學'], [/成管會|成會/g, '成本管理會計'],
    [/普心/g, '普通心理學'], [/心統/g, '心理統計'], [/心測/g, '心理測驗'], [/變態(?!心理學)/g, '變態心理學'],
    [/經濟(?!學)/g, '經濟學'], [/統計(?!學)/g, '統計學'], [/微積分(?!甲|乙)/g, '微積分']];
  const PRE_RE = /(擋修(?!單)|須先修(?:習|過)?|需先修(?:習|過)?|先修科目(?:為)?|先修過|先修)[：:\s為]*([^。；;，,\s/]+)/g;

  function expandName(s) {
    let x = s.replace(/[「」『』"“”]/g, '').replace(/^\d+[.、]/, '').replace(/\(/g, '（').replace(/\)/g, '）')
      .replace(/(課程|科目|課|者|同學|再選課|選課)+$/, '').trim();
    for (const [re, full] of ABBR) x = x.replace(re, full);
    return x;
  }
  /** 一個先修項目 → 需要的課名清單（AND）；「X（一）（二）」「X一學年」→ X（一）、X（二） */
  function itemNames(raw) {
    let s = expandName(raw);
    let year = false;
    const ym = /^(.+?)(一學年|一年|全學年)$/.exec(s);
    if (ym) { s = ym[1]; year = true; }
    if (s.length < 2) return []; // 「先修課」「先修科目」這類沒有寫課名的不檢查
    const both = /^(.+?)（一）（二）$/.exec(s);
    if (both) return [[both[1] + '（一）', both[1] + '（二）']];
    // 「（商用）寫作與口語訓練」＝ 寫作與口語訓練 或 商用寫作與口語訓練
    const opt = /^（([^）一二三四]+)）(.+)$/.exec(s);
    const bases = opt ? [opt[2], opt[1] + opt[2]] : [s];
    return bases.map((b) => (year ? [{ name: b, year: true }] : [b]));
  }
  /**
   * 解析班次備註中的擋修／先修。isKnown(課名) → 開課資料裡是否有這門課（認不出的文字就不檢查，避免誤判）。
   * 回傳 [{hard, text, groups}]：groups 全部要滿足；group 是「或」的選項；選項是要全部修過的課名。
   */
  function notePrereqs(sec, isKnown) {
    if (sec._np !== undefined) return sec._np;
    const out = [];
    const note = String(sec.note || '');
    for (const m of note.matchAll(PRE_RE)) {
      if (/建議|最好|較佳/.test(note.slice(Math.max(0, m.index - 6), m.index))) continue;
      const hard = m[1].startsWith('擋修');
      const groups = [];
      for (const part of m[2].split(/[、及和＋+&]/)) {
        if (!part) continue;
        const alts = [];
        for (const a of part.split('或')) for (const names of itemNames(a)) {
          const ok = names.every((n) => isKnown(typeof n === 'string' ? n : n.name));
          if (ok && names.length) alts.push(names);
        }
        if (alts.length) groups.push(alts);
      }
      if (groups.length) out.push({ hard, text: m[0], groups });
    }
    sec._np = out;
    return out;
  }
  /**
   * 檢查備註擋修／先修是否滿足。evidence：[{name, part, credits, sure}]（sure＝已通過／抵免；否則為修課中或排在前一學期）。
   * 回傳 [{hard, text, state: 'ok'|'assume'|'missing', missing: [課名]}]（只回傳 assume、missing）
   */
  function checkNotePrereqs(sec, isKnown, evidence) {
    const res = [];
    const label = (n) => (typeof n === 'string' ? n : `${n.name}（一學年）`);
    const hasOne = (n) => {
      const nm = normName(typeof n === 'string' ? n : n.name);
      const ev = evidence.filter((e) => normName(e.name).startsWith(nm));
      if (typeof n !== 'string' && n.year) {
        // 一學年＝全學年課程上下學期都修過，或（一）（二）都修過，或一筆整學年紀錄
        const parts = new Set(ev.map((e) => String(e.part || '')));
        const half = (k) => ev.some((e) => new RegExp(`[（(]${k}[）)]`).test(e.name));
        const full = ev.some((e) => Number(e.credits) >= 6) || (parts.has('1') && parts.has('2')) || (half('一') && half('二'));
        if (!full) return null;
        return ev.every((e) => e.sure) ? 'ok' : 'assume';
      }
      if (!ev.length) return null;
      return ev.some((e) => e.sure) ? 'ok' : 'assume';
    };
    for (const p of notePrereqs(sec, isKnown)) {
      let state = 'ok';
      const missing = [];
      for (const alts of p.groups) {
        let best = null;
        for (const names of alts) {
          const st = names.map(hasOne);
          const s = st.includes(null) ? null : st.includes('assume') ? 'assume' : 'ok';
          if (s === 'ok') { best = 'ok'; break; }
          if (s === 'assume') best = 'assume';
        }
        if (!best) { state = 'missing'; missing.push(alts.map((names) => names.map(label).join('＋')).join(' 或 ')); }
        else if (best === 'assume' && state === 'ok') state = 'assume';
      }
      if (state !== 'ok') res.push({ hard: p.hard, text: p.text, state, missing });
    }
    return res;
  }

  // ---------- 選課系統的「先修科目設定」（每個班次的選課設定頁，scripts/fetch_courses.py 下載） ----------
  // sec.pre.all：每一組都要滿足、組內任一門即可；item = {n 課名, y 全學年, p 需及格（否則有修即可）}
  /** 修課紀錄的課名是否就是這門課（允許「（一）（上）」這類學期後綴，但「微積分甲」不算「微積分」） */
  function sameCourse(recName, want) {
    const a = normName(recName), b = normName(want);
    return a === b || (a.startsWith(b) && /^\(?[一二上下12]\)?$/.test(a.slice(b.length)));
  }
  /**
   * evidence：[{name, part, credits, sure, failed}]（sure＝已通過／抵免；failed＝不及格；兩者皆否＝修課中或排在前一學期）
   * 回傳 null（沒有設定或都滿足）或 {state: 'assume'|'missing', missing: [文字], text}
   */
  function checkSysPrereqs(sec, evidence) {
    const pre = sec && sec.pre;
    if (!pre || !pre.all) return null;
    // 一門課的狀態：'ok' | 'assume' | null
    const one = (it) => {
      const ev = evidence.filter((e) => sameCourse(e.name, it.n));
      const good = (e) => (it.p ? e.sure && !e.failed : e.sure || e.failed || e.inProgress);
      const maybe = (e) => !e.failed && !e.sure;
      const st = (list) => (list.some(good) ? 'ok' : list.some(maybe) ? 'assume' : null);
      if (!it.y || !it.p) return st(ev);
      // 全學年且需及格：上下學期都要（整學年一筆紀錄也可以）
      const whole = ev.filter((e) => Number(e.credits) >= 6);
      if (st(whole) === 'ok') return 'ok';
      const halves = ['1', '2'].map((k) => st(ev.filter((e) => String(e.part || '1') === k || Number(e.credits) >= 6)));
      return halves.includes(null) ? null : halves.includes('assume') ? 'assume' : 'ok';
    };
    const label = (it) => `${it.n}${it.y ? '（全學年）' : ''}${it.p ? '及格' : ''}`;
    let state = 'ok';
    const missing = [];
    for (const group of pre.all) {
      const sts = group.map(one);
      if (sts.includes('ok')) continue;
      if (sts.includes('assume')) { if (state === 'ok') state = 'assume'; continue; }
      state = 'missing';
      missing.push(group.map(label).join(' 或 '));
    }
    return state === 'ok' ? null : { state, missing, text: pre.text };
  }

  /**
   * 選課設定的名額與年級限制：本院非本系／非本院名額為 0 → 初選選不到；不開放低年級 → 年級不足選不到。
   * 只看真正的系所開課（整開、通識的「本系」不明確，不判斷）。回傳 [{level:'blocked'|'warn', text}]
   */
  function settingLimits(sec, profile, units) {
    const out = [];
    const u = units && units[sec.unit];
    const depts = [profile.dept, ...(profile.additionalDepts || [])].filter(Boolean);
    const own = depts.some((dept) => sec.unit === dept || (sec.alsoUnits || []).includes(dept));
    if (Array.isArray(sec.quota) && sec.quota.length === 10 && u && /學院/.test(u.group || '') && !own) {
      const sameCollege = collegeKey(units, sec.unit) && collegeKey(units, sec.unit) === collegeKey(units, profile.dept);
      const idx = sameCollege ? 7 : 8;
      if (sec.quota[idx] === 0) {
        out.push({ level: 'blocked', text: `選課設定：${sameCollege ? '本院非本系' : '非本院'}學生名額 0，初選選不到` +
          (sec.addOk ? '（只能請老師加簽）' : '，也不開放加簽') });
      }
    }
    if (sec.lowOpen === false) {
      const grades = [];
      for (const m of String(sec.target || '').matchAll(/[^\s一二三四五六]{1,4}?([一二三四五六]+)/g)) for (const ch of m[1]) grades.push('一二三四五六'.indexOf(ch) + 1);
      const min = grades.length ? Math.min(...grades) : 0;
      if (min && Number(profile.grade) < min) out.push({ level: 'blocked', text: `選課設定：不開放低年級選修（開課對象「${sec.target}」，目前大${'一二三四五六'[profile.grade - 1]}）` });
    }
    if (sec.addOk === false && !(sec.facts && sec.facts.no_add)) out.push({ level: 'info', text: '選課設定：不開放加簽' });
    return out;
  }

  const Nccu = { SOURCES, RULES, ONE_PER_TERM, GENED, GENED_TOTAL, INFO_EXEMPT_DEPTS,
    cleanCode, code6, code9th, secPart, recPart, isRepeat, termCategory, genedUnitCategory, genedDetailDisplay, courseUnitDisplay, courseTypeLabels, genedDomain, genedLimits,
    creditLimits, fullYearPart1Status, targetsMine, guanDangFor, enrichRecords, collegeKey, englishGuanDang, isGraduateOnly, teacherRandom, notePrereqs, checkNotePrereqs,
    sameCourse, checkSysPrereqs, settingLimits };
  root.Nccu = Nccu;
  if (typeof module !== 'undefined') module.exports = Nccu;
})(typeof window !== 'undefined' ? window : globalThis);
