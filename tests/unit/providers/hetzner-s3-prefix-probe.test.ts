import { describe, expect, it, vi } from 'vitest';
import { HetznerS3Provider } from '../../../src/lib/providers/hetzner-s3.js';

// hasObjectsWithPrefix: one LIST that answers whether a bucket holds anything
// under a prefix. We mock the AWS SDK and tag each command class so the fake
// `send` can dispatch on command type.

vi.mock('@aws-sdk/client-s3', () => {
  const cmd = (type: string) =>
    class {
      __type = type;
      input: Record<string, unknown>;
      constructor(input: Record<string, unknown> = {}) {
        this.input = input;
      }
    };
  return {
    S3Client: class {
      send = vi.fn();
      middlewareStack = { add: vi.fn() };
    },
    CreateBucketCommand: cmd('CreateBucket'),
    DeleteBucketCommand: cmd('DeleteBucket'),
    DeleteObjectsCommand: cmd('DeleteObjects'),
    HeadBucketCommand: cmd('HeadBucket'),
    ListBucketsCommand: cmd('ListBuckets'),
    ListMultipartUploadsCommand: cmd('ListMultipartUploads'),
    ListObjectsV2Command: cmd('ListObjectsV2'),
    ListObjectVersionsCommand: cmd('ListObjectVersions'),
    AbortMultipartUploadCommand: cmd('AbortMultipart'),
    PutBucketCorsCommand: cmd('PutBucketCors'),
  };
});

function providerWithSend(handler: (type: string, input: Record<string, unknown>) => unknown) {
  const provider = new HetznerS3Provider('ak', 'sk', 'fsn1');
  const client = provider.getClient();
  // @ts-expect-error mocked send
  client.send = vi.fn((command: { __type: string; input: Record<string, unknown> }) =>
    Promise.resolve(handler(command.__type, command.input)),
  );
  // @ts-expect-error expose for assertions
  provider.__send = client.send;
  return provider;
}

describe('hasObjectsWithPrefix', () => {
  it('returns true when at least one object exists under the prefix', async () => {
    const provider = providerWithSend((type) =>
      type === 'ListObjectsV2' ? { KeyCount: 1, Contents: [{ Key: '.pulumi/meta.yaml' }] } : {},
    );
    expect(await provider.hasObjectsWithPrefix('bkt', '.pulumi/')).toBe(true);
  });

  it('returns false when the prefix is empty', async () => {
    const provider = providerWithSend((type) =>
      type === 'ListObjectsV2' ? { KeyCount: 0, Contents: [] } : {},
    );
    expect(await provider.hasObjectsWithPrefix('bkt', '.pulumi/')).toBe(false);
  });

  it('returns false (not throw) when the bucket does not exist', async () => {
    const provider = providerWithSend(() => {
      const err = new Error('no such bucket');
      // @ts-expect-error test shape
      err.name = 'NoSuchBucket';
      throw err;
    });
    expect(await provider.hasObjectsWithPrefix('missing', '.pulumi/')).toBe(false);
  });
});
