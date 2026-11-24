import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { HttpError, reportError, type Report } from '../types.ts';
import { ExpiringMap } from './expiring-map.ts';
import { AccountExists, MAX_WALLETS, statements, tooManyWallets, validHandle, type Accounts } from './accounts.ts';
import { Gateway } from './ledger.ts';
import type { SignedRequests } from './signed.ts';
import { Meter } from './meter.ts';
import { endToEndHeaders } from './upstream.ts';

// Bound untrusted buffered envelopes in the process that also settles credits.
export const MAX_BODY_BYTES = 1_048_576;

export function createRelayServer(gateway: Gateway, options: { publicUrl: string; report: Report; now?: () => number; allowedOrigin?: string; signedRequests?: SignedRequests; clientIpHeader?: string; sponsoredPerDay?: number; accounts?: Accounts }) {
  const now = options.now ?? Date.now;
  const ipLimits = new ExpiringMap<{ count: number }>(60_000, now);
  const origin = new URL(options.publicUrl).origin;
  const json = (res: ServerResponse, status: number, value: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value));
  };
  const body = async (req: IncomingMessage) => {
    const tooLarge = () => new HttpError(413, 'body_too_large', 'Request body exceeds 1 MiB');
    if (Number(req.headers['content-length']) > MAX_BODY_BYTES) { req.pause(); throw tooLarge(); }
    const chunks: Buffer[] = [];
    let bytes = 0;
    // Leaving this iterator must not destroy the socket before the 413 is sent.
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      bytes += chunk.length;
      if (bytes > MAX_BODY_BYTES) { req.pause(); throw tooLarge(); }
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
  };
  const limitIp = (req: IncomingMessage) => {
    // Behind a tunnel every socket is the proxy's; only a configured header names the client.
    const forwarded = options.clientIpHeader ? req.headers[options.clientIpHeader.toLowerCase()] : undefined;
    const ip = typeof forwarded === 'string' && forwarded ? forwarded : req.socket.remoteAddress ?? '';
    let window = ipLimits.get(ip);
    if (!window) { window = { count: 0 }; ipLimits.set(ip, window); }
    if (window.count >= 30) throw new HttpError(429, 'read_rate_limit', 'Limit: 30 requests per minute per IP');
    window.count += 1;
  };
  // Key revocation, Rhea withdrawals and intents are transactions the operator pays for on behalf
  // of a caller who pays nothing. One shared daily count bounds that spend however many callers there are.
  const sponsored = { day: -1, count: 0 };
  const sponsor = () => {
    const day = Math.floor(now() / 86_400_000);
    if (sponsored.day !== day) { sponsored.day = day; sponsored.count = 0; }
    if (sponsored.count >= (options.sponsoredPerDay ?? 50)) throw new HttpError(429, 'sponsored_limit', 'Daily limit for operator-paid transactions reached; retry tomorrow');
    sponsored.count += 1;
  };
  const pipe = async (source: IncomingMessage, res: ServerResponse, onBytes: (chunk: Buffer) => void) => {
    for await (const bytes of source) {
      const chunk = Buffer.from(bytes); onBytes(chunk);
      if (!res.destroyed && !res.writableEnded && !res.write(chunk)) {
        await new Promise<void>((resolve, reject) => {
          const cleanup = () => {
            res.off('drain', done); res.off('close', done);
            source.off('error', failed); source.off('close', closed);
          };
          const done = () => { cleanup(); resolve(); };
          const failed = (error: Error) => { cleanup(); reject(error); };
          const closed = () => { if (source.readableEnded) done(); else failed(new HttpError(502, 'upstream_closed', 'Upstream response closed')); };
          res.once('drain', done); res.once('close', done);
          source.once('error', failed); source.once('close', closed);
        });
      }
    }
  };
  return createServer(async (req, res) => {
    res.setHeader('access-control-allow-origin', options.allowedOrigin ?? origin);
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    // The origin is pinned above. A preflight is answered with the headers it asks for: NEAR AI's SDK, and the
    // OpenAI client inside it, add their own (x-stainless-*), and a fixed list blocks private mode in a browser.
    res.setHeader('access-control-allow-headers', String(req.headers['access-control-request-headers'] || 'Authorization, Content-Type, X-Signing-Algo, X-Client-Pub-Key, X-Model-Pub-Key, X-Encryption-Version, X-Encrypt-All-Fields, x-no-aliasing'));
    res.setHeader('access-control-expose-headers', 'Inference-Id, X-InferNear-Billing, X-InferNear-Free-Remaining');
    try {
      const url = new URL(req.url ?? '/', origin);
      const path = url.pathname;
      if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
      if (req.method === 'GET' && path === '/auth/nonce') { json(res, 200, { nonce: gateway.auth.nonce() }); return; }
      if (req.method === 'POST' && (path === '/keys' || path === '/keys/revoke')) {
        limitIp(req);
        let proof;
        const raw = await body(req);
        try { proof = JSON.parse(raw.toString()); } catch { throw new HttpError(401, 'invalid_api_key', 'Bad, expired or revoked credentials'); }
        const user = await gateway.auth.walletProof(proof);
        if (path === '/keys') {
          const account = options.accounts?.of(user) ?? null;
          json(res, 200, { ...await gateway.issue(user), ...(options.accounts ? { account } : {}) }); return;
        }
        sponsor();
        json(res, 200, await gateway.revoke(user)); return;
      }
      if (req.method === 'POST' && (path === '/accounts' || path.startsWith('/accounts/'))) {
        // Handles, UIDs and linked wallets live in this relay, not on chain. Every route takes a
        // fresh wallet signature naming its action; none sends a transaction.
        const accounts = options.accounts;
        if (!accounts) throw new HttpError(404, 'accounts_disabled', 'Accounts are not enabled on this relay');
        limitIp(req);
        const raw = await body(req);
        let value: { handle?: unknown; ticket?: unknown };
        try { value = JSON.parse(raw.toString()); } catch { throw new HttpError(400, 'invalid_json', 'Expected JSON'); }
        const proof = (statement: string) => gateway.auth.walletProof(value, statement);
        if (path === '/accounts/me') { json(res, 200, { account: accounts.of(await proof(statements.signIn)) }); return; }
        if (path === '/accounts') {
          if (!validHandle(value?.handle)) throw new HttpError(400, 'invalid_handle', 'A handle is 3 to 20 characters: a-z, 0-9, - and _, starting and ending with a letter or digit');
          const wallet = await proof(statements.create(value.handle));
          try { json(res, 201, { account: await accounts.create(value.handle, wallet) }); }
          catch (error) {
            // The caller has just proved the wallet is theirs, so they may see the account it already has.
            if (!(error instanceof AccountExists)) throw error;
            json(res, 409, { error: { message: error.message, type: 'invalid_request_error', code: error.code }, account: error.account });
          }
          return;
        }
        if (path === '/accounts/link') {
          const ticket = gateway.auth.readTicket(value?.ticket);
          const account = accounts.byId(ticket.uid);
          if (!account || !account.wallets.includes(ticket.by)) throw new HttpError(401, 'invalid_ticket', 'Bad, expired or used link ticket');
          const wallet = await proof(statements.join(account.handle));
          ticket.redeem();
          json(res, 200, { account: await accounts.link(account.uid, wallet, ticket.by) }); return;
        }
        if (path === '/accounts/link/start' || path === '/accounts/unlink') {
          const handle = typeof value?.handle === 'string' ? value.handle : '';
          const wallet = await proof(path === '/accounts/unlink' ? statements.leave(handle) : statements.invite(handle));
          const account = accounts.of(wallet);
          if (!account || account.handle !== handle) throw new HttpError(404, 'no_account', 'This wallet is not in that account');
          if (path === '/accounts/unlink') { json(res, 200, { account: await accounts.unlink(wallet) }); return; }
          if (account.wallets.length >= MAX_WALLETS) throw tooManyWallets();
          json(res, 200, gateway.auth.ticket(account.uid, wallet)); return;
        }
        throw new HttpError(404, 'not_found', 'Route not found');
      }
      if (req.method === 'GET' && path === '/v1/free-calls') {
        json(res, 200, await gateway.freeCalls(req.headers.authorization)); return;
      }
      if (req.method === 'GET' && path === '/v1/models') {
        json(res, 200, { object: 'list', data: (await gateway.upstream.models()).map(model => model.public) }); return;
      }
      if (req.method === 'GET' && path.startsWith('/v1/models/')) {
        // OpenAI clients look a model up by id (`models.retrieve`); ids contain a slash, sent raw or as %2F.
        let id = '';
        try { id = decodeURIComponent(path.slice('/v1/models/'.length)); } catch { /* not a model id */ }
        const model = (await gateway.upstream.models()).find(m => m.id === id);
        if (!model) throw new HttpError(404, 'model_not_found', 'No such model; GET /v1/models lists the exact ids');
        json(res, 200, model.public); return;
      }
      if (req.method === 'GET' && (path.startsWith('/v1/model/') || path === '/v1/attestation/report' || path.startsWith('/v1/signature/'))) {
        if (req.headers.authorization) await gateway.authenticate(req.headers.authorization);
        else limitIp(req);
        const upstream = await gateway.upstream.request(path.slice(3) + url.search, 'GET', req.headers);
        res.writeHead(upstream.statusCode ?? 502, endToEndHeaders(upstream.headers));
        await pipe(upstream, res, () => {}); res.end(); return;
      }
      if (req.method === 'POST' && (path === '/rhea/withdraw' || path === '/intents/execute')) {
        // These gas-paying routes always use the shared socket-IP bucket, even with an API key.
        limitIp(req);
        const raw = await body(req);
        let value: unknown;
        try { value = JSON.parse(raw.toString()); } catch { throw new HttpError(400, 'invalid_json', 'Expected signed request JSON'); }
        if (!options.signedRequests) throw new HttpError(503, 'service_unavailable', 'Signed routes unavailable');
        json(res, 200, path === '/rhea/withdraw' ? await options.signedRequests.withdraw(value, sponsor) : await options.signedRequests.execute(value, sponsor)); return;
      }
      if (req.method === 'POST' && path === '/v1/chat/completions') {
        gateway.auth.parse(req.headers.authorization);
        const raw = await body(req);
        const reservation = await gateway.admit(raw, req.headers);
        const meter = new Meter(reservation.streaming);
        let status = 0;
        let id: string | undefined;
        try {
          const upstream = await gateway.upstream.request('/chat/completions' + url.search, 'POST', req.headers, reservation.body);
          status = upstream.statusCode ?? 502;
          id = typeof upstream.headers['inference-id'] === 'string' ? upstream.headers['inference-id'] : undefined;
          res.writeHead(status, { ...endToEndHeaders(upstream.headers), ...gateway.billingHeaders(reservation) });
          await pipe(upstream, res, bytes => meter.push(bytes));
        } finally {
          try { meter.finish(); }
          catch (error) { meter.usage = undefined; reportError(options.report, 'meter_error', error); }
          finally { await gateway.complete(reservation, status, id, meter); }
        }
        res.end(); return;
      }
      throw new HttpError(404, 'not_found', 'Route not found');
    } catch (error) {
      // Method, path and error code only: never the query string, headers or body, which can carry keys or prompts.
      reportError(options.report, 'request_error', error, { method: req.method, path: (req.url ?? '/').split('?')[0].slice(0, 120) });
      if (res.headersSent) { res.destroy(); return; }
      const failure = error instanceof HttpError ? error : new HttpError(503, 'service_unavailable', 'Relay dependency unavailable');
      if (!req.complete) { res.shouldKeepAlive = false; res.setHeader('connection', 'close'); }
      json(res, failure.status, { error: { message: failure.message, type: 'invalid_request_error', code: failure.code } });
    }
  });
}
