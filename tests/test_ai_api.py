"""AI API 測試：用本機假的 OpenAI 相容服務驗證輸入、回傳驗證與錯誤處理。

執行：python -m unittest tests.test_ai_api -v
"""
import json
import logging
import os
import sys
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

import app as app_module  # noqa: E402
import ai_service  # noqa: E402

GOOD = {
    "reply": "了解，週五不排，早八盡量避開。",
    "questions": ["要優先排哪門統計課？", "每學期希望修幾學分？"],
    "hard_constraints": [{"type": "forbid_time", "days": [5], "periods": [], "semester": "all", "text": "週五不排課"}],
    "preferences": [
        {"type": "avoid_time", "days": [1, 2, 3, 4, 5], "periods": ["1"], "weight": 3, "semester": "all", "text": "早八盡量避開"},
        {"type": "prefer_keyword", "keyword": "統計", "weight": 3, "semester": "all", "text": "想多修統計"},
    ],
}
FAKE_KEY = "sk-test-SECRET-should-never-leak"


class Fake:
    mode = "good"
    received = []


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _send(self, code, body):
        data = json.dumps(body, ensure_ascii=False).encode() if not isinstance(body, bytes) else body
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if Fake.mode == "401":
            return self._send(401, {"error": {"message": "nope"}})
        self._send(200, {"object": "list", "data": [{"id": "models/fake-flash"}, {"id": "text-embedding-004"}, {"id": "fake-pro"}]})

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        Fake.received.append({"auth": self.headers.get("Authorization"), "body": body})
        mode = Fake.mode
        content = None
        if mode == "good":
            content = json.dumps(GOOD, ensure_ascii=False)
        elif mode == "fenced":
            content = "好的，結果如下：\n```json\n" + json.dumps(GOOD, ensure_ascii=False) + "\n```"
        elif mode == "missing_fields":
            content = json.dumps({"reply": "hi"})
        elif mode == "no_known_fields":
            content = json.dumps({"answer": "hi"})
        elif mode == "messy_items":  # 實測 Gemini 曾出現的寫法
            content = json.dumps({
                "hard_constraints": [{"type": "exclude_day", "day": "Friday", "description": "週五不能排"},
                                     {"type": "forbid_time", "semester": "all", "text": "週五不能排課"}],
                "preferences": [{"type": "avoid_time", "period": "08:00", "description": "早八盡量避開"},
                                {"type": "avoid_time", "days": [], "periods": ["A", "B"], "semester": "all", "text": "盡量避開早八"}]},
                ensure_ascii=False)
        elif mode == "503":
            return self._send(503, {"error": {"message": "high demand"}})
        elif mode == "503_primary" and body["model"] == "fake-model":
            return self._send(503, {"error": {"message": "high demand"}})
        elif mode == "503_primary":
            content = json.dumps(GOOD, ensure_ascii=False)
        elif mode == "not_json":
            content = "我覺得你可以週五不排課。"
        elif mode == "bad_items":
            content = json.dumps({
                "questions": ["ok?", 123],
                "hard_constraints": [
                    {"type": "forbid_time", "days": [8], "periods": [], "semester": "all"},
                    {"type": "forbid_time", "days": ["五"], "periods": ["9"], "semester": "all"},
                    {"type": "credit_range", "min": 10, "max": 40, "semester": "all"},
                    {"type": "credit_range", "min": 16, "max": 22, "semester": "1"},
                    {"type": "teleport", "semester": "all"},
                ],
                "preferences": [{"type": "avoid_time", "days": ["一"], "periods": ["1", "c"], "weight": 9, "semester": "x"}],
            })
        elif mode == "no_json_mode":
            if "response_format" in body:
                return self._send(400, {"error": {"message": "response_format is not supported"}})
            content = json.dumps(GOOD, ensure_ascii=False)
        elif mode in ("401", "404", "429", "500"):
            return self._send(int(mode), {"error": {"message": "nope"}})
        elif mode == "slow":
            time.sleep(2)
            content = json.dumps(GOOD)
        elif mode == "not_openai":
            return self._send(200, {"hello": "world"})
        elif mode == "rank":
            content = json.dumps({"ranking": [{"option": "2", "reason": "週五沒課"}, {"option": 7, "reason": "編造的方案"},
                                              {"option": 2, "reason": "重複"}, {"option": 1, "reason": "學分最多"}],
                                  "comment": "方案 2 最符合你不想週五上課的需求。"}, ensure_ascii=False)
        elif mode == "rank_empty":
            content = json.dumps({"ranking": [{"option": 9, "reason": "x"}], "comment": ""})
        self._send(200, {"choices": [{"message": {"role": "assistant", "content": content}}]})


class AIApiTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        cls.port = cls.server.server_address[1]
        threading.Thread(target=cls.server.serve_forever, daemon=True).start()
        cls.client = app_module.app.test_client()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()

    def setUp(self):
        os.environ.update(AI_API_KEY=FAKE_KEY, AI_BASE_URL=f"http://127.0.0.1:{self.port}/v1", AI_MODEL="fake-model", AI_TIMEOUT="1")
        Fake.mode = "good"
        Fake.received.clear()

    def post(self, body):
        r = self.client.post("/api/ai/follow-up", json=body)
        return r.status_code, r.get_json()

    def test_round_trip_and_privacy(self):
        code, data = self.post({
            "message": "我週五不能排，早八能避就避，想多修一點統計",
            "history": [{"role": "user", "content": "嗨"}, {"role": "hacker", "content": "x"}],
            "context": {"dept_name": "風險管理與保險學系", "grade": 2, "student_id": "110308001", "name": "王小明",
                        "transcript": [{"name": "微積分", "score": 95}], "missing_required": ["人壽保險"]},
        })
        self.assertEqual(code, 200, data)
        r = data["result"]
        self.assertEqual(r["hard_constraints"], [])
        self.assertTrue(any(c["days"] == [5] and c["type"] == "avoid_time" for c in r["preferences"]))
        self.assertTrue(any(c["periods"] == ["1"] for c in r["preferences"]))
        self.assertEqual(len(r["questions"]), 2)
        sent = json.dumps(Fake.received[0]["body"], ensure_ascii=False)
        self.assertNotIn("110308001", sent)
        self.assertNotIn("王小明", sent)
        self.assertNotIn("95", sent.replace("1995", ""))
        self.assertNotIn("hacker", sent)
        self.assertIn("人壽保險", sent)
        self.assertEqual(Fake.received[0]["auth"], f"Bearer {FAKE_KEY}")
        self.assertNotIn(FAKE_KEY, json.dumps(data))

    def test_explicit_hard_phrase_keeps_hard_constraints(self):
        code, data = self.post({"message": "週五不能排，這是硬限制"})
        self.assertEqual(code, 200, data)
        self.assertEqual(data["result"]["hard_constraints"][0]["days"], [5])

    def test_negated_hard_phrase_stays_a_preference(self):
        code, data = self.post({"message": "週五不排，但這不是硬限制"})
        self.assertEqual(code, 200, data)
        self.assertEqual(data["result"]["hard_constraints"], [])
        self.assertTrue(any(c["type"] == "avoid_time" for c in data["result"]["preferences"]))

    def test_fenced_json(self):
        code, data = self.post({"message": "週五不排"})
        Fake.mode = "fenced"
        code, data = self.post({"message": "週五不排"})
        self.assertEqual(code, 200)
        self.assertEqual(len(data["result"]["preferences"]), 3)

    def test_missing_fields_default_empty(self):
        Fake.mode = "missing_fields"
        code, data = self.post({"message": "你好"})
        self.assertEqual(code, 200)
        r = data["result"]
        self.assertEqual((r["reply"], r["questions"], r["hard_constraints"], r["preferences"]), ("hi", [], [], []))

    def test_no_known_fields(self):
        Fake.mode = "no_known_fields"
        code, data = self.post({"message": "週五不排"})
        self.assertEqual(code, 502)
        self.assertEqual(data["error"]["code"], "bad_format")
        self.assertTrue(data["error"]["retryable"])

    def test_messy_items_normalized(self):
        Fake.mode = "messy_items"
        code, data = self.post({"message": "週五不能排，早八盡量避開"})
        self.assertEqual(code, 200, data)
        r = data["result"]
        self.assertEqual(r["hard_constraints"], [])
        self.assertEqual([(c["type"], c["days"], c["periods"]) for c in r["preferences"]],
                         [("avoid_time", [5], []), ("avoid_time", [1, 2, 3, 4, 5], ["1"])])
        self.assertEqual(r["warnings"], [])

    def test_hard_and_soft_duplicate_rules_are_deduplicated_in_preferences(self):
        result = ai_service.validate_result({
            "reply": "收到",
            "questions": [],
            "hard_constraints": [
                {"type": "must_include", "keyword": "統計", "semester": "all", "text": "必修統計"},
                {"type": "must_exclude", "keyword": "微積分", "semester": "all", "text": "不修微積分"},
            ],
            "preferences": [
                {"type": "prefer_keyword", "keyword": "統計", "semester": "all", "weight": 3},
                {"type": "avoid_keyword", "keyword": "微積分", "semester": "all", "weight": 3},
            ],
        }, "我想修統計，盡量避開微積分")
        self.assertEqual(result["hard_constraints"], [])
        self.assertEqual([c["type"] for c in result["preferences"]], ["prefer_keyword", "avoid_keyword"])

    def test_schema_requested(self):
        self.post({"message": "x"})
        fmt = Fake.received[0]["body"]["response_format"]
        self.assertEqual(fmt["type"], "json_schema")
        schema = fmt["json_schema"]["schema"]
        self.assertEqual(set(schema["required"]), {"reply", "questions", "hard_constraints", "preferences"})
        self.assertIn("forbid_time", schema["properties"]["hard_constraints"]["items"]["properties"]["type"]["enum"])
        self.assertIn("avoid_keyword", schema["properties"]["preferences"]["items"]["properties"]["type"]["enum"])

    def test_model_busy_retry(self):
        Fake.mode = "503"
        code, data = self.post({"message": "x"})
        self.assertEqual(data["error"]["code"], "model_busy")
        self.assertTrue(data["error"]["retryable"])
        self.assertEqual(len(Fake.received), 2)  # 自動重試一次

    def test_fallback_model(self):
        base = os.environ["AI_BASE_URL"]
        ai_service.PRESETS["fake"] = {"label": "fake", "base_url": base, "model": "fake-model", "key_url": "",
                                      "recommended": [], "fallback": ["fake-backup"]}
        try:
            Fake.mode = "503_primary"
            code, data = self.post({"message": "週五不排"})
            self.assertEqual(code, 200, data)
            self.assertEqual(data["result"]["model"], "fake-backup")
            self.assertEqual(data["result"]["fallback_from"], "fake-model")
        finally:
            del ai_service.PRESETS["fake"]

    def test_not_json(self):
        Fake.mode = "not_json"
        code, data = self.post({"message": "週五不排"})
        self.assertEqual(data["error"]["code"], "bad_format")

    def test_item_validation(self):
        Fake.mode = "bad_items"
        code, data = self.post({"message": "x"})
        self.assertEqual(code, 200)
        r = data["result"]
        self.assertEqual(r["questions"], ["ok?"])
        self.assertEqual(r["hard_constraints"], [])
        self.assertEqual(r["preferences"][0]["type"], "credit_range")
        self.assertEqual((r["preferences"][0]["min"], r["preferences"][0]["max"]), (16, 22))
        self.assertEqual(r["preferences"][0]["weight"], 3)
        self.assertEqual(r["preferences"][1]["periods"], ["1", "C"])
        self.assertEqual(r["preferences"][1]["weight"], 3)
        self.assertEqual(r["preferences"][1]["semester"], "all")
        joined = "；".join(r["warnings"])
        for s in ("星期 8", "節次 '9'", "超出", "teleport"):
            self.assertIn(s, joined)

    def test_json_mode_fallback(self):
        Fake.mode = "no_json_mode"
        code, data = self.post({"message": "x"})
        self.assertEqual(code, 200)
        self.assertEqual([c["body"].get("response_format", {}).get("type") for c in Fake.received],
                         ["json_schema", "json_object", None])

    def test_upstream_errors(self):
        for mode, err, retry in (("401", "auth_failed", False), ("404", "model_not_found", False),
                                 ("429", "rate_limited", True), ("500", "upstream_error", True),
                                 ("not_openai", "bad_format", True), ("slow", "timeout", True)):
            Fake.mode = mode
            code, data = self.post({"message": "x"})
            self.assertFalse(data["ok"], mode)
            self.assertEqual(data["error"]["code"], err, mode)
            self.assertEqual(data["error"]["retryable"], retry, mode)

    def test_network_error(self):
        os.environ["AI_BASE_URL"] = "http://no-such-host.invalid/v1"
        os.environ["AI_TIMEOUT"] = "10"
        code, data = self.post({"message": "x"})
        self.assertEqual(data["error"]["code"], "network")

    def test_missing_config(self):
        os.environ["AI_API_KEY"] = ""
        code, data = self.post({"message": "x"})
        self.assertEqual(code, 503)
        self.assertEqual(data["error"]["code"], "missing_config")
        self.assertIn("AI_API_KEY", data["error"]["message"])
        st = self.client.get("/api/ai/status").get_json()
        self.assertFalse(st["configured"])
        self.assertFalse(st["has_key"])
        self.assertNotIn("sk-", json.dumps(st))

    def test_request_validation(self):
        for body in (None, {"message": ""}, {"message": "x" * 1001}, {"message": 3}):
            r = self.client.post("/api/ai/follow-up", data=json.dumps(body), content_type="application/json")
            self.assertEqual(r.status_code, 400, body)
            self.assertEqual(r.get_json()["error"]["code"], "invalid_request")

    def test_key_not_logged(self):
        with self.assertLogs(level=logging.INFO) as cm:
            logging.getLogger("ai").info("start")
            for mode in ("good", "401", "bad_items"):
                Fake.mode = mode
                self.post({"message": "x"})
        self.assertNotIn(FAKE_KEY, "\n".join(cm.output))

    def test_status_public(self):
        st = self.client.get("/api/ai/status").get_json()
        self.assertTrue(st["configured"])
        self.assertEqual(st["model"], "fake-model")
        self.assertNotIn(FAKE_KEY, json.dumps(st))

    def test_save_config_and_models(self):
        import tempfile
        tmp = Path(tempfile.mkdtemp()) / ".env"
        tmp.write_text("# comment\nAI_API_KEY=\nAI_BASE_URL=x\n# AI_MODEL=old\nAI_TIMEOUT=45\n", encoding="utf-8")
        base = f"http://127.0.0.1:{self.port}/v1"
        st = ai_service.save_config(tmp, "custom", "sk-new-key-123", "fake-flash", base)
        text = tmp.read_text(encoding="utf-8")
        self.assertIn("AI_API_KEY=sk-new-key-123", text)
        self.assertIn(f"AI_BASE_URL={base}", text)
        self.assertEqual(text.count("AI_MODEL="), 1)
        self.assertIn("AI_TIMEOUT=45", text)
        self.assertTrue(st["configured"])
        self.assertNotIn("sk-new-key-123", json.dumps(st))
        # 空金鑰＝沿用；換模型
        ai_service.save_config(tmp, "custom", "", "fake-pro", base)
        self.assertIn("AI_API_KEY=sk-new-key-123", tmp.read_text(encoding="utf-8"))
        self.assertEqual(os.environ["AI_MODEL"], "fake-pro")
        # 模型清單：去掉 models/ 前綴、排除 embedding
        self.assertEqual(ai_service.list_models(), ["fake-flash", "fake-pro"])
        # 防止 .env 注入與錯誤輸入
        for key, model, url in (("bad key\nAI_X=1", "m", base), ("sk-ok-12345", "m\nX=1", base),
                                ("sk-ok-12345", "m", "ftp://x"), ("sk-ok-12345", "m", "http://evil.com/v1")):
            with self.assertRaises(ai_service.AIError):
                ai_service.save_config(tmp, "custom", key, model, url)
        # 預設供應商自動帶入端點
        st = ai_service.save_config(tmp, "gemini", "sk-gem-123456", "", "")
        self.assertEqual(st["provider"], "gemini")
        self.assertEqual(os.environ["AI_MODEL"], "gemini-3.5-flash-lite")

    def test_config_endpoint(self):
        r = self.client.post("/api/ai/config", json={"provider": "custom", "api_key": "", "model": "fake-flash",
                                                       "base_url": f"http://127.0.0.1:{self.port}/v1"},
                             environ_base={"REMOTE_ADDR": "10.0.0.5"})
        self.assertEqual(r.status_code, 403)
        self.assertEqual(self.client.get("/api/ai/models").get_json()["models"], ["fake-flash", "fake-pro"])
        Fake.mode = "401"
        self.assertEqual(self.client.get("/api/ai/models").get_json()["error"]["code"], "auth_failed")

    def test_context_clipping(self):
        req = ai_service.clean_request({"message": "x", "context": {
            "current_plan": {"上學期": ["人壽保險 三D56"] * 100, "nested": {"a": 1}, "x" * 50: "y" * 500},
            "unscheduled": ["a" * 500, {"bad": 1}], "student_id": "110308001"}})
        ctx = req["context"]
        self.assertEqual(len(ctx["current_plan"]["上學期"]), 40)
        self.assertNotIn("nested", ctx["current_plan"])
        self.assertEqual(len(ctx["unscheduled"]), 1)
        self.assertEqual(len(ctx["unscheduled"][0]), 120)
        self.assertNotIn("student_id", ctx)

    def test_official_limits_and_double_major(self):
        # 學則學分上下限只留 min/max 兩個數字（紅隊回報：巢狀欄位會被帶給模型）
        req = ai_service.clean_request({"message": "x", "context": {
            "official_credit_limits": {"min": 12, "max": 31, "label": "sample", "name": "王小明"}}})
        self.assertEqual(req["context"]["official_credit_limits"], {"min": 12, "max": 31})
        req = ai_service.clean_request({"message": "x", "context": {"official_credit_limits": {"label": "x"}}})
        self.assertNotIn("official_credit_limits", req["context"])
        # 雙主修上限 31 學分是合法值
        warnings = []
        items = ai_service.validate_items([{"type": "credit_range", "min": 12, "max": 31, "semester": "all"}],
                                          ai_service.HARD_TYPES, warnings)
        self.assertEqual(items[0]["max"], 31, warnings)

    RANK_BODY = {
        "options": [
            {"id": 1, "terms": {"上學期": ["人壽保險 三D56", "統計學（一） 五234"]}, "stats": {"上學期沒課的平日": "無", "上學期早八天數": 0},
             "tags": ["學分最多"], "student_id": "110308001"},
            {"id": 2, "terms": {"上學期": ["人壽保險 三D56", "統計學（一） 二234"]}, "stats": {"上學期沒課的平日": "週五", "nested": {"a": 1}},
             "tags": ["週五沒課"]},
        ],
        "conditions": ["週五不排課"], "wishes": ["我週五想打工"], "name": "王小明",
    }

    def test_rank_options(self):
        Fake.mode = "rank"
        r = self.client.post("/api/ai/rank", json=self.RANK_BODY)
        data = r.get_json()
        self.assertEqual(r.status_code, 200, data)
        res = data["result"]
        # 字串編號轉成數字、編造與重複的編號略過
        self.assertEqual([x["option"] for x in res["ranking"]], [2, 1])
        self.assertIn("方案 2", res["comment"])
        body = Fake.received[0]["body"]
        self.assertEqual(body["response_format"]["json_schema"]["name"], "rank_schedules")
        sent = json.dumps(body, ensure_ascii=False)
        self.assertIn("我週五想打工", sent)
        self.assertNotIn("110308001", sent)
        self.assertNotIn("王小明", sent)
        self.assertNotIn("nested", sent)

    def test_rank_validation(self):
        r = self.client.post("/api/ai/rank", json={"options": [self.RANK_BODY["options"][0]]})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(r.get_json()["error"]["code"], "invalid_request")
        Fake.mode = "rank_empty"
        r = self.client.post("/api/ai/rank", json=self.RANK_BODY)
        self.assertEqual(r.get_json()["error"]["code"], "bad_format")

    def test_pages_served(self):
        self.assertEqual(self.client.get("/").status_code, 200)
        self.assertEqual(self.client.get("/智慧課表.html").status_code, 200)
        self.assertEqual(self.client.get("/static/js/scheduler.js").status_code, 200)
        self.assertEqual(self.client.get("/data/courses/index.json").status_code, 200)
        self.assertEqual(self.client.get("/.env").status_code, 404)


if __name__ == "__main__":
    unittest.main()
