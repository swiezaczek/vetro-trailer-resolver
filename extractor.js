'use strict';

var fs = require('fs');
var path = require('path');
var http = require('http');
var https = require('https');
var urlLib = require('url');
var querystring = require('querystring');

var VIDEO_ID_RE = /^[a-zA-Z0-9_-]{11}$/;
var API_KEY_RE = /"INNERTUBE_API_KEY":"([^"]+)"/;
var VISITOR_DATA_RE = /"VISITOR_DATA":"([^"]+)"/;
var CODECS_RE = /codecs="([^"]+)"/i;
var QUALITY_RE = /(\d{2,4})p/;

var FALLBACK_API_KEY = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';
var SOCS_COOKIE = 'SOCS=CAISNQgDEitib3FfaWRlbnRpdHlmcm9udGVuZHVpc2VydmVyXzIwMjMwODI5LjA3X3AxGgJlbiACGgYIgJnPpwY';
var WATCH_UA = 'Mozilla/5.0 (Linux; Android 12; Android TV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';
var KOTLIN_SOURCE_URL = 'https://raw.githubusercontent.com/NuvioMedia/NuvioTV/main/app/src/main/java/com/nuvio/tv/data/trailer/InAppYouTubeExtractor.kt';

var CONFIG_TTL_MS = 3 * 60 * 60 * 1000;
var FALLBACK_CONFIG_TTL_MS = 10 * 60 * 1000;
var PROFILE_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
var CACHE_MAX_ENTRIES = 64;
var CACHE_MAX_TTL_MS = 2 * 60 * 60 * 1000;
var CACHE_DEFAULT_TTL_MS = 30 * 60 * 1000;
var CACHE_EXPIRE_SAFETY_MS = 10 * 60 * 1000;
var REQUEST_TIMEOUT_MS = 15 * 1000;
var MAX_REDIRECTS = 5;
var BACKOFF_MS = [2 * 60 * 1000, 5 * 60 * 1000, 15 * 60 * 1000];

var DEFAULT_CLIENTS = [
    {
        key: 'visionos',
        id: '101',
        version: '1.02',
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
        context: {
            clientName: 'VISIONOS',
            clientVersion: '1.02',
            deviceMake: 'Apple',
            deviceModel: 'RealityDevice17,1',
            osName: 'visionOS',
            osVersion: '26.5.23O471',
            hl: 'en',
            gl: 'US'
        },
        priority: 0
    },
    {
        key: 'ios',
        id: '5',
        version: '20.10.1',
        userAgent: 'com.google.ios.youtube/20.10.1 (iPhone16,2; U; CPU iOS 17_4 like Mac OS X)',
        context: {
            clientName: 'IOS',
            clientVersion: '20.10.1',
            deviceModel: 'iPhone16,2',
            osName: 'iPhone',
            osVersion: '17.4.0.21E219',
            platform: 'MOBILE',
            hl: 'en',
            gl: 'US'
        },
        priority: 1
    },
    {
        key: 'android',
        id: '3',
        version: '20.10.35',
        userAgent: 'com.google.android.youtube/20.10.35 (Linux; U; Android 14; en_US) gzip',
        context: {
            clientName: 'ANDROID',
            clientVersion: '20.10.35',
            osName: 'Android',
            osVersion: '14',
            platform: 'MOBILE',
            androidSdkVersion: 34,
            hl: 'en',
            gl: 'US'
        },
        priority: 2
    }
];

function clonePlain(obj) {
    var out = {};
    if (!obj || typeof obj !== 'object') return out;
    var keys = Object.keys(obj);
    for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        var v = obj[k];
        if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = clonePlain(v);
        else if (Array.isArray(v)) out[k] = v.slice();
        else out[k] = v;
    }
    return out;
}

function bufFrom(str, enc) {
    try {
        if (typeof Buffer.from === 'function') return Buffer.from(str, enc || 'utf8');
    } catch (e) { /* Node 4.4 TypedArray.from fallback */ }
    return new Buffer(str, enc || 'utf8');
}

function extractVideoId(input) {
    if (typeof input !== 'string') return null;
    var s = input.replace(/^\s+|\s+$/g, '');
    if (!s) return null;
    if (VIDEO_ID_RE.test(s)) return s;
    var parsed;
    try {
        parsed = urlLib.parse(s, true);
    } catch (e) {
        return null;
    }
    if (!parsed || !parsed.host) return null;
    var host = String(parsed.host).toLowerCase().replace(/^www\./, '');
    if (host === 'youtu.be') {
        var shortId = String(parsed.pathname || '').replace(/^\/+/, '').split('/')[0];
        return VIDEO_ID_RE.test(shortId) ? shortId : null;
    }
    if (host === 'youtube.com' || host === 'm.youtube.com' || host === 'music.youtube.com' || host === 'youtube-nocookie.com') {
        if (parsed.query && typeof parsed.query.v === 'string' && VIDEO_ID_RE.test(parsed.query.v)) {
            return parsed.query.v;
        }
        var p = String(parsed.pathname || '');
        var m = /^\/(?:embed|shorts|live|v)\/([a-zA-Z0-9_-]{11})(?:[\/?#]|$)/.exec(p);
        if (m && VIDEO_ID_RE.test(m[1])) return m[1];
    }
    return null;
}

function toVttUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl) return rawUrl;
    var hashIdx = rawUrl.indexOf('#');
    var hash = '';
    var main = rawUrl;
    if (hashIdx >= 0) {
        hash = rawUrl.slice(hashIdx);
        main = rawUrl.slice(0, hashIdx);
    }
    var qIdx = main.indexOf('?');
    var base = qIdx >= 0 ? main.slice(0, qIdx) : main;
    var rawQuery = qIdx >= 0 ? main.slice(qIdx + 1) : '';
    var parts = rawQuery ? rawQuery.split('&') : [];
    var outParts = [];
    var replaced = false;
    for (var i = 0; i < parts.length; i++) {
        var part = parts[i];
        if (!part) continue;
        var eqIdx = part.indexOf('=');
        var k = eqIdx >= 0 ? part.slice(0, eqIdx) : part;
        var decodedKey;
        try { decodedKey = decodeURIComponent(k.replace(/\+/g, ' ')); }
        catch (e) { decodedKey = k; }
        if (decodedKey === 'fmt') {
            if (!replaced) {
                outParts.push('fmt=vtt');
                replaced = true;
            }
        } else {
            outParts.push(part);
        }
    }
    if (!replaced) outParts.push('fmt=vtt');
    return base + '?' + outParts.join('&') + hash;
}

function skipWsAndComments(src, idx) {
    var len = src.length;
    while (idx < len) {
        var ch = src.charAt(idx);
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
            idx++;
            continue;
        }
        if (ch === '/' && src.charAt(idx + 1) === '/') {
            idx += 2;
            while (idx < len && src.charAt(idx) !== '\n') idx++;
            continue;
        }
        if (ch === '/' && src.charAt(idx + 1) === '*') {
            idx += 2;
            while (idx < len && !(src.charAt(idx) === '*' && src.charAt(idx + 1) === '/')) idx++;
            idx += 2;
            continue;
        }
        break;
    }
    return idx;
}

function readKotlinStringPart(src, idx) {
    // Assumes src[idx] === '"'
    idx++;
    var out = '';
    while (idx < src.length) {
        var ch = src.charAt(idx);
        if (ch === '\\' && idx + 1 < src.length) {
            var next = src.charAt(idx + 1);
            if (next === 'n') out += '\n';
            else if (next === 'r') out += '\r';
            else if (next === 't') out += '\t';
            else if (next === '"' || next === '\\' || next === '$') out += next;
            else out += next;
            idx += 2;
            continue;
        }
        if (ch === '"') {
            return { value: out, next: idx + 1 };
        }
        out += ch;
        idx++;
    }
    return null;
}

function readKotlinStringExpr(src, idx) {
    idx = skipWsAndComments(src, idx);
    if (src.charAt(idx) !== '"') return null;
    var first = readKotlinStringPart(src, idx);
    if (!first) return null;
    var acc = first.value;
    idx = first.next;
    while (true) {
        var probe = skipWsAndComments(src, idx);
        if (src.charAt(probe) !== '+') break;
        probe = skipWsAndComments(src, probe + 1);
        if (src.charAt(probe) !== '"') return null;
        var part = readKotlinStringPart(src, probe);
        if (!part) return null;
        acc += part.value;
        idx = part.next;
    }
    return { value: acc, next: idx };
}

function findMatchingParen(src, openIdx) {
    var depth = 0;
    var i = openIdx;
    var inStr = false;
    while (i < src.length) {
        var ch = src.charAt(i);
        if (inStr) {
            if (ch === '\\') { i += 2; continue; }
            if (ch === '"') inStr = false;
            i++;
            continue;
        }
        if (ch === '"') { inStr = true; i++; continue; }
        if (ch === '/' && src.charAt(i + 1) === '/') {
            i += 2;
            while (i < src.length && src.charAt(i) !== '\n') i++;
            continue;
        }
        if (ch === '/' && src.charAt(i + 1) === '*') {
            i += 2;
            while (i < src.length && !(src.charAt(i) === '*' && src.charAt(i + 1) === '/')) i++;
            i += 2;
            continue;
        }
        if (ch === '(') depth++;
        else if (ch === ')') {
            depth--;
            if (depth === 0) return i;
        }
        i++;
    }
    return -1;
}

function parseKotlinMapOf(body) {
    var out = {};
    var idx = 0;
    while (idx < body.length) {
        idx = skipWsAndComments(body, idx);
        if (idx >= body.length) break;
        if (body.charAt(idx) === ',') { idx++; continue; }
        var kRes = readKotlinStringExpr(body, idx);
        if (!kRes) return null;
        idx = skipWsAndComments(body, kRes.next);
        if (body.slice(idx, idx + 2) !== 'to') return null;
        idx += 2;
        idx = skipWsAndComments(body, idx);
        var ch = body.charAt(idx);
        if (ch === '"') {
            var vRes = readKotlinStringExpr(body, idx);
            if (!vRes) return null;
            out[kRes.value] = vRes.value;
            idx = vRes.next;
        } else {
            var rest = body.slice(idx);
            var numM = /^(-?\d+)/.exec(rest);
            if (numM) {
                out[kRes.value] = parseInt(numM[1], 10);
                idx += numM[1].length;
            } else if (/^true\b/.test(rest)) {
                out[kRes.value] = true;
                idx += 4;
            } else if (/^false\b/.test(rest)) {
                out[kRes.value] = false;
                idx += 5;
            } else {
                return null;
            }
        }
    }
    return out;
}

function parseSingleKotlinClient(block) {
    var client = {};
    var idx = 0;
    while (idx < block.length) {
        idx = skipWsAndComments(block, idx);
        if (idx >= block.length) break;
        if (block.charAt(idx) === ',') { idx++; continue; }
        var nameM = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*=/.exec(block.slice(idx));
        if (!nameM) return null;
        var field = nameM[1];
        idx = skipWsAndComments(block, idx + nameM[0].length);
        if (field === 'context') {
            if (block.slice(idx, idx + 5) !== 'mapOf') return null;
            var open = skipWsAndComments(block, idx + 5);
            if (block.charAt(open) !== '(') return null;
            var close = findMatchingParen(block, open);
            if (close < 0) return null;
            var map = parseKotlinMapOf(block.slice(open + 1, close));
            if (!map) return null;
            client.context = map;
            idx = close + 1;
        } else if (field === 'priority') {
            var pM = /^(\d+)/.exec(block.slice(idx));
            if (!pM) return null;
            client.priority = parseInt(pM[1], 10);
            idx += pM[1].length;
        } else {
            var sRes = readKotlinStringExpr(block, idx);
            if (!sRes) return null;
            client[field] = sRes.value;
            idx = sRes.next;
        }
    }
    if (typeof client.key !== 'string' || !client.key) return null;
    if (typeof client.id !== 'string' || !client.id) return null;
    if (typeof client.version !== 'string' || !client.version) return null;
    if (typeof client.userAgent !== 'string' || !client.userAgent) return null;
    if (!client.context || typeof client.context !== 'object') return null;
    if (typeof client.context.clientName !== 'string' || !client.context.clientName) return null;
    if (typeof client.context.clientVersion !== 'string' || !client.context.clientVersion) return null;
    if (typeof client.priority !== 'number' || !isFinite(client.priority)) client.priority = 99;
    return client;
}

function parseKotlinClients(source) {
    if (typeof source !== 'string' || !source) return null;
    var list = [];
    var pos = 0;
    while (true) {
        var hit = source.indexOf('YouTubeClient(', pos);
        if (hit < 0) break;
        var prev = hit > 0 ? source.charAt(hit - 1) : '';
        if (/[a-zA-Z0-9_]/.test(prev)) {
            pos = hit + 14;
            continue;
        }
        var openIdx = hit + 'YouTubeClient'.length;
        var closeIdx = findMatchingParen(source, openIdx);
        if (closeIdx < 0) break;
        var inner = source.slice(openIdx + 1, closeIdx);
        pos = closeIdx + 1;
        // Skip data class declaration (uses "val key: String")
        if (/\bval\s+key\s*:/.test(inner)) continue;
        var parsed = parseSingleKotlinClient(inner);
        if (parsed) list.push(parsed);
    }
    if (!list.length) return null;
    list.sort(function (a, b) { return a.priority - b.priority; });
    return list;
}

function validateClientList(list) {
    if (!Array.isArray(list) || !list.length) return false;
    for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if (!c || typeof c !== 'object') return false;
        if (typeof c.key !== 'string' || !c.key) return false;
        if (typeof c.id !== 'string' || !c.id) return false;
        if (typeof c.version !== 'string' || !c.version) return false;
        if (typeof c.userAgent !== 'string' || !c.userAgent) return false;
        if (!c.context || typeof c.context.clientName !== 'string' || typeof c.context.clientVersion !== 'string') return false;
    }
    return true;
}

function parseExpireSeconds(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl) return 0;
    try {
        var parsed = urlLib.parse(rawUrl, true);
        if (parsed && parsed.query && parsed.query.expire) {
            var sec = parseInt(String(parsed.query.expire), 10);
            if (isFinite(sec) && sec > 0) return sec;
        }
    } catch (e) { /* ignore */ }
    return 0;
}

function parseHeight(fmt) {
    if (typeof fmt.height === 'number' && fmt.height > 0) return fmt.height;
    if (typeof fmt.qualityLabel === 'string') {
        var m = QUALITY_RE.exec(fmt.qualityLabel);
        if (m) return parseInt(m[1], 10);
    }
    return 0;
}

function extractCodecsString(mimeType) {
    if (typeof mimeType !== 'string') return '';
    var m = CODECS_RE.exec(mimeType);
    return m ? m[1] : '';
}

function hasValidRange(r) {
    if (!r || typeof r !== 'object') return false;
    var s = Number(r.start);
    var e = Number(r.end);
    return isFinite(s) && isFinite(e) && s >= 0 && e >= s;
}

function selectAdaptivePair(adaptiveFormats, maxHeight) {
    if (!Array.isArray(adaptiveFormats) || !adaptiveFormats.length) return null;
    var capHeight = typeof maxHeight === 'number' && maxHeight > 0 ? maxHeight : 1080;
    var bestVideo = null;
    var bestAudio = null;

    for (var i = 0; i < adaptiveFormats.length; i++) {
        var f = adaptiveFormats[i];
        if (!f || typeof f.url !== 'string' || !f.url) continue;
        var mime = String(f.mimeType || '').toLowerCase();
        if (!hasValidRange(f.initRange) || !hasValidRange(f.indexRange)) continue;

        if (mime.indexOf('video/mp4') === 0) {
            var codecs = extractCodecsString(f.mimeType).toLowerCase();
            if (codecs.indexOf('avc1') < 0) continue;
            var h = parseHeight(f);
            if (h <= 0 || h > capHeight) continue;
            var bitrate = Number(f.bitrate) || 0;
            var fps = Number(f.fps) || 0;
            if (!bestVideo ||
                h > bestVideo.height ||
                (h === bestVideo.height && fps > bestVideo.fps) ||
                (h === bestVideo.height && fps === bestVideo.fps && bitrate > bestVideo.bitrate)) {
                bestVideo = {
                    itag: String(f.itag || ''),
                    url: f.url,
                    mimeType: f.mimeType,
                    codecs: extractCodecsString(f.mimeType),
                    width: Number(f.width) || 0,
                    height: h,
                    fps: fps,
                    bitrate: bitrate,
                    initRange: { start: String(f.initRange.start), end: String(f.initRange.end) },
                    indexRange: { start: String(f.indexRange.start), end: String(f.indexRange.end) }
                };
            }
        } else if (mime.indexOf('audio/mp4') === 0) {
            if (f.audioTrack && f.audioTrack.audioIsDefault === false) continue;
            var itagNum = Number(f.itag) || 0;
            var aRank = itagNum === 140 ? 3 : (itagNum === 139 ? 2 : 1);
            var aBitrate = Number(f.bitrate) || 0;
            if (!bestAudio ||
                aRank > bestAudio._rank ||
                (aRank === bestAudio._rank && aBitrate > bestAudio.bitrate)) {
                bestAudio = {
                    _rank: aRank,
                    itag: String(f.itag || ''),
                    url: f.url,
                    mimeType: f.mimeType,
                    codecs: extractCodecsString(f.mimeType),
                    bitrate: aBitrate,
                    audioSampleRate: f.audioSampleRate ? String(f.audioSampleRate) : '',
                    lang: f.audioTrack && f.audioTrack.id ? String(f.audioTrack.id).split('.')[0] : '',
                    initRange: { start: String(f.initRange.start), end: String(f.initRange.end) },
                    indexRange: { start: String(f.indexRange.start), end: String(f.indexRange.end) }
                };
            }
        }
    }

    if (!bestVideo || !bestAudio) return null;
    delete bestAudio._rank;
    return { video: bestVideo, audio: bestAudio };
}

function selectProgressiveMp4(formats, maxHeight) {
    if (!Array.isArray(formats) || !formats.length) return null;
    var capHeight = typeof maxHeight === 'number' && maxHeight > 0 ? maxHeight : 1080;
    var best = null;
    for (var i = 0; i < formats.length; i++) {
        var f = formats[i];
        if (!f || typeof f.url !== 'string' || !f.url) continue;
        var mime = String(f.mimeType || '').toLowerCase();
        if (mime.indexOf('video/mp4') !== 0) continue;
        var h = parseHeight(f);
        var withinCap = h > 0 && h <= capHeight ? 1 : 0;
        var bitrate = Number(f.bitrate) || 0;
        if (!best ||
            withinCap > best._withinCap ||
            (withinCap === best._withinCap && h > best.height) ||
            (withinCap === best._withinCap && h === best.height && bitrate > best.bitrate)) {
            best = {
                _withinCap: withinCap,
                itag: String(f.itag || ''),
                url: f.url,
                mimeType: f.mimeType,
                width: Number(f.width) || 0,
                height: h,
                bitrate: bitrate
            };
        }
    }
    if (!best) return null;
    delete best._withinCap;
    return best;
}

function extractCaptions(playerJson) {
    var renderer = playerJson && playerJson.captions && playerJson.captions.playerCaptionsTracklistRenderer;
    var tracks = renderer && Array.isArray(renderer.captionTracks) ? renderer.captionTracks : [];
    var out = [];
    for (var i = 0; i < tracks.length; i++) {
        var t = tracks[i];
        if (!t || typeof t.baseUrl !== 'string' || !t.baseUrl) continue;
        var name = '';
        if (t.name) {
            if (typeof t.name.simpleText === 'string') name = t.name.simpleText;
            else if (Array.isArray(t.name.runs) && t.name.runs[0] && typeof t.name.runs[0].text === 'string') {
                name = t.name.runs[0].text;
            }
        }
        var lang = String(t.languageCode || '').toLowerCase();
        if (!lang) continue;
        out.push({
            lang: lang,
            name: name || lang,
            isAutoGenerated: t.kind === 'asr',
            url: toVttUrl(t.baseUrl)
        });
    }
    return out;
}

function scoreSubtitleTrack(track, reqLang) {
    var tLang = String(track.lang || '').toLowerCase();
    var rLang = String(reqLang || 'en').toLowerCase();
    var rBase = rLang.split('-')[0];
    var tBase = tLang.split('-')[0];
    var score = 0;
    if (tLang === rLang) score += 1000;
    else if (rBase && tBase === rBase) score += 700;
    else if (tLang === 'en') score += 400;
    else if (tBase === 'en') score += 250;
    if (!track.isAutoGenerated) score += 100;
    return score;
}

function sortSubtitles(tracks, reqLang) {
    if (!Array.isArray(tracks) || !tracks.length) return [];
    var copy = tracks.slice();
    copy.sort(function (a, b) {
        return scoreSubtitleTrack(b, reqLang) - scoreSubtitleTrack(a, reqLang);
    });
    return copy;
}

function httpRequest(opts, bodyStr, cb) {
    var parsed = urlLib.parse(opts.url);
    var isHttps = parsed.protocol === 'https:';
    var transport = isHttps ? https : http;
    var headers = clonePlain(opts.headers || {});
    var buf = bodyStr != null ? bufFrom(bodyStr, 'utf8') : null;
    if (buf !== null) headers['Content-Length'] = String(buf.length);

    var reqOpts = {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: parsed.path || '/',
        method: opts.method || 'GET',
        headers: headers
    };

    var done = false;
    function finish(err, res) {
        if (done) return;
        done = true;
        cb(err, res);
    }

    var req = transport.request(reqOpts, function (res) {
        var status = res.statusCode || 0;
        var loc = res.headers && res.headers.location;
        var redirectsLeft = typeof opts.redirectsLeft === 'number' ? opts.redirectsLeft : MAX_REDIRECTS;
        if ((status === 301 || status === 302 || status === 303 || status === 307 || status === 308) && loc && redirectsLeft > 0) {
            res.resume();
            var nextUrl = urlLib.resolve(opts.url, loc);
            var nextOpts = {
                url: nextUrl,
                method: status === 303 ? 'GET' : (opts.method || 'GET'),
                headers: clonePlain(opts.headers || {}),
                redirectsLeft: redirectsLeft - 1,
                timeoutMs: opts.timeoutMs
            };
            httpRequest(nextOpts, status === 303 ? null : bodyStr, finish);
            return;
        }
        var chunks = [];
        var total = 0;
        var maxBytes = opts.maxBytes || (4 * 1024 * 1024);
        res.on('data', function (chunk) {
            total += chunk.length;
            if (total <= maxBytes) chunks.push(chunk);
        });
        res.on('end', function () {
            if (total > maxBytes) {
                finish(new Error('Response exceeded limit'));
                return;
            }
            finish(null, {
                status: status,
                headers: res.headers || {},
                body: Buffer.concat(chunks).toString('utf8')
            });
        });
        res.on('error', function (err) {
            finish(err);
        });
    });

    req.setTimeout(opts.timeoutMs || REQUEST_TIMEOUT_MS, function () {
        try { req.abort(); } catch (e) { /* ignore */ }
        finish(new Error('Request timeout'));
    });
    req.on('error', function (err) {
        finish(err);
    });
    if (buf !== null) req.write(buf);
    req.end();
}

function createExtractor(opts) {
    opts = opts || {};
    var nowFn = typeof opts.now === 'function' ? opts.now : function () { return Date.now(); };
    var httpFn = typeof opts.httpRequest === 'function' ? opts.httpRequest : httpRequest;
    var dataDir = opts.dataDir || null;
    var syncUrl = opts.syncUrl || KOTLIN_SOURCE_URL;
    var logFn = typeof opts.log === 'function' ? opts.log : function () {};

    var clients = DEFAULT_CLIENTS.map(clonePlain);
    var lastWorkingKey = null;
    var cachedWatchConfig = null;
    var watchConfigInFlight = null;

    var consecutiveFailures = 0;
    var backoffIdx = 0;
    var blockedUntil = 0;

    var cache = Object.create(null);
    var cacheOrder = [];
    var inFlight = Object.create(null);

    var stats = { hits: 0, misses: 0, errors: 0 };
    var syncTimer = null;
    var lastProfileSyncAt = 0;
    var lastProfileSyncOk = false;

    function loadPersistedClients() {
        if (!dataDir) return;
        try {
            var file = path.join(dataDir, 'clients-cache.json');
            var raw = fs.readFileSync(file, 'utf8');
            var parsed = JSON.parse(raw);
            if (parsed && validateClientList(parsed.clients)) {
                clients = parsed.clients;
                if (typeof parsed.syncedAt === 'number') lastProfileSyncAt = parsed.syncedAt;
            }
        } catch (e) { /* use built-in defaults */ }
    }

    function savePersistedClients(list, syncedAt) {
        if (!dataDir) return;
        try {
            if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir);
        } catch (e) { /* exists or cannot create */ }
        try {
            var file = path.join(dataDir, 'clients-cache.json');
            var tmp = file + '.tmp';
            fs.writeFileSync(tmp, JSON.stringify({ syncedAt: syncedAt, clients: list }, null, 2) + '\n', 'utf8');
            fs.renameSync(tmp, file);
        } catch (e) { /* best effort */ }
    }

    function syncProfiles(cb) {
        httpFn({
            url: syncUrl,
            method: 'GET',
            headers: { 'User-Agent': WATCH_UA },
            timeoutMs: REQUEST_TIMEOUT_MS
        }, null, function (err, res) {
            if (err || !res || res.status !== 200) {
                if (cb) cb(err || new Error('HTTP ' + (res && res.status)));
                return;
            }
            var parsed = parseKotlinClients(res.body);
            if (!parsed || !validateClientList(parsed)) {
                if (cb) cb(new Error('Failed to parse YouTubeClient profiles'));
                return;
            }
            clients = parsed;
            lastProfileSyncAt = nowFn();
            lastProfileSyncOk = true;
            savePersistedClients(parsed, lastProfileSyncAt);
            logFn('synced ' + parsed.length + ' client profiles');
            if (cb) cb(null, parsed);
        });
    }

    function startBackgroundSync() {
        loadPersistedClients();
        if (opts.disableBackgroundSync) return;
        if (!lastProfileSyncAt || (nowFn() - lastProfileSyncAt) >= PROFILE_SYNC_INTERVAL_MS) {
            syncProfiles(function () {});
        }
        if (syncTimer) clearInterval(syncTimer);
        syncTimer = setInterval(function () {
            syncProfiles(function () {});
        }, PROFILE_SYNC_INTERVAL_MS);
        if (syncTimer.unref) syncTimer.unref();
    }

    function stopBackgroundSync() {
        if (syncTimer) {
            clearInterval(syncTimer);
            syncTimer = null;
        }
    }

    function isRateLimited() {
        return nowFn() < blockedUntil;
    }

    function tripRateLimit(reason) {
        var waitMs = BACKOFF_MS[Math.min(backoffIdx, BACKOFF_MS.length - 1)];
        blockedUntil = nowFn() + waitMs;
        if (backoffIdx < BACKOFF_MS.length - 1) backoffIdx++;
        logFn('rate-limit gate tripped (' + reason + ') for ' + Math.round(waitMs / 1000) + 's');
    }

    function recordSuccess() {
        consecutiveFailures = 0;
        backoffIdx = 0;
        blockedUntil = 0;
    }

    function recordFailure(is429) {
        if (is429) {
            tripRateLimit('HTTP 429');
            return;
        }
        consecutiveFailures++;
        if (consecutiveFailures >= 3) {
            consecutiveFailures = 0;
            tripRateLimit('3 consecutive failures');
        }
    }

    function getOrderedClients() {
        var ordered = clients.slice();
        if (!lastWorkingKey) return ordered;
        for (var i = 0; i < ordered.length; i++) {
            if (ordered[i].key === lastWorkingKey) {
                var first = ordered.splice(i, 1)[0];
                ordered.unshift(first);
                break;
            }
        }
        return ordered;
    }

    function fetchWatchConfig(ytId, forceRefresh) {
        var now = nowFn();
        if (!forceRefresh && cachedWatchConfig && (now - cachedWatchConfig.fetchedAt) < cachedWatchConfig.ttlMs) {
            return Promise.resolve(cachedWatchConfig);
        }
        if (watchConfigInFlight) return watchConfigInFlight;

        watchConfigInFlight = new Promise(function (resolve) {
            var watchUrl = 'https://www.youtube.com/watch?v=' + encodeURIComponent(ytId) + '&hl=en';
            httpFn({
                url: watchUrl,
                method: 'GET',
                headers: {
                    'User-Agent': WATCH_UA,
                    'Accept-Language': 'en-US,en;q=0.9',
                    'Cookie': SOCS_COOKIE
                },
                timeoutMs: REQUEST_TIMEOUT_MS
            }, null, function (err, res) {
                watchConfigInFlight = null;
                var currentNow = nowFn();
                if (!err && res && res.status === 429) {
                    cachedWatchConfig = {
                        apiKey: FALLBACK_API_KEY,
                        visitorData: null,
                        fetchedAt: currentNow,
                        ttlMs: FALLBACK_CONFIG_TTL_MS,
                        rateLimited: true
                    };
                    resolve(cachedWatchConfig);
                    return;
                }
                if (!err && res && res.status === 200 && res.body) {
                    var keyM = API_KEY_RE.exec(res.body);
                    var visM = VISITOR_DATA_RE.exec(res.body);
                    if (keyM && keyM[1]) {
                        cachedWatchConfig = {
                            apiKey: keyM[1],
                            visitorData: visM ? visM[1] : null,
                            fetchedAt: currentNow,
                            ttlMs: CONFIG_TTL_MS
                        };
                        resolve(cachedWatchConfig);
                        return;
                    }
                }
                cachedWatchConfig = {
                    apiKey: FALLBACK_API_KEY,
                    visitorData: null,
                    fetchedAt: currentNow,
                    ttlMs: FALLBACK_CONFIG_TTL_MS
                };
                resolve(cachedWatchConfig);
            });
        });
        return watchConfigInFlight;
    }

    function callPlayerClient(ytId, client, watchCfg) {
        return new Promise(function (resolve) {
            var clientCtx = clonePlain(client.context);
            if (watchCfg && watchCfg.visitorData) clientCtx.visitorData = watchCfg.visitorData;

            var payload = {
                videoId: ytId,
                context: { client: clientCtx },
                playbackContext: {
                    contentPlaybackContext: {
                        html5Preference: 'HTML5_PREF_WANTS'
                    }
                },
                contentCheckOk: true,
                racyCheckOk: true
            };

            var headers = {
                'Content-Type': 'application/json',
                'User-Agent': client.userAgent,
                'X-YouTube-Client-Name': client.id,
                'X-YouTube-Client-Version': client.version,
                'Origin': 'https://www.youtube.com',
                'Referer': 'https://www.youtube.com/watch?v=' + ytId,
                'Accept-Language': 'en-US,en;q=0.9'
            };
            if (watchCfg && watchCfg.visitorData) {
                headers['x-goog-visitor-id'] = watchCfg.visitorData;
            }

            var endpoint = 'https://www.youtube.com/youtubei/v1/player?key=' +
                encodeURIComponent(watchCfg.apiKey || FALLBACK_API_KEY) + '&prettyPrint=false';

            httpFn({
                url: endpoint,
                method: 'POST',
                headers: headers,
                timeoutMs: REQUEST_TIMEOUT_MS
            }, JSON.stringify(payload), function (err, res) {
                if (err) {
                    resolve({ ok: false, reason: 'network_error', error: err.message });
                    return;
                }
                if (res.status === 429) {
                    resolve({ ok: false, rateLimited: true, reason: 'rate_limited', error: 'HTTP 429' });
                    return;
                }
                if (res.status < 200 || res.status >= 300) {
                    resolve({ ok: false, reason: 'http_' + res.status, error: 'HTTP ' + res.status });
                    return;
                }
                var data;
                try { data = JSON.parse(res.body); }
                catch (e) { resolve({ ok: false, reason: 'invalid_json', error: 'Invalid player JSON' }); return; }

                var ps = data && data.playabilityStatus;
                var status = ps && ps.status ? String(ps.status) : '';
                if (status === 'LOGIN_REQUIRED') {
                    resolve({ ok: false, loginRequired: true, reason: 'LOGIN_REQUIRED', error: ps.reason || 'LOGIN_REQUIRED' });
                    return;
                }
                if (status && status !== 'OK') {
                    resolve({ ok: false, reason: status, error: ps.reason || status });
                    return;
                }
                resolve({ ok: true, data: data });
            });
        });
    }

    function pickBestPlayback(ytId, client, playerJson, maxHeight) {
        var sd = playerJson && playerJson.streamingData;
        if (!sd) return null;
        var durationSec = Number(playerJson.videoDetails && playerJson.videoDetails.lengthSeconds) || 0;
        var captions = extractCaptions(playerJson);

        var adaptive = selectAdaptivePair(sd.adaptiveFormats, maxHeight);
        if (adaptive) {
            return {
                ok: true,
                ytId: ytId,
                client: client.key,
                userAgent: client.userAgent,
                streamType: 'dash',
                video: adaptive.video,
                audio: adaptive.audio,
                durationSec: durationSec,
                captions: captions,
                urlsToCheck: [adaptive.video.url, adaptive.audio.url]
            };
        }
        if (typeof sd.hlsManifestUrl === 'string' && sd.hlsManifestUrl) {
            return {
                ok: true,
                ytId: ytId,
                client: client.key,
                userAgent: client.userAgent,
                streamType: 'hls',
                hlsUrl: sd.hlsManifestUrl,
                durationSec: durationSec,
                captions: captions,
                urlsToCheck: [sd.hlsManifestUrl]
            };
        }
        var mp4 = selectProgressiveMp4(sd.formats, maxHeight);
        if (mp4) {
            return {
                ok: true,
                ytId: ytId,
                client: client.key,
                userAgent: client.userAgent,
                streamType: 'mp4',
                mp4: mp4,
                durationSec: durationSec,
                captions: captions,
                urlsToCheck: [mp4.url]
            };
        }
        return null;
    }

    function computeExpiresAt(urlsToCheck) {
        var now = nowFn();
        var cap = now + CACHE_MAX_TTL_MS;
        var minExpireMs = Infinity;
        for (var i = 0; i < urlsToCheck.length; i++) {
            var sec = parseExpireSeconds(urlsToCheck[i]);
            if (sec > 0) {
                var expMs = (sec * 1000) - CACHE_EXPIRE_SAFETY_MS;
                if (expMs < minExpireMs) minExpireMs = expMs;
            }
        }
        if (!isFinite(minExpireMs)) return now + CACHE_DEFAULT_TTL_MS;
        return Math.min(cap, minExpireMs);
    }

    function touchLru(key) {
        var idx = cacheOrder.indexOf(key);
        if (idx >= 0) cacheOrder.splice(idx, 1);
        cacheOrder.push(key);
    }

    function getCached(key) {
        var entry = cache[key];
        if (!entry) return null;
        if (nowFn() >= entry.expiresAt) {
            delete cache[key];
            var idx = cacheOrder.indexOf(key);
            if (idx >= 0) cacheOrder.splice(idx, 1);
            return null;
        }
        touchLru(key);
        return entry.value;
    }

    function putCached(key, val, urlsToCheck) {
        var expiresAt = computeExpiresAt(urlsToCheck || []);
        if (expiresAt <= nowFn()) return;
        cache[key] = { value: val, expiresAt: expiresAt };
        touchLru(key);
        while (cacheOrder.length > CACHE_MAX_ENTRIES) {
            var evict = cacheOrder.shift();
            delete cache[evict];
        }
    }

    function runClientsOnce(ytId, watchCfg, maxHeight) {
        var ordered = getOrderedClients();
        var idx = 0;
        var sawLoginRequired = false;
        var sawRateLimit = false;
        var lastReason = 'no_streams';
        var lastError = 'No playable streams found';

        function next() {
            if (idx >= ordered.length) {
                return Promise.resolve({
                    ok: false,
                    loginRequired: sawLoginRequired,
                    rateLimited: sawRateLimit,
                    reason: sawRateLimit ? 'rate_limited' : lastReason,
                    error: lastError
                });
            }
            var client = ordered[idx++];
            return callPlayerClient(ytId, client, watchCfg).then(function (resp) {
                if (resp.rateLimited) {
                    sawRateLimit = true;
                    return { ok: false, rateLimited: true, reason: 'rate_limited', error: 'HTTP 429' };
                }
                if (resp.loginRequired) sawLoginRequired = true;
                if (!resp.ok) {
                    lastReason = resp.reason || 'client_failed';
                    lastError = resp.error || lastReason;
                    return next();
                }
                var picked = pickBestPlayback(ytId, client, resp.data, maxHeight);
                if (!picked) {
                    lastReason = 'no_playable_formats';
                    lastError = 'No compatible formats on ' + client.key;
                    return next();
                }
                return picked;
            });
        }
        return next();
    }

    function formatResultForLang(raw, lang) {
        var out = clonePlain(raw);
        delete out.urlsToCheck;
        out.subtitles = sortSubtitles(raw.captions, lang || 'en');
        delete out.captions;
        return out;
    }

    function extract(input, reqOpts) {
        reqOpts = reqOpts || {};
        var ytId = extractVideoId(input);
        if (!ytId) {
            return Promise.resolve({ ok: false, fallback: false, reason: 'invalid_id', error: 'Invalid YouTube video id' });
        }
        var maxHeight = typeof reqOpts.maxHeight === 'number' && reqOpts.maxHeight > 0 ? reqOpts.maxHeight : 1080;
        var lang = typeof reqOpts.lang === 'string' && reqOpts.lang ? reqOpts.lang : 'en';
        var cacheKey = ytId + ':' + maxHeight;

        var hit = getCached(cacheKey);
        if (hit) {
            stats.hits++;
            return Promise.resolve(formatResultForLang(hit, lang));
        }
        if (isRateLimited()) {
            return Promise.resolve({ ok: false, fallback: true, reason: 'rate_limited', error: 'Rate limit backoff active' });
        }
        stats.misses++;

        if (inFlight[cacheKey]) {
            return inFlight[cacheKey].then(function (res) {
                if (!res.ok) return res;
                return formatResultForLang(res, lang);
            });
        }

        var job = fetchWatchConfig(ytId, false).then(function (watchCfg) {
            if (watchCfg.rateLimited) {
                recordFailure(true);
                return { ok: false, fallback: true, reason: 'rate_limited', error: 'Watch page HTTP 429' };
            }
            return runClientsOnce(ytId, watchCfg, maxHeight).then(function (attempt) {
                if (!attempt.ok && attempt.loginRequired) {
                    return fetchWatchConfig(ytId, true).then(function (freshCfg) {
                        if (freshCfg.rateLimited) {
                            recordFailure(true);
                            return { ok: false, fallback: true, reason: 'rate_limited', error: 'Watch page HTTP 429' };
                        }
                        return runClientsOnce(ytId, freshCfg, maxHeight);
                    });
                }
                return attempt;
            });
        }).then(function (finalRes) {
            delete inFlight[cacheKey];
            if (finalRes.ok) {
                lastWorkingKey = finalRes.client;
                recordSuccess();
                putCached(cacheKey, finalRes, finalRes.urlsToCheck);
                return finalRes;
            }
            stats.errors++;
            recordFailure(!!finalRes.rateLimited);
            return {
                ok: false,
                fallback: true,
                reason: finalRes.rateLimited ? 'rate_limited' : (finalRes.reason || 'extraction_failed'),
                error: finalRes.error || finalRes.reason || 'Extraction failed'
            };
        }, function (err) {
            delete inFlight[cacheKey];
            stats.errors++;
            recordFailure(false);
            return { ok: false, fallback: true, reason: 'internal_error', error: String(err && err.message || err) };
        });

        inFlight[cacheKey] = job;
        return job.then(function (res) {
            if (!res.ok) return res;
            return formatResultForLang(res, lang);
        });
    }

    function clearCache() {
        cache = Object.create(null);
        cacheOrder = [];
        consecutiveFailures = 0;
        backoffIdx = 0;
        blockedUntil = 0;
    }

    function getStatus() {
        return {
            activeClients: clients.map(function (c) { return c.key; }),
            lastWorkingClient: lastWorkingKey,
            rateLimited: isRateLimited(),
            blockedUntil: blockedUntil,
            cacheSize: cacheOrder.length,
            hits: stats.hits,
            misses: stats.misses,
            errors: stats.errors,
            lastProfileSyncAt: lastProfileSyncAt,
            lastProfileSyncOk: lastProfileSyncOk
        };
    }

    return {
        extract: extract,
        clearCache: clearCache,
        isRateLimited: isRateLimited,
        getStatus: getStatus,
        syncProfiles: syncProfiles,
        startBackgroundSync: startBackgroundSync,
        stopBackgroundSync: stopBackgroundSync
    };
}

module.exports = {
    DEFAULT_CLIENTS: DEFAULT_CLIENTS,
    FALLBACK_API_KEY: FALLBACK_API_KEY,
    SOCS_COOKIE: SOCS_COOKIE,
    createExtractor: createExtractor,
    extractVideoId: extractVideoId,
    parseKotlinClients: parseKotlinClients,
    toVttUrl: toVttUrl,
    selectAdaptivePair: selectAdaptivePair,
    selectProgressiveMp4: selectProgressiveMp4,
    extractCaptions: extractCaptions,
    sortSubtitles: sortSubtitles
};
