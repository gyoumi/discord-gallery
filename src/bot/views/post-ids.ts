import type { Sort } from '../../core/browse.js';

/**
 * Custom IDs for "View together" and the posted messages. A posted message is looked up by its own message ID, so its
 * buttons don't need to carry the gallery.
 */
export const postIds = {
  postGallery: (galleryId: string, page: number, sort: Sort) => `post:g:${galleryId}:${page}:${sort}`,
  postImage: (galleryId: string, imageId: string) => `post:i:${galleryId}:${imageId}`,
  page: (page: number, sort: Sort) => `pg:${page}:${sort}`,
  /** The disabled page indicator; distinct from the page buttons so IDs stay unique. */
  at: (page: number, sort: Sort) => `pg:${page}:${sort}:at`,
  details: 'pd',
  close: 'px',
};
