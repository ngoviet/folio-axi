# Review links for the internet

Folio normally answers only on this machine and on networks you trust. With review links set up, each
page also gets one long address that opens it from anywhere, for example a phone on mobile data.

**The link is the key.** There is no sign-in: whoever has a page's link can read that page and send
feedback on it, as often as they like. The link opens that page only. It lists no other page, and it
cannot end the review, publish the page, control the server or act as the agent.

## What you need

- A machine that is always reachable over HTTPS and can forward requests to this one, such as a NAS with
  a reverse proxy and a certificate for its public name.
- An address for this machine that does not change on the network it shares with that proxy.

Folio opens a second listener for the proxy. The proxy must never forward to the main port (4388):
anyone who reaches that one can review every page.

## Set up

1. Add the first three settings to `config.json` in the state directory (`~/.folio-axi/config.json`):

   ```json
   {
     "remoteUrl": "https://review.example.com:8443",
     "remoteListen": "192.168.1.5:4389",
     "remoteProxy": "192.168.1.9"
   }
   ```

   | Setting        | Variable                  | Meaning                                                                                   |
   | -------------- | ------------------------- | ----------------------------------------------------------------------------------------- |
   | `remoteUrl`    | `FOLIO_AXI_REMOTE_URL`    | The public address: `https://`, the name, and the port when it is not 443. Nothing after. |
   | `remoteListen` | `FOLIO_AXI_REMOTE_LISTEN` | This machine's address and a free port. One address, never `0.0.0.0`.                     |
   | `remoteProxy`  | `FOLIO_AXI_REMOTE_PROXY`  | The proxy's address, or several separated by spaces. Any other machine is cut off.        |

   `remoteExclude` (`FOLIO_AXI_REMOTE_EXCLUDE`) is optional: names of folders, separated by commas, whose
   pages never get a link, at any depth. Links given out before stop working too, and the link of a page
   outside such a folder cannot read the files in it, even when that page uses them. Use it for pages that
   must stay on this machine. A name may contain spaces: `"remoteExclude": "client work, private"` is two
   folders.

   A variable wins over the file. No restart is needed: the server reads the file again when you run
   `folio-axi <html-file>`, `folio-axi remote` or `folio-axi remote reset`, and not at other commands. Run
   `folio-axi remote` right after changing `remoteExclude`: until then the old links keep working.

2. In the proxy, forward the public address to `http://192.168.1.5:4389`, pass `Host` unchanged, and
   allow WebSocket upgrades (the `Upgrade` and `Connection` headers).
3. Let the proxy's address, and only that one, through this machine's firewall to that port.
4. Run `folio-axi remote`. It prints whether links work and, when a request was turned away, the reason
   with the address it came from or the host name it asked for, which is how a wrong `remoteProxy` or a
   proxy that changes `Host` shows.

## Use

- `folio-axi <html-file>` prints the page's link as `remote_url` and asks the agent to pass it on.
- `folio-axi remote <html-file>` prints it again.
- `folio-axi remote reset <html-file>` replaces one page's link, and `folio-axi remote reset --all`
  every link. The old ones stop working at once, also in tabs that are already open.

Links stay the same across restarts. They are derived from a secret in `remote-links.json` in the state
directory. To end them all, run `folio-axi remote reset --all`; deleting that file only takes effect after
the server restarts.

## What a visitor sees

- The review page as on this machine, with the file's name in place of its path, and without the git
  branch, the machine's name, **Publish link**, **Send & End** or **End session**.
- Files in the page's folder and the folders under it when they are style sheets, scripts, images, fonts,
  audio or video, whether or not the page uses them. Any other file only when the page itself points at it
  in an `href`, `src`, `data` or `poster` attribute, and another HTML page never, because the folder
  usually holds other reports. A file in a folder named in `remoteExclude` never, as if it were missing.
- Unsent notes stay in the visitor's own tab. They are not stored on this machine, and notes another tab
  has not sent are not shown.

Feedback sent through a link carries `via: link` when the agent reads it.

## Limits

- One tab reviews a page at a time, as everywhere in Folio: opening the link moves the review to the
  newest tab, and the earlier one offers **Take over here**.
- This machine has to be on, with a Folio server running. While links work, the server does not stop
  itself for being idle.
- A link keeps taking feedback until you end the review in this machine's browser. After that it opens the
  page to read only, until the page is reopened with `--reopen`. A page that its agent ended, or that was
  ended for being idle (`FOLIO_AXI_STALE_OPEN_DAYS`), opens again when someone follows its link.
- Folio forgets an ended page after `FOLIO_AXI_ENDED_RETENTION_DAYS`, and its link stops working. With the
  defaults that is a page nobody has touched for three weeks.
- A chat app that previews links gets the page's title and nothing else.
