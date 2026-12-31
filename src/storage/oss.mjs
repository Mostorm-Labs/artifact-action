import bundled from '../../dist/vendor.cjs';
import { check } from '../files.mjs';

export function ossConfig(input) {
  const bucket = input('bucket');
  const region = input('region').replace(/^oss-/, '');
  const accessKeyId = input('access-key-id');
  const accessKeySecret = input('access-key-secret');
  check(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket), 'Invalid OSS bucket');
  check(/^[a-z][a-z0-9]+(?:-[a-z0-9]+)+$/.test(region), 'Invalid OSS region');
  check(accessKeyId && accessKeySecret, 'OSS access-key-id and access-key-secret are required');
  return {
    bucket,
    region: 'oss-' + region,
    accessKeyId,
    accessKeySecret,
    stsToken: input('sts-token') || undefined,
    secure: true,
    authorizationV4: true,
    retryMax: 2,
    timeout: 120000,
  };
}

// Never include SDK error messages (request headers, credentials or URLs) in runner logs.
async function request(call) {
  try {
    return await call();
  } catch (error) {
    if (error.status === 409) throw new Error('Artifact already exists; refusing to overwrite');
    if (error.status === 404) throw new Error('Artifact not found');
    const status = Number.isInteger(error.status) ? error.status : 'unknown';
    const code = /^[A-Za-z0-9_-]{1,64}$/.test(error.code) ? error.code : 'RequestFailed';
    throw new Error(`OSS request failed (${status}, ${code})`);
  }
}

export function ossStore(options, client = new bundled.OSS(options)) {
  return {
    async put(key, path, metadata) {
      let uploadId;
      try {
        await request(() =>
          client.multipartUpload(key, path, {
            mime: 'application/zip',
            headers: { 'x-oss-forbid-overwrite': 'true' },
            meta: { artifact: Buffer.from(JSON.stringify(metadata)).toString('base64url') },
            partSize: 8 * 1024 * 1024,
            parallel: 4,
            progress: async (_, checkpoint) => {
              uploadId = checkpoint?.uploadId;
            },
          }),
        );
      } catch (error) {
        if (uploadId)
          await client.abortMultipartUpload(key, uploadId).catch(() => {
            console.log('::warning::Incomplete multipart upload could not be aborted; check bucket lifecycle');
          });
        throw error;
      }
    },
    async get(key) {
      const { stream, res } = await request(() => client.getStream(key));
      try {
        const encoded = res.headers['x-oss-meta-artifact'];
        check(res.status === 200 && encoded && encoded.length <= 4096, 'Invalid OSS response');
        return { stream, metadata: JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) };
      } catch {
        stream.destroy();
        throw new Error('Invalid artifact metadata');
      }
    },
    async *keys(prefix) {
      let marker;
      do {
        const page = await request(() => client.list({ prefix, marker, 'max-keys': 1000 }));
        for (const object of page.objects) yield object.name;
        if (!page.isTruncated) break;
        check(page.nextMarker && page.nextMarker !== marker, 'Invalid OSS listing cursor');
        marker = page.nextMarker;
      } while (marker);
    },
  };
}
