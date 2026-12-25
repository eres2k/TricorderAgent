/* Bounded text HTTP client shared by the web tools. No application state. */
'use strict';
const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');
const zlib = require('zlib');
const { StringDecoder } = require('string_decoder');

function isPrivateHost(host) {
    const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.localhost') || h.endsWith('.internal')) return true;
    if (net.isIP(h) === 4) {
        // 100.64/10 is carrier-grade NAT, which VPNs such as Tailscale use.
        return /^(0|127|10)\./.test(h) || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h);
    }
    if (net.isIP(h) === 6) {
        if (h === '::' || h === '::1' || /^(fe[89ab]|f[cd])/i.test(h)) return true;
        // URL normalizes IPv4-mapped literals to hex (e.g. ::ffff:7f00:1).
        if (h.startsWith('::ffff:')) {
            const tail = h.slice(7);
            if (net.isIP(tail) === 4) return isPrivateHost(tail);
            const parts = tail.split(':').map(v => parseInt(v, 16));
            if (parts.length === 2) return isPrivateHost([parts[0] >> 8, parts[0] & 255, parts[1] >> 8, parts[1] & 255].join('.'));
        }
    }
    return false;
}

function publicLookup(host, options, callback) {
    dns.lookup(host, { all: true }, (err, addresses) => {
        if (err) return callback(err);
        if (!addresses.length || addresses.some(a => isPrivateHost(a.address))) {
            return callback(new Error('Blocked: hostname resolves to a private/internal address'));
        }
        // Use the same checked addresses for the socket, avoiding a second DNS
        // lookup that could resolve to a different (private) host.
        const family = typeof options === 'number' ? options : options.family;
        const usable = family ? addresses.filter(a => a.family === family) : addresses;
        if (!usable.length) return callback(new Error('No address for requested IP family'));
        if (options.all) callback(null, usable);
        else callback(null, usable[0].address, usable[0].family);
    });
}

function httpRequest(url, { method = 'GET', headers = {}, body = null, maxRedirects = 5, maxBytes = 0,
    onProgress = null, blockPrivate = false, timeoutMs = 15000, signal = null } = {}) {
    return new Promise((resolve, reject) => {
        let request, response, stream, settled = false, lastProgressAt = 0;
        const guarded = blockPrivate && process.env.ALLOW_PRIVATE_HTTP !== 'true';
        const cap = Math.max(0, Number(maxBytes) || 0);
        const progress = info => {
            const now = Date.now();
            if (!onProgress || (info.phase !== 'start' && info.phase !== 'end' && now - lastProgressAt < 250)) return;
            lastProgressAt = now;
            try { onProgress(info); } catch { /* observer only */ }
        };
        const finish = (error, result) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            // Stops the actual transfer, including decompression, on a cap,
            // deadline or cancellation. A completed response remains reusable.
            if (error || result?.truncated) {
                stream?.destroy();
                response?.destroy();
                request?.destroy();
            }
            if (error) reject(error);
            else resolve(result);
        };
        const abort = () => finish(new Error('Request aborted'));
        const timer = setTimeout(() => finish(new Error('Request timed out')), Math.max(1, timeoutMs));
        if (signal?.aborted) return abort();
        signal?.addEventListener('abort', abort, { once: true });

        function next(target, remaining, verb, requestBody, requestHeaders) {
            if (settled) return;
            let parsed;
            try {
                parsed = new URL(target);
                if (!/^https?:$/.test(parsed.protocol)) throw new Error('Only http/https URLs are supported');
                if (guarded && isPrivateHost(parsed.hostname)) throw new Error('Blocked: private/internal host. Set ALLOW_PRIVATE_HTTP=true to allow LAN targets.');
            } catch (e) { finish(e); return; }
            progress({ phase: 'start', url: target, method: verb });
            try {
                request = (parsed.protocol === 'https:' ? https : http).request(parsed, {
                    method: verb, headers: requestHeaders, ...(guarded ? { lookup: publicLookup } : {}),
                }, incoming => {
                    response = incoming;
                    incoming.on('error', e => finish(e));
                    incoming.on('aborted', () => finish(new Error('Response ended before download completed')));
                    if ([301, 302, 303, 307, 308].includes(incoming.statusCode) && incoming.headers.location) {
                        let redirect;
                        try { redirect = new URL(incoming.headers.location, target); }
                        catch (e) { finish(e); return; }
                        if (remaining <= 0) { finish(new Error('Too many redirects')); return; }
                        const nextHeaders = { ...requestHeaders };
                        if (redirect.origin !== parsed.origin) {
                            for (const key of Object.keys(nextHeaders)) {
                                if (/^(authorization|proxy-authorization|cookie|host|x-subscription-token)$/i.test(key)) delete nextHeaders[key];
                            }
                            redirect.username = ''; redirect.password = '';
                        }
                        let nextVerb = verb, nextBody = requestBody;
                        if ((incoming.statusCode === 303 && verb !== 'HEAD') || ([301, 302].includes(incoming.statusCode) && verb === 'POST')) {
                            nextVerb = 'GET'; nextBody = null;
                            for (const key of Object.keys(nextHeaders)) if (/^content-(length|type)$/i.test(key)) delete nextHeaders[key];
                        }
                        // A redirect body can itself be unbounded; don't drain it.
                        incoming.removeAllListeners('aborted');
                        incoming.destroy();
                        progress({ phase: 'redirect', url: redirect.href });
                        next(redirect.href, remaining - 1, nextVerb, nextBody, nextHeaders);
                        return;
                    }
                    const contentLength = Number(incoming.headers['content-length']) || 0;
                    const encoding = String(incoming.headers['content-encoding'] || '').toLowerCase();
                    stream = encoding === 'gzip' ? incoming.pipe(zlib.createGunzip())
                        : encoding === 'br' ? incoming.pipe(zlib.createBrotliDecompress())
                        : encoding === 'deflate' ? incoming.pipe(zlib.createInflate()) : incoming;
                    stream.on('error', e => finish(e));
                    const decoder = new StringDecoder('utf8');
                    let data = '', totalBytes = 0, retainedBytes = 0;
                    progress({ phase: 'response', statusCode: incoming.statusCode, contentLength, contentType: incoming.headers['content-type'] || '' });
                    const complete = truncated => {
                        if (!truncated) data += decoder.end();
                        progress({ phase: 'end', bytes: totalBytes, totalBytes: contentLength, statusCode: incoming.statusCode, truncated });
                        finish(null, { statusCode: incoming.statusCode, data, totalBytes, retainedBytes, finalUrl: target, headers: incoming.headers, truncated });
                    };
                    stream.on('data', chunk => {
                        if (settled) return;
                        totalBytes += chunk.length;
                        const keep = cap ? chunk.subarray(0, Math.max(0, cap - retainedBytes)) : chunk;
                        retainedBytes += keep.length;
                        data += decoder.write(keep);
                        progress({ phase: 'data', bytes: totalBytes, totalBytes: contentLength, statusCode: incoming.statusCode });
                        if (cap && retainedBytes >= cap) {
                            const exactlyComplete = !encoding && contentLength === retainedBytes && totalBytes === retainedBytes;
                            if (!exactlyComplete) complete(true);
                        }
                    });
                    stream.on('end', () => { if (!settled) complete(false); });
                });
                request.on('error', e => finish(e));
                if (requestBody != null) request.write(requestBody);
                request.end();
            } catch (e) { finish(e); }
        }
        next(url, maxRedirects, method.toUpperCase(), body, { ...headers });
    });
}

module.exports = { httpRequest, isPrivateHost, publicLookup };
