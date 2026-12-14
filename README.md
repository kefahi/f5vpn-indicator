# Zain VPN indicator

A small GNOME Shell (51) top-bar indicator for the Zain F5 VPN that runs headless
via OpenConnect as the system service `openconnect-f5-zain.service` (see the
`f5vpn-zain` helper).

- **Icon shows the state:** blue when the tunnel is up, red when it's down, amber
  while a connect/disconnect is in flight.
- **Menu:** **Connect** (`f5vpn-zain up` — pulls the current MRHSession cookie from
  Chrome), **Disconnect** (`f5vpn-zain down`), and **Log in (browser)…** which opens
  the F5 portal so a fully expired session can be refreshed with a Duo login before
  reconnecting.

Status is read unprivileged with `systemctl is-active` (polled every 6 s, plus on
every network change, plus a fast re-check for ~24 s after an action to catch a
cookie the server rejects a moment after `systemctl start` returns). Connect and
disconnect rely on the passwordless `sudo` that `f5vpn-zain` already uses. No cookie
or credential passes through the extension.

## Install

```
./install.sh
```

`extension.js` is a thin loader that imports `builds/<current>/indicator.js` on each
`enable()`, so edits to `indicator.js` reload with a disable/enable (no re-login);
only a change to `extension.js` itself needs a new login. A brand-new UUID isn't
known to the running Shell, so the first install needs one log out / back in, then:

```
gnome-extensions enable f5vpn-indicator@kefahi.github.io
```

## License

MIT. See `LICENSE`.
