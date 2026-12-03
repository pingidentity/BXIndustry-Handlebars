/**
 * Configuration + validation for the optional pi.flow (PingOne Flow API) login mode.
 *
 * pi.flow is only active when BOTH OIDC mode (BXI_USE_OIDC=true) and BXI_USE_PI_FLOW=true are set. Nothing in here
 * throws: problems are collected and reported as friendly console messages at startup so the rest
 * of the app keeps running (the pi.flow routes just answer 503 until the config is fixed).
 */

import { isOidcMode } from '../oidc-mode.js';

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isPiFlowEnabled(env = process.env) {
  return isOidcMode(env) && env.BXI_USE_PI_FLOW === 'true';
}

/**
 * @returns {{ problems: string[], warnings: string[], config: object|null }}
 *   config is null when there are blocking problems
 */
export function loadPiFlowConfig(env = process.env) {
  const problems = [];
  const warnings = [];

  if (env.BXI_USE_PI_FLOW === 'true' && !isOidcMode(env)) {
    warnings.push(
      'BXI_USE_PI_FLOW=true is ignored because BXI_USE_OIDC is not "true". pi.flow only runs in OIDC mode.'
    );
  }

  const issuerRaw = (env.BXI_REDIRECT_ISSUER || '').trim();
  const clientId = (env.BXI_REDIRECT_CLIENT_ID || '').trim();
  const clientSecret = (env.BXI_PI_FLOW_CLIENT_SECRET || '').trim();
  const tokenAuthMethod = (
    env.BXI_PI_FLOW_TOKEN_AUTH_METHOD || 'basic'
  ).toLowerCase();
  const scopes = (env.BXI_PI_FLOW_SCOPES || 'openid profile email').trim();
  const redirectUriOverride = (env.BXI_PI_FLOW_REDIRECT_URI || '').trim();

  let issuer;
  let envId;

  if (!issuerRaw) {
    problems.push(
      'BXI_REDIRECT_ISSUER is not set. Set it to your PingOne issuer, e.g. https://auth.pingone.com/<environment-id>/as'
    );
  } else {
    try {
      const url = new URL(issuerRaw);
      issuer = issuerRaw.replace(/\/+$/, '');
      envId = url.pathname.split('/').filter(Boolean)[0];

      if (!envId || !UUID_REGEX.test(envId)) {
        problems.push(
          `BXI_REDIRECT_ISSUER (${issuerRaw}) does not look like a PingOne issuer. Expected https://auth.pingone.com/<environment-id>/as where <environment-id> is a UUID.`
        );
      }
    } catch {
      problems.push(
        `BXI_REDIRECT_ISSUER (${issuerRaw}) is not a valid URL.`
      );
    }
  }

  if (!clientId) {
    problems.push(
      'BXI_REDIRECT_CLIENT_ID is not set. Use the Client ID of your PingOne OIDC Web App.'
    );
  }

  if (!clientSecret) {
    problems.push(
      'BXI_PI_FLOW_CLIENT_SECRET is not set. pi.flow uses a confidential PingOne OIDC Web App, copy its Client Secret (Applications > your app > Configuration) into .env.'
    );
  }

  if (!['basic', 'post'].includes(tokenAuthMethod)) {
    problems.push(
      `BXI_PI_FLOW_TOKEN_AUTH_METHOD must be "basic" or "post" (got "${tokenAuthMethod}").`
    );
  }

  if (redirectUriOverride) {
    try {
      new URL(redirectUriOverride);
    } catch {
      problems.push(
        `BXI_PI_FLOW_REDIRECT_URI (${redirectUriOverride}) is not a valid URL.`
      );
    }
  }

  if (problems.length > 0) {
    return { problems, warnings, config: null };
  }

  return {
    problems,
    warnings,
    config: {
      issuer,
      envId,
      clientId,
      clientSecret,
      tokenAuthMethod,
      scopes,
      redirectUriOverride: redirectUriOverride || undefined,
      // Flow transactions expire after 15 minutes of inactivity in PingOne
      loginTtlSeconds: 15 * 60,
      sessionTtlSeconds: 60 * 60,
    },
  };
}

/**
 * Prints a friendly, multi-line message. Always printed (not gated on debug logging) because these
 * are configuration problems the person running the demo needs to see.
 */
export function printBlock(level, title, lines) {
  const prefix = { error: '✖', warn: '⚠', info: 'ℹ', ok: '✔' }[level] || '';
  const out = level === 'error' ? console.error : console.log;
  out(`\n[pi.flow] ${prefix} ${title}`);
  lines.forEach((line) => out(`[pi.flow]    ${line}`));
  out('');
}
