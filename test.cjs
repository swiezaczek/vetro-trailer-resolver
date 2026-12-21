'use strict';

var assert = require('assert');
var fs = require('fs');
var http = require('http');
var path = require('path');
var urlLib = require('url');
var vm = require('vm');

var pluginHost = require('e:/VETRO/app/service/plugin-host.js');
var addressLib = require('./address.js');
var extractorLib = require('./extractor.js');
var mpdLib = require('./mpd.js');
var proxyLib = require('./proxy.js');
var createPlugin = require('./index.js');
var pack = require('./pack.cjs');

function stripStringsAndComments(code) {
    var out = '';
    var i = 0;
    var n = code.length;
    while (i < n) {
        var ch = code.charAt(i);
        var next = code.charAt(i + 1);
        if (ch === '/' && next === '/') {
            i += 2;
            while (i < n && code.charAt(i) !== '\n') i++;
            out += '\n';
            continue;
        }
        if (ch === '/' && next === '*') {
            i += 2;
            while (i < n && !(code.charAt(i) === '*' && code.charAt(i + 1) === '/')) i++;
            i += 2;
            out += ' ';
            continue;
        }
        if (ch === '\'' || ch === '"') {
            var q = ch;
            i++;
            while (i < n) {
                if (code.charAt(i) === '\\') { i += 2; continue; }
                if (code.charAt(i) === q) { i++; break; }
                i++;
            }
            out += '""';
            continue;
        }
        out += ch;
        i++;
    }
    return out;
}

function checkStrictEs5File(filePath) {
    var src = fs.readFileSync(filePath, 'utf8');
    new vm.Script(src, { filename: filePath });
    assert.ok(src.indexOf('`') < 0, filePath + ' must not contain template literals');
    var stripped = stripStringsAndComments(src);
    var forbidden = [
        { re: /\bconst\b/, msg: 'const keyword' },
        { re: /\blet\b/, msg: 'let keyword' },
        { re: /=>/, msg: 'arrow function' },
        { re: /\bclass\b/, msg: 'class keyword' },
        { re: /\basync\b/, msg: 'async keyword' },
        { re: /\bawait\b/, msg: 'await keyword' },
        { re: /\.\.\./, msg: 'spread/rest operator' },
        { re: /\bvar\s*[\{\[]/, msg: 'destructuring assignment' },
        { re: /\.finally\s*\(/, msg: 'Promise.finally' },
        { re: /\bhttps?\.request\s*\([^,]+,[^,]+,/, msg: '3-arg http.request' },
        { re: /\bObject\.(assign|values|entries)\b/, msg: 'ES6+ Object helper' },
        { re: /\.includes\s*\(/, msg: 'ES2016 .includes()' }
    ];
    for (var i = 0; i < forbidden.length; i++) {
        assert.ok(!forbidden[i].re.test(stripped), filePath + ' uses forbidden ES6+/non-Node4 syntax: ' + forbidden[i].msg);
    }
    // Check res.writableEnded only appears with || ...finished
    var idx = 0;
    while (true) {
        var hit = stripped.indexOf('writableEnded', idx);
        if (hit < 0) break;
        var windowText = stripped.slice(hit, hit + 40);
        assert.ok(/writableEnded\s*\|\|\s*[a-zA-Z0-9_$.]+\.finished/.test(windowText),
            filePath + ' uses writableEnded without || res.finished');
        idx = hit + 13;
    }
}

function requestRaw(rawUrl, headers) {
    return new Promise(function (resolve, reject) {
        var p = urlLib.parse(rawUrl);
        var req = http.request({
            hostname: p.hostname,
            port: p.port,
            path: p.path,
            method: 'GET',
            headers: headers || {}
        }, function (res) {
            var chunks = [];
            res.on('data', function (c) { chunks.push(c); });
            res.on('end', function () {
                resolve({
                    status: res.statusCode,
                    headers: res.headers,
                    body: Buffer.concat(chunks)
                });
            });
            res.on('error', reject);
        });
        req.on('error', reject);
        req.end();
    });
}

function runUnitTests() {
    // 1. ES5 syntax check across all plugin JS files
    var pluginJs = ['index.js', 'address.js', 'extractor.js', 'mpd.js', 'proxy.js'];
    for (var i = 0; i < pluginJs.length; i++) {
        checkStrictEs5File(path.join(__dirname, pluginJs[i]));
    }
    console.log('PASS [unit] Strict ES5 + Node 4.4 compatibility across', pluginJs.join(', '));

    // 2. Pack & checkBundle
    var packRes = pack.buildBundle(__dirname);
    var bundleObj = JSON.parse(fs.readFileSync(packRes.outFile, 'utf8'));
    pluginHost.checkBundle(bundleObj);
    assert.ok(packRes.fileCount <= 20);
    assert.ok(packRes.filesBytes < 512 * 1024);
    console.log('PASS [unit] pack.cjs + plugin-host checkBundle:', packRes.fileCount, 'files,', packRes.filesBytes, 'bytes');

    // 3. MPD XML generation + escaping
    var xml = mpdLib.buildMpd({
        durationSec: 125.5,
        video: {
            itag: '137',
            mimeType: 'video/mp4; codecs="avc1.640028"',
            width: 1920,
            height: 1080,
            fps: 24,
            bitrate: 3500000,
            initRange: { start: '0', end: '700' },
            indexRange: { start: '701', end: '1200' }
        },
        audio: {
            itag: '140',
            mimeType: 'audio/mp4; codecs="mp4a.40.2"',
            bitrate: 128000,
            audioSampleRate: '44100',
            initRange: { start: '0', end: '600' },
            indexRange: { start: '601', end: '1000' }
        },
        videoUrl: 'http://127.0.0.1:8102/stream?token=abc&track=v',
        audioUrl: 'http://127.0.0.1:8102/stream?token=abc&track=a'
    });
    assert.ok(xml.indexOf('<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT125.5S"') >= 0);
    assert.ok(xml.indexOf('profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"') >= 0);
    assert.ok(xml.indexOf('<BaseURL>http://127.0.0.1:8102/stream?token=abc&amp;track=v</BaseURL>') >= 0);
    assert.ok(xml.indexOf('<BaseURL>http://127.0.0.1:8102/stream?token=abc&amp;track=a</BaseURL>') >= 0);
    assert.ok(xml.indexOf('<SegmentBase indexRange="701-1200"><Initialization range="0-700"/></SegmentBase>') >= 0);
    console.log('PASS [unit] mpd.buildMpd XML generation & escaping');

    // 4. toVttUrl fmt=srv3 -> fmt=vtt
    var vtt1 = extractorLib.toVttUrl('https://www.youtube.com/api/timedtext?v=123&lang=en&fmt=srv3&sig=abc');
    assert.ok(vtt1.indexOf('fmt=vtt') >= 0 && vtt1.indexOf('fmt=srv3') < 0 && vtt1.indexOf('sig=abc') >= 0);
    var vtt2 = extractorLib.toVttUrl('https://www.youtube.com/api/timedtext?v=123&lang=pl');
    assert.ok(vtt2.indexOf('fmt=vtt') >= 0 && vtt2.indexOf('lang=pl') >= 0);
    console.log('PASS [unit] toVttUrl replaces fmt=srv3 and appends fmt=vtt');

    // 5. audioIsDefault dub filter + H.264/AAC selection
    var adaptive = extractorLib.selectAdaptivePair([
        {
            itag: 137,
            mimeType: 'video/mp4; codecs="avc1.640028"',
            width: 1920,
            height: 1080,
            fps: 24,
            bitrate: 2500000,
            url: 'https://rr1.googlevideo.com/v1080',
            initRange: { start: '0', end: '100' },
            indexRange: { start: '101', end: '200' }
        },
        {
            itag: 140,
            mimeType: 'audio/mp4; codecs="mp4a.40.2"',
            bitrate: 128000,
            audioTrack: { id: 'es.1', audioIsDefault: false },
            url: 'https://rr1.googlevideo.com/a-dub',
            initRange: { start: '0', end: '50' },
            indexRange: { start: '51', end: '100' }
        },
        {
            itag: 139,
            mimeType: 'audio/mp4; codecs="mp4a.40.2"',
            bitrate: 48000,
            audioTrack: { id: 'en.4', audioIsDefault: true },
            url: 'https://rr1.googlevideo.com/a-orig',
            initRange: { start: '0', end: '50' },
            indexRange: { start: '51', end: '100' }
        }
    ], 1080);
    assert.ok(adaptive && adaptive.audio.url === 'https://rr1.googlevideo.com/a-orig');
    console.log('PASS [unit] audioIsDefault filters out non-default dubs');

    // 6. parseKotlinClients + dev KOTLIN_SOURCE_URL + DEFAULT_CLIENTS priority
    assert.ok(extractorLib.KOTLIN_SOURCE_URL.indexOf('/NuvioTV/dev/') >= 0, 'KOTLIN_SOURCE_URL must point to dev branch');
    assert.strictEqual(extractorLib.DEFAULT_CLIENTS[0].key, 'visionos');
    assert.strictEqual(extractorLib.DEFAULT_CLIENTS[1].key, 'android');
    assert.strictEqual(extractorLib.DEFAULT_CLIENTS[2].key, 'ios');

    var ktSample = [
        'private data class YouTubeClient(val key: String, val id: String)',
        'private val CLIENTS = listOf(',
        '    YouTubeClient(',
        '        key = "ios",',
        '        id = "5",',
        '        version = "20.10.1",',
        '        userAgent = "com.google.ios.youtube/20.10.1 " +',
        '            "(iPhone16,2; U; CPU iOS 17_4 like Mac OS X)",',
        '        context = mapOf(',
        '            "clientName" to "IOS",',
        '            "clientVersion" to "20.10.1",',
        '            "androidSdkVersion" to 34',
        '        ),',
        '        priority = 2',
        '    ),',
        '    YouTubeClient(',
        '        key = "android",',
        '        id = "3",',
        '        version = "20.10.35",',
        '        userAgent = "com.google.android.youtube/20.10.35",',
        '        context = mapOf("clientName" to "ANDROID", "clientVersion" to "20.10.35"),',
        '        priority = 1',
        '    ),',
        '    YouTubeClient(',
        '        key = "visionos",',
        '        id = "101",',
        '        version = "1.02",',
        '        userAgent = "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3)",',
        '        context = mapOf("clientName" to "VISIONOS", "clientVersion" to "1.02"),',
        '        priority = 0',
        '    )',
        ')'
    ].join('\n');
    var parsedClients = extractorLib.parseKotlinClients(ktSample);
    assert.ok(Array.isArray(parsedClients) && parsedClients.length === 3);
    assert.strictEqual(parsedClients[0].key, 'visionos');
    assert.strictEqual(parsedClients[1].key, 'android');
    assert.strictEqual(parsedClients[2].key, 'ios');
    assert.strictEqual(parsedClients[2].context.androidSdkVersion, 34);
    assert.strictEqual(extractorLib.parseKotlinClients('not kotlin'), null);
    console.log('PASS [unit] parseKotlinClients + dev KOTLIN_SOURCE_URL');

    // 7. Per-video misses never trip global backoff; 429/bot-check trips rate-limit; stale visitor refresh; prewarm; LRU/dedup
    return Promise.resolve().then(function () {
        var fakeNow = 1000000;
        var watchCalls = 0;
        var playerCalls = 0;
        var mode = 'unplayable'; // 'unplayable' | 'age' | 'stale_login' | 'bot' | '429' | 'ok'
        var ext = extractorLib.createExtractor({
            now: function () { return fakeNow; },
            disableBackgroundSync: true,
            httpRequest: function (opts, body, cb) {
                if (opts.url.indexOf('youtube.com/watch') >= 0) {
                    watchCalls++;
                    cb(null, {
                        status: 200,
                        headers: {},
                        body: '"INNERTUBE_API_KEY":"TESTKEY","VISITOR_DATA":"V' + watchCalls + '"'
                    });
                    return;
                }
                playerCalls++;
                if (mode === '429') {
                    cb(null, { status: 429, headers: {}, body: '' });
                    return;
                }
                if (mode === 'unplayable') {
                    cb(null, { status: 200, headers: {}, body: JSON.stringify({ playabilityStatus: { status: 'UNPLAYABLE', reason: 'Video unavailable' } }) });
                    return;
                }
                if (mode === 'age') {
                    cb(null, { status: 200, headers: {}, body: JSON.stringify({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm your age' } }) });
                    return;
                }
                if (mode === 'bot') {
                    cb(null, { status: 200, headers: {}, body: JSON.stringify({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you\'re not a bot' } }) });
                    return;
                }
                if (mode === 'stale_login') {
                    var reqJson = JSON.parse(body);
                    if (reqJson.context.client.visitorData === 'V1') {
                        cb(null, { status: 200, headers: {}, body: JSON.stringify({ playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to view' } }) });
                        return;
                    }
                }
                var expireSec = Math.floor((fakeNow + 3600000) / 1000);
                cb(null, {
                    status: 200,
                    headers: {},
                    body: JSON.stringify({
                        playabilityStatus: { status: 'OK' },
                        videoDetails: { lengthSeconds: '90' },
                        streamingData: {
                            adaptiveFormats: [
                                {
                                    itag: 137,
                                    mimeType: 'video/mp4; codecs="avc1.640028"',
                                    width: 1920,
                                    height: 1080,
                                    fps: 24,
                                    bitrate: 3000000,
                                    url: 'https://rr1.googlevideo.com/videoplayback?expire=' + expireSec,
                                    initRange: { start: '0', end: '100' },
                                    indexRange: { start: '101', end: '200' }
                                },
                                {
                                    itag: 140,
                                    mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                                    bitrate: 128000,
                                    url: 'https://rr1.googlevideo.com/audioplayback?expire=' + expireSec,
                                    initRange: { start: '0', end: '50' },
                                    indexRange: { start: '51', end: '100' }
                                }
                            ]
                        }
                    })
                });
            }
        });

        // Prewarm watchConfig once
        return ext.prewarmWatchConfig().then(function () {
            assert.strictEqual(watchCalls, 1);
            // 4 per-video UNPLAYABLE / age-check misses -> must NOT trip rate limit or increment errors
            return ext.extract('aaaaaaaaaaa');
        }).then(function (r1) {
            assert.strictEqual(r1.ok, false);
            assert.strictEqual(r1.retryable, false);
            assert.strictEqual(r1.reason, 'UNPLAYABLE');
            assert.strictEqual(watchCalls, 1, 'warm watchConfig reused');
            return ext.extract('bbbbbbbbbbb');
        }).then(function (r2) {
            assert.strictEqual(r2.ok, false);
            assert.strictEqual(r2.retryable, false);
            return ext.extract('ccccccccccc');
        }).then(function (r3) {
            assert.strictEqual(r3.ok, false);
            mode = 'age';
            return ext.extract('c2c2c2c2c2c');
        }).then(function (rAge) {
            assert.strictEqual(rAge.ok, false);
            assert.strictEqual(rAge.reason, 'LOGIN_REQUIRED');
            assert.strictEqual(rAge.retryable, false);
            assert.strictEqual(watchCalls, 1, 'age-check must not re-fetch watch page');
            assert.strictEqual(ext.isRateLimited(), false, 'per-video misses must NOT trip global backoff');
            assert.strictEqual(ext.getStatus().errors, 0, 'per-video misses must NOT count as errors');

            // Stale visitor LOGIN_REQUIRED across all clients -> forces 1 watchConfig refresh -> succeeds
            mode = 'stale_login';
            return ext.extract('st123456789');
        }).then(function (rStale) {
            assert.strictEqual(rStale.ok, true);
            assert.strictEqual(watchCalls, 2, 'stale LOGIN_REQUIRED must refresh watchConfig once');

            // Bot-check with empty streams -> DOES trip rate limit (60s first step)
            mode = 'bot';
            return ext.extract('bot12345678');
        }).then(function (rBot) {
            assert.strictEqual(rBot.ok, false);
            assert.strictEqual(rBot.reason, 'rate_limited');
            assert.strictEqual(rBot.retryable, true);
            assert.ok(typeof rBot.retryAfterMs === 'number' && rBot.retryAfterMs > 0);
            assert.strictEqual(ext.isRateLimited(), true);

            var callsBefore = playerCalls;
            return ext.extract('ddddddddddd').then(function (rBlocked) {
                assert.strictEqual(rBlocked.ok, false);
                assert.strictEqual(rBlocked.fallback, true);
                assert.strictEqual(rBlocked.reason, 'rate_limited');
                assert.strictEqual(rBlocked.retryable, true);
                assert.strictEqual(playerCalls, callsBefore, 'rate-limited call must not hit YouTube');
            });
        }).then(function () {
            // Advance clock past 60s first backoff -> HTTP 429 trips 120s second backoff
            fakeNow += 60 * 1000 + 10;
            mode = '429';
            return ext.extract('rate429test');
        }).then(function (r429) {
            assert.strictEqual(r429.ok, false);
            assert.strictEqual(r429.reason, 'rate_limited');
            assert.strictEqual(ext.isRateLimited(), true);
            assert.ok(r429.retryAfterMs >= 100000);

            // Advance clock past 120s -> verify in-flight dedup + cache hit + expiresInMs
            fakeNow += 2 * 60 * 1000 + 10;
            mode = 'ok';
            var callsBefore = playerCalls;
            return Promise.all([
                ext.extract('eeeeeeeeeee'),
                ext.extract('eeeeeeeeeee')
            ]).then(function (pair) {
                assert.strictEqual(pair[0].ok, true);
                assert.strictEqual(pair[1].ok, true);
                assert.ok(typeof pair[0].expiresInMs === 'number' && pair[0].expiresInMs > 0);
                assert.strictEqual(playerCalls - callsBefore, 1, 'concurrent calls share one in-flight extraction');
                return ext.extract('eeeeeeeeeee');
            }).then(function (cachedRes) {
                assert.strictEqual(cachedRes.ok, true);
                assert.strictEqual(ext.getStatus().hits, 1);
            });
        });
    }).then(function () {
        console.log('PASS [unit] per-video misses isolated, 429/bot backoff, stale-visitor refresh, prewarm & LRU');

        // 7b. Multi-client accumulation (prefer avc1 DASH across clients over HLS) + HDR/AV1/hasN filter + mn= CDN probe
        var probeHits = [];
        var multiExt = extractorLib.createExtractor({
            disableBackgroundSync: true,
            httpRequest: function (opts, body, cb) {
                if (opts.url.indexOf('youtube.com/watch') >= 0) {
                    cb(null, { status: 200, headers: {}, body: '"INNERTUBE_API_KEY":"K","VISITOR_DATA":"V"' });
                    return;
                }
                if (opts.url.indexOf('googlevideo.com') >= 0) {
                    probeHits.push(opts.url);
                    if (opts.url.indexOf('rr1---sn-bad-1') >= 0) {
                        cb(null, { status: 403, headers: {}, body: '' });
                        return;
                    }
                    if (opts.url.indexOf('rr2---sn-good-2') >= 0) {
                        cb(null, { status: 206, headers: {}, body: '' });
                        return;
                    }
                    cb(null, { status: 206, headers: {}, body: '' });
                    return;
                }
                var reqJson = JSON.parse(body);
                var cName = reqJson.context.client.clientName;
                if (cName === 'VISIONOS') {
                    // Only HLS on visionos -> must keep querying android for avc1 DASH
                    cb(null, {
                        status: 200,
                        headers: {},
                        body: JSON.stringify({
                            playabilityStatus: { status: 'OK' },
                            videoDetails: { lengthSeconds: '60' },
                            streamingData: { hlsManifestUrl: 'https://manifest.googlevideo.com/master.m3u8' }
                        })
                    });
                    return;
                }
                if (cName === 'ANDROID') {
                    cb(null, {
                        status: 200,
                        headers: {},
                        body: JSON.stringify({
                            playabilityStatus: { status: 'OK' },
                            videoDetails: { lengthSeconds: '60' },
                            streamingData: {
                                adaptiveFormats: [
                                    {
                                        itag: 399,
                                        mimeType: 'video/mp4; codecs="av01.0.08M.08"',
                                        width: 1920,
                                        height: 1080,
                                        fps: 30,
                                        bitrate: 4000000,
                                        url: 'https://rr1---sn-good-2.googlevideo.com/av1',
                                        initRange: { start: '0', end: '10' },
                                        indexRange: { start: '11', end: '20' }
                                    },
                                    {
                                        itag: 299,
                                        mimeType: 'video/mp4; codecs="avc1.64002a"',
                                        qualityLabel: '1080p60 HDR',
                                        colorInfo: { transferCharacteristics: 'TRANSFER_CHARACTERISTICS_SMPTEST2084' },
                                        width: 1920,
                                        height: 1080,
                                        fps: 60,
                                        bitrate: 5000000,
                                        url: 'https://rr1---sn-good-2.googlevideo.com/hdr',
                                        initRange: { start: '0', end: '10' },
                                        indexRange: { start: '11', end: '20' }
                                    },
                                    {
                                        itag: 137,
                                        mimeType: 'video/mp4; codecs="avc1.640028"',
                                        width: 1920,
                                        height: 1080,
                                        fps: 24,
                                        bitrate: 2500000,
                                        url: 'https://rr1---sn-bad-1.googlevideo.com/videoplayback?mn=sn-bad-1,sn-good-2&expire=9999999999',
                                        initRange: { start: '0', end: '10' },
                                        indexRange: { start: '11', end: '20' }
                                    },
                                    {
                                        itag: 140,
                                        mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                                        bitrate: 128000,
                                        url: 'https://rr1---sn-bad-1.googlevideo.com/audioplayback?mn=sn-bad-1,sn-good-2&expire=9999999999',
                                        initRange: { start: '0', end: '10' },
                                        indexRange: { start: '11', end: '20' }
                                    }
                                ]
                            }
                        })
                    });
                    return;
                }
                cb(null, { status: 200, headers: {}, body: JSON.stringify({ playabilityStatus: { status: 'UNPLAYABLE' } }) });
            }
        });

        return multiExt.extract('multi123456').then(function (res) {
            assert.strictEqual(res.ok, true);
            assert.strictEqual(res.streamType, 'dash', 'android avc1 DASH must beat visionos HLS');
            assert.strictEqual(res.client, 'android');
            assert.strictEqual(res.video.itag, '137', 'HDR and AV1 filtered out');
            assert.ok(res.video.url.indexOf('rr2---sn-good-2.googlevideo.com') >= 0, 'CDN mn= failover picked reachable alternate');
            assert.ok(res.audio.url.indexOf('rr2---sn-good-2.googlevideo.com') >= 0);
            assert.ok(probeHits.length >= 2);
            console.log('PASS [unit] multi-client accumulation, HDR/AV1 filter & mn= CDN probe');
        });
    }).then(function () {

        // 8. /stream Range forwarding & socket cleanup on client close
        var upstreamAborted = false;
        var seenRange = null;
        var seenUa = null;
        var fakeData = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');

        var upstreamServer = http.createServer(function (req, res) {
            seenRange = req.headers.range || null;
            seenUa = req.headers['user-agent'] || null;
            if (req.url === '/slow') {
                res.writeHead(200, { 'Content-Type': 'video/mp4' });
                res.write('0123');
                req.on('close', function () { upstreamAborted = true; });
                return;
            }
            if (seenRange === 'bytes=4-9') {
                res.writeHead(206, {
                    'Content-Type': 'video/mp4',
                    'Content-Range': 'bytes 4-9/' + fakeData.length,
                    'Content-Length': '6',
                    'Accept-Ranges': 'bytes'
                });
                res.end(fakeData.slice(4, 10));
                return;
            }
            res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(fakeData.length) });
            res.end(fakeData);
        });

        return new Promise(function (resolve, reject) {
            upstreamServer.listen(0, '127.0.0.1', function () {
                var upPort = upstreamServer.address().port;
                var mockExt = {
                    extract: function (ytId) {
                        var isSlow = ytId === 'slow1234567';
                        return Promise.resolve({
                            ok: true,
                            ytId: ytId,
                            client: 'visionos',
                            userAgent: 'TestUA/1.0',
                            streamType: 'dash',
                            durationSec: 10,
                            video: {
                                itag: '137',
                                mimeType: 'video/mp4; codecs="avc1.640028"',
                                bitrate: 1000000,
                                url: 'http://127.0.0.1:' + upPort + (isSlow ? '/slow' : '/fast'),
                                initRange: { start: '0', end: '3' },
                                indexRange: { start: '4', end: '9' }
                            },
                            audio: {
                                itag: '140',
                                mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                                bitrate: 128000,
                                url: 'http://127.0.0.1:' + upPort + '/fast',
                                initRange: { start: '0', end: '3' },
                                indexRange: { start: '4', end: '9' }
                            },
                            subtitles: []
                        });
                    },
                    clearCache: function () {},
                    getStatus: function () {
                        return { activeClients: ['visionos'], lastWorkingClient: 'visionos', rateLimited: false, cacheSize: 1, hits: 0, misses: 1, errors: 0 };
                    }
                };

                var p = proxyLib.createProxy({ port: 0, extractor: mockExt, disableBackgroundSync: true });
                p.listen().then(function (addr) {
                    var base = 'http://127.0.0.1:' + addr.port;
                    return requestRaw(base + '/trailer?v=fast1234567').then(function (tr) {
                        var body = JSON.parse(tr.body.toString('utf8'));
                        assert.strictEqual(tr.status, 200);
                        assert.strictEqual(body.streamType, 'dash');
                        return requestRaw(body.url);
                    }).then(function (mpdRes) {
                        assert.strictEqual(mpdRes.status, 200);
                        var mpdXml = mpdRes.body.toString('utf8');
                        var m = /<BaseURL>([^<]+track=v)<\/BaseURL>/.exec(mpdXml);
                        assert.ok(m, 'MPD must include video BaseURL');
                        var streamUrl = m[1].replace(/&amp;/g, '&');
                        return requestRaw(streamUrl, { Range: 'bytes=4-9' });
                    }).then(function (rangeRes) {
                        assert.strictEqual(rangeRes.status, 206);
                        assert.strictEqual(rangeRes.body.toString('utf8'), '456789');
                        assert.strictEqual(seenRange, 'bytes=4-9');
                        assert.strictEqual(seenUa, 'TestUA/1.0');
                        // Test client disconnect aborts upstream slow request
                        return requestRaw(base + '/trailer?v=slow1234567');
                    }).then(function (slowTr) {
                        var slowBody = JSON.parse(slowTr.body.toString('utf8'));
                        var tok = /token=([a-f0-9]+)/.exec(slowBody.url)[1];
                        return new Promise(function (resAbort) {
                            var reqAbort = http.get(base + '/stream?token=' + tok + '&track=v', function (resStream) {
                                resStream.once('data', function () {
                                    reqAbort.destroy();
                                    setTimeout(function () {
                                        assert.strictEqual(upstreamAborted, true, 'upstream request must abort when client closes');
                                        resAbort();
                                    }, 120);
                                });
                            });
                        });
                    }).then(function () {
                        return p.close();
                    }).then(function () {
                        upstreamServer.close(resolve);
                    });
                }).catch(reject);
            });
        });
    }).then(function () {
        console.log('PASS [unit] /stream Range 206 forwarding & upstream abort on client close');

        // 9. Plugin lifecycle (start / route / toggle / stop without EADDRINUSE) + PluginHost install/enable/disable
        var tmpHostDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'vetro-tr-test-'));
        var persistedCfg = { port: 18102 };
        var cfgHandle = {
            get: function () { return persistedCfg; },
            set: function (next) { persistedCfg = next; }
        };
        var inst = createPlugin({ id: 'trailer-resolver', dataDir: tmpHostDir, config: cfgHandle });
        var EventEmitter = require('events').EventEmitter;
        function makePostReq(bodyObj) {
            var r = new EventEmitter();
            r.method = 'POST';
            r.destroy = function () {};
            process.nextTick(function () {
                r.emit('data', Buffer.from(JSON.stringify(bodyObj), 'utf8'));
                r.emit('end');
            });
            return r;
        }
        function fakeRes(onEnd) {
            return {
                statusCode: 0,
                headers: {},
                body: '',
                headersSent: false,
                writeHead: function (c, h) { this.statusCode = c; this.headers = h || {}; this.headersSent = true; },
                end: function (b) { this.body = b ? String(b) : ''; if (onEnd) onEnd(this); }
            };
        }

        return inst.start().then(function () {
            assert.strictEqual(inst.status().listening, true);
            assert.strictEqual(inst.status().enabled, true);

            // Test route('ui'), route('status'), route('clear-cache'), route('other')
            var rUi = fakeRes();
            assert.strictEqual(inst.route({ method: 'GET' }, rUi, 'ui'), true);
            assert.strictEqual(rUi.statusCode, 200);
            assert.ok(rUi.body.indexOf('Trailer Resolver') >= 0);
            assert.ok(rUi.body.indexOf('id="enabled"') >= 0);

            var rSt = fakeRes();
            assert.strictEqual(inst.route({ method: 'GET' }, rSt, 'status'), true);
            assert.strictEqual(rSt.statusCode, 200);
            assert.strictEqual(JSON.parse(rSt.body).listening, true);
            assert.strictEqual(JSON.parse(rSt.body).enabled, true);

            var rClr = fakeRes();
            assert.strictEqual(inst.route({ method: 'POST' }, rClr, 'clear-cache'), true);
            assert.strictEqual(rClr.statusCode, 200);
            assert.strictEqual(JSON.parse(rClr.body).ok, true);

            assert.strictEqual(inst.route({ method: 'GET' }, fakeRes(), 'nonexistent'), false);
            assert.strictEqual(inst.card, undefined);
            assert.strictEqual(inst.cardSelect, undefined);
            return Promise.resolve();
        }).then(function () {
            // Test POST toggle -> false, then true
            return new Promise(function (resolve) {
                var resOff = fakeRes(function (r) {
                    var parsed = JSON.parse(r.body);
                    assert.strictEqual(r.statusCode, 200);
                    assert.strictEqual(parsed.ok, true);
                    assert.strictEqual(parsed.status.enabled, false);
                    assert.strictEqual(parsed.status.listening, false);
                    assert.strictEqual(persistedCfg.enabled, false);
                    resolve();
                });
                assert.strictEqual(inst.route(makePostReq({ enabled: false }), resOff, 'toggle'), true);
            });
        }).then(function () {
            return new Promise(function (resolve) {
                var resBad = fakeRes(function (r) {
                    assert.strictEqual(r.statusCode, 400);
                    assert.strictEqual(JSON.parse(r.body).ok, false);
                    resolve();
                });
                assert.strictEqual(inst.route(makePostReq({ enabled: 'nope' }), resBad, 'toggle'), true);
            });
        }).then(function () {
            return new Promise(function (resolve) {
                var resOn = fakeRes(function (r) {
                    var parsed = JSON.parse(r.body);
                    assert.strictEqual(r.statusCode, 200);
                    assert.strictEqual(parsed.ok, true);
                    assert.strictEqual(parsed.status.enabled, true);
                    assert.strictEqual(parsed.status.listening, true);
                    assert.strictEqual(persistedCfg.enabled, true);
                    resolve();
                });
                assert.strictEqual(inst.route(makePostReq({ enabled: true }), resOn, 'toggle'), true);
            });
        }).then(function () {
            return requestRaw('http://127.0.0.1:18102/health');
        }).then(function (h) {
            assert.strictEqual(h.status, 200);
            return inst.stop();
        }).then(function () {
            assert.strictEqual(inst.status().listening, false);
            return inst.start();
        }).then(function () {
            assert.strictEqual(inst.status().listening, true);
            return inst.stop();
        }).then(function () {
            // Test start() when enabled === false keeps port unbound
            var instDisabled = createPlugin({
                id: 'trailer-resolver',
                dataDir: tmpHostDir,
                config: { get: function () { return { port: 18103, enabled: false }; }, set: function () {} }
            });
            return instDisabled.start().then(function () {
                assert.strictEqual(instDisabled.status().running, true);
                assert.strictEqual(instDisabled.status().enabled, false);
                assert.strictEqual(instDisabled.status().listening, false);
                return instDisabled.stop();
            });
        }).then(function () {
            // Test real PluginHost install -> enable -> no Control Center card -> disable
            var host = new pluginHost.PluginHost({ dir: tmpHostDir, external: false });
            var stateFile = path.join(tmpHostDir, 'plugins.json');
            fs.writeFileSync(stateFile, JSON.stringify({ enabled: {}, suspended: false, developer: true, trust: {} }));
            var rawBundle = fs.readFileSync(packRes.outFile, 'utf8');
            var installed = host.install(rawBundle);
            assert.strictEqual(installed.id, 'trailer-resolver');
            var enabledRes = host.setEnabled('trailer-resolver', true);
            assert.strictEqual(enabledRes.state, 'running');
            var cardsList = host.cards();
            assert.ok(!cardsList.some(function (c) { return c.plugin === 'trailer-resolver'; }), 'PluginHost cards() must not list trailer-resolver');
            assert.strictEqual(host.setEnabled('trailer-resolver', false).state, 'stopped');
            return host.stop().then(function () {
                fs.rmSync(tmpHostDir, { recursive: true, force: true });
            });
        }).then(function () {
            // 10. address.js + LAN mode self-only guard (403 vs 200) & validated requestBaseUrl
            var fakeIfaces = {
                lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
                eth0: [
                    { address: '169.254.1.2', family: 'IPv4', internal: false },
                    { address: '192.168.1.50', family: 'IPv4', internal: false }
                ]
            };
            assert.strictEqual(addressLib.normalize('::ffff:192.168.1.50'), '192.168.1.50');
            assert.strictEqual(addressLib.isLocal('::ffff:127.0.0.1', fakeIfaces), true);
            assert.strictEqual(addressLib.isLocal('::ffff:192.168.1.50', fakeIfaces), true);
            assert.strictEqual(addressLib.isLocal('192.168.1.99', fakeIfaces), false);
            assert.strictEqual(addressLib.lanAddress(fakeIfaces), '192.168.1.50');
            assert.strictEqual(addressLib.tizenMajor('Tizen9/TV 9.0.0'), 9);
            assert.strictEqual(addressLib.tizenMajor('Tizen6/TV 6.0.0'), 6);
            assert.strictEqual(addressLib.chooseMode(null, 9), 'lan');
            assert.strictEqual(addressLib.chooseMode(null, 6), 'loopback');
            assert.strictEqual(addressLib.chooseMode('loopback', 9), 'loopback');
            assert.strictEqual(addressLib.chooseMode('lan', 6), 'lan');

            var mockAllow = true;
            var lanExt = {
                extract: function (ytId) {
                    return Promise.resolve({
                        ok: true,
                        ytId: ytId,
                        client: 'ios',
                        userAgent: 'TestUA/1.0',
                        streamType: 'dash',
                        durationSec: 15,
                        video: {
                            itag: '137',
                            mimeType: 'video/mp4; codecs="avc1.640028"',
                            bitrate: 1000000,
                            url: 'https://rr1.googlevideo.com/v',
                            initRange: { start: '0', end: '3' },
                            indexRange: { start: '4', end: '9' }
                        },
                        audio: {
                            itag: '140',
                            mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                            bitrate: 128000,
                            url: 'https://rr1.googlevideo.com/a',
                            initRange: { start: '0', end: '3' },
                            indexRange: { start: '4', end: '9' }
                        },
                        subtitles: [
                            { lang: 'en', name: 'English', isAutoGenerated: false, url: 'https://www.youtube.com/api/timedtext?fmt=vtt' }
                        ]
                    });
                },
                clearCache: function () {},
                getStatus: function () {
                    return { activeClients: ['ios'], lastWorkingClient: 'ios', rateLimited: false, cacheSize: 1, hits: 0, misses: 1, errors: 0 };
                }
            };
            var lanProxy = proxyLib.createProxy({
                host: '0.0.0.0',
                port: 0,
                displayHost: '192.168.1.50',
                ifaces: function () { return fakeIfaces; },
                allow: function (remote) {
                    var effective = mockAllow ? remote : '192.168.1.99';
                    return addressLib.isLocal(effective, fakeIfaces);
                },
                extractor: lanExt,
                disableBackgroundSync: true
            });
            return lanProxy.listen().then(function (addr) {
                var port = addr.port;
                var baseLocal = 'http://127.0.0.1:' + port;
                // 1) Non-local peer IP -> 403 {"ok":false,"error":"local tv only"}
                mockAllow = false;
                return requestRaw(baseLocal + '/health').then(function (r403) {
                    assert.strictEqual(r403.status, 403);
                    assert.deepStrictEqual(JSON.parse(r403.body.toString('utf8')), { ok: false, error: 'local tv only' });
                    return requestRaw(baseLocal + '/trailer?v=Way9Dexny3w');
                }).then(function (t403) {
                    assert.strictEqual(t403.status, 403);
                    // 2) Local/own TV IP -> 200 and validated Host header emits http://192.168.1.50:<port>
                    mockAllow = true;
                    return requestRaw(baseLocal + '/health', { Host: '192.168.1.50:' + port });
                }).then(function (h200) {
                    assert.strictEqual(h200.status, 200);
                    return requestRaw(baseLocal + '/trailer?v=Way9Dexny3w', { Host: '192.168.1.50:' + port });
                }).then(function (tr200) {
                    assert.strictEqual(tr200.status, 200);
                    var body = JSON.parse(tr200.body.toString('utf8'));
                    assert.ok(body.url.indexOf('http://192.168.1.50:' + port + '/manifest.mpd?token=') === 0, 'trailer url uses validated TV LAN Host and a .mpd path (Tizen 9)');
                    assert.ok(body.subtitles[0].url.indexOf('http://192.168.1.50:' + port + '/captions?token=') === 0, 'subtitle url uses validated TV LAN Host');
                    var tok = /token=([a-f0-9]+)/.exec(body.url)[1];
                    return requestRaw(baseLocal + '/manifest.mpd?token=' + tok, { Host: '192.168.1.50:' + port }).then(function (mpdRes) {
                        assert.strictEqual(mpdRes.status, 200);
                        var xml = mpdRes.body.toString('utf8');
                        assert.ok(xml.indexOf('<BaseURL>http://192.168.1.50:' + port + '/stream?token=' + tok + '&amp;track=v</BaseURL>') >= 0);
                        assert.ok(xml.indexOf('<BaseURL>http://192.168.1.50:' + port + '/stream?token=' + tok + '&amp;track=a</BaseURL>') >= 0);
                        // Legacy /mpd path stays served with the same manifest.
                        return requestRaw(baseLocal + '/mpd?token=' + tok, { Host: '192.168.1.50:' + port }).then(function (legacyRes) {
                            assert.strictEqual(legacyRes.status, 200, 'legacy /mpd still served');
                            assert.strictEqual(legacyRes.body.toString('utf8'), xml, 'legacy /mpd returns the same manifest');
                        });
                    }).then(function () {
                        // 3) Spoofed Host header falls back to displayHost (zero Host-header injection)
                        return requestRaw(baseLocal + '/trailer?v=Way9Dexny3w', { Host: 'evil.attacker.example:' + port });
                    });
                }).then(function (spoofRes) {
                    assert.strictEqual(spoofRes.status, 200);
                    var spoofBody = JSON.parse(spoofRes.body.toString('utf8'));
                    assert.ok(spoofBody.url.indexOf('http://192.168.1.50:' + port + '/manifest.mpd?token=') === 0, 'spoofed Host falls back to displayHost');
                    return lanProxy.close();
                }, function (err) {
                    return lanProxy.close().then(function () { throw err; });
                });
            });
        }).then(function () {
            console.log('PASS [unit] address.js + LAN mode self-only 403 guard & validated Host BaseURL');

            // 11. HLS .m3u8 master & media playlist rewriting (CORS *, User-Agent, Range, 403 guard) + /trailer error contract
            var hlsUpstreamUas = [];
            var hlsUpstreamRanges = [];
            var hlsUpstream = http.createServer(function (req, res) {
                hlsUpstreamUas.push(req.headers['user-agent'] || '');
                hlsUpstreamRanges.push(req.headers.range || '');
                var host = 'http://127.0.0.1:' + hlsUpstream.address().port;
                if (req.url === '/master.m3u8') {
                    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
                    res.end([
                        '#EXTM3U',
                        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",URI="/audio.m3u8"',
                        '#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",URI="' + host + '/subs.m3u8"',
                        '#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1920x1080,AUDIO="aud",SUBTITLES="subs"',
                        '/video.m3u8'
                    ].join('\n') + '\n');
                    return;
                }
                if (req.url === '/video.m3u8') {
                    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
                    res.end([
                        '#EXTM3U',
                        '#EXT-X-MAP:URI="init.mp4"',
                        '#EXTINF:2.0,',
                        '/seg0.m4s',
                        '#EXT-X-ENDLIST'
                    ].join('\n') + '\n');
                    return;
                }
                if (req.url === '/audio.m3u8') {
                    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
                    res.end('#EXTM3U\n#EXTINF:2.0,\n/aud0.m4s\n#EXT-X-ENDLIST\n');
                    return;
                }
                if (req.url === '/subs.m3u8') {
                    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
                    res.end('#EXTM3U\n#EXTINF:2.0,\n/sub0.vtt\n#EXT-X-ENDLIST\n');
                    return;
                }
                if (req.url === '/seg0.m4s' || req.url === '/init.mp4') {
                    var bytes = Buffer.from('ABCDEFGH');
                    if (req.headers.range === 'bytes=0-3') {
                        res.writeHead(206, {
                            'Content-Type': 'video/mp4',
                            'Content-Range': 'bytes 0-3/8',
                            'Content-Length': '4',
                            'Accept-Ranges': 'bytes'
                        });
                        res.end(bytes.slice(0, 4));
                        return;
                    }
                    res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': '8' });
                    res.end(bytes);
                    return;
                }
                res.writeHead(404);
                res.end();
            });

            return new Promise(function (resolve, reject) {
                hlsUpstream.listen(0, '127.0.0.1', function () {
                    var upPort = hlsUpstream.address().port;
                    var allowPeer = true;
                    var fakeIfacesHls = {
                        lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
                        eth0: [{ address: '192.168.1.50', family: 'IPv4', internal: false }]
                    };
                    var hlsExt = {
                        extract: function (ytId) {
                            if (ytId === 'miss422test') {
                                return Promise.resolve({ ok: false, fallback: true, retryable: false, reason: 'UNPLAYABLE', error: 'Unavailable' });
                            }
                            if (ytId === 'rate429test') {
                                return Promise.resolve({ ok: false, fallback: true, retryable: true, retryAfterMs: 60000, reason: 'rate_limited', error: 'HTTP 429' });
                            }
                            if (ytId === 'net503test1') {
                                return Promise.resolve({ ok: false, fallback: true, retryable: true, reason: 'network_error', error: 'Timeout' });
                            }
                            return Promise.resolve({
                                ok: true,
                                ytId: ytId,
                                client: 'visionos',
                                userAgent: 'VisionOS-UA/1.02',
                                streamType: 'hls',
                                hlsUrl: 'http://127.0.0.1:' + upPort + '/master.m3u8',
                                durationSec: 45,
                                expiresInMs: 1200000,
                                subtitles: [{ lang: 'en', name: 'English', isAutoGenerated: false, url: 'https://www.youtube.com/api/timedtext?fmt=vtt' }]
                            });
                        },
                        clearCache: function () {},
                        getStatus: function () {
                            return { activeClients: ['visionos'], lastWorkingClient: 'visionos', rateLimited: false, cacheSize: 1, hits: 0, misses: 1, errors: 0 };
                        }
                    };

                    var hp = proxyLib.createProxy({
                        host: '0.0.0.0',
                        port: 0,
                        displayHost: '192.168.1.50',
                        ifaces: function () { return fakeIfacesHls; },
                        allow: function () { return allowPeer; },
                        extractor: hlsExt,
                        disableBackgroundSync: true
                    });

                    hp.listen().then(function (addr) {
                        var port = addr.port;
                        var baseLocal = 'http://127.0.0.1:' + port;
                        var lanHost = '192.168.1.50:' + port;

                        // Contract checks: 400 / 422 / 429 / 503
                        return requestRaw(baseLocal + '/trailer?v=bad').then(function (r400) {
                            assert.strictEqual(r400.status, 400);
                            var b400 = JSON.parse(r400.body.toString('utf8'));
                            assert.strictEqual(b400.ok, false);
                            assert.strictEqual(b400.retryable, false);
                            return requestRaw(baseLocal + '/trailer?v=miss422test');
                        }).then(function (r422) {
                            assert.strictEqual(r422.status, 422);
                            var b422 = JSON.parse(r422.body.toString('utf8'));
                            assert.strictEqual(b422.ok, false);
                            assert.strictEqual(b422.fallback, true);
                            assert.strictEqual(b422.retryable, false);
                            assert.strictEqual(b422.reason, 'UNPLAYABLE');
                            return requestRaw(baseLocal + '/trailer?v=rate429test');
                        }).then(function (r429) {
                            assert.strictEqual(r429.status, 429);
                            var b429 = JSON.parse(r429.body.toString('utf8'));
                            assert.strictEqual(b429.ok, false);
                            assert.strictEqual(b429.retryable, true);
                            assert.strictEqual(b429.retryAfterMs, 60000);
                            return requestRaw(baseLocal + '/trailer?v=net503test1');
                        }).then(function (r503) {
                            assert.strictEqual(r503.status, 503);
                            var b503 = JSON.parse(r503.body.toString('utf8'));
                            assert.strictEqual(b503.ok, false);
                            assert.strictEqual(b503.retryable, true);
                            return requestRaw(baseLocal + '/trailer?v=hlstest1234', { Host: lanHost });
                        }).then(function (r200) {
                            assert.strictEqual(r200.status, 200);
                            var b200 = JSON.parse(r200.body.toString('utf8'));
                            assert.strictEqual(b200.streamType, 'hls');
                            assert.strictEqual(b200.expiresInMs, 1200000);
                            assert.strictEqual(b200.subtitles[0].label, 'English');
                            assert.ok(b200.url.indexOf('http://' + lanHost + '/hls?token=') === 0);

                            var hlsTok = /token=([a-f0-9]+)/.exec(b200.url)[1];
                            return requestRaw(baseLocal + '/hls?token=' + hlsTok, { Host: lanHost }).then(function (masterRes) {
                                assert.strictEqual(masterRes.status, 200);
                                assert.strictEqual(masterRes.headers['access-control-allow-origin'], '*');
                                assert.ok(String(masterRes.headers['content-type']).indexOf('mpegurl') >= 0);
                                var masterBody = masterRes.body.toString('utf8');
                                assert.ok(masterBody.indexOf('127.0.0.1:' + upPort) < 0, 'master .m3u8 must rewrite all upstream URLs');
                                var proxyPrefix = 'http://' + lanHost + '/hls?token=' + hlsTok + '&id=';
                                var lines = masterBody.trim().split('\n');
                                var videoVariantPath = lines[lines.length - 1];
                                assert.ok(videoVariantPath.indexOf(proxyPrefix) === 0, 'variant URI routed through validated LAN proxy');
                                var audMatch = /TYPE=AUDIO[^\n]*URI="([^"]+)"/.exec(masterBody);
                                assert.ok(audMatch && audMatch[1].indexOf(proxyPrefix) === 0, 'audio playlist URI routed through proxy');
                                var subMatch = /TYPE=SUBTITLES[^\n]*URI="([^"]+)"/.exec(masterBody);
                                assert.ok(subMatch && subMatch[1].indexOf(proxyPrefix) === 0, 'subtitle playlist URI routed through proxy');

                                var varQuery = urlLib.parse(videoVariantPath).path;
                                return requestRaw(baseLocal + varQuery, { Host: lanHost }).then(function (varRes) {
                                    assert.strictEqual(varRes.status, 200);
                                    assert.strictEqual(varRes.headers['access-control-allow-origin'], '*');
                                    var varBody = varRes.body.toString('utf8');
                                    assert.ok(varBody.indexOf('init.mp4') < 0 && varBody.indexOf('seg0.m4s') < 0, 'media .m3u8 must rewrite init & segment URLs');
                                    var mapMatch = /#EXT-X-MAP:URI="([^"]+)"/.exec(varBody);
                                    assert.ok(mapMatch && mapMatch[1].indexOf(proxyPrefix) === 0);
                                    var varLines = varBody.trim().split('\n');
                                    var segUrl = varLines[varLines.length - 2];
                                    assert.ok(segUrl.indexOf(proxyPrefix) === 0);

                                    var segQuery = urlLib.parse(segUrl).path;
                                    return requestRaw(baseLocal + segQuery, { Host: lanHost, Range: 'bytes=0-3' }).then(function (segRes) {
                                        assert.strictEqual(segRes.status, 206);
                                        assert.strictEqual(segRes.headers['access-control-allow-origin'], '*');
                                        assert.strictEqual(segRes.body.toString('utf8'), 'ABCD');
                                        assert.ok(hlsUpstreamUas.every(function (ua) { return ua === 'VisionOS-UA/1.02'; }), 'all HLS upstream requests use client UA');
                                        assert.ok(hlsUpstreamRanges.indexOf('bytes=0-3') >= 0, 'Range header forwarded on HLS segment');

                                        // Unknown asset id -> 404; non-local peer -> 403
                                        return requestRaw(baseLocal + '/hls?token=' + hlsTok + '&id=999999', { Host: lanHost });
                                    }).then(function (r404) {
                                        assert.strictEqual(r404.status, 404);
                                        allowPeer = false;
                                        return requestRaw(baseLocal + varQuery, { Host: lanHost });
                                    }).then(function (r403) {
                                        assert.strictEqual(r403.status, 403);
                                    });
                                });
                            });
                        }).then(function () {
                            return hp.close();
                        }).then(function () {
                            hlsUpstream.close(resolve);
                        });
                    }).catch(reject);
                });
            }).then(function () {
                console.log('PASS [unit] HLS master/media .m3u8 proxy rewrite (CORS/UA/Range/403) & /trailer status contract');
            });
        });
    }).then(function () {
        console.log('PASS [unit] plugin lifecycle start -> stop -> restart (no EADDRINUSE)');
    }).then(function () {
        // 13. Extraction concurrency cap, cancelled queued waiter skip, shared waiter protection, and CDN probe abort
        var activeCount = 0;
        var maxObserved = 0;
        var pendingCallbacks = [];
        var probeAborts = 0;
        var ext = extractorLib.createExtractor({
            disableBackgroundSync: true,
            maxConcurrent: 2,
            maxQueued: 2,
            httpRequest: function (opts, body, cb) {
                if (opts.url.indexOf('youtube.com/watch') >= 0) {
                    cb(null, { status: 200, headers: {}, body: '"INNERTUBE_API_KEY":"K","VISITOR_DATA":"V"' });
                    return;
                }
                if (opts.probeOnly) {
                    var timer = setTimeout(function () {
                        cb(null, { status: 206, headers: {}, body: '' });
                    }, opts.url.indexOf('rr1---') >= 0 ? 5 : 200);
                    return function () {
                        clearTimeout(timer);
                        probeAborts++;
                    };
                }
                activeCount++;
                if (activeCount > maxObserved) maxObserved = activeCount;
                pendingCallbacks.push(function () {
                    activeCount--;
                    cb(null, {
                        status: 200,
                        headers: {},
                        body: JSON.stringify({
                            playabilityStatus: { status: 'OK' },
                            videoDetails: { lengthSeconds: '60' },
                            streamingData: {
                                adaptiveFormats: [
                                    {
                                        itag: 137,
                                        mimeType: 'video/mp4; codecs="avc1.640028"',
                                        width: 1920,
                                        height: 1080,
                                        fps: 24,
                                        bitrate: 2000000,
                                        url: 'https://rr1---sn-aaa-bbb.googlevideo.com/v?mn=sn-aaa-bbb,sn-ccc-ddd&expire=9999999999',
                                        initRange: { start: '0', end: '100' },
                                        indexRange: { start: '101', end: '200' }
                                    },
                                    {
                                        itag: 140,
                                        mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                                        bitrate: 128000,
                                        url: 'https://rr1---sn-aaa-bbb.googlevideo.com/a?mn=sn-aaa-bbb,sn-ccc-ddd&expire=9999999999',
                                        initRange: { start: '0', end: '50' },
                                        indexRange: { start: '51', end: '100' }
                                    }
                                ]
                            }
                        })
                    });
                });
            }
        });

        var q1Cancelled = false;
        var p1 = ext.extract('concTest001');
        var p2 = ext.extract('concTest002');
        var p3 = ext.extract('concTest003', { isCancelled: function () { return q1Cancelled; } });
        var p4a = ext.extract('concTest004', { isCancelled: function () { return true; } });
        var p4b = ext.extract('concTest004', { isCancelled: function () { return false; } });
        var pOverflow = ext.extract('concTest005');

        return new Promise(function (resolve) { setTimeout(resolve, 10); }).then(function () {
            assert.strictEqual(maxObserved, 2, 'extractor must enforce maxConcurrent=2');
            return pOverflow;
        }).then(function (ovRes) {
            assert.strictEqual(ovRes.ok, false);
            assert.strictEqual(ovRes.reason, 'busy');
            // Client disconnects while concTest003 is still queued.
            q1Cancelled = true;
            // Release slots in waves until all pending complete.
            function drain() {
                while (pendingCallbacks.length) {
                    var fn = pendingCallbacks.shift();
                    fn();
                }
            }
            drain();
            return new Promise(function (resolve) { setTimeout(resolve, 30); }).then(function () {
                drain();
                return Promise.all([p1, p2, p3, p4a, p4b]);
            });
        }).then(function (results) {
            assert.strictEqual(results[0].ok, true);
            assert.strictEqual(results[1].ok, true);
            assert.strictEqual(results[2].ok, false);
            assert.strictEqual(results[2].reason, 'client_aborted', 'queued cancelled extraction must be skipped');
            assert.strictEqual(results[3].ok, true, 'deduplicated key with live waiter must still succeed');
            assert.strictEqual(results[4].ok, true);
            assert.ok(probeAborts >= 1, 'losing CDN probe sockets must be aborted when winner responds');
            console.log('PASS [unit] extraction concurrency cap, cancelled waiter skip, shared waiter protection & CDN probe abort');
        });
    }).then(function () {
        // 14. Pruned cancelled queue entries do not cause false busy, sync probe winner stops probing, and mid-extraction cancel stops client loop
        var syncProbeCalls = 0;
        var midCancelClientCalls = 0;
        var activeCbs = [];
        var midCancelFlag = false;
        var ext2 = extractorLib.createExtractor({
            disableBackgroundSync: true,
            maxConcurrent: 1,
            maxQueued: 1,
            httpRequest: function (opts, body, cb) {
                if (opts.url.indexOf('youtube.com/watch') >= 0) {
                    cb(null, { status: 200, headers: {}, body: '"INNERTUBE_API_KEY":"K","VISITOR_DATA":"V"' });
                    return;
                }
                if (opts.probeOnly) {
                    syncProbeCalls++;
                    // Resolve synchronously on first candidate!
                    cb(null, { status: 206, headers: {}, body: '' });
                    return function () {};
                }
                if (body && body.indexOf('midCancel01') >= 0) {
                    midCancelClientCalls++;
                    // First client fails transiently; mark client disconnected before second client starts.
                    setTimeout(function () {
                        midCancelFlag = true;
                        cb(null, { status: 500, headers: {}, body: '' });
                    }, 5);
                    return;
                }
                activeCbs.push(function () {
                    cb(null, {
                        status: 200,
                        headers: {},
                        body: JSON.stringify({
                            playabilityStatus: { status: 'OK' },
                            videoDetails: { lengthSeconds: '60' },
                            streamingData: {
                                adaptiveFormats: [
                                    {
                                        itag: 137,
                                        mimeType: 'video/mp4; codecs="avc1.640028"',
                                        width: 1920,
                                        height: 1080,
                                        fps: 24,
                                        bitrate: 2000000,
                                        url: 'https://rr1---sn-aaa-bbb.googlevideo.com/v?mn=sn-aaa-bbb,sn-ccc-ddd&expire=9999999999',
                                        initRange: { start: '0', end: '100' },
                                        indexRange: { start: '101', end: '200' }
                                    },
                                    {
                                        itag: 140,
                                        mimeType: 'audio/mp4; codecs="mp4a.40.2"',
                                        bitrate: 128000,
                                        url: 'https://rr1---sn-aaa-bbb.googlevideo.com/a?mn=sn-aaa-bbb,sn-ccc-ddd&expire=9999999999',
                                        initRange: { start: '0', end: '50' },
                                        indexRange: { start: '51', end: '100' }
                                    }
                                ]
                            }
                        })
                    });
                });
            }
        });

        // Fill maxConcurrent=1 + maxQueued=1 with a cancelled queued waiter, then admit a live waiter.
        var rActive = ext2.extract('pruneAct001');
        var rDeadQueued = ext2.extract('pruneDead02', { isCancelled: function () { return true; } });
        var rLiveQueued = ext2.extract('pruneLive03', { isCancelled: function () { return false; } });

        return new Promise(function (resolve) { setTimeout(resolve, 10); }).then(function () {
            assert.strictEqual(activeCbs.length, 1);
            activeCbs.shift()();
            return new Promise(function (resolve) { setTimeout(resolve, 20); });
        }).then(function () {
            assert.strictEqual(activeCbs.length, 1, 'live waiter must be admitted after dead queued entry was pruned');
            activeCbs.shift()();
            return Promise.all([rActive, rDeadQueued, rLiveQueued]);
        }).then(function (resArr) {
            assert.strictEqual(resArr[0].ok, true);
            assert.strictEqual(resArr[1].reason, 'client_aborted');
            assert.strictEqual(resArr[2].ok, true, 'live waiter must succeed instead of getting false busy');
            // 2 successful extractions * 2 tracks (video+audio) * 1 sync probe each = 4 (NOT 8)
            assert.strictEqual(syncProbeCalls, 4, 'sync CDN winner must stop loop instead of launching extra probes');
            var errorsBefore = ext2.getStatus().errors;
            return ext2.extract('midCancel01', { isCancelled: function () { return midCancelFlag; } }).then(function (mcRes) {
                assert.strictEqual(mcRes.ok, false);
                assert.strictEqual(mcRes.reason, 'client_aborted');
                assert.strictEqual(midCancelClientCalls, 1, 'mid-extraction cancel must stop remaining client fallbacks');
                assert.strictEqual(ext2.getStatus().errors, errorsBefore, 'client_aborted must not increment stats.errors');
                console.log('PASS [unit] cancelled queue pruning, sync CDN probe early exit & mid-extraction cancellation');
            });
        });
    });
}

function runLiveSmokeTests() {
    var videos = [
        { id: 'Way9Dexny3w', name: 'Dune Part Two', expectOk: true, expectCaptions: true, useUrl: true },
        { id: 'g4Hbz2jLxvQ', name: 'Spider-Verse', expectOk: true, expectCaptions: false },
        { id: 'PLl99DlL6b4', name: 'Shawshank', expectOk: true, expectCaptions: false },
        { id: 'TbQm5doF_Uc', name: 'Frozen (COPPA)', expectOk: true, expectCaptions: false },
        { id: 'B65hW9YYY5A', name: 'Studio CDN Probe', expectOk: true, expectCaptions: false },
        { id: 'uYPbbksJxIg', name: 'Oppenheimer', expectOk: true, expectCaptions: false },
        { id: 'TcMBFSGVi1c', name: 'Endgame', expectOk: true, expectCaptions: false },
        { id: 'mqqft2x_Aa4', name: 'The Batman', expectOk: true, expectCaptions: false },
        { id: 'JfVOs4VSpmA', name: 'No Way Home', expectOk: true, expectCaptions: false },
        { id: '73_1biulkYk', name: 'Deadpool & Wolverine', expectOk: true, expectCaptions: false },
        { id: 'FyKWUTwSYAs', name: 'Age-gated miss', expectOk: false, expectStatus: 422 },
        { id: 'badid', name: 'Invalid ID', expectOk: false, expectStatus: 400 }
    ];

    var proxy = proxyLib.createProxy({ port: 0, disableBackgroundSync: true });
    var okCount = 0;
    var okTotal = 0;
    return proxy.listen().then(function (addr) {
        var base = 'http://127.0.0.1:' + addr.port;
        var p = Promise.resolve();

        videos.forEach(function (v) {
            p = p.then(function () {
                var queryParam = v.useUrl
                    ? 'youtube_url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + v.id) + '&lang=en'
                    : 'v=' + v.id + '&lang=en';
                var t0 = Date.now();

                return requestRaw(base + '/trailer?' + queryParam).then(function (trRes) {
                    var dt = Date.now() - t0;
                    var data = JSON.parse(trRes.body.toString('utf8'));
                    if (!v.expectOk) {
                        assert.strictEqual(trRes.status, v.expectStatus, v.name + ' expected HTTP ' + v.expectStatus + ', got ' + trRes.status + ' ' + JSON.stringify(data));
                        assert.strictEqual(data.ok, false);
                        assert.strictEqual(data.retryable, false);
                        console.log('PASS [live]', v.name, '(' + v.id + '): HTTP', trRes.status, 'reason=' + data.reason, dt + 'ms');
                        return;
                    }

                    okTotal++;
                    assert.strictEqual(trRes.status, 200, v.name + ' /trailer expected 200, got ' + trRes.status + ' ' + JSON.stringify(data));
                    assert.strictEqual(data.ok, true, v.name + ' ok=true');
                    assert.strictEqual(data.ytId, v.id);
                    okCount++;

                    if (data.streamType === 'dash') {
                        return requestRaw(data.url).then(function (mpdRes) {
                            assert.ok(/\/manifest\.mpd\?token=/.test(data.url), v.name + ' DASH url ends in .mpd');
                            assert.strictEqual(mpdRes.status, 200, v.name + ' /manifest.mpd expected 200');
                            var xml = mpdRes.body.toString('utf8');
                            assert.ok(xml.indexOf('<MPD ') >= 0 && xml.indexOf('<BaseURL>') >= 0, v.name + ' valid MPD XML');

                            var tok = /token=([a-f0-9]+)/.exec(data.url)[1];
                            return Promise.all([
                                requestRaw(base + '/stream?token=' + tok + '&track=v', { Range: 'bytes=0-1023' }),
                                requestRaw(base + '/stream?token=' + tok + '&track=a', { Range: 'bytes=0-1023' })
                            ]).then(function (streams) {
                                assert.strictEqual(streams[0].status, 206, v.name + ' video /stream expected 206');
                                assert.strictEqual(streams[1].status, 206, v.name + ' audio /stream expected 206');
                                assert.ok(streams[0].body.length > 0 && streams[1].body.length > 0, v.name + ' non-empty media chunks');

                                if (!v.expectCaptions) {
                                    console.log('PASS [live]', v.name, '(' + v.id + '): client=' + data.client, 'type=' + data.streamType, 'v=206(' + streams[0].body.length + 'B)', 'a=206(' + streams[1].body.length + 'B)', 'subs=' + data.subtitles.length, dt + 'ms');
                                    return;
                                }
                                assert.ok(data.subtitles.length > 0, v.name + ' expected subtitles');
                                return requestRaw(data.subtitles[0].url).then(function (capRes) {
                                    assert.strictEqual(capRes.status, 200, v.name + ' /captions expected 200');
                                    var vtt = capRes.body.toString('utf8');
                                    assert.ok(vtt.indexOf('WEBVTT') === 0, v.name + ' /captions must start with WEBVTT');
                                    console.log('PASS [live]', v.name, '(' + v.id + '): client=' + data.client, 'type=' + data.streamType, 'v=206(' + streams[0].body.length + 'B)', 'a=206(' + streams[1].body.length + 'B)', 'captions=200 WEBVTT(' + capRes.body.length + 'B)', dt + 'ms');
                                });
                            });
                        });
                    } else if (data.streamType === 'hls') {
                        return requestRaw(data.url).then(function (hlsRes) {
                            assert.strictEqual(hlsRes.status, 200, v.name + ' /hls expected 200');
                            var m3u8 = hlsRes.body.toString('utf8');
                            assert.ok(m3u8.indexOf('#EXTM3U') === 0, v.name + ' valid HLS manifest');
                            assert.ok(m3u8.indexOf('googlevideo.com') < 0, v.name + ' rewritten HLS must not leak googlevideo URLs');
                            console.log('PASS [live]', v.name, '(' + v.id + '): client=' + data.client, 'type=hls', 'manifest=' + m3u8.length + 'B', dt + 'ms');
                        });
                    } else {
                        return requestRaw(data.url, { Range: 'bytes=0-1023' }).then(function (mp4Res) {
                            assert.ok(mp4Res.status === 206 || mp4Res.status === 200, v.name + ' /stream mp4 expected 200/206');
                            assert.ok(mp4Res.body.length > 0);
                            console.log('PASS [live]', v.name, '(' + v.id + '): client=' + data.client, 'type=mp4', 'bytes=' + mp4Res.body.length, dt + 'ms');
                        });
                    }
                });
            });
        });

        return p.then(function () {
            return new Promise(function (resolve, reject) {
                proxy.extractor.syncProfiles(function (err, synced) {
                    if (err) { reject(err); return; }
                    assert.ok(Array.isArray(synced) && synced.length >= 3, 'live dev Kotlin profile sync >= 3 clients');
                    assert.strictEqual(synced[0].key, 'visionos');
                    assert.strictEqual(proxy.extractor.getStatus().lastProfileSyncOk, true, 'lastProfileSyncOk must be true');
                    console.log('PASS [live] syncProfiles from dev branch:', synced.map(function (c) { return c.key; }).join(', '));
                    resolve();
                });
            });
        }).then(function () {
            return requestRaw(base + '/health').then(function (hRes) {
                assert.strictEqual(hRes.status, 200);
                var h = JSON.parse(hRes.body.toString('utf8'));
                assert.strictEqual(h.rateLimited, false, 'live smoke must finish with rateLimited=false');
                assert.strictEqual(h.errors, 0, 'live smoke must finish with errors=0');
                console.log('PASS [live] success rate ' + okCount + '/' + okTotal + ' | /health:', JSON.stringify(h));
                return proxy.close();
            });
        }, function (err) {
            return proxy.close().then(function () { throw err; });
        });
    });
}

runUnitTests().then(function () {
    return runLiveSmokeTests();
}).then(function () {
    console.log('ALL TESTS PASSED');
}).catch(function (err) {
    console.error('TEST FAILED:', err && err.stack ? err.stack : err);
    process.exitCode = 1;
});
