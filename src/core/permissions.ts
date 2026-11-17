// The §5 permission rules as pure functions. Every handler loads a GalleryAccess and checks it here.

export type Role = 'owner' | 'member';

export type GalleryAccess = {
  gallery: { id: string; name: string; kind: 'shared' | 'uploads'; ownerId: string };
  /** For My uploads, the owner has role 'owner' and nobody else has a role. */
  role: Role | null;
};

const isMember = (a: GalleryAccess) => a.role !== null;
const isSharedOwner = (a: GalleryAccess) => a.role === 'owner' && a.gallery.kind === 'shared';

export const can = {
  view: isMember,
  upload: isMember,
  post: isMember,
  /** Members add images, but only ones they uploaded. */
  addImage: (a: GalleryAccess, userId: string, uploaderId: string) => isMember(a) && uploaderId === userId,
  /** Any member removes any entry. In My uploads, removing means Delete everywhere instead. */
  removeEntry: (a: GalleryAccess) => isMember(a) && a.gallery.kind === 'shared',
  /** Only the uploader, and only while they're a member: entries of people who left are frozen. */
  editEntry: (a: GalleryAccess, userId: string, uploaderId: string) => isMember(a) && uploaderId === userId,
  invite: (a: GalleryAccess) => isMember(a) && a.gallery.kind === 'shared',
  leave: (a: GalleryAccess) => a.role === 'member',
  removeMember: isSharedOwner,
  removeGallery: isSharedOwner,
};
