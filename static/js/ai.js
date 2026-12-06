/* 前端與 Python AI API 的溝通（金鑰只在後端） */
(function (root) {
  async function status() {
    try {
      const r = await fetch('/api/ai/status');
      return await r.json();
    } catch (e) {
      return { configured: false, missing: [], error: '無法連線到本機 Python 服務' };
    }
  }

  /** 回傳 {ok:true,result} 或 {ok:false,error:{code,message,retryable}} */
  async function followUp(payload) {
    let resp;
    try {
      resp = await fetch('/api/ai/follow-up', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } catch (e) {
      return { ok: false, error: { code: 'server_unreachable', message: '無法連線到本機 Python 服務，請確認 python app.py 仍在執行。', retryable: true } };
    }
    try {
      const data = await resp.json();
      if (data && typeof data.ok === 'boolean') return data;
    } catch (e) { /* 落到下方 */ }
    return { ok: false, error: { code: 'bad_response', message: `伺服器回應格式錯誤（HTTP ${resp.status}）。`, retryable: true } };
  }

  async function call(url, opts) {
    try {
      const r = await fetch(url, opts);
      return await r.json();
    } catch (e) {
      return { ok: false, error: { code: 'server_unreachable', message: '無法連線到本機 Python 服務。' } };
    }
  }
  const saveConfig = (cfg) => call('/api/ai/config', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cfg),
  });
  const models = () => call('/api/ai/models');
  /** 請 AI 依學生的需求替多個排課方案排序：{ok, result:{ranking:[{option, reason}], comment}} */
  const rank = (payload) => call('/api/ai/rank', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });

  root.AI = { status, followUp, saveConfig, models, rank };
})(window);
