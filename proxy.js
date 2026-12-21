'use strict';

var http = require('http');
var https = require('https');
var os = require('os');
var urlLib = require('url');
var crypto = require('crypto');
var addressLib = require('./address.js');
var mpdLib = require('./mpd.js');
var extractorLib = require('./extractor.js');

var DEFAULT_PORT = 8102;
var MAX_CONNECTIONS = 100;
var SOCKET_IDLE_MS = 120 * 1000;
var UPSTREAM_TIMEOUT_MS = 20 * 1000;
var MAX_REDIRECTS = 5;
var MAX_TOKENS = 128;
var MAX_HLS_ASSETS = 4096;
var MAX_HLS_PLAYLIST_BYTES = 4 * 1024 * 1024;

function setCorsHeaders(headers) {
    headers['Access-Control-Allow-Origin'] = '*';
    headers['Access-Control-Allow-Methods'] = 'GET, OPTIONS';
    headers['Access-Control-Allow-Headers'] = 'Range';
    headers['Access-Control-Expose-Headers'] = 'Content-Range, Content-Length, Accept-Ranges';
    return headers;
}

function sendJson(res, status, obj) {
    if (res.headersSent) return;
    var body = JSON.stringify(obj);
    var headers = setCorsHeaders({
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
    });
    res.writeHead(status, headers);
    res.end(body);
}

function sendText(res, status, contentType, text) {
    if (res.headersSent) return;
    var headers = setCorsHeaders({
        'Content-Type': contentType,
        'Cache-Control': 'no-store'
    });
    res.writeHead(status, headers);
    res.end(text);
}

function makeToken() {
    return crypto.randomBytes(12).toString('hex');
}

function parseValidatedHostHeader(rawHost, expectedPort, ifaces) {
    if (typeof rawHost !== 'string') return null;
    var s = rawHost.replace(/^\s+|\s+$/g, '');
    if (!s || /[\s@\/\\?#\u0000-\u001f\u007f]/.test(s)) return null;

    var hostPart = null;
    var portPart = null;
    var v6m = /^\[([^\]]+)\]:(\d{1,5})$/.exec(s);
    if (v6m) {
        hostPart = addressLib.normalize(v6m[1]);
        portPart = parseInt(v6m[2], 10);
    } else {
        var v4m = /^([^:]+):(\d{1,5})$/.exec(s);
        if (!v4m) return null;
        hostPart = addressLib.normalize(v4m[1]);
        portPart = parseInt(v4m[2], 10);
    }

    if (!hostPart || portPart !== expectedPort) return null;
    var allowed = hostPart === '127.0.0.1' ||
        hostPart === 'localhost' ||
        hostPart === '::1' ||
        addressLib.ownAddresses(ifaces).indexOf(hostPart) >= 0;
    if (!allowed) return null;

    return hostPart.indexOf(':') >= 0 ? ('[' + hostPart + ']:' + expectedPort) : (hostPart + ':' + expectedPort);
}

function isM3u8Url(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl) return false;
    try {
        var p = urlLib.parse(rawUrl);
        return /\.m3u8$/i.test(p && p.pathname ? p.pathname : '');
    } catch (e) {
        return false;
    }
}

function isHttpOrHttpsUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl) return false;
    try {
        var p = urlLib.parse(rawUrl);
        return Boolean(p && p.hostname && (p.protocol === 'http:' || p.protocol === 'https:'));
    } catch (e) {
        return false;
    }
}

function registerHlsAsset(entry, absUrl, kind) {
    if (!entry || !isHttpOrHttpsUrl(absUrl)) return null;
    if (!entry.assets) {
        entry.assets = Object.create(null);
        entry.assetByUrl = Object.create(null);
        entry.assetOrder = [];
        entry.nextAssetId = 1;
    }
    var existingId = entry.assetByUrl[absUrl];
    if (existingId && entry.assets[existingId]) {
        if (kind === 'playlist') entry.assets[existingId].kind = 'playlist';
        return existingId;
    }
    var id = String(entry.nextAssetId++);
    entry.assets[id] = { url: absUrl, kind: kind === 'playlist' ? 'playlist' : 'segment' };
    entry.assetByUrl[absUrl] = id;
    entry.assetOrder.push(id);
    while (entry.assetOrder.length > MAX_HLS_ASSETS) {
        var oldId = entry.assetOrder.shift();
        var oldEntry = entry.assets[oldId];
        if (oldEntry && entry.assetByUrl[oldEntry.url] === oldId) {
            delete entry.assetByUrl[oldEntry.url];
        }
        delete entry.assets[oldId];
    }
    return id;
}

function rewriteM3u8(text, upstreamUrl, proxyBaseUrl, token, registerFn) {
    var src = String(text || '');
    var hadTrailingNewline = /\n$/.test(src);
    var lines = src.split(/\r?\n/);
    var out = [];
    var expectStreamPlaylist = false;

    for (var i = 0; i < lines.length; i++) {
        var rawLine = lines[i];
        var trimmed = rawLine.replace(/^\s+|\s+$/g, '');
        if (!trimmed) {
            if (i < lines.length - 1 || !hadTrailingNewline) out.push('');
            continue;
        }
        if (trimmed.charAt(0) === '#') {
            var isPlaylistAttrTag = trimmed.indexOf('#EXT-X-MEDIA:') === 0 ||
                trimmed.indexOf('#EXT-X-I-FRAME-STREAM-INF:') === 0;
            var rewrittenTag = trimmed.replace(/URI="([^"]+)"/g, function (match, rawUri) {
                var abs = urlLib.resolve(upstreamUrl, rawUri);
                var kind = (isPlaylistAttrTag || isM3u8Url(abs)) ? 'playlist' : 'segment';
                var assetId = registerFn(abs, kind);
                if (!assetId) return match;
                return 'URI="' + proxyBaseUrl + '/hls?token=' + encodeURIComponent(token) + '&id=' + encodeURIComponent(assetId) + '"';
            });
            expectStreamPlaylist = trimmed.indexOf('#EXT-X-STREAM-INF:') === 0;
            out.push(rewrittenTag);
            continue;
        }
        var absLine = urlLib.resolve(upstreamUrl, trimmed);
        var lineKind = (expectStreamPlaylist || isM3u8Url(absLine)) ? 'playlist' : 'segment';
        expectStreamPlaylist = false;
        var lineAssetId = registerFn(absLine, lineKind);
        if (lineAssetId) {
            out.push(proxyBaseUrl + '/hls?token=' + encodeURIComponent(token) + '&id=' + encodeURIComponent(lineAssetId));
        } else {
            out.push(trimmed);
        }
    }
    return out.join('\n') + (hadTrailingNewline ? '\n' : '');
}

function createProxy(opts) {
    opts = opts || {};
    var version = opts.version || '0.1.0';
    var bindHost = opts.host || '127.0.0.1';
    var port = typeof opts.port === 'number' && opts.port >= 0 && opts.port < 65536 ? opts.port : DEFAULT_PORT;
    var maxConnections = opts.maxConnections || MAX_CONNECTIONS;
    var logFn = typeof opts.log === 'function' ? opts.log : function () {};
    var allowFn = typeof opts.allow === 'function' ? opts.allow : null;
    var ifacesFn = typeof opts.ifaces === 'function' ? opts.ifaces : function () { return os.networkInterfaces(); };

    var extractor = opts.extractor || extractorLib.createExtractor({
        dataDir: opts.dataDir || null,
        log: logFn,
        disableBackgroundSync: !!opts.disableBackgroundSync
    });

    var server = null;
    var actualPort = port;
    var liveSockets = 0;
    var nextSockId = 1;
    var sockets = Object.create(null);
    var activeUpstreams = Object.create(null);
    var nextUpId = 1;

    var tokens = Object.create(null);
    var tokenOrder = [];

    function resolvedDisplayHost() {
        if (typeof opts.displayHost === 'function') return opts.displayHost() || '127.0.0.1';
        if (typeof opts.displayHost === 'string' && opts.displayHost) return opts.displayHost;
        return bindHost === '0.0.0.0' ? (addressLib.lanAddress(ifacesFn()) || '127.0.0.1') : bindHost;
    }

    function requestBaseUrl(req) {
        var hostHeader = req && req.headers ? req.headers.host : null;
        var validated = parseValidatedHostHeader(hostHeader, actualPort, ifacesFn());
        if (validated) return 'http://' + validated;
        var dh = resolvedDisplayHost();
        return 'http://' + (dh.indexOf(':') >= 0 ? '[' + dh + ']' : dh) + ':' + actualPort;
    }

    function storeToken(entry) {
        var tok = makeToken();
        tokens[tok] = entry;
        tokenOrder.push(tok);
        while (tokenOrder.length > MAX_TOKENS) {
            var old = tokenOrder.shift();
            delete tokens[old];
        }
        return tok;
    }

    function getToken(tok) {
        if (!tok || typeof tok !== 'string') return null;
        return tokens[tok] || null;
    }

    function dropSocket(sock) {
        if (!sock) return;
        try { sock.destroy(); } catch (e) { /* already closed */ }
    }

    function trackSocket(sock) {
        liveSockets++;
        var id = nextSockId++;
        var gone = false;
        sockets[id] = sock;
        sock.setTimeout(SOCKET_IDLE_MS, function () {
            dropSocket(sock);
        });
        sock.on('error', function () { /* close handler follows */ });
        sock.on('close', function () {
            if (!gone) {
                gone = true;
                liveSockets--;
                delete sockets[id];
            }
        });
    }

    function proxyUpstream(req, res, targetUrl, extraHeaders, optsProxy) {
        optsProxy = optsProxy || {};
        var redirectsLeft = typeof optsProxy.redirectsLeft === 'number' ? optsProxy.redirectsLeft : MAX_REDIRECTS;
        var parsed;
        try {
            parsed = urlLib.parse(targetUrl);
        } catch (e) {
            sendJson(res, 502, { ok: false, error: 'Invalid upstream URL' });
            return;
        }
        if (!parsed || !parsed.hostname || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
            sendJson(res, 502, { ok: false, error: 'Unsupported upstream protocol' });
            return;
        }

        var isHttps = parsed.protocol === 'https:';
        var transport = isHttps ? https : http;
        var reqHeaders = {};
        var k;
        if (extraHeaders) {
            var keys = Object.keys(extraHeaders);
            for (var i = 0; i < keys.length; i++) {
                k = keys[i];
                if (extraHeaders[k] != null) reqHeaders[k] = extraHeaders[k];
            }
        }

        var reqOpts = {
            protocol: parsed.protocol,
            hostname: parsed.hostname,
            port: parsed.port || (isHttps ? 443 : 80),
            path: parsed.path || '/',
            method: 'GET',
            headers: reqHeaders
        };

        var upId = nextUpId++;
        var aborted = false;
        var upReq = null;
        var upRes = null;

        function cleanup() {
            delete activeUpstreams[upId];
        }

        function abortAll() {
            if (aborted) return;
            aborted = true;
            cleanup();
            if (upReq) {
                try { upReq.abort(); } catch (e) { /* ignore */ }
            }
            if (upRes) {
                try { upRes.destroy(); } catch (e) { /* ignore */ }
            }
        }

        activeUpstreams[upId] = abortAll;
        req.on('aborted', abortAll);
        res.on('close', function () {
            if (!(res.writableEnded || res.finished)) abortAll();
        });
        res.on('error', abortAll);

        upReq = transport.request(reqOpts, function (uRes) {
            if (aborted) {
                try { uRes.resume(); } catch (e) { /* ignore */ }
                return;
            }
            var status = uRes.statusCode || 502;
            var loc = uRes.headers && uRes.headers.location;
            if ((status === 301 || status === 302 || status === 303 || status === 307 || status === 308) && loc && redirectsLeft > 0) {
                uRes.resume();
                cleanup();
                var nextUrl = urlLib.resolve(targetUrl, loc);
                proxyUpstream(req, res, nextUrl, extraHeaders, {
                    redirectsLeft: redirectsLeft - 1,
                    forceContentType: optsProxy.forceContentType
                });
                return;
            }

            upRes = uRes;
            var outHeaders = setCorsHeaders({});
            var passList = ['content-length', 'content-range', 'accept-ranges', 'cache-control'];
            for (var j = 0; j < passList.length; j++) {
                var hName = passList[j];
                if (uRes.headers && uRes.headers[hName] != null) {
                    outHeaders[hName] = uRes.headers[hName];
                }
            }
            if (optsProxy.forceContentType) {
                outHeaders['Content-Type'] = optsProxy.forceContentType;
            } else if (uRes.headers && uRes.headers['content-type']) {
                outHeaders['Content-Type'] = uRes.headers['content-type'];
            }

            if (!res.headersSent) {
                res.writeHead(status, outHeaders);
            }
            uRes.on('error', function () {
                abortAll();
                if (!(res.writableEnded || res.finished)) {
                    try { res.end(); } catch (e) { /* ignore */ }
                }
            });
            uRes.on('end', cleanup);
            uRes.pipe(res);
        });

        upReq.setTimeout(UPSTREAM_TIMEOUT_MS, function () {
            abortAll();
            if (!res.headersSent) {
                sendJson(res, 504, { ok: false, error: 'Upstream timeout' });
            } else if (!(res.writableEnded || res.finished)) {
                try { res.end(); } catch (e) { /* ignore */ }
            }
        });

        upReq.on('error', function (err) {
            cleanup();
            if (aborted) return;
            if (!res.headersSent) {
                sendJson(res, 502, { ok: false, error: err && err.message ? err.message : 'Upstream error' });
            } else if (!(res.writableEnded || res.finished)) {
                try { res.end(); } catch (e) { /* ignore */ }
            }
        });

        upReq.end();
    }

    function fetchTextUpstream(req, res, targetUrl, extraHeaders, redirectsLeft, cb) {
        var left = typeof redirectsLeft === 'number' ? redirectsLeft : MAX_REDIRECTS;
        var parsed;
        try {
            parsed = urlLib.parse(targetUrl);
        } catch (e) {
            cb(new Error('Invalid upstream URL'));
            return;
        }
        if (!parsed || !parsed.hostname || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
            cb(new Error('Unsupported upstream protocol'));
            return;
        }

        var isHttps = parsed.protocol === 'https:';
        var transport = isHttps ? https : http;
        var reqHeaders = {};
        if (extraHeaders) {
            var keys = Object.keys(extraHeaders);
            for (var i = 0; i < keys.length; i++) {
                var k = keys[i];
                if (extraHeaders[k] != null) reqHeaders[k] = extraHeaders[k];
            }
        }

        var reqOpts = {
            protocol: parsed.protocol,
            hostname: parsed.hostname,
            port: parsed.port || (isHttps ? 443 : 80),
            path: parsed.path || '/',
            method: 'GET',
            headers: reqHeaders
        };

        var upId = nextUpId++;
        var done = false;
        var upReq = null;
        var upRes = null;

        function cleanup() {
            delete activeUpstreams[upId];
        }

        function finish(err, val) {
            if (done) return;
            done = true;
            cleanup();
            cb(err, val);
        }

        function abortAll() {
            if (done) return;
            done = true;
            cleanup();
            if (upReq) {
                try { upReq.abort(); } catch (e) { /* ignore */ }
            }
            if (upRes) {
                try { upRes.destroy(); } catch (e) { /* ignore */ }
            }
        }

        activeUpstreams[upId] = abortAll;
        req.on('aborted', abortAll);
        res.on('close', function () {
            if (!(res.writableEnded || res.finished)) abortAll();
        });
        res.on('error', abortAll);

        upReq = transport.request(reqOpts, function (uRes) {
            if (done) {
                try { uRes.resume(); } catch (e) { /* ignore */ }
                return;
            }
            var status = uRes.statusCode || 502;
            var loc = uRes.headers && uRes.headers.location;
            if ((status === 301 || status === 302 || status === 303 || status === 307 || status === 308) && loc && left > 0) {
                uRes.resume();
                done = true;
                cleanup();
                var nextUrl = urlLib.resolve(targetUrl, loc);
                fetchTextUpstream(req, res, nextUrl, extraHeaders, left - 1, cb);
                return;
            }
            upRes = uRes;
            var chunks = [];
            var total = 0;
            uRes.on('data', function (chunk) {
                total += chunk.length;
                if (total <= MAX_HLS_PLAYLIST_BYTES) chunks.push(chunk);
            });
            uRes.on('end', function () {
                if (total > MAX_HLS_PLAYLIST_BYTES) {
                    finish(new Error('Upstream HLS playlist exceeded size limit'));
                    return;
                }
                finish(null, {
                    status: status,
                    finalUrl: targetUrl,
                    contentType: uRes.headers && uRes.headers['content-type'] ? uRes.headers['content-type'] : '',
                    body: Buffer.concat(chunks).toString('utf8')
                });
            });
            uRes.on('error', function (err) {
                finish(err);
            });
        });

        upReq.setTimeout(UPSTREAM_TIMEOUT_MS, function () {
            if (upReq) {
                try { upReq.abort(); } catch (e) { /* ignore */ }
            }
            var tErr = new Error('Upstream timeout');
            tErr.isTimeout = true;
            finish(tErr);
        });

        upReq.on('error', function (err) {
            finish(err || new Error('Upstream error'));
        });

        upReq.end();
    }

    function handleRequest(req, res) {
        res.on('error', function () { /* client disconnected */ });
        req.on('error', function () { /* client disconnected */ });

        if (allowFn) {
            var remote = req.socket && req.socket.remoteAddress;
            if (!allowFn(remote)) {
                sendJson(res, 403, { ok: false, error: 'local tv only' });
                return;
            }
        }

        if (req.method === 'OPTIONS') {
            var optHeaders = setCorsHeaders({ 'Access-Control-Max-Age': '600' });
            res.writeHead(204, optHeaders);
            res.end();
            return;
        }

        if (req.method !== 'GET') {
            sendJson(res, 405, { ok: false, error: 'Method not allowed' });
            return;
        }

        var parsed = urlLib.parse(req.url || '/', true);
        var pathname = parsed.pathname || '/';
        var query = parsed.query || {};

        if (pathname === '/health') {
            var est = extractor.getStatus();
            sendJson(res, 200, {
                ok: true,
                version: version,
                host: resolvedDisplayHost(),
                port: actualPort,
                activeClients: est.activeClients,
                rateLimited: est.rateLimited,
                cacheSize: est.cacheSize,
                hits: est.hits,
                misses: est.misses,
                errors: est.errors
            });
            return;
        }

        if (pathname === '/trailer') {
            var rawInput = typeof query.v === 'string' && query.v ? query.v : query.youtube_url;
            var ytId = extractorLib.extractVideoId(rawInput);
            if (!ytId) {
                sendJson(res, 400, {
                    ok: false,
                    fallback: false,
                    reason: 'invalid_id',
                    retryable: false,
                    error: 'Missing or invalid v / youtube_url parameter'
                });
                return;
            }
            var lang = typeof query.lang === 'string' && query.lang ? query.lang : 'en';
            var maxH = query.maxHeight ? parseInt(String(query.maxHeight), 10) : 1080;
            if (!isFinite(maxH) || maxH <= 0) maxH = 1080;
            var base = requestBaseUrl(req);
            var clientGone = false;
            var markClientGone = function () { clientGone = true; };
            req.on('aborted', markClientGone);
            res.on('close', function () {
                if (!(res.writableEnded || res.finished)) clientGone = true;
            });

            extractor.extract(ytId, {
                lang: lang,
                maxHeight: maxH,
                isCancelled: function () { return clientGone; }
            }).then(function (result) {
                if (res.writableEnded || res.finished) return;
                if (!result || !result.ok) {
                    var reason = result && result.reason ? result.reason : 'extraction_failed';
                    var isRate = reason === 'rate_limited';
                    var isInvalid = reason === 'invalid_id';
                    var retryable = !!(result && result.retryable) || isRate;
                    var httpStatus = isInvalid ? 400 : (isRate ? 429 : (retryable ? 503 : 422));
                    var errPayload = {
                        ok: false,
                        fallback: !isInvalid,
                        reason: reason,
                        retryable: retryable,
                        error: result && result.error ? result.error : 'Failed to extract trailer'
                    };
                    if (isRate && result && typeof result.retryAfterMs === 'number') {
                        errPayload.retryAfterMs = result.retryAfterMs;
                    }
                    sendJson(res, httpStatus, errPayload);
                    return;
                }

                var tok = storeToken({
                    ytId: result.ytId,
                    client: result.client,
                    userAgent: result.userAgent,
                    streamType: result.streamType,
                    video: result.video || null,
                    audio: result.audio || null,
                    hlsUrl: result.hlsUrl || null,
                    mp4: result.mp4 || null,
                    durationSec: result.durationSec || 0,
                    subtitles: result.subtitles || []
                });

                var playUrl;
                // Tizen 9 (S95H, T-RSMFDEUC-0090) only detects DASH from a ".mpd"
                // path: "/mpd?token=" fails in prepare() with -26476495. "/mpd"
                // stays served for older clients.
                if (result.streamType === 'dash') playUrl = base + '/manifest.mpd?token=' + tok;
                else if (result.streamType === 'hls') playUrl = base + '/hls?token=' + tok;
                else playUrl = base + '/stream?token=' + tok + '&track=v';

                var outSubs = [];
                var subs = result.subtitles || [];
                for (var i = 0; i < subs.length; i++) {
                    outSubs.push({
                        lang: subs[i].lang,
                        name: subs[i].name,
                        label: subs[i].label || subs[i].name || subs[i].lang,
                        isAutoGenerated: !!subs[i].isAutoGenerated,
                        url: base + '/captions?token=' + tok + '&idx=' + i
                    });
                }

                sendJson(res, 200, {
                    ok: true,
                    ytId: result.ytId,
                    client: result.client,
                    streamType: result.streamType,
                    url: playUrl,
                    durationSec: result.durationSec || 0,
                    subtitles: outSubs,
                    expiresInMs: typeof result.expiresInMs === 'number' ? result.expiresInMs : (30 * 60 * 1000)
                });
            }, function (err) {
                if (res.writableEnded || res.finished) return;
                sendJson(res, 503, {
                    ok: false,
                    fallback: true,
                    reason: 'internal_error',
                    retryable: true,
                    error: err && err.message ? err.message : 'Internal extractor error'
                });
            });
            return;
        }

        if (pathname === '/mpd' || pathname === '/manifest.mpd') {
            var mpdEntry = getToken(query.token);
            if (!mpdEntry || mpdEntry.streamType !== 'dash' || !mpdEntry.video || !mpdEntry.audio) {
                sendJson(res, 404, { ok: false, error: 'MPD token not found' });
                return;
            }
            var mpdBase = requestBaseUrl(req);
            var xml;
            try {
                xml = mpdLib.buildMpd({
                    durationSec: mpdEntry.durationSec,
                    video: mpdEntry.video,
                    audio: mpdEntry.audio,
                    videoUrl: mpdBase + '/stream?token=' + query.token + '&track=v',
                    audioUrl: mpdBase + '/stream?token=' + query.token + '&track=a'
                });
            } catch (e) {
                sendJson(res, 500, { ok: false, error: e.message });
                return;
            }
            sendText(res, 200, 'application/dash+xml; charset=utf-8', xml);
            return;
        }

        if (pathname === '/hls') {
            var hlsEntry = getToken(query.token);
            if (!hlsEntry || hlsEntry.streamType !== 'hls' || !hlsEntry.hlsUrl) {
                sendJson(res, 404, { ok: false, error: 'HLS token not found' });
                return;
            }
            var hlsBase = requestBaseUrl(req);
            var hlsTargetUrl = hlsEntry.hlsUrl;
            if (typeof query.id === 'string' && query.id) {
                var asset = hlsEntry.assets && hlsEntry.assets[String(query.id)];
                if (!asset) {
                    sendJson(res, 404, { ok: false, error: 'HLS asset not found' });
                    return;
                }
                if (asset.kind !== 'playlist') {
                    var segHeaders = {
                        'User-Agent': hlsEntry.userAgent
                    };
                    if (req.headers && typeof req.headers.range === 'string' && req.headers.range) {
                        segHeaders['Range'] = req.headers.range;
                    }
                    proxyUpstream(req, res, asset.url, segHeaders, {});
                    return;
                }
                hlsTargetUrl = asset.url;
            }

            fetchTextUpstream(req, res, hlsTargetUrl, {
                'User-Agent': hlsEntry.userAgent,
                'Accept-Language': 'en-US,en;q=0.9'
            }, MAX_REDIRECTS, function (err, up) {
                if (res.writableEnded || res.finished) return;
                if (err) {
                    sendJson(res, err.isTimeout ? 504 : 502, {
                        ok: false,
                        error: err.message || 'Upstream HLS error'
                    });
                    return;
                }
                if (up.status < 200 || up.status >= 300) {
                    sendJson(res, up.status >= 400 ? up.status : 502, {
                        ok: false,
                        error: 'Upstream HLS HTTP ' + up.status
                    });
                    return;
                }
                var rewritten = rewriteM3u8(up.body, up.finalUrl, hlsBase, String(query.token), function (absUrl, kind) {
                    return registerHlsAsset(hlsEntry, absUrl, kind);
                });
                sendText(res, 200, 'application/vnd.apple.mpegurl; charset=utf-8', rewritten);
            });
            return;
        }

        if (pathname === '/stream') {
            var streamEntry = getToken(query.token);
            if (!streamEntry) {
                sendJson(res, 404, { ok: false, error: 'Stream token not found' });
                return;
            }
            var track = query.track === 'a' ? 'a' : 'v';
            var media = track === 'a' ? streamEntry.audio : (streamEntry.video || streamEntry.mp4);
            if (!media || !media.url) {
                sendJson(res, 404, { ok: false, error: 'Track not found' });
                return;
            }
            var sHeaders = {
                'User-Agent': (media && media.userAgent) || streamEntry.userAgent
            };
            if (req.headers && typeof req.headers.range === 'string' && req.headers.range) {
                sHeaders['Range'] = req.headers.range;
            }
            proxyUpstream(req, res, media.url, sHeaders, {});
            return;
        }

        if (pathname === '/captions') {
            var capEntry = getToken(query.token);
            var idx = query.idx != null ? parseInt(String(query.idx), 10) : 0;
            if (!capEntry || !Array.isArray(capEntry.subtitles) || !isFinite(idx) || idx < 0 || idx >= capEntry.subtitles.length) {
                sendJson(res, 404, { ok: false, error: 'Captions track not found' });
                return;
            }
            var subTrack = capEntry.subtitles[idx];
            proxyUpstream(req, res, subTrack.url, {
                'User-Agent': capEntry.userAgent
            }, { forceContentType: 'text/vtt; charset=utf-8' });
            return;
        }

        sendJson(res, 404, { ok: false, error: 'Not found' });
    }

    function listen() {
        if (server) return Promise.resolve({ host: resolvedDisplayHost(), bindHost: bindHost, port: actualPort });
        return new Promise(function (resolve, reject) {
            var s = http.createServer(function (req, res) {
                try {
                    handleRequest(req, res);
                } catch (e) {
                    logFn('request error: ' + (e && e.message));
                    if (!res.headersSent) sendJson(res, 500, { ok: false, error: 'Internal error' });
                }
            });
            server = s;
            var settled = false;

            s.on('connection', function (sock) {
                if (liveSockets >= maxConnections) {
                    dropSocket(sock);
                    return;
                }
                trackSocket(sock);
            });

            s.on('clientError', function (err, sock) {
                dropSocket(sock);
            });

            s.on('error', function (err) {
                if (server === s && !settled) {
                    server = null;
                    settled = true;
                    reject(err);
                } else {
                    logFn('server error: ' + (err && err.message));
                }
            });

            s.on('close', function () {
                if (server === s) server = null;
            });

            s.listen(port, bindHost, function () {
                if (settled) return;
                settled = true;
                var addr = s.address();
                actualPort = addr && typeof addr.port === 'number' ? addr.port : port;
                resolve({ host: resolvedDisplayHost(), bindHost: bindHost, port: actualPort });
            });
        });
    }

    function close() {
        var s = server;
        server = null;
        var upIds = Object.keys(activeUpstreams);
        for (var i = 0; i < upIds.length; i++) {
            try { activeUpstreams[upIds[i]](); } catch (e) { /* ignore */ }
        }
        var sockIds = Object.keys(sockets);
        for (var j = 0; j < sockIds.length; j++) {
            dropSocket(sockets[sockIds[j]]);
        }
        if (!s) return Promise.resolve();
        return new Promise(function (resolve) {
            var done = false;
            var finish = function () {
                if (done) return;
                done = true;
                resolve();
            };
            var timer = setTimeout(finish, 2000);
            if (timer.unref) timer.unref();
            try {
                s.close(function () {
                    clearTimeout(timer);
                    finish();
                });
            } catch (e) {
                clearTimeout(timer);
                finish();
            }
        });
    }

    function clearCache() {
        extractor.clearCache();
        tokens = Object.create(null);
        tokenOrder = [];
    }

    function stats() {
        var est = extractor.getStatus();
        return {
            listening: !!server,
            host: resolvedDisplayHost(),
            bindHost: bindHost,
            port: actualPort,
            liveSockets: liveSockets,
            tokenCount: tokenOrder.length,
            activeClients: est.activeClients,
            lastWorkingClient: est.lastWorkingClient,
            rateLimited: est.rateLimited,
            cacheSize: est.cacheSize,
            hits: est.hits,
            misses: est.misses,
            errors: est.errors,
            lastProfileSyncAt: est.lastProfileSyncAt,
            lastProfileSyncOk: est.lastProfileSyncOk
        };
    }

    return {
        listen: listen,
        close: close,
        clearCache: clearCache,
        stats: stats,
        extractor: extractor,
        port: function () { return actualPort; },
        listening: function () { return !!server; }
    };
}

module.exports = {
    createProxy: createProxy,
    parseValidatedHostHeader: parseValidatedHostHeader,
    rewriteM3u8: rewriteM3u8,
    DEFAULT_PORT: DEFAULT_PORT,
    MAX_CONNECTIONS: MAX_CONNECTIONS
};
