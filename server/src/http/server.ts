import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { routePath } from 'hono/route';
import { serveStatic } from '@hono/node-server/serve-static';
import * as Sentry from '@sentry/hono/node';
import { sentry } from '@sentry/hono/node';
import type { DB } from '../db.js';
import { SessionStore } from '../auth/session-store.js';
import { ProtonAuth } from '../auth/srp.js';
import { ProtonApi } from '../auth/proton-api.js';
import { PasskeyStore } from '../auth/passkey-store.js';
import { AtRestCipher } from '../crypto/at-rest.js';
import { authRoutes } from './routes-auth.js';
import { passkeyRoutes } from './routes-passkeys.js';
import { driveRoutes } from './routes-drive.js';
import { documentRoutes, folderRoutes, settingsRoutes } from './routes-documents.js';
import type { Pipeline } from '../documents/pipeline.js';
import { COOKIE_MODE, type AuthMode } from './middleware.js';
import { logger } from '../logger.js';
import { errorName } from '../observability/error-name.js';

export interface AppDeps {
  db: DB;
  encryptionKey: string;
  protonAuth?: ProtonAuth;
  protonApiBaseUrl?: string;
  appVersion?: string;
  secureCookie?: boolean;
  pwaDistPath?: string;
  pipeline?: Pipeline;
  /** Header mode signs requests in by the proxy's Remote-User; cookie mode by default. */
  authMode?: AuthMode;
}

export function createApp(deps: AppDeps): Hono {
  const store = new SessionStore(deps.db, deps.encryptionKey);
  const authMode = deps.authMode ?? COOKIE_MODE;
  const passkeys = new PasskeyStore(deps.db, new AtRestCipher(deps.encryptionKey, 'passkeys'));
  const protonAuth = deps.protonAuth ?? new ProtonAuth(
    new ProtonApi(deps.protonApiBaseUrl ?? 'https://mail.proton.me/api', deps.appVersion ?? 'external-drive-docscanner@0.1.0'),
  );

  const app = new Hono();
  // Reports errors a route threw. Must precede app.route() so sub-apps are
  // covered. Mounted only when a DSN initialized Sentry: the middleware
  // console.warns on every createApp otherwise, and without a DSN behaviour
  // must be unchanged. The default filter skips any thrown error whose
  // `status` is 3xx/4xx, so a ProtonApiError(429) escaping a route would be an
  // unreported 500; only Hono's own HTTPExceptions are deliberate responses.
  if (Sentry.isInitialized()) {
    app.use(sentry(app, { shouldHandleError: (e) => !(e instanceof HTTPException) || e.status >= 500 }));
  }
  // Replaces Hono's default handler, which console.errors the whole error: a
  // message can quote document or folder names. Reporting is unaffected: Hono
  // sets c.error before calling this, and the Sentry middleware captures it
  // from there (its beforeSend scrubbing applies as before).
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    logger.error({ errName: errorName(err), method: c.req.method, route: routePath(c) }, 'unhandled route error');
    return c.json({ error: 'internal' }, 500);
  });
  // Nothing may frame the app, on any response (API, static, fallback, error):
  // a page on another host, even a sibling subdomain the proxy also serves,
  // could otherwise lay the app under its own content and have Approve or
  // Sign out clicked. Those clicks are same-origin requests, so the header-mode
  // Sec-Fetch-Site check can't tell them apart. A frame-ancestors-only policy
  // restricts nothing else; X-Frame-Options covers browsers without CSP 2.
  app.use('*', async (c, next) => {
    await next();
    c.res.headers.set('Content-Security-Policy', "frame-ancestors 'none'");
    c.res.headers.set('X-Frame-Options', 'DENY');
  });
  app.get('/api/health', (c) => c.json({ ok: true }));
  app.route('/api/auth', authRoutes({
    store,
    protonAuth,
    db: deps.db,
    encryptionKey: deps.encryptionKey,
    passkeys,
    authMode,
    clearAccountData: () => deps.pipeline?.clearAccountData(),
    appVersion: deps.appVersion,
    secureCookie: deps.secureCookie,
  }));
  app.route('/api/passkeys', passkeyRoutes({ db: deps.db, store, passkeys, authMode }));
  app.route('/api/drive', driveRoutes({ db: deps.db, store, authMode }));
  if (deps.pipeline) {
    const pipelineDeps = { store, pipeline: deps.pipeline, authMode };
    app.route('/api/documents', documentRoutes(pipelineDeps));
    app.route('/api/folders', folderRoutes(pipelineDeps));
    app.route('/api/settings', settingsRoutes(pipelineDeps));
  }

  if (deps.pwaDistPath) {
    const root = deps.pwaDistPath;
    app.use('/*', serveStatic({ root }));
    app.get('*', serveStatic({ path: `${root}/index.html` }));
  }

  return app;
}
