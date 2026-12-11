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
var BOT_CHECK_RE = /\bbot\b/i;
var AGE_CHECK_RE = /\bage\b/i;

var FALLBACK_API_KEY = 'AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8';
var SOCS_COOKIE = 'SOCS=CAISNQgDEitib3FfaWRlbnRpdHlmcm9udGVuZHVpc2VydmVyXzIwMjMwODI5LjA3X3AxGgJlbiACGgYIgJnPpwY';
var WATCH_UA = 'Mozilla/5.0 (Linux; Android 12; Android TV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/133.0.0.0 Safari/537.36';
var PREWARM_VIDEO_ID = 'dQw4w9WgXcQ';
var PREFERRED_SEPARATE_CLIENT = 'visionos';
var KOTLIN_SOURCE_URL = 'https://raw.githubusercontent.com/NuvioMedia/NuvioTV/dev/app/src/main/java/com/nuvio/tv/data/trailer/InAppYouTubeExtractor.kt';

var CONFIG_TTL_MS = 3 * 60 * 60 * 1000;
var FALLBACK_CONFIG_TTL_MS = 10 * 60 * 1000;
var PROFILE_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;
var CACHE_MAX_ENTRIES = 64;
var CACHE_MAX_TTL_MS = 2 * 60 * 60 * 1000;
var CACHE_DEFAULT_TTL_MS = 30 * 60 * 1000;
var CACHE_EXPIRE_SAFETY_MS = 10 * 60 * 1000;
var REQUEST_TIMEOUT_MS = 15 * 1000;
var PROBE_TIMEOUT_MS = 2 * 1000;
var MAX_REDIRECTS = 5;
var MAX_CONCURRENT_EXTRACTIONS = 4;
var MAX_QUEUED_EXTRACTIONS = 16;
var BACKOFF_MS = [60 * 1000, 2 * 60 * 1000, 4 * 60 * 1000, 8 * 60 * 1000, 15 * 60 * 1000];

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
        priority: 1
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

function hasNParam(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl) return false;
    try {
        var parsed = urlLib.parse(rawUrl, true);
        return Boolean(parsed && parsed.query && typeof parsed.query.n === 'string' && parsed.query.n.length > 0);
    } catch (e) {
        return false;
    }
}

function isHdrFormat(f) {
    if (!f || typeof f !== 'object') return false;
    var transfer = f.colorInfo && f.colorInfo.transferCharacteristics ? String(f.colorInfo.transferCharacteristics) : '';
    if (transfer.indexOf('SMPTEST2084') >= 0 || transfer.indexOf('ARIB_STD_B67') >= 0) return true;
    var q = typeof f.qualityLabel === 'string' ? f.qualityLabel.toUpperCase() : '';
    return q.indexOf('HDR') >= 0;
}

function videoCodecRank(mime, codecs) {
    var m = String(mime || '').toLowerCase();
    var c = String(codecs || '').toLowerCase();
    if (m.indexOf('video/mp4') === 0) {
        if (c.indexOf('avc1') >= 0) return 0;
        if (c.indexOf('hev1') >= 0 || c.indexOf('hvc1') >= 0) return 1;
        if (c.indexOf('av01') >= 0) return 4;
        return 2;
    }
    if (m.indexOf('video/webm') === 0) {
        if (c.indexOf('vp9') >= 0 || c.indexOf('vp09') >= 0 || c.indexOf('vp8') >= 0) return 3;
        return 4;
    }
    return 5;
}

function audioCodecRank(mime, codecs, itagNum) {
    var m = String(mime || '').toLowerCase();
    var c = String(codecs || '').toLowerCase();
    if (m.indexOf('audio/mp4') === 0) {
        if (!c || c.indexOf('mp4a') >= 0) {
            if (itagNum === 140) return 0;
            if (itagNum === 139) return 1;
            return 2;
        }
        return 3;
    }
    return 4;
}

function compareVideoCandidates(a, b) {
    if (a._codecRank !== b._codecRank) return a._codecRank - b._codecRank;
    var aHasN = a._hasN ? 1 : 0;
    var bHasN = b._hasN ? 1 : 0;
    if (aHasN !== bHasN) return aHasN - bHasN;
    if (b.height !== a.height) return b.height - a.height;
    if (b.fps !== a.fps) return b.fps - a.fps;
    if (b.bitrate !== a.bitrate) return b.bitrate - a.bitrate;
    return (a._priority || 0) - (b._priority || 0);
}

function compareAudioCandidates(a, b, preferredClient) {
    if (a._codecRank !== b._codecRank) return a._codecRank - b._codecRank;
    var aHasN = a._hasN ? 1 : 0;
    var bHasN = b._hasN ? 1 : 0;
    if (aHasN !== bHasN) return aHasN - bHasN;
    if (b.bitrate !== a.bitrate) return b.bitrate - a.bitrate;
    if (preferredClient) {
        var aMatch = a._client === preferredClient ? 0 : 1;
        var bMatch = b._client === preferredClient ? 0 : 1;
        if (aMatch !== bMatch) return aMatch - bMatch;
    }
    return (a._priority || 0) - (b._priority || 0);
}

function collectAdaptiveFormats(adaptiveFormats, clientInfo, videosOut, audiosOut) {
    if (!Array.isArray(adaptiveFormats) || !adaptiveFormats.length) return;
    var cKey = clientInfo ? clientInfo.key : '';
    var cPrio = clientInfo && typeof clientInfo.priority === 'number' ? clientInfo.priority : 0;
    var cUa = clientInfo ? clientInfo.userAgent : WATCH_UA;

    for (var i = 0; i < adaptiveFormats.length; i++) {
        var f = adaptiveFormats[i];
        if (!f || typeof f.url !== 'string' || !f.url) continue;
        if (!hasValidRange(f.initRange) || !hasValidRange(f.indexRange)) continue;
        var mime = String(f.mimeType || '').toLowerCase();

        if (mime.indexOf('video/') === 0) {
            if (isHdrFormat(f)) continue;
            var codecs = extractCodecsString(f.mimeType);
            var rank = videoCodecRank(mime, codecs);
            if (rank >= 4) continue;
            var h = parseHeight(f);
            if (h <= 0) continue;
            videosOut.push({
                _codecRank: rank,
                _hasN: hasNParam(f.url),
                _client: cKey,
                _priority: cPrio,
                userAgent: cUa,
                itag: String(f.itag || ''),
                url: f.url,
                mimeType: f.mimeType,
                codecs: codecs,
                width: Number(f.width) || 0,
                height: h,
                fps: Number(f.fps) || 0,
                bitrate: Number(f.bitrate) || Number(f.averageBitrate) || 0,
                initRange: { start: String(f.initRange.start), end: String(f.initRange.end) },
                indexRange: { start: String(f.indexRange.start), end: String(f.indexRange.end) }
            });
        } else if (mime.indexOf('audio/') === 0) {
            if (f.audioTrack && f.audioTrack.audioIsDefault === false) continue;
            var aCodecs = extractCodecsString(f.mimeType);
            var itagNum = Number(f.itag) || 0;
            var aRank = audioCodecRank(mime, aCodecs, itagNum);
            if (aRank >= 4) continue;
            audiosOut.push({
                _codecRank: aRank,
                _hasN: hasNParam(f.url),
                _client: cKey,
                _priority: cPrio,
                userAgent: cUa,
                itag: String(f.itag || ''),
                url: f.url,
                mimeType: f.mimeType,
                codecs: aCodecs,
                bitrate: Number(f.bitrate) || Number(f.averageBitrate) || 0,
                audioSampleRate: f.audioSampleRate ? String(f.audioSampleRate) : '',
                lang: f.audioTrack && f.audioTrack.id ? String(f.audioTrack.id).split('.')[0] : '',
                initRange: { start: String(f.initRange.start), end: String(f.initRange.end) },
                indexRange: { start: String(f.indexRange.start), end: String(f.indexRange.end) }
            });
        }
    }
}

function capVideoCandidates(videos, maxHeight) {
    var capHeight = typeof maxHeight === 'number' && maxHeight > 0 ? maxHeight : 1080;
    var maxWidth = Math.floor(capHeight * 16 / 9);
    var within = [];
    for (var i = 0; i < videos.length; i++) {
        var v = videos[i];
        if (v.height <= capHeight && (!v.width || v.width <= maxWidth)) {
            within.push(v);
        }
    }
    return within.length ? within : videos.slice();
}

function stripInternalCandidate(c) {
    var out = clonePlain(c);
    var keys = Object.keys(out);
    for (var i = 0; i < keys.length; i++) {
        if (keys[i].charAt(0) === '_') delete out[keys[i]];
    }
    return out;
}

function selectAdaptivePair(adaptiveFormats, maxHeight) {
    if (!Array.isArray(adaptiveFormats) || !adaptiveFormats.length) return null;
    var videos = [];
    var audios = [];
    collectAdaptiveFormats(adaptiveFormats, null, videos, audios);
    if (!videos.length || !audios.length) return null;

    var capped = capVideoCandidates(videos, maxHeight);
    capped.sort(compareVideoCandidates);
    var bestVideo = capped[0];

    var audioCopy = audios.slice();
    audioCopy.sort(function (a, b) {
        return compareAudioCandidates(a, b, bestVideo._client);
    });
    var bestAudio = audioCopy[0];
    return {
        video: stripInternalCandidate(bestVideo),
        audio: stripInternalCandidate(bestAudio)
    };
}

function selectProgressiveMp4(formats, maxHeight) {
    if (!Array.isArray(formats) || !formats.length) return null;
    var capHeight = typeof maxHeight === 'number' && maxHeight > 0 ? maxHeight : 1080;
    var best = null;
    for (var i = 0; i < formats.length; i++) {
        var f = formats[i];
        if (!f || typeof f.url !== 'string' || !f.url) continue;
        if (isHdrFormat(f)) continue;
        var mime = String(f.mimeType || '').toLowerCase();
        if (mime.indexOf('video/mp4') !== 0) continue;
        var codecs = extractCodecsString(f.mimeType).toLowerCase();
        var isAvc = (!codecs || codecs.indexOf('avc1') >= 0) ? 1 : 0;
        var notHasN = hasNParam(f.url) ? 0 : 1;
        var h = parseHeight(f);
        var withinCap = h > 0 && h <= capHeight ? 1 : 0;
        var bitrate = Number(f.bitrate) || Number(f.averageBitrate) || 0;
        var cPrio = typeof f._priority === 'number' ? f._priority : 0;
        if (!best ||
            isAvc > best._isAvc ||
            (isAvc === best._isAvc && notHasN > best._notHasN) ||
            (isAvc === best._isAvc && notHasN === best._notHasN && withinCap > best._withinCap) ||
            (isAvc === best._isAvc && notHasN === best._notHasN && withinCap === best._withinCap && h > best.height) ||
            (isAvc === best._isAvc && notHasN === best._notHasN && withinCap === best._withinCap && h === best.height && bitrate > best.bitrate) ||
            (isAvc === best._isAvc && notHasN === best._notHasN && withinCap === best._withinCap && h === best.height && bitrate === best.bitrate && cPrio < best._priority)) {
            best = {
                _isAvc: isAvc,
                _notHasN: notHasN,
                _withinCap: withinCap,
                _priority: cPrio,
                _client: f._client || '',
                userAgent: f.userAgent || '',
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
    return stripInternalCandidate(best);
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
    var childAbort = null;
    var activeRes = null;
    function finish(err, res) {
        if (done) return;
        done = true;
        cb(err, res);
    }

    var req = transport.request(reqOpts, function (res) {
        activeRes = res;
        if (done) {
            try { res.destroy(); } catch (e) { /* ignore */ }
            return;
        }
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
                timeoutMs: opts.timeoutMs,
                probeOnly: !!opts.probeOnly
            };
            childAbort = httpRequest(nextOpts, status === 303 ? null : bodyStr, finish);
            return;
        }
        if (opts.probeOnly) {
            try { res.destroy(); } catch (e) { /* ignore */ }
            finish(null, {
                status: status,
                headers: res.headers || {},
                body: ''
            });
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

    return function abortRequest() {
        if (done) return;
        done = true;
        try { req.abort(); } catch (e) { /* ignore */ }
        if (activeRes) {
            try { activeRes.destroy(); } catch (e) { /* ignore */ }
        }
        if (typeof childAbort === 'function') {
            try { childAbort(); } catch (e) { /* ignore */ }
        }
    };
}

function buildCdnProbeCandidates(rawUrl) {
    if (typeof rawUrl !== 'string' || rawUrl.indexOf('googlevideo.com') < 0) return null;
    var parsed;
    try {
        parsed = urlLib.parse(rawUrl, true);
    } catch (e) {
        return null;
    }
    if (!parsed || !parsed.host || !parsed.query || typeof parsed.query.mn !== 'string') return null;
    var rawServers = parsed.query.mn.split(',');
    var servers = [];
    for (var i = 0; i < rawServers.length; i++) {
        var s = rawServers[i].replace(/^\s+|\s+$/g, '');
        if (s) servers.push(s);
    }
    if (servers.length < 2) return null;

    var candidates = [rawUrl];
    var seen = Object.create(null);
    seen[parsed.host] = true;
    for (var j = 0; j < servers.length; j++) {
        var altHost = parsed.host
            .replace(/^rr\d+---/, 'rr' + (j + 1) + '---')
            .replace(/sn-[a-z0-9]+-[a-z0-9]+/, servers[j]);
        if (!altHost || seen[altHost]) continue;
        seen[altHost] = true;
        candidates.push(rawUrl.replace(parsed.host, altHost));
    }
    return candidates;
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

    var backoffIdx = 0;
    var blockedUntil = 0;

    var cache = Object.create(null);
    var cacheOrder = [];
    var inFlight = Object.create(null);
    var inFlightCancelChecks = Object.create(null);
    var maxConcurrent = typeof opts.maxConcurrent === 'number' && opts.maxConcurrent > 0
        ? Math.floor(opts.maxConcurrent) : MAX_CONCURRENT_EXTRACTIONS;
    var maxQueued = typeof opts.maxQueued === 'number' && opts.maxQueued >= 0
        ? Math.floor(opts.maxQueued) : MAX_QUEUED_EXTRACTIONS;
    var activeExtractions = 0;
    var extractWaitQueue = [];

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

    function prewarmWatchConfig() {
        return fetchWatchConfig(PREWARM_VIDEO_ID, false);
    }

    function startBackgroundSync() {
        loadPersistedClients();
        if (opts.disableBackgroundSync) return;
        if (!lastProfileSyncAt || (nowFn() - lastProfileSyncAt) >= PROFILE_SYNC_INTERVAL_MS) {
            syncProfiles(function () {});
        }
        prewarmWatchConfig();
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
        backoffIdx = 0;
        blockedUntil = 0;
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

        var settled = false;
        var p = new Promise(function (resolve) {
            var watchUrl = 'https://www.youtube.com/watch?v=' + encodeURIComponent(ytId || PREWARM_VIDEO_ID) + '&hl=en';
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
                settled = true;
                watchConfigInFlight = null;
                var currentNow = nowFn();
                if (!err && res && res.status === 429) {
                    resolve({
                        apiKey: FALLBACK_API_KEY,
                        visitorData: null,
                        fetchedAt: currentNow,
                        ttlMs: FALLBACK_CONFIG_TTL_MS,
                        rateLimited: true
                    });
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
                if (cachedWatchConfig && cachedWatchConfig.visitorData) {
                    cachedWatchConfig.fetchedAt = currentNow;
                    cachedWatchConfig.ttlMs = FALLBACK_CONFIG_TTL_MS;
                    resolve(cachedWatchConfig);
                    return;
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
        if (!settled) watchConfigInFlight = p;
        return p;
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
                    resolve({ ok: false, retryable: true, reason: 'network_error', error: err.message });
                    return;
                }
                if (res.status === 429) {
                    resolve({ ok: false, rateLimited: true, retryable: true, reason: 'rate_limited', error: 'HTTP 429' });
                    return;
                }
                if (res.status < 200 || res.status >= 300) {
                    resolve({
                        ok: false,
                        retryable: res.status >= 500,
                        reason: 'http_' + res.status,
                        error: 'HTTP ' + res.status
                    });
                    return;
                }
                var data;
                try { data = JSON.parse(res.body); }
                catch (e) { resolve({ ok: false, retryable: true, reason: 'invalid_json', error: 'Invalid player JSON' }); return; }

                var ps = data && data.playabilityStatus;
                var status = ps && ps.status ? String(ps.status) : '';
                if (status === 'LOGIN_REQUIRED') {
                    var lrReason = ps.reason ? String(ps.reason) : 'LOGIN_REQUIRED';
                    if (BOT_CHECK_RE.test(lrReason)) {
                        resolve({ ok: false, botCheck: true, reason: 'LOGIN_REQUIRED', error: lrReason });
                        return;
                    }
                    if (AGE_CHECK_RE.test(lrReason)) {
                        resolve({ ok: false, ageCheck: true, reason: 'LOGIN_REQUIRED', error: lrReason });
                        return;
                    }
                    resolve({ ok: false, loginRequired: true, reason: 'LOGIN_REQUIRED', error: lrReason });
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

    function resolveReachableUrl(rawUrl, userAgent, probeMemo) {
        if (probeMemo && Object.prototype.hasOwnProperty.call(probeMemo, rawUrl)) {
            return probeMemo[rawUrl];
        }
        var candidates = buildCdnProbeCandidates(rawUrl);
        if (!candidates) {
            return Promise.resolve(rawUrl);
        }

        var p = new Promise(function (resolve) {
            var settled = false;
            var pending = candidates.length;
            var aborts = [];
            function abortOthers() {
                for (var a = 0; a < aborts.length; a++) {
                    if (typeof aborts[a] === 'function') {
                        try { aborts[a](); } catch (e) { /* ignore */ }
                    }
                }
                aborts = [];
            }
            var timer = setTimeout(function () {
                if (settled) return;
                settled = true;
                abortOthers();
                resolve(null);
            }, PROBE_TIMEOUT_MS);
            if (timer.unref) timer.unref();

            function done(winner) {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                abortOthers();
                resolve(winner);
            }

            for (var i = 0; i < candidates.length; i++) {
                if (settled) break;
                (function (candidateUrl) {
                    var abortFn = httpFn({
                        url: candidateUrl,
                        method: 'GET',
                        headers: {
                            'User-Agent': userAgent || WATCH_UA,
                            'Accept-Language': 'en-US,en;q=0.9',
                            'Range': 'bytes=0-0'
                        },
                        timeoutMs: PROBE_TIMEOUT_MS,
                        probeOnly: true,
                        maxBytes: 64 * 1024
                    }, null, function (err, res) {
                        if (settled) return;
                        if (!err && res && (res.status === 200 || res.status === 206)) {
                            done(candidateUrl);
                            return;
                        }
                        pending--;
                        if (pending <= 0) done(null);
                    });
                    if (typeof abortFn === 'function') {
                        if (settled) {
                            try { abortFn(); } catch (e) { /* ignore */ }
                        } else {
                            aborts.push(abortFn);
                        }
                    }
                })(candidates[i]);
            }
        });
        if (probeMemo) probeMemo[rawUrl] = p;
        return p;
    }

    function collectClientStreams(client, playerJson, bag) {
        if (!bag.durationSec) {
            bag.durationSec = Number(playerJson.videoDetails && playerJson.videoDetails.lengthSeconds) || 0;
        }
        if (!bag.captions.length) {
            bag.captions = extractCaptions(playerJson);
        }
        var sd = playerJson && playerJson.streamingData;
        if (!sd) return;

        collectAdaptiveFormats(sd.adaptiveFormats, client, bag.adaptiveVideos, bag.adaptiveAudios);

        if (typeof sd.hlsManifestUrl === 'string' && sd.hlsManifestUrl) {
            bag.hlsManifests.push({
                client: client.key,
                priority: typeof client.priority === 'number' ? client.priority : 99,
                userAgent: client.userAgent,
                url: sd.hlsManifestUrl
            });
        }

        if (Array.isArray(sd.formats)) {
            for (var i = 0; i < sd.formats.length; i++) {
                var f = sd.formats[i];
                if (!f || typeof f !== 'object') continue;
                var copy = clonePlain(f);
                copy._client = client.key;
                copy._priority = typeof client.priority === 'number' ? client.priority : 99;
                copy.userAgent = client.userAgent;
                bag.progressives.push(copy);
            }
        }
    }

    function hasPreferredAdaptiveCoverage(bag) {
        if (!bag.adaptiveVideos.length || !bag.adaptiveAudios.length) return false;
        var hasAvc = false;
        for (var i = 0; i < bag.adaptiveVideos.length; i++) {
            if (bag.adaptiveVideos[i]._codecRank === 0) {
                hasAvc = true;
                break;
            }
        }
        if (!hasAvc) return false;
        for (var j = 0; j < bag.adaptiveAudios.length; j++) {
            if (bag.adaptiveAudios[j]._codecRank <= 2) return true;
        }
        return false;
    }

    function hasAnyStreams(bag) {
        return (bag.adaptiveVideos.length > 0 && bag.adaptiveAudios.length > 0) ||
            bag.hlsManifests.length > 0 ||
            bag.progressives.length > 0;
    }

    function tryPickAdaptive(ytId, bag, maxHeight, onlyTizenPreferred, probeMemo, isCancelledFn) {
        var videos = [];
        for (var i = 0; i < bag.adaptiveVideos.length; i++) {
            var v = bag.adaptiveVideos[i];
            if (onlyTizenPreferred && v._codecRank !== 0) continue;
            videos.push(v);
        }
        if (!videos.length || !bag.adaptiveAudios.length) return Promise.resolve(null);

        var capped = capVideoCandidates(videos, maxHeight);
        capped.sort(compareVideoCandidates);

        var audios = bag.adaptiveAudios.slice();
        var maxTry = Math.min(capped.length, 3);
        var idx = 0;

        function nextVideo() {
            if (typeof isCancelledFn === 'function' && isCancelledFn()) return Promise.resolve(null);
            if (idx >= maxTry) return Promise.resolve(null);
            var vCand = capped[idx++];
            return resolveReachableUrl(vCand.url, vCand.userAgent, probeMemo).then(function (vUrl) {
                if (typeof isCancelledFn === 'function' && isCancelledFn()) return null;
                if (!vUrl) return nextVideo();
                var sortedAudios = audios.slice().sort(function (a, b) {
                    return compareAudioCandidates(a, b, vCand._client);
                });
                var aMaxTry = Math.min(sortedAudios.length, 3);
                var aIdx = 0;

                function nextAudio() {
                    if (typeof isCancelledFn === 'function' && isCancelledFn()) return Promise.resolve(null);
                    if (aIdx >= aMaxTry) return nextVideo();
                    var aCand = sortedAudios[aIdx++];
                    return resolveReachableUrl(aCand.url, aCand.userAgent, probeMemo).then(function (aUrl) {
                        if (typeof isCancelledFn === 'function' && isCancelledFn()) return null;
                        if (!aUrl) return nextAudio();
                        var vOut = stripInternalCandidate(vCand);
                        var aOut = stripInternalCandidate(aCand);
                        vOut.url = vUrl;
                        aOut.url = aUrl;
                        return {
                            ok: true,
                            ytId: ytId,
                            client: vCand._client,
                            userAgent: vCand.userAgent,
                            streamType: 'dash',
                            video: vOut,
                            audio: aOut,
                            durationSec: bag.durationSec,
                            captions: bag.captions,
                            urlsToCheck: [vUrl, aUrl]
                        };
                    });
                }
                return nextAudio();
            });
        }

        return nextVideo();
    }

    function tryPickHls(ytId, bag) {
        if (!bag.hlsManifests.length) return null;
        var sorted = bag.hlsManifests.slice().sort(function (a, b) {
            var aPref = a.client === PREFERRED_SEPARATE_CLIENT ? 0 : 1;
            var bPref = b.client === PREFERRED_SEPARATE_CLIENT ? 0 : 1;
            if (aPref !== bPref) return aPref - bPref;
            return a.priority - b.priority;
        });
        var h = sorted[0];
        return {
            ok: true,
            ytId: ytId,
            client: h.client,
            userAgent: h.userAgent,
            streamType: 'hls',
            hlsUrl: h.url,
            durationSec: bag.durationSec,
            captions: bag.captions,
            urlsToCheck: [h.url]
        };
    }

    function tryPickProgressive(ytId, bag, maxHeight, probeMemo) {
        var mp4 = selectProgressiveMp4(bag.progressives, maxHeight);
        if (!mp4) return Promise.resolve(null);
        var clientKey = '';
        for (var i = 0; i < bag.progressives.length; i++) {
            if (bag.progressives[i].url === mp4.url) {
                clientKey = bag.progressives[i]._client || '';
                break;
            }
        }
        return resolveReachableUrl(mp4.url, mp4.userAgent || WATCH_UA, probeMemo).then(function (pUrl) {
            if (!pUrl) return null;
            mp4.url = pUrl;
            return {
                ok: true,
                ytId: ytId,
                client: clientKey || 'android',
                userAgent: mp4.userAgent || WATCH_UA,
                streamType: 'mp4',
                mp4: mp4,
                durationSec: bag.durationSec,
                captions: bag.captions,
                urlsToCheck: [pUrl]
            };
        });
    }

    function pickBestPlaybackFromBag(ytId, bag, maxHeight, probeMemo, isCancelledFn) {
        if (typeof isCancelledFn === 'function' && isCancelledFn()) return Promise.resolve(null);
        return tryPickAdaptive(ytId, bag, maxHeight, true, probeMemo, isCancelledFn).then(function (dashAvc) {
            if (typeof isCancelledFn === 'function' && isCancelledFn()) return null;
            if (dashAvc) return dashAvc;
            var hls = tryPickHls(ytId, bag);
            if (hls) return hls;
            return tryPickProgressive(ytId, bag, maxHeight, probeMemo).then(function (mp4) {
                if (typeof isCancelledFn === 'function' && isCancelledFn()) return null;
                if (mp4) return mp4;
                return tryPickAdaptive(ytId, bag, maxHeight, false, probeMemo, isCancelledFn);
            });
        });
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
        return entry;
    }

    function putCached(key, val, urlsToCheck) {
        var expiresAt = computeExpiresAt(urlsToCheck || []);
        if (expiresAt <= nowFn()) return nowFn() + CACHE_DEFAULT_TTL_MS;
        cache[key] = { value: val, expiresAt: expiresAt };
        touchLru(key);
        while (cacheOrder.length > CACHE_MAX_ENTRIES) {
            var evict = cacheOrder.shift();
            delete cache[evict];
        }
        return expiresAt;
    }

    function runClientsOnce(ytId, watchCfg, maxHeight, isCancelledFn) {
        var ordered = getOrderedClients();
        var idx = 0;
        var bag = {
            adaptiveVideos: [],
            adaptiveAudios: [],
            hlsManifests: [],
            progressives: [],
            captions: [],
            durationSec: 0
        };
        var probeMemo = Object.create(null);
        var loginRequiredCount = 0;
        var botCheckCount = 0;
        var ageCheckCount = 0;
        var sawTransient = false;
        var lastReason = 'no_streams';
        var lastError = 'No playable streams found';

        function cancelledResult() {
            return {
                ok: false,
                clientAborted: true,
                retryable: true,
                reason: 'client_aborted',
                error: 'Client disconnected during extraction'
            };
        }

        function finishAllClients() {
            if (typeof isCancelledFn === 'function' && isCancelledFn()) {
                return Promise.resolve(cancelledResult());
            }
            if (!hasAnyStreams(bag)) {
                if (botCheckCount > 0) {
                    return Promise.resolve({
                        ok: false,
                        rateLimited: true,
                        retryable: true,
                        reason: 'rate_limited',
                        error: lastError || 'Bot check triggered'
                    });
                }
                if (loginRequiredCount === ordered.length && ordered.length > 0) {
                    return Promise.resolve({
                        ok: false,
                        staleConfig: true,
                        retryable: false,
                        reason: 'LOGIN_REQUIRED',
                        error: lastError
                    });
                }
                return Promise.resolve({
                    ok: false,
                    rateLimited: false,
                    retryable: sawTransient && ageCheckCount === 0,
                    reason: lastReason,
                    error: lastError
                });
            }
            return pickBestPlaybackFromBag(ytId, bag, maxHeight, probeMemo, isCancelledFn).then(function (picked) {
                if (typeof isCancelledFn === 'function' && isCancelledFn()) {
                    return cancelledResult();
                }
                if (picked) return picked;
                return {
                    ok: false,
                    rateLimited: false,
                    retryable: false,
                    reason: 'no_playable_formats',
                    error: 'No compatible playable formats found'
                };
            });
        }

        function next() {
            if (typeof isCancelledFn === 'function' && isCancelledFn()) {
                return Promise.resolve(cancelledResult());
            }
            if (idx >= ordered.length) {
                return finishAllClients();
            }
            var client = ordered[idx++];
            return callPlayerClient(ytId, client, watchCfg).then(function (resp) {
                if (typeof isCancelledFn === 'function' && isCancelledFn()) {
                    return cancelledResult();
                }
                if (resp.rateLimited) {
                    return { ok: false, rateLimited: true, retryable: true, reason: 'rate_limited', error: 'HTTP 429' };
                }
                if (!resp.ok) {
                    if (resp.botCheck) botCheckCount++;
                    else if (resp.ageCheck) ageCheckCount++;
                    else if (resp.loginRequired) loginRequiredCount++;
                    else if (resp.retryable) sawTransient = true;
                    lastReason = resp.reason || 'client_failed';
                    lastError = resp.error || lastReason;
                    return next();
                }

                collectClientStreams(client, resp.data, bag);

                if (hasPreferredAdaptiveCoverage(bag)) {
                    return tryPickAdaptive(ytId, bag, maxHeight, true, probeMemo, isCancelledFn).then(function (picked) {
                        if (typeof isCancelledFn === 'function' && isCancelledFn()) {
                            return cancelledResult();
                        }
                        if (picked) return picked;
                        return next();
                    });
                }
                return next();
            });
        }
        return next();
    }

    function formatResultForLang(raw, lang, expiresAt) {
        var out = clonePlain(raw);
        delete out.urlsToCheck;
        out.subtitles = sortSubtitles(raw.captions, lang || 'en');
        delete out.captions;
        if (typeof expiresAt === 'number') {
            out.expiresInMs = Math.max(0, expiresAt - nowFn());
        } else if (typeof out.expiresInMs !== 'number') {
            out.expiresInMs = CACHE_DEFAULT_TTL_MS;
        }
        return out;
    }

    function extract(input, reqOpts) {
        reqOpts = reqOpts || {};
        var ytId = extractVideoId(input);
        if (!ytId) {
            return Promise.resolve({
                ok: false,
                fallback: false,
                retryable: false,
                reason: 'invalid_id',
                error: 'Invalid YouTube video id'
            });
        }
        var maxHeight = typeof reqOpts.maxHeight === 'number' && reqOpts.maxHeight > 0 ? reqOpts.maxHeight : 1080;
        var lang = typeof reqOpts.lang === 'string' && reqOpts.lang ? reqOpts.lang : 'en';
        var cacheKey = ytId + ':' + maxHeight;

        var hit = getCached(cacheKey);
        if (hit) {
            stats.hits++;
            return Promise.resolve(formatResultForLang(hit.value, lang, hit.expiresAt));
        }
        if (isRateLimited()) {
            return Promise.resolve({
                ok: false,
                fallback: true,
                retryable: true,
                retryAfterMs: Math.max(0, blockedUntil - nowFn()),
                reason: 'rate_limited',
                error: 'Rate limit backoff active'
            });
        }
        stats.misses++;

        var isCancelledFn = typeof reqOpts.isCancelled === 'function' ? reqOpts.isCancelled : null;

        if (inFlight[cacheKey]) {
            if (Array.isArray(inFlightCancelChecks[cacheKey])) {
                inFlightCancelChecks[cacheKey].push(isCancelledFn);
            }
            return inFlight[cacheKey].then(function (res) {
                if (!res.ok) return res;
                return formatResultForLang(res, lang, res._expiresAt);
            });
        }

        inFlightCancelChecks[cacheKey] = [isCancelledFn];

        function areAllWaitersCancelled() {
            var checks = inFlightCancelChecks[cacheKey];
            if (!Array.isArray(checks) || !checks.length) return false;
            for (var c = 0; c < checks.length; c++) {
                if (typeof checks[c] !== 'function' || !checks[c]()) return false;
            }
            return true;
        }

        function cleanupInFlight() {
            delete inFlight[cacheKey];
            delete inFlightCancelChecks[cacheKey];
        }

        function pruneCancelledQueueEntries() {
            var remaining = [];
            for (var q = 0; q < extractWaitQueue.length; q++) {
                var item = extractWaitQueue[q];
                if (item && typeof item.isCancelled === 'function' && item.isCancelled()) {
                    item.wake('cancelled');
                } else {
                    remaining.push(item);
                }
            }
            extractWaitQueue = remaining;
        }

        function acquireExtractSlot() {
            if (activeExtractions < maxConcurrent) {
                activeExtractions++;
                return Promise.resolve('acquired');
            }
            pruneCancelledQueueEntries();
            if (extractWaitQueue.length >= maxQueued) {
                return Promise.resolve('busy');
            }
            return new Promise(function (resolve) {
                extractWaitQueue.push({
                    wake: resolve,
                    isCancelled: areAllWaitersCancelled
                });
            });
        }

        function releaseExtractSlot() {
            while (extractWaitQueue.length > 0) {
                var nextItem = extractWaitQueue.shift();
                if (nextItem && typeof nextItem.isCancelled === 'function' && nextItem.isCancelled()) {
                    nextItem.wake('cancelled');
                    continue;
                }
                if (nextItem && typeof nextItem.wake === 'function') {
                    nextItem.wake('acquired');
                    return;
                }
            }
            if (activeExtractions > 0) activeExtractions--;
        }

        var job = acquireExtractSlot().then(function (slotStatus) {
            if (slotStatus === 'busy') {
                cleanupInFlight();
                return {
                    ok: false,
                    fallback: true,
                    retryable: true,
                    reason: 'busy',
                    error: 'Too many concurrent trailer extractions'
                };
            }
            if (slotStatus === 'cancelled') {
                cleanupInFlight();
                return {
                    ok: false,
                    fallback: true,
                    retryable: true,
                    reason: 'client_aborted',
                    error: 'Client disconnected before extraction started'
                };
            }
            if (areAllWaitersCancelled()) {
                cleanupInFlight();
                releaseExtractSlot();
                return {
                    ok: false,
                    fallback: true,
                    retryable: true,
                    reason: 'client_aborted',
                    error: 'Client disconnected before extraction started'
                };
            }
            return fetchWatchConfig(ytId, false).then(function (watchCfg) {
                if (areAllWaitersCancelled()) {
                    return {
                        ok: false,
                        clientAborted: true,
                        retryable: true,
                        reason: 'client_aborted',
                        error: 'Client disconnected during extraction'
                    };
                }
                if (watchCfg.rateLimited) {
                    return { ok: false, rateLimited: true, retryable: true, reason: 'rate_limited', error: 'Watch page HTTP 429' };
                }
                return runClientsOnce(ytId, watchCfg, maxHeight, areAllWaitersCancelled).then(function (attempt) {
                    if (!attempt.ok && attempt.staleConfig && !areAllWaitersCancelled()) {
                        cachedWatchConfig = null;
                        return fetchWatchConfig(ytId, true).then(function (freshCfg) {
                            if (areAllWaitersCancelled()) {
                                return {
                                    ok: false,
                                    clientAborted: true,
                                    retryable: true,
                                    reason: 'client_aborted',
                                    error: 'Client disconnected during extraction'
                                };
                            }
                            if (freshCfg.rateLimited) {
                                return { ok: false, rateLimited: true, retryable: true, reason: 'rate_limited', error: 'Watch page HTTP 429' };
                            }
                            return runClientsOnce(ytId, freshCfg, maxHeight, areAllWaitersCancelled);
                        });
                    }
                    return attempt;
                });
            }).then(function (finalRes) {
                cleanupInFlight();
                releaseExtractSlot();
                if (finalRes.ok) {
                    lastWorkingKey = finalRes.client;
                    recordSuccess();
                    var expiresAt = putCached(cacheKey, finalRes, finalRes.urlsToCheck);
                    var stored = clonePlain(finalRes);
                    stored._expiresAt = expiresAt;
                    return stored;
                }
                var isAborted = !!finalRes.clientAborted || finalRes.reason === 'client_aborted';
                var isRate = !!finalRes.rateLimited;
                var isRetryable = isRate || !!finalRes.retryable;
                if (isRate) {
                    tripRateLimit(finalRes.error || 'HTTP 429');
                }
                if (isRetryable && !isAborted) {
                    stats.errors++;
                }
                var failOut = {
                    ok: false,
                    fallback: true,
                    retryable: isRetryable,
                    reason: isRate ? 'rate_limited' : (finalRes.reason || 'extraction_failed'),
                    error: finalRes.error || finalRes.reason || 'Extraction failed'
                };
                if (isRate) {
                    failOut.retryAfterMs = Math.max(0, blockedUntil - nowFn());
                }
                return failOut;
            }, function (err) {
                cleanupInFlight();
                releaseExtractSlot();
                stats.errors++;
                return {
                    ok: false,
                    fallback: true,
                    retryable: true,
                    reason: 'internal_error',
                    error: String(err && err.message || err)
                };
            });
        });

        inFlight[cacheKey] = job;
        return job.then(function (res) {
            if (!res.ok) return res;
            return formatResultForLang(res, lang, res._expiresAt);
        });
    }

    function clearCache() {
        cache = Object.create(null);
        cacheOrder = [];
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
        prewarmWatchConfig: prewarmWatchConfig,
        startBackgroundSync: startBackgroundSync,
        stopBackgroundSync: stopBackgroundSync
    };
}

module.exports = {
    DEFAULT_CLIENTS: DEFAULT_CLIENTS,
    FALLBACK_API_KEY: FALLBACK_API_KEY,
    SOCS_COOKIE: SOCS_COOKIE,
    KOTLIN_SOURCE_URL: KOTLIN_SOURCE_URL,
    createExtractor: createExtractor,
    extractVideoId: extractVideoId,
    parseKotlinClients: parseKotlinClients,
    toVttUrl: toVttUrl,
    selectAdaptivePair: selectAdaptivePair,
    selectProgressiveMp4: selectProgressiveMp4,
    extractCaptions: extractCaptions,
    sortSubtitles: sortSubtitles,
    buildCdnProbeCandidates: buildCdnProbeCandidates
};
