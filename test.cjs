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

    // 6. parseKotlinClients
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
    assert.ok(Array.isArray(parsedClients) && parsedClients.length === 2);
    assert.strictEqual(parsedClients[0].key, 'visionos');
    assert.strictEqual(parsedClients[1].key, 'ios');
    assert.strictEqual(parsedClients[1].context.androidSdkVersion, 34);
    assert.strictEqual(extractorLib.parseKotlinClients('not kotlin'), null);
    console.log('PASS [unit] parseKotlinClients');

    // 7. Rate-limit gate, LRU/in-flight dedup, dynamic client ordering
    return Promise.resolve().then(function () {
        var fakeNow = 1000000;
        var playerCalls = 0;
        var failMode = true;
        var ext = extractorLib.createExtractor({
            now: function () { return fakeNow; },
            disableBackgroundSync: true,
            httpRequest: function (opts, body, cb) {
                if (opts.url.indexOf('youtube.com/watch') >= 0) {
                    cb(null, { status: 200, headers: {}, body: '"INNERTUBE_API_KEY":"TESTKEY","VISITOR_DATA":"V123"' });
                    return;
                }
                playerCalls++;
                if (failMode) {
                    cb(null, { status: 200, headers: {}, body: JSON.stringify({ playabilityStatus: { status: 'UNPLAYABLE', reason: 'Nope' } }) });
                    return;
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

        // 3 failures -> trip rate-limit gate (2 min)
        return ext.extract('aaaaaaaaaaa').then(function (r1) {
            assert.strictEqual(r1.ok, false);
            return ext.extract('bbbbbbbbbbb');
        }).then(function (r2) {
            assert.strictEqual(r2.ok, false);
            return ext.extract('ccccccccccc');
        }).then(function (r3) {
            assert.strictEqual(r3.ok, false);
            assert.strictEqual(ext.isRateLimited(), true);
            var callsBefore = playerCalls;
            return ext.extract('ddddddddddd').then(function (r4) {
                assert.strictEqual(r4.ok, false);
                assert.strictEqual(r4.fallback, true);
                assert.strictEqual(r4.reason, 'rate_limited');
                assert.strictEqual(playerCalls, callsBefore, 'rate-limited call must not hit YouTube');
            });
        }).then(function () {
            // Advance clock past 2 min backoff and verify in-flight dedup + cache hit
            fakeNow += 2 * 60 * 1000 + 10;
            failMode = false;
            var callsBefore = playerCalls;
            return Promise.all([
                ext.extract('eeeeeeeeeee'),
                ext.extract('eeeeeeeeeee')
            ]).then(function (pair) {
                assert.strictEqual(pair[0].ok, true);
                assert.strictEqual(pair[1].ok, true);
                assert.strictEqual(playerCalls - callsBefore, 1, 'concurrent calls share one in-flight extraction');
                return ext.extract('eeeeeeeeeee');
            }).then(function (cachedRes) {
                assert.strictEqual(cachedRes.ok, true);
                assert.strictEqual(ext.getStatus().hits, 1);
            });
        });
    }).then(function () {
        console.log('PASS [unit] rate-limit gate, in-flight dedup & bounded LRU cache');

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

        // 9. Plugin lifecycle (start / route / toggle / card / stop without EADDRINUSE) + PluginHost install/enable/card/disable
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

            // Test card() and cardSelect('toggle' | 'clear')
            var c1 = inst.card();
            assert.strictEqual(c1.choosable, true);
            assert.strictEqual(c1.note, '127.0.0.1:18102');
            assert.strictEqual(c1.rows.length, 2);
            assert.strictEqual(c1.rows[0].id, 'toggle');
            assert.strictEqual(c1.rows[0].value, 'on');
            assert.strictEqual(c1.rows[0].ticked, false);
            assert.strictEqual(c1.rows[1].id, 'clear');
            assert.strictEqual(c1.rows[1].ticked, false);

            return Promise.resolve(inst.cardSelect('clear')).then(function (csClr) {
                assert.strictEqual(csClr.ok, true);
                assert.strictEqual(csClr.note, 'Cache cleared');
                assert.strictEqual(csClr.rows[1].value, '0 cached');
                return inst.cardSelect('toggle');
            }).then(function (csOff) {
                assert.strictEqual(csOff.ok, true);
                assert.strictEqual(csOff.note, 'Resolver off');
                assert.strictEqual(csOff.rows[0].value, 'off');
                assert.strictEqual(persistedCfg.enabled, false);
                assert.strictEqual(inst.status().listening, false);
                assert.strictEqual(inst.card().note, 'Disabled');
                return inst.cardSelect('toggle');
            }).then(function (csOn) {
                assert.strictEqual(csOn.ok, true);
                assert.strictEqual(csOn.note, 'Resolver on');
                assert.strictEqual(csOn.rows[0].value, 'on');
                assert.strictEqual(persistedCfg.enabled, true);
                assert.strictEqual(inst.status().listening, true);
            });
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
                assert.strictEqual(instDisabled.card().note, 'Disabled');
                return instDisabled.stop();
            });
        }).then(function () {
            // Test real PluginHost install -> enable -> cardOf -> selectCard -> disable
            var host = new pluginHost.PluginHost({ dir: tmpHostDir, external: false });
            var stateFile = path.join(tmpHostDir, 'plugins.json');
            fs.writeFileSync(stateFile, JSON.stringify({ enabled: {}, suspended: false, developer: true, trust: {} }));
            var rawBundle = fs.readFileSync(packRes.outFile, 'utf8');
            var installed = host.install(rawBundle);
            assert.strictEqual(installed.id, 'trailer-resolver');
            var enabledRes = host.setEnabled('trailer-resolver', true);
            assert.strictEqual(enabledRes.state, 'running');
            // Put plugin config on non-default port for clean test isolation, or wait: setEnabled already started on 8102 if free.
            var cardsList = host.cards();
            assert.ok(cardsList.some(function (c) { return c.plugin === 'trailer-resolver' && c.label === 'Trailers'; }), 'PluginHost cards() lists trailer-resolver');
            return host.cardOf('trailer-resolver').then(function (c) {
                assert.strictEqual(c.ok, true);
                assert.strictEqual(c.label, 'Trailers');
                assert.strictEqual(c.rows[0].id, 'toggle');
                return host.selectCard('trailer-resolver', 'toggle');
            }).then(function (sel1) {
                assert.strictEqual(sel1.ok, true);
                assert.strictEqual(sel1.note, 'Resolver off');
                assert.strictEqual(sel1.card.rows[0].value, 'off');
                return host.selectCard('trailer-resolver', 'clear');
            }).then(function (sel2) {
                assert.strictEqual(sel2.ok, true);
                assert.strictEqual(sel2.note, 'Cache cleared');
                assert.strictEqual(host.setEnabled('trailer-resolver', false).state, 'stopped');
                return host.stop();
            }).then(function () {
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
                    assert.ok(body.url.indexOf('http://192.168.1.50:' + port + '/mpd?token=') === 0, 'trailer url uses validated TV LAN Host');
                    assert.ok(body.subtitles[0].url.indexOf('http://192.168.1.50:' + port + '/captions?token=') === 0, 'subtitle url uses validated TV LAN Host');
                    var tok = /token=([a-f0-9]+)/.exec(body.url)[1];
                    return requestRaw(baseLocal + '/mpd?token=' + tok, { Host: '192.168.1.50:' + port }).then(function (mpdRes) {
                        assert.strictEqual(mpdRes.status, 200);
                        var xml = mpdRes.body.toString('utf8');
                        assert.ok(xml.indexOf('<BaseURL>http://192.168.1.50:' + port + '/stream?token=' + tok + '&amp;track=v</BaseURL>') >= 0);
                        assert.ok(xml.indexOf('<BaseURL>http://192.168.1.50:' + port + '/stream?token=' + tok + '&amp;track=a</BaseURL>') >= 0);
                        // 3) Spoofed Host header falls back to displayHost (zero Host-header injection)
                        return requestRaw(baseLocal + '/trailer?v=Way9Dexny3w', { Host: 'evil.attacker.example:' + port });
                    });
                }).then(function (spoofRes) {
                    assert.strictEqual(spoofRes.status, 200);
                    var spoofBody = JSON.parse(spoofRes.body.toString('utf8'));
                    assert.ok(spoofBody.url.indexOf('http://192.168.1.50:' + port + '/mpd?token=') === 0, 'spoofed Host falls back to displayHost');
                    return lanProxy.close();
                }, function (err) {
                    return lanProxy.close().then(function () { throw err; });
                });
            });
        }).then(function () {
            console.log('PASS [unit] address.js + LAN mode self-only 403 guard & validated Host BaseURL');
        });
    }).then(function () {
        console.log('PASS [unit] plugin lifecycle start -> stop -> restart (no EADDRINUSE)');
    });
}

function runLiveSmokeTests() {
    var videos = [
        { id: 'g4Hbz2jLxvQ', name: 'Spider-Verse', expectCaptions: false },
        { id: 'PLl99DlL6b4', name: 'Shawshank', expectCaptions: false },
        { id: 'Way9Dexny3w', name: 'Dune Part Two', expectCaptions: true }
    ];

    var proxy = proxyLib.createProxy({ port: 0, disableBackgroundSync: true });
    return proxy.listen().then(function (addr) {
        var base = 'http://127.0.0.1:' + addr.port;
        var p = Promise.resolve();

        videos.forEach(function (v) {
            p = p.then(function () {
                var queryParam = v.id === 'Way9Dexny3w'
                    ? 'youtube_url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + v.id) + '&lang=en'
                    : 'v=' + v.id + '&lang=en';

                return requestRaw(base + '/trailer?' + queryParam).then(function (trRes) {
                    assert.strictEqual(trRes.status, 200, v.name + ' /trailer expected 200, got ' + trRes.status + ' ' + trRes.body.toString('utf8'));
                    var data = JSON.parse(trRes.body.toString('utf8'));
                    assert.strictEqual(data.ok, true, v.name + ' ok=true');
                    assert.strictEqual(data.ytId, v.id);
                    assert.strictEqual(data.streamType, 'dash', v.name + ' expected DASH adaptive stream');

                    return requestRaw(data.url).then(function (mpdRes) {
                        assert.strictEqual(mpdRes.status, 200, v.name + ' /mpd expected 200');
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
                                console.log('PASS [live]', v.name, '(' + v.id + '): client=' + data.client, 'type=' + data.streamType, 'v=206(' + streams[0].body.length + 'B)', 'a=206(' + streams[1].body.length + 'B)', 'subs=' + data.subtitles.length);
                                return;
                            }
                            assert.ok(data.subtitles.length > 0, v.name + ' expected subtitles');
                            return requestRaw(data.subtitles[0].url).then(function (capRes) {
                                assert.strictEqual(capRes.status, 200, v.name + ' /captions expected 200');
                                var vtt = capRes.body.toString('utf8');
                                assert.ok(vtt.indexOf('WEBVTT') === 0, v.name + ' /captions must start with WEBVTT');
                                console.log('PASS [live]', v.name, '(' + v.id + '): client=' + data.client, 'type=' + data.streamType, 'v=206(' + streams[0].body.length + 'B)', 'a=206(' + streams[1].body.length + 'B)', 'captions=200 WEBVTT(' + capRes.body.length + 'B)');
                            });
                        });
                    });
                });
            });
        });

        return p.then(function () {
            return requestRaw(base + '/health').then(function (hRes) {
                assert.strictEqual(hRes.status, 200);
                var h = JSON.parse(hRes.body.toString('utf8'));
                console.log('PASS [live] /health:', JSON.stringify(h));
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
