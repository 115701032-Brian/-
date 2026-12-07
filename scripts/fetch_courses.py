"""從政大全校課程查詢（qrysub.nccu.edu.tw 背後的公開 API）下載開課資料，整理成本地 JSON。

用法（在專案根目錄）：
    python scripts/fetch_courses.py 1141 1142 1151 1152

查詢方式參考 https://github.com/yyu0310/nccu-course-mcp ：
  GET https://es.nccu.edu.tw/course/zh-TW/:sem={學期}%20:dp3={開課單位}%20/
  - 公開、免登入；伺服器用舊版 TLS renegotiation，需開 OP_LEGACY_SERVER_CONNECT。
  - 不帶 dp3 的廣域查詢有 500 筆上限，所以逐一開課單位查詢。
開課單位清單取自 qrysub 前端的 https://qrysub.nccu.edu.tw/assets/api/unit.json 。

輸出：
  data/units.json                 開課單位（代碼、名稱、學院群組、學制）
  data/courses/{學期}.json        每筆＝一個班次，只保留學士班可修的課
  data/courses/index.json         各學期是否已公告、筆數、更新日期
"""
import json
import re
import sys
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone, timedelta
from pathlib import Path
from urllib.parse import quote

import requests
from requests.adapters import HTTPAdapter
from urllib3.util.ssl_ import create_urllib3_context

ROOT = Path(__file__).resolve().parent.parent
DATA = ROOT / "data"
API = "https://es.nccu.edu.tw/course/zh-TW"
UNIT_URL = "https://qrysub.nccu.edu.tw/assets/api/unit.json"
TW = timezone(timedelta(hours=8))
DAYS = "一二三四五六日"


class LegacyTLSAdapter(HTTPAdapter):
    def init_poolmanager(self, *args, **kwargs):
        ctx = create_urllib3_context()
        ctx.options |= 0x4  # OP_LEGACY_SERVER_CONNECT
        kwargs["ssl_context"] = ctx
        return super().init_poolmanager(*args, **kwargs)


session = requests.Session()
session.mount("https://", LegacyTLSAdapter())
session.headers.update({
    "Accept": "application/json, text/plain, */*",
    "Origin": "https://qrysub.nccu.edu.tw",
    "Referer": "https://qrysub.nccu.edu.tw/",
    "User-Agent": "nccu-smart-scheduler-student-project/1.0",
})


def load_units():
    tree = session.get(UNIT_URL, timeout=30).json()
    units = {}
    for l1 in tree:
        if l1["utCodL1"] == "0":
            continue
        group = l1["utL1Text"].split(" / ")[0].strip()
        for l2 in l1.get("utL2", []):
            if l2["utCodL2"] == "0":
                continue
            level = l2["utL2Text"].split(" / ")[0].strip()
            for l3 in l2.get("utL3", []):
                code = l3["utCodL3"]
                if code == "0":
                    continue
                name = l3["utL3Text"].split(" / ")[0].strip()
                u = units.setdefault(code, {"code": code, "name": name, "group": group, "levels": []})
                if level not in u["levels"]:
                    u["levels"].append(level)
    return units


def parse_slots(text):
    slots = []
    for day, periods in re.findall(r"([一二三四五六日])([0-9A-G]+)", text or ""):
        slots += [day + p for p in periods]
    return slots


def mine_note(note):
    """從備註抽出排課會用到的事實（實習時段、修課限制、優先、不開放加簽）。"""
    facts = {}
    normalized_note = unicodedata.normalize("NFKC", note or "")
    lab_re = re.compile(r"(?<![A-Za-z])TA(?![A-Za-z])|實習|討論", re.I)
    if lab_re.search(normalized_note):
        slots = []
        time_pattern = re.compile(
            r"(?:星期|週|周)?\s*[（(]?\s*([一二三四五六日])\s*[）)]?\s*"
            r"\s*[、,，]?\s*(?:第\s*)?([0-9A-G](?:\s*[、,，/和及與或&]?\s*[0-9A-G])*)",
            re.I,
        )
        for segment in re.split(r"[。；;!?！？\r\n]+", normalized_note):
            if not lab_re.search(segment):
                continue
            for day, periods in time_pattern.findall(segment):
                slots.extend(day + period for period in re.sub(r"[^0-9A-G]", "", periods.upper()))
        if slots:
            facts["ta_slots"] = list(dict.fromkeys(slots))
        else:
            facts["ta_unknown"] = True
    restr = re.findall(r"限[^。；，,]{1,25}?(?:修習|修讀|選課|選修|學生|生)", note)
    if restr:
        facts["restriction"] = "；".join(dict.fromkeys(s.strip() for s in restr))
    prio = re.findall(r"[^。；]*(?:優先|灌檔)[^。；]*", note)
    if prio:
        facts["priority"] = "；".join(p.strip() for p in prio)[:120]
    if re.search(r"不(?:開放|得|接受)加簽", note):
        facts["no_add"] = True
    return facts


def to_float(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return 0.0


def normalize(row, sem, unit):
    num = row.get("subNum", "")
    note = (row.get("note") or "").replace("＠備註:", "").strip()
    if note == "無":
        note = ""
    time_text = (row.get("subTime") or "").strip()
    sec = {
        "id": num,
        "sem": sem,
        "code": num[:6],          # 科目代碼（同科目不同班共用）
        "cls": num[6:8],          # 班別
        "part": num[8:9],         # 全學年課程的上/下（1/2）
        "name": (row.get("subNam") or "").strip(),
        "credits": to_float(row.get("subPoint")),
        "unit": unit,
        "kind": row.get("subKind") or "",
        "smt": row.get("smtQty") or "",
        "target": row.get("subGde") or "",
        "level": row.get("gdeType") or "",
        "time": time_text,
        "slots": parse_slots(time_text),
        "teacher": row.get("teaNam") or "",
        "room": row.get("subClassroom") or "",
        "lang": row.get("langTpe") or "",
        "core": row.get("core") or "",
        "tran": row.get("tranTpe") or "",
        "note": note[:300],
        "syllabus": row.get("teaSchmUrl") or "",
    }
    facts = mine_note(note)
    if facts:
        sec["facts"] = facts
    return sec


def is_undergrad(sec):
    lv = sec["level"]
    if not lv:
        return True
    if "學士" in lv:
        return True
    return not any(k in lv for k in ("碩", "博"))


def query(sem, unit, retries=3):
    path = "/" + quote(f":sem={sem} :dp3={unit} ") + "/"
    for i in range(retries):
        try:
            r = session.get(API + path, timeout=30)
            r.raise_for_status()
            data = r.json()
            return data if isinstance(data, list) else []
        except Exception as e:  # 網路不穩時重試
            if i == retries - 1:
                print(f"  ! {sem} {unit} 失敗：{e}", file=sys.stderr)
                return None
            time.sleep(1.5 * (i + 1))


def fetch_semester(sem, units):
    rows_by_id, failed = {}, []

    def work(code):
        return code, query(sem, code)

    with ThreadPoolExecutor(max_workers=4) as pool:
        for code, rows in pool.map(work, sorted(units)):
            if rows is None:
                failed.append(code)
                continue
            for row in rows:
                sec = normalize(row, sem, code)
                if not sec["id"] or not is_undergrad(sec):
                    continue
                if sec["id"] in rows_by_id:
                    other = rows_by_id[sec["id"]]
                    other.setdefault("alsoUnits", [])
                    if code != other["unit"] and code not in other["alsoUnits"]:
                        other["alsoUnits"].append(code)
                else:
                    rows_by_id[sec["id"]] = sec
    return sorted(rows_by_id.values(), key=lambda s: s["id"]), failed


# ---------- 選課設定（先修科目設定＝選課系統真正的擋修、各身分名額、開放低年級） ----------
# 每個班次的「選課設定」頁：課程查詢裡的 subSetUrl。通識課沒有這一頁（回 404），就不加欄位。
SETC = ("https://newdoc.nccu.edu.tw/teaschm/{sem}/setC.jsp-yy={yy}&smt={smt}"
        "&num={code}&gop={cls}&s={part}&willtpe=0.htm")
ITEM_RE = re.compile(r"(.+?)\((全學年|單學期)\)\(([^()]+)\)")


def _bracket_chunk(s):
    """取出第一個完整的 [ ... ]（中文那一份；後面還有一份英文）"""
    i = s.find("[")
    if i < 0:
        return ""
    depth = 0
    for j in range(i, len(s)):
        if s[j] == "[":
            depth += 1
        elif s[j] == "]":
            depth -= 1
            if depth == 0:
                return s[i + 1:j].strip()
    return ""


def parse_prereq(chunk):
    """'[ A(全學年)(有修即可) 或 B(...)] 及 [ C(單學期)(修習且及格)]' → {all: [[item…]…], text}
    all＝每一組都要滿足；組內任一門即可。item：n 課名、y 全學年、p 需及格。"""
    if not chunk or chunk == "無":
        return None
    groups = re.findall(r"\[([^\[\]]*)\]", chunk)
    joins = re.findall(r"\]\s*(及|或)\s*\[", chunk)
    parsed = []
    for g in groups:
        items = []
        for raw in re.split(r"\s+或\s+", g.strip()):
            m = ITEM_RE.fullmatch(raw.strip())
            if not m:
                return {"text": chunk, "all": None}  # 看不懂的格式：只顯示原文，不判斷
            items.append({"n": m.group(1).strip(), "y": int(m.group(2) == "全學年"), "p": int("及格" in m.group(3))})
        if items:
            parsed.append(items)
    if not parsed:
        return None
    if joins and all(j == "或" for j in joins):
        parsed = [[it for g in parsed for it in g]]   # 全部是「或」：合成一組
    elif "或" in joins:
        return {"text": chunk, "all": None}           # 「及」「或」混用：只顯示原文
    text = re.sub(r"\s+", " ", re.sub(r"[\[\]]", "", chunk)).strip()
    return {"text": text, "all": parsed}


def parse_setting(html):
    text = re.sub(r"<[^>]+>", " ", html)
    text = re.sub(r"(&nbsp;|\s)+", " ", text)
    if "Prerequisite Courses" not in text:
        return None
    out = {}
    m = re.search(r"Junior and Senior Students (是|否)", text)
    if m:
        out["lowOpen"] = m.group(1) == "是"
    m = re.search(r"Manual Adding Allowed ((?:\d+ ){10})(是|否)", text)
    if m:
        # 本系本班、本系非本班(同年級)、本系非本班(不同年級)、雙主修、輔系、全系、學分學程、本院非本系、非本院、全校
        out["quota"] = [int(x) for x in m.group(1).split()]
        out["addOk"] = m.group(2) == "是"
    seg = text.split("Prerequisite Courses :", 1)[1].split("所屬學分學程", 1)[0]
    pre = parse_prereq(_bracket_chunk(seg))
    if pre:
        out["pre"] = pre
    return out


def fetch_setting(sec, retries=3):
    url = SETC.format(sem=sec["sem"], yy=sec["sem"][:3], smt=sec["sem"][3], code=sec["code"],
                      cls=sec["cls"], part=sec["part"] or "1")
    for i in range(retries):
        try:
            r = session.get(url, timeout=30)
            if r.status_code == 404:
                return None
            r.raise_for_status()
            cs = re.search(rb"charset=([\w-]+)", r.content[:2000])
            enc = cs.group(1).decode().lower() if cs else "utf-8"
            html = r.content.decode("cp950" if enc in ("big5", "big-5") else enc, "replace")
            return parse_setting(html)
        except Exception:
            if i == retries - 1:
                return "error"
            time.sleep(1.5 * (i + 1))


def fetch_settings(sections, workers=6):
    """把選課設定併進班次（pre、quota、addOk、lowOpen）。回傳失敗筆數。"""
    failed = 0
    with ThreadPoolExecutor(max_workers=workers) as pool:
        for n, (sec, st) in enumerate(zip(sections, pool.map(fetch_setting, sections)), 1):
            for k in ("pre", "quota", "addOk", "lowOpen"):
                sec.pop(k, None)
            if st == "error":
                failed += 1
            elif st:
                sec.update(st)
            if n % 300 == 0:
                print(f"  選課設定 {n}/{len(sections)}")
    return failed


def settings_only(sems):
    """只更新既有開課資料檔的選課設定：python scripts/fetch_courses.py --settings 1141 1142 1151"""
    for sem in sems:
        path = DATA / "courses" / f"{sem}.json"
        if not path.exists():
            print(f"  {sem}: 沒有開課資料，略過")
            continue
        doc = json.loads(path.read_text(encoding="utf-8"))
        print(f"下載 {sem} 選課設定（{len(doc['sections'])} 個班次）…")
        failed = fetch_settings(doc["sections"])
        doc["meta"]["settingsUpdated"] = datetime.now(TW).strftime("%Y-%m-%d %H:%M")
        doc["meta"]["settingsFailed"] = failed
        path.write_text(json.dumps(doc, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        n_pre = sum(1 for s in doc["sections"] if s.get("pre"))
        print(f"  {sem}: 有先修設定 {n_pre} 班，失敗 {failed}")


def main(sems):
    DATA.joinpath("courses").mkdir(parents=True, exist_ok=True)
    print("下載開課單位清單…")
    units = load_units()
    now = datetime.now(TW).strftime("%Y-%m-%d %H:%M")
    DATA.joinpath("units.json").write_text(json.dumps({
        "source": UNIT_URL, "updated": now, "units": units,
    }, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"  {len(units)} 個開課單位")

    idx_path = DATA / "courses" / "index.json"
    index = json.loads(idx_path.read_text(encoding="utf-8")) if idx_path.exists() else {"semesters": {}}
    index["source"] = "政大全校課程查詢 https://qrysub.nccu.edu.tw/（API: es.nccu.edu.tw/course）"
    index["scope"] = "學士班可修課程（已排除純碩博士班課程）"

    for sem in sems:
        print(f"下載 {sem} 學期…")
        sections, failed = fetch_semester(sem, units)
        published = len(sections) > 0
        set_failed = fetch_settings(sections) if published else 0
        info = {"sem": sem, "published": published, "count": len(sections),
                "updated": now, "failedUnits": failed}
        if published:
            info["file"] = f"courses/{sem}.json"
            DATA.joinpath(info["file"]).write_text(json.dumps({
                "meta": {"source": index["source"], "semester": sem, "updated": now,
                         "scope": index["scope"], "failedUnits": failed,
                         "settingsUpdated": now, "settingsFailed": set_failed},
                "sections": sections,
            }, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        index["semesters"][sem] = info
        print(f"  {sem}: {len(sections)} 個班次，失敗單位 {len(failed)}")

    idx_path.write_text(json.dumps(index, ensure_ascii=False, indent=1), encoding="utf-8")


if __name__ == "__main__":
    args = sys.argv[1:]
    if args and args[0] == "--settings":
        settings_only(args[1:] or ["1141", "1142", "1151"])
    else:
        main(args or ["1141", "1142"])
