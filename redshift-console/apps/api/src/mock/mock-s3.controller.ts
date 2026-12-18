import { Body, Controller, HttpCode, Inject, Param, Post, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { AwsProvider, MockAwsProvider, MockUploadRejected } from '@redshift-console/aws-provider';
import { Public } from '../auth/decorators';
import { AppError, badRequest, notFound } from '../common/errors';
import { AWS_PROVIDER } from '../core/tokens';

/** Largest object the local mock S3 endpoint accepts (the signed policy is still enforced). */
export const MOCK_S3_MAX_BYTES = 50 * 1024 * 1024;

/**
 * Local stand-in for the S3 presigned-POST endpoint, registered only when AWS_PROVIDER_MODE=mock
 * (which is itself refused in production). Like S3, it authenticates the upload with the signed
 * policy in the form fields rather than with the console session, so it is public and CSRF-exempt;
 * the policy binds bucket, key, content type, encryption, size range and expiry.
 */
@Controller('mock-s3')
export class MockS3Controller {
  constructor(@Inject(AWS_PROVIDER) private readonly provider: AwsProvider) {}

  @Public()
  @Post(':bucket')
  @HttpCode(204)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MOCK_S3_MAX_BYTES, files: 1, fields: 20 } }))
  upload(@Param('bucket') bucket: string, @Body() fields: Record<string, string>, @UploadedFile() file?: { buffer: Buffer }): void {
    if (!(this.provider instanceof MockAwsProvider)) throw notFound();
    if (!file) throw badRequest('The form must include the file as the last field named "file".');
    try {
      this.provider.acceptPresignedPost(bucket, fields ?? {}, file.buffer);
    } catch (err) {
      if (err instanceof MockUploadRejected) throw new AppError(err.status, err.code, err.message);
      throw err;
    }
  }
}
