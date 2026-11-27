'use strict';

var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var pluginHost = require('e:/VETRO/app/service/plugin-host.js');

var PLUGIN_FILES = ['index.js', 'address.js', 'extractor.js', 'mpd.js', 'proxy.js'];

function buildBundle(rootDir) {
    var dir = rootDir || __dirname;
    var manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    var files = {};
    var totalBytes = 0;

    for (var i = 0; i < PLUGIN_FILES.length; i++) {
        var name = PLUGIN_FILES[i];
        var full = path.join(dir, name);
        var buf = fs.readFileSync(full);
        if (buf.indexOf(0) >= 0) {
            throw new Error(name + ' contains binary null bytes');
        }
        var text = buf.toString('utf8');
        files[name] = text;
        totalBytes += Buffer.byteLength(text, 'utf8');
    }

    var bundle = {
        format: 'vetro-plugin',
        version: 1,
        manifest: manifest,
        files: files
    };

    var checkedNames = pluginHost.checkBundle(bundle);
    var outDir = path.join(dir, 'dist');
    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
    var outFile = path.join(outDir, manifest.id + '-' + manifest.version + '.vplugin');
    var serialized = JSON.stringify(bundle) + '\n';
    fs.writeFileSync(outFile, serialized, 'utf8');

    var sha256 = crypto.createHash('sha256').update(serialized, 'utf8').digest('hex');
    return {
        outFile: outFile,
        fileCount: checkedNames.length,
        filesBytes: totalBytes,
        bundleBytes: Buffer.byteLength(serialized, 'utf8'),
        sha256: sha256
    };
}

if (require.main === module) {
    var res = buildBundle(__dirname);
    console.log('PACK OK:', res.outFile);
    console.log('Files:', res.fileCount, '| Payload bytes:', res.filesBytes, '| Bundle bytes:', res.bundleBytes);
    console.log('SHA-256:', res.sha256);
}

module.exports = {
    buildBundle: buildBundle,
    PLUGIN_FILES: PLUGIN_FILES
};
