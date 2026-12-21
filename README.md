# Bird Listener

Leave your phone outside; come back to a list of the birds it heard, each with a
photo, when it sang, and a three-second clip of the call.

It is a plain web app: the phone opens it in its browser, and everything runs on
the phone. No sound is uploaded. After the first visit it works without internet
(only the species photos need a connection).

## Trying it on this computer

```
npm install
npm run setup     # copies the runtime to vendor/ and downloads the models (about 80 MB)
npm run serve     # http://localhost:8123/
```

"Analyse a recording instead" → "Try the 2-minute sample" runs the whole thing
without a microphone.

## On a phone

Browsers only give a page the microphone over HTTPS, so the folder has to be
served from an HTTPS address (any static host works; nothing needs building).
Serve `index.html`, `sw.js`, `manifest.webmanifest`, `icon.svg`, `js/`, `css/`,
`vendor/` and `models/`.

The page must stay open and the screen on while it listens. The app asks the
browser to keep the screen awake and goes black to save battery.

## How it works

- `js/recorder.js` reads the microphone (voice processing off) and converts it to 32 kHz.
- `js/session.js` runs BirdNET on 3-second windows, once a second, and keeps the record.
- `js/engine.js` downloads the models once, keeps them in the browser, and runs them
  in a worker with ONNX Runtime Web.
- `js/store.js` keeps sessions and clips in the browser's IndexedDB.
- `js/app.js` is the three screens.

## Credits and licenses

- Bird identification: **BirdNET+ V3.0** and the **BirdNET+ Geomodel V4.0**, by the
  K. Lisa Yang Center for Conservation Bioacoustics (Cornell Lab of Ornithology) and
  Chemnitz University of Technology. The model files are downloaded by
  `tools/fetch-models.mjs` from the BirdNET team's repositories and are licensed
  under the Apache License 2.0 with an acceptable use policy: see
  `models/MODEL_LICENSE` and `models/ACCEPTABLE_USE.md`.
- `js/post-process.js` and `js/resample.js` come from the BirdNET team's
  [BirdBox Live](https://github.com/birdnet-team/BirdBox-Live) (MIT, see
  `LICENSE-BirdBox-Live.txt`).
- ONNX Runtime Web (MIT) in `vendor/`.
- Species photos are loaded from the BirdNET taxonomy's image service and credited
  under each photo.
