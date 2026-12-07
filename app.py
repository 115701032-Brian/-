"""政大智慧排課系統：Flask 同時提供網頁、本地資料與 AI API。

啟動：python app.py   然後開 http://127.0.0.1:5000
"""
import logging
import os
from pathlib import Path

from dotenv import load_dotenv
from flask import Flask, jsonify, request, send_from_directory

import ai_service

ROOT = Path(__file__).resolve().parent
load_dotenv(ROOT / ".env")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")

app = Flask(__name__, static_folder=None)
INDEX = "智慧課表.html"


@app.get("/")
@app.get("/智慧課表.html")
def index():
    return send_from_directory(ROOT, INDEX)


@app.get("/static/<path:filename>")
def static_files(filename):
    return send_from_directory(ROOT / "static", filename)


@app.get("/data/<path:filename>")
def data_files(filename):
    return send_from_directory(ROOT / "data", filename)


@app.get("/api/ai/status")
def ai_status():
    return jsonify(ai_service.public_status())


def _local_only():
    if request.remote_addr not in ("127.0.0.1", "::1"):
        raise ai_service.AIError("forbidden", "只能從本機設定 AI。", 403, False)


@app.post("/api/ai/config")
def ai_config():
    try:
        _local_only()
        body = request.get_json(silent=True) or {}
        status = ai_service.save_config(ROOT / ".env", str(body.get("provider", "")), str(body.get("api_key", "")),
                                        str(body.get("model", "")), str(body.get("base_url", "")))
        logging.getLogger("ai").info("AI 設定已更新 provider=%s model=%s", status["provider"], status["model"])
        return jsonify({"ok": True, "status": status})
    except ai_service.AIError as e:
        return jsonify({"ok": False, "error": e.to_dict()}), e.status


@app.get("/api/ai/models")
def ai_models():
    try:
        return jsonify({"ok": True, "models": ai_service.list_models()})
    except ai_service.AIError as e:
        return jsonify({"ok": False, "error": e.to_dict()}), e.status


@app.post("/api/ai/follow-up")
def ai_follow_up():
    try:
        req = ai_service.clean_request(request.get_json(silent=True))
        result = ai_service.call_model(req)
        return jsonify({"ok": True, "result": result})
    except ai_service.AIError as e:
        logging.getLogger("ai").warning("AI 失敗 code=%s", e.code)
        return jsonify({"ok": False, "error": e.to_dict()}), e.status


@app.post("/api/ai/rank")
def ai_rank():
    try:
        return jsonify({"ok": True, "result": ai_service.rank_options(request.get_json(silent=True))})
    except ai_service.AIError as e:
        logging.getLogger("ai").warning("AI 方案排序失敗 code=%s", e.code)
        return jsonify({"ok": False, "error": e.to_dict()}), e.status


@app.after_request
def no_cache(resp):
    resp.headers["Cache-Control"] = "no-cache"
    return resp


if __name__ == "__main__":
    import sys
    import threading
    import webbrowser

    import socket

    port = int(os.environ.get("PORT", "5000"))
    url = f"http://127.0.0.1:{port}"
    # Windows 允許兩個程式同時佔用同一個埠，請求可能被舊版伺服器接走，所以先檢查。
    with socket.socket() as s:
        s.settimeout(0.5)
        if s.connect_ex(("127.0.0.1", port)) == 0:
            print(f"\n  ⚠ 已經有另一個程式在使用 {url}（多半是之前開的排課系統，可能是舊版）。"
                  "\n  請把所有排課系統的黑色視窗都關掉，再重新雙擊「啟動.bat」。\n")
            sys.exit(1)
    print(f"\n  政大智慧排課系統已啟動：{url}\n  （關閉這個視窗即可停止）\n")
    if "--no-browser" not in sys.argv:
        threading.Timer(1.2, lambda: webbrowser.open(url)).start()
    app.run(host="0.0.0.0", port=port, debug=False)
