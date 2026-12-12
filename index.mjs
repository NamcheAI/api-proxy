import { existsSync, readFileSync } from 'node:fs';
import { createHmac, timingSafeEqual } from 'node:crypto';

import { serve } from '@hono/node-server';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import yaml from 'js-yaml';
import nodemailer from 'nodemailer';

const app = new Hono();

const DEFAULT_CONFIG_PATH = '/etc/api-proxy/config.yaml';
const configPath = process.env.CONFIG_PATH ?? DEFAULT_CONFIG_PATH;
const FORWARD_TIMEOUT_MS = 15000;
const DEBUG_MESSAGE_PREVIEW_CHARS = 300;
const GMAIL_FORWARD_PATH = '/gmail-pubsub';
const DEFAULT_GMAIL_FORWARD_PORT = 8788;
const GOOGLE_JWKS = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));
const APP_DEFINITIONS = {
  krisp: {
    path: '/v1/webhooks/agents/:agentId/notetaker/:notetakerId',
    payloadName: 'notetaker:krisp',
    sessionKey: 'hook:notetaker:krisp',
  },
  github: {
    path: '/v1/webhooks/apps/github/:owner/:repo',
  },
  gmail: {
    path: '/v1/webhooks/agents/:agentId/gmail/:subscription',
  },
  todoist: {
    path: '/v1/webhooks/agents/:agentId/todoist/:accountId',
  },
};

// webform route — generic, formId from URL path
const WEBFORM_PATH = '/v1/webhooks/agents/:agentId/webform/:formId';

// Shared lead route for public Namche sites (pilot, contact, demo requests).
const LEAD_PATH = '/v1/lead';
const LEAD_MAX_BODY_BYTES = 16 * 1024;
const LEAD_FIELD_LIMITS = {
  name: 200,
  organization: 200,
  phone: 60,
  page: 300,
  message: 5000,
};
const LEAD_EXTRA_MAX_KEYS = 20;
const LEAD_EXTRA_MAX_CHARS = 1000;
const LEAD_RATE_WINDOW_MS = 60 * 60 * 1000;
const LEAD_SMTP_TIMEOUT_MS = 15000;

const rawConfig = loadConfig(configPath);
const config = normalizeConfig(rawConfig);

const LOG_LEVELS = {
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
};

const configuredLogLevel = config.logLevel;
const activeLogLevel = LOG_LEVELS[configuredLogLevel] ?? LOG_LEVELS.info;

function shouldLog(level) {
  return LOG_LEVELS[level] <= activeLogLevel;
}

function log(level, message) {
  if (!shouldLog(level)) return;
  if (level === 'error') console.error(message);
  else if (level === 'warn') console.warn(message);
  else console.log(message);
}

function toUtf8(bufferLike) {
  return Buffer.from(bufferLike).toString('utf8');
}

function previewText(value, maxChars = DEBUG_MESSAGE_PREVIEW_CHARS) {
  const text = String(value ?? '');
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…[truncated ${text.length - maxChars} chars]`;
}

function buildForwardEnvelopeDebug(payload) {
  let parsed = payload;
  if (typeof payload === 'string') {
    try {
      parsed = JSON.parse(payload);
    } catch {
      return { payloadPreview: previewText(payload) };
    }
  }

  if (!parsed || typeof parsed !== 'object') {
    return { payloadPreview: previewText(String(payload ?? '')) };
  }

  return {
    name: parsed.name ?? '',
    agentId: parsed.agentId ?? '',
    sessionKey: parsed.sessionKey ?? '',
    wakeMode: parsed.wakeMode ?? '',
    deliver: parsed.deliver ?? '',
    messagePreview: previewText(parsed.message ?? ''),
  };
}

function logDebugPayload(label, details) {
  if (!shouldLog('debug')) return;
  log('debug', `[api-proxy] ${label} ${JSON.stringify(details)}`);
}

app.use('*', async (c, next) => {
  const startedAt = Date.now();
  await next();
  const durationMs = Date.now() - startedAt;
  log('info', `[api-proxy] request method=${c.req.method} path=${new URL(c.req.url).pathname} status=${c.res.status} duration_ms=${durationMs}`);
});

app.use('/v1/webhooks/agents/*', cors({
  origin: config.webformAllowedOrigins,
  allowMethods: ['POST', 'OPTIONS'],
  allowHeaders: ['Content-Type'],
  maxAge: 86400,
}));

if (config.leads.enabled) {
  app.use(LEAD_PATH, cors({
    origin: (origin) => (config.leads.allowedOrigins.includes(origin) ? origin : null),
    allowMethods: ['POST', 'OPTIONS'],
    allowHeaders: ['Content-Type'],
    maxAge: 86400,
  }));
}

app.get('/healthz', (c) => {
  const routes = [];
  if (isAppRouteEnabled('krisp')) routes.push(APP_DEFINITIONS.krisp.path);
  if (isAppRouteEnabled('github')) routes.push(APP_DEFINITIONS.github.path);
  if (config.webform.enabled) routes.push(WEBFORM_PATH);
  if (isAppRouteEnabled('gmail')) routes.push(APP_DEFINITIONS.gmail.path);
  if (isAppRouteEnabled('todoist')) routes.push(APP_DEFINITIONS.todoist.path);
  if (config.leads.enabled) routes.push(LEAD_PATH);

  return c.json({
    ok: true,
    service: 'api-proxy',
    configPath,
    logLevel: configuredLogLevel,
    apps: Object.keys(APP_DEFINITIONS),
    routeToggles: {
      krisp: isAppRouteEnabled('krisp'),
      github: isAppRouteEnabled('github'),
      webform: config.webform.enabled,
      gmail: isAppRouteEnabled('gmail'),
      todoist: isAppRouteEnabled('todoist'),
      leads: config.leads.enabled,
    },
    leadSites: Object.keys(config.leads.sites),
    agents: Object.keys(config.agents),
    webformAllowedOrigins: config.webformAllowedOrigins,
    routes,
  });
});

if (isAppRouteEnabled('krisp')) app.post(APP_DEFINITIONS.krisp.path, handleKrispWebhook);
if (isAppRouteEnabled('github')) app.post(APP_DEFINITIONS.github.path, handleGithubWebhook);
if (config.webform.enabled) app.post(WEBFORM_PATH, handleWebformWebhook);
if (isAppRouteEnabled('gmail')) app.post(APP_DEFINITIONS.gmail.path, handleGmailWebhook);
if (isAppRouteEnabled('todoist')) app.post(APP_DEFINITIONS.todoist.path, handleTodoistWebhook);
if (config.leads.enabled) app.post(LEAD_PATH, handleLead);

app.post('/v1/webhooks/apps/*', (c) => {
  log('warn', `[api-proxy] invalid_path family=apps path=${new URL(c.req.url).pathname}`);
  return c.json({ ok: false, error: 'invalid_path' }, 400);
});

app.post('/v1/webhooks/agents/*', (c) => {
  log('warn', `[api-proxy] invalid_path family=agents path=${new URL(c.req.url).pathname}`);
  return c.json({ ok: false, error: 'invalid_path' }, 400);
});

app.all('*', (c) => {
  return c.json({ ok: true }, 200);
});

if (process.env.API_PROXY_NO_LISTEN !== '1') {
  serve({ fetch: app.fetch, hostname: config.listen.host, port: config.listen.port }, () => {
    log('info', `[api-proxy] listening on ${config.listen.host}:${config.listen.port} log_level=${configuredLogLevel} config=${configPath}`);
  });
}

function loadConfig(path) {
  if (!existsSync(path)) {
    throw new Error(`[api-proxy] Config file not found at ${path}`);
  }

  const raw = readFileSync(path, 'utf8');
  const parsed = yaml.load(raw);

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('[api-proxy] Config file is empty or invalid');
  }

  return parsed;
}

function normalizeConfig(raw) {
  const listen = raw.listen ?? {};
  const agents = raw.agents ?? {};
  const apps = raw.apps ?? {};
  const webform = raw.webform ?? {};
  const webformAllowedOrigins = Array.isArray(raw.WEBFORM_ALLOWED_ORIGINS)
    ? raw.WEBFORM_ALLOWED_ORIGINS
    : ['https://tashi.namche.ai'];

  if (!agents || typeof agents !== 'object') {
    throw new Error('[api-proxy] Config must define agents object');
  }

  if (!apps || typeof apps !== 'object') {
    throw new Error('[api-proxy] Config must define apps object');
  }
  if (!webform || typeof webform !== 'object' || Array.isArray(webform)) {
    throw new Error('[api-proxy] webform must be an object');
  }

  const webformEnabled = webform.enabled ?? true;
  if (typeof webformEnabled !== 'boolean') {
    throw new Error('[api-proxy] webform.enabled must be a boolean');
  }

  const normalizedWebformAllowedOrigins = webformAllowedOrigins
    .map((origin) => String(origin ?? '').trim())
    .filter(Boolean);

  if (normalizedWebformAllowedOrigins.length === 0) {
    throw new Error('[api-proxy] WEBFORM_ALLOWED_ORIGINS must include at least one origin');
  }

  const normalizedAgents = {};
  for (const [agentId, agent] of Object.entries(agents)) {
    if (!agent || typeof agent !== 'object' || Array.isArray(agent)) {
      throw new Error(`[api-proxy] Invalid agent config for '${agentId}'`);
    }

    const url = String(agent.url ?? '').trim();
    const openclawHooksToken = String(agent.openclawHooksToken ?? '').trim();
    const agentApps = agent.apps ?? {};

    if (!url) {
      throw new Error(`[api-proxy] Agent '${agentId}' missing url`);
    }

    if (!openclawHooksToken) {
      throw new Error(`[api-proxy] Agent '${agentId}' missing openclawHooksToken`);
    }

    if (!agentApps || typeof agentApps !== 'object' || Array.isArray(agentApps)) {
      throw new Error(`[api-proxy] Agent '${agentId}' apps must be an object`);
    }

    const normalizedAgentApps = {};
    const gmailConfig = agentApps.gmail;
    if (gmailConfig !== undefined) {
      if (!gmailConfig || typeof gmailConfig !== 'object' || Array.isArray(gmailConfig)) {
        throw new Error(`[api-proxy] Agent '${agentId}' app 'gmail' must be an object`);
      }

      const gmailEnabled = gmailConfig.enabled ?? true;
      if (typeof gmailEnabled !== 'boolean') {
        throw new Error(`[api-proxy] Agent '${agentId}' app 'gmail' enabled must be a boolean`);
      }
      if (!gmailEnabled) {
        normalizedAgentApps.gmail = { enabled: false, subscriptions: {} };
      } else {
        const gmailSubscriptions = gmailConfig.subscriptions;
        if (!gmailSubscriptions || typeof gmailSubscriptions !== 'object' || Array.isArray(gmailSubscriptions)) {
          throw new Error(`[api-proxy] Agent '${agentId}' app 'gmail' requires a 'subscriptions' map`);
        }

        const normalizedGmailSubscriptions = {};
        for (const [subscription, entry] of Object.entries(gmailSubscriptions)) {
          if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            throw new Error(`[api-proxy] Agent '${agentId}' gmail subscription '${subscription}' config must be an object`);
          }

          const oidcEmail = String(entry.oidcEmail ?? '').trim();
          const token = String(entry.token ?? '').trim();
          const forwardPortValue = entry.forwardPort ?? DEFAULT_GMAIL_FORWARD_PORT;
          const forwardPort = Number(forwardPortValue);
          if (!oidcEmail) {
            throw new Error(`[api-proxy] Agent '${agentId}' gmail subscription '${subscription}' missing oidcEmail`);
          }
          if (!token) {
            throw new Error(`[api-proxy] Agent '${agentId}' gmail subscription '${subscription}' missing token`);
          }
          if (!Number.isInteger(forwardPort) || forwardPort < 1 || forwardPort > 65535) {
            throw new Error(`[api-proxy] Agent '${agentId}' gmail subscription '${subscription}' has invalid forwardPort`);
          }

          normalizedGmailSubscriptions[subscription] = {
            oidcEmail,
            token,
            forwardPort,
            forwardUrl: buildGmailForwardUrl(url, forwardPort),
          };
        }

        if (Object.keys(normalizedGmailSubscriptions).length === 0) {
          throw new Error(`[api-proxy] Agent '${agentId}' app 'gmail' requires at least one subscription entry`);
        }

        normalizedAgentApps.gmail = { enabled: true, subscriptions: normalizedGmailSubscriptions };
      }
    }

    normalizedAgents[agentId] = {
      url,
      openclawHooksToken,
      apps: normalizedAgentApps,
    };
  }

  const normalizedApps = {};
  for (const [appId, appDef] of Object.entries(APP_DEFINITIONS)) {
    const appConfig = apps[appId];

    if (appId === 'krisp') {
      if (!appConfig || typeof appConfig !== 'object') {
        throw new Error(`[api-proxy] App 'krisp' config is required`);
      }

      const enabled = appConfig.enabled ?? true;
      if (typeof enabled !== 'boolean') {
        throw new Error(`[api-proxy] App 'krisp' enabled must be a boolean`);
      }
      if (!enabled) {
        normalizedApps.krisp = { ...appDef, enabled: false };
        continue;
      }

      const agentsMap = appConfig.agents;
      if (!agentsMap || typeof agentsMap !== 'object' || Array.isArray(agentsMap)) {
        throw new Error(`[api-proxy] App 'krisp' agents must be an object`);
      }

      const normalizedKrispAgents = {};
      for (const [krispAgentId, entry] of Object.entries(agentsMap)) {
        if (!entry || typeof entry !== 'object') {
          throw new Error(`[api-proxy] App 'krisp' agent '${krispAgentId}' config must be an object`);
        }
        if (!normalizedAgents[krispAgentId]) {
          throw new Error(`[api-proxy] App 'krisp' references unknown agent '${krispAgentId}'`);
        }

        const agentIncomingAuthorization = String(entry.incomingAuthorization ?? '').trim();
        if (!agentIncomingAuthorization) {
          throw new Error(`[api-proxy] App 'krisp' agent '${krispAgentId}' missing incomingAuthorization`);
        }

        normalizedKrispAgents[krispAgentId] = {
          incomingAuthorization: agentIncomingAuthorization,
        };
      }

      if (Object.keys(normalizedKrispAgents).length === 0) {
        throw new Error(`[api-proxy] App 'krisp' agents requires at least one agent entry`);
      }

      normalizedApps.krisp = {
        ...appDef,
        enabled: true,
        agents: normalizedKrispAgents,
      };

      continue;
    }

    // github is optional — only active when present in config
    if (appId === 'github') {
      if (!appConfig) continue;
      if (typeof appConfig !== 'object') {
        throw new Error(`[api-proxy] App 'github' config must be an object`);
      }

      const enabled = appConfig.enabled ?? true;
      if (typeof enabled !== 'boolean') {
        throw new Error(`[api-proxy] App 'github' enabled must be a boolean`);
      }
      if (!enabled) {
        normalizedApps.github = { ...appDef, enabled: false };
        continue;
      }

      const targetAgent = String(appConfig.targetAgent ?? '').trim();
      if (!targetAgent) throw new Error(`[api-proxy] App 'github' missing targetAgent`);
      if (!normalizedAgents[targetAgent]) {
        throw new Error(`[api-proxy] App 'github' references unknown agent '${targetAgent}'`);
      }

      const webhookSecret = String(appConfig.webhookSecret ?? '').trim();
      const sessionKey = String(appConfig.sessionKey ?? '').trim();
      if (!webhookSecret) {
        throw new Error(`[api-proxy] App 'github' missing webhookSecret`);
      }
      if (!sessionKey) {
        throw new Error(`[api-proxy] App 'github' missing sessionKey`);
      }

      normalizedApps.github = { ...appDef, enabled: true, targetAgent, webhookSecret, sessionKey };
      continue;
    }


    // todoist is optional — only active when present in config
    if (appId === 'todoist') {
      if (!appConfig) continue;
      if (typeof appConfig !== 'object') {
        throw new Error(`[api-proxy] App 'todoist' config must be an object`);
      }

      const enabled = appConfig.enabled ?? true;
      if (typeof enabled !== 'boolean') {
        throw new Error(`[api-proxy] App 'todoist' enabled must be a boolean`);
      }
      if (!enabled) {
        normalizedApps.todoist = { ...appDef, enabled: false };
        continue;
      }

      const agentsMap = appConfig.agents;
      if (!agentsMap || typeof agentsMap !== 'object' || Array.isArray(agentsMap)) {
        throw new Error(`[api-proxy] App 'todoist' agents must be an object`);
      }

      const normalizedTodoistAgents = {};
      for (const [todoistAgentId, entry] of Object.entries(agentsMap)) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          throw new Error(`[api-proxy] App 'todoist' agent '${todoistAgentId}' config must be an object`);
        }
        if (!normalizedAgents[todoistAgentId]) {
          throw new Error(`[api-proxy] App 'todoist' references unknown agent '${todoistAgentId}'`);
        }

        const accounts = entry.accounts;
        if (!accounts || typeof accounts !== 'object' || Array.isArray(accounts)) {
          throw new Error(`[api-proxy] App 'todoist' agent '${todoistAgentId}' requires an 'accounts' map`);
        }

        const normalizedAccounts = {};
        for (const [accountId, accountEntry] of Object.entries(accounts)) {
          if (!accountEntry || typeof accountEntry !== 'object' || Array.isArray(accountEntry)) {
            throw new Error(`[api-proxy] App 'todoist' account '${accountId}' config must be an object`);
          }

          // Signs the X-Todoist-Hmac-SHA256 header. This is the registered
          // Todoist app's client secret, not a personal API token.
          const clientSecret = String(accountEntry.clientSecret ?? '').trim();
          if (!clientSecret) {
            throw new Error(`[api-proxy] App 'todoist' account '${accountId}' missing clientSecret`);
          }

          normalizedAccounts[accountId] = { clientSecret };
        }

        if (Object.keys(normalizedAccounts).length === 0) {
          throw new Error(`[api-proxy] App 'todoist' agent '${todoistAgentId}' requires at least one account entry`);
        }

        normalizedTodoistAgents[todoistAgentId] = { accounts: normalizedAccounts };
      }

      if (Object.keys(normalizedTodoistAgents).length === 0) {
        throw new Error(`[api-proxy] App 'todoist' agents requires at least one agent entry`);
      }

      normalizedApps.todoist = { ...appDef, enabled: true, agents: normalizedTodoistAgents };
      continue;
    }

    // gmail is configured per agent under agents.<agentId>.apps.gmail
    if (appId === 'gmail') {
      if (appConfig !== undefined) {
        throw new Error(`[api-proxy] App 'gmail' must be configured under agents.<agentId>.apps.gmail`);
      }

      const enabled = Object.values(normalizedAgents).some((agentConfig) => {
        return Boolean(agentConfig.apps?.gmail?.enabled && Object.keys(agentConfig.apps.gmail.subscriptions).length > 0);
      });

      normalizedApps.gmail = { ...appDef, enabled };
      continue;
    }

    if (!appConfig || typeof appConfig !== 'object') {
      throw new Error(`[api-proxy] App '${appId}' config is required`);
    }

    const enabled = appConfig.enabled ?? true;
    if (typeof enabled !== 'boolean') {
      throw new Error(`[api-proxy] App '${appId}' enabled must be a boolean`);
    }
    if (!enabled) {
      normalizedApps[appId] = {
        ...appDef,
        enabled: false,
      };
      continue;
    }

    const incomingAuthorization = String(appConfig.incomingAuthorization ?? '').trim();
    const targetAgent = String(appConfig.targetAgent ?? '').trim();

    if (!incomingAuthorization) {
      throw new Error(`[api-proxy] App '${appId}' missing incomingAuthorization`);
    }

    if (!targetAgent) {
      throw new Error(`[api-proxy] App '${appId}' missing targetAgent`);
    }

    if (!normalizedAgents[targetAgent]) {
      throw new Error(`[api-proxy] App '${appId}' references unknown agent '${targetAgent}'`);
    }

    normalizedApps[appId] = {
      ...appDef,
      enabled: true,
      incomingAuthorization,
      targetAgent,
    };
  }

  return {
    listen: {
      host: String(listen.host ?? '127.0.0.1'),
      port: Number(listen.port ?? 3000),
    },
    logLevel: String(raw.logLevel ?? 'info').toLowerCase(),
    webform: {
      enabled: webformEnabled,
    },
    webformAllowedOrigins: normalizedWebformAllowedOrigins,
    agents: normalizedAgents,
    apps: normalizedApps,
    leads: normalizeLeadsConfig(raw.leads),
  };
}

function normalizeLeadsConfig(leads) {
  if (leads === undefined || leads === null) {
    return { enabled: false, sites: {}, allowedOrigins: [] };
  }
  if (typeof leads !== 'object' || Array.isArray(leads)) {
    throw new Error('[api-proxy] leads must be an object');
  }

  const enabled = leads.enabled ?? true;
  if (typeof enabled !== 'boolean') {
    throw new Error('[api-proxy] leads.enabled must be a boolean');
  }
  if (!enabled) {
    return { enabled: false, sites: {}, allowedOrigins: [] };
  }

  const smtp = leads.smtp ?? {};
  if (!smtp || typeof smtp !== 'object' || Array.isArray(smtp)) {
    throw new Error('[api-proxy] leads.smtp must be an object');
  }
  const normalizedSmtp = {
    host: String(smtp.host ?? '').trim(),
    port: Number(smtp.port ?? 587),
    user: String(smtp.user ?? '').trim(),
    password: String(smtp.password ?? ''),
    from: String(smtp.from ?? '').trim(),
  };
  for (const key of ['host', 'from']) {
    if (!normalizedSmtp[key]) throw new Error(`[api-proxy] leads.smtp.${key} is required`);
  }
  if (!Number.isInteger(normalizedSmtp.port) || normalizedSmtp.port <= 0) {
    throw new Error('[api-proxy] leads.smtp.port must be a positive integer');
  }

  const rateLimit = leads.rateLimit ?? {};
  const perHour = Number(rateLimit.perHour ?? 5);
  const globalPerHour = Number(rateLimit.globalPerHour ?? 100);
  if (!Number.isInteger(perHour) || perHour <= 0 || !Number.isInteger(globalPerHour) || globalPerHour <= 0) {
    throw new Error('[api-proxy] leads.rateLimit values must be positive integers');
  }

  const sites = leads.sites ?? {};
  if (!sites || typeof sites !== 'object' || Array.isArray(sites) || Object.keys(sites).length === 0) {
    throw new Error('[api-proxy] leads.sites must define at least one site');
  }

  const normalizedSites = {};
  const allowedOrigins = new Set();
  for (const [siteId, site] of Object.entries(sites)) {
    if (!/^[a-z0-9][a-z0-9.-]{0,62}$/.test(siteId)) {
      throw new Error(`[api-proxy] Invalid lead site id '${siteId}'`);
    }
    if (!site || typeof site !== 'object' || Array.isArray(site)) {
      throw new Error(`[api-proxy] Invalid lead site config for '${siteId}'`);
    }
    const origins = (Array.isArray(site.origins) ? site.origins : [])
      .map((origin) => String(origin ?? '').trim())
      .filter(Boolean);
    const to = (Array.isArray(site.to) ? site.to : [])
      .map((address) => String(address ?? '').trim())
      .filter(Boolean);
    if (origins.length === 0) throw new Error(`[api-proxy] Lead site '${siteId}' needs origins`);
    if (to.length === 0) throw new Error(`[api-proxy] Lead site '${siteId}' needs to`);
    for (const origin of origins) {
      if (!/^https?:\/\/[^/\s]+$/.test(origin)) {
        throw new Error(`[api-proxy] Lead site '${siteId}' origin '${origin}' must be scheme://host`);
      }
      allowedOrigins.add(origin);
    }
    for (const address of to) {
      if (!isValidEmail(address)) throw new Error(`[api-proxy] Lead site '${siteId}' has invalid recipient`);
    }
    normalizedSites[siteId] = {
      label: String(site.label ?? siteId).trim() || siteId,
      origins,
      to,
    };
  }

  return {
    enabled: true,
    smtp: normalizedSmtp,
    rateLimit: { perHour, globalPerHour },
    sites: normalizedSites,
    allowedOrigins: [...allowedOrigins],
  };
}

function isAppRouteEnabled(appId) {
  const appConfig = config.apps[appId];
  return Boolean(appConfig && appConfig.enabled !== false);
}

function buildHooksUrl(baseUrl) {
  const root = String(baseUrl ?? '').replace(/\/$/, '');
  return `${root}/hooks/agent`;
}

function buildGmailForwardUrl(agentBaseUrl, forwardPort) {
  let baseUrl;
  try {
    baseUrl = new URL(String(agentBaseUrl ?? ''));
  } catch {
    throw new Error(`[api-proxy] Invalid agent url '${agentBaseUrl}' for Gmail forwarding`);
  }

  baseUrl.protocol = 'http:';
  baseUrl.port = String(forwardPort);
  baseUrl.pathname = GMAIL_FORWARD_PATH;
  baseUrl.search = '';
  baseUrl.hash = '';
  return baseUrl.toString();
}

function getAuthScheme(value) {
  if (!value) return 'none';
  const trimmed = String(value).trim();
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('bearer ')) return 'bearer';
  return 'raw';
}

function extractBearerToken(value) {
  if (!value) return '';
  const trimmed = String(value).trim();
  if (!trimmed) return '';

  const lower = trimmed.toLowerCase();
  if (lower.startsWith('bearer ')) {
    return trimmed.slice(7).trim();
  }

  return trimmed;
}

function authorizationMatches(provided, expected) {
  if (!provided || !expected) return false;

  const providedTrimmed = String(provided).trim();
  const expectedTrimmed = String(expected).trim();

  if (providedTrimmed === expectedTrimmed) {
    return true;
  }

  const providedToken = extractBearerToken(providedTrimmed);
  const expectedToken = extractBearerToken(expectedTrimmed);

  if (!providedToken || !expectedToken) {
    return false;
  }

  return providedToken === expectedToken;
}

async function handleKrispWebhook(c) {
  const path = new URL(c.req.url).pathname;
  const routeAgentId = String(c.req.param('agentId') ?? '').trim();
  const notetakerId = String(c.req.param('notetakerId') ?? '').trim();
  if (notetakerId !== 'krisp') {
    log('warn', `[api-proxy] invalid_notetaker app=krisp path=${path} notetaker_id=${notetakerId || 'none'}`);
    return c.json({ ok: false, error: 'invalid_notetaker' }, 400);
  }

  const appConfig = config.apps.krisp;
  const agentConfig = config.agents[routeAgentId];
  const routeAuthConfig = appConfig.agents?.[routeAgentId];
  const expectedAuthorization = routeAuthConfig?.incomingAuthorization;

  if (!agentConfig || !expectedAuthorization) {
    log('warn', `[api-proxy] unknown_agent app=krisp path=${path} route_agent=${routeAgentId || 'none'}`);
    return c.json({ ok: false, error: 'unknown_agent' }, 404);
  }

  const providedAuth = c.req.header('authorization');
  if (!authorizationMatches(providedAuth, expectedAuthorization)) {
    if (shouldLog('debug')) {
      const providedScheme = getAuthScheme(providedAuth);
      const expectedScheme = getAuthScheme(expectedAuthorization);
      const providedLen = providedAuth ? providedAuth.trim().length : 0;
      const expectedLen = expectedAuthorization.trim().length;
      log('debug', `[api-proxy] auth_mismatch app=krisp auth_scope=agent:${routeAgentId} provided_scheme=${providedScheme} expected_scheme=${expectedScheme} provided_len=${providedLen} expected_len=${expectedLen}`);
    }

    log('warn', `[api-proxy] unauthorized app=krisp reason=authorization path=${path}`);
    return c.json({ ok: false, error: 'unauthorized' }, 401);
  }

  const body = await c.req.arrayBuffer();
  const message = toUtf8(body);
  logDebugPayload('incoming_payload', {
    app: 'krisp',
    path,
    routeAgentId,
    bytes: body.byteLength,
    bodyPreview: previewText(message),
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FORWARD_TIMEOUT_MS);

  try {
    const payload = JSON.stringify({
      name: APP_DEFINITIONS.krisp.payloadName,
      message,
      sessionKey: APP_DEFINITIONS.krisp.sessionKey,
      wakeMode: 'now',
      deliver: false,
    });

    logDebugPayload('forward_payload', {
      app: 'krisp',
      routeAgentId,
      ...buildForwardEnvelopeDebug(payload),
    });

    const upstream = await forwardToAgent(agentConfig, payload, controller.signal);

    log('info', `[api-proxy] app=krisp route_agent=${routeAgentId} status=${upstream.status} bytes=${body.byteLength}`);
    return upstream;
  } catch (error) {
    const code = error?.name === 'AbortError' ? 504 : 502;
    const messageText = error instanceof Error ? error.message : 'forward request failed';
    log('error', `[api-proxy] app=krisp route_agent=${routeAgentId} error=${messageText}`);
    return c.json({ ok: false, error: messageText }, code);
  } finally {
    clearTimeout(timeout);
  }
}

function isValidGithubPathSegment(value) {
  return /^[A-Za-z0-9._-]{1,200}$/.test(value);
}

function verifyGithubSignature(rawBody, signatureHeader, webhookSecret) {
  const signature = String(signatureHeader ?? '').trim();
  if (!signature.toLowerCase().startsWith('sha256=')) return false;

  const providedHex = signature.slice(7).trim();
  if (!/^[A-Fa-f0-9]{64}$/.test(providedHex)) return false;

  const expectedHex = createHmac('sha256', webhookSecret).update(rawBody).digest('hex');
  const provided = Buffer.from(providedHex, 'hex');
  const expected = Buffer.from(expectedHex, 'hex');

  if (provided.length !== expected.length) return false;
  return timingSafeEqual(provided, expected);
}

async function handleGithubWebhook(c) {
  const path = new URL(c.req.url).pathname;
  const owner = String(c.req.param('owner') ?? '').trim();
  const repo = String(c.req.param('repo') ?? '').trim();
  const appConfig = config.apps.github;

  if (!appConfig) {
    log('warn', `[api-proxy] github_not_configured path=${path}`);
    return c.json({ ok: false, error: 'not_configured' }, 404);
  }

  if (!owner || !isValidGithubPathSegment(owner) || !repo || !isValidGithubPathSegment(repo)) {
    log('warn', `[api-proxy] invalid_repository path=${path} owner=${owner || 'none'} repo=${repo || 'none'}`);
    return c.json({ ok: false, error: 'invalid_repository' }, 400);
  }

  const body = await c.req.arrayBuffer();
  const rawBody = Buffer.from(body);
  const signatureHeader = c.req.header('x-hub-signature-256');

  if (!verifyGithubSignature(rawBody, signatureHeader, appConfig.webhookSecret)) {
    log('warn', `[api-proxy] unauthorized app=github owner=${owner} repo=${repo} reason=signature_invalid`);
    return c.json({ ok: false, error: 'unauthorized' }, 401);
  }

  const event = String(c.req.header('x-github-event') ?? '').trim() || 'unknown';
  const delivery = String(c.req.header('x-github-delivery') ?? '').trim();
  const rawMessage = toUtf8(rawBody);

  let parsedPayload;
  try {
    parsedPayload = JSON.parse(rawMessage);
  } catch {
    parsedPayload = rawMessage;
  }

  const action = typeof parsedPayload === 'object' && parsedPayload !== null
    ? String(parsedPayload.action ?? '').trim()
    : '';

  logDebugPayload('incoming_payload', {
    app: 'github',
    path,
    owner,
    repo,
    event,
    action,
    delivery,
    sessionKey: appConfig.sessionKey,
    bytes: body.byteLength,
    bodyPreview: previewText(rawMessage),
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FORWARD_TIMEOUT_MS);

  try {
    const message = JSON.stringify({
      source: 'github',
      owner,
      repo,
      repository: `${owner}/${repo}`,
      event,
      action,
      delivery,
      payload: parsedPayload,
    });

    const payload = JSON.stringify({
      name: `github:${owner}/${repo}`,
      message,
      sessionKey: appConfig.sessionKey,
      wakeMode: 'now',
      deliver: true,
    });

    logDebugPayload('forward_payload', {
      app: 'github',
      owner,
      repo,
      event,
      action,
      targetAgent: appConfig.targetAgent,
      ...buildForwardEnvelopeDebug(payload),
    });

    const agentConfig = config.agents[appConfig.targetAgent];
    const upstream = await forwardToAgent(agentConfig, payload, controller.signal);

    log('info', `[api-proxy] app=github owner=${owner} repo=${repo} event=${event} action=${action || 'none'} agent=${appConfig.targetAgent} sessionKey=${appConfig.sessionKey} status=${upstream.status} bytes=${body.byteLength}`);
    return upstream;
  } catch (error) {
    const code = error?.name === 'AbortError' ? 504 : 502;
    const messageText = error instanceof Error ? error.message : 'forward request failed';
    log('error', `[api-proxy] app=github owner=${owner} repo=${repo} event=${event} error=${messageText}`);
    return c.json({ ok: false, error: messageText }, code);
  } finally {
    clearTimeout(timeout);
  }
}

async function handleWebformWebhook(c) {
  const path = new URL(c.req.url).pathname;
  const agentId = String(c.req.param('agentId') ?? '').trim();
  const formId = String(c.req.param('formId') ?? '').trim();
  const agentConfig = config.agents[agentId];

  if (!agentConfig) {
    log('warn', `[api-proxy] unknown_agent path=${path} agent=${agentId || 'none'}`);
    return c.json({ ok: false, error: 'unknown_agent' }, 404);
  }

  if (!formId) {
    log('warn', `[api-proxy] missing_form_id path=${path} agent=${agentId}`);
    return c.json({ ok: false, error: 'missing_form_id' }, 400);
  }

  const body = await c.req.arrayBuffer();
  const message = toUtf8(body);
  logDebugPayload('incoming_payload', {
    app: 'webform',
    path,
    formId,
    agentId,
    bytes: body.byteLength,
    bodyPreview: previewText(message),
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FORWARD_TIMEOUT_MS);

  try {
    const payload = JSON.stringify({
      name: `webform:${formId}`,
      message,
      sessionKey: `hook:webform:${formId}`,
      wakeMode: 'next-heartbeat',
      deliver: false,
    });

    logDebugPayload('forward_payload', {
      app: 'webform',
      ...buildForwardEnvelopeDebug(payload),
    });

    const upstream = await forwardToAgent(agentConfig, payload, controller.signal);
    log('info', `[api-proxy] app=webform form=${formId} agent=${agentId} status=${upstream.status} bytes=${body.byteLength}`);
    return upstream;
  } catch (error) {
    const code = error?.name === 'AbortError' ? 504 : 502;
    const messageText = error instanceof Error ? error.message : 'forward request failed';
    log('error', `[api-proxy] app=webform form=${formId} agent=${agentId} error=${messageText}`);
    return c.json({ ok: false, error: messageText }, code);
  } finally {
    clearTimeout(timeout);
  }
}

// Todoist signs the raw body with the registered app's client secret and sends
// the digest base64-encoded (GitHub uses hex, hence a separate verifier).
export function verifyTodoistSignature(rawBody, signatureHeader, clientSecret) {
  const provided = String(signatureHeader ?? '').trim();
  if (!/^[A-Za-z0-9+/]{43}=$/.test(provided)) return false;

  const expected = createHmac('sha256', clientSecret).update(rawBody).digest('base64');
  const providedBuffer = Buffer.from(provided, 'base64');
  const expectedBuffer = Buffer.from(expected, 'base64');

  if (providedBuffer.length !== expectedBuffer.length) return false;
  return timingSafeEqual(providedBuffer, expectedBuffer);
}

async function handleTodoistWebhook(c) {
  const path = new URL(c.req.url).pathname;
  const agentId = String(c.req.param('agentId') ?? '').trim();
  const accountId = String(c.req.param('accountId') ?? '').trim();
  const agentConfig = config.agents[agentId];
  const accountConfig = config.apps.todoist?.agents?.[agentId]?.accounts?.[accountId];

  if (!agentConfig) {
    log('warn', `[api-proxy] unknown_agent path=${path} agent=${agentId || 'none'}`);
    return c.json({ ok: false, error: 'unknown_agent' }, 404);
  }

  if (!accountConfig) {
    log('warn', `[api-proxy] unknown_todoist_account path=${path} agent=${agentId} account=${accountId || 'none'}`);
    return c.json({ ok: false, error: 'unknown_account' }, 404);
  }

  const body = await c.req.arrayBuffer();
  const rawBody = Buffer.from(body);

  if (!verifyTodoistSignature(rawBody, c.req.header('x-todoist-hmac-sha256'), accountConfig.clientSecret)) {
    log('warn', `[api-proxy] invalid_signature app=todoist agent=${agentId} account=${accountId}`);
    return c.json({ ok: false, error: 'invalid_signature' }, 401);
  }

  const rawText = toUtf8(rawBody);
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    log('warn', `[api-proxy] invalid_json app=todoist agent=${agentId} account=${accountId}`);
    return c.json({ ok: false, error: 'invalid_json' }, 400);
  }

  const event = String(parsed?.event_name ?? '').trim() || 'unknown';
  // Re-deliveries reuse the delivery id, so the agent dedupes on it.
  const delivery = String(c.req.header('x-todoist-delivery-id') ?? '').trim();

  logDebugPayload('incoming_payload', {
    app: 'todoist',
    path,
    agentId,
    accountId,
    event,
    delivery,
    bytes: rawBody.byteLength,
    bodyPreview: previewText(rawText),
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FORWARD_TIMEOUT_MS);

  try {
    const payload = JSON.stringify({
      name: `todoist:${event}`,
      message: JSON.stringify({
        source: 'todoist',
        account: accountId,
        event,
        delivery,
        payload: parsed,
      }),
      sessionKey: `hook:todoist:${accountId}`,
      wakeMode: 'next-heartbeat',
      deliver: false,
    });

    logDebugPayload('forward_payload', {
      app: 'todoist',
      ...buildForwardEnvelopeDebug(payload),
    });

    const upstream = await forwardToAgent(agentConfig, payload, controller.signal);
    log('info', `[api-proxy] app=todoist agent=${agentId} account=${accountId} event=${event} delivery=${delivery || 'none'} status=${upstream.status} bytes=${rawBody.byteLength}`);

    // Todoist retries anything that is not a 200 (15 min apart, 3 attempts).
    // The agent answers 202, so map upstream success to 200 and let a genuine
    // upstream failure surface as 502 to earn a retry.
    if (upstream.status >= 200 && upstream.status < 300) {
      return c.json({ ok: true }, 200);
    }

    log('warn', `[api-proxy] app=todoist upstream_rejected agent=${agentId} account=${accountId} status=${upstream.status}`);
    return c.json({ ok: false, error: 'upstream_rejected' }, 502);
  } catch (error) {
    const code = error?.name === 'AbortError' ? 504 : 502;
    const messageText = error instanceof Error ? error.message : 'forward request failed';
    log('error', `[api-proxy] app=todoist agent=${agentId} account=${accountId} event=${event} error=${messageText}`);
    return c.json({ ok: false, error: messageText }, code);
  } finally {
    clearTimeout(timeout);
  }
}

async function handleGmailWebhook(c) {
  const path = new URL(c.req.url).pathname;
  const agentId = String(c.req.param('agentId') ?? '').trim();
  const subscription = String(c.req.param('subscription') ?? '').trim();
  const agentConfig = config.agents[agentId];
  const subscriptionEntry = agentConfig?.apps?.gmail?.subscriptions?.[subscription];

  if (!agentConfig) {
    log('warn', `[api-proxy] unknown_agent path=${path} agent=${agentId || 'none'}`);
    return c.json({ ok: false, error: 'unknown_agent' }, 404);
  }

  if (!subscriptionEntry) {
    log('warn', `[api-proxy] unknown_subscription path=${path} agent=${agentId} subscription=${subscription || 'none'}`);
    return c.json({ ok: false, error: 'unknown_subscription' }, 404);
  }

  const authHeader = c.req.header('authorization') ?? '';
  const jwt = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!jwt) {
    log('warn', `[api-proxy] unauthorized app=gmail agent=${agentId} subscription=${subscription} reason=missing_jwt`);
    return c.json({ ok: false, error: 'unauthorized' }, 401);
  }

  try {
    const audience = `https://api.namche.ai/v1/webhooks/agents/${agentId}/gmail/${subscription}`;
    const { payload } = await jwtVerify(jwt, GOOGLE_JWKS, {
      issuer: 'https://accounts.google.com',
      audience,
    });
    if (payload.email !== subscriptionEntry.oidcEmail) {
      log('warn', `[api-proxy] unauthorized app=gmail agent=${agentId} subscription=${subscription} reason=email_mismatch got=${payload.email}`);
      return c.json({ ok: false, error: 'unauthorized' }, 401);
    }
  } catch (err) {
    log('warn', `[api-proxy] unauthorized app=gmail agent=${agentId} subscription=${subscription} reason=jwt_invalid err=${err?.message}`);
    return c.json({ ok: false, error: 'unauthorized' }, 401);
  }

  const body = await c.req.arrayBuffer();
  const bodyBuffer = Buffer.from(body);
  logDebugPayload('incoming_payload', {
    app: 'gmail',
    path,
    agentId,
    subscription,
    bytes: body.byteLength,
    contentType: c.req.header('content-type') ?? 'application/json',
    bodyPreview: previewText(toUtf8(bodyBuffer)),
  });

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FORWARD_TIMEOUT_MS);

  try {
    logDebugPayload('forward_payload', {
      app: 'gmail',
      agentId,
      subscription,
      forwardPort: subscriptionEntry.forwardPort,
      targetUrl: subscriptionEntry.forwardUrl,
      authScheme: 'x-gog-token',
      bytes: body.byteLength,
      contentType: c.req.header('content-type') ?? 'application/json',
      bodyPreview: previewText(toUtf8(bodyBuffer)),
    });

    const upstream = await fetch(subscriptionEntry.forwardUrl, {
      method: 'POST',
      headers: {
        'content-type': c.req.header('content-type') ?? 'application/json',
        'x-gog-token': subscriptionEntry.token,
        'x-api-proxy': 'api-proxy',
      },
      body,
      signal: controller.signal,
    });

    const responseBody = await upstream.arrayBuffer();
    log('info', `[api-proxy] app=gmail agent=${agentId} subscription=${subscription} port=${subscriptionEntry.forwardPort} status=${upstream.status} bytes=${body.byteLength}`);
    return new Response(responseBody, { status: upstream.status });
  } catch (error) {
    const code = error?.name === 'AbortError' ? 504 : 502;
    const messageText = error instanceof Error ? error.message : 'forward request failed';
    log('error', `[api-proxy] app=gmail agent=${agentId} subscription=${subscription} error=${messageText}`);
    return c.json({ ok: false, error: messageText }, code);
  } finally {
    clearTimeout(timeout);
  }
}

async function forwardToAgent(agentConfig, payload, signal) {
  const url = buildHooksUrl(agentConfig.url);
  const upstream = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: agentConfig.openclawHooksToken,
      'content-type': 'application/json',
      'x-api-proxy': 'api-proxy',
    },
    body: payload,
    signal,
  });

  const responseBody = await upstream.arrayBuffer();
  const responseHeaders = new Headers();
  const contentType = upstream.headers.get('content-type');

  if (contentType) {
    responseHeaders.set('content-type', contentType);
  }

  return new Response(responseBody, { status: upstream.status, headers: responseHeaders });
}

// ---------------------------------------------------------------------------
// Leads: POST /v1/lead
//
// Public sites send pilot, contact and demo requests here. Nothing is stored on
// this host: every accepted lead becomes one plain-text mail to the site's
// recipients (Reply-To is the person who sent it). Logs carry site, kind and
// outcome only, never the person's data.

function isValidEmail(value) {
  const text = String(value ?? '');
  return text.length <= 254 && /^[^\s@<>()",;:\\]+@[^\s@<>()",;:\\]+\.[^\s@<>()",;:\\]+$/.test(text);
}

function singleLine(value) {
  return String(value ?? '').replace(/[\r\n\t\u2028\u2029]+/g, ' ').trim();
}

const leadRateBuckets = new Map();

function leadRateAllowed(key, limit, now) {
  const since = now - LEAD_RATE_WINDOW_MS;
  const stamps = (leadRateBuckets.get(key) ?? []).filter((stamp) => stamp > since);
  if (stamps.length >= limit) {
    leadRateBuckets.set(key, stamps);
    return false;
  }
  stamps.push(now);
  leadRateBuckets.set(key, stamps);
  return true;
}

function pruneLeadRateBuckets(now) {
  const since = now - LEAD_RATE_WINDOW_MS;
  for (const [key, stamps] of leadRateBuckets) {
    if (!stamps.some((stamp) => stamp > since)) leadRateBuckets.delete(key);
  }
}

export function resetLeadRateLimits() {
  leadRateBuckets.clear();
}

let leadTransport = null;

function getLeadTransport() {
  if (!leadTransport) {
    const { host, port, user, password } = config.leads.smtp;
    leadTransport = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      requireTLS: port !== 465,
      auth: user ? { user, pass: password } : undefined,
      connectionTimeout: LEAD_SMTP_TIMEOUT_MS,
      greetingTimeout: LEAD_SMTP_TIMEOUT_MS,
      socketTimeout: LEAD_SMTP_TIMEOUT_MS,
    });
  }
  return leadTransport;
}

// Tests replace the SMTP transport with an in-memory one.
export function setLeadTransport(transport) {
  leadTransport = transport;
}

// Returns { lead } or { error }. Unknown keys are ignored; site-specific
// extras go into `fields`.
export function parseLead(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'invalid_body' };

  const site = String(body.site ?? '').trim();
  if (!site) return { error: 'missing_site' };

  const email = String(body.email ?? '').trim();
  if (!isValidEmail(email)) return { error: 'invalid_email' };

  const kind = String(body.kind ?? 'lead').trim() || 'lead';
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(kind)) return { error: 'invalid_kind' };

  const lead = { site, kind, email, honeypot: false };
  for (const [key, max] of Object.entries(LEAD_FIELD_LIMITS)) {
    const value = body[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string') return { error: `invalid_${key}` };
    const text = key === 'message' ? value.replace(/\r\n?/g, '\n').trim() : singleLine(value);
    if (text.length > max) return { error: `invalid_${key}` };
    if (text) lead[key] = text;
  }

  const fields = body.fields ?? {};
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return { error: 'invalid_fields' };
  const entries = Object.entries(fields);
  if (entries.length > LEAD_EXTRA_MAX_KEYS) return { error: 'invalid_fields' };
  lead.fields = {};
  for (const [key, value] of entries) {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(key)) return { error: 'invalid_fields' };
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      return { error: 'invalid_fields' };
    }
    const text = singleLine(value);
    if (text.length > LEAD_EXTRA_MAX_CHARS) return { error: 'invalid_fields' };
    if (text) lead.fields[key] = text;
  }

  // Honeypot: a hidden input named `website` that people leave empty.
  if (typeof body.website === 'string' ? body.website.trim() !== '' : body.website !== undefined && body.website !== null) {
    lead.honeypot = true;
  }

  return { lead };
}

export function buildLeadMail(lead, siteConfig, origin, receivedAt) {
  const who = lead.organization || lead.name || lead.email;
  const subject = singleLine(`[${siteConfig.label}] ${lead.kind}: ${who}`).slice(0, 200);
  const row = (label, value) => `${`${label}:`.padEnd(14)}${value}`;
  const lines = [`Neue Anfrage über ${siteConfig.label} (${lead.kind})`, '', row('E-Mail', lead.email)];
  if (lead.name) lines.push(row('Name', lead.name));
  if (lead.organization) lines.push(row('Organisation', lead.organization));
  if (lead.phone) lines.push(row('Telefon', lead.phone));
  for (const [key, value] of Object.entries(lead.fields)) lines.push(row(key, value));
  if (lead.message) lines.push('', 'Nachricht:', lead.message);
  lines.push(
    '',
    '--',
    row('Seite', lead.page || '-'),
    row('Origin', origin),
    row('Eingang', receivedAt.toISOString()),
    row('Website', lead.site),
    '',
    'Antworten geht direkt an die anfragende Person (Reply-To).',
  );

  return {
    from: config.leads.smtp.from,
    to: siteConfig.to,
    replyTo: lead.name ? { name: lead.name, address: lead.email } : lead.email,
    subject,
    text: `${lines.join('\n')}\n`,
    headers: { 'X-Namche-Lead-Site': lead.site, 'X-Namche-Lead-Kind': lead.kind },
  };
}

async function handleLead(c) {
  const accepted = () => c.json({ ok: true }, 202);
  const origin = c.req.header('origin') ?? '';

  const declaredLength = Number(c.req.header('content-length') ?? 0);
  if (declaredLength > LEAD_MAX_BODY_BYTES) return c.json({ ok: false, error: 'too_large' }, 413);
  const raw = await c.req.arrayBuffer();
  if (raw.byteLength > LEAD_MAX_BODY_BYTES) return c.json({ ok: false, error: 'too_large' }, 413);

  let body;
  try {
    body = JSON.parse(toUtf8(raw));
  } catch {
    return c.json({ ok: false, error: 'invalid_json' }, 400);
  }

  const { lead, error } = parseLead(body);
  if (error) {
    log('warn', `[api-proxy] app=lead outcome=rejected error=${error}`);
    return c.json({ ok: false, error }, 400);
  }

  const siteConfig = config.leads.sites[lead.site];
  if (!siteConfig) {
    log('warn', `[api-proxy] app=lead outcome=rejected error=unknown_site`);
    return c.json({ ok: false, error: 'unknown_site' }, 400);
  }
  if (!siteConfig.origins.includes(origin)) {
    log('warn', `[api-proxy] app=lead site=${lead.site} outcome=rejected error=origin_not_allowed`);
    return c.json({ ok: false, error: 'origin_not_allowed' }, 403);
  }

  if (lead.honeypot) {
    log('info', `[api-proxy] app=lead site=${lead.site} kind=${lead.kind} outcome=dropped reason=honeypot`);
    return accepted();
  }

  const now = Date.now();
  pruneLeadRateBuckets(now);
  const ip = singleLine(c.req.header('x-real-ip') ?? '') || 'unknown';
  const { perHour, globalPerHour } = config.leads.rateLimit;
  const withinLimits = leadRateAllowed(`ip:${ip}`, perHour, now)
    && leadRateAllowed(`email:${lead.email.toLowerCase()}`, perHour, now)
    && leadRateAllowed('global', globalPerHour, now);
  if (!withinLimits) {
    log('warn', `[api-proxy] app=lead site=${lead.site} kind=${lead.kind} outcome=dropped reason=rate_limit`);
    return accepted();
  }

  try {
    await getLeadTransport().sendMail(buildLeadMail(lead, siteConfig, origin, new Date(now)));
  } catch (sendError) {
    const reason = singleLine(sendError?.code ?? 'send_failed');
    log('error', `[api-proxy] app=lead site=${lead.site} kind=${lead.kind} outcome=failed error=${reason}`);
    return c.json({ ok: false, error: 'delivery_failed' }, 502);
  }

  log('info', `[api-proxy] app=lead site=${lead.site} kind=${lead.kind} outcome=sent`);
  return accepted();
}

export { app };
