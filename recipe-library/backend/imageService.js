// Recipe photos in a PRIVATE S3 bucket (Floci locally). Nobody opens a photo directly:
//   upload -> the API makes a presigned PUT link (5 minutes) for a file name the server chose;
//             the content type and size are part of the signature, so S3 refuses any other file
//   view   -> the API makes a presigned GET link (10 minutes)
// Making a link is a local calculation (no call to S3), so it also works in the tests.
const need = require('./packages'); // the API's installed packages (backend/node_modules)
const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = need('@aws-sdk/client-s3');
const { getSignedUrl } = need('@aws-sdk/s3-request-presigner');

function makeClient(aws, endpoint) {
  return new S3Client({
    region: aws.region,
    endpoint,
    credentials: aws.credentials,
    forcePathStyle: Boolean(endpoint) // Floci: http://localhost:4566/bucket/key
  });
}

function create({ bucket, aws, publicEndpoint, uploadLinkSeconds = 300, viewLinkSeconds = 600 }) {
  const client = makeClient(aws, aws.endpoint); //                         API -> S3 (delete)
  const signer = makeClient(aws, publicEndpoint || aws.endpoint); //        links for the browser

  return {
    kind: 's3',
    bucket,

    async uploadUrl(key, contentType, size) {
      const command = new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType, ContentLength: size });
      return getSignedUrl(signer, command, {
        expiresIn: uploadLinkSeconds,
        signableHeaders: new Set(['content-type', 'content-length'])
      });
    },

    async viewUrl(key) {
      return getSignedUrl(signer, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: viewLinkSeconds });
    },

    // The first bytes of an uploaded photo (to check its real type) and its full size.
    // Returns null when there is no such file (nothing was uploaded).
    async head(key, bytes) {
      try {
        const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${bytes - 1}` }));
        const data = Buffer.from(await result.Body.transformToByteArray());
        const total = /\/(\d+)$/.exec(result.ContentRange || '');
        return { bytes: data, size: total ? Number(total[1]) : Number(result.ContentLength || data.length) };
      } catch (error) {
        if (error.name === 'NoSuchKey' || error.name === 'NotFound' || (error.$metadata && error.$metadata.httpStatusCode === 404)) return null;
        throw error;
      }
    },

    // The whole photo (at most 2 MB, checked at upload). Used for shared links, so a visitor gets the
    // picture itself and never the S3 address, which contains the owner's user id.
    async read(key) {
      try {
        const result = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
        return Buffer.from(await result.Body.transformToByteArray());
      } catch (error) {
        if (error.name === 'NoSuchKey' || (error.$metadata && error.$metadata.httpStatusCode === 404)) return null;
        throw error;
      }
    },

    // Replace a photo with its cleaned version (same name; the bucket encrypts it by default).
    async put(key, bytes, contentType) {
      await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes, ContentType: contentType }));
    },

    async remove(key) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    }
  };
}

module.exports = { create };
