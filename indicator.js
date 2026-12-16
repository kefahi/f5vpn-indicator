// SPDX-License-Identifier: GPL-2.0-or-later
//
// Zain F5 VPN indicator. A top-bar icon that is BLUE when the tunnel
// (openconnect-f5-zain.service) is up, RED when it is down, and AMBER while a
// connect/disconnect is in flight. When the tunnel dies because the session cookie expired, the
// icon stays red but the menu says so (told apart from a plain stop by reading the unit's journal).
// The menu runs the existing `f5vpn-zain` helper to connect (it pulls the current MRHSession cookie
// from Chrome on its own) or disconnect, and opens the F5 portal in Chrome's active profile — not
// the default browser — so a dead server session can be refreshed with a Duo login before
// reconnecting.
//
// Status is read UNPRIVILEGED with `systemctl is-active` (polled, plus on every
// network change). Connect/disconnect go through `f5vpn-zain`, whose internal
// `sudo` steps are passwordless on this machine. No cookie or credential ever
// passes through this extension.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';

const UNIT = 'openconnect-f5-zain.service';
const PORTAL = 'https://remotevpn.iq.zain.com/';

// Absolute paths: a gnome-shell subprocess does not get /usr/sbin on PATH.
const SYSTEMCTL = '/usr/sbin/systemctl';
const IP = '/usr/sbin/ip';
const JOURNALCTL = '/usr/bin/journalctl';
const SH = '/bin/sh';
const HELPER = '/home/kefah/.local/bin/f5vpn-zain';
// f5vpn-zain itself calls restorecon (/usr/sbin) and sudo, so give it a full PATH.
const SHELL_PATH = 'PATH=/usr/sbin:/usr/bin:/sbin:/bin';

// The login portal opens in Chrome, not the default browser (Firefox here): the `f5vpn-zain`
// helper pulls the refreshed MRHSession cookie from Chrome, so the login must land there. First
// executable wins; a gnome-shell subprocess lacks /usr/sbin on PATH, so list absolute paths.
const CHROME_BINS = [
    '/usr/sbin/google-chrome-stable', '/usr/bin/google-chrome-stable',
    '/usr/sbin/google-chrome', '/usr/bin/google-chrome',
];

const POLL_S = 6;        // routine status poll
const SETTLE_S = 2;      // debounce after a network change
const WATCH_S = 2;       // faster poll right after an action...
const WATCH_TICKS = 12;  // ...for ~24 s, to catch a cookie the server rejects a beat later

const ICON = {
    connected: 'network-vpn-symbolic',
    disconnected: 'network-vpn-disconnected-symbolic',
    expired: 'network-vpn-disconnected-symbolic',
    working: 'network-vpn-acquiring-symbolic',
};
const COLOR = {
    connected: '#3584e4',    // blue
    disconnected: '#e01b24', // red
    expired: '#e01b24',      // red — session died; distinguished by the menu label, not colour
    working: '#f6d32d',      // amber
};

// Run a command, resolve {ok, stdout, stderr}; never rejects.
function run(argv) {
    return new Promise(resolve => {
        let proc;
        try {
            proc = Gio.Subprocess.new(argv,
                Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE);
        } catch (e) {
            resolve({ok: false, stdout: '', stderr: e.message});
            return;
        }
        proc.communicate_utf8_async(null, null, (p, res) => {
            try {
                const [, stdout, stderr] = p.communicate_utf8_finish(res);
                resolve({ok: p.get_exit_status() === 0, stdout: stdout ?? '', stderr: stderr ?? ''});
            } catch (e) {
                resolve({ok: false, stdout: '', stderr: e.message});
            }
        });
    });
}

const F5VpnIndicator = GObject.registerClass(
class F5VpnIndicator extends PanelMenu.Button {
    _init(extension) {
        super._init(0.5, 'Zain VPN');
        this._extension = extension;
        this._busy = false;   // a connect/disconnect subprocess is running
        this._pollId = 0;
        this._settleId = 0;
        this._watchId = 0;

        this._icon = new St.Icon({
            icon_name: ICON.working,
            style_class: 'system-status-icon',
        });
        this.add_child(this._icon);

        this._status = new PopupMenu.PopupMenuItem('Zain VPN', {reactive: false});
        this.menu.addMenuItem(this._status);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._connectItem = this.menu.addAction('Connect', () => this._connect());
        this._disconnectItem = this.menu.addAction('Disconnect', () => this._disconnect());
        this.menu.addAction('Log in (browser)…', () => this._portal());

        this._render('working', 'Checking…');

        // A VPN coming up or going down changes routes -> network-changed fires; refresh promptly.
        this._network = Gio.NetworkMonitor.get_default();
        this._networkId = this._network.connect('network-changed', () => this._onNetworkChanged());

        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, POLL_S, () => {
            this._poll();
            return GLib.SOURCE_CONTINUE;
        });
        this._poll();
    }

    _onNetworkChanged() {
        if (this._settleId)
            GLib.source_remove(this._settleId);
        this._settleId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, SETTLE_S, () => {
            this._settleId = 0;
            this._poll();
            return GLib.SOURCE_REMOVE;
        });
    }

    async _poll() {
        if (this._busy)
            return;
        const r = await run([SYSTEMCTL, 'is-active', UNIT]);
        if (this._busy)
            return;
        // is-active prints active / inactive / failed / activating / deactivating.
        const state = (r.stdout || r.stderr).trim();
        if (state === 'active') {
            this._render('connected', 'Connected');
            this._showIp();
        } else if (state === 'activating') {
            this._render('working', 'Connecting…');
        } else if (state === 'deactivating') {
            this._render('working', 'Disconnecting…');
        } else if (state === 'failed') {
            // Tell an expired-session failure (needs a fresh browser login) apart from a plain stop.
            const why = await this._diagnoseFailure();
            if (this._busy)
                return;
            if (why === 'expired')
                this._render('expired', 'Session expired — use “Log in (browser)…”');
            else
                this._render('disconnected', 'Disconnected (failed — see journal)');
        } else {
            this._render('disconnected', 'Disconnected');
        }
    }

    // When the unit is `failed`, read its recent journal (an unprivileged read works for this unit
    // on this host) to see whether it died from an expired/rejected session cookie: the F5 answers
    // an unauthenticated tunnel request with `302 Found` (openconnect then logs the misleading
    // "Creating SSL connection failed / Unknown error"), and reaps a mid-session cookie with `504` /
    // "Cookie is no longer valid". All of these mean: log in again in the browser, then reconnect.
    async _diagnoseFailure() {
        const r = await run([JOURNALCTL, '-u', UNIT, '-n', '25', '--no-pager', '-o', 'cat']);
        return /302 Found|Cookie is no longer valid|\b504\b/.test(r.stdout || '')
            ? 'expired' : 'failed';
    }

    async _showIp() {
        const r = await run([IP, '-br', 'addr', 'show', 'tun0']);
        const m = r.stdout.match(/\b(\d+\.\d+\.\d+\.\d+)\b/);
        if (m && this._status)
            this._status.label.text = `Connected · ${m[1]}`;
    }

    _render(kind, text) {
        this._icon.icon_name = ICON[kind];
        this._icon.set_style(`color: ${COLOR[kind]};`);
        this._status.label.text = text;
        // Offer only the move that makes sense; hide both while a change is in flight.
        this._connectItem.visible = kind === 'disconnected' || kind === 'expired';
        this._disconnectItem.visible = kind === 'connected';
    }

    // Poll fast for a short while after an action: `systemctl start` returns as soon as openconnect
    // execs, but a stale cookie is rejected a second or two later (the unit then fails), so the
    // real outcome only settles shortly after.
    _watch() {
        if (this._watchId)
            GLib.source_remove(this._watchId);
        let ticks = WATCH_TICKS;
        this._watchId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, WATCH_S, () => {
            this._poll();
            if (--ticks <= 0) {
                this._watchId = 0;
                return GLib.SOURCE_REMOVE;
            }
            return GLib.SOURCE_CONTINUE;
        });
        this._poll();
    }

    async _connect() {
        if (this._busy)
            return;
        this._busy = true;
        this._render('working', 'Connecting…');
        const r = await run([SH, '-c', `${SHELL_PATH} exec ${HELPER} up`]);
        this._busy = false;
        if (!r.ok) {
            // Most likely: no fresh cookie in Chrome. Point at the browser-login item.
            const line = (r.stderr || r.stdout).trim().split('\n').filter(Boolean).pop();
            Main.notifyError('Zain VPN',
                line || 'Connect failed — log in in the browser to refresh the session, then retry.');
        }
        this._watch();
    }

    async _disconnect() {
        if (this._busy)
            return;
        this._busy = true;
        this._render('working', 'Disconnecting…');
        await run([SH, '-c', `${SHELL_PATH} exec ${HELPER} down`]);
        this._busy = false;
        this._watch();
    }

    // Open the login portal in Chrome's currently-active profile (not the default browser), because
    // the cookie handoff reads Chrome. Clear error if Chrome isn't found — no silent wrong-browser.
    _portal() {
        const chrome = CHROME_BINS.find(p => GLib.file_test(p, GLib.FileTest.IS_EXECUTABLE));
        if (!chrome) {
            Main.notifyError('Zain VPN',
                `Google Chrome not found — open ${PORTAL} in Chrome to refresh the session.`);
            return;
        }
        try {
            Gio.Subprocess.new(
                [chrome, `--profile-directory=${this._activeChromeProfile()}`, PORTAL],
                Gio.SubprocessFlags.NONE);
        } catch (e) {
            Main.notifyError('Zain VPN', `Couldn't open Chrome: ${e.message}`);
        }
    }

    // The profile Chrome last used, from its Local State (e.g. 'Default', 'Profile 1'); 'Default'
    // if it can't be read. Read fresh each click so it follows whichever profile you're using.
    _activeChromeProfile() {
        try {
            const path = GLib.build_filenamev(
                [GLib.get_user_config_dir(), 'google-chrome', 'Local State']);
            const [ok, bytes] = GLib.file_get_contents(path);
            if (ok) {
                const d = JSON.parse(new TextDecoder().decode(bytes));
                const last = d?.profile?.last_used;
                if (typeof last === 'string' && last)
                    return last;
                const active = d?.profile?.last_active_profiles;
                if (Array.isArray(active) && typeof active[0] === 'string' && active[0])
                    return active[0];
            }
        } catch (e) {
            // fall through to the default profile
        }
        return 'Default';
    }

    destroy() {
        for (const id of ['_pollId', '_settleId', '_watchId']) {
            if (this[id]) {
                GLib.source_remove(this[id]);
                this[id] = 0;
            }
        }
        if (this._networkId) {
            this._network.disconnect(this._networkId);
            this._networkId = 0;
        }
        super.destroy();
    }
});

// Called by extension.js's loader on each enable(); disable() destroys what this returns.
export function create(extension) {
    const indicator = new F5VpnIndicator(extension);
    Main.panel.addToStatusArea(extension.uuid, indicator);
    return indicator;
}
