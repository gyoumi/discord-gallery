# Discord Gallery Bot — MVP Spec

Status: draft, 16 Nov 2026. UI mockups: `gallery-mockups.html` (step 4's button set is superseded by §5).

## 1. Principles

- Images are stored only on Discord, in each uploader's own storage channel. The bot organises them: the database holds metadata and pointers, never image bytes.
- Galleries are lists of references. One image file can appear in many galleries.
- Every bot reply is ephemeral (only the person who ran the command sees it). Every button, menu and form submission re-checks permissions on the server.
- Minimal visual clutter: the gallery view is a plain 3×3 grid with no labels.

## 2. Stack

- TypeScript on Node 24 LTS, **discord.js 14.28** (stable; v15 is dev-only).
- Postgres via Drizzle (postgres.js driver, drizzle-kit migrations) for data and the job queue. Local development runs Postgres 17 in docker compose. Production uses a managed Postgres (Supabase planned) so data survives moving the bot between servers; through Supabase's transaction pooler (port 6543) prepared statements are off. An in-process LRU cache for signed URLs is enough at friends scale; swap in Redis when sharding.
- The bot must run off networks that filter `cdn.discordapp.com` (the development Mac's corporate proxy blocks attachment downloads).
- Code lives in the private repo `discord-gallery` (name can change later). Development uses the existing PhotoGallery Discord app; a separate production app comes later.
- App installable to both servers and users (guild install + user install). Commands work in servers, the bot's DM, and other DMs/group DMs. Storage needs the bot present in the target server or DM.
- Intents: `Guilds`, `GuildMessages`, `DirectMessages` (for message delete and update events in storage channels). No privileged intents.

## 3. Storage

### 3.1 Location (per user, set with `/storage`)

| Kind | Setup | Notes |
|---|---|---|
| DM with the bot (default) | None | Bots can't post in other DMs or group DMs |
| Existing channel | Channel picker or pasted link | Bot needs View Channel, Send Messages, Attach Files, Read Message History. Check the user can view and send there (Get Channel Member Permissions) |
| Server link | Bot creates a private `#gallery-<username>` channel, `@everyone` denied, bot and user allowed | Bot needs Manage Channels and Manage Roles. Check the user has Manage Channels (Get Guild Member Permissions). If the bot isn't in the server, reply with an install link pre-selecting it |

Changing storage only affects new uploads.

### 3.2 Upload pipeline

1. Defer the reply (3-second limit).
2. Validate type and size. Don't hard-code the limit: read `attachment_size_limit` from the interaction payload when storage is the current channel or DM, and for storage elsewhere use that server's boost tier (confirm the real bot limit for DMs and unboosted servers in the Discord spike). Files are never compressed or converted to fit: anything over the storage channel's limit is rejected with a message suggesting a boosted server as storage.
3. Download the original bytes from the temporary interaction attachment URL (`url`, not the resized `proxy_url`) and hash them (sha256).
4. **Metadata:** read `DateTimeOriginal` and GPS coordinates into `images.taken_at` / `gps_lat` / `gps_lon` when present. Coordinates are rounded to 2 decimals (about 1 km) before saving; exact positions are never stored. Then strip all identifying metadata from the file: EXIF (camera make/model, serial, software), GPS, IPTC, embedded thumbnails, comments, PNG text chunks, and every XMP property not needed for HDR. Keep what's needed to display the photo as shot: `Orientation`, the colour profile, and HDR data. Strip losslessly with no re-encode and no format conversion: the stored file is the original minus metadata. Discord doesn't reliably strip metadata from file attachments, and phone photo pickers often remove location before upload, so expect these fields to be missing on some images.
   - **HDR is kept.** JPEG gain-map photos (Android Ultra HDR, iPhone HDR JPEG, ISO 21496-1) keep their gain map image, the HDR-only XMP (`hdrgm`, Container directory, Apple `HDRGainMap`), and ISO gain map blocks. Everything else in those blocks is dropped. Apple's HDR headroom/gain maker note tags (used by pre-iOS 18 HDR JPEGs) are not kept: Discord deletes JPEG EXIF holding anything but Orientation (measured: an EXIF block with only the maker note disappeared, file 114 bytes smaller). EXIF is always placed before the MPF block so a Discord deletion can't shift the gain map's offsets. The Multi-Picture index and the Container directory are rewritten to point at the cleaned gain map. Motion photo video and depth data appended after the images are dropped. HDR PNGs keep their `cICP` colour info.
   - **PNG and WebP rotation:** Discord's Android app ignores orientation tags in PNG and WebP (measured). JPEG orientation displays correctly in all 8 cases, and HEIF/AVIF rotation is part of the image itself. So tagged PNGs and WebPs are rotated in pixels and re-saved losslessly: PNG as PNG, and WebP as lossless WebP. Every decoded pixel is kept, so there's no added quality loss, but a lossy WebP grows (about 1.5× on the test file). Animated WebPs keep the tag. If the lossless file would exceed the upload limit, keep the tag instead.
   - **HEIC/HEIF/AVIF are stored as-is.** Their EXIF and XMP live in separate items, so the bot overwrites those items in place at the same length: EXIF becomes Orientation plus Apple HDR tags, XMP becomes HDR-only or an empty padded packet. No other byte changes, so gain maps, depth maps, rotation and image data survive untouched, and no HEVC decoder is needed.
   - **GIF:** comment blocks and application blocks other than the loop settings (`NETSCAPE2.0`, `ANIMEXTS1.0`) are dropped; frames are untouched.
   - **Validated locally** (`spike/metadata`, 122/122 checks; ported to `discord-gallery/test/strip.test.ts`, 53 tests including GIF and GPS rounding): JPEG in all 8 orientations plus progressive, PNG, WebP, GIF, a hand-built Ultra HDR JPEG with Apple maker note and motion photo trailer, and AVIF (same container as HEIC). Image data is byte-identical (rotated PNG/WebP: pixel-identical after rotation), colour profiles are kept, files display upright, and the gain map pixels and HDR render are identical before and after. Nothing leaks: camera/serial, date, GPS, thumbnails, XMP, IPTC, comments, private maker note tags, motion video.
   - Not yet tested on real phone files: an iPhone HEIC, iPhone HDR JPEG and Android Ultra HDR JPEG. Their layouts can differ from the hand-built test photos.
   - `exifr` can't read WebP or AVIF containers, so the bot extracts the EXIF block itself before parsing.
   - Accepted formats: JPEG, PNG, WebP, GIF, HEIC/HEIF, AVIF.
   - **Display copies (pending Discord check):** if Discord clients can't show HEIC inline, the original stays in storage and the bot also stores a display copy (high-quality JPEG/WebP) in the same message for the grid, with "Download original" on `/image`. Making that copy needs an HEVC decoder, which prebuilt `sharp` lacks (libheif-js/WASM or a custom libvips build). Discord thumbnails are standard range regardless; HDR shows when the original is opened, if the client supports it.
5. Post up to 10 files per message to the uploader's storage channel. Files are named `{imageId}.{ext}`. The message carries a metadata line `gimg:v1 u=<uploaderId> i=<imageIds>` so the index can be rebuilt by scanning the channel. Bots can always read their own messages.
6. Record the IDs and the content-scanning flags (`CONTAINS_EXPLICIT_CONTENT`, `_GORE_`, `_SELF_HARM_`) from the sent message. Scanning can finish later, so also update `scan_flags` from `MESSAGE_UPDATE` events in storage channels. Flagged images render with `spoiler: true` in shared galleries. The uploader sees them unblurred in My uploads.

### 3.3 Fast retrieval

- Store `channel_id`, `attachment_id` and `filename`. The unsigned CDN URL can be built from these, so the original message never needs fetching.
- Opening a page runs one indexed query for 9 rows. Signed URLs come from the cache, valid until each URL's `ex` timestamp minus a safety margin. Misses go in one batched `POST /attachments/refresh-urls` call. Community code reports up to 50 URLs per call; Discord doesn't publish a limit. Prefetch the next page in the background.
- **Spike:** do bare CDN URLs (no signature parameters) auto-refresh inside Media Gallery items? Discord documents this only for embed image URLs and webhook avatars. If yes, most refresh calls disappear.

### 3.4 Integrity

On `MESSAGE_DELETE`, `MESSAGE_DELETE_BULK` or `CHANNEL_DELETE` in a storage channel, or when the bot leaves a storage server: delete the affected `images` rows and all their `gallery_images` rows silently. No notice is shown.

## 4. Data model

```text
users          id (discord snowflake), display_name, avatar_hash, avatar_emoji_id,
               storage_kind (dm|channel|created_channel), storage_channel_id, storage_guild_id

images         id (ulid), uploader_id → users, storage_channel_id, message_id, attachment_id,
               filename, mime, size, width, height, sha256, scan_flags, status (ok|deleting),
               taken_at?, gps_lat?, gps_lon?, created_at

galleries      id (ulid), owner_id → users, name, kind (shared|uploads), default_sort, created_at
               unique (owner_id) where kind = 'uploads'

gallery_members  gallery_id, user_id, role (owner|member), added_by, added_at
                 (not used for kind = 'uploads')

gallery_images   gallery_id, image_id, name, caption, added_by, added_at, position
                 unique (gallery_id, lower(name))
```

- **Global name** = the image's `name` in the uploader's My uploads gallery. No separate column exists.
- Every image has exactly one My uploads row, created at upload and removed only by Delete everywhere.
- Names and captions are set per gallery entry. Renaming in one gallery, including My uploads, never changes another.
- Name limit is 80 characters so names fit in select-menu labels (100). Clashes within a gallery get `-2`, `-3`… and the reply lists the final names.

## 5. Permissions

| Action | Gallery member | Image uploader | Gallery owner |
|---|---|---|---|
| View gallery, `/image`, Image details | ✓ | | |
| `/upload` into the gallery | ✓ | | |
| Add an existing image (from your own uploads) | ✓ (own images only) | | |
| Remove any image from the gallery | ✓ | | |
| `/share` | ✓ | | |
| Rename / edit caption of an entry | | ✓ (must currently be a member) | |
| Delete everywhere (file + all entries) | | ✓ | |
| `/leave` | ✓ | | ✗ — use `/remove gallery` |
| `/remove member`, `/remove gallery` | | | ✓ |

- The owner is also a member, with no extra power over other people's images.
- An uploader who leaves or is removed: their entries stay but are frozen until they're added back.
- My uploads: only its owner sees it. It can't be shared, left or removed. "Remove" there means Delete everywhere.
- Viewing an image requires being its uploader, or a member of a gallery containing it.

## 6. Commands and interactions

All replies use Components V2 (`IS_COMPONENTS_V2`) and are ephemeral.

### `/storage`
Shows the current location. Buttons: Use my DMs · Pick a channel · Use a server link (opens a form).

### `/create name:`
Creates a shared gallery and makes you its owner. If you haven't run `/storage` yet, the reply notes that uploads will go to your DMs with the bot.

### `/galleries`
Lists My uploads first, then owned galleries, then shared galleries, with image and member counts. A select menu opens one.

### Gallery view (≈11 of the 40 components a message allows)
```text
Container
  Text: "## Trip to Kyoto" + "-# Page 2 of 7 · Newest first"
  Media Gallery: 9 items (alt text = name · caption · uploader)
  Action row: [◀] [2 / 7] [▶] [⇅ Newest]
  Action row: select "Image details…"
```
- Button IDs encode state as `g:{galleryId}:p:{page}:s:{sort}`, so nothing is held in memory.
- `2 / 7` opens a "jump to page" form. `⇅` cycles Newest → Oldest → Name A–Z.
- Full pages show 9 images as a 3×3 of squares. A partial last page uses Discord's built-in layout for that count (for example, 3 is one large plus two small, and 4 is a 2×2) with no padding.
- "Image details…" lists the 9 images. Icon = uploader's avatar emoji, label = entry name, description = caption · uploader (truncated to 100). Picking one opens `/image`.

### `/upload`
A form with:
1. Files (1–10, `file_types: ["image"]`).
2. Galleries (multi-select of galleries you belong to). My uploads is always included.
3. Caption (optional, copied to each new entry).

Reply: a numbered preview strip and "Name images 1–5" / "6–10" buttons. Each button opens a form of up to 5 text fields labelled `Image n` with the original filename as the field description, prefilled with the filename-based name. **A submitted name is written to every entry this upload created**: My uploads (the global name) and each selected gallery. Skipping keeps the filename-based names.

Galleries with more than 25 entries in the picker: show the 25 most recently used. `/upload` can also take a `gallery:` autocomplete option to preselect one.

### `/add gallery:`
Buttons: **Upload new** (opens the `/upload` form preset to that gallery) · **Pick from my uploads**.

- Pick from my uploads shows your My uploads grid with a multi-select "Add to *gallery*…" (up to 9, the current page).
- Selecting ≤5 images opens a naming form immediately, **prefilled with each image's global name**. More than 5: the first 5 open in the form, and the reply offers "Name images 6–9". Names are written only to the new entries.

### `/image name:`
- Autocomplete searches entry names across every gallery you can access, shown as `Gallery › name · uploader`. My uploads entries appear only in your own results.
- Display: a Section with the uploader's avatar as the thumbnail, plus entry name, caption, `-# Uploaded by … · date · original filename · size`, and `-# In: …` listing only galleries the viewer can access. The full image appears below.
- Buttons depend on who's viewing:
  - Uploader who is a current member: **Rename · Edit caption · Add to gallery · Remove from gallery · Delete everywhere**
  - Other members: **Remove from gallery**
  - In My uploads: **Rename · Edit caption · Add to gallery · Delete everywhere**

### Right-click (message) commands
- **Image details.** On a gallery message, replies with the "Image details…" picker for that page. On a storage message, opens `/image` directly, or a picker if the message holds several images.
- **Add to gallery.** On any message with images: copies them into your storage, then runs the naming step for the chosen galleries.

### `/share gallery: user:`
Any member. Adds the user as a member and DMs them: "*sharer* added you to *gallery*", with an **Open gallery** button. The DM is skipped silently if the bot can't reach them.

### `/leave gallery:`
Members only. Opens a confirmation form with a checkbox: "Also remove my N uploads from this gallery". Owners get "Owners can't leave — use `/remove gallery`."

### `/remove member gallery: user:`
Owner only (autocomplete lists only galleries you own). Removes the member and keeps their entries, which become frozen. The owner can't remove themselves.

### `/remove gallery gallery:`
Owner only. Opens a form asking you to type the gallery name to confirm. It deletes the gallery and its entries. Files are untouched, because they belong to their uploaders and stay in their My uploads. (This supersedes the earlier "delete files / delete channel" checkboxes, which no longer apply now that storage is per user.)

## 7. Background jobs (Postgres-backed queue, resumable)

- **Delete everywhere.** Mark the image `deleting` and hide it at once. Then delete its storage message, or edit it to drop just this attachment when the message holds other live images. Run one at a time, roughly 1 per second per channel. Older messages are throttled harder by Discord. Progress is shown by editing the reply for up to 15 minutes, then a DM when finished.
- **Avatar emoji.** At upload time, if the uploader's `avatar_hash` changed or they have no emoji, resize the avatar to 128×128 (under 256 KiB) and create an app emoji `u_<userId>`, deleting the old one. The cap is 2,000 app emojis; when public, evict the least recently used. Emoji routes have strict rate limits, so emojis are never created during viewing.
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
| Upload size | Per channel: read `attachment_size_limit` from the interaction; higher in boosted servers |
| App emojis | 2,000 |

## 9. Phases

0. **Spike:** metadata stripping is done (see §3.2). Confirmed on Android (2026-11-16): a 9-item Media Gallery is a clean 3×3 of square crops; unsigned CDN URLs in Media Gallery items load, and Discord stores them signed (same expiry as normal links); AVIF displays; JPEG orientation 1–8 displays upright; PNG and WebP orientation are ignored (fixed by rotating pixels; PNG fix confirmed); 3 items show as one large image with two stacked; app emojis render inline in Text Display and as select-option icons; the select menu opens as a bottom sheet with emoji, name and `caption · uploader`; one `refresh-urls` call refreshed 9 URLs; Discord changed the Ultra HDR JPEG only by deleting its maker-note EXIF, and kept AVIF the same size. Remaining Discord checks: unsigned URLs still load after the original links expire (the decisive refresh test); desktop and iOS display; WebP rotation fix; byte-for-byte storage confirmed by hash from a network that doesn't block Discord's CDN; HEIC inline display; what format, HDR data and metadata arrive when an iPhone/Android photo goes through the upload form (iOS may convert HEIC to JPEG, which would lose the original); the real bot upload size limit. Already settled by research: 9 items render as a 3×3 of squares; scan flags can arrive in a later message update.
1. **MVP:** DM storage, `/create`, `/galleries`, gallery view, `/upload` + naming step, `/image`, Image details menu, `/share`, `/leave`, `/remove member`, `/remove gallery`, My uploads, `/add`.
2. **Storage options and integrity:** channel and server-link storage with permission checks, delete reconciliation, Delete everywhere queue, both right-click commands, avatar emoji eviction.
3. **Later:** "Date taken" sort and a location tag/filter using `taken_at` and `gps_*` (turn coordinates into a city name with an offline dataset such as GeoNames, so coordinates never go to a third party); video (poster frames via ffmpeg); custom reordering UI using `position`; ownership transfer; self-hosted Docker image.
