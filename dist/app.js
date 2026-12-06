(() => {
  const $ = selector => document.querySelector(selector);
  const manager = $('#managerPanel');
  const locked = $('#lockedPanel');
  const statusDot = $('#statusDot');
  const statusText = $('#statusText');
  const message = $('#message');
  const lockMessage = $('#lockMessage');
  const clientUrl = `${location.origin}/v1`;
  $('#clientUrl').textContent = clientUrl;
  $('#codeUrl').textContent = clientUrl;
  let keys = [];
  let clientApiKey = '';
  let authMode = 'signin';
  let authConfig = { passwordEnabled: true, githubEnabled: false, googleEnabled: false, pinEnabled: true };
  let busy = false;

  const AUTH_ERROR_MESSAGES = {
    cancelled: 'Sign-in was cancelled.',
    invalid_state: 'Sign-in expired. Please try again.',
    token_exchange_failed: 'Could not complete sign-in. Please try again.',
    profile_failed: 'Could not read your account profile. Please try again.',
    unverified_email: 'A verified email address is required.',
    not_allowed: 'This account is not on the allowlist for this gateway.',
    not_configured: 'This sign-in provider is not configured on this server.',
    session_failed: 'Could not start your session. Please try again.',
  };

  if (location.hash.includes('manage=')) {
    history.replaceState(null, '', location.pathname + location.search);
  }
  const initialParams = new URLSearchParams(location.search);
  const initialAuthError = initialParams.get('auth_error');
  if (initialAuthError) {
    initialParams.delete('auth_error');
    const cleanQuery = initialParams.toString();
    history.replaceState(null, '', location.pathname + (cleanQuery ? `?${cleanQuery}` : ''));
  }

  function status(connected) {
    statusDot.classList.toggle('good', connected);
    statusText.textContent = connected ? 'Connected' : 'Signed out';
  }
  function say(text, kind = '') { message.textContent = text; message.className = `message ${kind}`; }
  function sayLock(text, kind = '') { lockMessage.textContent = text; lockMessage.className = `message ${kind}`; }
  function escapeHTML(value) {
    return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  }
  function surfaceButton(label, tone = 'light', extraClass = '', attributes = '') {
    const text = escapeHTML(label);
    const kind = tone === 'dark' ? 'cta' : 'sound';
    const classes = `surface-button surface-button--${tone}${extraClass ? ` ${extraClass}` : ''}`;
    const copy = `<span class="surface-button__label ink-par"><span class="ir"><span class="ir-a">${text}</span><span class="ir-b" aria-hidden="true">${text}</span></span></span>`;
    return `<button type="button" class="${classes}" data-surface-button data-ink-kind="${kind}" ${attributes}>${copy}<span class="ink" aria-hidden="true">${copy}</span></button>`;
  }
  function setButtonLabel(button, label) {
    if (!button) return;
    button.querySelectorAll('.ir-a, .ir-b').forEach(node => { node.textContent = label; });
  }
  function setAuthMode(mode) {
    authMode = mode === 'signup' ? 'signup' : 'signin';
    const isSignup = authMode === 'signup';
    $('#tabSignIn').classList.toggle('is-active', !isSignup);
    $('#tabSignUp').classList.toggle('is-active', isSignup);
    $('#tabSignIn').setAttribute('aria-selected', String(!isSignup));
    $('#tabSignUp').setAttribute('aria-selected', String(isSignup));
    $('#loginHeading').textContent = isSignup ? 'Create account' : 'Sign in';
    $('#authPassword').autocomplete = isSignup ? 'new-password' : 'current-password';
    $('#authPassword').placeholder = isSignup ? 'Create a password (8+ chars)' : 'Enter your password';
    setButtonLabel($('#emailAuthSubmit'), isSignup ? 'Create account' : 'Sign in');
    sayLock('');
  }
  function applyAuthConfig() {
    const hasOAuth = authConfig.githubEnabled || authConfig.googleEnabled;
    $('#oauthWrap').hidden = !hasOAuth;
    $('#githubLoginBtn').hidden = !authConfig.githubEnabled;
    $('#googleLoginBtn').hidden = !authConfig.googleEnabled;
    $('#oauthDivider').hidden = !(hasOAuth && authConfig.passwordEnabled);
    $('#passwordAuthWrap').hidden = !authConfig.passwordEnabled;
    $('#passwordOnlyCopy').hidden = hasOAuth;

    if (authConfig.passwordEnabled || hasOAuth) {
      $('#pinToggleWrap').hidden = !authConfig.pinEnabled;
      $('#pinLoginWrap').hidden = true;
      setAuthMode(authMode);
    } else {
      $('#pinToggleWrap').hidden = true;
      $('#pinLoginWrap').hidden = !authConfig.pinEnabled;
      $('#loginHeading').textContent = 'Sign in with PIN';
      $('#loginBadge').textContent = 'SESSION COOKIE';
    }
  }
  function applyClientKey(value, { canRotate = false, source = 'env' } = {}) {
    clientApiKey = typeof value === 'string' && value.length >= 32 ? value : '';
    const field = $('#clientApiKey');
    const configured = Boolean(clientApiKey);
    field.value = clientApiKey;
    field.type = 'password';
    field.placeholder = configured ? '' : 'Gateway API key is not configured';
    $('#clientKeyStatus').textContent = configured ? 'CONFIGURED' : 'NOT CONFIGURED';
    $('#toggleClientKey').disabled = !configured;
    $('#copyClientKey').disabled = !configured;
    $('#rotateClientKey').hidden = !canRotate;
    $('#rotateClientKey').disabled = !canRotate;
    $('#toggleClientKey').setAttribute('aria-pressed', 'false');
    setButtonLabel($('#toggleClientKey'), 'Show');
    setButtonLabel($('#copyClientKey'), 'Copy key');
    $('#clientKeyNote').textContent = source === 'tenant'
      ? 'Personal gateway key for your isolated workspace. Regenerate anytime to revoke the previous key.'
      : 'Loaded from your Worker secret after authentication. The public client page never receives this value.';
  }
  function applyUser(user) {
    const badge = $('#userBadge');
    if (user?.email) {
      badge.textContent = user.email;
      badge.hidden = false;
    } else {
      badge.textContent = '';
      badge.hidden = true;
    }
  }
  async function api(path, options = {}) {
    const headers = new Headers(options.headers || {});
    if (options.body) headers.set('Content-Type', 'application/json');
    const response = await fetch(path, { ...options, headers, cache: 'no-store', credentials: 'same-origin' });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const err = new Error(payload?.error?.message || `Request failed (${response.status})`);
      err.status = response.status;
      throw err;
    }
    return payload;
  }
  function renderKeys() {
    $('#keyCount').textContent = `${keys.length} key${keys.length === 1 ? '' : 's'}`;
    const root = $('#keys');
    if (!keys.length) { root.innerHTML = '<div class="empty">No keys yet — add one or more Google AI Studio keys below</div>'; return; }
    root.innerHTML = keys.map((key, index) => {
      const id = escapeHTML(key.id);
      const isQuarantined = key.status === 'quarantined';
      const isCooldown = key.status === 'cooldown';
      const stateLabel = isQuarantined ? 'Quarantined' : isCooldown ? 'Cooldown' : 'Ready';
      const stateClass = isQuarantined ? 'quarantined' : isCooldown ? 'cooldown' : '';
      const meta = isQuarantined
        ? `Quarantined (${escapeHTML(key.quarantineReason || 'auth_invalid')})`
        : isCooldown && key.cooldownModels > 0
          ? `Encrypted · ${key.cooldownModels} model${key.cooldownModels === 1 ? '' : 's'} cooling down`
          : key.configured ? 'Encrypted' : 'Not configured';
      const resetBtn = (isQuarantined || isCooldown)
        ? surfaceButton('Reset', 'light', 'surface-button--compact', `data-reset="${id}"`)
        : '';
      return `<div class="key-row" data-id="${id}"><div><div class="key-name">Key ${index + 1}</div><div class="key-meta">${meta}</div></div><div class="key-actions"><span class="key-status ${stateClass}">${stateLabel}</span>${resetBtn}${surfaceButton('Remove', 'light', 'surface-button--compact remove', `data-remove="${id}"`)}</div></div>`;
    }).join('');
  }
  function showLocked(notice = '', kind = '') {
    applyClientKey('');
    applyUser(null);
    keys = [];
    manager.hidden = true;
    locked.hidden = false;
    status(false);
    say('');
    sayLock(notice, kind);
  }
  async function loadAuthConfig() {
    try {
      const cfg = await api('/auth/config');
      authConfig = {
        passwordEnabled: cfg.passwordEnabled !== false,
        githubEnabled: Boolean(cfg.githubEnabled),
        googleEnabled: Boolean(cfg.googleEnabled),
        pinEnabled: Boolean(cfg.pinEnabled),
      };
    } catch {
      authConfig = { passwordEnabled: true, githubEnabled: false, googleEnabled: false, pinEnabled: true };
    }
    applyAuthConfig();
  }
  async function load({ silentAuthError = false, initialNotice = '' } = {}) {
    try {
      const data = await api('/admin/settings');
      $('#baseUrl').value = data.baseUrl;
      applyClientKey(data.clientApiKey, {
        canRotate: Boolean(data.canRotateClientKey),
        source: data.clientApiKeySource || 'env',
      });
      applyUser(data.user || null);
      keys = data.keys || [];
      renderKeys();
      manager.hidden = false;
      locked.hidden = true;
      sayLock('');
      status(true);
    } catch (error) {
      if (initialNotice) {
        showLocked(initialNotice, 'error');
      } else {
        showLocked(
          silentAuthError && error.status === 401 ? '' : error.message,
          silentAuthError && error.status === 401 ? '' : 'error',
        );
      }
    }
  }

  $('#tabSignIn').addEventListener('click', () => setAuthMode('signin'));
  $('#tabSignUp').addEventListener('click', () => setAuthMode('signup'));

  $('#emailAuthForm').addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    const emailInput = $('#authEmail');
    const passInput = $('#authPassword');
    const email = emailInput.value.trim();
    const password = passInput.value;
    if (!email || !password) {
      sayLock('Enter your email and password.', 'error');
      return;
    }
    busy = true;
    $('#emailAuthSubmit').disabled = true;
    const endpoint = authMode === 'signup' ? '/auth/signup' : '/auth/login';
    sayLock(authMode === 'signup' ? 'Creating account…' : 'Signing in…');
    try {
      await api(endpoint, { method: 'POST', body: JSON.stringify({ email, password }) });
      passInput.value = '';
      await load();
    } catch (error) {
      passInput.value = '';
      passInput.focus();
      sayLock(error.message, 'error');
    } finally {
      busy = false;
      $('#emailAuthSubmit').disabled = false;
    }
  });

  $('#togglePinLogin').addEventListener('click', () => {
    const pinWrap = $('#pinLoginWrap');
    const opening = pinWrap.hidden;
    pinWrap.hidden = !opening;
    $('#togglePinLogin').textContent = opening ? 'Hide owner PIN' : 'Use owner PIN instead';
    if (opening) $('#adminPin').focus();
  });

  $('#loginForm').addEventListener('submit', async event => {
    event.preventDefault();
    if (busy) return;
    const input = $('#adminPin');
    const pin = input.value.trim();
    if (!pin) { sayLock('Enter your owner PIN.', 'error'); return; }
    busy = true;
    $('#unlockBtn').disabled = true;
    sayLock('Signing in…');
    try {
      await api('/admin/login', { method: 'POST', body: JSON.stringify({ pin }) });
      input.value = '';
      await load();
    } catch (error) {
      input.value = '';
      input.focus();
      sayLock(error.message, 'error');
    } finally {
      busy = false;
      $('#unlockBtn').disabled = false;
    }
  });

  $('#logoutBtn').addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    $('#logoutBtn').disabled = true;
    try {
      await api('/admin/logout', { method: 'POST' });
    } catch {}
    finally {
      busy = false;
      $('#logoutBtn').disabled = false;
      showLocked('Signed out.', 'success');
    }
  });

  $('#toggleClientKey').addEventListener('click', () => {
    if (!clientApiKey) return;
    const field = $('#clientApiKey');
    const revealed = field.type === 'password';
    field.type = revealed ? 'text' : 'password';
    $('#toggleClientKey').setAttribute('aria-pressed', String(revealed));
    setButtonLabel($('#toggleClientKey'), revealed ? 'Hide' : 'Show');
  });
  $('#rotateClientKey').addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    $('#rotateClientKey').disabled = true;
    say('Regenerating gateway key…');
    try {
      const result = await api('/admin/gateway-key/rotate', { method: 'POST' });
      applyClientKey(result.clientApiKey, { canRotate: true, source: 'tenant' });
      say('New gateway key generated. Your previous key is now revoked.', 'success');
    } catch (error) {
      if (error.status === 401) showLocked('Session expired. Sign in again.', 'error');
      else say(error.message, 'error');
    } finally {
      busy = false;
      $('#rotateClientKey').disabled = false;
    }
  });
  $('#copyClientKey').addEventListener('click', async () => {
    if (!clientApiKey) return;
    const button = $('#copyClientKey');
    try {
      await navigator.clipboard.writeText(clientApiKey);
      setButtonLabel(button, 'Copied');
      say('Shade client API key copied.', 'success');
      setTimeout(() => setButtonLabel(button, 'Copy key'), 1300);
    } catch {
      say('Clipboard access is unavailable. Reveal the key and copy it manually.', 'error');
    }
  });
  $('#saveBase').addEventListener('click', async () => {
    if (busy) return;
    busy = true; $('#saveBase').disabled = true; say('Saving…');
    try {
      const result = await api('/admin/settings', { method: 'PUT', body: JSON.stringify({ baseUrl: $('#baseUrl').value.trim() }) });
      $('#baseUrl').value = result.baseUrl;
      say('Saved.', 'success');
    } catch (error) {
      if (error.status === 401) showLocked('Session expired. Sign in again.', 'error');
      else say(error.message, 'error');
    } finally { busy = false; $('#saveBase').disabled = false; }
  });
  $('#addKey').addEventListener('click', async () => {
    if (busy) return;
    const field = $('#newKey'); const apiKey = field.value.trim();
    if (!apiKey) { say('Enter an API key.', 'error'); return; }
    busy = true; $('#addKey').disabled = true; say('Adding key…');
    try {
      await api('/admin/keys', { method: 'POST', body: JSON.stringify({ apiKey }) });
      field.value = ''; await load(); say('Key added.', 'success');
    } catch (error) {
      if (error.status === 401) showLocked('Session expired. Sign in again.', 'error');
      else say(error.message, 'error');
    } finally { busy = false; $('#addKey').disabled = false; }
  });
  $('#keys').addEventListener('click', async event => {
    const resetBtn = event.target.closest('[data-reset]');
    if (resetBtn && !busy) {
      busy = true; resetBtn.disabled = true; say('Resetting key…');
      try {
        await api(`/admin/keys/${encodeURIComponent(resetBtn.dataset.reset)}/reset`, { method: 'POST' });
        await load(); say('Key restored to ready.', 'success');
      } catch (error) {
        if (error.status === 401) showLocked('Session expired. Sign in again.', 'error');
        else say(error.message, 'error');
      } finally { busy = false; }
      return;
    }
    const removeBtn = event.target.closest('[data-remove]');
    if (!removeBtn || busy) return;
    busy = true; removeBtn.disabled = true; say('Removing…');
    try {
      await api(`/admin/keys/${encodeURIComponent(removeBtn.dataset.remove)}`, { method: 'DELETE' });
      await load(); say('Key removed.', 'success');
    } catch (error) {
      if (error.status === 401) showLocked('Session expired. Sign in again.', 'error');
      else say(error.message, 'error');
    } finally { busy = false; }
  });
  $('#copyUrl').addEventListener('click', async () => {
    const button = $('#copyUrl');
    try {
      await navigator.clipboard.writeText(clientUrl);
      setButtonLabel(button, 'Copied');
      setTimeout(() => setButtonLabel(button, 'Copy'), 1300);
    } catch { setButtonLabel(button, 'Select URL'); }
  });

  (async () => {
    await loadAuthConfig();
    const notice = initialAuthError ? (AUTH_ERROR_MESSAGES[initialAuthError] || 'Sign-in failed. Please try again.') : '';
    await load({ silentAuthError: true, initialNotice: notice });
  })();
})();
