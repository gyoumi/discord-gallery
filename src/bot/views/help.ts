import { container, row, select, text, view, type View } from '../ui.js';

export const ids = { topic: 'hp' };

const MORE = '-# Pick another topic below.';

/** `/help`'s pages, in menu order. Getting started opens first. */
export const HELP_TOPICS = {
  start: {
    label: 'Getting started',
    body: [
      '## Help',
      'Keep photos in galleries and share them with friends, right in Discord. Only you see the bot\'s replies, unless you choose **Post here**.',
      '### Getting started',
      '1. **Create a gallery** with `/create` and give it a name.',
      '2. **Upload photos** with `/upload`: pick up to 10 images and the galleries to put them in. You can name them afterwards.',
      '3. **Share it** with `/share`: pick the gallery and a friend. They get an invite to accept.',
      '',
      'Open your galleries with `/galleries`.',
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
      '- In a gallery, ◀ and ▶ change the page and ⇅ changes the order: newest, oldest, or A–Z. In your own view, the page number jumps to a page.',
      '- **Image details…** opens one photo. Photos are numbered left to right, top to bottom.',
      '- `/remove gallery` deletes a gallery you own. The photos stay in each uploader\'s My uploads.',
      MORE,
    ],
  },
  uploading: {
    label: 'Uploading photos',
    body: [
      '## Uploading photos',
      '- `/upload` opens a form: choose up to 10 images, the galleries to add them to, and an optional caption. Every upload also goes into My uploads.',
      '- Afterwards, the **Name** buttons let you rename them. Skip them to keep the suggested names.',
      '- The form shows the largest file allowed where your photos are stored. Boosted servers allow bigger files (see **Where photos are stored**).',
      '- `/add` puts photos you\'ve already uploaded into a gallery, or starts a new upload for it.',
      '- The bot works on one upload at a time, so yours may wait a moment while someone else\'s finishes.',
      MORE,
    ],
  },
  viewing: {
    label: 'Viewing and posting',
    body: [
      '## Viewing and posting',
      '- `/image` finds a photo by name in any gallery you can open.',
      '- A photo shows its name, caption and who uploaded it. On your own photos you can **Rename**, **Edit caption**, **Add to gallery** or **Delete everywhere**. In a shared gallery, any member can **Remove from gallery**.',
      '- **Post here**, on a gallery or a photo, shows it to everyone in the channel, and anyone there can page through a posted gallery. Some servers don\'t let apps post publicly; then only you see it.',
      '- **Close** takes a post down. It works for whoever posted it and for members of the gallery.',
      MORE,
    ],
  },
  sharing: {
    label: 'Sharing',
    body: [
      '## Sharing',
      '- `/share` invites someone to a gallery; any member can invite. The bot tries to DM them the invite. If no DM arrives, the invite is waiting in their `/galleries`.',
      '- They need the app to open it, so the reply includes a link to pass on.',
      '- Members see every photo in the gallery and can add their own.',
      '- `/leave` leaves a gallery someone shared with you, and can take your photos out of it too.',
      '- If you own the gallery, `/remove member` removes someone (the photos they added stay), and `/remove gallery` deletes it.',
      MORE,
    ],
  },
  storage: {
    label: 'Where photos are stored',
    body: [
      '## Where photos are stored',
      '- The bot keeps your photos as messages in Discord, in your DMs with the bot unless you choose otherwise.',
      '- `/storage` shows where new uploads go. Run it in a server to store them in a channel there. If the bot isn\'t in that server yet, it gives you a link to add it.',
      '- In the server, pick an existing channel, or have the bot create a private one that only you and the bot can see (server admins can see every channel). Creating one needs the Manage Channels permission.',
      '- Boosted servers take bigger files: up to 50 MB at level 2 and 100 MB at level 3, and up to 250 MB per upload in total.',
      '- Changing storage affects new uploads only. **Use my DMs** in `/storage` switches back.',
      '- Deleting a stored message, or its channel, takes those photos out of every gallery. If a photo ever shows as broken, **Delete everywhere** on it clears it out.',
      MORE,
    ],
  },
  save: {
    label: 'Add to gallery (Apps menu)',
    body: [
      '## Add to gallery',
      '- Right-click a message with attached images or link previews (long-press on mobile), then choose **Apps › Add to gallery**. It doesn\'t work on the bot\'s own gallery and photo posts.',
      '- The images are copied into your storage like an upload, up to 10 per message. On someone else\'s message, the caption starts as "From" and their name, which you can change.',
      '- To add photos you\'ve already uploaded without making copies, use it on the bot\'s storage message that holds them; it adds all of that message\'s photos. To pick single photos, use `/add`.',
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
