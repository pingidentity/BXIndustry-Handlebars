import { isOidcMode } from './oidc-mode.js';
import {
  legacyOidcNamesInUse,
  loadOidcConfig,
  printBlock,
} from './oidc-config.js';
import { fetchWithTimeout } from './fetch-timeout.js';

/**
 * Startup check for OIDC mode (both the redirect and the pi.flow login): reports missing/invalid
 * settings, makes sure the issuer is reachable, and prints the redirect URIs that need to be
 * registered on the PingOne application. Only prints, never throws or blocks the server.
 *
 * @param {{ verticals: string[], port: number|string, https: boolean }} options
 */
export async function reportOidcStartup({ verticals, port, https }) {
  if (!isOidcMode()) return;

  legacyOidcNamesInUse().forEach(({ key, legacy }) =>
    printBlock('warn', `${legacy} is the old name of ${key}`, [
      `It still works, but rename it to ${key} in your .env.`,
    ])
  );

  const { problems, config } = loadOidcConfig();
  if (!config) {
    printBlock('error', 'OIDC mode is enabled but the configuration is incomplete', [
      ...problems.map((problem) => `- ${problem}`),
      'Update your .env and restart the server.',
    ]);
    return;
  }

  const lines = [
    `Environment: ${config.envId}, client ID: ${config.clientId}, scopes: ${config.scopes}`,
  ];

  const usePiFlow = process.env.BXI_USE_PI_FLOW === 'true';
  if (!usePiFlow) {
    const origin = `${https ? 'https' : 'http'}://localhost:${port}`;
    lines.push(
      `Redirect URIs to register on the PingOne application (one per vertical you use): <this site's origin>/<vertical>/dashboard, e.g. ${origin}/company/dashboard`,
      `Verticals: ${verticals.join(', ')}`,
      `Post-logout redirect URI: <this site's origin>/ (e.g. ${origin}/)`
    );
  }

  printBlock('info', 'OIDC login is enabled', lines);

  try {
    const response = await fetchWithTimeout(
      `${config.issuer}/.well-known/openid-configuration`,
      { headers: { Accept: 'application/json' } }
    );
    if (!response.ok) {
      printBlock('error', `The issuer did not return its configuration (HTTP ${response.status})`, [
        'The environment ID in BXI_OIDC_ISSUER is probably wrong.',
      ]);
      return;
    }

    const metadata = await response.json();
    const supported = metadata.scopes_supported;
    if (Array.isArray(supported)) {
      const unsupported = config.scopes
        .split(' ')
        .filter((scope) => !supported.includes(scope));
      if (unsupported.length > 0) {
        printBlock('warn', `The issuer does not list these scopes as supported: ${unsupported.join(', ')}`, [
          'Check BXI_OIDC_SCOPES, and that the PingOne application is granted these scopes.',
        ]);
      }
    }
  } catch (error) {
    printBlock('warn', 'Could not reach the OIDC issuer at startup', [
      `${error.message}. Check BXI_OIDC_ISSUER and your network connection.`,
    ]);
  }
}
