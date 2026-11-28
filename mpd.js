'use strict';

function escapeXml(val) {
    return String(val == null ? '' : val)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function formatIsoDuration(seconds) {
    var n = Number(seconds);
    if (!isFinite(n) || n <= 0) return 'PT0S';
    var s = n.toFixed(3).replace(/\.?0+$/, '');
    return 'PT' + s + 'S';
}

function extractCodecs(mimeType, fallback) {
    if (typeof mimeType === 'string') {
        var m = /codecs="([^"]+)"/i.exec(mimeType);
        if (m && m[1]) return m[1];
    }
    return fallback || '';
}

function buildRepresentationRangeXml(track) {
    var initStart = track.initRange && track.initRange.start != null ? String(track.initRange.start) : '0';
    var initEnd = track.initRange && track.initRange.end != null ? String(track.initRange.end) : '0';
    var idxStart = track.indexRange && track.indexRange.start != null ? String(track.indexRange.start) : '0';
    var idxEnd = track.indexRange && track.indexRange.end != null ? String(track.indexRange.end) : '0';
    return '<SegmentBase indexRange="' + escapeXml(idxStart + '-' + idxEnd) + '">' +
        '<Initialization range="' + escapeXml(initStart + '-' + initEnd) + '"/>' +
        '</SegmentBase>';
}

function buildMpd(opts) {
    var dur = formatIsoDuration(opts && opts.durationSec);
    var v = opts && opts.video;
    var a = opts && opts.audio;
    var vUrl = opts && opts.videoUrl;
    var aUrl = opts && opts.audioUrl;

    if (!v || !a || !vUrl || !aUrl) {
        throw new Error('buildMpd requires video, audio, videoUrl, and audioUrl');
    }

    var vCodecs = v.codecs || extractCodecs(v.mimeType, 'avc1.640028');
    var aCodecs = a.codecs || extractCodecs(a.mimeType, 'mp4a.40.2');
    var vBandwidth = Math.max(1, Math.floor(Number(v.bitrate) || 2000000));
    var aBandwidth = Math.max(1, Math.floor(Number(a.bitrate) || 128000));

    var vAttrs = 'id="' + escapeXml(v.itag || 'video') + '"' +
        ' codecs="' + escapeXml(vCodecs) + '"' +
        ' bandwidth="' + escapeXml(vBandwidth) + '"';
    if (v.width > 0) vAttrs += ' width="' + escapeXml(Math.floor(v.width)) + '"';
    if (v.height > 0) vAttrs += ' height="' + escapeXml(Math.floor(v.height)) + '"';
    if (v.fps > 0) vAttrs += ' frameRate="' + escapeXml(Math.floor(v.fps)) + '"';

    var aAttrs = 'id="' + escapeXml(a.itag || 'audio') + '"' +
        ' codecs="' + escapeXml(aCodecs) + '"' +
        ' bandwidth="' + escapeXml(aBandwidth) + '"';
    if (a.audioSampleRate) aAttrs += ' audioSamplingRate="' + escapeXml(a.audioSampleRate) + '"';

    var aSetExtra = '';
    if (a.lang) aSetExtra += ' lang="' + escapeXml(a.lang) + '"';

    var vMimeBase = String(v.mimeType || 'video/mp4').split(';')[0].replace(/^\s+|\s+$/g, '') || 'video/mp4';
    var aMimeBase = String(a.mimeType || 'audio/mp4').split(';')[0].replace(/^\s+|\s+$/g, '') || 'audio/mp4';

    var lines = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="' + escapeXml(dur) + '" minBufferTime="PT1.5S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011">',
        '  <Period id="0" duration="' + escapeXml(dur) + '">',
        '    <AdaptationSet id="0" mimeType="' + escapeXml(vMimeBase) + '" contentType="video" subsegmentAlignment="true" subsegmentStartsWithSAP="1">',
        '      <Representation ' + vAttrs + '>',
        '        <BaseURL>' + escapeXml(vUrl) + '</BaseURL>',
        '        ' + buildRepresentationRangeXml(v),
        '      </Representation>',
        '    </AdaptationSet>',
        '    <AdaptationSet id="1" mimeType="' + escapeXml(aMimeBase) + '" contentType="audio"' + aSetExtra + ' subsegmentAlignment="true" subsegmentStartsWithSAP="1">',
        '      <Representation ' + aAttrs + '>',
        '        <BaseURL>' + escapeXml(aUrl) + '</BaseURL>',
        '        ' + buildRepresentationRangeXml(a),
        '      </Representation>',
        '    </AdaptationSet>',
        '  </Period>',
        '</MPD>'
    ];
    return lines.join('\n') + '\n';
}

module.exports = {
    buildMpd: buildMpd,
    escapeXml: escapeXml,
    formatIsoDuration: formatIsoDuration
};
