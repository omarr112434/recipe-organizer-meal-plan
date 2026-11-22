// Recipe photos in a PRIVATE S3 bucket (Floci locally). Nobody opens a photo directly:
//   upload -> the API makes a presigned PUT link (5 minutes) for a file name the server chose
//   view   -> the API makes a presigned GET link (10 minutes)
// Making a link is a local calculation (no call to S3), so it also works in the tests.
const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

function create({ bucket, aws, uploadLinkSeconds = 300, viewLinkSeconds = 600 }) {
  const client = new S3Client({
    region: aws.region,
    endpoint: aws.endpoint,
    credentials: aws.credentials,
    forcePathStyle: Boolean(aws.endpoint) // Floci: http://localhost:4566/bucket/key
  });

  return {
    kind: 's3',
    bucket,

    async uploadUrl(key, contentType, size) {
      const command = new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType, ContentLength: size });
      // the type and size are signed too: S3 refuses an upload that does not match them
      return getSignedUrl(client, command, {
        expiresIn: uploadLinkSeconds,
        signableHeaders: new Set(['content-type', 'content-length'])
      });
    },

    async viewUrl(key) {
      return getSignedUrl(client, new GetObjectCommand({ Bucket: bucket, Key: key }), { expiresIn: viewLinkSeconds });
    },

    async remove(key) {
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    }
  };
}

module.exports = { create };
