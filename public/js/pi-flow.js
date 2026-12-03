import { getCsrfToken } from '/js/csrf.js';

/**
 * Front end for the optional pi.flow login (BXI_USE_OIDC=true + BXI_USE_PI_FLOW=true).
 *
 * The server (routes/pi-flow.js) drives the PingOne Flow API, this script only renders the current
 * flow status using the <template> screens in src/partials/pi-flow-templates.hbs and posts the
 * user's input back. No tokens ever reach the browser.
 */
(() => {
  const POLL_INTERVAL_MS = 2000;

  const vertical = window.location.pathname.split('/')[1];
  const ctx = { flow: null };
  let pollTimer = null;
  let modal = null;

  const $ = (selector, root = document) => root.querySelector(selector);

  // ---------------------------------------------------------------------------------------------
  // API
  // ---------------------------------------------------------------------------------------------

  async function api(path, { method = 'GET', body } = {}) {
    const headers = { Accept: 'application/json' };
    if (method !== 'GET') {
      headers['Content-Type'] = 'application/json';
      headers['x-csrf-token'] = await getCsrfToken();
    }

    const response = await fetch(path, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'same-origin',
    });
    const json = await response.json().catch(() => ({}));

    if (!response.ok) {
      throw Object.assign(new Error(json.message || 'Something went wrong.'), {
        status: response.status,
        code: json.error,
        fieldErrors: json.fieldErrors,
      });
    }
    return json;
  }

  const step = (action, data = {}) =>
    api('/pi-flow/step', { method: 'POST', body: { action, data } });

  // ---------------------------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------------------------

  function template(name) {
    return $(`template[data-pi-screen="${name}"]`).content.cloneNode(true);
  }

  function setText(root, key, text) {
    root.querySelectorAll(`[data-pi-text="${key}"]`).forEach((el) => {
      el.textContent = text;
    });
  }

  function setMessage(root, field, text, isError = true) {
    const el = $(`[data-pi-error="${field}"]`, root);
    if (!el) return false;
    el.textContent = text;
    el.classList.toggle('text-danger', isError);
    el.classList.toggle('text-success', !isError);
    return true;
  }

  function clearMessages(root) {
    root.querySelectorAll('[data-pi-error]').forEach((el) => {
      el.textContent = '';
    });
  }

  function render(name, fill) {
    stopPolling();

    const root = document.createElement('div');
    root.appendChild(template(name));

    // Hide anything that depends on an action PingOne did not offer (e.g. no self-registration)
    root.querySelectorAll('[data-pi-hide-unless]').forEach((el) => {
      if (!ctx.flow?.actions?.includes(el.dataset.piHideUnless)) el.remove();
    });

    root.querySelectorAll('form[data-pi-submit]').forEach((form) => {
      form.addEventListener('submit', (event) => {
        event.preventDefault();
        submitForm(form, form.dataset.piSubmit);
      });
    });

    root.querySelectorAll('[data-pi-link]').forEach((link) => {
      link.addEventListener('click', () => handleLink(link, root));
    });

    fill?.(root);

    $('#modal-widgetbox').replaceChildren(root);
    $('input:not([type="hidden"])', root)?.focus();
  }

  function renderMessage(title, message, restartLabel = 'Start over') {
    render('message', (root) => {
      setText(root, 'title', title);
      setText(root, 'message', message);
      setText(root, 'restartLabel', restartLabel);
    });
  }

  function deviceLabel(device) {
    switch (device.type) {
      case 'EMAIL':
        return 'Email me a one-time passcode on:';
      case 'SMS':
      case 'VOICE':
        return 'Text me a one-time passcode on:';
      case 'MOBILE':
        return 'Send a notification to my mobile app';
      case 'TOTP':
        return 'Use my authenticator app';
      default:
        return `Use ${device.nickname || device.type || 'this device'}`;
    }
  }

  function screenForStatus(status) {
    switch (status) {
      case 'USERNAME_PASSWORD_REQUIRED':
      case 'PASSWORD_REQUIRED':
        return 'login';
      case 'RECOVERY_CODE_REQUIRED':
        return 'recovery';
      case 'OTP_REQUIRED':
        return 'otp';
      case 'VERIFICATION_REQUIRED':
      case 'VERIFICATION_CODE_REQUIRED':
        return 'verify';
      case 'DEVICE_SELECTION_REQUIRED':
        return 'devices';
      case 'PUSH_CONFIRMATION_REQUIRED':
        return 'push';
      case 'MUST_CHANGE_PASSWORD':
      case 'PASSWORD_EXPIRED':
        return 'change-password';
      case 'PROFILE_DATA_REQUIRED':
        return 'profile';
      default:
        return undefined;
    }
  }

  /** Renders a screen for the current flow, the screen decides what to show from ctx.flow */
  function showScreen(name) {
    const flow = ctx.flow;

    switch (name) {
      case 'otp':
        return render('otp', (root) => {
          const target = flow.device?.target;
          setText(
            root,
            'sentTo',
            target
              ? `We sent a one-time passcode to ${target}.`
              : 'We sent you a one-time passcode.'
          );
          // Resending is a device.select for the device we're already using
          if (!flow.device?.id) $('[data-pi-link="action:device.select"]', root)?.remove();
        });

      case 'devices':
        return render('devices', (root) => {
          const list = $('[data-pi-devices]', root);
          (flow.devices || []).forEach((device) => {
            const option = document.createElement('div');
            option.appendChild(template('device-option'));
            setText(option, 'label', deviceLabel(device));
            setText(option, 'target', device.target || '');
            $('button', option).addEventListener('click', async () => {
              try {
                handleResult(await step('device.select', { deviceId: device.id }));
              } catch (error) {
                setMessage(root, '_form', error.message);
              }
            });
            list.appendChild(option.firstElementChild);
          });
        });

      case 'push':
        render('push');
        return startPolling();

      case 'profile':
        return render('profile', (root) => {
          if (flow.promptText) setText(root, 'promptText', flow.promptText);
          const container = $('[data-pi-attributes]', root);
          (flow.attributes || []).forEach((attribute) => {
            const field = document.createElement('div');
            field.appendChild(template('profile-field'));
            setText(field, 'label', attribute.label + (attribute.required ? ' *' : ''));
            const input = $('input', field);
            input.name = attribute.name;
            input.required = attribute.required;
            $('[data-pi-error="field"]', field).dataset.piError = attribute.name;
            container.appendChild(field.firstElementChild);
          });
        });

      default:
        return render(name);
    }
  }

  function handleResult(result, fromAction) {
    if (result.status === 'COMPLETED') return onComplete();

    ctx.flow = result;
    const screen = screenForStatus(result.status);

    if (screen) return showScreen(screen);

    // Registration already created the account even if a later step (e.g. MFA) ended the flow
    if (result.status === 'FAILED' && fromAction === 'user.register') {
      return renderMessage(
        'Account created',
        `Your account was created, but sign-in could not be completed (${
          result.message || 'the flow failed'
        }). Please log in with your new username and password.`,
        'Log in'
      );
    }

    if (result.status === 'FAILED') {
      return renderMessage('Sign-in failed', result.message || 'The sign-in could not be completed.');
    }

    console.warn('[pi.flow] Unhandled flow status:', result.status, result);
    renderMessage(
      'Something unexpected happened',
      `The sign-in reached a step this demo can't show yet (${result.status}).`
    );
  }

  function onComplete() {
    render('loading', (root) => setText(root, 'message', 'Signing you in...'));

    if (vertical === 'generic') {
      window.location.reload();
    } else {
      window.location.assign(`/${vertical}/dashboard`);
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Interaction
  // ---------------------------------------------------------------------------------------------

  function setBusy(root, busy) {
    root.querySelectorAll('button, input').forEach((el) => {
      el.disabled = busy;
    });
  }

  function showApiError(root, error) {
    if (error.code === 'flow_expired') {
      return renderMessage('Session expired', error.message);
    }
    if (error.status === 503 || error.status === 502) {
      return renderMessage('Sign-in unavailable', error.message);
    }

    let placed = false;
    Object.entries(error.fieldErrors || {}).forEach(([field, text]) => {
      placed = setMessage(root, field, text) || placed;
    });
    if (!placed) setMessage(root, '_form', error.message);
  }

  async function submitForm(form, action) {
    clearMessages(form);
    const data = Object.fromEntries(new FormData(form));
    let valid = true;

    form.querySelectorAll('input[required]').forEach((input) => {
      if (!input.value.trim()) {
        setMessage(form, input.name, 'This field is required.');
        valid = false;
      }
    });

    form.querySelectorAll('input[data-pi-confirms]').forEach((input) => {
      if (input.value !== data[input.dataset.piConfirms]) {
        setMessage(form, input.name, 'The passwords do not match.');
        valid = false;
      }
      delete data[input.name];
    });

    if (!valid) return;

    setBusy(form, true);
    try {
      handleResult(await step(action, data), action);
    } catch (error) {
      setBusy(form, false);
      showApiError(form, error);
    }
  }

  async function handleLink(link, root) {
    const [type, value] = (link.dataset.piLink || '').split(':');

    if (link.dataset.piLink === 'restart') return start();
    if (type === 'screen') return showScreen(value);
    if (type !== 'action') return;

    clearMessages(root);
    link.disabled = true;
    try {
      const data = value === 'device.select' ? { deviceId: ctx.flow.device?.id } : {};
      const result = await step(value, data);

      // Resend-style actions leave the flow where it is, so just confirm instead of redrawing
      if (result.status === ctx.flow.status) {
        ctx.flow = result;
        link.disabled = false;
        setMessage(root, '_form', 'A new code has been sent.', false);
      } else {
        handleResult(result);
      }
    } catch (error) {
      link.disabled = false;
      showApiError(root, error);
    }
  }

  function stopPolling() {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  function startPolling() {
    let inFlight = false;
    pollTimer = setInterval(async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const result = await api('/pi-flow/state');
        if (result.status !== ctx.flow.status) handleResult(result);
      } catch (error) {
        stopPolling();
        showApiError($('#modal-widgetbox'), error);
      } finally {
        inFlight = false;
      }
    }, POLL_INTERVAL_MS);
  }

  // ---------------------------------------------------------------------------------------------
  // Entry points
  // ---------------------------------------------------------------------------------------------

  function openModal() {
    const modalEl = $('#dv-modal');
    if (!modal) {
      modal = bootstrap.Modal.getOrCreateInstance(modalEl);
      modalEl.addEventListener('hidden.bs.modal', stopPolling);
    }
    modal.show();
  }

  async function start(initialScreen) {
    openModal();
    render('loading');

    try {
      ctx.flow = await api('/pi-flow/start', { method: 'POST', body: {} });
      if (ctx.flow.status === 'COMPLETED') return onComplete();

      if (initialScreen === 'register' && ctx.flow.actions.includes('user.register')) {
        return showScreen('register');
      }
      handleResult(ctx.flow);
    } catch (error) {
      renderMessage('Sign-in unavailable', error.message);
    }
  }

  async function init() {
    const session = await api('/pi-flow/session').catch(() => ({}));
    const pathname = window.location.pathname.replace(/\/$/, '');

    if (pathname.endsWith('/dashboard')) {
      const logoutBtn = $('#oidc-logout');
      if (logoutBtn) {
        // Replace the default bxi.logout() handler, the server session needs to be ended instead
        logoutBtn.onclick = null;
        logoutBtn.addEventListener('click', async () => {
          await api('/pi-flow/logout', { method: 'POST', body: {} }).catch(() => {});
          window.location.assign(`/${vertical}`);
        });
      }

      // Like OIDC mode, stay on the dashboard even when not logged in
      if (session.authenticated) window.bxi?.updatedUserInfo?.(session.user);
      return;
    }

    if (session.authenticated && vertical !== 'generic' && pathname === `/${vertical}`) {
      return window.location.assign(`/${vertical}/dashboard`);
    }

    const loginBtn = $('#pi-flow-login');
    const registerBtn = $('#pi-flow-register');
    [loginBtn, registerBtn].forEach((btn) => btn?.removeAttribute('disabled'));
    loginBtn?.addEventListener('click', () => start());
    registerBtn?.addEventListener('click', () => start('register'));
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
