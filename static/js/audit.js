/* 畢業進度審查：把修課紀錄與規劃中的課程對到畢業規則（純函式，無 DOM） */
(function (root) {
  const U = root.Util || require('./util.js');
  const N = root.Nccu || require('./nccu.js');
  const { STATUS, normName } = U;

  /** 某課是否符合規則的開課單位範圍；回傳 {ok, unknown, label} */
  function checkScope(rule, req, item) {
    const scope = req.scope && rule.scopes ? rule.scopes[req.scope] : null;
    if (!scope) return { ok: true, label: '' };
    const unit = String(item.unit || '').trim();
    const text = [item.unitText, item.target].filter(Boolean).join(' ');
    if (!unit && !text) return { ok: true, unknown: true, label: scope.label };
    if (scope.units && scope.units.includes(unit)) return { ok: true, label: scope.label };
    if (scope.unitPrefixes && /^[A-Z0-9]{3}$/i.test(unit) && scope.unitPrefixes.some((p) => unit.startsWith(p))) {
      return { ok: true, label: scope.label };
    }
    if (scope.targetIncludes && scope.targetIncludes.some((t) => text.includes(t) || unit.includes(t))) {
      return { ok: true, label: scope.label };
    }
    return { ok: false, label: scope.label };
  }

  function minorRuleRequirements(rule, key) {
    const raw = rule.requirements || [];
    const requirements = [];
    const aliases = {};
    const sourcePrereqs = [];
    const choicesByRequirement = [];
    const normalizeChoice = (course, group) => {
      const item = typeof course === 'string' ? { name: course } : course || {};
      const names = [...new Set([item.name, ...(item.alt || []), ...(item.names || [])].filter(Boolean))];
      return {
        ...item,
        names,
        group: group || '',
        credits: Number(item.credits) || 0,
      };
    };
    for (const original of raw) {
      const kind = original.kind || 'required';
      const groupChoices = [];
      for (const [group, courses] of Object.entries(original.groups || {})) {
        if (Array.isArray(courses)) groupChoices.push(...courses.map((course) => normalizeChoice(course, group)));
      }
      const courses = (original.courses || []).map((course) => normalizeChoice(course, ''));
      const names = (original.names || []).map((name) => normalizeChoice(name, ''));
      const choices = [...groupChoices, ...courses, ...names];
      if (kind === 'required' || kind === 'prerequisite') {
        const requiredChoices = choices.length ? choices : [normalizeChoice(original, '')];
        requiredChoices.forEach((choice, index) => {
          const id = `${key}:${original.id || original.name}:${index + 1}`;
          const req = {
            ...original,
            ...choice,
            id,
            name: choice.name || choice.names[0] || original.name,
            names: choice.names.length ? choice.names : [choice.name || original.name],
            codes: [...new Set((choice.codes || choice.courseCodes || []).map((code) => N.code6(code)).filter(Boolean))],
            credits: choice.credits || (Number(original.credits) / requiredChoices.length) || 0,
            semesters: choice.fullYear ? 2 : (Number(choice.semesters) || 1),
            suggest: choice.term ? [`1-${choice.term}`] : (choice.suggest || ['1-1', '1-2']),
            sourceType: key,
            sourceDept: rule.dept,
            sourceDeptName: rule.deptName,
            sourceShort: rule.deptShort,
            sourceKey: key,
            minorKind: kind,
            sourcePrereqNames: [...(original.prereq || []), ...(choice.prereq || [])],
          };
          requirements.push(req);
          aliases[`${key}:${original.id || original.name}:${index + 1}`] = id;
          aliases[`${key}:${original.id || original.name}`] = aliases[`${key}:${original.id || original.name}`] || id;
          for (const name of req.names) aliases[`${key}:name:${normName(name)}`] = id;
        });
      } else {
        const allChoices = choices;
        const id = `${key}:${original.id || original.name}`;
        const allNames = [...new Set(allChoices.flatMap((choice) => choice.names))];
        requirements.push({
          ...original,
          id,
          name: original.name,
          names: allNames.length ? allNames : (original.names || [original.name]),
          codes: [],
          credits: Number(original.credits) || 0,
          semesters: 1,
          suggest: ['1-1', '1-2'],
          sourceType: key,
          sourceDept: rule.dept,
          sourceDeptName: rule.deptName,
          sourceShort: rule.deptShort,
          sourceKey: key,
          minorKind: kind,
          choices: allChoices,
          minCourses: Number(original.minCourses) || 0,
          minGroups: Number(original.minGroups) || 0,
          minPerGroup: Number(original.minPerGroup) || 0,
        });
        aliases[`${key}:${original.id || original.name}`] = id;
        for (const name of allNames) aliases[`${key}:name:${normName(name)}`] = id;
        choicesByRequirement.push({ reqId: id, choices: allChoices });
      }
      const sourceId = `${key}:${original.id || original.name}`;
      const reqsForSource = requirements.filter((req) => req.id === sourceId || req.id.startsWith(sourceId + ':'));
      for (const req of reqsForSource) {
        const names = req.sourcePrereqNames || [];
        sourcePrereqs.push({ req, names });
        delete req.sourcePrereqNames;
      }
    }
    const resolveNames = (names) => names.map((name) => aliases[`${key}:name:${normName(name)}`] || aliases[`${key}:${name}`]).filter(Boolean);
    for (const { req, names } of sourcePrereqs) {
      req.prereq = [...new Set(resolveNames(names))];
      req.prereqNames = names.filter((name) => !aliases[`${key}:name:${normName(name)}`] && !aliases[`${key}:${name}`]);
    }
    for (const { reqId, choices } of choicesByRequirement) {
      const req = requirements.find((item) => item.id === reqId);
      req.choicePrereqs = choices.map((choice) => ({
        names: choice.names,
        codes: choice.codes || [],
        prereq: resolveNames(choice.prereq || []).filter((id) => id !== reqId),
        prereqNames: (choice.prereq || []).filter((name) =>
          aliases[`${key}:name:${normName(name)}`] === reqId || !aliases[`${key}:name:${normName(name)}`]),
      }));
      req.groupCourses = choices.filter((choice) => choice.group).map((choice) => ({
        names: choice.names, group: choice.group,
      }));
    }
    return { requirements, aliases };
  }

  function combineRules(primary, secondary, minor1, minor2) {
    if (![primary, secondary, minor1, minor2].some(Boolean)) return null;
    const sources = [
      primary && { key: 'main', rule: primary },
      secondary && { key: 'double', rule: secondary },
      minor1 && { key: 'minor1', rule: minor1 },
      minor2 && { key: 'minor2', rule: minor2 },
    ].filter(Boolean);
    const scopes = {};
    const requirements = [];
    const aliases = {};
    const byCode = new Map();
    for (const { key, rule } of sources) {
      for (const [scopeId, scope] of Object.entries(rule.scopes || {})) scopes[`${key}:${scopeId}`] = scope;
      const normalized = rule.programType === 'minor' ? minorRuleRequirements(rule, key) : {
        requirements: rule.requirements || [],
        aliases: Object.fromEntries((rule.requirements || []).map((req) => [`${key}:${req.id}`, `${key}:${req.id}`])),
      };
      for (const original of normalized.requirements) {
        const codes = [...new Set((original.codes || original.courseCodes || []).map((code) => N.code6(code)).filter(Boolean))];
        const id = original.id.startsWith(`${key}:`) ? original.id : `${key}:${original.id}`;
        const matching = codes.map((code) => byCode.get(code)).find(Boolean);
        const req = matching || {
          ...original,
          id,
          codes,
          names: original.names || [original.name],
          suggest: original.suggest || [],
          semesters: Number(original.semesters) || 1,
          scope: original.scope ? `${key}:${original.scope}` : '',
          sourceType: key,
          sourceDept: rule.dept,
          sourceDeptName: rule.deptName,
          sourceShort: rule.deptShort,
          sourceTitle: rule.source && rule.source.title,
          sourceUrl: rule.source && (rule.source.url || rule.source.registry),
          sourceKey: key,
          sourcePrereqs: (original.prereq || []).map((prereq) => String(prereq).startsWith(`${key}:`) ? prereq : `${key}:${prereq}`),
        };
        if (matching) {
          req.codes = [...new Set([...req.codes, ...codes])];
          req.names = [...new Set([...req.names, ...(original.names || [original.name])])];
          req.credits = Math.max(Number(req.credits) || 0, Number(original.credits) || 0);
          req.semesters = Math.max(req.semesters, Number(original.semesters) || 1);
          req.sourceTypes = [...new Set([...(req.sourceTypes || [req.sourceType]), key])];
          req.prereqNames = [...new Set([...(req.prereqNames || []), ...(original.prereqNames || [])])];
          req.sourcePrereqs = [...new Set([...req.sourcePrereqs, ...(original.prereq || []).map((prereq) =>
            String(prereq).startsWith(`${key}:`) ? prereq : `${key}:${prereq}`)])];
        } else {
          requirements.push(req);
          for (const code of codes) byCode.set(code, req);
        }
        aliases[id] = req.id;
      }
      for (const [alias, target] of Object.entries(normalized.aliases)) aliases[alias] = aliases[target] || target;
    }
    for (const req of requirements) {
      req.prereq = (req.sourcePrereqs || []).map((id) => aliases[id] || id);
      delete req.sourcePrereqs;
      if (req.choicePrereqs) {
        req.choicePrereqs = req.choicePrereqs.map((choice) => ({
          ...choice,
          prereq: (choice.prereq || []).map((id) => aliases[id] || id),
        }));
      }
    }
    const allSpecialRules = sources.flatMap(({ key, rule }) => {
      const notes = rule.specialRules || rule.notes || [];
      return (Array.isArray(notes) ? notes : [notes]).filter(Boolean).map((text) =>
        key === 'double' ? `雙主修（${rule.deptName}）：${text}` :
          key.startsWith('minor') ? `${key === 'minor1' ? '輔系 1' : '輔系 2'}（${rule.deptName}）：${text}` : text);
    });
    const primaryRule = primary || secondary || minor1 || minor2;
    return {
      ...primaryRule,
      source: primaryRule.source || { title: primaryRule.deptName || '輔系規則' },
      sources: sources.map((x) => x.rule),
      requirements,
      scopes,
      creditRules: sources.flatMap((x) => x.rule.creditRules || []),
      specialRules: allSpecialRules,
      coverage: primary ? primary.coverage : secondary ? secondary.coverage : 'full',
      coverageNote: sources.map((x) => x.rule.coverageNote).filter(Boolean).join('；'),
      totalCredits: primary ? primary.totalCredits : secondary ? secondary.totalCredits : null,
      requiredCredits: requirements.reduce((total, req) => total + (Number(req.credits) || 0), 0),
    };
  }

  /**
   * 找出課程對應的必修條件；scope 或科目代碼不符時回傳 mismatch 供說明。
   * 同名課程可能是不同科目（例如風管系必修「保險學」308001 與商院選修「保險學」300921），
   * 規則有列科目代碼（req.codes）時，以科目代碼前 6 碼判斷是哪一門；紀錄沒填代碼才只看課名。
   */
  function matchRequirement(rule, item) {
    if (!rule) return null;
    const n = normName(item.name);
    const code = N.code6(item.code) || N.code6(item.id);
    for (const req of rule.requirements) {
      const codes = req.codes || req.courseCodes || [];
      const names = req.names || [req.name];
      const byName = names.some((x) => normName(x) === n);
      const byCode = !!(code && codes.includes(code));
      if (!byName && !byCode) continue;
      const sc = checkScope(rule, req, item);
      if (!sc.ok) return { req: null, mismatch: req, reason: `課名相同，但不符「${sc.label}」，不計入此必修` };
      if (code && codes.length && !byCode) {
        return { req: null, mismatch: req, reason: `課名相同，但科目代碼 ${code} 不是必修科目表「${req.name}」的科目代碼（${codes.join('、')}），是另一門同名課程，不計入此必修` };
      }
      let basis = `${req.sourceTitle || rule.source.title}：${req.name} ${req.credits} 學分`;
      if (req.semesters > 1) basis += `（全學年，需修 ${req.semesters} 學期）`;
      if (byCode) basis += `；科目代碼 ${code} 相符`;
      else if (codes.length) basis += '；沒有科目代碼，只依課名比對（建議在修課紀錄補上科目代碼）';
      if (sc.label) basis += `；${sc.label}${sc.unknown ? '（紀錄未填開課單位，請自行確認）' : '，符合'}`;
      return { req, basis, scopeUnknown: !!sc.unknown };
    }
    return null;
  }

  function groupForItem(req, item) {
    if (!req || !req.choices) return '';
    const name = normName(item.name);
    const code = N.code6(item.code) || N.code6(item.id);
    const choice = req.choices.find((candidate) =>
      (candidate.names || []).some((value) => normName(value) === name) ||
      (code && (candidate.codes || candidate.courseCodes || []).some((value) => N.code6(value) === code)));
    return choice && choice.group || '';
  }

  /** 判斷重複修習用的課程識別：課名、科目代碼前 6 碼、學期別（第 9 碼） */
  function repeatKey(item, bucket) {
    const code = N.code6(item.code) || N.code6(item.id);
    let part = bucket === 'planned' ? String(item.part || '1') : N.recPart(item);
    return { n: normName(item.name), c: code, p: part, sem: item.sem, name: item.name };
  }

  function creditRuleFor(rule, item) {
    if (!rule || !rule.creditRules) return null;
    const unit = String(item.unit || '');
    const n = normName(item.name);
    return rule.creditRules.find((cr) =>
      (cr.units || []).includes(unit) || (cr.names || []).some((x) => n.includes(normName(x)))) || null;
  }

  /**
   * records: [{id,name,credits,unit,unitText,status,sem}]
   * planned: [{key,id,name,credits,unit,target,sem,semIdx,pending}]
   */
  function run(rule, records, planned, opts = {}) {
    const assign = {};
    const reqState = {};
    const capUsed = {};
    const credits = { done: 0, inProgress: 0, planned: 0 };
    // 通識（109 學年度起入學適用架構表）：各領域上限與總數 28 學分
    const genApplies = opts.entry == null || Number(opts.entry) >= 109;
    const gen = {};
    for (const g of N.genedLimits(opts.dept)) gen[g.key] = { key: g.key, label: g.label, min: g.min, max: g.max, done: 0, inProgress: 0, planned: 0, counted: 0, core: 0 };
    let genCounted = 0;
    const seen = []; // 已採計學分的課，用來判斷重複修習
    if (rule) {
      for (const req of rule.requirements) {
        reqState[req.id] = { req, done: 0, inProgress: 0, planned: 0, pending: 0, parts: { done: 0, inProgress: 0, planned: 0 }, items: [] };
      }
    }

    const items = [];
    for (const r of records) {
      if (r.status === STATUS.FAILED) {
        assign['r:' + r.id] = { counted: 0, note: '未通過，不採計學分' };
        continue;
      }
      const bucket = r.status === STATUS.IN_PROGRESS ? 'inProgress' : 'done';
      items.push({ key: 'r:' + r.id, item: r, bucket, label: r.status });
    }
    for (const p of planned) {
      items.push({ key: p.key, item: p, bucket: 'planned', label: p.pending ? '規劃（待公告）' : '規劃中', pending: p.pending });
    }
    const order = { done: 0, inProgress: 1, planned: 2 };
    items.sort((a, b) => order[a.bucket] - order[b.bucket] || String(a.item.sem || '').localeCompare(String(b.item.sem || '')));

    for (const it of items) {
      const c = Number(it.item.credits) || 0;
      // 重複修習（選課 Q&A）→ 不計學分（體育必修每學期項目不同，不比對）：
      //  當學期：同一學期兩門同名課程，不論科目代碼、學期別
      //  歷年：名稱（或科目代碼前 6 碼）相同且學期別（第 9 碼）相同
      const rk = repeatKey(it.item, it.bucket);
      const sameTerm = (x) => x.sem && rk.sem && String(x.sem) === String(rk.sem) && x.n === rk.n;
      const prev = c > 0 && N.termCategory(it.item) !== '體育必修'
        ? seen.find((x) => sameTerm(x) || ((x.n === rk.n || (rk.c && x.c === rk.c)) && x.p === rk.p)) : null;
      if (prev) {
        assign[it.key] = { counted: 0, bucket: it.bucket, repeat: true, reqName: '重複修習（不計學分）',
          note: '重複修習，不計學分',
          basis: sameTerm(prev)
            ? `與同學期（${prev.sem}）的「${prev.name}」同名，屬當學期重複修習（即使科目代碼、學分不同）；未經系所認定允許，加簽暨退課後系統會刪除，只能保留一門（教務處選課 Q&A）`
            : `與 ${prev.sem || '先前'}「${prev.name}」同名（或同科目代碼）且科目代碼第 9 碼相同，屬重複修習；未經系所認定允許，加簽暨退課後系統會刪除（教務處選課 Q&A）` };
        continue;
      }
      if (c > 0) seen.push(rk);
      let counted = c;
      let note = '';
      const cr = creditRuleFor(rule, it.item);
      if (cr && cr.type === 'exclude') { counted = 0; note = cr.label; }
      if (cr && cr.type === 'cap') {
        const used = capUsed[cr.label] || 0;
        counted = Math.max(0, Math.min(c, cr.max - used));
        capUsed[cr.label] = used + counted;
        if (counted < c) note = `${cr.label}（此課只採計 ${counted} 學分）`;
      }
      const gd = genApplies ? N.genedDomain(it.item, opts.units) : null;
      if (gd && counted > 0) {
        const g = gen[gd.key];
        g[it.bucket] += counted;
        if (it.item.core === '是') g.core += 1;
        const allow = Math.max(0, Math.min(counted, g.max - g.counted, N.GENED_TOTAL - genCounted));
        if (allow < counted) {
          const why = g.counted + counted > g.max ? `「${g.label}」領域上限 ${g.max} 學分` : `通識總數上限 ${N.GENED_TOTAL} 學分`;
          note = (note ? note + '；' : '') + `超過${why}，此課只採計 ${allow} 學分`;
        }
        g.counted += allow; genCounted += allow; counted = allow;
      }
      credits[it.bucket] += counted;

      const m = matchRequirement(rule, it.item);
      const a = { counted, note, bucket: it.bucket };
      if (gd && !(m && m.req)) {
        a.reqName = `通識：${gd.label}`;
        a.basis = `通識課程架構表（109 學年度起入學）：${gd.label}領域${gen[gd.key].min === gen[gd.key].max ? ` ${gen[gd.key].max}` : ` ${gen[gd.key].min}–${gen[gd.key].max}`} 學分，通識合計 ${N.GENED_TOTAL} 學分；超過的學分不計入畢業學分`;
      } else if (m && m.req) {
        const st = reqState[m.req.id];
        const already = st.done + st.inProgress + st.planned;
        if (already >= m.req.credits - 1e-9) {
          if (m.req.minorKind === 'group') {
            const courseKey = N.code6(it.item.code) || normName(it.item.name);
            if (!st.items.some((x) => x.courseKey === courseKey)) {
              st.items.push({ key: it.key, label: it.label, name: it.item.name, sem: it.item.sem,
                courseKey, group: groupForItem(m.req, it.item) });
            }
            a.reqName = `輔系群修：${m.req.name}`;
            a.basis = `${m.req.name} 已達學分門檻，此課仍用於確認選課門數／組別`;
          } else {
            a.reqName = '選修／其他';
            a.basis = `${m.req.name} 已滿足，超出部分計入選修／其他學分`;
          }
        } else {
          const use = Math.min(counted, m.req.credits - already);
          st[it.bucket] += use;
          st.parts[it.bucket] += 1;
          if (it.pending) st.pending += use;
          st.items.push({ key: it.key, label: it.label, name: it.item.name, sem: it.item.sem,
            courseKey: N.code6(it.item.code) || normName(it.item.name), group: groupForItem(m.req, it.item) });
          Object.assign(a, { reqId: m.req.id, reqName: `專業必修：${m.req.name}`, basis: m.basis, scopeUnknown: m.scopeUnknown });
        }
      } else if (m && m.mismatch) {
        a.reqName = '選修／其他';
        a.basis = m.reason;
      } else {
        a.reqName = rule ? '選修／其他（計入畢業總學分）' : '（無可核對的畢業規則）';
        a.basis = rule ? `不在專業必修科目表內，計入最低畢業學分 ${rule.totalCredits}` : '此系所／入學年度尚未建立畢業規則';
      }
      assign[it.key] = a;
    }

    const reqs = rule ? rule.requirements.map((req) => {
      const st = reqState[req.id];
      const enoughCredits = (x) => x >= req.credits - 1e-9;
      const courses = new Set(st.items.map((item) => item.courseKey).filter(Boolean));
      const groups = new Set(st.items.map((item) => item.group).filter(Boolean));
      const enoughCourses = !req.minCourses || courses.size >= req.minCourses;
      const enoughGroups = !req.minGroups || groups.size >= req.minGroups;
      const complete = (x) => enoughCredits(x) && enoughCourses && enoughGroups;
      let status = 'missing';
      if (complete(st.done)) status = 'done';
      else if (complete(st.done + st.inProgress)) status = 'inProgress';
      else if (complete(st.done + st.inProgress + st.planned)) status = st.pending ? 'pending' : 'planned';
      else if (st.done + st.inProgress + st.planned > 0) status = 'partial';
      return { ...st, courseCount: courses.size, groupCount: groups.size, status,
        remaining: Math.max(0, req.credits - st.done - st.inProgress - st.planned) };
    }) : [];

    const sum = (k) => reqs.reduce((s, r) => s + r[k], 0);
    return {
      hasRule: !!rule,
      rule,
      reqs,
      assign,
      credits: {
        ...credits,
        projected: credits.done + credits.inProgress + credits.planned,
        total: rule ? rule.totalCredits : null,
      },
      required: rule ? {
        done: sum('done'), inProgress: sum('inProgress'), planned: sum('planned'), total: rule.requiredCredits,
      } : null,
      gened: {
        applies: genApplies,
        domains: Object.values(gen),
        counted: genCounted,
        total: N.GENED_TOTAL,
        // 核心通識：人文、社會、自然中至少兩個領域各一門（只看得到課表上的班次；修課紀錄沒有核心標記）
        coreDomains: Object.values(gen).filter((g) => ['hum', 'soc', 'nat'].includes(g.key) && g.core > 0).map((g) => g.label),
      },
    };
  }

  /** 依年級判斷某必修是否「本學年或以前就該修」；回傳建議學期 [1|2] 或 null */
  function dueSemesters(req, grade) {
    if (!req.suggest || !req.suggest.length) return null;
    const out = [];
    for (const s of req.suggest) {
      const [y, t] = s.split('-').map(Number);
      if (y <= grade) out.push({ year: y, term: t, overdue: y < grade });
    }
    return out.length ? out : null;
  }

  const Audit = { checkScope, combineRules, matchRequirement, groupForItem, run, dueSemesters };
  root.Audit = Audit;
  if (typeof module !== 'undefined') module.exports = Audit;
})(typeof window !== 'undefined' ? window : globalThis);
