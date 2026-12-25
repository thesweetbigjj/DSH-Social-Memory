/**
 * DSH-Social-Memory 独立记忆控制台核心垫片 + 夜间 Sleep 模型切换器 (public-memory/core-shim.js)
 */

(function () {
  const BASE = (function () {
    if (typeof window.__FISH_MEMORY_BASE__ === 'string' && window.__FISH_MEMORY_BASE__) {
      return window.__FISH_MEMORY_BASE__.replace(/\/+$/, '');
    }
    if (window.location && String(window.location.pathname || '').startsWith('/api/tide-memory-ui')) {
      return '/api/tide-memory-ui';
    }
    return '';
  })();
  window.__FISH_MEMORY_BASE__ = BASE;

  function withBase(u) {
    const s = String(u || '');
    if (!BASE) return s;
    if (s.startsWith(BASE + '/')) return s;
    if (s.startsWith('/api/') || s.startsWith('/memory-assets/')) return BASE + s;
    return s;
  }
  window.__fishMemUrl = withBase;

  if (BASE && typeof window.fetch === 'function') {
    const origFetch = window.fetch.bind(window);
    window.fetch = function (input, init) {
      if (typeof input === 'string') return origFetch(withBase(input), init);
      return origFetch(input, init);
    };
  }

  function resolveToken() {
    try {
      const sp = new URLSearchParams(window.location.search);
      const fromUrl = sp.get('token');
      if (fromUrl) {
        try { sessionStorage.setItem('fish-memory-token', fromUrl); } catch {}
        return fromUrl;
      }
      if (window.__FISH_MEMORY_TOKEN__) return String(window.__FISH_MEMORY_TOKEN__);
      return sessionStorage.getItem('fish-memory-token') || '';
    } catch {
      return window.__FISH_MEMORY_TOKEN__ || '';
    }
  }

  window.esc = function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[c]));
  };

  window.showConsoleToast = function showConsoleToast(message, isError = false) {
    const box = document.getElementById('consoleToastBox');
    if (!box) return;
    const item = document.createElement('div');
    item.className = 'console-toast-item' + (isError ? ' is-error' : '');
    item.textContent = String(message || '');
    box.appendChild(item);
    setTimeout(() => {
      item.style.opacity = '0';
      item.style.transform = 'translateY(8px)';
      setTimeout(() => item.remove(), 260);
    }, isError ? 4200 : 2600);
  };

  window.uiConfirm = async function uiConfirm(msg) {
    return window.confirm(String(msg || '确认执行该操作？'));
  };

  window.uiPrompt = async function uiPrompt(msg, def = '') {
    return window.prompt(String(msg || ''), String(def || ''));
  };

  window.uiAlert = async function uiAlert(msg) {
    window.alert(String(msg || ''));
  };

  window.fmtAgoMs = function fmtAgoMs(ms) {
    const n = Number(ms) || 0;
    if (!n) return '—';
    const diff = Math.max(0, Date.now() - n);
    if (diff < 60_000) return '刚刚';
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
    return `${Math.floor(diff / 86_400_000)} 天前`;
  };

  window.api = async function api(path, method = 'GET', body = undefined) {
    const token = resolveToken();
    const headers = {};
    if (token) headers['x-console-token'] = token;
    const opts = { method: method || 'GET', headers };
    if (opts.method !== 'GET' && opts.method !== 'HEAD') {
      headers['content-type'] = 'application/json';
      opts.body = JSON.stringify(body && typeof body === 'object' ? body : {});
    }
    try {
      const res = await fetch(withBase(path), opts);
      const txt = await res.text();
      let data = null;
      try { data = txt ? JSON.parse(txt) : { ok: res.ok }; } catch { data = { ok: false, error: txt.slice(0, 160) }; }
      if (!res.ok && data && typeof data === 'object' && data.ok === undefined) {
        data.ok = false;
      }
      return data;
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  };

  // 主题切换与桥接主页链接补 token
  window.addEventListener('DOMContentLoaded', () => {
    const token = resolveToken();
    const bridgeLink = document.getElementById('fishOpenBridgeLink');
    if (bridgeLink && token) {
      bridgeLink.href = `/?token=${encodeURIComponent(token)}`;
    }
    const themeBtn = document.getElementById('fishThemeToggleBtn');
    themeBtn?.addEventListener('click', () => {
      const root = document.documentElement;
      const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
      root.dataset.theme = next;
      root.style.colorScheme = next;
      delete root.dataset.themeVariant;
      try { localStorage.setItem('fish-memory-theme', next); } catch {}
    });
  });

  // ── 夜间 Sleep 模型切换栏逻辑 ──
  window.initSleepModelBar = async function initSleepModelBar() {
    const sel = document.getElementById('sleepModelSelect');
    const autoChk = document.getElementById('sleepModelAutoCheck');
    const timeInput = document.getElementById('sleepNightlyTime');
    const saveBtn = document.getElementById('sleepModelSaveBtn');
    const testBtn = document.getElementById('sleepModelTestBtn');
    const statusEl = document.getElementById('sleepModelStatusText');
    if (!sel) return;

    function parseSelectedPair() {
      const raw = String(sel.value || '');
      const idx = raw.indexOf('/');
      if (idx <= 0) return { provider: '', model: '' };
      return { provider: raw.slice(0, idx), model: raw.slice(idx + 1) };
    }

    function parseNightlyTime() {
      const m = /^(\d{2}):(\d{2})$/.exec(String(timeInput?.value || '03:30'));
      return m ? { nightlyHour: Number(m[1]), nightlyMinute: Number(m[2]) } : { nightlyHour: 3, nightlyMinute: 30 };
    }

    async function loadSleepModels() {
      const r = await window.api('/api/memory-v2/sleep-model');
      if (!r || !r.ok) {
        sel.innerHTML = '<option value="">加载模型列表失败</option>';
        if (statusEl) statusEl.textContent = r?.error || '无法读取模型配置';
        return;
      }
      const cfg = r.config || {};
      const currentKey = `${cfg.provider || ''}/${cfg.model || ''}`;
      const providers = Array.isArray(r.providers) ? r.providers : [];
      const groupsHtml = providers.map((p) => {
        const badge = p.transport === 'direct' ? '直连' : 'DSH 托管';
        const opts = (p.models || []).map((m) => {
          const val = `${p.provider}/${m.id}`;
          const label = m.name && m.name !== m.id ? `${m.id} (${m.name})` : m.id;
          return `<option value="${window.esc(val)}">${window.esc(label)}</option>`;
        }).join('');
        return `<optgroup label="${window.esc(p.provider)} · ${badge}">${opts}</optgroup>`;
      }).join('');
      sel.innerHTML = groupsHtml || '<option value="">暂无可用模型</option>';
      if (currentKey && Array.from(sel.options).some((o) => o.value === currentKey)) {
        sel.value = currentKey;
      } else if (cfg.provider && cfg.model) {
        const opt = document.createElement('option');
        opt.value = currentKey;
        opt.textContent = `${cfg.provider} / ${cfg.model} (当前)`;
        sel.prepend(opt);
        sel.value = currentKey;
      }
      if (autoChk) autoChk.checked = cfg.autoNightlyEnabled !== false;
      if (timeInput) {
        const hh = String(cfg.nightlyHour ?? 3).padStart(2, '0');
        const mm = String(cfg.nightlyMinute ?? 30).padStart(2, '0');
        timeInput.value = `${hh}:${mm}`;
      }
      if (statusEl) {
        statusEl.textContent = `当前：${cfg.provider}/${cfg.model}`;
      }
    }

    saveBtn?.addEventListener('click', async () => {
      const { provider, model } = parseSelectedPair();
      if (!provider || !model) {
        window.showConsoleToast('请先选择一个有效的 Sleep 整理模型', true);
        return;
      }
      const { nightlyHour, nightlyMinute } = parseNightlyTime();
      saveBtn.disabled = true;
      try {
        const r = await window.api('/api/memory-v2/sleep-model', 'POST', {
          enabled: true,
          provider,
          model,
          autoNightlyEnabled: autoChk ? autoChk.checked : true,
          nightlyHour,
          nightlyMinute,
        });
        if (r?.ok) {
          if (statusEl) statusEl.textContent = `已保存：${provider}/${model}`;
          window.showConsoleToast(`已切换夜间 Sleep 整理模型为 ${provider}/${model}`);
        } else {
          window.showConsoleToast(r?.error || '保存模型失败', true);
        }
      } finally {
        saveBtn.disabled = false;
      }
    });

    testBtn?.addEventListener('click', async () => {
      const { provider, model } = parseSelectedPair();
      if (!provider || !model) return;
      testBtn.disabled = true;
      if (statusEl) statusEl.textContent = `正在测试 ${provider}/${model}…`;
      try {
        const r = await window.api('/api/memory-v2/sleep-model/test', 'POST', { provider, model });
        if (r?.ok) {
          const msg = `连通成功 (${r.latencyMs}ms)`;
          if (statusEl) statusEl.textContent = `✓ ${msg}`;
          window.showConsoleToast(`${provider}/${model} ${msg}`);
        } else {
          const msg = r?.error || '连通失败';
          if (statusEl) statusEl.textContent = `✗ ${msg}`;
          window.showConsoleToast(`测速失败：${msg}`, true);
        }
      } finally {
        testBtn.disabled = false;
      }
    });

    await loadSleepModels();
  };
})();
