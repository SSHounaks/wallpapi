import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';
import {describe, it, assert, eq} from './util.mjs';
import {lib} from './coverage.mjs';

const TMP = `${GLib.get_tmp_dir()}/wallpapi-test-${Date.now()}`;
const ENC = new TextEncoder();
const X = ENC.encode('x');

GLib.setenv('WALLPAPI_CACHE', `${TMP}/cache`, true);

function writeTmp(rel) {
    const f = Gio.File.new_for_path(`${TMP}/${rel}`);
    try {
        f.get_parent().make_directory_with_parents(null);
    } catch (unused) {
    }
    f.replace_contents(X, null, false,
        Gio.FileCreateFlags.REPLACE_DESTINATION, null);
    return f;
}

function px(pixbuf, x, y) {
    const data = pixbuf.get_pixels();
    const row = pixbuf.get_rowstride();
    const off = y * row + x * 4;
    return [data[off], data[off + 1], data[off + 2], data[off + 3]];
}

const sum = a => a[0] + a[1] + a[2];

const BORDER = [53, 132, 228, 255];
const SRC = [210, 30, 60, 255];

function solidPixbuf(w, h) {
    const p = GdkPixbuf.Pixbuf.new(
        GdkPixbuf.Colorspace.RGB, true, 8, w, h);
    p.fill(SRC[0] * 16777216 + SRC[1] * 65536 + SRC[2] * 256 + SRC[3]);
    return p;
}

writeTmp('a.txt');
writeTmp('alpha.JPG');
writeTmp('beta.png');
writeTmp('nested/gamma.jpeg');
writeTmp('.hidden.png');

describe('expandPath', () => {
    it('expands ~ and ~/', () => {
        eq(lib.expandPath('~'), GLib.get_home_dir());
        eq(lib.expandPath('~/x'), GLib.build_filenamev([GLib.get_home_dir(), 'x']));
        eq(lib.expandPath('$HOME/y'), GLib.build_filenamev([GLib.get_home_dir(), 'y']));
        eq(lib.expandPath('/abs/path'), '/abs/path');
        eq(lib.expandPath(''), '');
    });
});

describe('scanFolder', () => {
    it('finds images, skips dotfiles and non-images, sorts', () => {
        const flat = lib.scanFolder(TMP, false);
        eq(flat.length, 2, 'flat count');
        assert(flat[0].endsWith('alpha.JPG') && flat[0].includes('alpha'), flat[0]);
        assert(flat[1].endsWith('beta.png'), flat[1]);
    });
    it('recurses into subfolders', () => {
        const rec = lib.scanFolder(TMP, true);
        eq(rec.length, 3, 'recursive count');
        assert(rec.some(p => p.endsWith('gamma.jpeg')), 'nested found');
        assert(!rec.some(p => p.includes('.hidden')), 'dotfiles skipped');
    });
    it('survives missing folders', () => {
        eq(lib.scanFolder(`${TMP}/does-not-exist`, false).length, 0);
    });
});

describe('validateFolder', () => {
    it('flags empty', () => eq(lib.validateFolder('').valid, false));
    it('flags missing', () => eq(lib.validateFolder(`${TMP}/nope`).valid, false));
    it('accepts folder with images', () => {
        const r = lib.validateFolder(TMP);
        assert(r.valid, String(r.reason));
        eq(r.count, 2);
    });
    it('flags folder without images', () => {
        writeTmp('empty-dir/.keep');
        eq(lib.validateFolder(`${TMP}/empty-dir`).valid, false);
    });
});

describe('colorSchemeDark', () => {
    it('maps prefer-dark to true and prefer-light to false', () => {
        const ui = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        ui.set_enum('color-scheme', 1);
        Gio.Settings.sync();
        assert(lib.colorSchemeDark() === true, 'prefer-dark');
        ui.set_enum('color-scheme', 2);
        Gio.Settings.sync();
        assert(lib.colorSchemeDark() === false, 'prefer-light');
        ui.set_enum('color-scheme', 0);
        Gio.Settings.sync();
    });
});

describe('setWallpaper commit contract', () => {
    it('preview (commit:false) applies without sync; commit:true flushes', () => {
        const bg = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
        const ui = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        ui.set_enum('color-scheme', 0);
        const key = ui.get_enum('color-scheme') === 1 ? 'picture-uri-dark' : 'picture-uri';
        const base = `file://${TMP}/base.png`;
        writeTmp('base.png');

        bg.set_string(key, base);
        const origSync = Gio.Settings.sync;
        let syncCount = 0;
        Gio.Settings.sync = () => {
            syncCount++;
        };
        try {
            bg.set_string(key, base);
            eq(bg.get_string(key), base, 'baseline set');

            assert(lib.setWallpaper(`${TMP}/alpha.JPG`, {commit: false}), 'preview return');
            eq(syncCount, 0, 'preview must not call Gio.Settings.sync()');
            const fresh = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
            eq(fresh.get_string(key).endsWith('alpha.JPG'), true,
                'preview value is visible to a fresh handle');
            eq(fresh.get_string('picture-uri-dark').endsWith('alpha.JPG'), true,
                'preview sets the dark key too (scheme-agnostic)');

            assert(lib.setWallpaper(`${TMP}/beta.png`, {commit: true}), 'commit return');
            eq(syncCount, 1, 'commit must call Gio.Settings.sync() exactly once');
            const afterCommit = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
            eq(afterCommit.get_string(key).endsWith('beta.png'), true, 'value set');
            eq(afterCommit.get_string('picture-uri-dark').endsWith('beta.png'), true,
                'commit sets the dark key too');

            bg.set_string(key, base);
        } finally {
            Gio.Settings.sync = origSync;
        }
    });
});

describe('thumbnail cache', () => {
    const w = 480;
    const h = 320;
    const src = `${TMP}/thumb-src.png`;

    function writeSrc() {
        const [ok, bytes] = solidPixbuf(w, h).save_to_bufferv('png', [], []);
        assert(ok, 'png encode');
        Gio.File.new_for_path(src).replace_contents(
            bytes, null, false,
            Gio.FileCreateFlags.REPLACE_DESTINATION, null);
    }

    it('decodes at most the requested bounds with aspect kept', () => {
        writeSrc();
        const t = lib.loadThumbnail(src, 300, 200);
        assert(t, 'thumb decoded');
        assert(t.get_width() <= 300 && t.get_height() <= 200,
            `bounds ${t.get_width()}x${t.get_height()}`);
        eq([t.get_width(), t.get_height()].includes(300) ||
            [t.get_width(), t.get_height()].includes(200), true, 'touches a bound');
    });

    it('writes a cache entry and reuses it', () => {
        const path = lib.thumbnailCachePath(src, 300, 200);
        assert(path, 'cache path computed');
        const cacheFile = Gio.File.new_for_path(path);
        assert(cacheFile.query_exists(null), 'cache file written');
        const again = lib.loadThumbnail(src, 300, 200);
        assert(again, 'cache read hit');
    });

    it('re-keys when the source file is modified', () => {
        const before = lib.thumbnailCachePath(src, 300, 200);
        const [ok, bytes] = solidPixbuf(96, 96).save_to_bufferv('png', [], []);
        assert(ok, 'png encode');
        Gio.File.new_for_path(src).replace_contents(
            bytes, null, false,
            Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        const after = lib.thumbnailCachePath(src, 300, 200);
        assert(before, 'has before path');
        assert(after, 'has after path');
        eq(before === after, false, 'mtime/size key changed');
        assert(Gio.File.new_for_path(before).query_exists(null), 'old entry intact');
    });

    it('returns null for a missing source', () => {
        eq(lib.loadThumbnail(`${TMP}/nope.png`, 300, 200), null);
    });
});

describe('a missing wallpaper is rejected', () => {
    it('returns false for a nonexistent file', () => {
        eq(lib.setWallpaper(`${TMP}/missing.png`, {commit: false}), false);
        eq(lib.setWallpaper(`${TMP}/missing.png`, {commit: true}), false);
    });
});

describe('framePixbuf', () => {
    const w = 30;
    const h = 20;
    const pad = 6;
    const paper = [240, 240, 236, 255];
    const framed = lib.framePixbuf(solidPixbuf(w, h), pad, paper);

    it('grows by 2*pad each side', () => {
        eq(framed.get_width(), w + 2 * pad, 'width');
        eq(framed.get_height(), h + 2 * pad, 'height');
    });

    it('keeps source pixels centered', () => {
        assert(px(framed, pad + w / 2, pad + h / 2).every((v, i) => v === SRC[i]),
            'center kept');
    });

    it('supports an asymmetric bottom pad', () => {
        const padFramed = lib.framePixbuf(solidPixbuf(10, 10), 3,
            paper, 8);
        eq(padFramed.get_width(), 16, 'width with pad bottom');
        eq(padFramed.get_height(), 10 + 3 + 8, 'height with padded bottom');
        assert(px(padFramed, 1, 12)[3] === 255 &&
            px(padFramed, 1, 12) !== undefined, 'bottom strip present');
    });


    it('paints the paper color on the margin', () => {
        assert(px(framed, 0, 0).every((v, i) => v === paper[i]), 'corner paper');
        assert(px(framed, w + 2 * pad - 1, h + 2 * pad - 1)
            .every((v, i) => v === paper[i]), 'opposite corner paper');
        assert(px(framed, pad + w + 5, pad / 2).every((v, i) => v === paper[i]),
            'left/right margin paper');
    });
});

describe('video content fit', () => {
    it('labels each option the way the picker shows it', () => {
        eq(lib.contentFitLabel(lib.CONTENT_FIT_CONTAIN),
            'Fit inside (letterbox)', 'contain');
        eq(lib.contentFitLabel(lib.CONTENT_FIT_COVER),
            'Fill the screen (crop)', 'cover');
        eq(lib.contentFitLabel(lib.CONTENT_FIT_FILL),
            'Stretch to fill', 'fill');
        eq(lib.contentFitLabel(99), 'Fit inside (letterbox)', 'unknown falls back');
        eq(lib.CONTENT_FIT_NAMES.join(','), 'contain,cover,fill', 'names in order');
        eq(lib.CONTENT_FIT_OFF, lib.CONTENT_FIT_CONTAIN, 'off means contain');
    });
});

describe('video cover fit', () => {
    const same = (a, b) => a.width === b.width && a.height === b.height;

    it('leaves a matching aspect ratio at the monitor size', () => {
        assert(same(lib.coverSize(1920, 1080, 1280, 720), {width: 1280, height: 720}),
            '16:9 into 16:9');
    });

    it('covers a wider monitor without letterboxing', () => {
        // 4:3 video on a 16:9 monitor: width is the limit, so it overflows
        // vertically and the top and bottom are cropped.
        const fit = lib.coverSize(640, 480, 1920, 1080);
        assert(same(fit, {width: 1920, height: 1440}), `got ${fit.width}x${fit.height}`);
    });

    it('covers a taller monitor without letterboxing', () => {
        // 21:9 video on a 16:9 monitor: width is the limit.
        const fit = lib.coverSize(2560, 1080, 1920, 1080);
        assert(same(fit, {width: 2560, height: 1080}), `got ${fit.width}x${fit.height}`);
    });

    it('scales a small video up to the monitor', () => {
        assert(same(lib.coverSize(320, 240, 1280, 720), {width: 1280, height: 960}),
            '4:3 scaled up, cropped left and right');
    });

    it('falls back to the monitor when the video size is unknown', () => {
        assert(same(lib.coverSize(0, 0, 1280, 720), {width: 1280, height: 720}),
            'zero size');
        assert(same(lib.coverSize(-1, 5, 1280, 720), {width: 1280, height: 720}),
            'negative size');
        assert(same(lib.coverSize(640, 480, 0, 0), {width: 0, height: 0}),
            'no monitor size');
    });
});

describe('picker start item', () => {
    const poster = path => path.endsWith('.mp4') ? `${path}.poster` : null;

    it('opens on a plain wallpaper by exact path', () => {
        eq(lib.findCurrentIndex(['/a.png', '/b.mp4', '/c.png'], '/c.png', poster),
            2, 'third entry');
    });

    it('opens on a video by its poster', () => {
        eq(lib.findCurrentIndex(['/a.png', '/b.mp4', '/c.png'], '/b.mp4.poster',
            poster), 1, 'video matched through its poster');
    });

    it('falls back to the first entry when nothing matches', () => {
        eq(lib.findCurrentIndex(['/a.png', '/b.png'], '/other.png', poster),
            -1, 'no match');
        eq(lib.findCurrentIndex([], '/a.png', poster), -1, 'empty list');
    });

    it('copes with a missing current wallpaper or no video helper', () => {
        eq(lib.findCurrentIndex(['/a.png'], null, poster), -1, 'no current');
        eq(lib.findCurrentIndex(['/a.png', '/b.mp4'], '/b.mp4.poster', null),
            -1, 'no helper given');
        eq(lib.findCurrentIndex(['/a.png', '/b.mp4'], '/b.mp4.poster',
            () => null), -1, 'helper finds nothing');
        eq(lib.findCurrentIndex(null, '/a.png', poster), -1, 'no list');
    });

    it('prefers an exact match over a poster match', () => {
        // A poster path that also happens to be a listed file must not win.
        const paths = ['/a.png', '/b.mp4.poster'];
        eq(lib.findCurrentIndex(paths, '/b.mp4.poster',
            () => '/a.png'), 1, 'exact match wins');
    });
});

describe('video gating', () => {
    const clip = writeTmp('clip.mp4');

    it('caps the frame rate without ever speeding a video up', () => {
        const us = fps => 1000000 / fps;
        // Off: the file's own rate is kept, with a hard 120fps ceiling.
        eq(lib.VIDEO_FPS_CAP_OFF, 0, 'off is zero');
        eq(lib.maxVideoFps(0), lib.VIDEO_FPS_HARD_LIMIT, 'off means the limit');
        eq(lib.maxVideoFps(-5), lib.VIDEO_FPS_HARD_LIMIT, 'negative means the limit');
        eq(lib.maxVideoFps(24), 24, 'cap honoured');
        eq(lib.maxVideoFps(500), lib.VIDEO_FPS_HARD_LIMIT, 'capped at the limit');
        eq(lib.effectiveIntervalUs(us(30), 0), us(30), '30fps untouched');
        eq(lib.effectiveIntervalUs(us(60), 0), us(60), '60fps untouched');
        eq(lib.effectiveIntervalUs(us(60), 30), us(30), '60fps capped to 30');
        eq(lib.effectiveIntervalUs(us(24), 60), us(24), 'a cap above the file is ignored');
        eq(lib.effectiveIntervalUs(us(240), 0), us(120), '240fps held to the limit');
        eq(lib.effectiveIntervalUs(us(240), 500), us(120), 'a huge cap still limited');
        // An unknown rate falls back to something modest instead of running flat out.
        eq(lib.effectiveIntervalUs(0, 0), us(lib.VIDEO_FPS_FALLBACK), 'unknown rate');
        eq(lib.effectiveIntervalUs(0, 60), us(lib.VIDEO_FPS_FALLBACK),
            'unknown rate is not sped up by a cap');
        eq(lib.effectiveIntervalUs(0, 24), us(24), 'unknown rate obeys a low cap');
        eq(lib.effectiveIntervalUs(-1, 0), us(lib.VIDEO_FPS_FALLBACK), 'negative');
    });

    it('reports GStreamer usable only with the pipeline elements and a decoder',
        () => {
            eq(lib.GST_REQUIRED_ELEMENTS.includes('playbin'), true,
                'playbin required');
            eq(lib.GST_DECODER_CANDIDATES.length > 0, true,
                'decoder candidates listed');
            const base = [...lib.GST_REQUIRED_ELEMENTS];
            assert(lib.gstLooksUsable([...base, 'avdec_h264']),
                'complete with a software decoder');
            assert(lib.gstLooksUsable([...base, 'vaapih264dec']),
                'complete with a hardware decoder');
            assert(!lib.gstLooksUsable(base), 'no decoder at all');
            assert(!lib.gstLooksUsable(['playbin', 'avdec_h264']),
                'missing pipeline elements');
            assert(!lib.gstLooksUsable([]), 'nothing found');
            assert(!lib.gstLooksUsable(null), 'null');
        });

    it('parses the GStreamer version string', () => {
        eq(lib.parseGstVersion('GStreamer 1.28.2'), '1.28.2', 'full');
        eq(lib.parseGstVersion('1.24'), '1.24.0', 'short');
        eq(lib.parseGstVersion('1.28'), '1.28.0', 'two parts');
        eq(lib.parseGstVersion('other'), null, 'unrelated');
        eq(lib.parseGstVersion(null), null, 'null');
    });

    it('enables video only when the switch is on and GStreamer is ready', () => {
        assert(lib.VIDEO_EXTENSIONS.includes('mp4'), 'mp4 listed');
        eq(lib.GST_STATE_UNKNOWN, 'unknown', 'unknown state');
        eq(lib.GST_STATE_MISSING, 'missing', 'missing state');
        eq(lib.GST_STATE_READY, 'ready', 'ready state');
        assert(lib.videoStateFor(true, lib.GST_STATE_READY), 'ready');
        assert(!lib.videoStateFor(false, lib.GST_STATE_READY), 'switch off');
        assert(!lib.videoStateFor(true, lib.GST_STATE_MISSING), 'missing');
        assert(!lib.videoStateFor(true, lib.GST_STATE_UNKNOWN), 'unknown');
    });

    it('recognises video paths by their last extension', () => {
        assert(lib.isVideoPath('/x/a.mp4'), 'mp4');
        assert(lib.isVideoPath('/x/a.MKV'), 'uppercase');
        assert(!lib.isVideoPath('/x/a.mp4.png'), 'png wins');
        assert(!lib.isVideoPath('/x/a.png'), 'png');
        assert(!lib.isVideoPath('/x/noext'), 'none');
        assert(!lib.isVideoPath(null), 'null');
    });

    it('hides video files from the scan unless video is enabled', () => {
        assert(!lib.scanFolder(TMP, false).includes(clip.get_path()),
            'hidden by default');
        assert(lib.scanFolder(TMP, false, {video: true})
            .includes(clip.get_path()), 'listed when enabled');
    });
});

describe('shearPixbuf geometry', () => {
    const w = 40;
    const h = 30;
    const shiftMax = Math.max(1, Math.round(0.12 * h));
    const out = lib.shearPixbuf(solidPixbuf(w, h), 0.12, BORDER);
    const outW = out.get_width();

    it('width grows by 2*shiftMax, height unchanged', () => {
        eq(outW, w + 2 * shiftMax, 'width');
        eq(out.get_height(), h, 'height');
    });

    it('keeps source pixels along the shifted rows', () => {
        for (const y of [3, 10, 18, h - 5]) {
            const x0 = Math.round(outW / 2 - w / 2 + 0.12 * (y - h / 2));
            assert(px(out, x0 + 2, y).every((v, i) => v === SRC[i]), `row ${y} inner pixel`);
        }
    });

    it('draws the border along both slanted edges', () => {
        for (const y of [7, 15, h - 8]) {
            const x0r = Math.round(outW / 2 - w / 2 + 0.12 * (y - h / 2));
            let left = false;
            let right = false;
            for (let x = x0r - 3; x <= x0r - 1; x++) {
                const p = px(out, x, y);
                if (p[3] > 0 && p[0] >= BORDER[0] - 6 && p[0] <= BORDER[0] + 6)
                    left = true;
            }
            for (let x = x0r + w; x <= x0r + w + 2; x++) {
                const p = px(out, x, y);
                if (p[3] > 0 && p[0] >= BORDER[0] - 6 && p[0] <= BORDER[0] + 6)
                    right = true;
            }
            assert(left, `left edge y=${y} blended accent`);
            assert(right, `right edge y=${y} blended accent`);
        }
    });

    it('fills the margins transparent (no garbage/black corners)', () => {
        // The margin further out than the 2px band stays fully transparent.
        const ym = Math.round(h / 2);
        eq(px(out, 0, ym)[3], 0, 'far left margin alpha');
        eq(px(out, outW - 1, ym)[3], 0, 'far right margin alpha');
    });

    it('draws a crisp opaque border with no dark pixels', () => {
        const lx = y => outW / 2 - w / 2 + 0.12 * (y - h / 2);
        let seen = false;
        for (let y = 0; y < h && !seen; y++) {
            for (let x = 0; x < Math.round(lx(y)); x++) {
                const p = px(out, x, y);
                if (p[3] === 0)
                    continue;
                eq(p[0], BORDER[0], 'red exact');
                eq(p[1], BORDER[1], 'green exact');
                eq(p[2], BORDER[2], 'blue exact');
                eq(p[3], 255, 'opaque');
                seen = true;
                break;
            }
        }
        assert(seen, 'found a border pixel');
        for (let y = 0; y < h; y += 5) {
            for (let x = 0; x < outW; x += 7) {
                const p = px(out, x, y);
                if (p[3] > 0)
                    assert(sum(p.slice(0, 3)) > 60, `no black pixel at ${x},${y}`);
            }
        }
    });

    it('keeps the border band continuous through the corners', () => {
        const lx = y => outW / 2 - w / 2 + 0.12 * (y - h / 2);
        for (let y = 0; y < h; y++) {
            const x0r = Math.round(lx(y));
            if (px(out, x0r - 1, y)[3] === 0)
                assert(false, `left band gap at row ${y}`);
        }
        for (const x of [0, Math.round(w / 2), w - 1]) {
            const p = px(out, Math.round(lx(0)) + x, 0);
            assert(p[3] > 0, `top band gap at column ${x}`);
            const q = px(out, Math.round(lx(h - 1)) + x, h - 1);
            assert(q[3] > 0, `bottom band gap at column ${x}`);
        }
    });

    it('leaves the wallpaper interior sharp', () => {
        const x0m = Math.round(outW / 2 - w / 2);
        assert(px(out, x0m + 2, 15).every((v, i) => v === SRC[i]),
            'interior wallpaper sharp');
    });

    it('leaves the surrounding area transparent without a border', () => {
        const plain = lib.shearPixbuf(solidPixbuf(w, h), 0.12);
        const x0 = Math.round(plain.get_width() / 2 - w / 2);
        eq(px(plain, 0, h / 2)[3], 0, 'left margin alpha');
        eq(px(plain, plain.get_width() - 1, h / 2)[3], 0, 'right margin alpha');
        assert(px(plain, x0 + w / 2, h / 2).every((v, i) => v === SRC[i]), 'center kept');
    });
});
