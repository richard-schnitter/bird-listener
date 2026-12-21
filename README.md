# Bird Listener

Leave your phone outside; come back to a list of the birds it heard, each with a
photo, when it sang, and a three-second clip of the call.

It is a plain web app: the phone opens it in its browser, and the listening and
the bird identification run on the phone. After the first visit that works without
internet (the species photos, the map and groups need a connection).

A bird the app got wrong can be removed from a session ("Not this bird") and put
back. The map shows where each session was held and which birds were heard there.

## Groups

People who want to see each other's birds start a group ("Birding with friends")
and send the invite link around. Everyone in a group sees everyone's shared
sessions in one list and on one map, can play the clip of each bird, and can
remove a bird someone's phone got wrong, or put it back.

Sharing is the one case where something leaves the phone: for a shared session
the list of species, where the session was held and the three-second clip of each
animal are stored in a Cloud Firestore database (Google Firebase). There are no
accounts. A group's invite link holds a long random code, and whoever has the link
can read and change that group, so it is for people who trust each other. The
rules are in `firestore.rules`; which database to use is in `js/config.js`
(leave it empty and the app has no groups).

Setting up a database of your own: create a Firebase project with a Firestore
database, deploy the rules (`npx firebase-tools deploy --only firestore:rules
--project <id>`), and put the project's id in `js/config.js`.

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
- `js/cloud.js` is the group: it talks to Cloud Firestore over its REST interface.
- `js/map.js` draws the map with Leaflet on OpenStreetMap tiles.
- `js/app.js` is the screens.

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
- ONNX Runtime Web (MIT) and Leaflet (BSD 2-Clause) in `vendor/`.
- Map tiles and data: © OpenStreetMap contributors.
- Reference calls are fetched from iNaturalist when asked for: recordings its
  users shared under Creative Commons licences, credited where they play.
- Illustrations (`illustrations/index.json`) are public-domain plates on
  Wikimedia Commons, credited on each picture.
- Species photos are loaded from the BirdNET taxonomy's image service and credited
  under each photo.
