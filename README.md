# ECE 515 · Hidden Message Exchange

A classroom app for teaching steganography with pixel parity. Each student hides one English sentence in their own photo. The teacher shuffles the photos with one click, and then the class decodes them together, one 16×16 tile at a time, by counting even and odd blue values.

- **Teacher:** 2 steps. **Students:** 3 steps. No accounts, passwords or room codes.
- Works on phones and laptops. All text in the app is in English.
- The front end is static (GitHub Pages). A small zero-dependency Node.js backend holds live class state, stores the PNGs, and does the random distribution.
- **Decoding reads only the PNG's pixel values.** Filenames, metadata and anything stored on the server are never used. The plain-text message never leaves the student's device.

---

## In class

### Teacher (open `index.html`, e.g. `https://<you>.github.io/<repo>/`)

1. **Start Class.** The page shows the student link as a large QR code, with a **Copy Link** button. Scanning the code and clicking the link open the same page.
   The *Teacher control link* in its own box at the bottom reopens this dashboard on any device. Keep it private.
2. **Watch live progress**, for example `14 joined · 13 submitted`. Each nickname turns green once that student has submitted. When you're ready, click **Shuffle & Send** (it needs at least 2 submissions). Every submitter gets exactly one classmate's photo, and every photo is given out exactly once. Refreshing the page or clicking again keeps the same assignment. Sending also closes submissions.

Then, under **Decode together**, pick any submitted photo and click **Explain on Projector**.

### Students (scan the QR code or open the link)

1. Type a nickname and tap **Join**.
2. Tap **Choose Photo**, type a sentence, and tap **Hide & Submit**. The page then:
   - opens JPEG, PNG, WebP, GIF, AVIF and HEIC photos (HEIC is decoded in the browser when the browser can't open it itself)
   - corrects the EXIF rotation, shrinks the photo so its longest side is at most 1024 px, and flattens transparency
   - hides the message, saves the result as a PNG, **re-opens that PNG and checks the message reads back exactly**, then uploads it and checks the uploaded size and SHA-256 hash

   Curly quotes and dashes from phone keyboards are converted to plain ASCII automatically. The character limit follows from the photo's size.
3. Wait on the same page. When the teacher sends, the received photo and a **Decode** button appear on their own. If a student locks the phone, comes back or refreshes, the page still shows their submission or the photo they received (their session is kept in `localStorage`).

### The projector explainer (the same view on student phones)

- It opens on the **first tile of the message body**. The message stays hidden.
- It shows where the tile sits in the photo, the tile enlarged (views: *Photo / Blue only / Odd‑Even / Blue values*), and **Even** and **Odd** bars with their counts. A dashed line marks 144.
- The class guesses (**Guess 0 / Guess 1**), then you **Reveal bit**. After 8 tiles the letter appears: `01000001 = 65 → A`.
- **Show length** / **Walk through it** reads the 8‑tile length field. **Finish letter** fills in the rest of the current letter. **Reveal Message** shows the whole sentence.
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

Requires **Node.js 18.17+**. There are no npm dependencies.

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
  js/teacher.js, student.js, common.js
  vendor/                  qrcode-generator (QR), heic2any (lazy-loaded)
server/server.js           zero-dependency Node backend (state + PNG storage + shuffle)
tools/decode.py            independent Python decoder
test/                      node:test unit + API tests
```

**Why there's a hand-written PNG codec.** Some browsers add random noise to canvas pixel reads as an anti-fingerprinting measure (Safari private mode, Firefox with *resist fingerprinting*, Brave), and color management can shift values by ±1. Either one would silently break a parity message. So the app writes PNG bytes itself, and when decoding it reads the pixels straight out of the PNG file. It uses the browser's built-in `CompressionStream` and needs Chrome/Edge 80+, Safari 16.4+ or Firefox 113+.

### API (all JSON unless noted)

| Method & path | Who | Purpose |
|---|---|---|
| `POST /api/classes` | anyone | start a class → `{classId, teacherKey}` |
| `GET /api/classes/:id/teacher` | `X-Teacher-Key` | live roster, counts, assignment |
| `POST /api/classes/:id/shuffle` | `X-Teacher-Key` | random single-cycle derangement; idempotent |
| `POST /api/classes/:id/join` | anyone with the link | `{nickname}` → `{token, …}` |
| `GET /api/classes/:id/me` | `X-Student-Token` | my submission / received photo |
| `PUT /api/classes/:id/me/image` | `X-Student-Token` | raw PNG body (closed after shuffle) |
| `GET /api/classes/:id/images/:imageId` | teacher, owner, or assigned receiver | PNG bytes |

Teacher keys and student tokens are random secrets, and the server stores only their SHA-256 hashes. Before the shuffle, a student can only fetch their own photo.

## License

MIT. Vendored libraries keep their own licenses (see `docs/vendor/README.md`).
