"""檢查 .env 的 AI 設定：列出可用模型，並實際送一次排課需求。

用法：python scripts/check_ai.py ["自訂的測試句子"]
"""
import json
import sys
from pathlib import Path

import requests
from dotenv import load_dotenv

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
load_dotenv(ROOT / ".env")
import ai_service  # noqa: E402

sys.stdout.reconfigure(encoding="utf-8")


def main():
    st = ai_service.public_status()
    print("設定：", json.dumps(st, ensure_ascii=False))
    if not st["configured"]:
        print("請先在 .env 填入 " + "、".join(st["missing"]))
        return 1
    cfg = ai_service.get_config()
    try:
        r = requests.get(cfg["base_url"] + "/models", headers={"Authorization": f"Bearer {cfg['key']}"}, timeout=20)
        if r.ok:
            ids = [m.get("id", "") for m in r.json().get("data", [])]
            print(f"可用模型 {len(ids)} 個，例如：", ", ".join(ids[:15]))
        else:
            print("列出模型失敗 HTTP", r.status_code)
    except requests.RequestException as e:
        print("列出模型失敗：", type(e).__name__)

    msg = sys.argv[1] if len(sys.argv) > 1 else "我週五不能排，早八能避就避，想多修一點統計"
    req = ai_service.clean_request({"message": msg, "context": {"dept_name": "風險管理與保險學系", "grade": 2}})
    try:
        result = ai_service.call_model(req)
    except ai_service.AIError as e:
        print("呼叫失敗：", e.code, e.message)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
