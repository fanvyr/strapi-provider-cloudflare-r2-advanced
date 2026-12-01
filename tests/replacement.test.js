const { Readable } = require('node:stream');
const { S3Client } = require('@aws-sdk/client-s3');
const { Upload } = require('@aws-sdk/lib-storage');
const factory = require('..');
jest.mock('@aws-sdk/lib-storage', () => ({ Upload: jest.fn() }));

let provider, done, send;
const file = (extra = {}) => ({
  name: 'file.pdf',
  hash: 'original',
  ext: '.pdf',
  mime: 'application/pdf',
  size: 1,
  buffer: Buffer.from('new'),
  ...extra
});
const stored = (key = 'old/tenant/original.pdf') =>
  file({
    provider_metadata: { bucket: 'private', key, isPrivate: true }
  });
const params = () => Upload.mock.calls.at(-1)[0].params;

beforeEach(() => {
  jest.clearAllMocks();
  done = jest.fn().mockResolvedValue({});
  Upload.mockImplementation(() => ({ done }));
  send = jest.spyOn(S3Client.prototype, 'send').mockResolvedValue({});
  provider = factory.init({
    endpoint: 'https://storage.example.test',
    forcePathStyle: true,
    region: 'auto',
    accessKeyId: 'test',
    secretAccessKey: 'test',
    buckets: { public: 'public-bucket', private: 'private-bucket' },
    publicDomains: { public: 'https://cdn.example.test' },
    rootPath: 'new-root',
    pool: true
  });
});
afterEach(() => jest.restoreAllMocks());

it.each(['replace', 'replaceStream'])(
  '%s overwrites the stored object and leaves formats to Strapi',
  async (method) => {
    const old = stored();
    old.formats = { thumbnail: stored('old/tenant/thumbnail.pdf') };
    const snapshot = JSON.stringify(old);
    const next = file({ path: 'bucket:public:wrong' });
    if (method === 'replaceStream') {
      next.stream = Readable.from(['new']);
      delete next.buffer;
    }
    await provider[method](next, old);
    expect(Upload).toHaveBeenCalledTimes(1);
    expect(params()).toMatchObject({
      Bucket: 'private-bucket',
      Key: old.provider_metadata.key
    });
    expect(params().Body).toEqual(next.stream || next.buffer);
    expect(next.path).toBe('bucket:private:old/tenant');
    expect(next.provider_metadata).toEqual(old.provider_metadata);
    expect(new URL(next.url).pathname).toBe('/private-bucket/old/tenant/original.pdf');
    expect(JSON.stringify(old)).toBe(snapshot);
    expect(send).not.toHaveBeenCalled();
  }
);

it.each([
  ['original.png', {}, 'thumbnail_original.png'],
  ['tenant/original.png', {}, 'tenant/thumbnail_original.png'],
  ['uploads/original.png', { rootPath: 'uploads' }, 'uploads/thumbnail_original.png'],
  ['uploads/tenant/original.png', { rootPath: 'uploads' }, 'uploads/tenant/thumbnail_original.png'],
  ['uploads/original.png', { rootPath: 'uploads', pool: true }, 'uploads/thumbnail_original.png']
])('keeps a new thumbnail private for %s with %j', async (key, options, thumbnailKey) => {
  provider = factory.init({
    endpoint: 'https://storage.example.test',
    forcePathStyle: true,
    region: 'auto',
    accessKeyId: 'test',
    secretAccessKey: 'test',
    buckets: { public: 'public-bucket', private: 'private-bucket' },
    publicDomains: { public: 'https://cdn.example.test' },
    ...options
  });
  const next = file({ name: 'original.png', ext: '.png', mime: 'image/png' });
  const pending = provider.replaceStream(next, stored(key));
  // Strapi generates new formats while replacement is pending and copies path.
  const thumbnail = file({
    name: 'thumbnail_original.png',
    hash: 'thumbnail_original',
    ext: next.ext,
    mime: next.mime,
    path: next.path
  });
  await Promise.all([pending, provider.upload(thumbnail)]);
  expect(params()).toMatchObject({ Bucket: 'private-bucket', Key: thumbnailKey });
  expect(thumbnail.provider_metadata).toMatchObject({
    bucket: 'private',
    key: thumbnailKey,
    isPrivate: true
  });
});

it('preserves the public URL', async () => {
  const old = file({
    provider_metadata: { bucket: 'public', key: 'old/original.pdf' }
  });
  const next = file();
  await provider.replace(next, old);
  expect(next.url).toBe('https://cdn.example.test/old/original.pdf');
});

it.each(['replace', 'replaceStream'])('%s leaves metadata intact when storage rejects the write', async (method) => {
  done.mockRejectedValue(new Error('write failed'));
  const next = file();
  await expect(provider[method](next, stored())).rejects.toThrow('write failed');
  expect(next.provider_metadata).toBeUndefined();
  expect(next.url).toBeUndefined();
  expect(send).not.toHaveBeenCalled();
});

it.each([undefined, null, { key: 'file.pdf' }, { bucket: 'missing', key: 'file.pdf' }])(
  'rejects missing or invalid old metadata %j without touching storage',
  async (metadata) => {
    const old = metadata === undefined ? undefined : file({ provider_metadata: metadata });
    await expect(provider.replace(file(), old)).rejects.toThrow();
    expect(Upload).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  }
);

it('preserves ordinary upload, signing and delete behavior', async () => {
  const next = file({ path: 'bucket:private:tenant' });
  await provider.uploadStream(next);
  expect(next.provider_metadata.key).toBe('new-root/original.pdf');
  expect(await provider.getSignedUrl(next)).toContain('X-Amz-Signature=');
  await provider.delete(next);
  expect(send.mock.calls[0][0].input).toMatchObject({
    Bucket: 'private-bucket',
    Key: 'new-root/original.pdf'
  });
});
