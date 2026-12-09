/**
 * The only place that knows PingOne flow-action vocabulary: the vendor media type and request body
 * for each action. The browser only ever names an action (e.g. "usernamePassword.check"), it never
 * supplies a URL or a media type, and every relayed action must appear in this table.
 *
 * Reference: https://developer.pingidentity.com/pingone-api/auth/flows/flows-1/index.html
 */

const str = (value) => (typeof value === 'string' ? value : '');

/** Expands { 'address.postalCode': '1' } into { address: { postalCode: '1' } } for user.update */
function expandDottedKeys(data) {
  const result = {};
  for (const [key, value] of Object.entries(data)) {
    if (value === '' || value === undefined || value === null) continue;
    const parts = key.split('.');
    let target = result;
    parts.slice(0, -1).forEach((part) => {
      target[part] = target[part] || {};
      target = target[part];
    });
    target[parts[parts.length - 1]] = value;
  }
  return result;
}

export const ACTION_TABLE = {
  'usernamePassword.check': {
    mediaType: 'application/vnd.pingidentity.usernamePassword.check+json',
    shape: (d) => ({ username: str(d.username), password: str(d.password) }),
  },
  'user.register': {
    mediaType: 'application/vnd.pingidentity.user.register+json',
    shape: (d) => ({
      username: str(d.username),
      email: str(d.email),
      password: str(d.password),
    }),
  },
  'password.forgot': {
    mediaType: 'application/vnd.pingidentity.password.forgot+json',
    shape: (d) => ({ username: str(d.username) }),
  },
  'password.recover': {
    mediaType: 'application/vnd.pingidentity.password.recover+json',
    shape: (d) => ({
      recoveryCode: str(d.recoveryCode),
      newPassword: str(d.newPassword),
    }),
  },
  'password.sendRecoveryCode': {
    mediaType: 'application/vnd.pingidentity.password.sendRecoveryCode+json',
    shape: () => ({}),
  },
  'password.reset': {
    mediaType: 'application/vnd.pingidentity.password.reset+json',
    shape: (d) => ({
      currentPassword: str(d.currentPassword),
      newPassword: str(d.newPassword),
    }),
  },
  'user.verify': {
    mediaType: 'application/vnd.pingidentity.user.verify+json',
    shape: (d) => ({ verificationCode: str(d.verificationCode) }),
  },
  'user.sendVerificationCode': {
    mediaType: 'application/vnd.pingidentity.user.sendVerificationCode+json',
    shape: () => ({}),
  },
  'device.select': {
    mediaType: 'application/vnd.pingidentity.device.select+json',
    shape: (d) => ({ device: { id: str(d.deviceId) } }),
  },
  'otp.check': {
    mediaType: 'application/vnd.pingidentity.otp.check+json',
    shape: (d) => ({ otp: str(d.otp) }),
  },
  'user.update': {
    mediaType: 'application/vnd.pingidentity.user.update+json',
    shape: (d) => expandDottedKeys(d),
  },
  'session.reset': {
    mediaType: 'application/vnd.pingidentity.session.reset+json',
    shape: () => ({}),
  },
};

export function normalizeStatus(raw) {
  if (raw === 'FLOW_COMPLETED') return 'COMPLETED';
  return raw;
}

const isRecord = (value) => typeof value === 'object' && value !== null;

/**
 * Reduces a raw PingOne flow resource to a payload that is safe to send to the browser. hrefs,
 * flow IDs, resume URLs and _links are never copied through, only the names of available actions.
 */
export function normalizeFlow(raw) {
  if (!isRecord(raw)) {
    return {
      status: 'UNKNOWN',
      actions: [],
      message: 'Malformed flow response.',
    };
  }

  const status = normalizeStatus(String(raw.status ?? 'UNKNOWN'));
  const links = isRecord(raw._links) ? raw._links : {};
  const actions = Object.keys(links).filter((name) => name in ACTION_TABLE);

  const out = { status, actions };
  const embedded = isRecord(raw._embedded) ? raw._embedded : {};

  const toDevice = (d) => ({
    id: d.id,
    type: typeof d.type === 'string' ? d.type : undefined,
    target: typeof d.target === 'string' ? d.target : undefined,
    nickname: typeof d.nickname === 'string' ? d.nickname : undefined,
  });

  if (Array.isArray(embedded.devices)) {
    out.devices = embedded.devices
      .filter((d) => isRecord(d) && typeof d.id === 'string')
      .map(toDevice);
  }

  if (isRecord(embedded.device) && typeof embedded.device.id === 'string') {
    out.device = toDevice(embedded.device);
  }

  if (Array.isArray(embedded.attributes)) {
    out.attributes = embedded.attributes
      .filter((a) => isRecord(a) && typeof a.name === 'string')
      .map((a) => ({
        name: a.name,
        label: typeof a.displayName === 'string' ? a.displayName : a.name,
        required: a.required === true,
      }));
  }

  if (typeof embedded.promptText === 'string') {
    out.promptText = embedded.promptText;
  }

  if (status === 'FAILED') {
    out.message = typeof raw.message === 'string' ? raw.message : 'Sign-in failed.';
    if (typeof raw.code === 'string') out.errorCode = raw.code;
  }

  return out;
}
