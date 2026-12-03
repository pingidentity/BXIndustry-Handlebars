import crypto from 'crypto';
import {
  isPiFlowEnabled,
  loadPiFlowConfig,
  printBlock,
} from '../resources/pi-flow/config.js';
import { ACTION_TABLE, normalizeFlow } from '../resources/pi-flow/actions.js';
import {
  PiFlowError,
  PingOneFlowClient,
  createPendingLogin,
  credentialsMessage,
} from '../resources/pi-flow/client.js';
import { createStore } from '../resources/pi-flow/store.js';

const SESSION_COOKIE = 'bxi_pi_session';
const LOGIN_COOKIE = 'bxi_pi_login';

const newToken = () => crypto.randomBytes(32).toString('base64url');

function pickUser(claims) {
  const keys = [
    'sub',
    'name',
    'given_name',
    'family_name',
    'preferred_username',
    'email',
  ];
  return Object.fromEntries(
    keys.filter((key) => typeof claims[key] === 'string').map((key) => [key, claims[key]])
  );
}

/**
 * Optional pi.flow login (OIDC mode only, see BXI_USE_PI_FLOW in README). The browser only talks
 * to these routes, the server drives the PingOne Flow API and keeps the tokens in an in-memory
 * session.
 */
export default async function piFlowRoutes(fastify) {
  if (!isPiFlowEnabled()) {
    if (process.env.BXI_USE_PI_FLOW === 'true') {
      printBlock('warn', 'BXI_USE_PI_FLOW is set but not active', [
        'pi.flow requires BXI_USE_OIDC=true as well (it is an OIDC mode). Ignoring BXI_USE_PI_FLOW.',
      ]);
    }
    return;
  }

  const { problems, warnings, config } = loadPiFlowConfig();
  warnings.forEach((warning) => printBlock('warn', warning, []));

  // Set when the app can't be used, answered with 503 + a pointer to the server logs
  const state = { blocked: undefined };

  if (!config) {
    state.blocked = 'pi.flow is not configured. See the server logs for details.';
    printBlock('error', 'pi.flow is enabled but the configuration is incomplete', [
      ...problems.map((problem) => `- ${problem}`),
      'Update your .env and restart the server. Until then the pi.flow login will show an error.',
    ]);
  }

  const client = config ? new PingOneFlowClient(config) : undefined;
  const sessions = createStore();
  const logins = createStore();

  if (config) {
    printBlock('info', 'pi.flow login is enabled', [
      `Environment: ${config.envId}, client ID: ${config.clientId}`,
      `Redirect URI to register on the PingOne application: ${
        config.redirectUriOverride ||
        '<this site\'s origin>/pi-flow/callback (e.g. https://localhost:3000/pi-flow/callback)'
      }`,
      'The browser is never redirected there, but PingOne requires it to be registered.',
    ]);

    // Verify the secret up front so a bad .env is reported at boot instead of on the first login
    client.verifyCredentials().then((check) => {
      if (check.result === 'ok') {
        printBlock('ok', 'PingOne accepted the pi.flow client credentials', []);
      } else if (check.result === 'wrong_auth_method') {
        config.tokenAuthMethod = check.workingMethod;
        printBlock(
          'warn',
          `The client secret is valid, but the PingOne application expects token endpoint auth method "${check.workingMethod}"`,
          [
            `Using "${check.workingMethod}" for now. To silence this, set BXI_PI_FLOW_TOKEN_AUTH_METHOD=${check.workingMethod} in .env.`,
          ]
        );
      } else if (check.result === 'bad_credentials') {
        state.blocked =
          'The pi.flow client secret was rejected by PingOne. See the server logs.';
        printBlock('error', 'PingOne rejected the pi.flow client credentials', [
          credentialsMessage(config),
        ]);
      } else {
        printBlock(
          'warn',
          'Could not verify the pi.flow client credentials at startup',
          [
            check.detail || 'Unknown error talking to PingOne.',
            'Login attempts will retry and report errors here.',
          ]
        );
      }
    });
  }

  const isSecure = (request) =>
    String(request.headers['x-forwarded-proto'] || request.protocol)
      .split(',')[0]
      .trim() === 'https';

  const cookieOptions = (request, extra = {}) => ({
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: isSecure(request),
    ...extra,
  });

  function redirectUriFor(request) {
    if (config.redirectUriOverride) return config.redirectUriOverride;
    const proto = String(request.headers['x-forwarded-proto'] || request.protocol)
      .split(',')[0]
      .trim();
    const host = request.headers['x-forwarded-host'] || request.headers.host;
    return `${proto}://${host}/pi-flow/callback`;
  }

  function sendError(reply, error) {
    if (error instanceof PiFlowError) {
      if (error.logDetail) {
        printBlock('error', error.safeMessage, [error.logDetail]);
      }
      return reply.code(error.status).send({
        error: error.code || 'pi_flow_error',
        message: error.safeMessage,
        fieldErrors: error.fieldErrors,
      });
    }

    fastify.logger.error('Unexpected pi.flow error', error);
    return reply.code(500).send({
      error: 'internal_error',
      message: 'Something went wrong. Check the server logs.',
    });
  }

  async function ensureReady(_, reply) {
    if (state.blocked) {
      return reply
        .code(503)
        .send({ error: 'pi_flow_not_configured', message: state.blocked });
    }
  }

  function loadTxn(request) {
    return logins.get(request.cookies[LOGIN_COOKIE]);
  }

  async function completeLogin(request, reply, txn) {
    const code = await client.resume(txn);
    const tokens = await client.exchangeCode(code, txn);
    const info = await client.userInfo(tokens.accessToken);

    const user = pickUser({ ...tokens.claims, ...info });
    const sessionId = newToken();
    sessions.set(sessionId, { user, tokens }, config.sessionTtlSeconds);

    reply.setCookie(
      SESSION_COOKIE,
      sessionId,
      cookieOptions(request, { maxAge: config.sessionTtlSeconds })
    );
    logins.delete(txn.txnId);
    reply.clearCookie(LOGIN_COOKIE, { path: '/' });

    fastify.logger.log('pi.flow login completed for', user.sub);
    return { status: 'COMPLETED', user };
  }

  async function respondWithFlow(request, reply, txn) {
    const flow = normalizeFlow(txn.lastFlow);

    if (flow.status === 'FAILED') {
      printBlock('warn', `PingOne ended the sign-in flow: ${flow.message}`, [
        `Error code: ${flow.errorCode || 'none'}`,
        ...(flow.errorCode === 'MFA_DISABLED'
          ? [
              'The user has MFA disabled (new users do by default) but the MFA policy blocks that.',
              "In PingOne, edit the MFA policy and clear 'Block authentication when user's MFA is disabled',",
              "and make sure the authentication policy's MFA step has 'None or Incompatible Methods' set to Bypass.",
            ]
          : []),
      ]);
    }

    if (flow.status === 'COMPLETED') {
      return reply.send(await completeLogin(request, reply, txn));
    }
    return reply.send(flow);
  }

  fastify.get('/pi-flow/session', async (request, reply) => {
    const session = sessions.get(request.cookies[SESSION_COOKIE]);
    return reply.send(
      session
        ? { authenticated: true, user: session.user }
        : { authenticated: false, blocked: state.blocked }
    );
  });

  fastify.post(
    '/pi-flow/start',
    { onRequest: fastify.csrfProtection, preHandler: ensureReady },
    async (request, reply) => {
      logins.delete(request.cookies[LOGIN_COOKIE]);

      const txn = createPendingLogin(newToken(), redirectUriFor(request));
      try {
        await client.startAuthorization(txn);
      } catch (error) {
        return sendError(reply, error);
      }

      logins.set(txn.txnId, txn, config.loginTtlSeconds);
      reply.setCookie(
        LOGIN_COOKIE,
        txn.txnId,
        cookieOptions(request, { maxAge: config.loginTtlSeconds })
      );
      return respondWithFlow(request, reply, txn);
    }
  );

  fastify.post(
    '/pi-flow/step',
    {
      onRequest: fastify.csrfProtection,
      preHandler: ensureReady,
      schema: {
        body: {
          type: 'object',
          required: ['action'],
          properties: {
            action: { type: 'string' },
            data: { type: 'object', additionalProperties: true },
          },
        },
      },
    },
    async (request, reply) => {
      const txn = loadTxn(request);
      if (!txn) {
        return reply.code(409).send({
          error: 'flow_expired',
          message: 'Your sign-in session expired. Please start over.',
        });
      }

      const { action, data } = request.body;
      if (!(action in ACTION_TABLE)) {
        return reply
          .code(400)
          .send({ error: 'unknown_action', message: 'Unknown action.' });
      }

      try {
        await client.postAction(txn, action, data || {});
        logins.set(txn.txnId, txn, config.loginTtlSeconds);
        return await respondWithFlow(request, reply, txn);
      } catch (error) {
        if (error instanceof PiFlowError && error.code === 'flow_expired') {
          logins.delete(txn.txnId);
        }
        return sendError(reply, error);
      }
    }
  );

  fastify.get(
    '/pi-flow/state',
    { preHandler: ensureReady },
    async (request, reply) => {
      const txn = loadTxn(request);
      if (!txn) {
        return reply.code(409).send({
          error: 'flow_expired',
          message: 'Your sign-in session expired. Please start over.',
        });
      }

      try {
        await client.poll(txn);
        logins.set(txn.txnId, txn, config.loginTtlSeconds);
        return await respondWithFlow(request, reply, txn);
      } catch (error) {
        return sendError(reply, error);
      }
    }
  );

  fastify.post(
    '/pi-flow/logout',
    { onRequest: fastify.csrfProtection },
    async (request, reply) => {
      const sessionId = request.cookies[SESSION_COOKIE];
      const session = sessions.get(sessionId);

      if (session && client) {
        await client.revoke(session.tokens.accessToken);
        if (session.tokens.refreshToken) {
          await client.revoke(session.tokens.refreshToken);
        }
      }

      sessions.delete(sessionId);
      reply.clearCookie(SESSION_COOKIE, { path: '/' });
      return reply.send({ ok: true });
    }
  );
}
