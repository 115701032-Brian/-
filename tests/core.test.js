/* 核心邏輯測試：node tests/core.test.js（讀取本地開課資料與畢業規則） */
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const U = require('../static/js/util.js');
const A = require('../static/js/audit.js');
const S = require('../static/js/scheduler.js');
const N = require('../static/js/nccu.js');

const DATA = path.join(__dirname, '..', 'data');
const read = (p) => JSON.parse(fs.readFileSync(path.join(DATA, p), 'utf8'));

function loadCatalog() {
  const index = read('courses/index.json');
  const sems = {};
  for (const [sem, info] of Object.entries(index.semesters)) {
    sems[sem] = info.published ? S.indexSemester(sem, read(info.file).sections) : S.indexSemester(sem, [], false);
  }
  return { sems, units: read('units.json').units, shortNames: S.deriveShortNames(Object.values(sems)) };
}

function loadRecords() {
  const rows = U.parseCSV(fs.readFileSync(path.join(DATA, 'samples', '風管113入學_大一修課紀錄_模擬.csv'), 'utf8'));
  return rows.slice(1).map((r, i) => ({ id: String(i), sem: r[0], code: r[1], name: r[2], credits: Number(r[3]),
    unit: /^[0-9A-Z]{3}$/.test(r[4]) ? r[4] : '', unitText: /^[0-9A-Z]{3}$/.test(r[4]) ? '' : r[4], status: r[5] }));
}

const catalog = loadCatalog();
const rule = read('rules/308_113-115.json');
const mathRule = read('rules/701_113-115.json');
const psychologyRule = read('rules/702_115.json');
const iciRulesIndex = read('rules/index.json');
const iciRule = read('rules/ZU1_115.json');
const minorIndex = JSON.parse(fs.readFileSync(path.join(DATA, 'rules/minors/index.json'), 'utf8'));
const psychologyMinor = read('rules/minors/702_115.json');
const koreanMinor = read('rules/minors/507_115.json');
const iciMinor = read('rules/minors/ZU1_115.json');
const records = loadRecords();
const profile = { dept: '308', short: '風管', grade: 2 };
const settings = { minCredits: 0, maxCredits: 25, nodeLimit: 30000 };
let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('✓', name); } catch (e) { console.error('✗', name, '\n ', e.message); process.exitCode = 1; }
}
const semCodes = (y) => ({ 1: y + '1', 2: y + '2' });
const ctxFor = (y, plan, conditions = {}, extra = {}) => ({ catalog, plan, semCodes: semCodes(y), profile, units: catalog.units,
  rule, records, conditions, settings: { ...settings, ...extra } });

test('簡稱推導：308 → 風管', () => assert.strictEqual(catalog.shortNames['308'], '風管'));
test('ZU1 系所代碼可載入本系與輔系規則及課程簡稱', () => {
  const primary = iciRulesIndex.rules.find((item) => item.deptName === '創新國際學院學士班');
  const minor = minorIndex.programs.find((item) => item.dept === 'ZU1');
  assert.strictEqual(primary.dept, 'ZU1');
  assert.strictEqual(primary.file, 'rules/ZU1_115.json');
  assert.deepStrictEqual(iciRule.scopes.dept.units, ['ZU1']);
  assert.strictEqual(minor.file, 'rules/minors/ZU1_115.json');
  assert.strictEqual(iciMinor.requiredCredits, 33);
  assert.ok(catalog.shortNames.ZU1);
  assert.strictEqual(A.checkScope({ scopes: { college: { label: '本院開課', unitPrefixes: ['Z'] } } },
    { scope: 'college' }, { unit: 'ZU1' }).ok, true);
});
test('雙主修規則整合：來源 ID 不衝突，且 courseCodes 可比對', () => {
  const combined = A.combineRules(mathRule, psychologyRule);
  assert.strictEqual(combined.requirements.length, mathRule.requirements.length + psychologyRule.requirements.length);
  assert.strictEqual(new Set(combined.requirements.map((r) => r.id)).size, combined.requirements.length);
  const match = A.matchRequirement(combined, { name: '普通心理學', code: '702001', unit: '702' });
  assert.strictEqual(match.req.sourceType, 'double');
  assert.strictEqual(match.req.name, '普通心理學');
});
test('雙主修共用科目代碼只合併計算一次', () => {
  const source = (dept) => ({ dept, deptName: dept, deptShort: dept, source: { title: dept }, coverage: 'full',
    requirements: [{ id: 'same', name: dept, credits: 3, semesters: 1, names: [dept], codes: ['999999'] }] });
  const combined = A.combineRules(source('本系'), source('雙主修'));
  assert.strictEqual(combined.requirements.length, 1);
  assert.strictEqual(combined.requiredCredits, 3);
});
test('115 輔系索引涵蓋 37 個學士班且所有拆分檔均可讀取', () => {
  assert.strictEqual(minorIndex.programs.length, 37);
  assert.strictEqual(new Set(minorIndex.programs.map((program) => program.dept)).size, 37);
  for (const program of minorIndex.programs) {
    const minor = JSON.parse(fs.readFileSync(path.join(DATA, program.file), 'utf8'));
    assert.strictEqual(minor.dept, program.dept);
    assert.strictEqual(minor.programType, 'minor');
    assert.deepStrictEqual(Object.keys(minor.tracks || {}), program.tracks);
  }
});
test('雙輔系規則納入獨立必修與群修，且保留輔系來源', () => {
  const combined = A.combineRules(mathRule, null, psychologyMinor, koreanMinor);
  assert.ok(combined.requirements.some((req) => req.sourceType === 'minor1' && req.name === '普通心理學'));
  assert.ok(combined.requirements.some((req) => req.sourceType === 'minor2' && req.name === '初級韓國語'));
  const group = combined.requirements.find((req) => req.sourceType === 'minor1' && req.minorKind === 'group');
  assert.ok(group);
  assert.strictEqual(group.minCourses, 4);
  assert.strictEqual(group.choices.length, 7);
});
test('輔系群修進度同時檢查學分、門數與跨組別門檻', () => {
  const chineseMinor = read('rules/minors/101_115.json');
  const combined = A.combineRules(null, null, chineseMinor);
  const requirement = combined.requirements.find((req) => req.minorKind === 'group');
  const categories = [...new Set(requirement.choices.map((choice) => choice.group))];
  const selected = [
    ...requirement.choices.filter((choice) => choice.group === categories[0]).slice(0, 3),
    ...requirement.choices.filter((choice) => choice.group === categories[1]).slice(0, 3),
  ];
  const completed = selected.map((course, i) => ({ id: String(i), sem: `11${i + 1}1`, name: course.name,
    credits: course.credits, unit: '101', status: U.STATUS.PASSED }));
  const audit = A.run(combined, completed, [], { dept: '101', entry: 115, units: catalog.units });
  const progress = audit.reqs.find((item) => item.req.id === requirement.id);
  assert.strictEqual(progress.courseCount, 6);
  assert.strictEqual(progress.groupCount, 2);
  assert.strictEqual(progress.status, 'done');
});
test('雙主修必修會進入自動排課候選', () => {
  const section = { id: '702001001', sem: '1151', code: '702001', cls: '00', part: '1',
    name: '普通心理學', credits: 3, unit: '702', kind: '必修', target: '心理一',
    level: '學士班', time: '', slots: [], note: '', facts: {} };
  const syntheticCatalog = { ...catalog, sems: { ...catalog.sems,
    1151: S.indexSemester('1151', [section]), 1152: S.indexSemester('1152', [], true) } };
  const combined = A.combineRules(mathRule, psychologyRule);
  const res = S.autoSchedule({ ...ctxFor('115', { 1: [], 2: [] }), catalog: syntheticCatalog, rule: combined,
    records: [], profile: { dept: '701', short: '應數', priorityShorts: ['心理'],
      additionalPrograms: [{ dept: '702', short: '心理' }], grade: 1, entry: 115 },
    activeTerms: [1] });
  assert.ok(res.plan[1].some((e) => e.id === section.id));
  assert.strictEqual(S.eligibility(section, { dept: '701', short: '應數', additionalPrograms: [{ dept: '702', short: '心理' }],
    grade: 1 }, catalog.units).level, 'ok');
});
test('輔系群修自動排課達成群數門檻且不重複選課', () => {
  const chineseMinor = read('rules/minors/101_115.json');
  const combined = A.combineRules(null, null, chineseMinor);
  const requirement = combined.requirements.find((req) => req.minorKind === 'group');
  const groups = [...new Set(requirement.choices.map((choice) => choice.group))];
  const choices = [
    ...requirement.choices.filter((choice) => choice.group === groups[0]).slice(0, 3),
    ...requirement.choices.filter((choice) => choice.group === groups[1]).slice(0, 3),
  ];
  const sections = choices.map((choice, i) => {
    const code = `101${String(101 + i).padStart(3, '0')}`;
    return { id: `${code}001`, sem: '1151', code, name: choice.name, credits: choice.credits,
      unit: '101', cls: '00', part: '1', kind: '選修', target: '全校', level: '學士班',
      time: `一${i + 1}`, slots: [`一${i + 1}`], note: '', facts: {} };
  });
  const testCatalog = { ...catalog, sems: { 1151: S.indexSemester('1151', sections), 1152: S.indexSemester('1152', [], true) } };
  const res = S.autoSchedule({ ...ctxFor('115', { 1: [], 2: [] }), catalog: testCatalog, rule: combined, records: [],
    profile: { dept: '308', short: '風管', grade: 2, entry: 115, extra: 'minor', additionalPrograms: [] },
    semCodes: semCodes('115'), realSemCodes: semCodes('115'), activeTerms: [1],
    settings: { ...settings, minCredits: 0, maxCredits: 25 } });
  const chosen = res.plan[1].map((item) => testCatalog.sems['1151'].byId[item.id]).filter((item) => item && A.groupForItem(requirement, item));
  assert.strictEqual(chosen.length, 6);
  assert.strictEqual(new Set(chosen.map((item) => item.code)).size, chosen.length);
  assert.ok(new Set(chosen.map((item) => A.groupForItem(requirement, item))).size >= 2);
});
test('排課優先順序為本系必修高於雙主修必修與輔系必修', () => {
  const sourceRule = (dept, name, code) => ({ dept, deptName: dept, deptShort: dept, coverage: 'full',
    source: { title: dept }, requirements: [{ id: dept, name, names: [name], codes: [code], credits: 3, semesters: 1, suggest: ['1-1'] }] });
  const minor = { dept: '702', deptName: '心理學系', deptShort: '心理', programType: 'minor', requiredCredits: 3,
    requirements: [{ id: 'm', name: '輔系必修', kind: 'required', credits: 3, courses: [{ name: '輔系課', credits: 3 }] }] };
  const combined = A.combineRules(sourceRule('308', '本系課', '308001'),
    sourceRule('double', '雙主修課', '702001'), minor);
  const names = ['本系課', '雙主修課', '輔系課'];
  const sections = names.map((name, i) => {
    const code = ['308001', '702001', '702002'][i];
    return { id: `${code}001`, sem: '1151', code, name, credits: 3, unit: '999', cls: '00',
      part: '1', kind: '必修', target: '全校', level: '學士班', time: '一1', slots: ['一1'], note: '', facts: {} };
  });
  const testCatalog = { ...catalog, sems: { 1151: S.indexSemester('1151', sections), 1152: S.indexSemester('1152', [], true) } };
  const res = S.autoSchedule({ ...ctxFor('115', { 1: [], 2: [] }), catalog: testCatalog, rule: combined, records: [],
    profile: { dept: '308', short: '本系', grade: 1, entry: 115, additionalPrograms: [] },
    semCodes: semCodes('115'), realSemCodes: semCodes('115'), activeTerms: [1],
    settings: { ...settings, minCredits: 0, maxCredits: 25 } });
  const chosen = res.plan[1].map((item) => testCatalog.sems['1151'].byId[item.id]).filter(Boolean);
  assert.deepStrictEqual(chosen.map((item) => item.name), ['本系課']);
});
test('輔系規則指定下學期的必修不會提前排入上學期', () => {
  const minor = { dept: '702', deptName: '心理學系', deptShort: '心理', programType: 'minor',
    requiredCredits: 3, requirements: [{ id: 'm', name: '下學期必修', kind: 'required', credits: 3,
      courses: [{ name: '下學期必修', credits: 3, term: 2 }] }] };
  const combined = A.combineRules(null, null, minor);
  const section = { id: '702099001', sem: '1151', code: '702099', name: '下學期必修', credits: 3,
    unit: '702', cls: '00', part: '1', kind: '必修', target: '全校', level: '學士班',
    time: '一1', slots: ['一1'], note: '', facts: {} };
  const testCatalog = { ...catalog, sems: { 1151: S.indexSemester('1151', [section]), 1152: S.indexSemester('1152', [], true) } };
  const res = S.autoSchedule({ ...ctxFor('115', { 1: [], 2: [] }), catalog: testCatalog, rule: combined, records: [],
    profile: { dept: '308', short: '風管', grade: 1, entry: 115, additionalPrograms: [] },
    semCodes: semCodes('115'), realSemCodes: semCodes('115'), activeTerms: [1, 2],
    settings: { ...settings, minCredits: 0, maxCredits: 25 } });
  assert.ok(!res.plan[1].some((item) => item.id === section.id));
});
test('已收錄課程的開課單位代碼都能對應 units.json', () => {
  for (const sd of Object.values(catalog.sems)) {
    for (const section of sd.sections) {
      assert.ok(catalog.units[section.unit], `${section.sem} ${section.id}: ${section.unit}`);
    }
  }
});
test('課程查詢篩選：星期與節次採 AND，且不限條件不影響結果', () => {
  const section = { slots: ['一D', '一5', '二3'] };
  assert.ok(S.matchesSearchFilters(section, {}));
  assert.ok(S.matchesSearchFilters(section, { day: '一' }));
  assert.ok(S.matchesSearchFilters(section, { period: '3' }));
  assert.ok(S.matchesSearchFilters(section, { day: '一', period: '5' }));
  assert.ok(!S.matchesSearchFilters(section, { day: '三' }));
  assert.ok(!S.matchesSearchFilters(section, { day: '二', period: '5' }));
  assert.ok(!S.matchesSearchFilters(section, { day: '一', period: '3' }));
});
test('課程查詢篩選：多選星期與節次以任一符合時段命中', () => {
  const section = { slots: ['一D', '一5', '二3'] };
  assert.ok(S.matchesSearchFilters(section, { days: ['一', '二'], periods: ['3', '5'] }));
  assert.ok(S.matchesSearchFilters(section, { days: ['二', '三'], periods: [] }));
  assert.ok(S.matchesSearchFilters(section, { days: [], periods: ['D', 'A'] }));
  assert.ok(!S.matchesSearchFilters(section, { days: ['二', '三'], periods: ['5'] }));
  assert.ok(S.matchesSearchFilters(section, { days: ['五'], periods: ['7'] }, ['五7', '五8']));
  assert.ok(!S.matchesSearchFilters(section, { days: ['五'], periods: ['7'] }));
});
test('課程查詢網格：精確比對多個不連續時段，且納入實習有效節次', () => {
  const section = { slots: ['一2', '二4', '三5'] };
  assert.ok(S.matchesSearchFilters(section, { slots: ['一2', '二4'] }));
  assert.ok(!S.matchesSearchFilters(section, { slots: ['一4'] }));
  assert.ok(S.matchesSearchFilters(section, { slots: [] }));
  assert.ok(S.matchesSearchFilters(section, { slots: ['五7'] }, ['一1', '五7', '五8']));
  assert.ok(!S.matchesSearchFilters(section, { slots: ['五7'] }, ['一1', '五8']));
});
test('課程類型篩選採多選聯集，並與時段條件交集', () => {
  const units = { '2S5': { name: '自然科學類通識', group: '整開' } };
  const section = { unit: '2S5', kind: '選修', slots: ['一2'], core: '否', name: '自然科學課程' };
  assert.ok(S.matchesSearchFilters(section, { types: ['必修', '自然科學類通識'] }, section.slots, units));
  assert.ok(S.matchesSearchFilters(section, { types: ['通識'] }, section.slots, units));
  assert.ok(S.matchesSearchFilters(section, { types: ['整開'] }, section.slots, units));
  assert.ok(!S.matchesSearchFilters(section, { types: ['必修', '核心通識'] }, section.slots, units));
  assert.ok(!S.matchesSearchFilters(section, { types: ['自然科學類通識'], slots: ['二4'] }, section.slots, units));
  assert.strictEqual(N.genedUnitCategory({ unit: '2S6' }, catalog.units), '跨領域類通識');
});
test('通識開課單位名稱歸入課程類型，非通識單位維持原類型', () => {
  const section = { unit: '2S5', kind: '選修' };
  assert.strictEqual(N.genedUnitCategory(section, catalog.units), '自然科學類通識');
  assert.deepStrictEqual(N.courseTypeLabels(section, catalog.units), ['選修', '自然科學類通識']);
  assert.deepStrictEqual(N.courseTypeLabels({ unit: '308', kind: '必修' }, catalog.units), ['必修']);
  assert.strictEqual(N.genedUnitCategory({ unit: '2S5自然科學類通識' }, {}), '自然科學類通識');
  assert.strictEqual(N.genedUnitCategory({ unit: '2S9' }, { '2S9': { name: '跨領域通識課程' } }), '跨領域通識課程');
});
test('核心通識標記加入課程類型，跨學期生效且不重複或影響非核心課程', () => {
  const coreSections = Object.values(catalog.sems).flatMap((sd) => sd.sections).filter((s) => s.core === '是');
  assert.ok(coreSections.length > 0, '本地學期資料應包含核心通識標記');
  for (const section of coreSections) {
    assert.ok(N.courseTypeLabels(section, catalog.units).includes('核心通識'), section.id);
  }
  assert.deepStrictEqual(N.courseTypeLabels({ kind: '必修', core: '否' }, {}), ['必修']);
  assert.deepStrictEqual(N.courseTypeLabels({ kind: '核心通識', core: 'Yes' }, {}), ['核心通識']);
});
test('通識詳情分開顯示單位與原始對象，資格判定仍採一般課程原始對象', () => {
  const gened = catalog.sems['1151'].sections.find((s) => s.unit === '2S5');
  assert.ok(gened);
  assert.notStrictEqual(gened.target, catalog.units[gened.unit].name);
  assert.strictEqual(N.genedUnitCategory(gened, catalog.units), catalog.units[gened.unit].name);
  assert.strictEqual(gened.target, '應物所');
  assert.deepStrictEqual(N.genedDetailDisplay(gened, catalog.units), { unit: '應用物理研究所', audience: '不限' });
  const regular = { unit: 'dept', target: '財管三', facts: {}, note: '', level: '學士班' };
  assert.strictEqual(N.genedDetailDisplay(regular, {}), null);
  const eligibility = S.eligibility(regular, { grade: 2, short: '風管', dept: '308' }, { dept: { group: '學院' } });
  assert.ok(eligibility.reasons.some((reason) => reason.includes('開課對象為「財管三」')));
});
test('大學英文（一）通識詳情補全外文中心名稱並顯示不限', () => {
  const section = catalog.sems['1151'].sections.find((s) => s.name === '大學英文（一）' && s.unit === '2S2');
  assert.ok(section);
  assert.strictEqual(section.target, '外文中');
  assert.deepStrictEqual(N.genedDetailDisplay(section, catalog.units), { unit: '外文中心', audience: '不限' });
  assert.strictEqual(N.courseUnitDisplay(section, catalog.units), '外文中心');
});
test('課程詳情以各學期的開課系級顯示開課單位，空值回退代碼名稱', () => {
  for (const sd of Object.values(catalog.sems)) {
    for (const section of sd.sections) {
      if (!section.target || N.genedDetailDisplay(section, catalog.units)) continue;
      assert.strictEqual(N.courseUnitDisplay(section, catalog.units), section.target, `${section.sem} ${section.id}`);
    }
  }
  assert.strictEqual(N.courseUnitDisplay({ unit: '308', target: '' }, catalog.units), '308 風險管理與保險學系');
});
test('通識單位名稱能對應領域，並以領域計入通識學分', () => {
  const section = catalog.sems['1151'].sections.find((s) => s.unit === '2S5');
  assert.ok(section);
  assert.strictEqual(N.genedDomain({ unit: '2S9' }, { '2S9': { name: '自然科學類通識' } }).key, 'nat');
  const planned = { key: `p:1:${section.id}`, id: section.id, code: section.code, name: section.name,
    credits: section.credits, unit: section.unit, sem: section.sem, part: section.part };
  const result = A.run(null, [], [planned], { dept: '308', entry: 115, units: catalog.units });
  const natural = result.gened.domains.find((domain) => domain.key === 'nat');
  assert.strictEqual(natural.planned, section.credits);
  assert.strictEqual(result.assign[planned.key].reqName, '通識：自然科學');
  assert.match(result.assign[planned.key].basis, /自然科學領域/);
});
test('應用數學系 113–115 入學規則包含基礎必修且不設擋修', () => {
  assert.deepStrictEqual(mathRule.entryYears, [113, 114, 115]);
  const indexEntry = read('rules/index.json').rules.find((r) => r.dept === '701' && r.entryYears.includes(113));
  assert.ok(indexEntry && indexEntry.file === 'rules/701_113-115.json', '規則索引應能找到新檔');
  for (const name of ['微積分', '線性代數', '高等微積分', '代數學', '機率論']) {
    assert.ok(mathRule.requirements.some((req) => req.name === name), `缺少必修：${name}`);
  }
  assert.ok(mathRule.requirements.every((req) => !req.prereq || req.prereq.length === 0));
});

test('情境1：仍缺的必修與學分', () => {
  const r = A.run(rule, records, []);
  const st = Object.fromEntries(r.reqs.map((x) => [x.req.id, x.status]));
  assert.strictEqual(st.calculus, 'done');
  assert.strictEqual(st.econ, 'done');
  assert.strictEqual(st.acct1, 'done');      // 已認列抵免
  assert.strictEqual(st.civil, 'inProgress'); // 1131 未通過、1132 修課中
  for (const id of ['riskmgmt', 'life', 'stat1', 'property', 'stat2', 'contract', 'ethics']) assert.strictEqual(st[id], 'missing', id);
  assert.strictEqual(r.required.done, 6 + 6 + 3 + 3); // 微積分、經濟學、初會、保險學
  // 體育選修 3 門只採計 2 學分：3+3+3+3+3+2+0 (1131) + 3+3+3+2 (1132) - 1 cap
  assert.strictEqual(r.credits.done, 3 + 3 + 3 + 3 + 3 + 2 + 0 + 3 + 3 + 3 + 2 + 2);
  assert.strictEqual(r.credits.inProgress, 2);
});

test('開課單位不符不計入必修', () => {
  const r = A.run(rule, [{ id: 'x', name: '民法概要', credits: 2, unit: '119', status: '已通過' }], []);
  assert.strictEqual(r.reqs.find((x) => x.req.id === 'civil').status, 'missing');
  assert.match(r.assign['r:x'].basis, /不符/);
});

test('自動排課（114 學年）：上下學期都排、無衝堂', () => {
  const res = S.autoSchedule(ctxFor('114', { 1: [], 2: [] }));
  assert.ok(res.ok);
  const names = (t) => res.plan[t].map((e) => catalog.sems['114' + t].byId[e.id].name);
  console.log('   上:', names(1).join('、'), ' 下:', names(2).join('、'));
  assert.ok(names(1).includes('人壽保險'));
  assert.ok(names(1).includes('統計學（一）'));
  assert.ok(names(2).includes('財產保險'));
  assert.ok(names(2).includes('統計學（二）'));
  const an = S.analyze(ctxFor('114', res.plan));
  assert.strictEqual(an[1].conflicts.length + an[2].conflicts.length, 0);
  const rm = res.unscheduled.find((u) => u.key === 'riskmgmt');
  assert.ok(rm, '風險管理 114 學年本系未開，應列為未排入');
  console.log('   未排入:', res.unscheduled.map((u) => u.label + '：' + u.reasons.join('／')).join(' | '));
});

test('情境2：週五禁排＋早八避開，套用到上下學期', () => {
  const cond = { hard: [{ type: 'forbid_time', days: [5], periods: [], semester: 'all', text: '週五不排' }],
    prefs: [{ type: 'avoid_time', days: [1, 2, 3, 4, 5], periods: ['1'], weight: 3, semester: 'all', text: '早八盡量避開' }] };
  const res = S.autoSchedule(ctxFor('114', { 1: [], 2: [] }, cond));
  for (const t of [1, 2]) {
    for (const e of res.plan[t]) {
      const sec = catalog.sems['114' + t].byId[e.id];
      const eff = S.effectiveSlots(sec, catalog.sems['114' + t]);
      assert.ok(!eff.some((s) => s[0] === '五'), `${sec.name} 排在週五`);
      assert.ok(!eff.some((s) => s.endsWith('1')), `${sec.name} 排在早八`);
    }
  }
});
test('硬限制：實習時段也禁排，必修無班可選時說明衝突原因', () => {
  const testCatalog = { ...catalog, sems: { ...catalog.sems } };
  for (const term of [1, 2]) {
    const sem = '114' + term;
    const source = catalog.sems[sem];
    const sections = source.sections.map((sec) => {
      const match = A.matchRequirement(rule, sec);
      if (!match || !match.req || match.req.id !== 'life') return sec;
      return { ...sec, facts: { ...(sec.facts || {}), ta_slots: ['五7'] }, _eff: null, _extra: null };
    });
    testCatalog.sems[sem] = S.indexSemester(sem, sections);
  }
  const cond = { hard: [{ type: 'forbid_time', days: [5], periods: [], semester: 'all', text: '週五不要排課' }] };
  const res = S.autoSchedule({ ...ctxFor('114', { 1: [], 2: [] }, cond), catalog: testCatalog });
  assert.ok(res.ok);
  for (const t of [1, 2]) {
    const sd = testCatalog.sems['114' + t];
    for (const e of res.plan[t]) {
      assert.ok(!S.effectiveSlots(sd.byId[e.id], sd).some((slot) => slot[0] === '五'), `${e.id} 的正課或實習排在週五`);
    }
  }
  const missed = res.unscheduled.find((item) => item.key === 'life');
  assert.ok(missed, '衝突的必修應列入未排清單');
  assert.ok(missed.reasons.some((reason) => /硬限制.*週五不要排課/.test(reason)), missed.reasons.join('；'));
});
test('硬限制：既有鎖定課與禁排時段衝突時不產生違反條件的方案', () => {
  const sd = catalog.sems['1141'];
  const friday = sd.sections.find((sec) => S.effectiveSlots(sec, sd).some((slot) => slot[0] === '五'));
  assert.ok(friday, '測試資料需有週五課程');
  const cond = { hard: [{ type: 'forbid_time', days: [5], periods: [], semester: 'all', text: '週五不要排課' }] };
  const res = S.autoSchedule(ctxFor('114', { 1: [{ id: friday.id, locked: true }], 2: [] }, cond));
  assert.strictEqual(res.ok, false);
  assert.ok(res.conditionConflicts.some((conflict) => conflict.id === friday.id));
});
test('情境3：鎖定必修＋手動換到衝堂班次 → 偵測衝突 → 重排保留鎖定', () => {
  const sd = catalog.sems['1141'];
  const life = sd.sections.find((s) => s.name === '人壽保險');
  const statClash = sd.sections.find((s) => s.name === '統計學（一）' && s.slots.some((x) => life.slots.includes(x)));
  assert.ok(statClash, '應有與人壽保險衝堂的統計學班次');
  const plan = { 1: [{ id: life.id, locked: true, origin: 'auto' }, { id: statClash.id, locked: false, origin: 'manual' }], 2: [] };
  const an = S.analyze(ctxFor('114', plan));
  assert.strictEqual(an[1].conflicts.length, 1);
  const res = S.autoSchedule(ctxFor('114', plan));
  assert.ok(res.ok);
  assert.ok(res.plan[1].some((e) => e.id === life.id && e.locked), '鎖定的人壽保險應留在原班');
  const an2 = S.analyze(ctxFor('114', res.plan));
  assert.strictEqual(an2[1].conflicts.length, 0);
  assert.ok(res.plan[1].some((e) => catalog.sems['1141'].byId[e.id].name === '統計學（一）'), '統計學應換到不衝堂的班');
});

test('鎖定課彼此衝堂 → 回報，不重排', () => {
  const sd = catalog.sems['1141'];
  const life = sd.sections.find((s) => s.name === '人壽保險');
  const statClash = sd.sections.find((s) => s.name === '統計學（一）' && s.slots.some((x) => life.slots.includes(x)));
  const res = S.autoSchedule(ctxFor('114', { 1: [{ id: life.id, locked: true }, { id: statClash.id, locked: true }], 2: [] }));
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.lockConflicts.length, 1);
});

test('跨學期先修：再保險（下）以上學期保險學通過為前提', () => {
  const recs = records.filter((r) => r.name !== '保險學');
  const s1 = catalog.sems['1141'].sections.find((s) => s.name === '保險學' && s.unit === '308');
  const s2 = catalog.sems['1142'].sections.find((s) => s.name === '再保險');
  const plan = { 1: [{ id: s1.id }], 2: [{ id: s2.id }] };
  const an = S.analyze({ ...ctxFor('114', plan), records: recs });
  assert.match(an[2].prereq[s2.id][0].text, /以上學期「保險學」通過為前提/);
  const an2 = S.analyze({ ...ctxFor('114', { 1: [], 2: [{ id: s2.id }] }), records: recs });
  assert.strictEqual(an2[2].prereq[s2.id][0].level, 'error');
});

test('修課中先修：保險契約法以修課中的民法概要為前提', () => {
  const sec = catalog.sems['1142'].sections.find((s) => s.name === '保險契約法') ||
    catalog.sems['1141'].sections.find((s) => s.name === '保險契約法');
  const term = sec.sem.endsWith('1') ? 1 : 2;
  const life = catalog.sems['1141'].sections.find((s) => s.name === '人壽保險');
  const plan = { 1: [{ id: life.id }], 2: [] };
  plan[term].push({ id: sec.id });
  const an = S.analyze(ctxFor('114', plan));
  const texts = an[term].prereq[sec.id].map((x) => x.text).join('；');
  assert.match(texts, /以修課中的「民法概要」本學期通過為前提/);
});

test('同科不同班：重複排入偵測', () => {
  const st = catalog.sems['1141'].sections.filter((s) => s.name === '統計學（一）');
  const an = S.analyze(ctxFor('114', { 1: [{ id: st[0].id }, { id: st[4].id }], 2: [] }));
  assert.strictEqual(an[1].duplicates.length, 1);
});

test('未公布節次：115 學年下學期列為待公告', () => {
  const res = S.autoSchedule(ctxFor('115', { 1: [], 2: [] }));
  assert.ok(res.plan[2].length > 0 && res.plan[2].every((e) => e.pending));
  console.log('   115 下待公告:', res.plan[2].map((e) => e.label + (e.ref && !e.ref.none ? `（參考 ${e.ref.sem} ${e.ref.time}）` : '')).join('、'));
});

test('缺少畢業規則：仍可分析衝堂', () => {
  const sd = catalog.sems['1141'];
  const a = sd.sections.find((s) => s.slots.includes('一2'));
  const b = sd.sections.find((s) => s.slots.includes('一2') && s.id !== a.id);
  const an = S.analyze({ ...ctxFor('114', { 1: [{ id: a.id }, { id: b.id }], 2: [] }), rule: null });
  assert.strictEqual(an[1].conflicts.length, 1);
  const r = A.run(null, records, []);
  assert.strictEqual(r.hasRule, false);
});

test('實習時段納入衝堂：微積分＋微積分實習', () => {
  const sd = catalog.sems['1141'];
  const calc = sd.byId['308002001'];
  assert.ok(S.effectiveSlots(calc, sd).includes('五7'));
});

test('TA 備註時段解析並納入衝堂，不增加學分', () => {
  const ta = { id: 'ta-note', sem: '1141', code: 'ta-note', cls: '01', part: '1', name: 'TA課程', credits: 3,
    unit: 'ZZZ', kind: '選修', smt: '', target: '', level: '學士班', time: '四1', slots: ['四1'],
    teacher: '', room: '', note: 'TA(四)EF' };
  const clash = { ...ta, id: 'ta-clash', code: 'ta-clash', name: '另一課', credits: 2, time: '四E', slots: ['四E'], note: '' };
  const sd = S.indexSemester('1141', [ta, clash]);
  const testCatalog = { ...catalog, sems: { ...catalog.sems, '1141': sd } };
  const an = S.analyze({ ...ctxFor('114', { 1: [{ id: ta.id }, { id: clash.id }], 2: [] }),
    catalog: testCatalog, rule: null, records: [] });

  assert.deepStrictEqual(ta.facts.ta_slots, ['四E', '四F']);
  assert.ok(S.effectiveSlots(ta, sd).includes('四F'));
  assert.strictEqual(an[1].conflicts.length, 1);
  assert.ok(an[1].conflicts[0].slots.includes('四E'));
  assert.strictEqual(an[1].credits, 5);
});

test('備註實習多組星期節次完整納入詳情節次與衝堂檢查', () => {
  const ta = { id: 'multi-ta', sem: '1141', code: 'multi-ta', cls: '01', part: '1', name: '實習課程', credits: 3,
    unit: 'ZZZ', kind: '選修', smt: '', target: '', level: '學士班', time: '一1', slots: ['一1'],
    teacher: '', room: '', note: '實習課為三、C及五、78' };
  const clash = { ...ta, id: 'fri-clash', code: 'fri-clash', name: '週五課程', credits: 2,
    time: '五7', slots: ['五7'], note: '' };
  const sd = S.indexSemester('1141', [ta, clash]);
  const testCatalog = { ...catalog, sems: { ...catalog.sems, '1141': sd } };
  const an = S.analyze({ ...ctxFor('114', { 1: [{ id: ta.id }, { id: clash.id }], 2: [] }),
    catalog: testCatalog, rule: null, records: [] });

  assert.deepStrictEqual(ta.facts.ta_slots, ['三C', '五7', '五8']);
  assert.deepStrictEqual(S.effectiveSlots(ta, sd), ['一1', '三C', '五7', '五8']);
  assert.ok(an[1].conflicts.some((conflict) => conflict.slots.includes('五7')));
});

test('自動排課納入零學分體育課並避開已占用時段', () => {
  const section = (id, name, credits, unit, time) => ({
    id, sem: '1141', code: id.slice(0, 6), cls: '01', part: '1', name, credits, unit,
    kind: '必修', smt: '單學期科目', target: '體育', level: '學士班', time, slots: [time],
    teacher: '', room: '', note: '',
  });
  const locked = section('308999001', '已鎖定課程', 3, '308', '一1');
  const unavailable = section('002901001', '零學分體育（衝堂）', 0, '6S1', '一1');
  const available = section('002902001', '零學分體育（可排）', 0, '6S1', '二1');
  const sd1 = S.indexSemester('1141', [locked, unavailable, available]);
  const sd2 = S.indexSemester('1142', []);
  const testCatalog = { ...catalog, sems: { ...catalog.sems, '1141': sd1, '1142': sd2 } };
  const res = S.autoSchedule({ ...ctxFor('114', { 1: [{ id: locked.id, locked: true }], 2: [] }),
    catalog: testCatalog, rule: null, records: [], activeTerms: [1] });

  assert.ok(res.ok);
  assert.ok(res.plan[1].some((entry) => entry.id === available.id && entry.origin === 'auto-pe'));
  assert.ok(!res.plan[1].some((entry) => entry.id === unavailable.id));
});

test('選課資格：企業倫理限大三以上', () => {
  const sec = catalog.sems['1141'].sections.find((s) => s.name === '企業倫理與社會責任');
  assert.strictEqual(S.eligibility(sec, profile, catalog.units).level, 'blocked');
  assert.notStrictEqual(S.eligibility(sec, { ...profile, grade: 3 }, catalog.units).level, 'blocked');
});

test('搜尋上限：nodeLimit 很小時標示未完成', () => {
  const res = S.autoSchedule(ctxFor('114', { 1: [], 2: [] }, {}, { nodeLimit: 3 }));
  assert.strictEqual(res.truncated, true);
});

// ---- 當學期不重排、全學年課程灌檔 ----
const frozenCtx = (plan, extra = {}) => ({ ...ctxFor('115', plan), semCodes: { 1: '1151', 2: '1142' },
  realSemCodes: { 1: '1151', 2: '1152' }, activeTerms: [2], ...extra });
const fy1151 = catalog.sems['1151'].byId['000211011']; // 政治學（全學年）上學期 01 班

test('灌檔：當學期課表的全學年課程，下學期自動帶入同一班', () => {
  assert.ok(S.isFullYearPart1(fy1151));
  const res = S.autoSchedule(frozenCtx({ 1: [{ id: fy1151.id, locked: false, origin: 'manual' }], 2: [] }));
  const e = res.plan[2].find((x) => x.id === '000211012');
  assert.ok(e, '下學期應有 000211012');
  assert.strictEqual(e.origin, 'auto-enroll');
  assert.ok(e.locked);
  assert.deepStrictEqual(res.plan[1], [], '當學期不輸出新課表（由畫面保留原樣）');
});

test('灌檔：修課中的紀錄（含科目編號）也會灌檔', () => {
  const recs = records.concat([{ id: 'r9', sem: '1151', code: '000211011', name: '政治學', credits: 3, unit: '', status: '修課中' }]);
  const res = S.autoSchedule({ ...frozenCtx({ 1: [], 2: [] }), records: recs });
  assert.ok(res.plan[2].some((x) => x.id === '000211012' && x.origin === 'auto-enroll'));
});

test('當學期的必修不會在下學期重排一次', () => {
  const life = catalog.sems['1151'].sections.find((s) => { const m = A.matchRequirement(rule, s); return m && m.req && m.req.id === 'life'; });
  assert.ok(life, '1151 應有人壽保險');
  const res = S.autoSchedule(frozenCtx({ 1: [{ id: life.id, locked: false, origin: 'manual' }], 2: [] }));
  const names = res.plan[2].map((e) => catalog.sems['1142'].byId[e.id].name);
  assert.ok(!names.includes(life.name), names.join('、'));
});

test('灌檔：上下學期一起排時，上學期鎖定的全學年課程帶入下學期同一班', () => {
  const s1 = catalog.sems['1141'].sections.find((s) => S.isFullYearPart1(s) && catalog.sems['1142'].byId[s.id.slice(0, -1) + '2']);
  const res = S.autoSchedule(ctxFor('114', { 1: [{ id: s1.id, locked: true, origin: 'manual' }], 2: [] }));
  assert.ok(res.ok);
  assert.ok(res.plan[2].some((e) => e.id === s1.id.slice(0, -1) + '2' && e.origin === 'auto-enroll'));
});

test('灌檔：自動排入的全學年必修（上），下學期同一班一起排入', () => {
  // 大一、沒有修課紀錄：微積分、經濟學（全學年必修）會排在上學期
  const res = S.autoSchedule({ ...ctxFor('114', { 1: [], 2: [] }), records: [], profile: { ...profile, grade: 1 } });
  const sd1 = catalog.sems['1141'];
  const fy = res.plan[1].map((e) => sd1.byId[e.id]).filter(S.isFullYearPart1);
  assert.ok(fy.length >= 2, '上學期應排入全學年必修');
  for (const s of fy) {
    const want = s.id.slice(0, -1) + '2';
    const e = res.plan[2].find((x) => x.id === want);
    assert.ok(e && e.origin === 'auto-enroll', `${s.name} 下學期應灌檔同一班 ${want}`);
  }
  // 下學期不會另外再排同一科目的其他班
  const codes2 = res.plan[2].map((e) => catalog.sems['1142'].byId[e.id].code);
  assert.strictEqual(new Set(codes2).size, codes2.length);
});

// ---- 政大全校選課規定（選課須知 114.07、選課 Q&A、通識架構表） ----
const g1 = { ...profile, grade: 1 };
const sd1141 = catalog.sems['1141'];

test('科目代碼：重複修習看課名＋第 9 碼（Q&A 範例：微積分 000711012 與 701001002）', () => {
  const sec = { name: '微積分', code: '701001', id: '701001002', part: '2' };
  assert.ok(N.isRepeat(sec, { name: '微積分', code: '000711012', sem: '1132' }));
  assert.ok(!N.isRepeat({ name: '微積分', code: '000711', id: '000711012', part: '2' }, { name: '微積分', code: '000711011', sem: '1131' }), '上下學期不是重複');
  assert.ok(N.isRepeat({ name: '保險學', code: '300921', id: '300921001', part: '1' }, { name: '保險學', code: '', sem: '1131' }), '沒填代碼時用學期推上下');
  assert.strictEqual(N.code6('calculus#2'), '');
  assert.strictEqual(N.code6('INSURANCE'), '');
  assert.strictEqual(N.code6('zu1014011'), 'ZU1014');
});

test('同名不同科目：商院選修「保險學」300921 不計入必修「保險學」308001', () => {
  const sec = catalog.sems['1142'].byId['300921001'];
  assert.ok(sec && sec.name === '保險學');
  const m = A.matchRequirement(rule, sec);
  assert.ok(m && !m.req && /科目代碼 300921/.test(m.reason), JSON.stringify(m));
  assert.ok(A.matchRequirement(rule, sd1141.byId['308001001']).req, '308001 才是必修');
  const r = A.run(rule, [{ id: 'a', sem: '1142', code: '300921001', name: '保險學', credits: 3, unit: '308', status: '已通過' }], []);
  assert.strictEqual(r.reqs.find((x) => x.req.id === 'insurance').status, 'missing');
});

test('歷年重複修習：已修過的同名課再排入不計學分', () => {
  const recs = [{ id: 'a', sem: '1131', code: '308001001', name: '保險學', credits: 3, unit: '308', status: '已通過' }];
  const r = A.run(rule, recs, [{ key: 'p:2:300921001', id: '300921001', code: '300921', name: '保險學', credits: 3, unit: '308', sem: '1142', part: '1' }]);
  assert.strictEqual(r.assign['p:2:300921001'].counted, 0);
  assert.ok(r.assign['p:2:300921001'].repeat);
  const an = S.analyze({ ...ctxFor('114', { 1: [], 2: [{ id: '300921001' }] }), records: recs });
  assert.ok(/重複修習/.test(an[2].repeats['300921001'] || ''), '課表上要標示重複修習');
});

test('必修灌檔：大一的本系必修灌檔課程自動排入（含全學年下學期同一班）', () => {
  const res = S.autoSchedule({ ...ctxFor('114', { 1: [], 2: [] }), records: [], profile: g1 });
  const guan = res.plan[1].filter((e) => e.guan && e.origin === 'auto-enroll').map((e) => e.id);
  for (const id of ['308001001', '308002001', '308003011']) assert.ok(guan.includes(id), `${id} 應自動灌檔：${guan.join('、')}`);
  assert.ok(res.plan[2].some((e) => e.id === '308002002' && e.origin === 'auto-enroll'), '微積分下學期同一班');
});

test('大一大學英文：外文中心依學院灌檔（商學院 四234），班次由學校分配', () => {
  const res = S.autoSchedule({ ...ctxFor('114', { 1: [], 2: [] }), records: [], profile: g1 });
  const e = res.plan[1].find((x) => x.classUnknown);
  assert.ok(e, '上學期應有大學英文');
  const sec = sd1141.byId[e.id];
  assert.ok(/^大學英文/.test(sec.name) && sec.time === '四234', `${sec.name} ${sec.time}`);
  assert.ok(res.plan[2].some((x) => x.classUnknown), '下學期也有大學英文（二）');
});

test('必修灌檔：已修過不灌、使用者移除後不再放回', () => {
  const recs = [{ id: 'a', sem: '1131', code: '308001001', name: '保險學', credits: 3, unit: '308', status: '已通過' }];
  const r1 = S.autoSchedule({ ...ctxFor('114', { 1: [], 2: [] }), records: recs, profile: g1 });
  assert.ok(!r1.plan[1].some((e) => e.id === '308001001'));
  assert.ok(r1.enrollMissing.some((m) => /保險學.*重複修習/.test(m)));
  const r2 = S.autoSchedule({ ...ctxFor('114', { 1: [], 2: [] }), records: [], profile: g1, declinedEnroll: ['1141:308003'] });
  assert.ok(!r2.plan[1].some((e) => e.id === '308003011'));
  assert.ok(r2.enrollMissing.some((m) => /民法概要.*自行退選/.test(m)));
});

test('科目衝堂：中文通識每學期限 1 門；當學期同名不同代碼＝重複修習', () => {
  const chinese = sd1141.sections.filter((s) => s.code.startsWith('031')).slice(0, 2);
  const an = S.analyze(ctxFor('114', { 1: [...chinese.map((s) => ({ id: s.id })), { id: '308002001' }, { id: '000711001' }], 2: [] }));
  assert.ok(an[1].catOver.some((c) => c.cat === '中文通識' && c.ids.length === 2));
  assert.ok(an[1].nameDups.some((d) => d.name === '微積分'), '微積分 308002 與 000711 同學期');
});

test('自動排課：同類別（中文通識）每學期只排 1 門', () => {
  const conds = { prefs: [{ type: 'prefer_keyword', keyword: '國文－古典詩', semester: '1', weight: 5 },
    { type: 'prefer_keyword', keyword: '國文－臺灣文學', semester: '1', weight: 5 }] };
  const res = S.autoSchedule(ctxFor('114', { 1: [], 2: [] }, conds));
  const n = res.plan[1].map((e) => sd1141.byId[e.id]).filter((s) => N.termCategory(s) === '中文通識').length;
  assert.ok(n <= 1, `中文通識排了 ${n} 門`);
});

test('一鍵排課會依通識領域缺額，在空堂排入通識課', () => {
  const res = S.autoSchedule({ ...ctxFor('114', { 1: [], 2: [] }), records: [],
    profile: { ...profile, entry: 113 } });
  assert.ok(res.ok);
  const autoGened = [1, 2].flatMap((t) => res.plan[t].filter((e) => e.origin === 'auto-gened')
    .map((e) => ({ term: t, sec: catalog.sems['114' + t].byId[e.id] })));
  assert.ok(autoGened.length > 0, '應排入至少一門符合領域需求的通識');
  for (const { sec } of autoGened) assert.ok(N.genedDomain(sec), `${sec.name} 不是可辨識的通識`);
  const an = S.analyze({ ...ctxFor('114', res.plan), records: [] });
  assert.strictEqual(an[1].conflicts.length + an[2].conflicts.length, 0);
});

test('全學年課程：上學期未修時仍可排下學期並提示確認', () => {
  const an = S.analyze({ ...ctxFor('114', { 1: [], 2: [{ id: '000211012' }] }), records: [] });
  assert.ok((an[2].prereq['000211012'] || []).some((p) => p.level === 'warn' && /仍允許排入/.test(p.text)));
  const an2 = S.analyze({ ...ctxFor('114', { 1: [{ id: '000211011' }], 2: [{ id: '000211012' }] }), records: [] });
  assert.ok(!(an2[2].prereq['000211012'] || []).some((p) => p.level === 'error'), '上學期有排不應有擋修錯誤');
  const conds = { prefs: [{ type: 'prefer_keyword', keyword: '政治學', semester: '2', weight: 5 }] };
  const base = ctxFor('114', { 1: [], 2: [] }, conds);
  const scheduled = S.autoSchedule({ ...base, rule: null, records: [], activeTerms: [2] });
  assert.ok(scheduled.plan[2].some((e) => e.id === '000211012'), '上學期未修仍能自動排入下學期班次');

  const section = (part) => ({ id: `70100100${part}`, sem: `114${part}`, code: '701001', cls: '00', part,
    name: '微積分', credits: 3, unit: '701', kind: '必修', smt: '全學年科目', target: '應數一',
    level: '學士班', time: '', slots: [], note: '', facts: {} });
  const oneYearRule = { coverage: 'full', requirements: [
    { id: 'calc', name: '微積分', credits: 6, semesters: 2, suggest: ['1-1', '1-2'], scope: 'dept', names: ['微積分'] }
  ], scopes: { dept: { units: ['701'] } } };
  const syntheticCatalog = { ...catalog, sems: { ...catalog.sems,
    1141: S.indexSemester('1141', [section('1')]), 1142: S.indexSemester('1142', [section('2')]) } };
  const partTwo = S.autoSchedule({ ...base, catalog: syntheticCatalog, rule: oneYearRule, records: [],
    profile: { dept: '701', short: '應數', grade: 1, entry: 113 }, activeTerms: [2] });
  assert.ok(partTwo.plan[2].some((e) => e.id === '701001002'),
    '全學年必修的下學期不應依賴本次也排入上學期');
});

test('建議下學期的單學期必修只會排入下學期', () => {
  const section = (term) => ({ id: `70177700${term}`, sem: `114${term}`, code: '701777', cls: '00',
    part: String(term), name: '下學期必修', credits: 3, unit: '701', target: '應數一',
    level: '學士班', time: '', slots: [], note: '', facts: {} });
  const singleTermRule = { source: { title: '測試規則' }, coverage: 'full', requirements: [
    { id: 'term-two', name: '下學期必修', credits: 3, semesters: 1, suggest: ['1-2'], names: ['下學期必修'] },
  ] };
  const syntheticCatalog = { ...catalog, sems: { ...catalog.sems,
    1141: S.indexSemester('1141', [section(1)]), 1142: S.indexSemester('1142', [section(2)]) } };
  const res = S.autoSchedule({ ...ctxFor('114', { 1: [], 2: [] }), catalog: syntheticCatalog,
    rule: singleTermRule, records: [], profile: { dept: '701', short: '應數', grade: 1 } });
  assert.ok(!res.plan[1].some((e) => e.id === '701777001'), '不得把下學期必修提前排入上學期');
  assert.ok(res.plan[2].some((e) => e.id === '701777002'), '下學期班次應排入下學期');
});

test('必修候選班次優先選擇備註標示本系優先的班次', () => {
  const section = (cls, note) => ({ id: `7017780${cls}`, sem: '1141', code: '701778', cls,
    part: '1', name: '優先班必修', credits: 3, unit: '701', target: '應數一',
    level: '學士班', time: '', slots: [], note, facts: {} });
  const priorityRule = { source: { title: '測試規則' }, coverage: 'full', requirements: [
    { id: 'priority', name: '優先班必修', credits: 3, semesters: 1, suggest: ['1-1'], names: ['優先班必修'] },
  ] };
  const syntheticCatalog = { ...catalog, sems: { ...catalog.sems,
    1141: S.indexSemester('1141', [section('01', ''), section('02', '應數優先，灌檔')]) } };
  const res = S.autoSchedule({ ...ctxFor('114', { 1: [], 2: [] }), catalog: syntheticCatalog,
    rule: priorityRule, records: [], profile: { dept: '701', short: '應數', grade: 1 } });
  assert.ok(res.plan[1].some((e) => e.id === '701778002'), '應優先排入備註「應數優先」班次');
  assert.ok(!res.plan[1].some((e) => e.id === '701778001'), '無備註班次不應勝過本系優先班次');
  assert.strictEqual(S.eligibility({ ...section('03', '外系優先') }, { dept: '701', short: '應數', grade: 1 },
    { 701: { group: '理學院' } }).priorityMine, false);
  assert.strictEqual(S.eligibility({ ...section('04', '限外系') }, { dept: '701', short: '應數', grade: 1 },
    { 701: { group: '理學院' } }).priorityMine, false);
  assert.strictEqual(S.eligibility({ ...section('05', '心理雙主修優先') },
    { dept: '701', short: '應數', priorityShorts: ['心理'], grade: 1 },
    { 701: { group: '理學院' } }).priorityMine, true);
});

test('硬限制「必排含關鍵字」會優先於衝突的普通必修', () => {
  const section = (id, name) => ({ id, sem: '1141', code: id.slice(0, 6), cls: id.slice(-2),
    part: '1', name, credits: 3, unit: '701', target: '應數一', level: '學士班',
    time: '一2', slots: ['一2'], note: '', facts: {} });
  const reqRule = { source: { title: '測試規則' }, coverage: 'full', requirements: [
    { id: 'ordinary', name: '普通必修', credits: 3, semesters: 1, suggest: ['1-1'], names: ['普通必修'] },
  ] };
  const syntheticCatalog = { ...catalog, sems: { ...catalog.sems,
    1141: S.indexSemester('1141', [section('701779001', '普通必修'), section('701780001', '指定課')]) } };
  const res = S.autoSchedule({ ...ctxFor('114', { 1: [], 2: [] }), catalog: syntheticCatalog,
    rule: reqRule, records: [], profile: { dept: '701', short: '應數', grade: 1, entry: 108 },
    conditions: { hard: [{ type: 'must_include', keyword: '指定', semester: '1' }] }, activeTerms: [1] });
  assert.ok(res.plan[1].some((e) => e.id === '701780001'), '必排關鍵字課程應勝出');
  assert.ok(!res.plan[1].some((e) => e.id === '701779001'), '衝突普通必修應讓位給硬限制');
});

test('學則學分上下限與研究所科目限制', () => {
  assert.deepStrictEqual([N.creditLimits(2, 'none').min, N.creditLimits(2, 'none').max], [12, 25]);
  assert.deepStrictEqual([N.creditLimits(4, 'minor').min, N.creditLimits(4, 'minor').max], [10, 28]);
  assert.strictEqual(N.creditLimits(1, 'double').max, 31);
  const grad = { id: 'X00001001', code: 'X00001', name: '研究方法', level: '碩士班', unit: '308', target: '', note: '', facts: {} };
  assert.strictEqual(S.eligibility(grad, g1, catalog.units).level, 'blocked');
  assert.notStrictEqual(S.eligibility(grad, { ...profile, grade: 3 }, catalog.units).level, 'blocked');
});

test('通識：領域上限與 28 學分，超過的不計入畢業學分', () => {
  const rec = (i, unit, c) => ({ id: 'g' + i, sem: '113' + (1 + (i % 2)), code: '', name: '通識' + i, credits: c, unit, status: '已通過' });
  const recs = [rec(1, '2S1', 3), rec(2, '2S1', 3), rec(3, '2S1', 3)]; // 中文上限 6
  const r = A.run(rule, recs, [], { dept: '308', entry: 113 });
  assert.strictEqual(r.gened.domains.find((d) => d.key === 'chinese').counted, 6);
  assert.strictEqual(r.assign['r:g3'].counted, 0);
  assert.match(r.assign['r:g3'].note, /中國語文/);
  const many = Array.from({ length: 12 }, (_, i) => rec(10 + i, ['2S3', '2S4', '2S5', '2S8', '2S7', '2S2'][i % 6], 3));
  const r2 = A.run(rule, many, [], { dept: '308', entry: 113 });
  assert.ok(r2.gened.counted <= 28, String(r2.gened.counted));
});

// ---- Codex 紅隊回報的問題（回歸測試） ----
const allSems = Object.values(catalog.sems);
const P = (id, sem, code, name, credits, status, unit = '308') => ({ id, sem, code, name, credits, unit, status });

test('紅隊 1：全學年下學期及格不能代替上學期（上學期不及格仍擋修）', () => {
  const recs = [P('a', '1132', '308002002', '微積分', 3, '已通過'), P('b', '1141', '308002001', '微積分', 3, '未通過')];
  const an = S.analyze({ ...ctxFor('114', { 1: [], 2: [{ id: '308002002' }] }), records: recs });
  assert.ok((an[2].prereq['308002002'] || []).some((p) => p.level === 'error'), JSON.stringify(an[2].prereq));
  const prog = S.recordProgress(rule, recs);
  assert.strictEqual(prog['calculus#1'].done, 0);
  assert.strictEqual(prog['calculus#2'].done, 3);
});

test('紅隊 2：一鍵排課不會跨學期排入重複修習；轉檔的下學期若重複只提醒', () => {
  const plan = { 1: [{ id: '308001001', origin: 'manual' }], 2: [{ id: '300921001', origin: 'manual' }] };
  const res = S.autoSchedule({ ...ctxFor('114', plan), records: [] });
  const ids = [...res.plan[1], ...res.plan[2]].map((e) => e.id);
  assert.ok(!(ids.includes('308001001') && ids.includes('300921001')), ids.join('、'));
  const an = S.analyze({ ...ctxFor('114', { 1: [{ id: '308001001' }], 2: [{ id: '300921001' }] }), records: [] });
  assert.ok(/上學期課表已排/.test(an[2].repeats['300921001'] || ''), '課表上標示跨學期重複');
  const recs = [P('a', '1132', '000711002', '微積分', 3, '已通過', '000')];
  const r2 = S.autoSchedule({ ...ctxFor('114', { 1: [], 2: [] }), records: recs, profile: g1 });
  assert.ok(!r2.plan[2].some((e) => e.id === '308002002'), '下學期微積分屬重複修習，不排入');
  assert.ok(r2.enrollMissing.some((m) => /微積分.*重複修習/.test(m)));
});

test('紅隊 3：同學期兩門同名課（第 9 碼不同）也是重複修習，只計一門', () => {
  const recs = [P('a', '1142', '000211012', '政治學', 3, '已通過', '000'), P('b', '1142', '000226021', '政治學', 3, '已通過', '000')];
  const r = A.run(null, recs, []);
  assert.strictEqual(r.credits.done, 3);
  assert.ok(r.assign['r:b'].repeat && /同學期/.test(r.assign['r:b'].basis));
});

test('紅隊 4：分組必修（地政系土測／土管／土資）不自動灌檔，空課表也能排', () => {
  assert.strictEqual(N.targetsMine('地二土測', '地', 2), 'track');
  assert.strictEqual(N.targetsMine('地二土管地二土資', '地', 2), 'track');
  assert.strictEqual(N.targetsMine('風管一', '風管', 1), true);
  assert.strictEqual(N.targetsMine('企管一甲企管二乙', '企管', 2), true);
  assert.strictEqual(N.targetsMine('風管一會計一', '風管', 1), true);
  assert.strictEqual(N.targetsMine('風管二', '風管', 1), false);
  const land = { dept: '207', short: catalog.shortNames['207'], grade: 2 };
  const res = S.autoSchedule({ ...ctxFor('114', { 1: [], 2: [] }), rule: null, records: [], profile: land });
  assert.ok(res.ok, JSON.stringify(res.lockConflicts || []));
  assert.ok(res.enrollMissing.some((m) => /分組必修/.test(m)));
});

test('紅隊 5：灌檔後超過學分上限要回報', () => {
  const ids = ['000216011', '000347071', '000357011', '000358021', '010120001', '010923001', '070171021', '070172021'];
  const res = S.autoSchedule({ ...ctxFor('114', { 1: ids.map((id) => ({ id, locked: true, origin: 'manual' })), 2: [] }), records: [], activeTerms: [1] });
  assert.ok(res.ok);
  assert.ok(res.plan[1].some((e) => e.guan), '仍會灌檔');
  assert.ok(res.creditGaps.some((g) => /超過/.test(g)), res.creditGaps.join('；'));
});

test('紅隊 6：微積分實習跟微積分一起灌檔，不會提醒退選', () => {
  const res = S.autoSchedule({ ...ctxFor('114', { 1: [], 2: [] }), records: [], profile: g1 });
  assert.ok(!res.enrollMissing.some((m) => /微積分實習/.test(m)), res.enrollMissing.join('\n'));
  assert.ok(/微積分實習/.test(res.plan[1].find((e) => e.id === '308002001').reason));
});

test('紅隊 7：6 碼代碼的單學期課，用開課資料補上第 9 碼＝1', () => {
  const [r] = N.enrichRecords([P('a', '1142', '300921', '保險學', 3, '已通過')], allSems, catalog.units);
  assert.strictEqual(r.part, '1');
  const [r2] = N.enrichRecords([P('b', '1142', '', '保險學', 3, '已通過')], allSems, catalog.units);
  assert.strictEqual(N.recPart(r2), '1');
  const an = S.analyze({ ...ctxFor('115', { 1: [{ id: '308001001' }], 2: [] }), records: [r] });
  assert.ok(an[1].repeats['308001001'], '1151 再修保險學＝重複修習');
});

test('紅隊 8：移除的灌檔以實際學期記錄，不影響下一學年', () => {
  const base = { ...ctxFor('114', { 1: [], 2: [] }), records: [], activeTerms: [2],
    semCodes: { 1: '1151', 2: '1142' }, realSemCodes: { 1: '1151', 2: '1152' }, estimated: { 2: true } };
  const has = (res) => res.plan[2].some((e) => e.id === '308010001' && e.guan);
  assert.ok(has(S.autoSchedule({ ...base, declinedEnroll: ['1142:308010'] })), '1142 的移除不影響 1152');
  assert.ok(!has(S.autoSchedule({ ...base, declinedEnroll: ['1152:308010'] })));
});

test('紅隊 9：多班必修灌檔但時段相同，先佔住時段（班次由學校分配）', () => {
  const hist = { dept: '103', short: catalog.shortNames['103'], grade: 1 };
  const res = S.autoSchedule({ ...ctxFor('114', { 1: [], 2: [] }), rule: null, records: [], profile: hist, activeTerms: [1] });
  const e = res.plan[1].find((x) => sd1141.byId[x.id].code === '103264');
  assert.ok(e && e.guan && e.classUnknown, JSON.stringify(res.plan[1]));
});

test('紅隊 10：開課單位寫中文名稱或只有完整代碼，通識領域仍正確（上限照算）', () => {
  const recs = ['044008001', '044014001', '044022001', '044049001'].map((c, i) =>
    ({ id: 'h' + i, sem: '1141', code: c, name: '人文' + i, credits: 2, unit: '', unitText: '人文學類通識', status: '已通過' }));
  const r = A.run(rule, N.enrichRecords(recs, allSems, catalog.units), [], { dept: '308', entry: 113 });
  assert.strictEqual(r.gened.domains.find((d) => d.key === 'hum').counted, 7);
  assert.strictEqual(r.credits.done, 7);
});

// ---- Codex 紅隊第二輪 ----
test('紅隊 2-1：同一學期（下）的紀錄重複輸入，不能抵上學期', () => {
  const lower = P('a', '1132', '308002002', '微積分', 3, '已通過');
  const recs = [lower, { ...lower, id: 'copy' }];
  const prog = S.recordProgress(rule, recs);
  assert.strictEqual(prog['calculus#1'].done, 0);
  assert.strictEqual(prog.calculus.done, 3);
  const an = S.analyze({ ...ctxFor('114', { 1: [], 2: [{ id: '308002002' }] }), records: recs });
  assert.ok((an[2].prereq['308002002'] || []).some((p) => p.level === 'error'));
  const res = S.autoSchedule({ ...ctxFor('114', { 1: [], 2: [] }), records: recs });
  assert.ok(res.plan[1].some((e) => e.id === '308002001'), '仍要排微積分（上）');
  // 整學年記成一筆 6 學分：上下學期都算完成
  const whole = S.recordProgress(rule, [P('w', '1131', '308002', '微積分', 6, '已通過')]);
  assert.strictEqual(whole['calculus#1'].done + whole['calculus#2'].done, 6);
});

test('紅隊 2-2：必修灌檔若與另一學期鎖定的同名課重複，不排入並提醒', () => {
  const cs = { dept: '703', short: catalog.shortNames['703'], grade: 2 };
  const res = S.autoSchedule({ ...ctxFor('114', { 1: [{ id: '701788001', locked: true, origin: 'manual' }], 2: [] }),
    rule: null, records: [], profile: cs });
  assert.ok(!res.plan[2].some((e) => e.id === '703022001'), JSON.stringify(res.plan[2]));
  assert.ok(res.enrollMissing.some((m) => /演算法.*重複修習/.test(m)));
  const an = S.analyze({ ...ctxFor('114', res.plan), rule: null, records: [], profile: cs });
  assert.deepStrictEqual(Object.keys(an[2].repeats), []);
});

test('紅隊 2-3：開課對象涵蓋所有組（地二土管地二土資地二土測）＝全年級灌檔', () => {
  const land = { dept: '207', short: catalog.shortNames['207'], grade: 2 };
  const res = S.autoSchedule({ ...ctxFor('114', { 1: [], 2: [] }), rule: null, records: [], profile: land, activeTerms: [1] });
  assert.ok(res.plan[1].some((e) => e.id === '207094001' && e.guan), res.plan[1].map((e) => e.id).join('、'));
});

test('紅隊 2-4：上學期班次由學校分配時，下學期轉檔也標「由學校分配」或只提醒', () => {
  const chi = { dept: '101', short: catalog.shortNames['101'], grade: 2 };
  const res = S.autoSchedule({ ...ctxFor('114', { 1: [], 2: [] }), rule: null, records: [], profile: chi });
  const e1 = res.plan[1].find((e) => e.id === '101008001');
  assert.ok(e1 && e1.classUnknown);
  const e2 = res.plan[2].find((e) => e.id === '101008002');
  assert.ok(!e2 || e2.classUnknown, JSON.stringify(e2));
});

test('紅隊 2-5：沒填代碼時用紀錄的學期、開課單位判斷學期別', () => {
  const [r] = N.enrichRecords([P('a', '1142', '', '微積分', 3, '已通過', '305')], allSems, catalog.units);
  assert.strictEqual(N.recPart(r), '1', '305018001 是單學期課');
});

// ---- 分派、備註擋修、隨機教師 ----
const sd1142 = catalog.sems['1142'];
test('分派：上學期修楊素芬的統計學（一），下學期自動放入楊素芬的統計學（二）', () => {
  assert.strictEqual(S.sequelOf(sd1141.byId['000359051'], sd1142).id, '000360051');
  const res = S.autoSchedule(ctxFor('114', { 1: [{ id: '000359051', locked: true, origin: 'manual' }], 2: [] }));
  const e = res.plan[2].find((x) => x.id === '000360051');
  assert.ok(e && e.origin === 'auto-enroll' && /楊素芬/.test(e.reason), JSON.stringify(e));
  assert.ok(!res.plan[2].some((x) => x.id !== '000360051' && sd1142.byId[x.id].code === '000360'), '不會再排另一班統計學（二）');
});

test('分派：一鍵排課排入統計學（一）時，（二）跟著同一位老師', () => {
  const res = S.autoSchedule(ctxFor('114', { 1: [], 2: [] }));
  const s1 = res.plan[1].map((e) => sd1141.byId[e.id]).find((s) => s.name === '統計學（一）');
  const s2 = res.plan[2].map((e) => sd1142.byId[e.id]).find((s) => s.name === '統計學（二）');
  assert.ok(s1 && s2, '兩學期都要有統計學');
  assert.strictEqual(s2.teacher, s1.teacher);
});

test('備註擋修：中級會計學（一）「擋修初會(一)、初會(二)」', () => {
  const an = S.analyze({ ...ctxFor('114', { 1: [{ id: '000323011' }], 2: [] }), records: [] });
  assert.ok((an[1].prereq['000323011'] || []).some((p) => p.level === 'error' && /擋修/.test(p.text) && /初級會計學（二）/.test(p.text)));
  const recs = [P('a', '1131', '000314011', '初級會計學（一）', 3, '已通過', '000'), P('b', '1132', '000315011', '初級會計學（二）', 3, '已通過', '000')];
  const an2 = S.analyze({ ...ctxFor('114', { 1: [{ id: '000323011' }], 2: [] }), records: recs });
  assert.ok(!(an2[1].prereq['000323011'] || []).some((p) => p.level === 'error'));
  const conds = { prefs: [{ type: 'prefer_keyword', keyword: '中級會計學', semester: '1', weight: 5 }] };
  const placed = (r) => r.plan[1].some((e) => sd1141.byId[e.id].name.startsWith('中級會計學'));
  assert.ok(!placed(S.autoSchedule({ ...ctxFor('114', { 1: [], 2: [] }, conds), records: [] })), '沒修初會不排中會');
  assert.ok(placed(S.autoSchedule({ ...ctxFor('114', { 1: [], 2: [] }, conds), records: recs })), '修過初會才排');
});

test('備註先修：縮寫展開、「或」、一學年、建議不檢查', () => {
  const known = () => true;
  const parse = (note) => N.notePrereqs({ note }, known);
  assert.deepStrictEqual(parse('先修經濟、初會一學年')[0].groups, [[['經濟學']], [[{ name: '初級會計學', year: true }]]]);
  assert.deepStrictEqual(parse('先修財務管理或投資學')[0].groups, [[['財務管理'], ['投資學']]]);
  assert.strictEqual(parse('擋修單請找系辦').length, 0);
  assert.strictEqual(parse('建議先修過微積分').length, 0);
  assert.strictEqual(parse('先修課').length, 0);
  const ev = [{ name: '初級會計學（一）', sure: true }, { name: '初級會計學（二）', sure: true }, { name: '經濟學', sure: true }];
  assert.strictEqual(N.checkNotePrereqs({ note: '先修經濟、初會一學年' }, known, ev).length, 0);
  assert.strictEqual(N.checkNotePrereqs({ note: '先修經濟、初會一學年' }, known, ev.slice(1))[0].state, 'missing');
});

test('大學英文：教師由學校隨機分配，不顯示姓名', () => {
  const eng = sd1141.sections.find((s) => /^大學英文/.test(s.name) && s.code.startsWith('032'));
  assert.ok(N.teacherRandom(eng));
  assert.ok(!N.teacherRandom(sd1141.byId['000359051']));
});

// ---------- 選課系統的先修科目設定（選課設定頁，scripts/fetch_courses.py --settings） ----------
test('選課設定：數理統計學（一）擋修機率論（有修即可），且本院非本系名額 0', () => {
  const sec = sd1142.byId['304026001'];
  assert.ok(sec.pre && sec.pre.all, '開課資料要有先修設定');
  const iss = S.notePrereqIssues(sec, catalog, records, '1142', []);
  const err = iss.find((x) => x.sys && x.level === 'error');
  assert.ok(err && err.missing.some((m) => /機率論/.test(m)), JSON.stringify(iss));
  // 有修即可：機率論修過但不及格也算
  const withProb = records.concat([P('pp', '1141', '304025001', '機率論', 3, '未通過', '304')]);
  assert.ok(!S.notePrereqIssues(sec, catalog, withProb, '1142', []).some((x) => x.sys && x.level === 'error'));
  // 風管（商學院）不是統計系：本院非本系名額 0 → 初選選不到
  const el = S.eligibility(sec, profile, catalog.units);
  assert.strictEqual(el.level, 'blocked');
  assert.ok(el.reasons.some((r) => /本院非本系學生名額 0/.test(r)), el.reasons.join('；'));
  assert.notStrictEqual(S.eligibility(sec, { dept: '304', short: '統計', grade: 2 }, catalog.units).level, 'blocked');
});

test('選課設定：需及格的先修（財務管理＝經濟學全學年及格＋初會（一）（二）及格）', () => {
  const sec = sd1141.byId['000347001'];
  assert.ok(sec.pre && sec.pre.all.length === 3);
  const ok = [P('e', '1131', '000219011', '經濟學', 6, '已通過', '000'), P('a', '1131', '000314011', '初級會計學（一）', 3, '已通過', '000'),
    P('b', '1132', '000315011', '初級會計學（二）', 3, '已通過', '000')];
  assert.strictEqual(N.checkSysPrereqs(sec, ok.map((r) => ({ name: r.name, credits: r.credits, part: '1', sure: true }))), null);
  const failedB = ok.map((r) => (r.id === 'b' ? { ...r, status: '未通過' } : r));
  const iss = S.notePrereqIssues(sec, catalog, failedB, '1141', []);
  assert.ok(iss.some((x) => x.sys && x.level === 'error' && x.missing.some((m) => /初級會計學（二）/.test(m))), JSON.stringify(iss));
  const ipB = ok.map((r) => (r.id === 'b' ? { ...r, status: '修課中' } : r));
  assert.ok(S.notePrereqIssues(sec, catalog, ipB, '1141', []).some((x) => x.sys && x.level === 'assume'), '修課中＝以通過為前提');
  // 「微積分甲」不能當成「微積分」，但「微積分（一）」算
  assert.ok(N.sameCourse('微積分(一)', '微積分') && !N.sameCourse('微積分甲', '微積分'));
});

test('選課設定：不開放低年級（資訊二的機率論，大一不能選）', () => {
  const sec = sd1141.byId['703017001'];
  assert.strictEqual(sec.lowOpen, false);
  assert.ok(N.settingLimits(sec, { dept: '703', grade: 1 }, catalog.units).some((x) => x.level === 'blocked' && /低年級/.test(x.text)));
  assert.ok(!N.settingLimits(sec, { dept: '703', grade: 2 }, catalog.units).some((x) => /低年級/.test(x.text)));
});

test('一鍵排課偏好「統計」也不會排入擋修或名額 0 的數理統計學', () => {
  const conds = { prefs: [{ type: 'prefer_keyword', keyword: '數理統計', semester: 'all', weight: 5 }] };
  for (const y of ['114', '115']) {
    const res = S.autoSchedule(ctxFor(y, { 1: [], 2: [] }, conds));
    for (const t of [1, 2]) {
      const sd = catalog.sems[y + t];
      if (!sd.published) continue;
      for (const e of res.plan[t]) assert.ok(!['304026', '304029'].includes(sd.byId[e.id].code), `${y + t} 排入了 ${e.id}`);
    }
  }
});

// ---------- 多個方案 ----------
test('多個方案：第 1 個與一鍵排課相同，其餘換了時段或課程、都遵守硬限制', () => {
  const conds = { hard: [{ type: 'forbid_time', days: [5], periods: [], semester: 'all' }] };
  const c = ctxFor('114', { 1: [], 2: [] }, conds);
  const opts = S.autoScheduleOptions(c, 5);
  assert.ok(opts.length >= 2, `只有 ${opts.length} 個方案`);
  assert.deepStrictEqual(opts[0].plan, S.autoSchedule(c).plan);
  const sigs = opts.map((o) => S.planSignature(o.plan, catalog, c.semCodes));
  assert.strictEqual(new Set(sigs).size, opts.length, '方案不可重複');
  for (const o of opts) {
    for (const t of [1, 2]) {
      const sd = catalog.sems['114' + t];
      for (const e of o.plan[t]) if (e.origin !== 'auto-enroll') assert.ok(!S.effectiveSlots(sd.byId[e.id], sd).some((s) => s[0] === '五'), `${e.id} 排在週五`);
    }
    const an = S.analyze({ ...c, plan: o.plan });
    assert.strictEqual(an[1].conflicts.length + an[2].conflicts.length, 0);
    const st = S.planStats(c, o.plan, [1, 2]);
    assert.ok(st[1].freeDays.includes('五') && st[1].credits > 0);
  }
});

test('方案統計：上課天數、早八、空堂（午休不算空堂）', () => {
  const c = ctxFor('114', { 1: [], 2: [] });
  // 統計學（一）000359051 + 一個同一天下午的班次
  const s1 = sd1141.byId['000359051'];
  const day = s1.slots[0][0];
  const pm = sd1141.sections.find((s) => s.slots.length && s.slots.every((x) => x[0] === day && ['D', '5', '6'].includes(x.slice(1))) && s.credits > 0);
  const st = S.planStats(c, { 1: [{ id: s1.id }, { id: pm.id }], 2: [] }, [1])[1];
  assert.strictEqual(st.days, 1);
  assert.strictEqual(st.freeDays.length, 4);
  const idx = (p) => U.PERIODS.indexOf(p);
  const occ = [...new Set([...S.effectiveSlots(s1, sd1141), ...S.effectiveSlots(pm, sd1141)].filter((x) => x[0] === day).map((x) => idx(x.slice(1))))].sort((a, b) => a - b);
  const lunch = occ.includes(idx('C')) ? 0 : 1;
  assert.strictEqual(st.gaps, occ[occ.length - 1] - occ[0] + 1 - occ.length - lunch);
});

console.log(`\n${passed} 項通過`);
