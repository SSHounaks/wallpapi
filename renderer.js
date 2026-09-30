// Standalone wallpaper renderer.
//
// Decodes a video with GStreamer and paints each decoded frame into a GTK4
// window. The window is an ordinary toplevel that the extension finds by its
// title, hides from the shell, and mirrors into the desktop background with a
// Clutter.Clone. Running in its own process keeps all decoding off the shell's
// main loop.
//
// This is our own implementation, written to the same idea as the Hanabi
// renderer (a separate GStreamer/GTK4 process whose window the shell clones),
// deliberately not copied from it.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Gst from 'gi://Gst';
import App from 'gi://GstApp';
import System from 'system';
import Gtk from 'gi://Gtk?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import GdkPixbuf from 'gi://GdkPixbuf';

import * as lib from './lib.js';

const APPLICATION_ID = 'io.github.shalnark.wallpapi.Renderer';
const STATE_PREFIX = '@io.github.shalnark.wallpapi.Renderer!';
// How often we look for a frame that is due. Polling is cheap; the buffer
// timestamps decide what is actually shown, so this only has to be finer than
// the fastest frame rate we care about.
const FRAME_INTERVAL_MS = 4;
// Used only when a file carries no usable timestamps: 30fps.

Gst.init(null);

function log(message) {
    printerr(`wallpapi-renderer: ${message}`);
}

// ---------------------------------------------------------------- poster mode
// Decodes a single frame and writes it as a PNG, for the file picker. Runs as
// a short-lived subprocess so the extension never blocks on decoding.
function writePoster(input, output) {
    const pipeline = Gst.ElementFactory.make('playbin', 'playbin');
    if (!pipeline)
        throw new Error('playbin is unavailable');
    pipeline.set_property('uri', GLib.filename_to_uri(input, null));
    pipeline.set_property('volume', 0.0);

    const appsink = new App.AppSink();
    appsink.set_property('emit-signals', false);
    appsink.set_property('max-buffers', 1);
    appsink.set_property('drop', true);
    appsink.set_property('sync', false);
    pipeline.set_property('video-sink', appsink);

    const loop = GLib.MainLoop.new(null, false);
    const bus = pipeline.get_bus();
    bus.add_signal_watch();
    let sample = null;
    let finished = false;

    const finish = success => {
        if (finished)
            return;
        finished = true;
        loop.quit();
        pipeline.set_state(Gst.State.NULL);
        System.exit(success ? 0 : 1);
    };

    bus.connect('message', (_bus, message) => {
        if (message.type === Gst.MessageType.ERROR) {
            const [error] = message.parse_error();
            log(`poster decode failed: ${error.message}`);
            finish(false);
        } else if (message.type === Gst.MessageType.EOS) {
            if (sample)
                finish(true);
            else
                finish(false);
        }
    });

    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 40, () => {
        const pulled = appsink.emit('pull-sample');
        if (pulled && !sample) {
            sample = pulled;
            try {
                saveSample(sample, output);
                finish(true);
            } catch (e) {
                log(`poster write failed: ${e.message}`);
                finish(false);
            }
            return GLib.SOURCE_REMOVE;
        }
        return GLib.SOURCE_CONTINUE;
    });

    GLib.timeout_add(GLib.PRIORITY_DEFAULT, 20000, () => {
        finish(!!sample);
        return GLib.SOURCE_REMOVE;
    });

    pipeline.set_state(Gst.State.PLAYING);
    loop.run();
}

// Build a pixbuf from one decoded frame and save it, so the file picker has a
// real image file to show.
function saveSample(sample, output) {
    const structure = sample.get_caps().get_structure(0);
    const width = structure.get_value('width');
    const height = structure.get_value('height');
    const bgra = sample.get_buffer().extract_dup(0, sample.get_buffer().get_size());

    const pixbuf = GdkPixbuf.Pixbuf.new(GdkPixbuf.Colorspace.RGB, true, 8,
        width, height);
    const rgba = new Uint8Array(pixbuf.get_pixels());
    for (let i = 0; i < width * height; i++) {
        const source = i * 4;
        const target = i * 4;
        rgba[target] = bgra[source + 2];
        rgba[target + 1] = bgra[source + 1];
        rgba[target + 2] = bgra[source];
        rgba[target + 3] = bgra[source + 3];
    }
    pixbuf.savev(output, 'png', [], []);
}

// ------------------------------------------------------------- window mode
class Renderer {
    constructor(file, maxFps, contentFit, token) {
        this._token = token ?? '';
        this._file = file;
        this._maxFps = maxFps;
        this._contentFit = contentFit;
        this._frameId = 0;
        this._width = 0;
        this._height = 0;
        this._texture = null;
        this._pending = null;
        this._startPts = -1;
        this._lastPts = -1;
        this._lastShow = 0;
        // Assume 30fps until the file's own spacing has been measured.
        this._maxFps = maxFps;
        this._fileFps = 0;
        this._interval = 0;
        this._setInterval(0);
        this._nextDue = 0;
        this._dropped = 0;
        this._rateKnown = false;
        this._announced = false;
        this._windowWidth = 0;
        this._windowHeight = 0;
        this._videoWidth = 0;
        this._videoHeight = 0;
        this._monitorWidth = 1920;
        this._monitorHeight = 1080;
        this._announcedSize = null;
        this._announcedFrames = 0;
        this._sizeKey = '';
        this._minDelta = 0;
        this._startTime = 0;
        this._window = null;
        this._app = null;
    }

    run() {
        this._app = new Gtk.Application({
            application_id: APPLICATION_ID,
            flags: Gio.ApplicationFlags.NON_UNIQUE,
        });
        this._app.connect('activate', () => this._onActivate());
        this._app.run([]);
    }

    _onActivate() {
        const window = new Gtk.ApplicationWindow({
            application: this._app,
            decorated: false,
            resizable: false,
            title: `${STATE_PREFIX}${this._stateJson()}|0`,
        });
        this._window = window;

        const picture = new Gtk.Picture({
            can_shrink: false,
            hexpand: true,
            vexpand: true,
        });
        // The window is the size of the monitor, so the video is fitted inside
        // it here rather than by scaling the clone.
        picture.set_content_fit(this._contentFit);
        window.set_child(picture);
        this._picture = picture;

        // The extension looks for this window; make sure it is mapped and
        // full-monitor so the clone gets a full resolution texture.
        window.set_default_size(1920, 1080);
        // Not presented yet: presenting an empty window only to hide it again
        // means Mutter maps it, the shell minimizes it, and the frame clock
        // races the minimize. Holding it back until a frame exists means it maps
        // with content already in it, and the shell's minimize lands after the
        // first paint. The same reason Hanabi minimizes on 'shown'.
        this._presented = false;

        this._buildPipeline();
    }

    // The token identifies this particular renderer. Window pids cannot be
    // relied on, and the title has to carry it from the moment the window is
    // mapped so the shell can find the right one while an older renderer is
    // still shutting down.
    _stateJson() {
        const state = {keepMinimized: true};
        if (this._token)
            state.token = this._token;
        if (this._windowWidth > 0 && this._windowHeight > 0) {
            state.width = this._windowWidth;
            state.height = this._windowHeight;
            state.videoWidth = this._videoWidth;
            state.videoHeight = this._videoHeight;
        }
        return JSON.stringify(state);
    }

    _readMonitor() {
        try {
            const display = this._window.get_display() ??
                Gdk.Display.get_default();
            const monitor = this._window.get_surface()?.get_monitor() ??
                display.get_monitor(0);
            if (!monitor)
                return;
            const geometry = monitor.get_geometry();
            if (geometry.width > 0 && geometry.height > 0) {
                this._monitorWidth = geometry.width;
                this._monitorHeight = geometry.height;
            }
        } catch (unused) {
        }
    }

    _buildPipeline() {
        const pipeline = Gst.ElementFactory.make('playbin', 'playbin');
        this._pipeline = pipeline;
        if (!pipeline) {
            log('playbin is unavailable, cannot play');
            System.exit(2);
            return;
        }
        pipeline.set_property('uri', GLib.filename_to_uri(this._file, null));
        pipeline.set_property('volume', 0.0);

        const appsink = new App.AppSink();
        appsink.set_property('emit-signals', false);
        // A real time sink stops delivering once the window is minimized, which
        // is exactly when we need frames, so the pipeline is left free running
        // and the pacing is done by hand in _onFrame.
        appsink.set_property('sync', false);
        // Not leaky: once this many frames are queued the pipeline is held back
        // instead of dropping frames. Dropping would make the picture jump
        // several frames at a time and look like it is playing too fast.
        appsink.set_property('max-buffers', 30);
        appsink.set_property('drop', false);
        appsink.set_property('caps',
            Gst.Caps.from_string('video/x-raw,format=BGRA'));
        pipeline.set_property('video-sink', appsink);
        this._appsink = appsink;

        // Loop forever, and keep going when the end of the file is reached.
        pipeline.set_state(Gst.State.PLAYING);
        this._busId = pipeline.get_bus().add_signal_watch();
        pipeline.get_bus().connect('message', (_bus, message) => {
            if (message.type === Gst.MessageType.EOS) {
                // Restart from the beginning so the wallpaper loops.
                pipeline.seek_simple(Gst.Format.TIME, Gst.SeekFlags.FLUSH, 0);
            } else if (message.type === Gst.MessageType.ERROR) {
                const [error] = message.parse_error();
                log(`playback failed: ${error.message}`);
                System.exit(3);
            }
        });

        this._frameId = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            FRAME_INTERVAL_MS, () => this._onFrame());
    }

    // Decoding runs as fast as it can, so what gets shown has to be paced or a
    // 10fps clip plays at whatever rate this loop manages. Frame timestamps
    // cannot be compared against the wall clock here, because the free running
    // pipeline is already far ahead of real time and would never catch up, so
    // the spacing between timestamps is measured and used as a rate limit.
    // The caps carry the frame rate, which is exact. Depending on the binding
    // GstFraction can arrive as a plain number, an [num, den] pair or a struct,
    // so all three are handled.
    _rateOf(structure) {
        if (!structure.has_field('framerate'))
            return 0;
        const value = structure.get_value('framerate');
        if (typeof value === 'number')
            return value > 0 ? value : 0;
        if (Array.isArray(value))
            return value[0] > 0 ? value[0] / value[1] : 0;
        if (value && value.numerator > 0)
            return value.numerator / value.denominator;
        return 0;
    }

    // Every interval goes through the cap, whichever way it was measured, so a
    // limit can never be quietly overridden.
    _setInterval(measuredUs) {
        this._interval = lib.effectiveIntervalUs(measuredUs, this._maxFps);
    }

    _learnRate(sample) {
        if (this._rateKnown)
            return;
        let rate = 0;
        try {
            rate = this._rateOf(sample.get_caps().get_structure(0));
        } catch (unused) {
        }
        if (rate > 0) {
            this._setInterval(1000000 / rate);
            this._rateKnown = true;
            this._fileFps = rate;
            const shown = 1000000 / this._interval;
            const capped = shown < rate - 0.5
                ? `, capped to ${shown.toFixed(0)}fps`
                : '';
            log(`frame rate ${rate.toFixed(2)}fps${capped} ` +
                `(every ${Math.round(this._interval)}us)`);
        }
    }

    // Fallback for files that do not declare a frame rate: the smallest gap
    // seen between timestamps is the real one, since dropped frames only ever
    // make gaps bigger.
    _learn(pts) {
        if (pts < 0 || this._rateKnown)
            return;
        if (this._lastPts >= 0 && pts > this._lastPts) {
            const delta = (pts - this._lastPts) / 1000;
            if (delta >= 1000 && delta <= 500000 &&
                (this._minDelta === 0 || delta < this._minDelta))
                this._minDelta = delta;
            if (this._minDelta > 0)
                this._setInterval(this._minDelta);
        }
        this._lastPts = pts;
    }

    // Schedule from the previous deadline rather than from the time we
    // actually drew, otherwise the cost of uploading a frame is added to every
    // interval and the video slowly falls behind its own frame rate.
    _schedule(now) {
        this._nextDue += this._interval;
        if (this._nextDue <= now)
            this._nextDue = now + this._interval;
    }

    _onFrame() {
        const now = GLib.get_monotonic_time();

        // Only fetch a new frame when the held one has been shown. Pulling
        // while one is already held would overwrite it, which throws away most
        // of the video and makes the motion look like it is playing too fast.
        if (!this._pending) {
            const sample = this._appsink?.emit('pull-sample');
            if (!sample)
                return GLib.SOURCE_CONTINUE;
            this._learnRate(sample);
            this._learn(this._ptsOf(sample));
            this._pending = sample;
        }

        if (now >= this._nextDue) {
            this._show(this._pending);
            this._pending = null;
            this._schedule(now);
        }
        return GLib.SOURCE_CONTINUE;
    }

    // Gst.CLOCK_TIME_NONE is 2^64-1, which cannot survive as a JS number, so
    // anything absurd is treated as "no timestamp".
    _ptsOf(sample) {
        const pts = sample.get_buffer().pts;
        if (typeof pts !== 'number' || pts < 0 || pts > 1e15)
            return -1;
        return pts;
    }

    _show(sample) {
        const now = GLib.get_monotonic_time();
        if (!this._presented) {
            this._presented = true;
            this._window.present();
            this._readMonitor();
        }
        if (!this._announced && this._window.get_mapped()) {
            // Mutter may hand back less than we asked for.
            this._windowWidth = this._window.get_width();
            this._windowHeight = this._window.get_height();
            if (this._windowWidth > 0 && this._windowHeight > 0)
                this._sizeKey = `${this._windowWidth}x${this._windowHeight}`;
        }
        if (!this._announced || this._announcedSize !== this._sizeKey) {
            this._announced = true;
            this._announcedSize = this._sizeKey;
            // The extension waits for this before cloning the window, so a
            // wallpaper never shows a black rectangle while decoding starts.
            // The frame size travels with it: a minimized window actor cannot
            // be trusted to report it.
            this._window.set_title(`${STATE_PREFIX}${this._stateJson()}|playing`);
            if (this._announcedFrames === 0) {
                this._announcedFrames = 1;
                log('first frame delivered');
            }
        }
        try {
            this._upload(sample);
        } catch (e) {
            log(`frame upload failed: ${e.message}`);
        }
        this._lastShow = now;
    }

    _upload(sample) {
        const buffer = sample.get_buffer();
        const structure = sample.get_caps().get_structure(0);
        const width = structure.get_value('width');
        const height = structure.get_value('height');
        // Every frame has to be handed to the widget: the size rarely changes,
        // so skipping same sized frames would freeze the picture on frame one.
        const data = buffer.extract_dup(0, buffer.get_size());
        this._texture = Gdk.MemoryTexture.new(width, height,
            Gdk.MemoryFormat.B8G8R8A8_PREMULTIPLIED, new GLib.Bytes(data),
            width * 4);
        this._picture.set_paintable(this._texture);
        if (width !== this._width || height !== this._height) {
            this._width = width;
            this._height = height;
            // Size the window to cover the monitor, keeping the video's shape.
            // A Clutter.Clone reports the source's paint volume as its own, so
            // a clone only fills correctly at the source's exact size; making
            // the window the cover size keeps the two identical and lets the
            // monitor crop the overhang.
            // Ask for the whole monitor. Mutter clamps a window to the work
            // area, so the real size can be smaller; the actual size is
            // reported below and the shell matches its clone to that.
            this._videoWidth = width;
            this._videoHeight = height;
            this._window.set_default_size(this._monitorWidth,
                this._monitorHeight);
            this._sizeKey = `${this._monitorWidth}x${this._monitorHeight}`;
            log(`streaming ${width}x${height} on ` +
                `${this._monitorWidth}x${this._monitorHeight}`);
        }
    }
}

function parseArgs(argv) {
    const options = {
        mode: '',
        files: [],
        maxFps: lib.VIDEO_FPS_CAP_OFF,
        contentFit: lib.CONTENT_FIT_CONTAIN,
        token: '',
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--poster')
            options.mode = 'poster';
        else if (arg === '--version')
            options.mode = 'version';
        else if (arg === '--max-fps')
            options.maxFps = parseInt(argv[++i], 10) || 0;
        else if (arg === '--token')
            options.token = argv[++i] ?? '';
        else if (arg === '--content-fit')
            options.contentFit = parseInt(argv[++i], 10) ?? 0;
        else
            options.files.push(arg);
    }
    return options;
}

const options = parseArgs(ARGV);
if (options.mode === 'poster') {
    try {
        writePoster(options.files[0], options.files[1]);
    } catch (e) {
        log(`fatal: ${e.message}`);
        System.exit(1);
    }
} else if (options.mode === 'version') {
    print(Gst.version_string());
} else if (options.files.length) {
    new Renderer(options.files[0], options.maxFps, options.contentFit,
        options.token).run();
} else {
    log('no input file given');
    System.exit(1);
}
