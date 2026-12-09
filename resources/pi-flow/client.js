import crypto from 'crypto';
import { ACTION_TABLE } from './actions.js';
import { fetchWithTimeout } from '../fetch-timeout.js';

const METADATA_TTL_MS = 60 * 60 * 1000;

const isInvalidClient = (response) =>
  response.status === 401 || response.body.error === 'invalid_client';

const isRecord = (value) => typeof value === 'object' && value !== null;
const b64url = (buffer) => buffer.toString('base64url');

/**
 * Error with a message that is safe to show in the browser. Anything sensitive or technical goes
 * to the server log instead (see the callers in routes/pi-flow.js).
 */
export class PiFlowError extends Error {
  constructor(status, safeMessage, code, fieldErrors) {
    super(safeMessage);
    this.name = 'PiFlowError';
    this.status = status;
    this.safeMessage = safeMessage;
    this.code = code;
    this.fieldErrors = fieldErrors;
    // Extra text for the server log only
    this.logDetail = undefined;
  }
}

export function createPendingLogin(txnId, redirectUri) {
  const codeVerifier = b64url(crypto.randomBytes(32));
  return {
    txnId,
    redirectUri,
    state: b64url(crypto.randomBytes(16)),
    nonce: b64url(crypto.randomBytes(16)),
    codeVerifier,
    codeChallenge: b64url(
      crypto.createHash('sha256').update(codeVerifier).digest()
    ),
    pingoneCookies: {},
    lastFlow: undefined,
    resumeUrl: undefined,
  };
}

function decodeJwtPayload(jwt) {
  const payload = String(jwt).split('.')[1];
  if (!payload) throw new Error('Not a JWT');
  return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
}

/**
 * Talks to PingOne using response_mode=pi.flow: authorize -> flow actions -> resume -> code
 * exchange. The server drives the flow so the client secret and tokens never reach the browser.
 * Each login transaction keeps its own cookie jar for the PingOne cookies.
 */
export class PingOneFlowClient {
  constructor(config) {
    this.config = config;
    this.metadata = undefined;
    this.metadataExpiresAt = 0;
    // PingOne applications default to client_secret_basic. The application's actual Token Endpoint
    // Authentication Method is not in the discovery document, so tokenRequest() finds out by trial.
    this.authMethod = 'basic';
    this.authMethodDetected = false;
    // Optional, called when a later request finds out the method is not the one assumed so far
    this.onAuthMethodChange = undefined;
  }

  /** fetch() with a timeout, network failures and timeouts become a PiFlowError the browser can show */
  async request(url, init) {
    try {
      return await fetchWithTimeout(url, init);
    } catch (error) {
      const err = new PiFlowError(
        502,
        'Could not reach PingOne. Check the server logs.',
        error.name === 'TimeoutError' ? 'pingone_timeout' : 'pingone_unreachable'
      );
      err.logDetail = `Request to ${new URL(url).origin}${new URL(url).pathname} failed: ${error.message}. Check BXI_OIDC_ISSUER and your network connection.`;
      throw err;
    }
  }

  async discover() {
    if (this.metadata && Date.now() < this.metadataExpiresAt) {
      return this.metadata;
    }

    const url = `${this.config.issuer}/.well-known/openid-configuration`;
    let response;
    try {
      response = await fetchWithTimeout(url, {
        headers: { Accept: 'application/json' },
      });
    } catch (error) {
      // A stale copy is better than failing logins while PingOne has a hiccup
      if (this.metadata) return this.metadata;

      const err = new PiFlowError(
        502,
        'Could not reach PingOne. Check the server logs.',
        'discovery_failed'
      );
      err.logDetail = `Could not reach ${url}: ${error.message}. Check BXI_OIDC_ISSUER and your network connection.`;
      throw err;
    }

    if (!response.ok) {
      const err = new PiFlowError(
        502,
        'PingOne did not recognize this environment. Check the server logs.',
        'discovery_failed'
      );
      err.logDetail = `${url} returned HTTP ${response.status}. The environment ID in BXI_OIDC_ISSUER is probably wrong.`;
      throw err;
    }

    this.metadata = await response.json();
    this.metadataExpiresAt = Date.now() + METADATA_TTL_MS;
    return this.metadata;
  }

  cookieHeader(txn) {
    return Object.entries(txn.pingoneCookies)
      .map(([name, value]) => `${name}=${value}`)
      .join('; ');
  }

  mergeCookies(txn, response) {
    for (const raw of response.headers.getSetCookie()) {
      const [pair] = raw.split(';');
      const eq = pair.indexOf('=');
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      if (value === '' || value === 'deleted') {
        delete txn.pingoneCookies[name];
      } else {
        txn.pingoneCookies[name] = value;
      }
    }
  }

  async flowFetch(txn, url, init) {
    const headers = {
      Accept: 'application/json',
      'X-Requested-With': 'ping-sdk',
      ...init.headers,
    };
    const jar = this.cookieHeader(txn);
    if (jar) headers.Cookie = jar;

    const response = await this.request(url, {
      ...init,
      headers,
      redirect: 'manual',
    });
    this.mergeCookies(txn, response);
    return response;
  }

  /** Maps a PingOne error response to a PiFlowError with a user-presentable message */
  async errorFromResponse(response) {
    const body = await response.json().catch(() => undefined);

    if (response.status === 404) {
      return new PiFlowError(
        409,
        'Your sign-in session expired. Please start over.',
        'flow_expired'
      );
    }

    if (!isRecord(body)) {
      return new PiFlowError(
        response.status < 500 ? 400 : 502,
        'PingOne could not complete that step.',
        'pingone_error'
      );
    }

    const details = Array.isArray(body.details) ? body.details : [];
    const fieldErrors = {};
    const messages = [];
    details.forEach((detail) => {
      if (!isRecord(detail) || typeof detail.message !== 'string') return;
      messages.push(detail.message);
      if (typeof detail.target === 'string') {
        fieldErrors[detail.target] = detail.message;
      }
    });

    const message =
      messages.length > 0
        ? messages.join(' ')
        : typeof body.message === 'string'
          ? body.message
          : 'PingOne could not complete that step.';

    return new PiFlowError(
      response.status < 500 ? 400 : 502,
      message,
      typeof body.code === 'string' ? body.code : 'pingone_error',
      Object.keys(fieldErrors).length ? fieldErrors : undefined
    );
  }

  setFlow(txn, flow) {
    txn.lastFlow = flow;
    txn.resumeUrl =
      typeof flow.resumeUrl === 'string' ? flow.resumeUrl : txn.resumeUrl;
  }

  async startAuthorization(txn) {
    const metadata = await this.discover();
    const params = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: txn.redirectUri,
      response_type: 'code',
      scope: this.config.scopes,
      state: txn.state,
      nonce: txn.nonce,
      code_challenge: txn.codeChallenge,
      code_challenge_method: 'S256',
      response_mode: 'pi.flow',
    });

    const response = await this.request(
      `${metadata.authorization_endpoint}?${params}`,
      {
        redirect: 'manual',
        headers: { Accept: 'application/json', 'X-Requested-With': 'ping-sdk' },
      }
    );
    this.mergeCookies(txn, response);

    const contentType = response.headers.get('content-type') || '';
    const body = contentType.includes('json')
      ? await response.json().catch(() => undefined)
      : undefined;

    if (isRecord(body) && typeof body.id === 'string' && isRecord(body._links)) {
      this.setFlow(txn, body);
      return;
    }

    // Anything else is a configuration problem on the PingOne application
    const details = isRecord(body) && Array.isArray(body.details)
      ? body.details
          .map((d) =>
            isRecord(d) ? `${d.target ? `${d.target}: ` : ''}${d.message || d.code}` : ''
          )
          .filter(Boolean)
          .join('; ')
      : '';
    const pingMessage = isRecord(body) && body.message ? body.message : '';
    const location = response.headers.get('location');

    const err = new PiFlowError(
      502,
      'PingOne rejected the sign-in request. Check the server logs.',
      'authorize_failed'
    );
    err.logDetail = [
      `PingOne rejected the pi.flow authorize request (HTTP ${response.status}).`,
      pingMessage && `PingOne said: ${pingMessage}`,
      details && `Details: ${details}`,
      location &&
        `It tried to redirect to ${location} instead of returning a flow, which usually means response mode pi.flow is not enabled for the application.`,
      `Check the PingOne application (client ID ${this.config.clientId}): it must be enabled, the redirect URI ${txn.redirectUri} must be listed under Redirect URIs, the Authorization Code grant must be allowed, and pi.flow must be enabled for it.`,
    ]
      .filter(Boolean)
      .join('\n[pi.flow]    ');
    throw err;
  }

  async postAction(txn, action, data) {
    const links = isRecord(txn.lastFlow?._links) ? txn.lastFlow._links : {};
    const href = isRecord(links[action]) ? links[action].href : undefined;

    if (typeof href !== 'string') {
      throw new PiFlowError(
        409,
        'That step is not available right now. Please start over.',
        'action_unavailable'
      );
    }

    const spec = ACTION_TABLE[action];
    const response = await this.flowFetch(txn, href, {
      method: 'POST',
      headers: { 'Content-Type': spec.mediaType },
      body: JSON.stringify(spec.shape(data)),
    });

    if (!response.ok) throw await this.errorFromResponse(response);

    const flow = await response.json().catch(() => undefined);
    if (!isRecord(flow) || !isRecord(flow._links)) {
      throw new PiFlowError(
        502,
        'PingOne returned an unexpected response.',
        'bad_payload'
      );
    }
    this.setFlow(txn, flow);
  }

  /** GET the current flow (used to poll for push approval) */
  async poll(txn) {
    const links = isRecord(txn.lastFlow?._links) ? txn.lastFlow._links : {};
    const href = isRecord(links.self) ? links.self.href : undefined;
    if (typeof href !== 'string') {
      throw new PiFlowError(409, 'No sign-in is in progress.', 'no_flow');
    }

    const response = await this.flowFetch(txn, href, { method: 'GET' });
    if (!response.ok) throw await this.errorFromResponse(response);

    const flow = await response.json().catch(() => undefined);
    if (!isRecord(flow) || !isRecord(flow._links)) {
      throw new PiFlowError(
        502,
        'PingOne returned an unexpected response.',
        'bad_payload'
      );
    }
    this.setFlow(txn, flow);
  }

  /** Follows the resume URL server-side and captures the authorization code */
  async resume(txn) {
    if (!txn.resumeUrl) {
      throw new PiFlowError(409, 'Sign-in could not be resumed.', 'no_resume');
    }

    const response = await this.flowFetch(txn, txn.resumeUrl, { method: 'GET' });

    // Older behavior: 302 to redirect_uri?code=...
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      const code = new URL(location, txn.redirectUri).searchParams.get('code');
      if (code) return code;
    }

    // Current behavior: 200 JSON with authorizeResponse.code
    const contentType = response.headers.get('content-type') || '';
    if (response.ok && contentType.includes('json')) {
      const body = await response.json().catch(() => undefined);
      const code = body?.authorizeResponse?.code;
      if (typeof code === 'string') return code;
    }

    const err = new PiFlowError(
      502,
      'Sign-in could not be completed. Check the server logs.',
      'resume_failed'
    );
    err.logDetail = `Resuming the PingOne flow returned HTTP ${response.status} without an authorization code.`;
    throw err;
  }

  /** Adds the client credentials to a token/revocation request using the configured method */
  applyClientAuth(headers, body, authMethod = this.authMethod) {
    if (authMethod === 'post') {
      body.set('client_id', this.config.clientId);
      body.set('client_secret', this.config.clientSecret);
    } else {
      headers.Authorization = `Basic ${Buffer.from(
        `${this.config.clientId}:${this.config.clientSecret}`
      ).toString('base64')}`;
    }
  }

  async sendTokenRequest(params, authMethod) {
    const metadata = await this.discover();
    const body = new URLSearchParams(params);
    const headers = {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    };
    this.applyClientAuth(headers, body, authMethod);

    const response = await this.request(metadata.token_endpoint, {
      method: 'POST',
      headers,
      body,
    });
    const json = await response.json().catch(() => ({}));
    return { status: response.status, body: isRecord(json) ? json : {} };
  }

  /**
   * Token endpoint call. A wrong client auth method and a wrong secret both come back as
   * invalid_client, so when that happens the other method is tried once and, if it works, kept.
   */
  async tokenRequest(params) {
    const first = await this.sendTokenRequest(params, this.authMethod);
    if (!isInvalidClient(first)) return first;

    const otherMethod = this.authMethod === 'basic' ? 'post' : 'basic';
    const second = await this.sendTokenRequest(params, otherMethod);
    if (isInvalidClient(second)) return first;

    this.authMethod = otherMethod;
    this.authMethodDetected = true;
    this.onAuthMethodChange?.(otherMethod);
    return second;
  }

  /**
   * Gets new tokens with the refresh token. Only possible when PingOne issued one (the offline_access
   * scope), returns undefined when the refresh fails so the caller can end the session.
   */
  async refresh(tokens) {
    if (!tokens.refreshToken) return undefined;

    try {
      const { status, body } = await this.tokenRequest({
        grant_type: 'refresh_token',
        refresh_token: tokens.refreshToken,
      });
      if (status !== 200 || typeof body.access_token !== 'string') return undefined;

      return {
        ...tokens,
        accessToken: body.access_token,
        refreshToken: body.refresh_token || tokens.refreshToken,
        idToken: body.id_token || tokens.idToken,
        expiresAt: Date.now() + (Number(body.expires_in) || 3600) * 1000,
      };
    } catch {
      return undefined;
    }
  }

  async exchangeCode(code, txn) {
    const { status, body } = await this.tokenRequest({
      grant_type: 'authorization_code',
      code,
      redirect_uri: txn.redirectUri,
      code_verifier: txn.codeVerifier,
    });

    if (status !== 200 || typeof body.access_token !== 'string') {
      const err = new PiFlowError(
        502,
        'Sign-in could not be completed. Check the server logs.',
        body.error || 'token_failed'
      );
      err.logDetail =
        body.error === 'invalid_client'
          ? credentialsMessage(this.config)
          : `PingOne's token endpoint returned HTTP ${status}: ${body.error || ''} ${body.error_description || ''}`.trim();
      throw err;
    }

    const metadata = await this.discover();
    const claims = this.validateIdToken(body.id_token, txn, metadata);

    return {
      accessToken: body.access_token,
      refreshToken: body.refresh_token,
      idToken: body.id_token,
      expiresAt: Date.now() + (Number(body.expires_in) || 3600) * 1000,
      claims,
    };
  }

  /**
   * The ID token came directly from PingOne's token endpoint over TLS, so per OIDC Core 3.1.3.7 the
   * signature check may be skipped. The claims are still checked.
   */
  validateIdToken(idToken, txn, metadata) {
    let claims;
    try {
      claims = decodeJwtPayload(idToken);
    } catch {
      throw new PiFlowError(
        502,
        'Sign-in returned no usable identity.',
        'no_id_token'
      );
    }

    const audience = [].concat(claims.aud || []);
    const problems = [];
    if (claims.iss !== metadata.issuer) problems.push('iss');
    if (!audience.includes(this.config.clientId)) problems.push('aud');
    if (claims.nonce !== txn.nonce) problems.push('nonce');
    if (!claims.exp || claims.exp * 1000 < Date.now()) problems.push('exp');

    if (problems.length > 0) {
      const err = new PiFlowError(
        502,
        'Sign-in returned an invalid identity token.',
        'invalid_id_token'
      );
      err.logDetail = `ID token validation failed for: ${problems.join(', ')}`;
      throw err;
    }

    return claims;
  }

  async userInfo(accessToken) {
    try {
      const metadata = await this.discover();
      const response = await fetchWithTimeout(metadata.userinfo_endpoint, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!response.ok) return undefined;
      return await response.json();
    } catch {
      return undefined;
    }
  }

  async revoke(token) {
    try {
      const metadata = await this.discover();
      if (!metadata.revocation_endpoint) return;
      const body = new URLSearchParams({ token });
      const headers = {
        'Content-Type': 'application/x-www-form-urlencoded',
      };
      this.applyClientAuth(headers, body);
      await fetchWithTimeout(metadata.revocation_endpoint, {
        method: 'POST',
        headers,
        body,
      });
    } catch {
      // Best effort, never blocks logout
    }
  }

  /**
   * Verifies the client ID/secret without a user by sending a token request with a made-up code.
   * Bad credentials come back as invalid_client, good ones as invalid_grant (the fake code).
   *
   * @returns {Promise<{ result: 'ok'|'bad_credentials'|'unknown', detail?: string }>}
   */
  async verifyCredentials() {
    const params = {
      grant_type: 'authorization_code',
      code: 'bxi-startup-check',
      redirect_uri: 'https://localhost/pi-flow/callback',
      code_verifier: b64url(crypto.randomBytes(32)),
    };

    try {
      const response = await this.tokenRequest(params);
      return { result: isInvalidClient(response) ? 'bad_credentials' : 'ok' };
    } catch (error) {
      return { result: 'unknown', detail: error.logDetail || error.message };
    }
  }
}

/** The method as named in PingOne's Token Endpoint Authentication Method setting */
export const authMethodLabel = (method) =>
  method === 'post' ? 'client_secret_post' : 'client_secret_basic';

export function credentialsMessage(config) {
  return `PingOne rejected the client credentials (invalid_client). Check that BXI_PI_FLOW_CLIENT_SECRET is the current Client Secret of the application with client ID ${config.clientId}, and that BXI_OIDC_CLIENT_ID is right. Restart the server after changing .env.`;
}
