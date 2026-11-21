import { beforeAll, describe, expect, it } from 'vitest';
import { prepareMedia, Rejected } from '../../src/media/prepare.js';
import { inspectMoov, leftovers, stripVideo, videoMetadata, type Probe } from '../../src/media/video.js';
import { phoneJpeg, uprightPng } from './fixtures.js';
import { decodes, phoneVideo, probeVideo, SEI_LEAKS, VIDEO_LEAKS, webmWithLongDocTypeSize, webmWithPaddedHeader, withFile, withIccProfile } from './video-fixtures.js';

const leaksIn = (buf: Buffer) => VIDEO_LEAKS.filter((s) => buf.includes(s));
const MUXER_TAGS = ['major_brand', 'minor_version', 'compatible_brands', 'encoder', 'handler_name', 'vendor_id', 'language', 'DURATION'];
const extraTags = async (buf: Buffer) => Object.keys((await probeVideo(buf)).tags).filter((k) => !MUXER_TAGS.includes(k));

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
  it('cleans an iPhone-style HEVC MOV: no location, device or encoder details, still rotated, still plays', async () => {
    expect(leaksIn(mov), 'leaks in the test MOV before cleaning').toEqual(expect.arrayContaining(['35.0394', 'iPhone 17 Pro', 'ISO6709', SEI_LEAKS.hevc]));
    const rotation = (await probeVideo(mov)).rotation;
    expect(rotation, 'display rotation of the test MOV before cleaning').not.toBe(0);
    const prepared = await prepareMedia(mov);
    expect([prepared.ext, prepared.mime], 'MOV type').toEqual(['mov', 'video/quicktime']);
    expect(leaksIn(prepared.data), 'leaks left in the cleaned MOV').toEqual([]);
    expect(await extraTags(prepared.data), 'tags left in the cleaned MOV beyond what the muxer writes').toEqual([]);
    const probe = await probeVideo(prepared.data);
    expect(probe.rotation, 'display rotation after cleaning').toBe(rotation);
    expect(probe.streams, 'streams in the cleaned MOV').toEqual(['video', 'audio']);
    expect(await decodes(prepared.data), 'the cleaned HEVC MOV decodes without errors').toBe(true);
  });

  it('drops SEI arrays from the HEVC setup box itself, not just from frames', async () => {
    const before = await withFile(mov, inspectMoov);
    expect(before.sei, 'SEI arrays in the test MOV hvcC before cleaning (x265 writes its settings there)').toBeGreaterThan(0);
    const { data } = await prepareMedia(mov);
    expect(await withFile(data, inspectMoov), 'hvcC of the cleaned MOV').toEqual({ hvcc: 1, sei: 0, icc: false });
  });

  it('keeps the date taken and rounded location from an iPhone MOV for the database', async () => {
    const { meta } = await prepareMedia(mov);
    expect(meta, 'metadata read from the MOV (creationdate 2026-11-14T17:42:03+0900, location +35.0394+135.7292)').toMatchObject({
      takenAt: '2026:11:14 17:42:03',
      takenAtOffset: '+09:00',
      lat: 35.04,
      lon: 135.73,
    });
  });

  it('cleans an Android-style H.264 MP4, SEI in its frames included, and reads its UTC creation time', async () => {
    expect(leaksIn(mp4), 'leaks in the test MP4 before cleaning').toEqual(expect.arrayContaining(['SN-PRIVATE', SEI_LEAKS.h264, SEI_LEAKS.x264]));
    expect(await extraTags(mp4), 'tags in the test MP4 before cleaning (newer ffmpeg stores location as binary `loci`)').toEqual(
      expect.arrayContaining(['location', 'creation_time', 'comment']),
    );
    const prepared = await prepareMedia(mp4);
    expect([prepared.ext, prepared.mime], 'MP4 type').toEqual(['mp4', 'video/mp4']);
    expect(leaksIn(prepared.data), 'leaks left in the cleaned MP4').toEqual([]);
    expect(await extraTags(prepared.data), 'tags left in the cleaned MP4 beyond what the muxer writes').toEqual([]);
    expect(await decodes(prepared.data), 'the cleaned H.264 MP4 decodes without errors').toBe(true);
    expect(prepared.meta, 'metadata read from the MP4 (creation_time 2026-11-14T08:42:03Z, location +35.0394+135.7292)').toMatchObject({
      takenAt: '2026:11:14 08:42:03',
      takenAtOffset: '+00:00',
      lat: 35.04,
      lon: 135.73,
    });
  });

  it('cleans a VP9 and Opus WebM', async () => {
    expect(leaksIn(webm), 'leaks in the test WebM before cleaning').toEqual(expect.arrayContaining(['35.0394', 'SN-PRIVATE']));
    const prepared = await prepareMedia(webm);
    expect([prepared.ext, prepared.mime], 'WebM type').toEqual(['webm', 'video/webm']);
    expect(leaksIn(prepared.data), 'leaks left in the cleaned WebM').toEqual([]);
    expect(await extraTags(prepared.data), 'tags left in the cleaned WebM beyond what the muxer writes').toEqual([]);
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
    const [a, b] = [await prepareMedia(mov), await prepareMedia(mov)];
    expect(b.sha256, 'hash of the same MOV cleaned twice').toBe(a.sha256);
  });

  it('refuses audio-only files, codecs it cannot clean, and broken videos', async () => {
    const audio = await phoneVideo({ container: 'mp4', audioOnly: true });
    await expect(prepareMedia(audio), 'audio-only MP4').rejects.toEqual(new Rejected('has no video in it'));
    const vorbis = await phoneVideo({ container: 'webm', webmAudio: 'vorbis' });
    await expect(prepareMedia(vorbis), 'WebM with Vorbis audio, whose setup data holds comments').rejects.toEqual(
      new Rejected("uses vorbis, which the bot can't clean safely"),
    );
    const broken = Buffer.concat([mp4.subarray(0, 64), Buffer.alloc(4096)]);
    await expect(prepareMedia(broken), 'MP4 cut off after 64 bytes').rejects.toThrow(Rejected);
  });

  it('refuses a video cut off partway through its frames instead of storing a shorter clip', async () => {
    for (const [name, original] of [['fast-start MP4', mp4], ['MOV', mov], ['WebM', webm]] as const) {
      const { data } = await prepareMedia(original);
      const cut = data.subarray(0, Math.floor(data.length * 0.6));
      await expect(prepareMedia(cut), `${name} cut off at 60%`).rejects.toThrow(Rejected);
    }
    const { data } = await prepareMedia(webm);
    await expect(prepareMedia(data.subarray(0, Math.floor(data.length * 0.85))), '2-second WebM cut off at 85%').rejects.toThrow(Rejected);
    const longAudio = await prepareMedia(await phoneVideo({ container: 'webm', audioSeconds: 4 }));
    const audioCut = longAudio.data.subarray(0, Math.floor(longAudio.data.length * 0.95));
    const probe = await probeVideo(audioCut).catch(() => null);
    expect(probe?.streams, 'WebM with 4 s of audio after 2 s of video, cut in the audio tail').toEqual(['video', 'audio']);
    await expect(prepareMedia(audioCut), 'WebM whose audio, not video, is cut off').rejects.toThrow(Rejected);
    const untagged = Buffer.from(data.toString('latin1').replaceAll('DURATION', 'DURATIOX'), 'latin1');
    expect((await probeVideo(untagged)).tags.DURATION, 'per-track DURATION tags after renaming').toBeUndefined();
    await prepareMedia(untagged);
    await expect(prepareMedia(untagged.subarray(0, Math.floor(untagged.length * 0.85))), 'WebM without per-track durations cut off at 85%').rejects.toThrow(
      Rejected,
    );
    const latin = longAudio.data.toString('latin1');
    const last = latin.lastIndexOf('DURATION');
    const audioUntagged = Buffer.from(`${latin.slice(0, last)}DURATIOX${latin.slice(last + 8)}`, 'latin1');
    expect(Object.keys((await probeVideo(audioUntagged)).tags), 'one DURATION tag left after renaming the last').toContain('DURATION');
    await prepareMedia(audioUntagged);
    await expect(prepareMedia(audioUntagged.subarray(0, Math.floor(audioUntagged.length * 0.95))), 'WebM with only a video DURATION, cut in the audio tail').rejects.toThrow(
      /cut off partway/,
    );
  });

  it('accepts a complete WebM whose timestamps start late', async () => {
    const late = await phoneVideo({ container: 'webm', startsAt: 5 });
    expect((await prepareMedia(late)).mime, 'WebM starting at 5 s').toBe('video/webm');
  });

  it('accepts a complete video whose dropped extra track ran longer', async () => {
    for (const container of ['webm', 'mp4'] as const) {
      const longer = await phoneVideo({ container, extraAudioSeconds: 4 });
      expect((await probeVideo(longer)).streams, `${container} streams before cleaning`).toEqual(['video', 'audio', 'audio']);
      const prepared = await prepareMedia(longer);
      expect((await probeVideo(prepared.data)).streams, `${container} streams after cleaning`).toEqual(['video', 'audio']);
    }
  });

  it('accepts MP4s whose brands reappear in the cleaned file', async () => {
    for (const brand of ['avc1', 'iso2']) {
      const prepared = await prepareMedia(await phoneVideo({ container: 'mp4', brand }));
      expect(prepared.mime, `MP4 with major brand ${brand}`).toBe('video/mp4');
    }
  });

  it('still handles photos, and names both in the unsupported-type message', async () => {
    const photo = await prepareMedia(await phoneJpeg(await uprightPng(), 1));
    expect(photo.mime, 'a phone JPEG through prepareMedia').toBe('image/jpeg');
    await expect(prepareMedia(Buffer.from('%PDF-1.7 not an image')), 'a PDF').rejects.toEqual(
      new Rejected('not a supported photo or video type (JPEG, PNG, WebP, GIF, HEIC, AVIF, MP4, MOV or WebM)'),
    );
  });
});

describe('videoMetadata', () => {
  it('skips impossible dates and out-of-range coordinates, falling back to the next tag', () => {
    expect(
      videoMetadata({
        'com.apple.quicktime.creationdate': '2026-02-30T10:00:00+0900',
        creation_time: '2026-02-27T01:00:00.000000Z',
        'com.apple.quicktime.location.ISO6709': '+95.0000+200.0000/',
        location: '-33.8688+151.2093/',
      }),
      'Feb 30 local date with a valid UTC fallback; latitude 95 with a valid fallback location',
    ).toEqual({ takenAt: '2026:02:27 01:00:00', takenAtOffset: '+00:00', lat: -33.87, lon: 151.21, orientation: 1 });
  });

  it('ignores zero dates and offsets past ±14 hours', () => {
    expect(videoMetadata({ creation_time: '1970-01-01T00:00:00.000000Z' }).takenAt, 'Unix epoch creation_time').toBeNull();
    expect(videoMetadata({ creation_time: '1904-01-01T00:00:00Z' }).takenAt, 'QuickTime epoch creation_time').toBeNull();
    expect(videoMetadata({ 'com.apple.quicktime.creationdate': '2026-11-14T17:42:03+2500' }).takenAt, '+25:00 offset').toBeNull();
    expect(videoMetadata({ 'com.apple.quicktime.creationdate': '2026-11-14T17:42:03+1430' }).takenAt, '+14:30 offset').toBeNull();
    expect(videoMetadata({ 'com.apple.quicktime.creationdate': '2026-11-14T17:42:03-1400' }).takenAtOffset, '-14:00 offset').toBe('-14:00');
  });

  it('keeps real dates from 1970 and earlier, refusing only the zero-date placeholders', () => {
    expect(videoMetadata({ creation_time: '1970-06-15T12:34:56Z' }).takenAt, 'mid-1970 creation_time').toBe('1970:06:15 12:34:56');
    expect(videoMetadata({ creation_time: '1965-03-01T09:00:00Z' }).takenAt, '1965 creation_time').toBe('1965:03:01 09:00:00');
  });

  it('skips location tags with anything after the coordinates, altitude and slash', () => {
    const meta = videoMetadata({ 'com.apple.quicktime.location.ISO6709': '+35.0394+135.7292garbage', location: '-33.8688+151.2093+010.000/' });
    expect([meta.lat, meta.lon], 'malformed Apple location with a valid fallback that has altitude').toEqual([-33.87, 151.21]);
  });

  it("falls back to the video stream's creation time when the file has none", () => {
    expect(videoMetadata({}, { creation_time: '2026-11-14T08:42:03.000000Z' }), 'creation_time only on the video stream').toMatchObject({
      takenAt: '2026:11:14 08:42:03',
      takenAtOffset: '+00:00',
    });
  });
});

describe('embedded ICC profiles', () => {
  it('finds a profile in a sample entry and never stores it', async () => {
    const marker = 'ICC-ONLY-MARKER';
    const withIcc = withIccProfile(await phoneVideo({ container: 'mp4' }), Buffer.from(`desc ${marker}`, 'latin1'));
    expect((await withFile(withIcc, inspectMoov)).icc, 'ICC profile detected in the crafted MP4').toBe(true);
    // ffmpeg 5.1 (production) copies the profile, so the ICC check must flag it; newer ffmpeg drops it.
    const { data, leftovers: found } = await stripVideo(withIcc, 'mp4');
    if (data.includes(marker)) expect(found, 'reasons for a cleaned MP4 that kept the profile').toEqual(['ICC profile']);
    else expect(found, 'reasons for a cleaned MP4 whose profile was dropped').toEqual([]);
  });
});

describe('WebM detection', () => {
  it('reads the DocType past padding in the EBML header', async () => {
    const padded = webmWithPaddedHeader(webm, 80);
    expect(padded.subarray(0, 64).includes('webm'), '"webm" within the first 64 bytes of the padded file').toBe(false);
    const prepared = await prepareMedia(padded);
    expect(prepared.mime, 'WebM with a Void element before DocType').toBe('video/webm');
  });

  it('reads a DocType whose size uses a longer encoding', async () => {
    const prepared = await prepareMedia(webmWithLongDocTypeSize(webm));
    expect(prepared.mime, 'WebM with DocType size written as 40 04').toBe('video/webm');
  });
});

describe('leftovers', () => {
  const clean: Probe = {
    format: { tags: { major_brand: 'isom', minor_version: '512', compatible_brands: 'isomiso2avc1mp41' } },
    streams: [
      { codec_type: 'video', tags: { handler_name: 'VideoHandler', vendor_id: '[0][0][0][0]', language: 'und' } },
      { codec_type: 'audio', tags: { handler_name: 'SoundHandler' } },
    ],
  };
  const data = Buffer.from('cleaned bytes');
  const original = (tags: Record<string, string>): Probe => ({ format: { tags }, streams: [] });

  it('passes a file with only muxer tags', () => {
    expect(leftovers(original({ location: '+35.0394+135.7292/' }), clean, data), 'muxer-only cleaned file').toEqual([]);
  });

  it('flags tags outside the allowlists, extra streams, cover pictures and chapters', () => {
    const dirty: Probe = {
      format: { tags: { ...clean.format.tags, location: '+35.0394+135.7292/' } },
      streams: [
        { codec_type: 'video', tags: { handler_name: 'Core Media Video' } },
        { codec_type: 'video', disposition: { attached_pic: 1 } },
        { codec_type: 'data' },
      ],
      chapters: [{}],
    };
    expect(leftovers(original({}), dirty, data).sort(), 'reasons for a file with every kind of leftover').toEqual(
      ['chapters', 'cover picture', 'extra stream', 'format tag', 'stream tag'],
    );
  });

  it("flags an original tag value still in the bytes, but not short values or the file's brands", () => {
    const tags = { 'com.apple.quicktime.model': 'iPhone 17 Pro', encoder: 'HEVC', major_brand: 'avc1' };
    expect(leftovers(original(tags), clean, Buffer.from('xx iPhone 17 Pro xx')), 'model string in the cleaned bytes').toEqual(['original tag value']);
    expect(leftovers(original(tags), clean, Buffer.from('xx HEVC avc1 xx')), 'short encoder value and brand in the bytes').toEqual([]);
  });

  it("ignores an original value that's part of a tag the muxer writes itself", () => {
    const android = { ...original({}), streams: [{ codec_type: 'video', tags: { handler_name: 'VideoHandle' } }] };
    expect(leftovers(android, clean, Buffer.from('xx VideoHandler xx')), "Android's VideoHandle inside ffmpeg's VideoHandler").toEqual([]);
  });

  it('flags tags named like built-in object properties, case-only duplicates, and text posing as brands', () => {
    const withFormatTags = (tags: Record<string, string>): Probe => ({ ...clean, format: { tags: { ...clean.format.tags, ...tags } } });
    for (const key of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__']) {
      const probe = withFormatTags({});
      Object.defineProperty(probe.format.tags, key, { value: 'Kyoto 35.0394', enumerable: true });
      expect(leftovers(original({}), probe, data), `format tag named ${key}`).toEqual(['format tag']);
    }
    expect(leftovers(original({}), withFormatTags({ ENCODER: 'Lavf', encoder: 'iPhone 17 Pro' }), data), 'encoder and ENCODER tags').toEqual(['format tag']);
    expect(leftovers(original({}), withFormatTags({ compatible_brands: 'isomKyotoPhon' }), data), 'compatible_brands holding text').toEqual(['format tag']);
    const dupes = { 'com.apple.quicktime.model': 'iPhone 17 Pro', 'COM.APPLE.QUICKTIME.MODEL': 'SN-PRIVATE' };
    expect(leftovers(original(dupes), clean, Buffer.from('xx iPhone 17 Pro xx')), 'original value under the first of two case-only duplicate keys').toEqual(['original tag value']);
  });

  it('refuses a file with too many tag values to check', () => {
    const many = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`tag${i}`, `value-${i}`]));
    expect(leftovers(original(many), clean, data), '65 distinct tag values').toEqual(['too many tags to check']);
  });
});

describe('older QuickTime files', () => {
  it('accepts a MOV that starts with another box instead of `ftyp`', async () => {
    const legacy = Buffer.from(mov);
    legacy.write('free', 4, 'latin1');
    expect(legacy.toString('latin1', 4, 8), 'first box of the test MOV').toBe('free');
    const prepared = await prepareMedia(legacy);
    expect([prepared.ext, prepared.mime], 'MOV without ftyp').toEqual(['mov', 'video/quicktime']);
  });
});
