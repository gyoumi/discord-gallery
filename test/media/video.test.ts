import { beforeAll, describe, expect, it } from 'vitest';
import { prepareMedia, Rejected } from '../../src/media/prepare.js';
import { phoneJpeg, uprightPng } from './fixtures.js';
import { phoneVideo, probeVideo, VIDEO_LEAKS } from './video-fixtures.js';

const leaksIn = (buf: Buffer) => VIDEO_LEAKS.filter((s) => buf.includes(s));

let mov: Buffer;
let mp4: Buffer;
let webm: Buffer;

beforeAll(async () => {
  [mov, mp4, webm] = await Promise.all([
    phoneVideo({ container: 'mov', rotation: 90 }),
    phoneVideo({ container: 'mp4' }),
    phoneVideo({ container: 'webm' }),
  ]);
});

describe('prepareMedia with videos', () => {
  it('cleans an iPhone MOV: no location or device details, still rotated, stored as MOV', async () => {
    expect(leaksIn(mov), 'leaks in the iPhone-style test MOV before cleaning').toEqual(expect.arrayContaining(['35.0394', 'iPhone 17 Pro', 'ISO6709']));
    const prepared = await prepareMedia(mov);
    expect([prepared.ext, prepared.mime], 'iPhone MOV type').toEqual(['mov', 'video/quicktime']);
    expect(leaksIn(prepared.data), 'location and device strings left in the cleaned iPhone MOV').toEqual([]);
    const probe = await probeVideo(prepared.data);
    expect(probe.rotation, 'display rotation of the cleaned iPhone MOV, recorded at 90').toBe(90);
    expect(probe.streams, 'streams in the cleaned iPhone MOV').toEqual(['video', 'audio']);
  });

  it('keeps the date taken and rounded location from an iPhone MOV for the database', async () => {
    const { meta } = await prepareMedia(mov);
    expect(meta, 'metadata read from the iPhone MOV (creationdate 2026-11-14T17:42:03+0900, location +35.0394+135.7292)').toMatchObject({
      takenAt: '2026:11:14 17:42:03',
      takenAtOffset: '+09:00',
      lat: 35.04,
      lon: 135.73,
    });
  });

  it('cleans an Android-style MP4 and reads its UTC creation time', async () => {
    const prepared = await prepareMedia(mp4);
    expect([prepared.ext, prepared.mime], 'Android MP4 type').toEqual(['mp4', 'video/mp4']);
    expect(leaksIn(prepared.data), 'location and comment strings left in the cleaned MP4').toEqual([]);
    expect(prepared.meta, 'metadata read from the MP4 (creation_time 2026-11-14T08:42:03Z, location +35.0394+135.7292)').toMatchObject({
      takenAt: '2026:11:14 08:42:03',
      takenAtOffset: '+00:00',
      lat: 35.04,
      lon: 135.73,
    });
  });

  it('cleans a WebM', async () => {
    const prepared = await prepareMedia(webm);
    expect([prepared.ext, prepared.mime], 'WebM type').toEqual(['webm', 'video/webm']);
    expect(leaksIn(prepared.data), 'title and comment strings left in the cleaned WebM').toEqual([]);
  });

  it('drops an embedded cover picture, which can carry its own EXIF', async () => {
    const cover = await phoneJpeg(await uprightPng(), 1);
    const withCover = await phoneVideo({ container: 'mp4', cover });
    expect((await probeVideo(withCover)).streams, 'test MP4 streams before cleaning').toContain('cover');
    const prepared = await prepareMedia(withCover);
    expect((await probeVideo(prepared.data)).streams, 'streams after cleaning an MP4 with a cover picture').toEqual(['video', 'audio']);
    expect(prepared.data.includes('iPhone 17 Pro'), "cover picture's EXIF camera model in the cleaned MP4").toBe(false);
  });

  it('cleans the same video to the same bytes, so a repeat in one upload is caught', async () => {
    const [a, b] = [await prepareMedia(mp4), await prepareMedia(mp4)];
    expect(b.sha256, 'hash of the same MP4 cleaned twice').toBe(a.sha256);
  });

  it('refuses audio-only files and broken videos', async () => {
    const audio = await phoneVideo({ container: 'mp4', audioOnly: true });
    await expect(prepareMedia(audio), 'audio-only MP4').rejects.toEqual(new Rejected('has no video in it'));
    const broken = Buffer.concat([mp4.subarray(0, 64), Buffer.alloc(4096)]);
    await expect(prepareMedia(broken), 'MP4 cut off after 64 bytes').rejects.toThrow(Rejected);
  });

  it('still handles photos, and names both in the unsupported-type message', async () => {
    const photo = await prepareMedia(await phoneJpeg(await uprightPng(), 1));
    expect(photo.mime, 'a phone JPEG through prepareMedia').toBe('image/jpeg');
    await expect(prepareMedia(Buffer.from('%PDF-1.7 not an image')), 'a PDF').rejects.toEqual(
      new Rejected('not a supported photo or video type (JPEG, PNG, WebP, GIF, HEIC, AVIF, MP4, MOV or WebM)'),
    );
  });
});
