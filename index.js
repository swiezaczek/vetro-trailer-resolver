'use strict';

var fs = require('fs');
var os = require('os');
var address = require('./address.js');
var extractorLib = require('./extractor.js');
var proxyLib = require('./proxy.js');

var DEFAULT_PORT = 8102;
var VERSION = '0.1.0';
var MAX_BODY = 2048;

var PAGE = '<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style>body{font:15px system-ui;margin:16px;max-width:44rem}h2{margin:0 0 4px}' +
    '.sub{opacity:.75;margin-bottom:14px}.row{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0}' +
    'label.sw{display:flex;gap:10px;align-items:flex-start;margin:12px 0}' +
    'label.sw input{margin-top:3px;width:18px;height:18px}' +
    'button{font:inherit;padding:8px 14px}table{border-collapse:collapse;width:100%;margin:10px 0}' +
    'td{padding:5px 10px 5px 0;vertical-align:top;border-bottom:1px solid rgba(128,128,128,.2)}' +
    'td:first-child{opacity:.7;white-space:nowrap;width:140px}#msg{min-height:1.4em;margin:8px 0}' +
    '.err{color:#c0392b}code{font-family:monospace;font-size:13px}</style>' +
    '<body><h2>Trailer Resolver</h2><div class="sub">Local resolver for ad-free direct trailer streams (DASH / HLS / MP4 + WebVTT).</div>' +
    '<label class="sw"><input type="checkbox" id="enabled"><span><b>Enable ad-free trailer resolver (local port 8102)</b><br>' +
    'When switched off, the local port is closed and players fall back to standard embeds.</span></label>' +
    '<div class="row"><button id="refresh">Refresh</button><button id="clear">Clear Cache</button></div>' +
    '<div id="msg"></div>' +
    '<table>' +
    '<tr><td>Enabled</td><td id="s_en">-</td></tr>' +
    '<tr><td>Mode</td><td id="s_md">-</td></tr>' +
    '<tr><td>Endpoint</td><td id="s_ep">-</td></tr>' +
    '<tr><td>Status</td><td id="s_st">-</td></tr>' +
    '<tr><td>Active Clients</td><td id="s_cl">-</td></tr>' +
    '<tr><td>Last Working</td><td id="s_lw">-</td></tr>' +
    '<tr><td>Rate Limit</td><td id="s_rl">-</td></tr>' +
    '<tr><td>Cache / Hits</td><td id="s_ch">-</td></tr>' +
    '<tr><td>Errors</td><td id="s_er">-</td></tr>' +
    '<tr><td>Live Sockets</td><td id="s_sk">-</td></tr>' +
    '</table>' +
    '<script>' +
    'function $(i){return document.getElementById(i)}' +
    'function say(t,bad){var m=$("msg");m.textContent=t||"";m.className=bad?"err":""}' +
    'var busy=false;' +
    'function show(d){' +
    'if(!busy){$("enabled").checked=d.enabled!==false;}' +
    '$("s_en").textContent=d.enabled===false?"disabled":"enabled";' +
    '$("s_md").textContent=(d.mode||"loopback")+" (bind "+(d.bindHost||"127.0.0.1")+")";' +
    '$("s_ep").textContent=d.enabled===false?"disabled (port "+d.port+" unbound)":"http://"+d.host+":"+d.port+"/trailer?v=...";' +
    '$("s_st").textContent=d.listening?"listening":(d.enabled===false?"disabled":"stopped")+(d.lastError?" ("+d.lastError+")":"");' +
    '$("s_cl").textContent=(d.activeClients||[]).join(", ");' +
    '$("s_lw").textContent=d.lastWorkingClient||"none yet";' +
    '$("s_rl").textContent=d.rateLimited?"BACKOFF ACTIVE":"ok";' +
    '$("s_ch").textContent=d.cacheSize+" cached / "+d.hits+" hits / "+d.misses+" misses";' +
    '$("s_er").textContent=String(d.errors||0);' +
    '$("s_sk").textContent=String(d.liveSockets||0);' +
    '}' +
    'function poll(){fetch("status").then(function(r){return r.json()}).then(show).catch(function(){say("Could not load status",true)})}' +
    '$("enabled").onchange=function(){busy=true;var on=$("enabled").checked;say(on?"Starting resolver...":"Stopping resolver...");' +
    'fetch("toggle",{method:"POST",headers:{"Content-Type":"text/plain"},body:JSON.stringify({enabled:on})})' +
    '.then(function(r){return r.json()}).then(function(d){busy=false;say(d.ok?(on?"Resolver enabled.":"Resolver disabled."):(d.error||"Toggle failed"),!d.ok);if(d.status)show(d.status);else poll();},function(){busy=false;say("Request failed",true);poll();})};' +
    '$("refresh").onclick=function(){say("");poll()};' +
    '$("clear").onclick=function(){fetch("clear-cache",{method:"POST",headers:{"Content-Type":"text/plain"},body:"{}"}).then(function(r){return r.json()}).then(function(d){say(d.ok?"Cache cleared.":"Failed to clear cache",!d.ok);if(d.status)show(d.status);else poll()}).catch(function(){say("Request failed",true)})};' +
    'poll();setInterval(poll,4000);' +
    '</script></body>';

module.exports = function (ctx) {
    ctx = ctx || {};

    function readConfig() {
        var raw = null;
        try {
            if (ctx.config && typeof ctx.config.get === 'function') raw = ctx.config.get();
        } catch (e) { raw = null; }
        return raw && typeof raw === 'object' ? raw : {};
    }

    function readText(file) {
        try { return fs.readFileSync(file, 'utf8'); } catch (e) { return ''; }
    }

    var cfg = readConfig();
    var port = typeof cfg.port === 'number' && cfg.port % 1 === 0 && cfg.port >= 1024 && cfg.port < 65536
        ? cfg.port : DEFAULT_PORT;
    var enabled = cfg.enabled !== false;
    var mode = address.chooseMode(cfg.proxy, address.tizenMajor(readText('/etc/tizen-release')));
    var bindHost = mode === 'lan' ? '0.0.0.0' : '127.0.0.1';
    var dataDir = ctx.dataDir || ctx.dir || null;
    var logs = [];
    var lastError = null;
    var running = false;
    var queue = Promise.resolve();

    function displayHost() {
        return mode === 'lan' ? (address.lanAddress(os.networkInterfaces()) || '127.0.0.1') : '127.0.0.1';
    }

    function noop() {}
    function serial(fn) {
        var p = queue.then(fn, fn);
        queue = p.then(noop, noop);
        return p;
    }

    function log(msg) {
        logs.push(new Date().toISOString().slice(11, 19) + ' ' + msg);
        if (logs.length > 100) logs.shift();
    }

    function saveEnabled(nextEnabled) {
        if (!ctx.config || typeof ctx.config.set !== 'function') return;
        try {
            var cur = readConfig();
            var next = {};
            var keys = Object.keys(cur);
            for (var i = 0; i < keys.length; i++) next[keys[i]] = cur[keys[i]];
            next.enabled = !!nextEnabled;
            ctx.config.set(next);
        } catch (e) {
            log('config save failed: ' + (e && e.message || e));
        }
    }

    var extractor = extractorLib.createExtractor({
        dataDir: dataDir,
        log: log
    });

    var proxy = proxyLib.createProxy({
        version: VERSION,
        host: bindHost,
        displayHost: displayHost,
        allow: function (remote) { return address.isLocal(remote, os.networkInterfaces()); },
        port: port,
        extractor: extractor,
        log: log
    });

    function json(res, code, body) {
        if (res.headersSent) return;
        res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(body));
    }

    function readJson(req, cb) {
        var chunks = [];
        var size = 0;
        var done = false;
        function finish(err, val) {
            if (done) return;
            done = true;
            cb(err, val);
        }
        req.on('data', function (c) {
            size += c.length;
            if (size > MAX_BODY) {
                try { req.destroy(); } catch (e) { /* ignore */ }
                finish(new Error('Request too large'));
                return;
            }
            chunks.push(c);
        });
        req.on('end', function () {
            var raw = chunks.length ? Buffer.concat(chunks).toString('utf8') : '{}';
            var parsed;
            try { parsed = JSON.parse(raw || '{}'); }
            catch (e) { finish(new Error('Invalid JSON')); return; }
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                finish(new Error('Invalid JSON object'));
                return;
            }
            finish(null, parsed);
        });
        req.on('error', function (err) { finish(err || new Error('Read error')); });
    }

    function snapshot() {
        var s = proxy.stats();
        s.running = running;
        s.enabled = enabled;
        s.mode = mode;
        s.version = VERSION;
        s.lastError = lastError;
        return s;
    }

    function setEnabledLive(nextEnabled) {
        return serial(function () {
            enabled = !!nextEnabled;
            saveEnabled(enabled);
            if (!running) {
                lastError = null;
                return Promise.resolve({ ok: true, status: snapshot() });
            }
            if (enabled) {
                lastError = null;
                extractor.startBackgroundSync();
                return proxy.listen().then(function () {
                    return { ok: true, status: snapshot() };
                }, function (err) {
                    lastError = err && err.message ? err.message : String(err);
                    log('listen failed: ' + lastError);
                    return { ok: false, error: lastError, status: snapshot() };
                });
            }
            lastError = null;
            extractor.stopBackgroundSync();
            return proxy.close().then(function () {
                return { ok: true, status: snapshot() };
            }, function (err) {
                lastError = err && err.message ? err.message : String(err);
                return { ok: false, error: lastError, status: snapshot() };
            });
        });
    }

    function buildCardRows() {
        var s = proxy.stats();
        return [
            { id: 'toggle', label: 'Ad-free Trailers', value: enabled ? 'on' : 'off', ticked: false },
            { id: 'clear', label: 'Clear trailer cache', value: String(s.cacheSize || 0) + ' cached', ticked: false }
        ];
    }

    function buildCardNote() {
        var s = proxy.stats();
        if (!enabled) return 'Disabled';
        return s.listening ? (s.host + ':' + s.port + (mode === 'lan' ? ' (lan)' : '')) : 'Starting';
    }

    return {
        start: function () {
            running = true;
            lastError = null;
            cfg = readConfig();
            enabled = cfg.enabled !== false;
            if (!enabled) return Promise.resolve();
            return serial(function () {
                if (!running || !enabled) return Promise.resolve();
                extractor.startBackgroundSync();
                return proxy.listen().catch(function (err) {
                    lastError = err && err.message ? err.message : String(err);
                    log('listen failed: ' + lastError);
                });
            });
        },

        stop: function () {
            running = false;
            extractor.stopBackgroundSync();
            return serial(function () {
                return proxy.close();
            });
        },

        status: function () {
            return snapshot();
        },

        card: function () {
            try {
                return {
                    rows: buildCardRows(),
                    note: buildCardNote(),
                    choosable: true
                };
            } catch (e) {
                return { rows: [], note: 'Unavailable', choosable: false };
            }
        },

        cardSelect: function (rowId) {
            try {
                if (rowId === 'toggle') {
                    return setEnabledLive(!enabled).then(function (r) {
                        var note = r.ok ? (enabled ? 'Resolver on' : 'Resolver off') : String(r.error || 'Toggle failed').slice(0, 80);
                        return {
                            ok: !!r.ok,
                            rows: buildCardRows(),
                            note: note
                        };
                    }, function (err) {
                        return {
                            ok: false,
                            rows: buildCardRows(),
                            note: String(err && err.message || err || 'Toggle failed').slice(0, 80)
                        };
                    });
                }
                if (rowId === 'clear') {
                    proxy.clearCache();
                    return {
                        ok: true,
                        rows: buildCardRows(),
                        note: 'Cache cleared'
                    };
                }
                return {
                    ok: false,
                    rows: buildCardRows(),
                    note: 'Unknown action'
                };
            } catch (e) {
                return {
                    ok: false,
                    rows: [],
                    note: String(e && e.message || e || 'Action failed').slice(0, 80)
                };
            }
        },

        route: function (req, res, sub) {
            if ((sub === 'ui' || sub === '' || sub === '/') && req.method === 'GET') {
                res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
                res.end(PAGE);
                return true;
            }
            if (sub === 'status' && req.method === 'GET') {
                json(res, 200, snapshot());
                return true;
            }
            if (sub === 'toggle' && req.method === 'POST') {
                readJson(req, function (err, body) {
                    if (err || typeof body.enabled !== 'boolean') {
                        json(res, 400, { ok: false, error: err ? err.message : 'Send {"enabled": true|false}' });
                        return;
                    }
                    setEnabledLive(body.enabled).then(function (r) {
                        json(res, r.ok ? 200 : 500, r);
                    });
                });
                return true;
            }
            if (sub === 'clear-cache' && req.method === 'POST') {
                proxy.clearCache();
                json(res, 200, { ok: true, status: snapshot() });
                return true;
            }
            return false;
        }
    };
};
