/**
 * Configuration shared by both OIDC login modes (redirect to PingOne, and pi.flow): issuer, client ID
 * and scopes. Nothing in here throws, problems are collected so they can be reported as friendly
 * console messages at startup while the rest of the app keeps running.
 */

export const DEFAULT_OIDC_SCOPES = 'openid profile';

// BXI_REDIRECT_ISSUER / BXI_REDIRECT_CLIENT_ID are the old names of BXI_OIDC_ISSUER / BXI_OIDC_CLIENT_ID,
// still read (only when the new name is not set) so existing .env files keep working. The same goes for
// BXI_USE_REDIRECT (old name of BXI_USE_OIDC), which is read by resources/oidc-mode.js.
const LEGACY_NAMES = {
  BXI_USE_OIDC: 'BXI_USE_REDIRECT',
  BXI_OIDC_ISSUER: 'BXI_REDIRECT_ISSUER',
  BXI_OIDC_CLIENT_ID: 'BXI_REDIRECT_CLIENT_ID',
};

/**
 * Reads BXI_OIDC_ISSUER or BXI_OIDC_CLIENT_ID, falling back to the old BXI_REDIRECT_* name.
 *
 * @param {Object} env process.env, or a map parsed from the .env file (see routes/admin.js)
 * @param {'BXI_OIDC_ISSUER'|'BXI_OIDC_CLIENT_ID'} key
 * @returns {string}
 */
export function readOidcSetting(env, key) {
  const value = env[key];
  if (value !== undefined && value !== '') return value;
  return env[LEGACY_NAMES[key]] || '';
}

/** Old variable names that are set while their replacement is not */
export function legacyOidcNamesInUse(env = process.env) {
  return Object.entries(LEGACY_NAMES)
    .filter(([key, legacy]) => !env[key] && env[legacy])
    .map(([key, legacy]) => ({ key, legacy }));
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Collapses whitespace in a scope string, falling back to the default when empty */
export function normalizeScopes(raw) {
  const scopes = String(raw || '')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ');
  return scopes || DEFAULT_OIDC_SCOPES;
}

/** @returns {string|null} an error message, or null when the (non-empty) scope string is acceptable */
export function validateScopes(raw) {
  const scopes = String(raw || '').split(/\s+/).filter(Boolean);
  if (scopes.length > 0 && !scopes.includes('openid')) {
    return 'BXI_OIDC_SCOPES must include "openid" (e.g. "openid profile").';
  }
  return null;
}

/**
 * @returns {{ problems: string[], config: { issuer: string, envId: string, clientId: string, scopes: string }|null }}
 *   config is null when there are blocking problems
 */
export function loadOidcConfig(env = process.env) {
  const problems = [];

  const issuerRaw = readOidcSetting(env, 'BXI_OIDC_ISSUER').trim();
  const clientId = readOidcSetting(env, 'BXI_OIDC_CLIENT_ID').trim();
  const scopes = normalizeScopes(env.BXI_OIDC_SCOPES);

  let issuer;
  let envId;

  if (!issuerRaw) {
    problems.push(
      'BXI_OIDC_ISSUER is not set. Set it to your PingOne issuer, e.g. https://auth.pingone.com/<environment-id>/as'
    );
  } else {
    try {
      const url = new URL(issuerRaw);
      issuer = issuerRaw.replace(/\/+$/, '');
      envId = url.pathname.split('/').filter(Boolean)[0];

      if (!envId || !UUID_REGEX.test(envId)) {
        problems.push(
          `BXI_OIDC_ISSUER (${issuerRaw}) does not look like a PingOne issuer. Expected https://auth.pingone.com/<environment-id>/as where <environment-id> is a UUID.`
        );
      }
    } catch {
      problems.push(`BXI_OIDC_ISSUER (${issuerRaw}) is not a valid URL.`);
    }
  }

  if (!clientId) {
    problems.push(
      'BXI_OIDC_CLIENT_ID is not set. Use the Client ID of your PingOne OIDC application.'
    );
  }

  const scopeProblem = validateScopes(scopes);
  if (scopeProblem) problems.push(scopeProblem);

  if (problems.length > 0) {
    return { problems, config: null };
  }

  return { problems, config: { issuer, envId, clientId, scopes } };
}

/**
 * Prints a friendly, multi-line message. Always printed (not gated on debug logging) because these
 * are configuration problems the person running the demo needs to see.
 */
export function printBlock(level, title, lines, tag = 'OIDC') {
  const prefix = { error: '✖', warn: '⚠', info: 'ℹ', ok: '✔' }[level] || '';
  const out = level === 'error' ? console.error : console.log;
  out(`\n[${tag}] ${prefix} ${title}`);
  lines.forEach((line) => out(`[${tag}]    ${line}`));
  out('');
}
