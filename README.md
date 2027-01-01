# DropLink

Drop a file, get a link, and whoever opens the link can download it.

Live: https://ehtesham2397.github.io/FileTransferWeb/

- **Local** connects two devices on the same Wi-Fi or network. The file never leaves that network.
- **Global** connects two devices anywhere on the internet.

Files go straight from one browser to the other over WebRTC and are not stored on a server.

## Limits

- The sender must keep the page open until the download finishes.
- Both devices need internet to open the page and find each other, even in Local mode. That step uses the free public PeerJS server, which is sometimes briefly unavailable.
- Global can fail when a network blocks direct connections, as some mobile and office networks do. Fixing that needs a TURN relay server, added to `ICE.global` in `app.js`.

## Run it locally

    npx http-server . -p 5188

## Third-party code

In `vendor/`: [PeerJS](https://github.com/peers/peerjs) (MIT), [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (MIT), [Bricolage Grotesque](https://github.com/ateliertriay/bricolage) (SIL OFL 1.1).
