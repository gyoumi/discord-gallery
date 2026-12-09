import { container, row, select, text, view, type View } from '../ui.js';

export const ids = { topic: 'hp' };

const MORE = '-# Pick another topic below.';

/** `/help`'s pages, in menu order. Getting started opens first. */
export const HELP_TOPICS = {
  start: {
    label: 'Getting started',
    body: [
      '## Help',
      'Keep photos and videos in galleries and share them with friends, right in Discord. Only you can see the bot\'s replies unless you choose **View together**.',
      '### Getting started',
      '1. **Create a gallery** with `/create` and give it a name.',
      '2. **Upload photos and videos** with `/upload`: pick up to 10 files and the galleries to put them in. You can name them afterwards.',
      '3. **Share a gallery** with `/share`: pick the gallery and a friend. They get an invite to accept.',
      '',
      'Open your galleries anytime with `/galleries`.',
      '-# Pick a topic below to learn more.',
    ],
  },
  galleries: {
    label: 'Galleries',
    body: [
      '## Galleries',
      '- `/galleries` lists your invites first, then your galleries. Pick one from the menu to open it.',
      '- **My uploads** holds every photo you\'ve uploaded. It\'s yours alone; nobody else is a member.',
      '- `/create` makes a new gallery that you own.',
      '- In a gallery, ◀ and ▶ move between pages and ⇅ changes the sort order (newest, oldest, or A–Z). In your private view, the page number jumps to a page.',
      '- Pick a photo from **Image details…** to open it. Photos are numbered left to right, top to bottom.',
      '- `/remove gallery` deletes a gallery you own. The photos stay in each uploader\'s **My uploads**.',
      MORE,
    ],
  },
  uploading: {
    label: 'Uploading photos and videos',
    body: [
      '## Uploading photos and videos',
      '- `/upload` opens a form: choose up to 10 photos or videos, the galleries to add them to, and an optional caption. Every upload also goes into **My uploads**.',
      '- `/batch-upload` gives you a private link to upload more than 10 photos or videos in one selection. Pick galleries, add a caption, and optionally name files before uploading; they are cleaned and saved in batches automatically.',
      '- Photos can be JPEG, PNG, WebP, GIF, HEIC, or AVIF, and videos MP4, MOV, or WebM. Both keep their original quality; private details like location are removed.',
      '- After uploading, you can rename them with the **Name** buttons, or leave them with their suggested names.',
      '- The form shows the file size limit for where your photos are stored. A video over the limit isn\'t uploaded. Boosted servers allow bigger files (see **Where photos are stored**).',
      '- `/add` adds photos you\'ve already uploaded to a gallery, or starts a new upload or batch upload for that gallery.',
      '- The bot handles one upload at a time, so yours may wait a moment while someone else\'s finishes.',
      MORE,
    ],
  },
  viewing: {
    label: 'Viewing and posting',
    body: [
      '## Viewing and posting',
      '- `/image` finds a photo or video by name in any gallery you can open.',
      '- A photo shows its name, caption, and who uploaded it. On your own photos, you can **Rename**, **Edit caption**, **Add to gallery**, or **Delete everywhere**. In a shared gallery, any member can **Remove from gallery**.',
      '- **View together** (on a gallery or photo) posts it in the channel so everyone there sees the same copy and can page through a gallery with you. Some servers don\'t let apps post publicly; in those servers, only you can see it.',
      '- In a shared gallery, **Filter by member…** shows only one person\'s photos, and **Everyone** shows all of them again. On a gallery shown with **View together**, changing the filter changes it for everyone in the channel.',
      '- **Close** takes a post down. Whoever posted it, or any member of the gallery, can close it.',
      MORE,
    ],
  },
  sharing: {
    label: 'Sharing',
    body: [
      '## Sharing',
      '- `/share` invites someone to a gallery (any member can invite). The bot tries to DM them the invite; if no DM arrives, it\'s waiting in their `/galleries`.',
      '- They need the app to open galleries, so `/share` gives you a link to send them.',
      '- Members can see every photo in the gallery and add their own.',
      '- `/leave` leaves a gallery someone shared with you and lets you take your photos out of it too.',
      '- If you own the gallery, `/remove member` removes someone (the photos they added stay), and `/remove gallery` deletes the gallery.',
      MORE,
    ],
  },
  storage: {
    label: 'Where photos are stored',
    body: [
      '## Where photos are stored',
      '- Your photos are stored as messages in Discord, in your DMs with the bot by default.',
      '- `/storage` shows where new uploads go. Run `/storage` in a server to store uploads in a channel there; if the bot isn\'t in that server yet, you\'ll get a link to add it.',
      '- In that server, pick an existing channel or have the bot create a private one that only you and the bot can see (server admins can still see every channel). Creating a channel needs the Manage Channels permission.',
      '- Boosted servers allow bigger files: up to 50 MB each at level 2 and 100 MB each at level 3 (up to 250 MB total per upload).',
      '- Changing storage only affects new uploads. **Use my DMs** in `/storage` switches back.',
      '- Deleting a stored message or its channel takes those photos out of every gallery. If a photo ever shows as broken, use **Delete everywhere** on that photo to clear it out.',
      MORE,
    ],
  },
  save: {
    label: 'Add to gallery (Apps menu)',
    body: [
      '## Add to gallery',
      '- Right-click a message with attached photos, videos, or link previews (long-press on mobile), then choose **Apps › Add to gallery**. It doesn\'t work on the bot\'s own gallery or photo posts.',
      '- Up to 10 photos or videos per message are copied into your storage like an upload. On someone else\'s message, the caption starts as "From" and their name (you can change it).',
      '- To add photos you\'ve already uploaded without making copies, use **Apps › Add to gallery** on the bot\'s storage message that holds them. That adds all of that message\'s photos; to pick single photos, use `/add`.',
      MORE,
    ],
  },
} as const satisfies Record<string, { label: string; body: readonly string[] }>;

type Topic = keyof typeof HELP_TOPICS;
const isTopic = (topic: string): topic is Topic => Object.hasOwn(HELP_TOPICS, topic);

/** One help page with the topic menu under it. Anything that isn't a topic opens Getting started. */
export function helpView(topic = 'start'): View {
  const shown: Topic = isTopic(topic) ? topic : 'start';
  const options = Object.entries(HELP_TOPICS).map(([value, t]) => ({ label: t.label, value, default: value === shown }));
  return view(container(text(HELP_TOPICS[shown].body.join('\n')), row(select(ids.topic, 'Pick a topic…', options))));
}
