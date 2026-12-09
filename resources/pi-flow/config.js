/**
 * Configuration + validation for the optional pi.flow (PingOne Flow API) login mode.
 *
 * pi.flow is only active when BOTH OIDC mode (BXI_USE_OIDC=true) and BXI_USE_PI_FLOW=true are set.
 * Issuer, client ID and scopes are shared with the redirect mode (see resources/oidc-config.js), only
 * the client secret is specific to pi.flow. Nothing in here throws: problems
 * are collected and reported as friendly console messages at startup so the rest of the app keeps
 * running (the pi.flow routes just answer 503 until the config is fixed).
 */

import { isOidcMode } from '../oidc-mode.js';
import { loadOidcConfig, printBlock as printOidcBlock } from '../oidc-config.js';

export function isPiFlowEnabled(env = process.env) {
  return isOidcMode(env) && env.BXI_USE_PI_FLOW === 'true';
}

/**
 * @returns {{ problems: string[], warnings: string[], config: object|null }}
 *   config is null when there are blocking problems
 */
export function loadPiFlowConfig(env = process.env) {
  const warnings = [];

  if (env.BXI_USE_PI_FLOW === 'true' && !isOidcMode(env)) {
    warnings.push(
      'BXI_USE_PI_FLOW=true is ignored because BXI_USE_OIDC is not "true". pi.flow only runs in OIDC mode.'
    );
  }

  const { problems: oidcProblems, config: oidc } = loadOidcConfig(env);
  const problems = [...oidcProblems];

  const clientSecret = (env.BXI_PI_FLOW_CLIENT_SECRET || '').trim();

  if (!clientSecret) {
    problems.push(
      'BXI_PI_FLOW_CLIENT_SECRET is not set. pi.flow uses a confidential PingOne OIDC Web App, copy its Client Secret (Applications > your app > Configuration) into .env.'
    );
  }

  if (problems.length > 0 || !oidc) {
    return { problems, warnings, config: null };
  }

  return {
    problems,
    warnings,
    config: {
      ...oidc,
      clientSecret,
      // Flow transactions expire after 15 minutes of inactivity in PingOne
      loginTtlSeconds: 15 * 60,
    },
  };
}

export const printBlock = (level, title, lines) =>
  printOidcBlock(level, title, lines, 'pi.flow');
