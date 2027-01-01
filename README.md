# DropLink

Drop a file, get a link, and whoever opens the link can download it.

Live: https://ehtesham2397.github.io/FileTransferWeb/

- **Local** connects two devices on the same Wi-Fi or network. The file never leaves that network.
- **Global** connects two devices anywhere. It tries a direct connection first, and uses the relay if that fails.

## How it works

| File | Job |
| --- | --- |
| `app.js` | The page, sending and receiving |
| `connect.js` | Introduces the two browsers and tries a direct WebRTC connection |
| `relay.js` | Encrypted channel through a Firebase Realtime Database |
| `database.rules.json` | Who can read and write in that database |

Both links are active at the same time while sharing. Relayed pieces are encrypted in the browser and deleted as soon as they are read. The key is only in the share link.

## Limits

- The sender must keep the page open until the download finishes. If the connection drops, for example while a phone has the page in the background, the download resumes by itself for up to 5 minutes.
- Both devices need internet to open the page and find each other, even in Local mode.
- The database is on Firebase's free plan. Its monthly download limit (10 GB) covers roughly 7 GB of relayed files. Direct transfers don't count.

## Run it locally

    npx http-server . -p 5188

After changing the database rules:

    npx firebase-tools deploy --only database

## Third-party code

In `vendor/`: [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) (MIT), [Bricolage Grotesque](https://github.com/ateliertriay/bricolage) (SIL OFL 1.1).
