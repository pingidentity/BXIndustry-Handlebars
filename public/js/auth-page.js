/**
 * Page behavior shared by both OIDC login modes (redirect to PingOne in oidc.js, pi.flow in
 * pi-flow.js). Each mode passes an adapter with the parts that differ:
 *
 *   hasSession(): Promise<boolean>   is the user signed in
 *   getUserInfo(): Promise<object>   claims for bxi.updatedUserInfo (undefined if unavailable)
 *   login(screen): void|Promise      starts the login, screen is 'login' or 'register'
 *   logout(): Promise<void>          ends the session and leaves the page
 *
 * Buttons: #auth-login and #auth-register (src/home-nav-buttons.hbs), #oidc-logout (dashboards).
 */

export const getVertical = () => window.location.pathname.split('/')[1];

export function onReady(callback) {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', callback);
  } else {
    callback();
  }
}

export async function initAuthPage(adapter) {
  const vertical = getVertical();
  const pathname = window.location.pathname.replace(/\/$/, '');
  const isHome = pathname === `/${vertical}`;

  // Generic has no dashboard to send signed in users to
  if (isHome && vertical !== 'generic' && (await adapter.hasSession())) {
    window.location.assign(`/${vertical}/dashboard`);
    return;
  }

  [
    ['#auth-login', 'login'],
    ['#auth-register', 'register'],
  ].forEach(([selector, screen]) => {
    const button = document.querySelector(selector);
    if (!button) return;
    button.removeAttribute('disabled');
    button.addEventListener('click', () => adapter.login(screen));
  });

  const logoutBtn = document.querySelector('#oidc-logout');
  if (logoutBtn) {
    // Replace the default bxi.logout() handler, the OIDC session needs to be ended instead
    logoutBtn.onclick = null;
    logoutBtn.addEventListener('click', () => adapter.logout());
  }

  // Like the DaVinci mode, pages other than the home page stay usable when not signed in
  if (!isHome && (await adapter.hasSession())) {
    const userInfo = await adapter.getUserInfo();
    if (userInfo) window.bxi?.updatedUserInfo?.(userInfo);
  }
}
