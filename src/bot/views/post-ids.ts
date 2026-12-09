import type { Sort } from '../../core/browse.js';

const by = (uploaderId?: string) => (uploaderId ? `:${uploaderId}` : '');

/**
 * Custom IDs for "View together" and the posted messages. A posted message is looked up by its own message ID, so its
 * buttons don't need to carry the gallery. A member filter rides along as a trailing uploader ID; IDs without one
 * show everyone.
 */
export const postIds = {
  postGallery: (galleryId: string, page: number, sort: Sort, uploaderId?: string) =>
    `post:g:${galleryId}:${page}:${sort}${by(uploaderId)}`,
  postImage: (galleryId: string, imageId: string) => `post:i:${galleryId}:${imageId}`,
  /** `pg:{page}:{sort}`, or `pg:{page}:{sort}:u:{uploaderId}` when filtered. */
  page: (page: number, sort: Sort, uploaderId?: string) => `pg:${page}:${sort}${uploaderId ? `:u:${uploaderId}` : ''}`,
  /** The disabled page indicator; distinct from the page buttons so IDs stay unique. */
  at: (page: number, sort: Sort, uploaderId?: string) => `pg:${page}:${sort}:at${by(uploaderId)}`,
  /** "Filter by member…" on a posted gallery; the picked value is an uploader ID or `all`. */
  filter: (sort: Sort) => `pf:${sort}`,
  details: 'pd',
  close: 'px',
};
