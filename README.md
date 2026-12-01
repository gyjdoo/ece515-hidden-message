# ECE 515 · Hidden Message Exchange

A classroom app for teaching steganography with pixel parity. Each student hides one English sentence in their own photo. The teacher shuffles the photos with one click, and then the class decodes them together, one 16×16 tile at a time, by counting even and odd blue values.

- **Teacher:** 2 steps. **Students:** 3 steps. No accounts, passwords or room codes.
- Works on phones and laptops. All text in the app is in English.
- The front end is static (GitHub Pages). A small zero-dependency Node.js backend holds live class state, stores the PNGs, and does the random distribution.
- **Decoding reads only the PNG's pixel values.** Filenames, metadata and anything stored on the server are never used. The plain-text message never leaves the student's device.
- **The teacher controls the pace.** *View Answer* and *Try Sampling* stay grey on every phone until the teacher opens them. Later rounds send new photos with deliberate pixel errors.

---

## In class

### Teacher (open `index.html`, e.g. `https://<you>.github.io/<repo>/`)

1. **Start Class.** The page shows the student link as a large QR code, with a **Copy Link** button. Scanning the code and clicking the link open the same page.
   The *Teacher control link* in its own box at the bottom reopens this dashboard on any device. Keep it private.
2. **Watch live progress**, for example `14 joined · 13 submitted`. Each nickname turns green once that student has submitted. When you're ready, click **Shuffle & Send** (it needs at least 2 submissions). Every submitter gets exactly one classmate's photo, and every photo is given out exactly once. Refreshing the page or clicking again keeps the same assignment. Sending also closes submissions.

Then use the **Round** panel to run the class phases, and **Decode together** to put any photo on the projector.

### Class phases (teacher-controlled)

| Teacher clicks | What students see | What the teacher sees |
|---|---|---|
| *(nothing yet, right after Shuffle & Send)* | The full received PNG. Students can study tiles and decode the first letter by hand. **View Answer** and **Try Sampling** are grey, with *Waiting for instructor*. | `14 received · 0 viewed` |
| **① Release Answer** | **View Answer** lights up for this round. A student counts as *Viewed* once the full sentence has actually appeared on their screen (counted once, even after repeat clicks or refreshes). | `11/14 viewed`, with an expandable *Not viewed yet* list |
| **② Start Sampling** | **Try Sampling** lights up. On the same photo, the student picks a tile, **guesses the bit first**, and then sees the result of a random sample of k pixels (8/16/32/64). Each guess is recorded. | `12/14 tried sampling`, with a *Not tried yet* list |
| **③ New Image + Pixel Errors** (choose an error rate first) | Each student gets another classmate's photo: never their own, and never the one they had in the previous round (needs ≥ 3 participants). The server flips the blue LSB of each pixel with the chosen probability. Within a round the noisy copy is fixed, so sampling again only changes which pixels are drawn. Sampling is open right away; **View Answer** is grey again. | The new round's submitted judgments. Earlier rounds stay under *Previous rounds*. |
| **① Release Answer** (again) | View Answer shows the original sentence, read from the **clean** original, plus a table comparing each sampling guess with the true bit. | Viewed count for the new round |

These counts are for the teacher's information only. Nothing advances automatically.

How the gating works:
- The phase flags (`answerReleased`, `samplingOpen`) live on the backend, per round.
- Student pages follow them by polling and come back to the right round and state after a phone lock or a refresh.
- The answer endpoint refuses (`403 Waiting for instructor`) until the teacher releases the answer.
- Before release, the student page never decodes the whole sentence: the student explainer has no *Reveal Message* or *Finish letter*, and no response contains plaintext.
- Students still have the full PNG, so they can always decode by hand with what they learned. The app only controls when it reveals the answer automatically.

### Students (scan the QR code or open the link)

1. Type a nickname and tap **Join**.
2. Tap **Choose Photo**, type a sentence, and tap **Hide & Submit**. The page then:
   - opens JPEG, PNG, WebP, GIF, AVIF and HEIC photos (HEIC is decoded in the browser when the browser can't open it itself)
   - corrects the EXIF rotation, shrinks the photo so its longest side is at most 1024 px, and flattens transparency
   - hides the message, saves the result as a PNG, **re-opens that PNG and checks the message reads back exactly**, then uploads it and checks the uploaded size and SHA-256 hash

   Curly quotes and dashes from phone keyboards are converted to plain ASCII automatically. The character limit follows from the photo's size.
3. Wait on the same page. When the teacher sends, the received photo appears on its own, with **Decode tile by tile**, **View Answer** and **Try Sampling** (the last two follow the teacher's phases). If a student locks the phone, comes back or refreshes, the page still shows their submission, the current round and their progress (the session is kept in `localStorage`, and the state comes from the server).

### The projector explainer (students get the same view, without the reveal shortcuts)

- It opens on the **first tile of the message body**. The message stays hidden.
- It shows where the tile sits in the photo, the tile enlarged (views: *Photo / Blue only / Odd‑Even / Blue values*), and **Even** and **Odd** bars with their counts. A dashed line marks 144.
- The class guesses (**Guess 0 / Guess 1**), then you **Reveal bit**. After 8 tiles the letter appears: `01000001 = 65 → A`.
- **Show length** / **Walk through it** reads the 8‑tile length field. **Finish letter** fills in the rest of the current letter, and **Reveal Message** shows the whole sentence. Both of these are only on the teacher's projector.
- For a round with pixel errors, the teacher can project the noisy copy, the **Clean original** (to compare counts, e.g. 136/120 vs 144/112), or a **Sampling demo** that records nothing.
- Projector keys: `0`/`1` to guess, `Space` or `→` to reveal or go to the next tile, `←` to go back, `L` to finish the letter, `M` to reveal the message, `Esc` to close.

---

## The rule (blackboard version)

```
Cut the photo into full 16×16 tiles, left→right, top→bottom (partial edge tiles are ignored).
Each tile = 1 bit, stored only in the BLUE channel (256 values per tile).

  write 1 → make at least 144 of the 256 blue values ODD
  write 0 → make at least 144 of the 256 blue values EVEN
  (only change values that have the wrong parity, each by exactly ±1)

  read    → count odd vs even:  more odd → 1,  more even → 0,  128/128 → can't tell

Message = [8 tiles: number of characters N] + [N × 8 tiles: 8-bit ASCII, MSB first]
Capacity = min(255, floor((tiles − 8) / 8)) characters
```

Example: a 1024×768 photo has 64 × 48 = 3072 tiles, so it can hold 255 characters (the limit set by the 8‑bit length field). Writing `Hi` uses 24 tiles: `00000010 01001000 01101001`.

Two things worth pointing out in class:

- A tile that already had ≥144 values of the right parity isn't changed at all (you might see counts like *Even 176 / Odd 80*).
- Each changed value moves by at most 1 out of 255. That's invisible, but JPEG compression would destroy it, which is why the app uses PNG.

`tools/decode.py` is a separate implementation of the rule (≈40 lines of Python/Pillow) for homework or for checking results:

```bash
python tools/decode.py received.png --bits
```

---

## Run locally

Requires **Node.js 20+**. There are no npm dependencies.

```bash
npm start
```

Then open <http://localhost:8787> (teacher) and use the student link it shows.
In this mode the backend also serves the pages, so `docs/config.js` can stay empty.

To try it with real phones on the same Wi‑Fi, open `http://<your-computer's-LAN-IP>:8787` on the teacher's laptop, so the QR code contains an address that phones can reach.

```bash
npm test
```

`npm test` runs the unit tests (PNG codec, the hiding rule, edge cases) and API tests (the full class flow, the derangement, idempotent shuffle, access control, surviving a restart).

---

## Deploy: GitHub Pages front end + a small backend

### 1. Backend (pick one)

**Render (free, easiest)**

1. Push this repo to GitHub.
2. On [render.com](https://render.com): **New → Blueprint**, then select the repo. `render.yaml` sets everything up.
3. Wait for the deploy, then copy the URL, e.g. `https://ece515-hidden-message.onrender.com`.
   Check that `…/api/health` returns `{"ok":true}`.

Free-tier notes:
- The service **sleeps after ~15 minutes idle**, and the first request after that takes about a minute. Open the teacher page a few minutes before class. Polling keeps it awake during class.
- The free disk is **temporary**: classes are lost when the service restarts or redeploys. That's fine for one class period. For longer persistence, attach a Render disk and set `DATA_DIR` to its mount path, or use the Docker option.

**Docker / any server (Fly.io, a department VM, …)**

```bash
docker build -t hme .
docker run -p 8787:8787 -v hme-data:/data hme
```

Put it behind HTTPS (GitHub Pages is HTTPS, and browsers block calls from an HTTPS page to an HTTP backend). A quick option is `cloudflared tunnel --url http://localhost:8787`.

Environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `8787` | listen port |
| `DATA_DIR` | `./data` | where class state (`state.json`) and PNGs are stored |
| `STATIC_DIR` | `./docs` | serve the web pages too (`""` to disable) |
| `ALLOW_ORIGIN` | `*` | CORS origin, e.g. `https://you.github.io` |
| `CLASS_TTL_HOURS` | `72` | classes older than this are deleted automatically |

### 2. Front end on GitHub Pages

1. Edit `docs/config.js`:
   ```js
   window.HME_CONFIG = { apiBase: "https://ece515-hidden-message.onrender.com" };
   ```
2. Commit and push.
3. In the repo: **Settings → Pages → Build and deployment → Deploy from a branch → `main` / `/docs` → Save.**
4. After about a minute the site is live at `https://<you>.github.io/<repo>/`.

**On class day, the teacher opens `https://<you>.github.io/<repo>/` and clicks Start Class.** Students only ever use the link or QR code that page shows (`…/join.html?c=<class id>`).

> Shortcut: the backend serves the same pages, so `https://<your-backend>/` also works without GitHub Pages.

---

## How it fits together

```
docs/                      ← GitHub Pages root (static, no build step)
  index.html               teacher dashboard
  join.html                student page
  config.js                backend URL
  js/stego.js              the hiding rule (embed / read tile / decode)
  js/png.js                PNG encoder + decoder (exact pixel values, no <canvas> readback)
  js/image-prep.js         format conversion, HEIC, EXIF rotation, resize
  js/explain.js            step-by-step projector/phone explainer
  js/sampler.js            Try Sampling (guess first, then a random k-pixel sample)
  js/teacher.js, student.js, common.js
  vendor/                  qrcode-generator (QR), heic2any (lazy-loaded)
server/server.js           zero-dependency Node backend (state, PNG storage, rounds, phases, noisy copies)
tools/decode.py            independent Python decoder
test/                      node:test unit + API tests
```

**Why there's a hand-written PNG codec.** Some browsers add random noise to canvas pixel reads as an anti-fingerprinting measure (Safari private mode, Firefox with *resist fingerprinting*, Brave), and color management can shift values by ±1. Either one would silently break a parity message. So the app writes PNG bytes itself, and when decoding it reads the pixels straight out of the PNG file. It uses the browser's built-in `CompressionStream` and needs Chrome/Edge 80+, Safari 16.4+ or Firefox 113+.

### API (all JSON unless noted)

| Method & path | Who | Purpose |
|---|---|---|
| `POST /api/classes` | anyone | start a class → `{classId, teacherKey}` |
| `GET /api/classes/:id/teacher` | `X-Teacher-Key` | roster, current round (Viewed / Tried counts and names), previous rounds |
| `POST /api/classes/:id/shuffle` | `X-Teacher-Key` | round 1: random single-cycle derangement; idempotent |
| `POST /api/classes/:id/rounds/:n/release` | `X-Teacher-Key` | ① unlock View Answer for round *n* |
| `POST /api/classes/:id/rounds/:n/sampling` | `X-Teacher-Key` | ② unlock Try Sampling for round *n* |
| `POST /api/classes/:id/rounds` | `X-Teacher-Key` | ③ `{fromRound, errorRate}` → new round with noisy copies; idempotent per `fromRound` |
| `POST /api/classes/:id/join` | anyone with the link | `{nickname}` → `{token, …}` |
| `GET /api/classes/:id/me` | `X-Student-Token` | my submission, current round, phase flags, my judgments (never the message) |
| `PUT /api/classes/:id/me/image` | `X-Student-Token` | raw PNG body; must contain a valid message (closed after shuffle) |
| `GET /api/classes/:id/rounds/:n/answer` | `X-Student-Token` | `403` until released; then the id of the clean original to decode |
| `POST /api/classes/:id/rounds/:n/viewed` | `X-Student-Token` | sent after the full answer is on screen; counted once |
| `POST /api/classes/:id/rounds/:n/samples` | `X-Student-Token` | `{tile, guess, k, odd, even}`; only while sampling is open in the current round |
| `GET /api/classes/:id/images/:imageId` | see below | PNG bytes |

Teacher keys and student tokens are random secrets, and the server stores only their SHA-256 hashes.

Who can fetch which image:
- The teacher can fetch any image.
- A student can always fetch their own photo.
- A student can fetch the copy they received in each round.
- A student can fetch a round's clean original only after that round's answer has been released.

## License

MIT. Vendored libraries keep their own licenses (see `docs/vendor/README.md`).
