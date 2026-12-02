/**
 * Preloaded into a CLI child (NODE_OPTIONS=--import) by a test that runs the
 * real CLI against a local object store: Hetzner's fsn1 object storage then
 * answers at VC_TEST_S3_ENDPOINT. Everything else is the shipped code path,
 * the provider class and the AWS SDK included. The product has no endpoint
 * override of its own, on purpose.
 */
import { HetznerS3Provider } from '../../../src/lib/providers/hetzner-s3.js';

HetznerS3Provider.ENDPOINTS.fsn1 = process.env.VC_TEST_S3_ENDPOINT;
