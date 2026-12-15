# Zain F5 VPN — headless, with a GNOME indicator

Run the Zain F5 VPN as a **system service** that survives GNOME logout/login and
auto-reconnects across network drops, plus a small **GNOME Shell top-bar indicator**
to connect, disconnect and see its state.

Zain's F5 logon uses Duo inside a browser iframe + page JavaScript, which a
non-browser client can't drive. So you **authenticate in your browser** as usual
(AD + Duo), and hand the resulting session cookie to the tunnel, which then runs
headless under `systemd` and reconnects on its own until the server session expires.

```
browser login (AD + Duo)  ─▶  MRHSession cookie  ─▶  openconnect (systemd, root)
        ▲                                                      │  keepalive + DPD
        └────────── refresh when the session expires ──────────┘  auto-reconnect
```

## Pieces

| Path | What it is |
|------|------------|
| `bin/f5vpn-zain` | CLI: `up <cookie>` / `down` / `status` / `help`. Pulls the current `MRHSession` cookie from Chrome automatically (or takes it as an argument), writes it root-only to tmpfs and (re)starts the service. |
| `systemd/openconnect-f5-zain.service` | The tunnel. Runs `openconnect --protocol=f5 --cookie-on-stdin`, reconnects across drops, and fails cleanly (no hot-loop) when the cookie is rejected. |
| `systemd/openconnect-f5-zain-notify.service` | `OnFailure=` hook: a desktop notification when the tunnel gives up so you know to refresh the cookie. |
| `extension.js`, `indicator.js`, `metadata.json` | The GNOME Shell 51 indicator: blue when up, red when down, amber while (dis)connecting. Reads state unprivileged with `systemctl is-active`; Connect/Disconnect call the helper. No cookie or credential passes through the extension. |

## Install

**1. Dependencies:** `openconnect` and the vpnc script (`/etc/vpnc/vpnc-script`),
plus `python3` with `secretstorage` + `cryptography` for the automatic cookie read.

```sh
sudo dnf install openconnect vpnc-script python3-secretstorage python3-cryptography
```

**2. The service:**

```sh
sudo cp systemd/openconnect-f5-zain*.service /etc/systemd/system/
sudo systemctl daemon-reload
```

Edit `openconnect-f5-zain-notify.service` first if your username isn't `kefah` or
your UID isn't `1000` (`User=`, `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`).

**3. SELinux** (enforcing systems): `openconnect` runs confined as `vpnc_t` and may
only read `vpnc_var_run_t`, so label the cookie dir:

```sh
sudo semanage fcontext -a -t vpnc_var_run_t '/run/openconnect-f5-zain(/.*)?'
```

(`f5vpn-zain up` runs `restorecon` on the file each time, so the persistent rule is
all you add.)

**4. Passwordless sudo** so the indicator's Connect/Disconnect don't prompt. Create
`/etc/sudoers.d/f5vpn-zain` (via `visudo -f`), scoped to just what the helper runs:

```
kefah ALL=(root) NOPASSWD: /usr/bin/systemctl start openconnect-f5-zain.service, \
  /usr/bin/systemctl stop openconnect-f5-zain.service, \
  /usr/bin/systemctl reset-failed openconnect-f5-zain.service, \
  /usr/bin/install -d -m 700 /run/openconnect-f5-zain, \
  /usr/bin/tee /run/openconnect-f5-zain/cookie, \
  /usr/bin/chmod 600 /run/openconnect-f5-zain/cookie, \
  /usr/sbin/restorecon -RF /run/openconnect-f5-zain, \
  /usr/bin/rm -f /run/openconnect-f5-zain/cookie
```

**5. The helper:**

```sh
cp bin/f5vpn-zain ~/.local/bin/ && chmod +x ~/.local/bin/f5vpn-zain
```

**6. The indicator:**

```sh
./install.sh
```

`extension.js` is a thin loader that imports `builds/<current>/indicator.js` on each
`enable()`, so edits to `indicator.js` reload with a disable/enable (no re-login);
only a change to `extension.js` itself needs a new login. A brand-new UUID isn't
known to the running Shell, so the first install needs one log out / back in, then:

```sh
gnome-extensions enable f5vpn-indicator@kefahi.github.io
```

## Use

```sh
f5vpn-zain up        # pulls the MRHSession cookie from Chrome and starts the tunnel
f5vpn-zain up '<cookie>'   # …or pass it yourself (DevTools ▸ Application ▸ Cookies)
f5vpn-zain status    # service state + tun0 address
f5vpn-zain down      # stop and forget the cookie
```

When the F5 session expires the tunnel exits; log in again at
`https://remotevpn.iq.zain.com/` and run `f5vpn-zain up`, or just click **Connect**
in the indicator (which reads the fresh cookie Chrome now holds).

## License

GPL-2.0-or-later. See `LICENSE`.
