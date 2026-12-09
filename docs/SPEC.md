# Discord Gallery Bot — Spec

Status: Phase 1 done and deployed, 20 Nov 2026. UI mockups: [gallery-mockups.html](gallery-mockups.html) (step 4's button set is superseded by §6).

## 1. Principles

- Images are stored only on Discord, in each uploader's own storage location (one per person). The bot organises them: the database holds metadata and pointers, never image bytes.
- Galleries are lists of references. One image file can appear in many galleries.
- Original quality: files are never compressed, resized or converted. Only identifying metadata is removed. The one re-encode is lossless: PNG and WebP files with an orientation tag are rotated in pixels (§3.2).
- Replies are ephemeral (only the person who ran the command sees them), except when someone chooses **View together** to show a gallery or image to the channel (§6). Every button, menu and form submission re-checks permissions on the server.
- Minimal visual clutter: the gallery view is a plain 3×3 grid with no labels.

## 2. Stack and environment

- TypeScript on Node 22+ (Node 24 LTS in production), **discord.js 14.28** (stable; v15 is dev-only), `sharp` for image work, vitest for tests.
- Postgres via Drizzle (postgres.js driver, drizzle-kit migrations) for data and the job queue. Local development runs Postgres 17 in docker compose. Production uses Supabase so data survives moving the bot between hosts; the bot runs on Fly.io from the Dockerfile ([DEPLOY.md](DEPLOY.md)). The bot is one long-lived process, so it connects through Supabase's session pooler (port 5432) with prepared statements on; the client turns them off automatically if pointed at the transaction pooler (port 6543).
- Optional built-in Node `http` server (no extra framework), started when `PUBLIC_URL` is set, serving the batch-upload web frontend (`/batch-upload`). In production it runs on port 8080 behind Fly `[http_service]` with `auto_stop_machines = "off"` so the bot stays running.
- An in-process cache for signed URLs is enough at friends scale; swap in Redis when sharding.
- The development Mac's corporate proxy blocks downloads of stored channel attachments from `cdn.discordapp.com`. The Discord API and interaction uploads (`ephemeral-attachments`) work, so every Phase 1 step can be developed and tried here; images are viewed in the Discord client, not on the Mac. Only the byte-identical check needs another network, and production hosting goes elsewhere.
- Private repo [gyoumi/discord-gallery](https://github.com/gyoumi/discord-gallery) (name can change later). PhotoGallery is the production Discord app, run on Fly; development uses a separate PhotoGallery-dev app, run on the development Mac.
- App installable to both servers and users (guild install + user install). Commands work in servers, the bot's DM, and other DMs/group DMs. Storage needs the bot present in the target server or DM.
- Intents: `Guilds`, `GuildMessages`, `DirectMessages` (for message delete and update events in storage channels). No privileged intents.

## 3. Storage

### 3.1 Location (one per user)

Each person has one storage location, set once and changeable any time. Uploads never ask where to store; the upload form shows a line like "Saving to: your DMs · change with `/storage`". Galleries only reference images, so a gallery can mix images stored in different places. Changing storage only affects new uploads.

Phase 1 stores everything in the uploader's DM with the bot. Phase 2 adds `/storage` and the server channel option.

| Choice | Setup | Notes |
|---|---|---|
| My DMs with the bot (default) | None | Bots can't post in other DMs or group DMs |
| A server channel | Pick a server, then either pick an existing channel or let the bot create a private `#gallery-<username>` channel (`@everyone` denied; bot and user allowed) | Main reason to switch: boosted servers accept bigger files. Existing channel: bot needs View Channel, Send Messages, Attach Files, Read Message History, and the user must be able to view and send there (Get Channel Member Permissions). Created channel: bot needs Manage Channels and Manage Roles, and the user needs Manage Channels (Get Guild Member Permissions). If the bot isn't in the server, reply with an install link pre-selecting it |

### 3.2 Upload pipeline

1. Defer the reply (3-second limit).
2. Validate type and size. Accepted: JPEG, PNG, WebP, GIF, HEIC/HEIF, AVIF, and videos as MP4, MOV or WebM. The limit that matters is the storage destination's, not where the command was run: `attachment_size_limit` in the interaction describes the current channel, which may be a boosted server, while the bot DM has the bot's default limit (confirm the value). Check against the destination's limit up front, and treat a "too large" error when posting as final. Files over the limit are rejected, never compressed; with Phase 2 storage, the message suggests a boosted server. A video over the limit is offered a split into parts instead (Videos step 2).
3. Download the original bytes from the interaction attachment's `url` (not the resized `proxy_url`).
4. **Metadata:** read `DateTimeOriginal` and GPS into `images.taken_at` / `gps_lat` / `gps_lon` when present, with coordinates rounded to 2 decimals (about 1 km). Phone photo pickers often remove location, so expect these to be missing. Then strip identifying metadata from the file: camera make/model, serial, software, dates, GPS, IPTC, embedded thumbnails, comments, PNG text chunks, and every XMP property not needed for HDR. Keep `Orientation`, the colour profile and HDR data. Stripping is lossless: no re-encode and no format conversion (`src/media/strip.ts`, tested in `test/strip.test.ts`).
   - **JPEG HDR** (Android Ultra HDR, iPhone HDR JPEG, ISO 21496-1) keeps the gain map image, HDR-only XMP (`hdrgm`, Container directory, Apple `HDRGainMap`) and ISO gain map blocks. The Multi-Picture index and Container directory are rewritten to point at the cleaned gain map. Motion photo video and depth data appended after the images are dropped. Apple's HDR maker note tags are not kept, because Discord deletes JPEG EXIF holding anything but Orientation; EXIF goes before the MPF block so that deletion can't shift gain map offsets.
   - **PNG and WebP** with an orientation tag are rotated in pixels and re-saved losslessly (PNG as PNG, WebP as lossless WebP), because Discord ignores their orientation tags. A lossy WebP grows (about 1.5× on the test file). Animated WebPs, and files that would exceed the size limit, keep the tag. HDR PNGs keep `cICP`.
   - **HEIC/HEIF/AVIF** are stored as-is. Their EXIF and XMP items are overwritten in place at the same length (EXIF becomes Orientation plus Apple HDR tags; XMP becomes HDR-only or an empty padded packet), so gain maps, depth maps, rotation and image data are untouched and no HEVC decoder is needed.
   - **GIF** drops comment blocks and application blocks other than loop settings (`NETSCAPE2.0`, `ANIMEXTS1.0`).
   - **MP4, MOV and WebM** (`src/media/video.ts`) are copied by ffmpeg into a fresh file of the same container: video and audio streams only, no re-encode, with all metadata, chapters, cover pictures and other streams dropped. Rotation lives in the video stream's display matrix, so it's kept. Encoders and cameras can also put arbitrary data in SEI units inside H.264 and HEVC streams: those are filtered from every frame, and HEVC's are also dropped from the `hvcC` setup box, which ffmpeg's filter skips (a first pass writes `moov` last so the box can shrink without moving sample data, then a second pass moves `moov` to the front for streaming). Only codecs we can clean are accepted: H.264, HEVC, VP8 and VP9 video, and AAC, Opus, ALAC or PCM audio; others (AV1, Vorbis) are refused. Known limits: HDR10 mastering-display and light-level SEI go with the rest (the HDR transfer is in the stream header, so it still plays as HDR), and AAC's rarely used data elements aren't inspected. ffmpeg runs with `-xerror`, and the kept video and audio tracks must come out as long as they claim (within 0.1 s or 1%) (a cut-off WebM ends early without an error), so a file cut off partway is refused rather than stored shorter. `bitexact` keeps the output identical for identical input, so repeats in one upload still match by hash. The date taken comes from Apple's `creationdate` (local time with offset) or else `creation_time` (UTC), and the location from the ISO 6709 tag. ffprobe re-reads the result: only muxer tags (brands, handler names, language, duration, a bare `Lavf`) may remain, and no original tag value may appear in the bytes. Files without a video stream are rejected. The image installs Debian's ffmpeg.
   - **Fail closed.** Stripping is a privacy guarantee, so the output is re-read before posting: libvips (`sharp.metadata()`) and `exifr` must find no EXIF tag beyond Orientation (plus the Apple HDR tags in HEIF), no XMP outside the HDR allowlist, no IPTC and no comments. A file that fails this check, or that the stripper can't parse, is rejected with a message rather than posted unstripped.
   - **Display copies (only if needed):** if Discord can't show HEIC inline, store a high-quality JPEG/WebP copy beside the original for the grid, with "Download original" on `/image`. This needs an HEVC decoder, which prebuilt `sharp` lacks.
5. Hash the stripped bytes (sha256): that's what Discord stores, so the hash supports the byte-identical check and repeat detection. Stripping is deterministic, so the same file uploaded again hashes the same. The hash is not an ID: the same file uploaded by two people is two images with separate owners.
   - **Own repeat → reuse.** Before anything is posted, the uploader's own `ok` images are looked up by sha256 (exact match only; no perceptual matching). A file matching one (the oldest, if several) is not posted again: the existing image is filed into each chosen shared gallery that lacks it, under its global name (renamed `-2`… on a clash) with this upload's caption. Fresh files are posted and recorded first, so if that fails no repeat has been filed. The reuse reads the existing images `FOR SHARE`, so a delete waits for it or has already finished; a repeat whose earlier copy was deleted by then is reported as not uploaded ("its earlier copy was deleted during this upload; upload it again") and isn't posted in the same attempt.
   - **Shared repeat → skip that gallery.** A chosen shared gallery that already holds an `ok` image with the same sha256 (from anyone) doesn't get the file; the result says who added the existing entry ("you" for the uploader). A file new to the uploader is still stored and still goes into My uploads and the other chosen galleries.
   - This applies everywhere new files are stored (`/upload`, Add to gallery's Save to gallery, split parts, and the batch upload page), all through `storeReady`, inside the upload queue. Repeats within one upload are still rejected as before. Indexes `images (uploader_id, sha256)` and `images (sha256)` serve the lookups.
6. Post up to 10 files per message to the uploader's storage channel, named `{imageId}.{ext}`, with the suppress-notifications flag so uploads don't ping the user. The message says how many images were uploaded with `/upload`, then a small labelled line with a spoilered tag, `||gimg:v1 u=<uploaderId>||`, so it doesn't confuse the user; with the image IDs in the filenames, the index can be rebuilt by scanning the channel (matching the tag anywhere in the message).
7. Record the IDs and content-scanning flags (`CONTAINS_EXPLICIT_CONTENT`, `_GORE_`, `_SELF_HARM_`). Scanning can finish later, so also update `scan_flags` from `MESSAGE_UPDATE` events. Flagged images render with `spoiler: true` in shared galleries; the uploader sees them unblurred in My uploads.

### 3.3 Fast retrieval

- Store `channel_id`, `attachment_id` and `filename`; the unsigned CDN URL is built from these, so the original message is never fetched.
- Opening a page runs one indexed query for 9 rows. Unsigned URLs in Media Gallery items load, and Discord signs them when the message is sent. If they keep loading after the original links expire (pending check), no refresh is needed per view. Otherwise signed URLs come from a cache valid until each URL's `ex` minus a margin, and misses go in one batched `POST /attachments/refresh-urls` call (9 URLs per call confirmed). Prefetch the next page in the background.

### 3.4 Integrity (Phase 2)

On `MESSAGE_DELETE`, `MESSAGE_DELETE_BULK` or `CHANNEL_DELETE` in a storage channel, or when the bot leaves a storage server: delete the affected `images` rows, their `gallery_images` rows and any queued file removals silently. Matching "bot left server" uses `images.storage_guild_id`, because a user's current storage may have moved. Users whose current storage was that channel or server go back to DMs, so `/storage` and `/upload` never point at a channel that's gone. Server channels are always cached, so their deletes arrive even for uncached messages (`Message` partial). DMs need no handling: only the bot can delete its own DM messages, and it removes their rows itself. Deletes that happen while the bot is offline are missed (accepted).

## 4. Data model

Source of truth: `src/db/schema.ts`.

```text
users            id (snowflake), display_name, avatar_hash, avatar_emoji_id,
                 storage_kind (dm|channel|created_channel), storage_channel_id, storage_guild_id, created_at

images           id (ulid), uploader_id → users, storage_channel_id, storage_guild_id?, message_id,
                 attachment_id, filename, original_filename, mime, size, width, height,
                 sha256 (of stored bytes), scan_flags, status (ok|deleting),
                 taken_at?, taken_at_offset?, gps_lat?, gps_lon?, created_at

galleries        id (ulid), owner_id → users, name, kind (shared|uploads), default_sort, created_at
                 unique (owner_id) where kind = 'uploads'

gallery_members  gallery_id, user_id, role (owner|member), added_by, added_at
                 (not used for kind = 'uploads')

gallery_invites  gallery_id, user_id, invited_by, created_at
                 pk (gallery_id, user_id); grants no access until accepted

gallery_images   gallery_id, image_id, name, caption, added_by, added_at, position
                 unique (gallery_id, lower(name))

public_posts     message_id (pk), channel_id, kind (gallery|image), gallery_id, image_id?, posted_by → users, created_at
                 gallery_id and image_id are deliberately not foreign keys, so a post outlives them

jobs             id, kind, payload, run_at, attempts, locked_at, last_error, created_at
```

- **Global name** = the image's `name` in the uploader's My uploads gallery. No separate column exists.
- Every image has exactly one My uploads row, created at upload and removed only by Delete everywhere.
- Names and captions are set per gallery entry. Renaming in one gallery, including My uploads, never changes another.
- Captions are at most 500 characters; the caption field in forms enforces the same limit.
- Names are at most 80 characters so they fit select-menu labels (100). Clashes within a gallery get `-2`, `-3`… and the reply lists the final names.
- Default name: the filename without its extension. Generic picker names (`image`, `image0`…) use the date taken instead (`2026-11-14 17.42`) when there is one.
- Autocomplete and select menus carry the entry's IDs as their value, never the name. Typed text that looks like an ID counts as one only when no candidate is called exactly that; if one is, it's refused as ambiguous.

## 5. Permissions

| Action | Gallery member | Image uploader | Gallery owner |
|---|---|---|---|
| View gallery, `/image`, Image details | ✓ | | |
| `/upload` into the gallery | ✓ | | |
| Add an existing image (from your own uploads) | ✓ (own images only) | | |
| Remove any image from the gallery | ✓ | | |
| `/share` (invite) | ✓ | | |
| **View together** (gallery page or image) | ✓ | | |
| Rename / edit caption of an entry | | ✓ (must currently be a member) | |
| Delete everywhere (file + all entries) | | ✓ | |
| `/leave` | ✓ | | ✗ — use `/remove gallery` |
| `/remove member`, `/remove gallery` | | | ✓ |

- The owner is also a member, with no extra power over other people's images.
- An uploader who leaves or is removed: their entries stay but are frozen until they're added back.
- My uploads: only its owner sees it. It can't be shared, left or removed. "Remove" there means Delete everywhere.
- Viewing an image requires being its uploader, or a member of a gallery containing it.
- Exception: anyone who can see a posted gallery or image in a channel can browse it read-only through that message, without becoming a member (§6, View together).

## 6. Commands and interactions

All replies use Components V2 (`IS_COMPONENTS_V2`) and are ephemeral, except View together.

### `/create name:`
Creates a shared gallery and makes you its owner.

### `/galleries`
Lists pending invites first (each with **Accept** / **Decline**), then My uploads, owned galleries and shared galleries, with image and member counts. A select menu opens one. Someone with no invites, uploads or galleries yet is pointed to `/help`.

### `/help`
A beginner's manual. It opens on Getting started (`/create`, `/upload`, `/share`), with a topic menu that swaps the page in place: Galleries, Uploading photos and videos (including `/batch-upload`), Viewing and posting, Sharing, Where photos are stored, and Add to gallery. The text lives in `src/bot/views/help.ts`; a command or button that changes what users do needs its page updated there.

### Gallery view (≈13 of the 40 components a message allows)
```text
Container
  Text: "## Trip to Kyoto" + "-# Page 2 of 7 · Newest first · By Alice" + "-# Numbered left to right, top to bottom."
  Media Gallery: 9 items (alt text = name · caption · uploader)
  Action row: [◀] [2 / 7] [▶] [⇅ Newest] [View together]
  Action row: select "Filter by member…" (shared galleries with 2+ uploaders, or while filtered)
  Action row: select "Image details…"
```
- Button IDs encode state as `g:{galleryId}:p:{page}:s:{sort}`, plus `:u:{userId}` when filtered by member, so nothing is held in memory. The jump form is `gj:{galleryId}:{sort}[:{userId}]` and the member menu `gf:{galleryId}:{sort}` (value = user ID or `all`). IDs without a filter part show everyone, so older buttons keep working; a filter part that isn't a Discord user ID (17–20 digits) counts as no filter.
- `2 / 7` opens a "jump to page" form. `⇅` cycles Newest → Oldest → Name A–Z.
- "Filter by member…" shows only the entries uploaded by the picked member; **Everyone** (first, value `all`) clears it. The other options are everyone with a live entry in the gallery, former members included, by name (case-insensitive): label = display name, description = "N images", icon = their avatar emoji when they have one. Past 24 members it keeps the 24 with the most images (ties by name), always including the active filter's member. The active option (or Everyone) is preselected. The menu appears in shared galleries with at least 2 uploaders, or whenever a filter is on so it can be cleared; My uploads never shows it and ignores a filter in an ID. Picking goes to page 1 and keeps the sort; paging, the jump form, sort and the next-page URL prefetch all keep the filter, and counts and pages are of the filtered set. The header adds ` · By <name>` after the sort; a filter with no live entries left shows "No images by <name>." and still offers the menu, listing that member (preselected, "0 images") in the 24th member slot if needed. A member with no user record is called "this member".
- Full pages are a 3×3 of squares. A partial last page uses Discord's layout for that count (3 is one large plus two small, 4 is a 2×2) with no padding.
- "Image details…" lists the page's images in grid order. Icon = uploader's avatar emoji, label = grid position and entry name (`4 · Golden hall`) so options can be matched to the unlabelled grid, description = caption · uploader (truncated to 100). Picking one opens `/image`.
- Every grid that a numbered menu or list refers to (gallery view, `/upload` result, `/add` picker) has the fine-print line "Numbered left to right, top to bottom." under its header. Empty pages leave it out.

### `/upload`
A form with:
1. Files (1–10, `file_types: ["image", "video"]`). The field description also points to `/batch-upload` when uploading more than 10 files.
2. Galleries (multi-select of galleries you belong to). My uploads is always included.
3. Caption (optional, copied to each new entry).

Reply: a numbered preview strip and "Name images 1–5" / "6–10" buttons, for the newly stored files only. Files already uploaded (§3.2 step 5) are listed under **Already uploaded** (`<filename>: already uploaded as **<name>**`, then `; added to <galleries>` only when it went into a gallery newly), and each gallery that already held a file under **Already in a gallery** (`<name> is already in <gallery> (added by <who>), so it wasn't added again`). Each section lists at most 10 lines, then "…and N more", with filenames cut to 40 characters and names and galleries to 60, and the two share whatever room the rest of the result leaves under Discord's 4,000 characters. Repeats whose earlier copy was deleted appear in **Not uploaded** with the other rejected files. When every file was a repeat, nothing is posted and the reply is headed **Nothing new uploaded**, with those sections and no preview strip or naming buttons. Each opens a form of up to 5 text fields labelled `Image n`, with the original filename as the description and the filename-based name prefilled. A submitted name is written to every entry this upload created: My uploads (the global name) and each selected gallery. Skipping keeps the filename-based names.

The gallery picker shows the 25 most recently used galleries. `/upload` can also take a `gallery:` autocomplete option to preselect one.

### `/batch-upload [gallery:]`
Replies ephemerally with a private single-user **Open batch uploader** link button (`${PUBLIC_URL}/u/<token>`), never posted publicly. The link holds a 256-bit random token bound to the user, expires after 30 minutes of inactivity or 2 hours overall (or immediately on **Close link**), and on `GET /u/<token>` sets an `HttpOnly; SameSite=Strict` session cookie (`Secure` over HTTPS) scoped to `Path=/batch/s/<session id>` and serves a same-origin landing page (`/batch/landing.js` plus a fallback link) that navigates to `/batch/s/<session id>` so browsers send the Strict cookie even from a cross-site Discord link. The page and its API (`/state`, `/start`, `/file`, `/flush`, `/close`) all live under that path and answer 401 unless the cookie belongs to that session, so opening a second link in another tab never replaces the first tab's cookie. The session id is a random UUID; only the shared assets (`/batch/app.js`, `/batch/app.css`, `/batch/landing.js`) sit outside it. All requests are paired with `X-CSRF-Token` and strict `Origin` checks on mutations, `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, and a strict CSP without `'unsafe-inline'`.

The small web page is strictly for batch uploads (no gallery browsing, no login):
- Pick or drag-and-drop any number of photos and videos in one uninterrupted selection, choose target shared galleries (all galleries the user can upload to, preselected when opened with `gallery:`), add an optional shared caption, and optionally edit each queued file's name before uploading (untouched files keep the server's filename/EXIF default).
- Runs upfront type/size checks and shows per-file progress. Files upload one at a time, are received to a temp file on disk, have private metadata stripped (`prepareMedia`), are staged temporarily on disk (keeping memory bounded on 512 MB), and auto-flush to the user's Discord storage in batches of up to 10 files, with a 25 MiB batching threshold (reusing the upload queue, storage re-checks, duplicate detection across the run, and DB recording): files are grouped until the next one would pass 25 MiB, and a single file (or split part) over 25 MiB, up to the per-file cap, is sent alone in its message. The page caps each file at 50 MiB even where the destination allows more (level 3 servers, 100 MiB), because a single large send costs several times its size in memory on the 512 MB VM; `/upload` keeps the full limit. The page reports the capped limit as `storage.sizeLimit` and skips bigger files before sending them; on a destination that allows more than 50 MiB, a file over the cap that still reaches `/file` is rejected with a pointer to `/upload` (elsewhere the destination's own limit and wording apply). Videos (MP4, MOV, M4V or WebM, up to 500 MiB) are the exception: they're split into parts instead, as described below. A flush holds its files in memory more than once, since Discord's client library needs each file as a Buffer and the multipart send copies them again: a 100 MiB send measured about 380 MB of RSS growth on the 512 MB VM, 25 MiB about 50 MB. Sharp's operation cache is turned off, because with gain-map JPEGs each cached metadata read kept about 5 MiB that the cache's memory limit doesn't count. Temp files are deleted immediately after each flush or on error/expiry/close; closing, replacing or expiring a link also stops any file body it is still receiving.
- When the VM's `MemAvailable` drops below 100 MiB, `/file` and `/flush` answer 503 `SERVER_BUSY` with `Retry-After: 30` without reading the file or sending anything; staged files stay staged. The page treats it like any lost reply: it retries, then pauses with **Resume**.
- The server logs one JSON line per event to stdout: link opened and ended (with why), run started, each file (extension, size, outcome, receive and prepare times, memory; never the filename), each send to Discord (files, size, time, memory before and after), busy refusals, and errors. Each file's line also records the memory change after each preparation step (read, strip, verify, extract, write), the heap reserved, how much of the memory is anonymous and how much is file-backed, and for a JPEG a size-only summary of its metadata (EXIF, XMP and APP2 sizes, the number of secondary images, and the bytes after the image). A memory line comes every 30 seconds while a link is open (every 10 minutes otherwise), and a `mem.low` line naming the biggest processes when `MemAvailable` falls below 120 MiB; memory lines include the heap reserved and the anonymous/file-backed split. Startup, Discord gateway errors and disconnects, and crashes log memory too. `/upload` logs an `upload.prepare` line per file with the same step breakdown (strip, verify, extract).
- One upload runs per link at a time. Starting while another is still running (say, in another tab) asks before stopping it; files it hasn't saved yet are discarded, and the stopped tab stops sending files and puts the ones it hadn't saved back in its queue. Each queued file carries a random key sent as `X-File-Key`; the server remembers the outcome of the link's last 20 keys along with the run each belongs to, so a file resent for the same run gets its first result back (including any batch it saved) rather than being processed again, even after a newer run has taken the link over. The page retries a file or the final save whose reply was lost (network error, unreadable reply, or a 5xx other than a failed save) after 1, 2 and 4 seconds; the final save is likewise replayed by run. If every retry fails, the page never guesses: it pauses the run with "Lost connection to the server. Nothing has been lost: press Resume to continue where it stopped." and **Resume** resends the same file (or final save) and carries on with the same run.
- Repeats (§3.2 step 5) work as in `/upload`: a staged file the uploader already stored isn't sent again. Its row shows as done with **Already uploaded as <name>** (the `/file` reply and `batch.file` log say `repeat` when that file's own flush reused it), the summary counts them separately ("N already uploaded", or "Nothing new uploaded · N already uploaded" when nothing new was stored) and lists "already in a gallery" notes beside the name-clash notes, and "Saved to" names only places that got a new or reused entry (hidden when none did). A flush where every file was a repeat posts nothing (`messageId: null`). Session totals (in `/file` replies and `/state`) count repeats in `repeats`, single files and split parts alike. A repeat whose earlier copy was deleted during the upload is shown as skipped with that reason and counted as rejected. The `batch.flush` log line includes a `repeats` count.
- Oversized videos are split automatically, as `/upload`'s Split button does (Videos step 2). A video the bot can split (by the page's file type `video/mp4`, `video/quicktime`, `video/x-m4v` or `video/webm`, or extension .mp4, .mov, .m4v or .webm; other videos over the limit, such as .avi, are skipped as before) over the page's per-file limit and at most 500 MiB is sent anyway, marked `X-File-Kind: video`; the page warns "Over the 50 MB per-file limit (180 MB) — will be split into about 8 parts." using the bot's estimate at the 25 MiB part size, and reads the 500 MiB ceiling and the part size from `storage.maxSplitBytes` and `storage.splitPartBytes` in `/state`, `/start` and the storage-changed reply. A video over 500 MiB is skipped ("… over the 500 MB the bot can split"), and so is any other file over the limit. The server receives such a video to disk (up to 500 MiB, never into memory), confirms from its first bytes that it is a video (anything else over the limit is rejected as before), and, in the upload queue, cuts it at keyframes into cleaned parts aimed at 25 MiB (the page's per-file limit when that is lower): cleaning a part holds it in memory about three times over and sending it costs several times its size, so parts aim at the page's 25 MiB send budget, unlike `/upload`'s parts, which aim at the full limit. 25 MiB is a target, not a ceiling: where keyframes are far apart a part can come out up to the page's per-file cap (50 MiB at most), and it's then sent alone like any single file over 25 MiB. A video with more than 3 million packets is refused ("has too many frames to split safely"), since planning the cuts holds about 30 bytes per packet in memory. The received original is deleted as soon as it's cut. Each part is then staged like a file of its own, in order: named "Name (part n of N)" (from the custom name or the filename/date default), with the run's caption and galleries and the original's date and location, checked against earlier files of the run (a part equal to one is rejected, "the same video as file k", and the rest still go), and sent in the usual batches (at most 10 files, grouped up to the 25 MiB batching threshold; a part over 25 MiB, up to the per-file cap, is sent alone), so a send never holds more than a normal batch or a single file at the cap. The `/file` reply is `status: 'split'` with every part's id, name, size and status (`staged`, `stored`, `repeat` or `rejected` with a reason); the row shows **Splitting…** while it runs, then **Split into N parts**, lists rejected or already uploaded parts under it ("Part 3: the same video as file 2"), and is done once every other part is stored. Totals and the summary count parts, not the source video. A video that can't be split is rejected with the reason (cut off, unreadable, keyframes too far apart), or "couldn't be split". The `batch.file` line says `outcome: 'split'` with the part count (`outcome: 'flushFailed'` with the part count when a send failed partway). If a send fails partway through a split, the 502 `BATCH_FLUSH_FAILED` reply still carries the batches stored earlier in that request (`flushedBatches`) and every part's status at that point (`parts`: stored, repeat and rejected as above, and `failed` for parts in the failed send or never sent); the page fills in the split row from `parts` (failed parts read "Part n: <the save error>", and the row shows as an error, "Partly saved: k of N parts"), counts the stored batches, then handles the failure as usual. Parts staged by a split and caught in a later failed send (another file's or the final save) are shown the same way, as failed, not rejected. If the storage changes during a split request after it stored something, the 409 `STORAGE_CHANGED` reply carries that request's `flushedBatches`, plus `parts` (unstored parts `failed`, "storage changed; upload the rest again") when some of the video's own parts were stored; a keyed retry gets the same reply. The page counts the batches and, with `parts`, keeps that row partly saved instead of queueing the whole video again (which, cut at a new limit, could store parts twice); without them the video is requeued. Likewise, when a storage change ends the run later (another file's send or the final save), a split row with some parts saved isn't requeued: its unsent parts fail with the same text, while other unsaved files and split rows with nothing saved go back in the queue. A retried request replays the split result (or that failure) without splitting again. Temp space for one split is the original plus its parts (about 1 GiB at most).

### `/add gallery:`
Buttons: **Upload new** (opens the `/upload` form preset to that gallery) · **Batch upload** (opens the `/batch-upload` web link preset to that gallery) · **Pick from my uploads**.

- Pick from my uploads shows your My uploads grid with a multi-select "Add to *gallery*…" (up to 9, the current page).
- Picking adds the images at once under their global names (`-2`… on a clash). The reply lists the new entries with "Name images 1–5" / "6–9" (forms prefilled with those names), **Add more** and **Open gallery**. Names are written only to the new entries. If some were removed since the list was shown, a Name button shows the list again with new numbers instead of opening a form. Opening a form never waits on database writes, so it stays inside Discord's 3 seconds.
- The picker pages through only the uploads not already in the gallery (grid, page count and menu alike). Menu options are numbered by grid position.
- The image view's **Add to gallery**: pick a gallery (ones you're in that don't hold it yet). The image is added under its global name and opens in that gallery, where **Rename** names it there.

### `/image name:`
- Autocomplete searches entry names across every gallery you can access, shown as `Gallery › name · uploader`. My uploads entries appear only in your own results.
- Display: a Section with the uploader's avatar as the thumbnail, plus entry name, caption, `-# Uploaded by … · date · size`, and `-# In: …` listing only galleries the viewer can access. The original filename is shown only to the uploader, since it may reveal what they renamed away. The full image appears below.
- Buttons depend on who's viewing:
  - Uploader who is a current member: **Rename · Edit caption · Add to gallery · Remove from gallery · Delete everywhere**
  - Other members: **Remove from gallery**
  - In My uploads: **Rename · Edit caption · Add to gallery · Delete everywhere**
- Delete everywhere asks for confirmation first.

### `/share gallery: user:`
Any member. Creates an invite, not a membership. The bot DMs the invitee: "*sharer* invited you to *gallery*", with **Accept** / **Decline** buttons. Accepting makes them a member and opens the gallery; declining deletes the invite. Either way the DM loses its buttons. An invite answered from `/galleries` or cancelled by the owner leaves the DM's buttons in place (the bot doesn't keep the DM's message ID); pressing one then closes the DM with a note that the invite is gone. If the DM can't be delivered, the invite still appears in their `/galleries`, and the reply says so. The sharer's reply always includes the app's user-install link to pass on, since someone without the app can't run its commands. Re-inviting a pending user doesn't send a second DM. Bots can't be invited.

### `/leave gallery:`
Members only (autocomplete lists galleries you can leave). Opens a confirmation form. If you have uploads there, it has a checkbox: "Also remove my N uploads from it". Owners get "Owners can't leave. Use `/remove gallery` instead."

### `/remove member gallery: member:`
Owner only (autocomplete lists only galleries you own). `member:` autocompletes the gallery's members, then pending invitees marked "(invited)". This isn't Discord's user picker, because in DMs that picker only finds people in the conversation. Removes the member and keeps their entries, which become frozen; the reply says how many. Picking an invitee cancels the invite. The owner can't remove themselves.

### `/remove gallery gallery:`
Owner only. A form asks you to type the gallery name to confirm (case and outer spaces don't matter). Deletes the gallery and its entries. Files are untouched: they belong to their uploaders and stay in their My uploads.

### View together
A **View together** button on the gallery view and on `/image`, available to any member, posts a public copy to the current channel so people can browse together.

- **Gallery post:** the same grid, page buttons, sort and "Image details…" menu, starting on the page the poster was on (with the same sort and member filter), with "Posted by …" in the header. Anyone who can see the message can page, sort and change the member filter, even if they aren't in the gallery; the message updates for everyone, so the channel sees the same page. The page indicator is disabled (no jump form). "Image details…" opens the details privately for whoever picked it: the full image view for gallery members, otherwise read-only (name, caption, uploader, date). A **Close** button takes the place of View together. A posted My uploads is titled "*poster*'s uploads". Posted IDs: `post:g:{galleryId}:{page}:{sort}[:{userId}]` on the View together button, `pg:{page}:{sort}` or `pg:{page}:{sort}:u:{userId}` on the page buttons, `pg:{page}:{sort}:at[:{userId}]` on the disabled indicator (which does nothing), and `pf:{sort}` on the member menu.
- **Image post:** the image with its entry name, caption, uploader, the gallery it's from and who posted it, plus **Close**. **View together** sits after the image view's other actions (on a second row when there are already five).
- **Close** works for the poster or any current gallery member. It deletes the message first, then the record, so a failed delete leaves the post closable. The poster can close a post even after it's no longer available.
- Each post is recorded in `public_posts`, with no foreign keys to the gallery or image so a record outlives them. Every press on a posted message looks it up and checks that the gallery (and for image posts, the entry) still exists and that the poster still has access; otherwise it replies "This post is no longer available." So removing a gallery, removing an image or removing the poster ends their posts without the bot needing to delete messages.
- Flagged images are always spoilered in posts, including posted My uploads. If Discord flags an image after it was posted, the bot re-renders the posts showing it (image posts of it, and posts of galleries holding it). It can only edit a post through the interaction token from the post's latest press, which lasts 15 minutes, so later flags show up on the next page or sort. The re-render keeps the post's current page, sort and member filter, held with that token in memory. Scanning normally finishes seconds after upload, well within that window. Original filenames and the other galleries holding an image never appear.
- If the server blocks external apps from posting publicly, Discord shows the post only to the poster; a private follow-up explains why and suggests a DM or group chat.

### Phase 2 additions
- **`/storage`:** shows the current location, and **Use my DMs** when it's a channel. A channel is picked by running `/storage` in its server, because a bot can't list a user's servers: there it offers a channel picker (text channels), checks the bot's and the user's permissions, then asks for confirmation, warning that everyone who can see the channel will see new uploads. In a server without the bot it links to adding the bot to that server (View Channel, Send Messages, Attach Files, Read Message History); in DMs it says to run it in the server. The channel is checked again before each upload, since access can change. **Create a private channel for me** opens a form with the channel name (prefilled `gallery-<username>`, editable) and a note that server admins can see it too. Submitting creates it with `@everyone` denied View Channel and the bot and user allowed in, and makes it the user's storage at once. It needs Manage Channels and Manage Roles for the bot, asked for only then through a re-add link rather than on every install, and Manage Channels for the user. There's at most one created channel per user per server, found by the user mention in its topic: once it exists the button becomes **Use #name again** (or disappears while it's the storage). After choosing or creating a channel, `/storage` shows the result with **Change storage** and **Use my DMs** instead of the picker. Switching away leaves the channel in place.
- **Add to gallery (right-click):** in a message's Apps menu (right-click, or long-press on mobile), anywhere the app can be used. On a message holding the user's own stored images, a form picks one gallery and adds them as they are, with no copy, followed by `/add`'s naming buttons. Any other message's images are copied into the user's storage like an upload: attached image files first, then images shown from links (an embed's image, or else its thumbnail), at most 10. The form has the gallery list and a caption prefilled "From <author>" (empty for the user's own messages); the upload result and naming step follow, and it runs in the upload queue. The images are remembered between the right-click and the form for 30 minutes, since the bot may not be able to read the message again; a restart in between means right-clicking again.

## 7. Background jobs (Postgres-backed queue, resumable)

- **Delete everywhere.** Deleting one image is one API call, so it runs inline: mark the image `deleting` (hidden at once), then delete its storage message, or edit it to drop just this attachment when the message holds other live images, then delete the rows. If the call fails or is rate limited, a job retries it. Deletes never use bulk delete, so the 14-day bulk limit doesn't apply. Multi-image deletes ("delete my data", Phase 2 storage changes) queue one job per image, roughly 1 per second per channel.
- **Avatar emoji.** At upload time, if the uploader's `avatar_hash` changed or they have no emoji, resize the avatar to 128×128 (under 256 KiB) and create an app emoji `u_<userId>`, deleting the old one. Emoji routes have strict rate limits, so emojis are never created during viewing. The cap is 2,000 app emojis: when creating one hits it, the emoji of the user who has gone longest without uploading is removed (views stop using it first, as when replacing one) and the create is retried.
- **Display name refresh.** Update `users.display_name` and `avatar_hash` from any interaction by that user.

## 8. Limits to design around

| Limit | Value |
|---|---|
| Components per message | 40 |
| Text per message | 4,000 chars |
| Media Gallery items | 1–10 |
| Form top-level fields | 5 |
| File upload field | 0–10 files |
| Select options | 25; label and description 100 chars each |
| `custom_id` | 100 chars |
| Interaction reply / token | 3 s / 15 min |
| Upload size | Discord documents 20 MiB per file (since September 2026, higher in boosted servers) and 25 MiB per message, but accepted a 48.8 MB, 10-file bot message (20 Nov 2026) and four 19 MiB files in one message, while refusing a single 22 MiB file in the bot's DM even though the interaction reported 25 MiB (22 Nov 2026). So the per-file limit is what counts: the bot allows 20 MiB per file (50 and 100 MiB in level 2 and 3 servers, not yet confirmed). Uploads are processed one at a time, and one holds at most 250 MiB until posted, since the bot runs on 512 MB; files past that total are refused, which only happens in boosted servers |
| App emojis | 2,000 |

## 9. Phases

### Phase 0: Spike (done)

Confirmed on Android, 16 Nov 2026:
- A 9-item Media Gallery is a 3×3 of square crops; 3 items show as one large plus two stacked.
- Unsigned CDN URLs in Media Gallery items load, and Discord stores them signed. One `refresh-urls` call refreshed 9 URLs.
- AVIF displays. JPEG orientation 1–8 displays upright. PNG and WebP orientation tags are ignored; rotating their pixels fixes it.
- App emojis render inline and as select-option icons. The select menu opens as a bottom sheet.
- Discord's only change to stored files was deleting maker-note EXIF from JPEG (no longer written). AVIF was unchanged.

Open checks. None blocks starting Phase 1:

| Check | Needed by | If it fails |
|---|---|---|
| Unsigned URLs still load after the original links expire (after 17 Nov 13:10 UTC) | Step 4 | `refresh-urls` on every view (§3.3) |
| Desktop and iOS display | Step 4 | Adjust layout per client |
| The bot can DM a user who only user-installed the app and shares no server with it | Step 3 | Require a shared server, or Phase 2 storage, for those users |
| Discord sets content-scan flags on images in a bot DM | Step 3 | Spoiler rule can't rely on Discord's flags for DM storage |
| HEIC displays inline | Step 3 | Display copies (§3.2) |
| What a real phone photo delivers through the upload form (format, HDR, metadata; iOS may convert HEIC to JPEG) | Step 3 | Document the limitation; look for another upload path |
| Real bot upload size limit in DMs | Step 3 | Adjust the limit message |
| Real HDR photo from a phone survives stripping | When one is available | Fix the stripper for that layout |
| Stored files are byte-identical (hash check from an unfiltered network) | Step 9 | Investigate what Discord changes |

### Phase 1: MVP (DM storage)

Each step ends with something to try in Discord.

| Step | Scope | Status |
|---|---|---|
| 0 | Repo scaffold: Postgres + Drizzle schema and migration, metadata stripping with tests, minimal bot with `/ping` and command registration | Done |
| 1 | Data and permissions: user records, galleries, members, invites, the automatic My uploads gallery, and the §5 rules, tested against Postgres (`src/core/`, `test/db/`) | Done |
| 2 | `/create` and `/galleries`: create, list and open a gallery (empty view) | Done |
| 3 | `/upload`: form, metadata stripping, posting to the bot DM, database records, naming step, avatar emoji | [PR #3](https://github.com/gyoumi/discord-gallery/pull/3) |
| 4 | Gallery view: 3×3 grid, paging, sort, URL freshness, "Image details…" menu (opens a read-only image view; step 5 adds its buttons) | [PR #4](https://github.com/gyoumi/discord-gallery/pull/4) |
| 5 | `/image` and image actions: rename and edit caption (uploader only), remove from gallery, Delete everywhere with the background queue | [PR #5](https://github.com/gyoumi/discord-gallery/pull/5) |
| 6 | `/add`: pick from My uploads with per-gallery naming | [PR #6](https://github.com/gyoumi/discord-gallery/pull/6) |
| 7 | Sharing: `/share` invites with Accept/Decline, `/leave` (optionally removing your images), `/remove member`, `/remove gallery` with confirmation | [PR #7](https://github.com/gyoumi/discord-gallery/pull/7) |
| 8 | View together (formerly Post here): public gallery and image posts that anyone in the channel can browse | [PR #8](https://github.com/gyoumi/discord-gallery/pull/8) |
| 9 | Deploy: host off the corporate network, move the database to Supabase, keep the bot running | [PR #9](https://github.com/gyoumi/discord-gallery/pull/9) |

### Phase 2: Storage options and integrity
`/storage` with the server channel option and its permission checks, delete reconciliation (§3.4), the Add to gallery right-click command, avatar emoji eviction. Step PRs targeted the `phase-2` branch, which merged into `main` with [PR #22](https://github.com/gyoumi/discord-gallery/pull/22) (20 Nov 2026). Review there also capped one upload at 250 MiB in total (§8).

| Step | Scope | Status |
|---|---|---|
| 1 | `/storage` with an existing server channel: picker, permission checks, install link, uploads posted there with the server's boost-level size limit, scan flags from server channels | [PR #12](https://github.com/gyoumi/discord-gallery/pull/12) |
| 2 | `/storage` "create one for me": a private channel, `#gallery-<username>` unless renamed in the form | [PR #15](https://github.com/gyoumi/discord-gallery/pull/15) |
| 3 | Integrity (§3.4): storage message, channel and server deletes | [PR #16](https://github.com/gyoumi/discord-gallery/pull/16) |
| 4 | ~~Image details (right-click)~~ Skipped: gallery views and posts already have the "Image details…" menu, and `/image` finds photos by name | |
| 5 | Add to gallery (right-click) | [PR #20](https://github.com/gyoumi/discord-gallery/pull/20) |
| 6 | Avatar emoji least-recently-used eviction | [PR #21](https://github.com/gyoumi/discord-gallery/pull/21) |

### Videos
Videos go through the same upload, galleries and views as photos, and are stored as uploaded.

| Step | Scope | Status |
|---|---|---|
| 1 | MP4, MOV and WebM in `/upload` and Add to gallery: metadata stripped with ffmpeg stream copy (no re-encode), date and location kept privately like photos, videos over the size limit refused | [PR #25](https://github.com/gyoumi/discord-gallery/pull/25) |
| 2 | Splitting: a video over the size limit and at most 500 MiB gets a **Split NAME into about N parts** button on the upload result, in both `/upload` and Add to gallery, for an hour and only for the uploader. The bot downloads it to disk, lists its keyframes and frame sizes, and ffmpeg cuts it at keyframes without re-encoding, aiming at 90% of the limit (less if a part still comes out too big) and always making at least two parts. A video that ends early is refused, as in step 1. Each part is cleaned like any other video. Parts become separate entries named "Name (part 1 of N)" with the same caption and the original's date and location, posted at most 10 files and 250 MiB per storage message (§8), each batch with its own result | [PR #26](https://github.com/gyoumi/discord-gallery/pull/26) |

### Batch upload
Uninterrupted selection of an arbitrary number of photos and videos via a single-purpose web page, flushed to Discord storage in batches of up to 10 files, grouped up to a 25 MiB batching threshold (a single file up to the per-file cap goes alone).

| Step | Scope | Status |
|---|---|---|
| 1 | Small web frontend for batch uploads via `/batch-upload` and `/add`: built-in Node HTTP server on `PUBLIC_URL` / Fly `[http_service]`, short-lived single-user token links (`HttpOnly` cookie + CSRF + strict CSP), streaming per-file metadata stripping and disk staging, auto-flushing batches of up to 10 files / 25 MiB to Discord storage | In progress |

### Before going public
Production Discord app, terms of service and privacy policy, a "delete my data" command.

Not started. Open questions, each with the recommendation first:

1. **Production app:** the separate apps exist (§2). Still open is whether to turn on Public Bot so anyone can add it, or keep installs to people the owner adds; recommended to keep them restricted until the rest of this list is done. Public or not, the terms and privacy links go in the Developer Portal.
2. **Order:** "delete my data" first, then the terms and privacy pages, so the policy can describe deletion as built. Alternative: draft the pages first and finish them once deletion is built.
3. **What "delete my data" removes:** all of the user's database records, and the files the bot still tracks. Their images leave every gallery, other people's included, and their storage messages still in the database are deleted through the job queue (§7). Galleries they own are deleted, while members keep their own images in My uploads. Their memberships, invites, post records and avatar emoji go too. Alternative: forget the user in the database only, which leaves bot-posted files in DMs the user can't clear.
   - Not covered: files in servers the bot has left were already forgotten (§3.4), so they stay on Discord, and server admins can still delete them. A storage message the bot can no longer reach is forgotten without being deleted. View together messages are deleted only where the bot can still reach them; the rest stay, as do other people's posts that showed the user's images, and they may keep showing those images until their links expire. Invite DMs aren't tracked, so they stay; their buttons say the invite is gone (§6 `/share`).
   - Channels the bot created for storage (at most one per user per server): recommended to leave them in place, as switching storage does, since they may hold other messages. Alternative: delete them too.
4. **Confirmation:** a danger button under a count, such as "132 images, 3 galleries (1 shared with 4 people)". Alternative: a form where the user types "delete".
5. **Command name:** `/delete-my-data`. Alternative: `/data delete`, leaving room for an export.
6. **Where the pages live:** GitHub Pages from a small public repo, since this repo is private. Alternatives: a public Notion or Google Doc, or pages served by the bot, which would add a web server. The policy needs an operator name and contact email.

### Later
"Date taken" sort and a location tag/filter using `taken_at` and `gps_*` (city names from an offline dataset such as GeoNames, so coordinates never go to a third party); custom reordering using `position`; download all images by a member (from the member filter); ownership transfer; self-hosted Docker image.
