'use strict';
/* Who may talk to this server.

   The API runs shell commands and reads files, so "it only listens on my own
   machine" is not enough on its own: every website open in the same browser can
   also send requests to localhost. Four rules, applied before anything else:

     bindHost()      Without a password the server listens on this computer only.
                     A password, or an explicit BIND_HOST, opens it to the network.
     check(req)      A browser request must come from this app's own pages. One
                     that another site or another port started is refused, and so
                     is one for a host name this server does not know while there
                     is no login (DNS rebinding: a hostile name that resolves to
                     127.0.0.1 would otherwise count as "same origin").
     corsOrigin(req) Only origins the operator listed get CORS headers.
     LoginLimiter    Wrong passwords lock an address out for a while.

   Command-line clients send neither Origin nor Sec-Fetch-Site and are not
   affected. Dependency-free; tests/tools/net_guard.test.js covers it. */

const crypto = require('crypto');
const net = require('net');
const os = require('os');

const list = (value) => String(value || '').split(',').map(s => s.trim()).filter(Boolean);
const first = (value) => String(value || '').split(',')[0].trim();
const isLoopback = (ip) => /^(::ffff:)?127\./.test(ip || '') || ip === '::1';

/** 'Example.com:3000' → 'example.com', '[::1]:3000' → '::1'. */
function hostName(host) {
    try { return new URL(`http://${host}`).hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, ''); } catch { return ''; }
}
/** An origin in the one form it is compared in; '' for "null" and nonsense. */
function originOf(value) {
    try { const u = new URL(value); return /^https?:$/.test(u.protocol) ? u.origin : ''; } catch { return ''; }
}

/** Where to listen. A password means the operator wants to reach this from elsewhere. */
function bindHost(env = process.env) {
    const asked = String(env.BIND_HOST || '').trim();
    if (asked) return asked.replace(/^\[|\]$/g, '');
    return env.SITE_PW ? '0.0.0.0' : '127.0.0.1';
}
const isLocalBind = (host) => host === 'localhost' || isLoopback(host);

/** Compares without revealing by its duration how much of a guess was right. */
function safeEqual(a, b) {
    const digest = (v) => crypto.createHash('sha256').update(String(v)).digest();
    return crypto.timingSafeEqual(digest(a), digest(b));
}

/** The address behind a request. Forwarding headers count only when a proxy on
    this machine sent them; anybody else could simply make them up. */
function clientIp(req) {
    const peer = req.socket?.remoteAddress || '';
    if (!isLoopback(peer)) return peer;
    // The last X-Forwarded-For entry is the one that proxy added itself. All
    // others, and headers like CF-Connecting-IP, may come from the visitor.
    return list(req.headers['x-forwarded-for']).pop() || peer;
}

function createNetGuard({ authEnabled = false, publicUrl = '', allowedOrigins = '', allowedHosts = '', machine = os.hostname() } = {}) {
    const origins = new Set([...list(allowedOrigins), publicUrl].map(originOf).filter(Boolean));
    const own = String(machine || '').toLowerCase();
    const hosts = new Set([hostNameOfUrl(publicUrl), ...list(allowedHosts).map(hostName), own, own && `${own}.local`].filter(Boolean));

    function hostKnown(req) {
        const name = hostName(req.headers.host || 'localhost');
        // An address cannot be rebound, and *.localhost never leaves this machine.
        return !!name && (net.isIP(name) > 0 || name === 'localhost' || name.endsWith('.localhost') || hosts.has(name));
    }

    function sameOrigin(req, origin) {
        const from = new URL(origin).host.toLowerCase();
        // X-Forwarded-Host is what a reverse proxy leaves behind when it rewrites
        // Host. A web page cannot set it without a preflight, which has no such
        // header and is therefore judged by Host alone.
        return [req.headers.host, first(req.headers['x-forwarded-host'])].some(h => {
            if (!h) return false;
            const host = String(h).toLowerCase();
            return host === from || host.replace(/:(80|443)$/, '') === from;
        });
    }

    /** → null when the request may pass, else { status, reason }. */
    function check(req) {
        // With a login the session cookie belongs to one host name, so a rebound
        // name arrives without it.
        if (!authEnabled && !hostKnown(req)) {
            return { status: 403, reason: `Unknown host name "${hostName(req.headers.host) || '?'}". Add it to ALLOWED_HOSTS in .env, or set PUBLIC_URL or SITE_PW.` };
        }
        const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
        if (site === 'same-origin' || site === 'none') return null; // set by the browser; a page cannot forge it
        const header = req.headers.origin;
        if (header !== undefined) {
            const origin = originOf(header);
            if (origin && (origins.has(origin) || sameOrigin(req, origin))) return null;
            return { status: 403, reason: `Requests from ${origin || 'this origin'} are not accepted. Add it to ALLOWED_ORIGINS in .env if it is yours.` };
        }
        if (!site) return null; // not a browser, or one too old to say
        // Another site or another port, without an Origin: a link to the app may
        // open it; nothing else gets in, least of all an API address.
        const path = String(req.url || '').split('?')[0];
        const link = (req.method === 'GET' || req.method === 'HEAD')
            && req.headers['sec-fetch-mode'] === 'navigate' && (req.headers['sec-fetch-dest'] || 'document') === 'document'
            && !/^\/(api|llm|_webhook)(\/|$)/.test(path);
        return link ? null : { status: 403, reason: 'Requests from other sites are not accepted.' };
    }

    /** The origin to name in Access-Control-Allow-Origin, or ''. */
    function corsOrigin(req) {
        const origin = originOf(req.headers.origin || '');
        return origin && origins.has(origin) ? origin : '';
    }

    return { check, corsOrigin };
}
function hostNameOfUrl(url) {
    try { return hostName(new URL(url).host); } catch { return ''; }
}

/** `max` wrong passwords within `windowMs` lock the address out until the window is over. */
class LoginLimiter {
    constructor({ max = 5, windowMs = 15 * 60_000, now = Date.now, limit = 5000 } = {}) {
        Object.assign(this, { max, windowMs, now, limit, seen: new Map() });
    }
    entry(ip) {
        const e = this.seen.get(ip);
        if (e && this.now() - e.since >= this.windowMs) { this.seen.delete(ip); return null; }
        return e || null;
    }
    /** Seconds until the next try is allowed; 0 = now. */
    wait(ip) {
        const e = this.entry(ip);
        return e && e.count >= this.max ? Math.max(1, Math.ceil((e.since + this.windowMs - this.now()) / 1000)) : 0;
    }
    fail(ip) {
        const e = this.entry(ip);
        if (e) { e.count++; return; }
        if (this.seen.size >= this.limit) this.seen.delete(this.seen.keys().next().value); // the oldest
        this.seen.set(ip, { count: 1, since: this.now() });
    }
    ok(ip) { this.seen.delete(ip); }
}

module.exports = { createNetGuard, LoginLimiter, bindHost, isLocalBind, clientIp, safeEqual, hostName };
