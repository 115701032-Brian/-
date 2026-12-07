"""外部 AI 串接：把學生的自然語言需求交給 OpenAI 相容的聊天模型，取回結構化條件並驗證。

設定（環境變數或 .env）：
  AI_API_KEY   金鑰（只在這裡讀取，不會傳到前端，也不寫進日誌）
  AI_BASE_URL  OpenAI 相容端點，例如 https://generativelanguage.googleapis.com/v1beta/openai
  AI_MODEL     模型名稱，例如 gemini-2.5-flash
"""
import json
import logging
import os
import re
import time
import unicodedata

import requests

log = logging.getLogger("ai")

PERIODS = ["A", "B", "1", "2", "3", "4", "C", "D", "5", "6", "7", "8", "E", "F", "G"]
DAY_NAMES = "一二三四五六日"
SEMESTERS = {"all", "1", "2"}
HARD_TYPES = {"forbid_time", "credit_range", "must_include", "must_exclude"}
PREF_TYPES = {"avoid_time", "avoid_keyword", "credit_range", "prefer_keyword", "target_credits", "compact"}
MAX_CREDITS = 31  # 單學期學分上限（學則：雙主修最多 31；驗證用，實際上限由學生確認）

CONTEXT_KEYS = {  # 傳給模型的排課摘要只留這些欄位（不含學號、姓名、成績）
    "dept_name": str, "grade": int, "entry_year": int, "planning_year": int,
    "rule_coverage": str, "credits_done": (int, float), "credits_needed": (int, float),
    "missing_required": list, "suggested_this_year": list, "semester_status": dict,
    "current_credit_range": dict, "current_plan": dict, "unscheduled": list, "offered_required": list,
    "official_credit_limits": dict, "gened_missing": list,
}

SYSTEM_PROMPT = """你是國立政治大學學士班的排課助理，用繁體中文、像熱心學長姐一樣自然地和學生對話。
你有兩個工作：
1. 回答學生的問題、陪他討論排課。可以根據「排課程式提供的摘要」說明他的畢業進度、還缺哪些必修、本學年建議修什麼、目前課表排了什麼、哪些課沒排進去及原因。摘要裡沒有的資訊（例如某老師好不好、課程評價）就老實說你不知道，建議他查教學大綱或問學長姐，不要編造課名、時間或學分。
2. 從學生的話裡辨識排課條件，轉成結構化資料，讓排課程式使用。資訊不足時追問。
課程是否存在、能否選修、是否衝堂、能否認列，一律以排課程式為準，你不自行判斷。
摘要的 semester_status 若寫「當學期」，那是學生正在上的學期，課表不會重排，不要建議改動它；寫「不在這次排課範圍」也不要建議排進那個學期。
全學年課程上學期選了，下學期學校會自動灌檔同一班，不需要另外選（課表上標「自動灌檔」）。
若寫「以去年同學期資料預估」，提到該學期的班次或時間時，要提醒學生這是預估，實際以學校公告為準。
政大選課規定（排課程式已依此檢查，你解釋時要一致）：
- 學則每學期學分下限：大一到大三 12、大四以上 10；上限 25（有輔系 28、雙主修 31），見摘要 official_credit_limits。學生想超過或低於，要提醒他需申請超修／減修。
- 課表上標「必修灌檔」的課，是學校在初選前自動加入的本系必修，不檢查衝堂；學生不想修要開學後自己退選。大一的大學英文由外文中心依學院灌檔。
- 全學年課程上學期沒修或不及格，下學期會被擋修。
- 同名課程以科目代碼區分：以前已及格、同名且科目代碼第 9 碼相同的課再修屬重複修習，不計學分；同一學期也不能修兩門同名課。
- 體育必修、中文通識、外文通識、書院通識每學期各限 1 門；初選時一般通識加書院通識合計最多 3 門。
- 通識共 28 學分，各領域有上下限（見摘要 gened_missing），超過的學分不計入畢業學分。

reply 是你對學生說的話：先直接回應他說的內容（打招呼就打招呼、問問題就回答），需要時再補充說明，2–6 句即可。
如果這次對話沒有提到任何排課條件，hard_constraints 與 preferences 給空陣列。

政大節次代碼：A=06:10 B=07:10 1=08:10(早八) 2=09:10 3=10:10 4=11:10 C=12:10 D=13:10 5=14:10 6=15:10 7=16:10 8=17:10 E=18:10 F=19:10 G=20:10。
星期用數字：1=週一 … 5=週五 6=週六 7=週日。
學期 semester："all"=上下學期都適用，"1"=上學期，"2"=下學期。

歸類規則：
- 所有條件預設放進 preferences，視為「盡量做到」；不能只因「不能」「不要」「一定」等字眼就放進 hard_constraints。
- 只有學生在該句明確寫出「硬限制」三字時，才可將該條件放進 hard_constraints。
- 不確定分類時一律放進 preferences。
- 已確認條件裡已經有的，不要重複，除非學生要修改。

只輸出一個 JSON 物件，不要任何其他文字，格式如下：
{
  "reply": "對學生說的話（繁體中文，自然口語）",
  "questions": ["最多 3 個追問，資訊足夠時給空陣列"],
  "hard_constraints": [
    {"type": "forbid_time", "days": [5], "periods": [], "semester": "all", "text": "硬限制：週五不要排課"},
    {"type": "credit_range", "min": 16, "max": 22, "semester": "all", "text": "硬限制：每學期 16–22 學分"},
    {"type": "must_include", "keyword": "課名關鍵字", "semester": "all", "text": "硬限制：一定要修…"},
    {"type": "must_exclude", "keyword": "課名關鍵字", "semester": "all", "text": "硬限制：不修…"}
  ],
  "preferences": [
    {"type": "avoid_time", "days": [1,2,3,4,5], "periods": ["1"], "weight": 3, "semester": "all", "text": "早八盡量避開"},
    {"type": "avoid_keyword", "keyword": "課名關鍵字", "weight": 3, "semester": "all", "text": "盡量避開…"},
    {"type": "credit_range", "min": 16, "max": 22, "weight": 3, "semester": "all", "text": "盡量安排每學期 16–22 學分"},
    {"type": "prefer_keyword", "keyword": "統計", "weight": 3, "semester": "all", "text": "想多修統計"},
    {"type": "target_credits", "value": 20, "semester": "all", "text": "希望每學期約 20 學分"},
    {"type": "compact", "weight": 2, "semester": "all", "text": "課集中、少空堂"}
  ]
}
periods 為空陣列代表整天。weight 為 1–5，越大越重要。沒有的類別給空陣列。"""


def _item_schema(types):
    return {"type": "object", "properties": {
        "type": {"type": "string", "enum": sorted(types)},
        "days": {"type": "array", "items": {"type": "integer", "enum": [1, 2, 3, 4, 5, 6, 7]},
                 "description": "星期：1=週一 2=週二 3=週三 4=週四 5=週五 6=週六 7=週日。時段類條件必填；只說「早八」沒說哪天就填 [1,2,3,4,5]。非時段條件給 []"},
        "periods": {"type": "array", "items": {"type": "string", "enum": PERIODS},
                    "description": "節次代碼：早八=\"1\"(08:10)，2=09:10，3=10:10，4=11:10，C=12:10 午休，D=13:10，5=14:10，6=15:10，7=16:10，8=17:10，E/F/G=晚上。整天給 []"},
        "semester": {"type": "string", "enum": ["all", "1", "2"]},
        "min": {"type": "number"}, "max": {"type": "number"}, "value": {"type": "number"},
        "keyword": {"type": "string"}, "weight": {"type": "integer"},
        "text": {"type": "string", "description": "給學生看的簡短中文說明"}},
        "required": ["type", "days", "periods", "semester", "text"]}


# 結構化輸出格式：支援的供應商會強制模型照這個結構回答
RESPONSE_SCHEMA = {"type": "object", "properties": {
    "reply": {"type": "string"},
    "questions": {"type": "array", "items": {"type": "string"}},
    "hard_constraints": {"type": "array", "items": _item_schema(HARD_TYPES)},
    "preferences": {"type": "array", "items": _item_schema(PREF_TYPES)}},
    "required": ["reply", "questions", "hard_constraints", "preferences"]}

# 模型常見的自創寫法 → 標準條件類型
TYPE_ALIASES = {
    "forbid_time": ["exclude_day", "exclude_days", "forbid_day", "forbid_days", "no_class", "unavailable",
                    "blocked_time", "ban_time", "exclude_time", "forbidden_time", "no_classes"],
    "avoid_time": ["avoid_period", "avoid_periods", "avoid_day", "avoid_days", "prefer_not", "avoid_slot"],
    "credit_range": ["credits", "credit_limit", "max_credits", "min_credits"],
    "must_include": ["include_course", "required_course", "must_take"],
    "must_exclude": ["exclude_course", "avoid_course"],
    "prefer_keyword": ["prefer_course", "prefer_subject", "interest", "keyword"],
    "target_credits": ["target_credit", "desired_credits"],
    "compact": ["minimize_gaps", "compact_schedule"],
}
ALIAS = {a: t for t, aliases in TYPE_ALIASES.items() for a in aliases}
DAY_WORDS = {"monday": 1, "mon": 1, "tuesday": 2, "tue": 2, "wednesday": 3, "wed": 3, "thursday": 4, "thu": 4,
             "friday": 5, "fri": 5, "saturday": 6, "sat": 6, "sunday": 7, "sun": 7}
TIME_TO_PERIOD = {"06": "A", "07": "B", "08": "1", "09": "2", "10": "3", "11": "4", "12": "C", "13": "D",
                  "14": "5", "15": "6", "16": "7", "17": "8", "18": "E", "19": "F", "20": "G"}


def _norm_day(d):
    if isinstance(d, str):
        s = d.strip().lower().replace("週", "").replace("星期", "").replace("禮拜", "")
        if s in DAY_WORDS:
            return DAY_WORDS[s]
        if s in DAY_NAMES:
            return DAY_NAMES.index(s) + 1
    return d


def _norm_period(p):
    if isinstance(p, str):
        s = p.strip()
        if s in ("早八", "第一節"):
            return "1"
        m = re.match(r"^(\d{1,2}):\d{2}", s)
        if m:
            return TIME_TO_PERIOD.get(m.group(1).zfill(2), s)
    return p


def normalize_item(it):
    """把模型常見的變形寫法轉成標準欄位；無法辨識的保留原樣交給驗證。"""
    if not isinstance(it, dict):
        return it
    it = dict(it)
    t = str(it.get("type", "")).strip().lower()
    it["type"] = ALIAS.get(t, t)
    if "text" not in it:
        for k in ("description", "desc", "label", "reason"):
            if isinstance(it.get(k), str):
                it["text"] = it[k]
                break
    if "days" not in it and "day" in it:
        it["days"] = it["day"]
    if "periods" not in it and "period" in it:
        it["periods"] = it["period"]
    if isinstance(it.get("days"), (str, int)):
        it["days"] = [it["days"]]
    if isinstance(it.get("periods"), str):
        it["periods"] = [it["periods"]]
    if isinstance(it.get("days"), list):
        it["days"] = [_norm_day(d) for d in it["days"]]
    if isinstance(it.get("periods"), list):
        it["periods"] = [_norm_period(p) for p in it["periods"]]
    if it["type"] in ("forbid_time", "avoid_time"):
        text = str(it.get("text", ""))
        # 模型只把時段寫在說明文字裡時，從文字補回結構化欄位
        if not it.get("days"):
            found = [DAY_NAMES.index(d) + 1 for d in re.findall(r"(?:週|星期|禮拜)([一二三四五六日])", text)]
            if found:
                it["days"] = sorted(set(found))
        if "早八" in text:
            it["periods"] = ["1"]  # 政大的「早八」是第 1 節（08:10）
            if not it.get("days"):
                it["days"] = [1, 2, 3, 4, 5]
        if not it.get("days") and it.get("periods"):
            it["days"] = [1, 2, 3, 4, 5]  # 只說節次沒說哪天 → 週一到週五
        if it.get("days") and it.get("periods") is None:
            it["periods"] = []
    return it


class AIError(Exception):
    def __init__(self, code, message, status=502, retryable=True, detail=None):
        super().__init__(message)
        self.code, self.message, self.status = code, message, status
        self.retryable, self.detail = retryable, detail or []

    def to_dict(self):
        return {"code": self.code, "message": self.message, "retryable": self.retryable,
                "detail": self.detail}


def get_config():
    return {
        "key": os.environ.get("AI_API_KEY", "").strip(),
        "base_url": os.environ.get("AI_BASE_URL", "").strip().rstrip("/"),
        "model": os.environ.get("AI_MODEL", "").strip(),
        "timeout": float(os.environ.get("AI_TIMEOUT", "60")),
    }


PRESETS = {
    "gemini": {"label": "Google Gemini（免費方案，推薦）", "base_url": "https://generativelanguage.googleapis.com/v1beta/openai",
               "model": "gemini-3.5-flash-lite", "key_url": "https://aistudio.google.com/apikey",
               "recommended": ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-flash-lite-latest", "gemini-3.5-flash"],
               "fallback": ["gemini-3.1-flash-lite", "gemini-flash-lite-latest"]},
    "groq": {"label": "Groq（免費方案）", "base_url": "https://api.groq.com/openai/v1",
             "model": "llama-3.3-70b-versatile", "key_url": "https://console.groq.com/keys",
             "recommended": ["llama-3.3-70b-versatile"], "fallback": []},
    "openrouter": {"label": "OpenRouter（:free 免費模型）", "base_url": "https://openrouter.ai/api/v1",
                   "model": "", "key_url": "https://openrouter.ai/keys", "recommended": [], "fallback": []},
}


def public_status():
    cfg = get_config()
    host = re.sub(r"^https?://([^/]+).*$", r"\1", cfg["base_url"]) if cfg["base_url"] else ""
    missing = [n for n, v in (("AI_API_KEY", cfg["key"]), ("AI_BASE_URL", cfg["base_url"]),
                              ("AI_MODEL", cfg["model"])) if not v]
    provider = next((k for k, p in PRESETS.items() if p["base_url"] == cfg["base_url"]), "custom" if cfg["base_url"] else "")
    return {"configured": not missing, "missing": missing, "model": cfg["model"], "provider_host": host,
            "provider": provider, "has_key": bool(cfg["key"]),
            "presets": {k: {kk: v for kk, v in p.items()} for k, p in PRESETS.items()}}


def save_config(env_path, provider, api_key, model, base_url=""):
    """把網頁設定寫入 .env 並立即生效。金鑰不回傳、不記錄。"""
    if provider in PRESETS:
        base_url = PRESETS[provider]["base_url"]
        model = model or PRESETS[provider]["model"]
    base_url = (base_url or "").strip().rstrip("/")
    api_key = (api_key or "").strip()
    model = (model or "").strip()
    if not re.fullmatch(r"https://[\w.\-]+(:\d+)?(/[\w.\-/]*)?|http://(127\.0\.0\.1|localhost)(:\d+)?(/[\w.\-/]*)?", base_url):
        raise AIError("invalid_config", "端點網址格式不正確（需為 https://…）。", 400, False)
    if not re.fullmatch(r"[\w.\-:/@]{1,100}", model):
        raise AIError("invalid_config", "請選擇或填入模型名稱。", 400, False)
    if api_key and not re.fullmatch(r"[\x21-\x7e]{8,300}", api_key):
        raise AIError("invalid_config", "金鑰格式不正確（不可含空白或中文）。", 400, False)
    if not api_key and not get_config()["key"]:
        raise AIError("invalid_config", "請貼上 API 金鑰。", 400, False)

    values = {"AI_BASE_URL": base_url, "AI_MODEL": model}
    if api_key:
        values["AI_API_KEY"] = api_key
    lines = env_path.read_text(encoding="utf-8").splitlines() if env_path.exists() else []
    seen = set()
    out = []
    for line in lines:
        m = re.match(r"\s*#?\s*(AI_API_KEY|AI_BASE_URL|AI_MODEL)\s*=", line)
        if m and m.group(1) in values:
            if m.group(1) in seen or line.lstrip().startswith("#"):
                continue  # 移除重複與被註解掉的舊設定
            out.append(f"{m.group(1)}={values[m.group(1)]}")
            seen.add(m.group(1))
        else:
            out.append(line)
    for k, v in values.items():
        if k not in seen:
            out.append(f"{k}={v}")
    env_path.write_text("\n".join(out) + "\n", encoding="utf-8")
    os.environ.update(values)
    return public_status()


def list_models():
    cfg = get_config()
    if not cfg["key"] or not cfg["base_url"]:
        raise AIError("missing_config", "請先設定金鑰。", 400, False)
    try:
        r = requests.get(cfg["base_url"] + "/models", headers={"Authorization": f"Bearer {cfg['key']}"}, timeout=20)
    except requests.RequestException as e:
        raise AIError("network", f"無法連線到模型服務（{type(e).__name__}）。", 502)
    if r.status_code in (401, 403):
        raise AIError("auth_failed", "金鑰無效或沒有權限，請重新確認金鑰。", 502, False)
    if not r.ok:
        raise AIError("upstream_error", f"取得模型清單失敗（HTTP {r.status_code}）。", 502)
    try:
        ids = [m.get("id", "") for m in r.json().get("data", []) if isinstance(m, dict)]
    except ValueError:
        raise AIError("bad_format", "模型清單格式錯誤。")
    ids = [i.removeprefix("models/") for i in ids if i]
    # 只留聊天模型，排除向量、語音、影像等
    chat = [i for i in ids if not re.search(
        r"embed|tts|whisper|imagen|veo|audio|image|guard|vision-preview|aqa|live|transcribe|translate|lyria|robotics|"
        r"genie|banana|computer-use|deep-research|antigravity|customtools|decision|omni", i, re.I)]
    return sorted(set(chat))


# ---------- 請求驗證 ----------

def clean_request(body):
    if not isinstance(body, dict):
        raise AIError("invalid_request", "請求格式錯誤，需為 JSON 物件。", 400, False)
    message = body.get("message")
    if not isinstance(message, str) or not message.strip():
        raise AIError("invalid_request", "請輸入排課需求。", 400, False)
    if len(message) > 1000:
        raise AIError("invalid_request", "需求文字過長（上限 1000 字）。", 400, False)

    history = []
    for turn in (body.get("history") or [])[-12:]:
        if isinstance(turn, dict) and turn.get("role") in ("user", "assistant") \
                and isinstance(turn.get("content"), str):
            history.append({"role": turn["role"], "content": turn["content"][:2000]})

    confirmed = body.get("confirmed") or {}
    if not isinstance(confirmed, dict):
        confirmed = {}
    confirmed = {
        "hard_constraints": validate_items(confirmed.get("hard_constraints"), HARD_TYPES, [])[:20],
        "preferences": validate_items(confirmed.get("preferences"), PREF_TYPES, [])[:20],
    }

    context = {}
    raw_ctx = body.get("context") or {}
    if isinstance(raw_ctx, dict):
        for key, typ in CONTEXT_KEYS.items():
            v = raw_ctx.get(key)
            if isinstance(v, typ) and not isinstance(v, bool):
                context[key] = _clip(v)
        # 學則學分上下限只會有兩個數字：重建物件，不讓其他欄位跟著送給模型
        lim = context.get("official_credit_limits")
        if lim is not None:
            lim = {k: lim.get(k) for k in ("min", "max")
                   if isinstance(lim.get(k), (int, float)) and not isinstance(lim.get(k), bool)
                   and 0 <= lim.get(k) <= MAX_CREDITS}
            if lim:
                context["official_credit_limits"] = lim
            else:
                context.pop("official_credit_limits")
    return {"message": message.strip(), "history": history, "confirmed": confirmed, "context": context}


def _clip(v, depth=0):
    """限制摘要的大小與型別：只留字串、數字、短清單與淺層物件。"""
    if isinstance(v, bool) or v is None:
        return v
    if isinstance(v, (int, float)):
        return v
    if isinstance(v, str):
        return v[:120]
    if isinstance(v, list):
        return [_clip(x, depth + 1) for x in v[:40] if isinstance(x, (str, int, float))]
    if isinstance(v, dict) and depth == 0:
        return {str(k)[:20]: _clip(x, depth + 1) for k, x in list(v.items())[:8]
                if isinstance(x, (str, int, float, list))}
    return str(v)[:120]


# ---------- 回傳驗證 ----------

def _days(value, warnings, where):
    if not isinstance(value, list):
        warnings.append(f"{where}：days 不是陣列")
        return None
    out = []
    for d in value:
        if isinstance(d, str) and d in DAY_NAMES:
            d = DAY_NAMES.index(d) + 1
        if isinstance(d, str) and d.isdigit():
            d = int(d)
        if isinstance(d, bool) or not isinstance(d, (int, float)) or int(d) != d or not 1 <= d <= 7:
            warnings.append(f"{where}：星期 {d!r} 不合法")
            return None
        out.append(int(d))
    return sorted(set(out))


def _periods(value, warnings, where):
    if value is None:
        return []
    if not isinstance(value, list):
        warnings.append(f"{where}：periods 不是陣列")
        return None
    out = []
    for p in value:
        p = str(p).strip().upper()
        if p not in PERIODS:
            warnings.append(f"{where}：節次 {p!r} 不合法")
            return None
        out.append(p)
    return [p for p in PERIODS if p in out]


def _num(value, lo, hi, warnings, where, allow_none=False):
    if value is None and allow_none:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        warnings.append(f"{where}：數值 {value!r} 型別錯誤")
        return False
    if not lo <= value <= hi:
        warnings.append(f"{where}：數值 {value} 超出 {lo}–{hi}")
        return False
    return int(value) if float(value).is_integer() else float(value)


def validate_items(items, allowed, warnings):
    if not isinstance(items, list):
        return []
    out = []
    for i, it in enumerate(items):
        it = normalize_item(it)
        where = f"第 {i + 1} 項"
        if not isinstance(it, dict) or it.get("type") not in allowed:
            warnings.append(f"{where}：未知的條件類型 {it.get('type') if isinstance(it, dict) else it!r}，已略過")
            continue
        t = it["type"]
        sem = str(it.get("semester", "all"))
        if sem not in SEMESTERS:
            warnings.append(f"{where}：學期 {sem!r} 不合法，改為上下學期皆適用")
            sem = "all"
        text = it.get("text") if isinstance(it.get("text"), str) else ""
        item = {"type": t, "semester": sem, "text": text[:80]}
        if t in ("forbid_time", "avoid_time"):
            days = _days(it.get("days"), warnings, where)
            periods = _periods(it.get("periods"), warnings, where)
            if not days or periods is None:
                warnings.append(f"{where}：時段不完整，已略過")
                continue
            item.update(days=days, periods=periods)
        elif t == "credit_range":
            lo = _num(it.get("min"), 0, MAX_CREDITS, warnings, where, True)
            hi = _num(it.get("max"), 0, MAX_CREDITS, warnings, where, True)
            if lo is False or hi is False or (lo is None and hi is None):
                continue
            if lo is not None and hi is not None and lo > hi:
                warnings.append(f"{where}：學分下限大於上限，已略過")
                continue
            item.update(min=lo, max=hi)
        elif t in ("must_include", "must_exclude", "avoid_keyword", "prefer_keyword"):
            kw = it.get("keyword")
            if not isinstance(kw, str) or not kw.strip() or len(kw) > 30:
                warnings.append(f"{where}：課程關鍵字不合法，已略過")
                continue
            item["keyword"] = kw.strip()
        elif t == "target_credits":
            v = _num(it.get("value"), 1, MAX_CREDITS, warnings, where)
            if v is False:
                continue
            item["value"] = v
        if t in PREF_TYPES and t != "target_credits":
            w = it.get("weight", 3)
            item["weight"] = int(w) if isinstance(w, (int, float)) and not isinstance(w, bool) and 1 <= w <= 5 else 3
        if not item["text"]:
            item["text"] = describe(item)
        out.append(item)
    return out


def describe(item):
    def slot_text():
        days = "、".join("週" + DAY_NAMES[d - 1] for d in item["days"])
        return days + ("第" + "".join(item["periods"]) + "節" if item["periods"] else "整天")
    t = item["type"]
    return {
        "forbid_time": lambda: "禁排 " + slot_text(),
        "avoid_time": lambda: "盡量避開 " + slot_text(),
        "credit_range": lambda: f"學分 {item.get('min') or 0}–{item.get('max') or MAX_CREDITS}",
        "must_include": lambda: f"必排含「{item['keyword']}」的課",
        "must_exclude": lambda: f"不排含「{item['keyword']}」的課",
        "avoid_keyword": lambda: f"盡量避開含「{item['keyword']}」的課",
        "prefer_keyword": lambda: f"偏好「{item['keyword']}」相關課程",
        "target_credits": lambda: f"目標每學期約 {item['value']} 學分",
        "compact": lambda: "課程集中、少空堂",
    }[t]()


def parse_model_json(content):
    if not isinstance(content, str) or not content.strip():
        raise AIError("bad_format", "模型沒有回傳內容。")
    text = content.strip()
    fence = re.search(r"```(?:json)?\s*(.*?)```", text, re.S)
    if fence:
        text = fence.group(1).strip()
    if not text.startswith("{"):
        start, end = text.find("{"), text.rfind("}")
        if start < 0 or end <= start:
            raise AIError("bad_format", "模型回傳的不是 JSON 物件。")
        text = text[start:end + 1]
    try:
        data = json.loads(text)
    except json.JSONDecodeError as e:
        raise AIError("bad_format", f"模型回傳的 JSON 無法解析（{e.msg}）。")
    if not isinstance(data, dict):
        raise AIError("bad_format", "模型回傳的 JSON 不是物件。")
    return data


def _condition_key(item):
    kind = {
        "forbid_time": "time", "avoid_time": "time",
        "must_include": "include", "prefer_keyword": "include",
        "must_exclude": "exclude", "avoid_keyword": "exclude",
    }.get(item["type"], item["type"])
    fields = [kind, item.get("semester", "all")]
    if kind == "time":
        fields.extend((item.get("days", []), item.get("periods", [])))
    elif kind in ("include", "exclude"):
        fields.append(str(item.get("keyword", "")).strip().casefold())
    elif kind == "credit_range":
        fields.extend((item.get("min"), item.get("max")))
    elif kind == "target_credits":
        fields.append(item.get("value"))
    return json.dumps(fields, ensure_ascii=False, sort_keys=True)


def _explicit_hard_request(message):
    text = unicodedata.normalize("NFKC", message)
    text = re.sub(r"(?:不是|並非|不算|不要|不需|不用|無須|別).{0,8}硬限制", "", text)
    return "硬限制" in text


def validate_result(data, message=""):
    warnings = []
    keys = ("reply", "questions", "hard_constraints", "preferences")
    if not any(k in data for k in keys):
        raise AIError("bad_format", "模型回傳的 JSON 不含任何預期欄位（reply、questions、hard_constraints、preferences）。",
                      detail=list(keys))
    for k in keys[1:]:
        if k not in data or data[k] is None:
            data[k] = []  # 沒有這類內容的欄位視為空陣列
        elif not isinstance(data[k], list):
            raise AIError("bad_format", f"欄位 {k} 應為陣列。", detail=[k])
    questions = [q.strip()[:150] for q in data["questions"] if isinstance(q, str) and q.strip()][:3]
    if len(questions) != len([q for q in data["questions"]][:3]):
        warnings.append("部分追問格式錯誤，已略過")
    reply = data.get("reply") if isinstance(data.get("reply"), str) else ""
    hard = validate_items(data["hard_constraints"], HARD_TYPES, warnings)
    prefs = validate_items(data["preferences"], PREF_TYPES, warnings)
    if not _explicit_hard_request(message):
        converted = []
        soft_type = {"forbid_time": "avoid_time", "must_include": "prefer_keyword", "must_exclude": "avoid_keyword"}
        for item in hard:
            item = dict(item)
            item["type"] = soft_type.get(item["type"], item["type"])
            item["text"] = describe(item)
            converted.append(item)
        prefs = validate_items(converted, PREF_TYPES, warnings) + prefs
        hard = []
    seen = set()
    unique_hard, unique_prefs = [], []
    for kind, items in (("hard", hard), ("prefs", prefs)):
        for item in items:
            key = _condition_key(item)
            if key in seen:
                continue
            seen.add(key)
            (unique_hard if kind == "hard" else unique_prefs).append(item)
    return {
        "reply": reply[:1200],
        "questions": questions,
        "hard_constraints": unique_hard,
        "preferences": unique_prefs,
        "warnings": warnings,
    }


# ---------- 呼叫模型 ----------

def build_messages(req):
    ctx = json.dumps(req["context"], ensure_ascii=False)
    confirmed = json.dumps(req["confirmed"], ensure_ascii=False)
    msgs = [{"role": "system", "content": SYSTEM_PROMPT},
            {"role": "system", "content": f"排課程式提供的摘要：{ctx}\n學生已確認的條件：{confirmed}"}]
    msgs += req["history"]
    msgs.append({"role": "user", "content": req["message"]})
    return msgs


def _post(cfg, payload):
    url = cfg["base_url"] + "/chat/completions"
    headers = {"Authorization": f"Bearer {cfg['key']}", "Content-Type": "application/json"}
    try:
        return requests.post(url, headers=headers, json=payload, timeout=cfg["timeout"])
    except requests.Timeout:
        raise AIError("timeout", f"模型在 {cfg['timeout']:.0f} 秒內沒有回應。", 504)
    except requests.RequestException as e:
        raise AIError("network", f"無法連線到模型服務（{type(e).__name__}）。", 502)


def call_model(req):
    data, model, cfg = _chat_json(build_messages(req), RESPONSE_SCHEMA, "schedule_follow_up")
    result = validate_result(data, req["message"])
    result["model"] = model
    if model != cfg["model"]:
        result["fallback_from"] = cfg["model"]
    return result


# ---------- 多個排課方案：請 AI 依學生的需求挑前幾名 ----------
# 方案由排課程式產生（都已通過衝堂、擋修、學分等檢查），AI 只負責依學生說過的喜好排序並說明理由。

RANK_PROMPT = """你是國立政治大學學士班的排課助理。排課程式已經產生幾個「都符合選課規定」的課表方案。
請依學生說過的需求與偏好，挑出他最可能喜歡的前 3 名（方案少於 3 個就全部排序），每個寫一句具體理由（20–60 字，
提到課表的實際差異，例如哪天沒課、有沒有早八、空堂多寡、排了哪門想修的課）。
不要評論老師或課程好壞（你沒有這些資料），也不要建議排程式沒列出的課。
comment 用一兩句話總結這幾個方案的取捨。用繁體中文。
只輸出 JSON：{"ranking": [{"option": 方案編號, "reason": "理由"}], "comment": "總結"}"""

RANK_SCHEMA = {"type": "object", "properties": {
    "ranking": {"type": "array", "items": {"type": "object", "properties": {
        "option": {"type": "integer"}, "reason": {"type": "string"}}, "required": ["option", "reason"]}},
    "comment": {"type": "string"}},
    "required": ["ranking", "comment"]}


def _short_list(v, n, size):
    return [str(x)[:size] for x in (v if isinstance(v, list) else [])[:n] if isinstance(x, (str, int, float))]


def clean_rank_request(body):
    """只留排序需要的欄位：方案（課名、時間、統計數字）、已確認條件文字、學生說過的話。"""
    if not isinstance(body, dict):
        raise AIError("invalid_request", "請求格式錯誤，需為 JSON 物件。", 400, False)
    options = []
    for o in (body.get("options") or [])[:6]:
        if not isinstance(o, dict) or not isinstance(o.get("id"), int) or isinstance(o.get("id"), bool):
            continue
        terms = {}
        raw_terms = o.get("terms") if isinstance(o.get("terms"), dict) else {}
        for k, v in list(raw_terms.items())[:2]:
            terms[str(k)[:20]] = _short_list(v, 16, 60)
        stats = {}
        raw_stats = o.get("stats") if isinstance(o.get("stats"), dict) else {}
        for k, v in list(raw_stats.items())[:16]:
            if isinstance(v, (int, float)) and not isinstance(v, bool):
                stats[str(k)[:24]] = v
            elif isinstance(v, str):
                stats[str(k)[:24]] = v[:60]
        options.append({"id": o["id"], "terms": terms, "stats": stats, "tags": _short_list(o.get("tags"), 8, 20)})
    if len(options) < 2:
        raise AIError("invalid_request", "至少要有兩個方案才能比較。", 400, False)
    return {"options": options, "conditions": _short_list(body.get("conditions"), 20, 80),
            "wishes": _short_list(body.get("wishes"), 8, 300)}


def rank_options(body):
    req = clean_rank_request(body)
    payload = {"學生說過的需求": req["wishes"] or ["（沒有說明）"], "已確認的排課條件": req["conditions"] or ["（沒有）"],
               "方案": req["options"]}
    messages = [{"role": "system", "content": RANK_PROMPT},
                {"role": "user", "content": json.dumps(payload, ensure_ascii=False)}]
    data, model, cfg = _chat_json(messages, RANK_SCHEMA, "rank_schedules")
    ids = {o["id"] for o in req["options"]}
    ranking, seen = [], set()
    for r in data.get("ranking") if isinstance(data.get("ranking"), list) else []:
        if not isinstance(r, dict):
            continue
        oid = r.get("option")
        if isinstance(oid, str) and oid.strip().isdigit():
            oid = int(oid.strip())
        if not isinstance(oid, int) or isinstance(oid, bool) or oid not in ids or oid in seen:
            continue  # 模型編造的方案編號一律略過
        seen.add(oid)
        reason = r.get("reason") if isinstance(r.get("reason"), str) else ""
        ranking.append({"option": oid, "reason": reason.strip()[:200]})
        if len(ranking) == 3:
            break
    if not ranking:
        raise AIError("bad_format", "模型沒有給出有效的方案排序。")
    comment = data.get("comment") if isinstance(data.get("comment"), str) else ""
    return {"ranking": ranking, "comment": comment.strip()[:300], "model": model}


def _chat_json(messages, schema, schema_name):
    """送出對話並取回 JSON 物件：處理設定檢查、備援模型與各種錯誤。回傳 (data, model, cfg)。"""
    cfg = get_config()
    status = public_status()
    if not status["configured"]:
        raise AIError("missing_config", "尚未設定外部 AI：缺少 " + "、".join(status["missing"]) +
                      "。請在 .env 填入後重新啟動，或改用手動設定條件。", 503, False, status["missing"])
    # 主要模型忙碌或限流時，改用同一供應商的備援模型
    preset = next((p for p in PRESETS.values() if p["base_url"] == cfg["base_url"]), {})
    chain = [cfg["model"]] + [m for m in preset.get("fallback", []) if m != cfg["model"]]
    for n, model in enumerate(chain):
        resp = _request(cfg, model, messages, schema, schema_name)
        if resp.status_code not in (429, 503) or n == len(chain) - 1:
            break
        log.info("AI 模型 %s 忙碌（HTTP %s），改用備援模型 %s", model, resp.status_code, chain[n + 1])

    if resp.status_code in (401, 403):
        raise AIError("auth_failed", "金鑰無效或沒有權限（HTTP %d），請檢查 AI_API_KEY。" % resp.status_code,
                      502, False)
    if resp.status_code == 404:
        raise AIError("model_not_found", f"找不到模型或端點（HTTP 404），請檢查 AI_MODEL / AI_BASE_URL。", 502, False)
    if resp.status_code == 429:
        raise AIError("rate_limited", "模型服務暫時限流（HTTP 429），請稍後重試。", 429)
    if resp.status_code == 503:
        raise AIError("model_busy", f"模型 {cfg['model']} 目前太多人使用（HTTP 503），請稍後重試或換一個模型。", 503)
    if resp.status_code >= 400:
        raise AIError("upstream_error", f"模型服務回傳錯誤（HTTP {resp.status_code}）。", 502)
    try:
        body = resp.json()
        content = body["choices"][0]["message"]["content"]
    except (ValueError, KeyError, IndexError, TypeError):
        raise AIError("bad_format", "模型服務回傳的格式不是 OpenAI 相容格式。")
    return parse_model_json(content), model, cfg


def _request(cfg, model, messages, schema=RESPONSE_SCHEMA, schema_name="schedule_follow_up"):
    """對單一模型送出請求。依序嘗試：結構化輸出（強制欄位）→ JSON 模式 → 純提示詞；
    供應商不支援某種格式（HTTP 400）時自動降級；模型忙碌（503）時稍等重試一次。"""
    payload = {"model": model, "messages": messages, "temperature": 0.2}
    formats = [{"type": "json_schema", "json_schema": {"name": schema_name, "schema": schema}},
               {"type": "json_object"}, None]
    started = time.time()
    for i, fmt in enumerate(formats):
        if fmt:
            payload["response_format"] = fmt
        else:
            payload.pop("response_format", None)
        resp = _post(cfg, payload)
        if resp.status_code == 503:
            time.sleep(1.5)
            resp = _post(cfg, payload)
        unsupported = resp.status_code == 400 and re.search(r"response_format|json_schema|schema|json mode", resp.text, re.I)
        if not unsupported or i == len(formats) - 1:
            break
    log.info("AI 呼叫 model=%s status=%s %.1fs", model, resp.status_code, time.time() - started)
    if resp.status_code >= 400:
        log.warning("AI 上游錯誤 model=%s：%s", model, _upstream_message(resp))
    return resp


def _upstream_message(resp):
    """取出供應商的錯誤說明（不含請求內容與金鑰）。"""
    try:
        body = resp.json()
        if isinstance(body, list) and body:
            body = body[0]
        err = body.get("error", body) if isinstance(body, dict) else {}
        msg = err.get("message") if isinstance(err, dict) else str(err)
        return re.sub(r"(AIza|sk-|gsk_|AQ\.)[\w\-.]+", "[已遮蔽]", str(msg))[:300]
    except ValueError:
        return resp.text[:120]
