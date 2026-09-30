import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GdkPixbuf from 'gi://GdkPixbuf';

export const IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'svg', 'avif'];

const LOG_FILE = `${GLib.get_home_dir()}/.local/var/log/Wallpapi.log`;
const LOG_LIMIT = 65536;

export function expandPath(path) {
    if (!path)
        return '';
    if (path === '~')
        return GLib.get_home_dir();
    if (path.startsWith('~/'))
        return GLib.build_filenamev([GLib.get_home_dir(), path.slice(2)]);
    const homeVar = '$HOME';
    if (path === homeVar)
        return GLib.get_home_dir();
    if (path.startsWith(`${homeVar}/`))
        return GLib.build_filenamev([GLib.get_home_dir(), path.slice(homeVar.length + 1)]);
    return path;
}

export function colorSchemeDark() {
    try {
        const settings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        return settings.get_enum('color-scheme') === 1;
    } catch (unused) {
        return false;
    }
}

// Where the picker should open.
//
// A video wallpaper sets picture-uri to the poster image, because the video
// itself is drawn by a clone over the background, so the current wallpaper is
// rarely one of the listed files. For videos the poster is what identifies the
// entry, so posterPathFor is used to map it back.
//
// posterPathFor returns null for anything that is not a video, and may be
// omitted entirely.
export function findCurrentIndex(paths, current, posterPathFor) {
    if (!current || !Array.isArray(paths))
        return -1;
    const direct = paths.indexOf(current);
    if (direct >= 0)
        return direct;
    if (!posterPathFor)
        return -1;
    for (let index = 0; index < paths.length; index++) {
        if (posterPathFor(paths[index]) === current)
            return index;
    }
    return -1;
}

export function currentWallpaperPath() {
    try {
        const settings = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
        const key = colorSchemeDark() ? 'picture-uri-dark' : 'picture-uri';
        const uri = settings.get_string(key);
        let path = uri;
        if (path.startsWith('file://'))
            path = decodeURIComponent(path.slice('file://'.length));
        const file = Gio.File.new_for_path(path);
        return file.query_exists(null) ? path : null;
    } catch (unused) {
        return null;
    }
}

export function scanFolder(folder, recursive, opts = {}) {
    const paths = [];
    const stack = [expandPath(folder)];
    const visited = new Set();

    while (stack.length > 0) {
        const dir = stack.pop();
        const file = Gio.File.new_for_path(dir);
        let enumerator;
        try {
            enumerator = file.enumerate_children(
                'standard::name,standard::type',
                Gio.FileQueryInfoFlags.NONE, null);
        } catch (unused) {
            continue;
        }

        let info;
        while ((info = enumerator.next_file(null)) !== null) {
            const name = info.get_name();
            if (name.startsWith('.'))
                continue;

            if (info.get_file_type() === Gio.FileType.DIRECTORY) {
                if (recursive) {
                    const sub = GLib.build_filenamev([dir, name]);
                    if (!visited.has(sub))
                        stack.push(sub);
                }
                continue;
            }

            if (info.get_file_type() !== Gio.FileType.REGULAR &&
                info.get_file_type() !== Gio.FileType.SYMBOLIC_LINK)
                continue;

            const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
            const isImage = IMAGE_EXTENSIONS.includes(ext);
            const isVideo = !!opts.video && VIDEO_EXTENSIONS.includes(ext);
            if (isImage || isVideo)
                paths.push(GLib.build_filenamev([dir, name]));
        }
        visited.add(dir);
    }

    paths.sort((a, b) => a.localeCompare(b));
    return paths;
}

export function validateFolder(folder) {
    if (!folder || !folder.trim())
        return {valid: false, count: 0, reason: 'empty'};

    const expanded = expandPath(folder.trim());
    const file = Gio.File.new_for_path(expanded);
    if (!file.query_exists(null))
        return {valid: false, count: 0, reason: 'not-found'};
    const info = file.query_info(
        'standard::type', Gio.FileQueryInfoFlags.NONE, null);
    if (!info || info.get_file_type() !== Gio.FileType.DIRECTORY)
        return {valid: false, count: 0, reason: 'not-found'};

    const count = scanFolder(expanded, false).length;
    if (count === 0)
        return {valid: false, count: 0, reason: 'no-images'};
    return {valid: true, count, reason: 'ok'};
}

function thumbnailCacheDir() {
    const override = GLib.getenv('WALLPAPI_CACHE');
    if (override)
        return override;
    return GLib.build_filenamev(
        [GLib.get_user_cache_dir(), 'wallpapi', 'thumbnails']);
}

export function thumbnailCachePath(srcPath, maxW, maxH) {
    try {
        const file = Gio.File.new_for_path(srcPath);
        const info = file.query_info('standard::size,time::modified',
            Gio.FileQueryInfoFlags.NONE, null);
        if (!info)
            return null;
        const size = info.get_size();
        const t = info.get_modification_time();
        const key = `${srcPath}|${t.tv_sec}-${t.tv_usec}|${size}|${maxW}x${maxH}`;
        let hash = 0x811c9dc5;
        for (let i = 0; i < key.length; i++) {
            hash ^= key.charCodeAt(i);
            hash = Math.imul(hash, 0x01000193);
        }
        const digest = (hash >>> 0).toString(16).padStart(8, '0');
        return GLib.build_filenamev([
            thumbnailCacheDir(), `${digest}.img`,
        ]);
    } catch (unused) {
        return null;
    }
}

export function loadThumbnail(srcPath, maxW, maxH) {
    const wanted = thumbnailCachePath(srcPath, maxW, maxH);
    if (wanted) {
        try {
            if (Gio.File.new_for_path(wanted).query_exists(null)) {
                const hit = GdkPixbuf.Pixbuf.new_from_file(wanted);
                if (hit)
                    return hit;
            }
        } catch (unused) {
        }
    }

    try {
        const pixbuf = GdkPixbuf.Pixbuf.new_from_file_at_scale(
            srcPath, maxW, maxH, true);
        if (!pixbuf)
            return null;
        try {
            if (wanted) {
                GLib.mkdir_with_parents(
                    GLib.path_get_dirname(wanted), 0o755);
                const [ok, data] = pixbuf.get_has_alpha()
                    ? pixbuf.save_to_bufferv('png', [], [])
                    : pixbuf.save_to_bufferv('jpeg', ['quality'], ['88']);
                if (ok)
                    GLib.file_set_contents(wanted, data);
            }
        } catch (unused) {
        }
        return pixbuf;
    } catch (e) {
        logError(e);
        return null;
    }
}

export function framePixbuf(source, pad, color, padBottom = null) {
    const bottom = padBottom ?? pad;
    const w = source.get_width();
    const h = source.get_height();
    const outW = w + pad * 2;
    const outH = h + pad + bottom;
    const [r, g, b, a] = color;
    const rgb = r * 16777216 + g * 65536 + b * 256 + (a & 0xff);
    const dest = GdkPixbuf.Pixbuf.new(
        GdkPixbuf.Colorspace.RGB, true, 8, outW, outH);
    dest.fill(rgb);
    source.copy_area(0, 0, w, h, dest, pad, pad);
    return dest;
}

export function setWallpaper(path, opts = {}) {
    if (!Gio.File.new_for_path(path).query_exists(null))
        return false;

    const {commit = true} = opts;
    const uri = `file://${path}`;
    const bg = new Gio.Settings({schema_id: 'org.gnome.desktop.background'});
    try {
        for (const key of ['picture-uri', 'picture-uri-dark']) {
            if (bg.is_writable(key))
                bg.set_string(key, uri);
        }
        if (commit)
            Gio.Settings.sync();
        return true;
    } catch (e) {
        logError(e);
        return false;
    }
}

export const VIDEO_EXTENSIONS = [
    'mp4', 'mkv', 'webm', 'mov',
    'm4v', 'avi', 'ogv', 'wmv', 'flv',
];

export const GST_STATE_UNKNOWN = 'unknown';
export const GST_STATE_MISSING = 'missing';
export const GST_STATE_READY = 'ready';

// Decoding needs GStreamer with playbin and a software video decoder, so video
// wallpapers work without any external player being installed.
export const GST_REQUIRED_ELEMENTS = [
    'playbin', 'uridecodebin', 'videoconvert', 'appsink',
];
// Probed one by one, because the GStreamer registry cannot be listed over GI.
export const GST_DECODER_CANDIDATES = [
    'avdec_h264', 'avdec_h265', 'avdec_vp9', 'avdec_vp8', 'avdec_mpeg4',
    'avdec_mpeg2video', 'av1dec', 'vp8dec', 'vp9dec', 'openh264dec',
    'vaapih264dec', 'vaapih265dec', 'vaapivp9dec',
];

export function parseGstVersion(text) {
    const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(String(text ?? ''));
    if (!match)
        return null;
    return `${match[1]}.${match[2]}.${match[3] ?? '0'}`;
}

export function gstLooksUsable(foundElements) {
    const found = new Set(foundElements ?? []);
    if (!GST_REQUIRED_ELEMENTS.every(element => found.has(element)))
        return false;
    return GST_DECODER_CANDIDATES.some(element => found.has(element));
}

export function videoStateFor(enabled, gstState) {
    return !!enabled && gstState === GST_STATE_READY;
}

// Frame pacing. Every decoded frame is uploaded as a whole new texture, so a
// 4K 60fps wallpaper costs real CPU; the cap lets that be bounded. The cap only
// ever slows a video down, never speeds it up.
export const VIDEO_FPS_CAP_OFF = 0;
export const VIDEO_FPS_FALLBACK = 30;
export const VIDEO_FPS_HARD_LIMIT = 120;

export function maxVideoFps(capFps) {
    if (!(capFps > 0))
        return VIDEO_FPS_HARD_LIMIT;
    return Math.min(capFps, VIDEO_FPS_HARD_LIMIT);
}

export function effectiveIntervalUs(fileIntervalUs, capFps) {
    // An unknown frame rate is treated as modest rather than running flat out.
    const base = fileIntervalUs > 0 ? fileIntervalUs
        : 1000000 / VIDEO_FPS_FALLBACK;
    const limit = 1000000 / maxVideoFps(capFps);
    return Math.max(base, limit);
}

// Fit a video into a monitor, keeping its aspect ratio and covering the whole
// area the way a wallpaper does. Anything that hangs over the edges is meant to
// be cropped, and the result is centred by the caller.
//
// A Clutter.Clone scales whatever it mirrors to fill its own allocation, so the
// size returned here is what makes the video cover the screen instead of
// coming out at the video's own size.
export function coverSize(sourceWidth, sourceHeight, targetWidth, targetHeight) {
    if (!(targetWidth > 0) || !(targetHeight > 0))
        return {width: 0, height: 0};
    if (!(sourceWidth > 0) || !(sourceHeight > 0))
        return {width: targetWidth, height: targetHeight};
    const scale = Math.max(targetWidth / sourceWidth, targetHeight / sourceHeight);
    return {
        width: Math.round(sourceWidth * scale),
        height: Math.round(sourceHeight * scale),
    };
}

// How the video is fitted inside the renderer window, which is always the size
// of the monitor. A Clutter.Clone reports the source's paint volume as its own,
// so the clone must stay the same size as the window and all fitting happens in
// the widget instead.
//
// CONTAIN keeps the whole video and leaves bars, COVER fills the screen and
// crops, FILL stretches. Hanabi defaults to CONTAIN.
export const CONTENT_FIT_CONTAIN = 0;
export const CONTENT_FIT_COVER = 1;
export const CONTENT_FIT_FILL = 2;
export const CONTENT_FIT_OFF = 0;
export const CONTENT_FIT_NAMES = ['contain', 'cover', 'fill'];

export function contentFitLabel(value) {
    if (value === CONTENT_FIT_COVER)
        return 'Fill the screen (crop)';
    if (value === CONTENT_FIT_FILL)
        return 'Stretch to fill';
    return 'Fit inside (letterbox)';
}

export function isVideoPath(path) {
    const name = String(path ?? '');
    if (!name.includes('.'))
        return false;
    return VIDEO_EXTENSIONS.includes(name.split('.').pop().toLowerCase());
}

export function logError(e) {
    const message = e?.stack ?? String(e);
    try {
        const file = Gio.File.new_for_path(LOG_FILE);
        try {
            const size = file.query_info('standard::size', Gio.FileQueryInfoFlags.NONE, null).get_size();
            if (size > LOG_LIMIT)
                file.replace(null, false, Gio.FileCreateFlags.NONE, null).close(null);
        } catch (unused) {
        }

        let stream;
        if (file.query_exists(null))
            stream = file.append_to(Gio.FileCreateFlags.NONE, null);
        else
            stream = file.replace(null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null);

        const timestamp = new Date().toISOString();
        const bytes = new TextEncoder().encode(`[${timestamp}] Wallpapi: ${message}\n`);
        stream.write_all(bytes, null);
        stream.close(null);
    } catch (unused) {
    }
    console.warn(`Wallpapi: ${message}`);
}

export function shearPixbuf(source, skew, border = null) {
    const w = source.get_width();
    const h = source.get_height();
    const shiftMax = Math.max(1, Math.round(Math.abs(skew) * h));
    const outW = w + shiftMax * 2;
    const dest = GdkPixbuf.Pixbuf.new(
        GdkPixbuf.Colorspace.RGB, true, 8, outW, h);
    // Zero the shear margins: they are never covered by the row copies, and
    // uninitialised memory shows up as black pixels around the cards.
    dest.fill(0);

    const cx = outW / 2;
    const x0 = y => Math.round(cx - w / 2 + skew * (y - h / 2));

    for (let y = 0; y < h; y++)
        source.copy_area(0, y, w, 1, dest, x0(y), y);


    if (border !== null) {
        const [br, bg, bb, ba] = border;
        const rgb = br * 16777216 + bg * 65536 + bb * 256 + (ba & 0xff);
        const dot = GdkPixbuf.Pixbuf.new(
            GdkPixbuf.Colorspace.RGB, true, 8, 1, 1);
        dot.fill(rgb);
        for (let y = 0; y < h; y++) {
            const xl = x0(y) - 1;
            const xr = x0(y) + w;
            if (xl >= 0)
                dot.copy_area(0, 0, 1, 1, dest, xl, y);
            if (xr < outW)
                dot.copy_area(0, 0, 1, 1, dest, xr, y);
        }
        const horiz = GdkPixbuf.Pixbuf.new(
            GdkPixbuf.Colorspace.RGB, true, 8, w + 2, 2);
        horiz.fill(rgb);
        horiz.copy_area(0, 0, w + 2, 2, dest, x0(0) - 1, 0);
        horiz.copy_area(0, 0, w + 2, 2, dest, x0(h - 1) - 1, h - 2);
    }
    return dest;
}
