// SPDX-License-Identifier: GPL-2.0-or-later
//
// Zain F5 VPN indicator. A top-bar icon that is BLUE when the tunnel
// (openconnect-f5-zain.service) is up, RED when it is down, and AMBER while a
// connect/disconnect is in flight. The menu runs the existing `f5vpn-zain`
// helper to connect (it pulls the current MRHSession cookie from Chrome on its
// own) or disconnect, and opens the F5 portal so a fully dead server session
// can be refreshed with a browser Duo login before reconnecting.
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
const SH = '/bin/sh';
const HELPER = '/home/kefah/.local/bin/f5vpn-zain';
// f5vpn-zain itself calls restorecon (/usr/sbin) and sudo, so give it a full PATH.
const SHELL_PATH = 'PATH=/usr/sbin:/usr/bin:/sbin:/bin';

const POLL_S = 6;        // routine status poll
const SETTLE_S = 2;      // debounce after a network change
const WATCH_S = 2;       // faster poll right after an action...
const WATCH_TICKS = 12;  // ...for ~24 s, to catch a cookie the server rejects a beat later

const ICON = {
    connected: 'network-vpn-symbolic',
    disconnected: 'network-vpn-disconnected-symbolic',
    working: 'network-vpn-acquiring-symbolic',
};
const COLOR = {
    connected: '#3584e4',    // blue
    disconnected: '#e01b24', // red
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
        } else {
            this._render('disconnected', 'Disconnected');
        }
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
        this._connectItem.visible = kind === 'disconnected';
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

    _portal() {
        try {
            Gio.AppInfo.launch_default_for_uri(PORTAL, null);
        } catch (e) {
            Main.notifyError('Zain VPN', `Couldn't open ${PORTAL}: ${e.message}`);
        }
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
