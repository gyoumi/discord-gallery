import sharp from 'sharp';

// libvips's operation cache is off: with Ultra HDR gain-map JPEGs each cached metadata read kept about 5 MiB that
// the cache's memory limit doesn't count, so RSS grew by hundreds of MB, and the bot never repeats an operation.
sharp.cache(false);

export default sharp;
