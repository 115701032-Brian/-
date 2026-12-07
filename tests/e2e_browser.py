"""瀏覽器端到端測試（Edge + Playwright）：驗收情境 1–5。

需要：pip install playwright（開發用），系統已安裝 Microsoft Edge。
執行：python tests/e2e_browser.py
AI 使用本機假的 OpenAI 相容服務（驗證串接流程）；真實模型請用 scripts/check_ai.py 另測。
"""
import json
import os
import re
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "tests" / "output"
OUT.mkdir(parents=True, exist_ok=True)
sys.path.insert(0, str(ROOT))
sys.stdout.reconfigure(encoding="utf-8")

from playwright.sync_api import sync_playwright, expect  # noqa: E402
from werkzeug.serving import make_server  # noqa: E402


class FakeAI(BaseHTTPRequestHandler):
    mode = "good"
    calls = []

    def log_message(self, *a):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        FakeAI.calls.append(body)
        if FakeAI.mode == "500":
            self.send_response(500); self.end_headers(); self.wfile.write(b"{}"); return
        msg = body["messages"][-1]["content"]
        summary = body["messages"][1]["content"]
        if "方案" in summary and "學生說過的需求" in summary:  # 方案排序：挑最後一個方案當第 1 名，並編一個不存在的方案編號（應被略過）
            ids = [o["id"] for o in json.loads(summary)["方案"]]
            result = {"ranking": [{"option": ids[-1], "reason": "週五沒課、沒有早八"}, {"option": 99, "reason": "不存在"},
                                  {"option": ids[0], "reason": "程式評分最高"}], "comment": "假 AI：最後一個方案最符合你的需求。"}
            data = json.dumps({"choices": [{"message": {"content": json.dumps(result, ensure_ascii=False)}}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
            return
        result = {"reply": "收到。", "questions": [], "hard_constraints": [], "preferences": []}
        if "必修" in msg:
            ctx = json.loads(summary.split("排課程式提供的摘要：")[1].split("\n")[0])
            result["reply"] = "依你的進度，這學年建議修：" + "、".join(ctx.get("suggested_this_year", [])) + "。"
        m = re.search(r"(\d+)\s*學分", msg)
        if m and "回答" in msg:
            result["preferences"].append({"type": "target_credits", "value": int(m.group(1)), "semester": "all", "text": f"每學期約 {m.group(1)} 學分"})
        if "週五" in msg:
            result["hard_constraints"].append({"type": "forbid_time", "days": [5], "periods": [], "semester": "all", "text": "週五不排課"})
        if "早八" in msg:
            result["preferences"].append({"type": "avoid_time", "days": [1, 2, 3, 4, 5], "periods": ["1"], "weight": 3, "semester": "all", "text": "早八盡量避開"})
            result["questions"].append("每學期希望修幾學分？")
        data = json.dumps({"choices": [{"message": {"content": json.dumps(result, ensure_ascii=False)}}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


def start_servers():
    ai = ThreadingHTTPServer(("127.0.0.1", 0), FakeAI)
    threading.Thread(target=ai.serve_forever, daemon=True).start()
    os.environ.update(AI_API_KEY="sk-e2e-fake", AI_BASE_URL=f"http://127.0.0.1:{ai.server_address[1]}/v1", AI_MODEL="fake-e2e")
    import app as app_module
    web = make_server("127.0.0.1", 5055, app_module.app, threaded=True)
    threading.Thread(target=web.serve_forever, daemon=True).start()
    return ai, web


def state(page):
    return page.evaluate("JSON.parse(localStorage.getItem('nccu-smart-scheduler-v1'))")


def plan_slots(page):
    """回傳 {term: [(id, name, slots)]}，slots 含實習時段"""
    return page.evaluate("""() => {
      const out = {};
      for (const t of [1, 2]) out[t] = [...document.querySelectorAll('#term-' + t + ' li.entry[data-id]')].map(li => li.dataset.id);
      return out;
    }""")


def main():
    ai, web = start_servers()
    base = "http://127.0.0.1:5055/"
    results = []

    def check(name, cond, detail=""):
        results.append((name, bool(cond)))
        print(("✓ " if cond else "✗ ") + name + (f"：{detail}" if detail else ""))

    with sync_playwright() as p:
        browser = p.chromium.launch(channel="msedge", headless=True)
        ctx = browser.new_context(accept_downloads=True, viewport={"width": 1500, "height": 1000}, locale="zh-TW")
        ctx.add_init_script("window.__NCCU_TODAY__ = '2026-12-06'")  # 固定「今天」＝115 學年上學期
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.on("dialog", lambda d: d.accept())

        # 直接開 HTML 檔：顯示啟動說明
        page.goto((ROOT / "智慧課表.html").as_uri())
        expect(page.locator("#boot-error")).to_contain_text("啟動.bat")
        check("直接開檔時顯示啟動說明", page.locator("main").is_hidden())
        page.screenshot(path=str(OUT / "0_file_open.png"))

        # 沒有金鑰：自動打開 AI 設定
        saved = os.environ["AI_API_KEY"]
        os.environ["AI_API_KEY"] = ""
        page.goto(base)
        expect(page.locator("#ai-status")).to_contain_text("尚未設定", timeout=20000)
        check("未設定金鑰時自動顯示 AI 設定與取得金鑰連結",
              page.locator("#ai-setup").is_visible() and "aistudio.google.com" in page.locator("#ai-key-link").get_attribute("href"))
        check("快速開始引導", page.locator("#quickstart").is_visible())
        page.screenshot(path=str(OUT / "0_no_key.png"))
        os.environ["AI_API_KEY"] = saved
        page.reload()
        expect(page.locator("#data-status")).to_contain_text("1141", timeout=20000)
        expect(page.locator("#ai-status")).to_contain_text("fake-e2e")
        check("已設定時隱藏設定面板", page.locator("#ai-setup").is_hidden())

        # 情境 1：系級＋入學年度＋修課紀錄 → 仍缺
        page.select_option("#p-dept", "308")
        page.select_option("#p-entry", "113")
        page.select_option("#p-grade", "2")
        page.select_option("#p-year", "114")
        page.click("#btn-sample")
        expect(page.locator("#records-msg")).to_contain_text("模擬資料")
        summary = page.locator("#progress-summary").inner_text()
        lack = page.locator("#progress-summary .lack").first.locator(".chips").inner_text().replace("\n", "、")
        check("情境1 仍缺的課", all(n in lack for n in ["風險管理", "人壽保險", "統計學（一）", "財產保險", "統計學（二）", "保險契約法"])
              and "微積分" not in lack and "民法概要" not in lack, lack.strip())
        # 1131：3+3+3+3+3+2+0（民法概要未通過），1132：3+3+3+2+體育選修 3 門只採計 2 → 30
        check("情境1 學分數", "已完成 30" in summary and "修課中 2" in summary, summary.split("\n")[0])
        page.click("#progress-reqs >> text=民法概要")
        check("點開必修看依據", "修課中" in page.locator("#detail-body").inner_text())
        page.click("#detail-dialog button:has-text('關閉')")
        page.screenshot(path=str(OUT / "1_records_progress.png"), full_page=True)

        # 對話：建議問題 → AI 用排課摘要回答，沒有條件就不跳出確認卡
        page.click("#chat-suggest >> text=這學年我該修哪些必修？")
        expect(page.locator("#chat-log")).to_contain_text("這學年建議修", timeout=20000)
        last = page.locator("#chat-log .msg.assistant").last.inner_text()
        check("AI 依摘要回答問題（自然對話）", "人壽保險" in last and page.locator("#ai-result").is_hidden(), last)

        # 情境 2：AI 辨識 → 追問 → 回答 → 合併條件 → 確認 → 套用上下學期
        page.fill("#chat-input", "週五不能排，早八盡量避開")
        page.click("#chat-send")
        expect(page.locator("#ai-result")).to_contain_text("盡量避開 週五整天", timeout=20000)
        txt = page.locator("#ai-result").inner_text()
        check("AI 條件預設歸類為偏好", "一定要遵守（硬限制）" not in txt and "盡量做到（偏好）" in txt and "早八盡量避開" in txt)
        page.locator("#ai-result [data-act=ai-swap]").first.click()
        txt = page.locator("#ai-result").inner_text()
        check("AI 條件可直接切換為硬限制", "一定要遵守（硬限制）" in txt and "盡量做到（偏好）" in txt)
        check("追問以按鈕呈現", "每學期希望修幾學分" in page.locator("#chat-suggest").inner_text())
        sent = json.dumps(FakeAI.calls[-1], ensure_ascii=False)
        check("送給 AI 的資料不含修課紀錄明細", "308002001" not in sent and "已通過" not in sent and "風險管理與保險學系" in sent
              and "current_plan" in sent)
        page.screenshot(path=str(OUT / "2_chat.png"), full_page=True)
        page.click("#chat-suggest .chip-btn.question")
        page.fill("#chat-input", "大概 20 學分")
        page.click("#chat-send")
        expect(page.locator("#ai-result")).to_contain_text("每學期約 20 學分", timeout=20000)
        check("回答追問後保留前一輪未確認條件", "禁排 週五整天" in page.locator("#ai-result").inner_text())
        page.locator("#ai-card").screenshot(path=str(OUT / "2_ai_card.png"))
        page.click("[data-act=ai-confirm]")
        expect(page.locator("#schedule-report")).to_contain_text("禁排 週五整天")
        st = state(page)
        check("條件已確認", len(st["conditions"]["hard"]) == 1 and len(st["conditions"]["prefs"]) == 2)
        friday = page.locator("#conditions-list li").filter(has_text="週五")
        friday.locator("[data-act=cond-toggle]").click()
        check("已確認條件可直接切換為偏好", len(state(page)["conditions"]["hard"]) == 0 and
              len(state(page)["conditions"]["prefs"]) == 3)
        page.locator("#conditions-list li").filter(has_text="週五").locator("[data-act=cond-toggle]").click()
        check("已確認條件可切回硬限制", len(state(page)["conditions"]["hard"]) == 1 and
              len(state(page)["conditions"]["prefs"]) == 2)
        bad = page.evaluate("""() => {
          const bad = [];
          for (const t of [1,2]) for (const td of document.querySelectorAll('#term-' + t + ' table.tt td')) {
            // 連續節次合併成一格（rowspan），所以用格子上的 data-day、data-ps 判斷星期與涵蓋的節次
            if (td.querySelector('.cell-course') && (td.dataset.day === '五' || td.dataset.ps.includes('1'))) bad.push(t + td.dataset.day + td.dataset.ps);
          }
          return bad;
        }""")
        ids = plan_slots(page)
        check("上下學期都排入且避開週五與早八", ids["1"] and ids["2"] and not bad, f"上 {len(ids['1'])} 門、下 {len(ids['2'])} 門，違規 {bad}")
        page.screenshot(path=str(OUT / "2_ai_applied.png"), full_page=True)

        # 多個方案：一鍵排課產生數個方案，AI 依需求挑前幾名（編造的方案編號被略過），可套用任一方案
        cards = page.locator("#plan-options .opt-card")
        n_cards = cards.count()
        expect(page.locator("#plan-options .chip.ai").first).to_contain_text("AI 推薦 #1", timeout=20000)
        ai_chips = page.locator("#plan-options .chip.ai").all_inner_texts()
        rank_sent = json.dumps(FakeAI.calls[-1], ensure_ascii=False)
        check("一鍵排課產生多個方案、AI 排出前幾名", n_cards >= 2 and ai_chips[:2] == ["AI 推薦 #1", "AI 推薦 #2"] and len(ai_chips) == 2,
              f"{n_cards} 個方案，{ai_chips}")
        check("方案排序只送課名、時間與統計（不含修課紀錄）", "308002001" not in rank_sent and "已通過" not in rank_sent and "禁排 週五整天" in rank_sent)
        top = cards.first
        top_id = top.get_attribute("data-opt")
        check("AI 第 1 名排在最前面並附理由", top_id == str(n_cards) and "週五沒課" in top.inner_text(), top_id)
        plan_before = state(page)["plan"]
        top.locator("[data-act=opt-apply]").click()
        st = state(page)
        check("套用其他方案：課表改變且標示「目前課表」", st["plan"] != plan_before and "目前課表" in page.locator(f"#plan-options .opt-card[data-opt='{top_id}']").inner_text())
        page.locator("#plan-card").screenshot(path=str(OUT / "2_options.png"))
        page.click("#btn-undo")
        check("復原回原本的方案", state(page)["plan"] == plan_before)

        # 情境 3：必修灌檔（固定）→ 手動換到衝堂班次 → 衝突 → 重排保留灌檔
        life = page.locator("#term-1 li.entry", has_text="人壽保險")
        life_id = life.get_attribute("data-id")
        check("人壽保險是本系必修灌檔（風管二，學校自動加入）", "必修灌檔" in life.inner_text() and "風管二" in life.inner_text())
        stat = page.locator("#term-1 li.entry", has_text="統計學（一）")
        sel = stat.locator("select[data-act=swap]")
        opt = sel.locator("option", has_text="三D56").first
        clash_id = opt.get_attribute("value")
        sel.select_option(clash_id)
        expect(page.locator("#term-1 .term-head")).to_contain_text("衝堂")
        msg = page.locator(f"#term-1 li.entry[data-id='{clash_id}']").inner_text()
        check("換班後顯示衝突課程與節次", "與「人壽保險」" in msg and "三D" in msg, msg.split("\n")[-1])
        page.screenshot(path=str(OUT / "3_conflict.png"), full_page=True)
        page.click("#btn-auto")
        st = state(page)
        kept = [e for e in st["plan"]["1"] if e["id"] == life_id]
        check("重排後必修灌檔的人壽保險留在原班", kept and kept[0]["locked"] and kept[0].get("guan"))
        expect(page.locator("#term-1 .term-head")).to_contain_text("無衝堂")
        check("重排後無衝堂、統計學換到其他班", clash_id not in [e["id"] for e in st["plan"]["1"]])
        page.click("#btn-undo")
        check("復原上一次編輯", clash_id in [e["id"] for e in state(page)["plan"]["1"]])
        page.click("#btn-auto")

        # 鎖定的課與必修灌檔衝堂 → 灌檔不檢查衝堂，提醒開學後自己退選
        stat = page.locator("#term-1 li.entry", has_text="統計學（一）")
        stat.locator("select[data-act=swap]").select_option(clash_id)
        page.locator(f"#term-1 li.entry[data-id='{clash_id}'] [data-act=lock]").click()
        page.click("#btn-auto")
        rep = page.locator("#schedule-report").inner_text()
        check("鎖定的課與必修灌檔衝堂時提醒自行退選", "人壽保險" in rep and "必修灌檔" in rep and "衝堂" in rep, rep.split("\n")[-1][:80])
        page.locator(f"#term-1 li.entry[data-id='{clash_id}'] [data-act=lock]").click()
        page.click("#btn-auto")

        # 跨學期先修：保險學改為未通過 → 上排保險學、下排再保險
        row = page.locator("#records-table tr:has(td:text-is('保險學'))")
        row.locator("[data-act=rec-edit]").click()
        page.select_option("#record-form select[name=status]", "未通過")
        page.click("#record-submit")
        page.select_option("#q-sem", label="114 學年上學期（規劃中，可加入上學期）")
        page.fill("#q-text", "保險學")
        page.select_option("#q-unit", "308")
        page.click("#search-form button[type=submit]")
        page.locator("#search-table tr", has_text="308001001").locator("[data-act=add]").click()
        page.select_option("#q-sem", label="114 學年下學期（規劃中，可加入下學期）")
        page.fill("#q-text", "再保險")
        page.click("#search-form button[type=submit]")
        page.locator("#search-table tr", has_text="再保險").first.locator("[data-act=add]").click()
        reins = page.locator("#term-2 li.entry", has_text="再保險").inner_text()
        check("跨學期先修標示「以上學期通過為前提」", "以上學期「保險學」通過為前提" in reins)

        # 同科不同班：同學期加入第二個統計學班次 → 重複
        page.select_option("#q-sem", label="114 學年上學期（規劃中，可加入上學期）")
        page.fill("#q-text", "統計學（一）")
        page.select_option("#q-unit", "")
        page.click("#search-form button[type=submit]")
        cur = [e["id"] for e in state(page)["plan"]["1"]]
        other = page.locator("#search-table tr", has_text="統計學（一）").filter(has_not_text=cur[0])
        for i in range(other.count()):
            rid = other.nth(i).locator("td").first.inner_text()
            if rid not in cur:
                other.nth(i).locator("[data-act=add]").click()
                break
        check("同科目重複排入被指出", "同一科目重複排入" in page.locator("#term-1").inner_text())
        page.locator("#term-1 li.entry.has-error", has_text="同一科目重複").last.locator("[data-act=entry-del]").click()

        # 情境 4：重新整理後接續、匯出取用最新結果
        before = state(page)["plan"]
        page.reload()
        expect(page.locator("#data-status")).to_contain_text("1141", timeout=20000)
        after = state(page)["plan"]
        check("重新整理後課表相同", before == after)
        check("重新整理後畫面恢復", "再保險" in page.locator("#term-2").inner_text())
        # 最新修改：刪除下學期第一門非再保險的課
        first = page.locator("#term-2 li.entry[data-id]").filter(has_not_text="再保險").first
        removed_name = first.locator(".name").inner_text()
        first.locator("[data-act=entry-del]").click()
        with page.expect_download() as d1:
            page.click("#btn-png-1")
        with page.expect_download() as d2:
            page.click("#btn-png-2")
        with page.expect_download() as d3:
            page.click("#btn-txt")
        files = []
        for d in (d1, d2, d3):
            dl = d.value
            path = OUT / dl.suggested_filename
            dl.save_as(str(path))
            files.append(path)
        png_ok = all(f.read_bytes()[:8] == b"\x89PNG\r\n\x1a\n" and f.stat().st_size > 20000 for f in files[:2])
        check("下載上下學期 PNG", png_ok, ", ".join(f.name for f in files[:2]))
        text = files[2].read_text(encoding="utf-8")
        sec2 = text.split("==== 下學期")[1].split("==== 畢業進度")[0]
        check("TXT 為 UTF-8 且反映最新編輯", "再保險" in sec2 and f"- {removed_name}｜" not in sec2, f"已刪除「{removed_name}」")
        check("TXT 含畢業進度、未排入原因、待確認事項",
              all(k in text for k in ["==== 畢業進度", "==== 未排入課程及原因", "==== 待確認事項", "以上學期「保險學」通過為前提", "風險管理"]))

        # 情境 5：模型呼叫失敗 → 顯示狀態 → 重試成功
        FakeAI.mode = "500"
        page.fill("#chat-input", "週五不能排")
        page.click("#chat-send")
        expect(page.locator("#ai-error")).to_contain_text("upstream_error", timeout=20000)
        check("模型失敗顯示具體狀態與重試", page.locator("[data-act=ai-retry]").count() == 1)
        FakeAI.mode = "good"
        page.click("[data-act=ai-retry]")
        expect(page.locator("#ai-result")).to_contain_text("盡量避開 週五整天", timeout=20000)
        check("重試成功", page.locator("#ai-error").is_hidden())
        page.click("[data-act=ai-dismiss]")

        # 手動設定條件（失敗時繼續操作）
        page.click("#manual-box summary")
        page.select_option("#manual-form select[name=type]", "forbid_time")
        page.check("#m-days input[value='3']")
        page.check("#m-periods input[value='E']")
        page.click("#manual-form button[type=submit]")
        check("手動加入條件", "禁排 週三第E節" in page.locator("#conditions-list").inner_text())

        # 115 學年：上學期是當學期（今天 2026-12），一鍵排課不重排；下學期未公告 → 用 1142 資料預估
        page.select_option("#p-year", "115")
        # 先用查課把正在上的課放進上學期課表：人壽保險（單學期必修）＋政治學（全學年，會灌檔）
        page.select_option("#q-sem", label="115 學年上學期（當學期：把正在上的課加入上學期）")
        for q, sid in (("人壽保險", "308016001"), ("政治學", "000211011")):
            page.fill("#q-text", q)
            page.select_option("#q-unit", "")
            page.click("#search-form button[type=submit]")
            page.locator(f"#search-table tr:has(td:text-is('{sid}')) [data-act=add]").click()
        check("全學年課程加入上學期時，下學期立即帶入灌檔班次",
              any(e["id"] == "000211012" and e["origin"] == "auto-enroll" for e in state(page)["plan"]["2"]))
        plan1_before = state(page)["plan"]["1"]
        page.click("#btn-auto")
        st = state(page)
        t1 = page.locator("#term-1").inner_text()
        t2 = page.locator("#term-2").inner_text()
        check("當學期不重排：上學期課表完全不變、標示當學期",
              st["plan"]["1"] == plan1_before and "當學期" in t1 and "不會重排" in t1 and page.locator("#term-1 table.tt").count() == 1,
              t1[:80])
        check("115 下學期未公告：以 1142 資料預估並畫出課表",
              "以 1142 資料預估" in t2 and "預估課表" in t2 and page.locator("#term-2 table.tt").count() == 1, t2[:80])
        enrolled = page.locator("#term-2 li.entry[data-id='000211012']")
        check("全學年課程：上學期選政治學，下學期自動灌檔同一班",
              enrolled.count() == 1 and "自動灌檔" in enrolled.inner_text() and enrolled.locator("select[data-act=swap]").count() == 0)
        names2 = page.locator("#term-2 li.entry[data-id] .name").all_inner_texts()
        name1 = [n for n in page.locator("#term-1 li.entry[data-id] .name").all_inner_texts() if n != "政治學"]
        check("當學期已修的課不會在下學期重排", names2 and not set(name1) & set(names2), "、".join(names2))
        with page.expect_download() as dl:
            page.click("#btn-txt")
        p = OUT / "estimate.txt"
        dl.value.save_as(str(p))
        txt = p.read_text(encoding="utf-8")
        check("TXT 標示當學期、預估與灌檔", "當學期，未重排" in txt and "預估課表" in txt and "自動灌檔" in txt)
        page.screenshot(path=str(OUT / "5_estimate.png"), full_page=True)
        # 刪掉上學期的政治學 → 下學期灌檔也一併移除
        page.locator("#term-1 li.entry[data-id='000211011'] [data-act=entry-del]").click()
        check("刪除上學期全學年課程時，下學期灌檔一併移除", page.locator("#term-2 li.entry[data-id='000211012']").count() == 0)

        # 缺少畢業規則：其他系／年度仍可查課與排課
        page.select_option("#p-entry", "110")
        cov = page.locator("#rule-coverage").inner_text()
        check("缺少畢業規則時顯示可驗證範圍", "尚無可核對的畢業規則" in cov)
        page.select_option("#p-entry", "112")
        check("部分規則顯示", "部分規則" in page.locator("#rule-coverage").inner_text())
        page.select_option("#p-dept", "101")
        page.select_option("#p-year", "114")
        page.fill("#q-text", "")
        page.select_option("#q-unit", "101")
        page.select_option("#q-sem", label="114 學年上學期（規劃中，可加入上學期）")
        page.click("#search-form button[type=submit]")
        page.locator("#search-table [data-act=add]").first.click()
        check("無規則系所仍可加課", page.locator("#term-1 li.entry[data-id]").count() >= 1)

        # 分派、備註擋修、大學英文教師（風管 113 入學、114 學年）
        page.select_option("#p-dept", "308")
        page.select_option("#p-entry", "113")
        page.select_option("#p-grade", "2")
        page.click("#btn-clear-plan")
        page.select_option("#q-sem", label="114 學年上學期（規劃中，可加入上學期）")
        page.select_option("#q-unit", "")
        page.fill("#q-text", "統計學（一）")
        page.click("#search-form button[type=submit]")
        page.locator("#search-table tr:has(td:text-is('000359051')) [data-act=add]").click()
        stat2 = page.locator("#term-2 li.entry[data-id='000360051']")
        check("分派：加入楊素芬的統計學（一），下學期自動放入她的統計學（二）",
              stat2.count() == 1 and "楊素芬" in stat2.inner_text() and "分派" in stat2.inner_text())
        page.fill("#q-text", "中級會計學（一）")
        page.click("#search-form button[type=submit]")
        row = page.locator("#search-table tr", has_text="中級會計學（一）").first.inner_text()
        check("查課標示備註擋修（沒修過初會）", "擋修" in row and "初級會計學" in row, row[:80])
        page.select_option("#p-grade", "1")
        page.click("#btn-clear-records")  # 範例紀錄已有大學英文（再排屬重複修習），改用新生的空白紀錄
        page.click("#btn-clear-plan")
        page.click("#btn-auto")
        eng = page.locator("#term-1 li.entry", has_text="大學英文")
        eng_text = eng.first.inner_text() if eng.count() else ""
        check("大學英文由學校分班：不顯示教師姓名", eng.count() == 1 and "教師由學校分配" in eng_text, eng_text[:80])
        with page.expect_download() as dl:
            page.click("#btn-txt")
        p = OUT / "english.txt"
        dl.value.save_as(str(p))
        eng_line = next((l for l in p.read_text(encoding="utf-8").splitlines() if l.startswith("- 大學英文")), "")
        check("匯出 TXT 的大學英文也不寫教師", "教師由學校分配" in eng_line and "班次由學校分配" in eng_line, eng_line)

        check("頁面沒有 JavaScript 錯誤", not errors, "; ".join(errors))
        browser.close()
    web.shutdown()
    ai.shutdown()
    failed = [n for n, ok in results if not ok]
    print(f"\n{len(results) - len(failed)}/{len(results)} 項通過")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
