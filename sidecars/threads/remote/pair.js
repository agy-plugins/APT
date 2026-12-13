/**
 * APT Remote Pairing Client Script (/ _r / pair.js).
 * Strict zero-inline-script CSP compliant.
 * Immediately strips #p= fragment from location bar via history.replaceState before network calls.
 */
(function initAptRemotePairPage() {
  'use strict';

  let activeMode = 'token'; // 'token' | 'code'
  let capturedPairToken = '';
  let submitting = false;

  const rawHash = String(window.location.hash || '');
  // Immediately scrub #p= from browser history & address bar BEFORE parsing or decoding.
  if (rawHash && window.history && typeof window.history.replaceState === 'function') {
    try {
      window.history.replaceState(null, '', '/_r/pair');
    } catch {
      // ignore replaceState failure
    }
  }

  function resolvePairTheme() {
    try {
      const saved = String(window.localStorage.getItem('apt_remote_shell_theme') || '').toLowerCase();
      if (saved === 'light' || saved === 'dark') return saved;
    } catch {
      // ignore storage failure
    }
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
  }

  let currentTheme = resolvePairTheme();

  function applyPairTheme(mode, persist) {
    currentTheme = mode === 'light' ? 'light' : 'dark';
    const root = document.documentElement;
    root.dataset.theme = currentTheme;
    root.classList.toggle('dark', currentTheme === 'dark');
    if (persist) {
      try {
        window.localStorage.setItem('apt_remote_shell_theme', currentTheme);
      } catch {
        // ignore storage failure
      }
    }
  }

  applyPairTheme(currentTheme, false);

  function extractTokenFromHash(hashInput) {
    const raw = String(hashInput || '');
    if (!raw) return '';
    const trimmed = raw.startsWith('#') ? raw.slice(1) : raw;
    if (!trimmed) return '';
    try {
      const params = new URLSearchParams(trimmed);
      const byP = String(params.get('p') || '').trim();
      if (byP) return byP;
      const byPairToken = String(params.get('pairToken') || '').trim();
      if (byPairToken) return byPairToken;
    } catch {
      // fallback decode below
    }
    if (trimmed.startsWith('p=')) {
      try {
        return decodeURIComponent(trimmed.slice(2)).trim();
      } catch {
        return '';
      }
    }
    return '';
  }

  capturedPairToken = extractTokenFromHash(rawHash);

  function suggestDeviceName() {
    const ua = String(navigator.userAgent || '');
    let browser = 'Browser';
    if (/Edg\//i.test(ua)) browser = 'Edge';
    else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) browser = 'Chrome';
    else if (/Firefox\//i.test(ua)) browser = 'Firefox';
    else if (/Safari\//i.test(ua) && !/Chrome/i.test(ua)) browser = 'Safari';

    let os = 'Web';
    if (/iPhone|iPad|iPod/i.test(ua)) os = 'iOS';
    else if (/Android/i.test(ua)) os = 'Android';
    else if (/Macintosh|Mac OS X/i.test(ua)) os = 'macOS';
    else if (/Windows/i.test(ua)) os = 'Windows';
    else if (/Linux/i.test(ua)) os = 'Linux';
    return `${os} ${browser}`;
  }

  const els = {
    themeBtn: document.getElementById('pair-theme-btn'),
    tabToken: document.getElementById('tab-pair-token'),
    tabCode: document.getElementById('tab-pair-code'),
    tokenPanel: document.getElementById('pair-token-panel'),
    codePanel: document.getElementById('pair-code-panel'),
    tokenStatus: document.getElementById('pair-token-status'),
    manualTokenRow: document.getElementById('pair-manual-token-row'),
    tokenInput: document.getElementById('pair-token-input'),
    shortCodeInput: document.getElementById('pair-short-code'),
    deviceNameInput: document.getElementById('pair-device-name'),
    errorBox: document.getElementById('pair-error'),
    submitBtn: document.getElementById('pair-submit-btn'),
    form: document.getElementById('pair-form'),
  };

  if (els.deviceNameInput && !els.deviceNameInput.value) {
    els.deviceNameInput.value = suggestDeviceName();
  }

  function setError(message) {
    if (!els.errorBox) return;
    const msg = String(message || '').trim();
    els.errorBox.textContent = msg;
    els.errorBox.hidden = !msg;
  }

  function renderTokenCaptureState() {
    if (!els.tokenStatus || !els.manualTokenRow) return;
    if (capturedPairToken) {
      els.tokenStatus.textContent = '已从一次性配对链接捕获凭证（已自动清理地址栏历史记录）。确认设备名称后即可连接。';
      els.tokenStatus.classList.add('is-ok');
      els.manualTokenRow.hidden = true;
    } else {
      els.tokenStatus.textContent = '未检测到 URL 配对链接参数（#p=）。请重新扫描配对二维码，或切换至「8 位短码手输」。';
      els.tokenStatus.classList.remove('is-ok');
      els.manualTokenRow.hidden = false;
    }
  }

  function setMode(nextMode) {
    activeMode = nextMode === 'code' ? 'code' : 'token';
    setError('');
    if (els.themeBtn) {
    els.themeBtn.addEventListener('click', () => {
      applyPairTheme(currentTheme === 'dark' ? 'light' : 'dark', true);
    });
  }
  if (els.tabToken) {
      const isTok = activeMode === 'token';
      els.tabToken.classList.toggle('is-active', isTok);
      els.tabToken.setAttribute('aria-selected', String(isTok));
    }
    if (els.tabCode) {
      const isCode = activeMode === 'code';
      els.tabCode.classList.toggle('is-active', isCode);
      els.tabCode.setAttribute('aria-selected', String(isCode));
    }
    if (els.tokenPanel) els.tokenPanel.hidden = activeMode !== 'token';
    if (els.codePanel) els.codePanel.hidden = activeMode !== 'code';
    if (activeMode === 'code' && els.shortCodeInput) {
      els.shortCodeInput.focus();
    }
  }

  function mapErrorMessage(status, data) {
    const code = String((data && (data.code || data.errorCode)) || '').toLowerCase();
    if (code === 'short_code_locked') {
      return '8 位配对短码错误次数过多，已安全锁定。请在宿主机 APT 重新生成配对二维码。';
    }
    if (code === 'invalid_pair_token' || code === 'invalid_short_code') {
      return '配对凭证无效、已被使用或已过期（5 分钟有效期）。请在宿主机重新生成。';
    }
    if (status === 429 || code === 'rate_limited') {
      return '配对尝试过于频繁，请稍后再试。';
    }
    return String((data && data.error) || `配对失败（HTTP ${status}）`);
  }

  async function redeemPairing(options) {
    if (submitting) return;
    submitting = true;
    setError('');
    if (els.submitBtn) els.submitBtn.disabled = true;

    const deviceName = String(els.deviceNameInput ? els.deviceNameInput.value : '').trim() || suggestDeviceName();
    const payload = { deviceName };
    if (options.shortCode) {
      payload.shortCode = options.shortCode;
    } else {
      payload.pairToken = options.pairToken;
    }

    try {
      const res = await fetch('/_r/api/v1/auth/redeem', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-APT-Remote-Client': 'web',
        },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data || !data.ok) {
        setError(mapErrorMessage(res.status, data));
        return;
      }
      // Clear captured token from closure before navigation
      capturedPairToken = '';
      if (els.tokenInput) els.tokenInput.value = '';
      window.location.replace('/_r/shell');
    } catch (err) {
      setError(err && err.message ? `网络错误: ${err.message}` : '无法连接 APT 远程网关');
    } finally {
      submitting = false;
      if (els.submitBtn) els.submitBtn.disabled = false;
    }
  }

  if (els.themeBtn) {
    els.themeBtn.addEventListener('click', () => {
      applyPairTheme(currentTheme === 'dark' ? 'light' : 'dark', true);
    });
  }
  if (els.tabToken) {
    els.tabToken.addEventListener('click', () => setMode('token'));
  }
  if (els.tabCode) {
    els.tabCode.addEventListener('click', () => setMode('code'));
  }
  if (els.shortCodeInput) {
    els.shortCodeInput.addEventListener('input', () => {
      els.shortCodeInput.value = els.shortCodeInput.value.toUpperCase().replace(/[^0-9A-Z]/g, '');
    });
  }

  if (els.form) {
    els.form.addEventListener('submit', (event) => {
      event.preventDefault();
      if (activeMode === 'code') {
        const shortCode = String(els.shortCodeInput ? els.shortCodeInput.value : '')
          .trim()
          .toUpperCase()
          .replace(/[^0-9A-Z]/g, '');
        if (shortCode.length !== 8) {
          setError('请输入完整的 8 位一次性配对短码。');
          return;
        }
        void redeemPairing({ shortCode });
        return;
      }

      const token = capturedPairToken || String(els.tokenInput ? els.tokenInput.value : '').trim();
      if (!token) {
        setError('缺少一次性配对令牌，请扫码打开或切换为「8 位短码手输」。');
        return;
      }
      void redeemPairing({ pairToken: token });
    });
  }

  renderTokenCaptureState();
  setMode('token');
})();
