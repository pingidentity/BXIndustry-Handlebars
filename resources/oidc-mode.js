/**
 * Whether the app runs in OIDC mode (login through a PingOne OIDC application, either by redirect
 * or with pi.flow) instead of DaVinci widget mode.
 *
 * BXI_USE_OIDC is the setting. BXI_USE_REDIRECT is the old name for it and is only used when
 * BXI_USE_OIDC is not present, so existing .env files keep working.
 *
 * @param {Object} env process.env, or a map parsed from the .env file (see routes/admin.js)
 * @returns {boolean}
 */
export function isOidcMode(env = process.env) {
  const value =
    env.BXI_USE_OIDC !== undefined && env.BXI_USE_OIDC !== ''
      ? env.BXI_USE_OIDC
      : env.BXI_USE_REDIRECT;

  return value === 'true';
}
